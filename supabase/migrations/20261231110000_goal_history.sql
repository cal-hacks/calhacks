-- Goals and their history, saved to the person's account so every device shows
-- the same ones. Until now they lived only on each device.
--
-- my_goal and goal_log are private to their owner: friends and the agent
-- service can't read them. A goal its owner lets agents share also has a row in
-- public.goal, as before. sync_goals() now keeps that row in step, so two
-- devices can't disagree about it.

create table public.my_goal (
  friend_id bigint not null references public.friend (id) on delete cascade,
  id text not null check (char_length(id) between 1 and 100), -- made up by the app, so it works offline
  title text not null,
  category text not null,
  period text not null check (period in ('daily', 'weekly', 'monthly', 'yearly')),
  target double precision not null check (target > 0),
  unit text not null,
  direction text not null check (direction in ('atLeast', 'atMost')),
  track_by text not null,
  place text,
  share_with_friends boolean not null,
  archived boolean not null default false,
  created_at timestamptz not null,
  -- Its row in public.goal, while agents may share it.
  shared_id bigint unique references public.goal (id) on delete set null,
  primary key (friend_id, id)
);

create table public.goal_log (
  friend_id bigint not null,
  id text not null check (char_length(id) between 1 and 100),
  goal_id text not null,
  amount double precision not null check (amount >= 0),
  day date not null, -- the person's local day
  source text not null,
  note text,
  created_at timestamptz not null,
  primary key (friend_id, id),
  foreign key (friend_id, goal_id) references public.my_goal (friend_id, id) on delete cascade
);
create index on public.goal_log (friend_id, goal_id, day);

alter table public.my_goal enable row level security;
alter table public.goal_log enable row level security;
create policy "your own goals" on public.my_goal for select to authenticated using (friend_id = (select app.me()));
create policy "your own goal history" on public.goal_log for select to authenticated using (friend_id = (select app.me()));

-- Gives a goal its row in public.goal, keeps that in step, or takes it away.
create function app.share_goal(p_friend_id bigint, p_id text) returns void language plpgsql security definer set search_path = '' as $$
declare
  m public.my_goal;
  g public.goal;
begin
  select * into m from public.my_goal where friend_id = p_friend_id and id = p_id;
  -- "Stay under" goals aren't won by reaching the number, so they aren't shared.
  if not m.share_with_friends or m.archived or m.direction = 'atMost' then
    delete from public.goal where id = m.shared_id;
    return;
  end if;
  if m.shared_id is null then
    -- Older versions of the app shared goals by name. Keep that row, and with
    -- it who the goal is hidden from.
    select * into g from public.goal o where o.friend_id = p_friend_id and o.description = m.title
      and not exists (select 1 from public.my_goal x where x.shared_id = o.id) order by o.id limit 1;
    if g.id is null then
      insert into public.goal (friend_id, description, target) values (p_friend_id, m.title, m.target) returning * into g;
    end if;
    update public.my_goal set shared_id = g.id where friend_id = p_friend_id and id = p_id;
  else
    select * into g from public.goal where id = m.shared_id;
  end if;
  if (g.description, g.target) is distinct from (m.title, m.target) then
    -- Moving the target isn't a win, so the status is set here.
    update public.goal set description = m.title, target = m.target,
      status = case when progress >= m.target then 'done' else 'active' end where id = g.id;
    perform public.update_goal_progress(g.id, g.progress);
  end if;
end $$;

-- Brings public.goal up to date with the history of the period p_today is in.
create function app.count_progress(p_friend_id bigint, p_today date) returns void language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  for r in
    select g.id, g.progress, coalesce((
        select sum(l.amount) from public.goal_log l
        where l.friend_id = m.friend_id and l.goal_id = m.id and l.day >= p.starts
          and l.day < (p.starts + ('1 ' || p.unit)::interval)::date), 0) as total
      from public.my_goal m
      join public.goal g on g.id = m.shared_id
      cross join lateral (select u.unit, date_trunc(u.unit, p_today::timestamp)::date as starts from (
        select case m.period when 'daily' then 'day' when 'weekly' then 'week' when 'monthly' then 'month' else 'year' end as unit) u) p
      where m.friend_id = p_friend_id
      order by g.id
  loop
    if r.total <> r.progress then perform public.update_goal_progress(r.id, r.total); end if;
  end loop;
end $$;

-- Saves what changed on one device and returns everything, in one step.
--   p_goals, p_logs: new or changed. p_gone_goals, p_gone_logs: deleted ids.
--   p_first: this device kept its goals to itself until now, and these are all
--     of them. Nothing already saved is overwritten, and the same goal made
--     separately on two devices becomes one, with both histories.
-- Safe to repeat: a device that never heard the answer just sends it all again.
create function public.sync_goals(
  p_today date, p_first boolean default false, p_goals jsonb default '[]', p_logs jsonb default '[]',
  p_gone_goals text[] default '{}', p_gone_logs text[] default '{}'
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  utc date := (now() at time zone 'UTC')::date;
  today date := greatest(least(coalesce(p_today, utc), utc + 1), utc - 1); -- it's never further off than this
  g jsonb;
  twin text;
  had text[]; -- saved before this call
  merged jsonb := '{}'; -- goals that became another one: {"old id": "new id"}
  n int;
  changes int := 0;
begin
  perform pg_advisory_xact_lock(hashtext('sync_goals'), v::int); -- one device at a time
  select coalesce(array_agg(id), '{}') into had from public.my_goal where friend_id = v;
  -- First, so a period that ended is closed before anything new counts.
  perform app.count_progress(v, today);

  delete from public.goal where id in (select shared_id from public.my_goal where friend_id = v and id = any (p_gone_goals));
  delete from public.my_goal where friend_id = v and id = any (p_gone_goals);
  get diagnostics n = row_count;
  changes := changes + n;
  delete from public.goal_log where friend_id = v and id = any (p_gone_logs);
  get diagnostics n = row_count;
  changes := changes + n;

  for g in select * from jsonb_array_elements(p_goals) loop
    if p_first then
      continue when g ->> 'id' = any (had);
      select id into twin from public.my_goal m
        where m.friend_id = v and m.id = any (had) and not m.archived
          and lower(m.title) = lower(app.clean(g ->> 'title', 'goal name')) and m.period = g ->> 'period' and m.unit = g ->> 'unit'
          and m.direction = g ->> 'direction' and m.share_with_friends = (g ->> 'shareWithFriends')::boolean
        order by m.created_at limit 1;
      if twin is not null then
        merged := merged || jsonb_build_object(g ->> 'id', twin);
        continue;
      end if;
    end if;
    insert into public.my_goal as m (friend_id, id, title, category, period, target, unit, direction, track_by, place, share_with_friends, archived, created_at)
      values (v, g ->> 'id', app.clean(g ->> 'title', 'goal name'), g ->> 'category', g ->> 'period', (g ->> 'target')::double precision, g ->> 'unit',
        g ->> 'direction', g ->> 'trackBy', nullif(g ->> 'place', ''), (g ->> 'shareWithFriends')::boolean, coalesce((g ->> 'archived')::boolean, false),
        to_timestamp((g ->> 'createdAt')::double precision / 1000))
      on conflict (friend_id, id) do update set title = excluded.title, category = excluded.category, period = excluded.period,
        target = excluded.target, unit = excluded.unit, direction = excluded.direction, track_by = excluded.track_by, place = excluded.place,
        share_with_friends = excluded.share_with_friends, archived = excluded.archived;
    perform app.share_goal(v, g ->> 'id');
    changes := changes + 1;
  end loop;

  insert into public.goal_log (friend_id, id, goal_id, amount, day, source, note, created_at)
    select v, l ->> 'id', m.id, (l ->> 'amount')::double precision, (l ->> 'date')::date, l ->> 'source', l ->> 'note',
      to_timestamp((l ->> 'createdAt')::double precision / 1000)
    from jsonb_array_elements(p_logs) l
    -- History of a goal that another device deleted goes with it.
    join public.my_goal m on m.friend_id = v and m.id = coalesce(merged ->> (l ->> 'goalId'), l ->> 'goalId')
    -- Sample history is made up on each device; one copy is enough.
    where not (p_first and l ->> 'source' = 'seed' and m.id = any (had))
    on conflict do nothing;
  get diagnostics n = row_count;
  changes := changes + n;

  perform app.count_progress(v, today);
  if changes > 0 then perform app.poke(array[v], 'goals'); end if;

  return jsonb_build_object(
    'merged', merged,
    'goals', (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id', m.id, 'title', m.title, 'category', m.category, 'period', m.period, 'target', m.target, 'unit', m.unit,
        'direction', m.direction, 'trackBy', m.track_by, 'place', m.place, 'shareWithFriends', m.share_with_friends,
        'archived', m.archived, 'createdAt', round(extract(epoch from m.created_at) * 1000))) order by m.created_at, m.id), '[]')
      from public.my_goal m where m.friend_id = v),
    'logs', (select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id', l.id, 'goalId', l.goal_id, 'amount', l.amount, 'date', l.day, 'source', l.source, 'note', l.note,
        'createdAt', round(extract(epoch from l.created_at) * 1000))) order by l.created_at, l.id), '[]')
      from public.goal_log l where l.friend_id = v));
end $$;

revoke all on public.my_goal, public.goal_log from anon, authenticated, service_role;
grant select on public.my_goal, public.goal_log to authenticated;
revoke all on function app.share_goal(bigint, text), app.count_progress(bigint, date),
  public.sync_goals(date, boolean, jsonb, jsonb, text[], text[]) from public, anon, authenticated, service_role;
grant execute on function public.sync_goals(date, boolean, jsonb, jsonb, text[], text[]) to authenticated;
