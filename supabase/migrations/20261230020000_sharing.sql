-- What each person shares with each friend. Agents post to whole chats, so a
-- chat hears something only if everyone else in it may: the strictest rule
-- among them wins. Friends left out of a chat's post still get it in a 1:1.
--
-- Nobody but the owner can see a rule, and nobody is told something was held
-- back from them.

-- ============================ tables ============================

create function app.default_shares() returns text[] language sql immutable set search_path = '' as $$
  select array['checkins', 'goals', 'availability'];
$$;

-- What owner_id shares with friend_id. No row means the defaults. The row
-- outlives the friendship: the two can still be in a group together, and
-- unfriending someone must never show them more.
create table public.sharing (
  owner_id bigint not null references public.friend (id) on delete cascade,
  friend_id bigint not null references public.friend (id) on delete cascade,
  frequency text not null default 'now' check (frequency in ('now', 'weekly', 'paused')),
  shares text[] not null default app.default_shares()
    check (shares <@ array['checkins', 'goals', 'availability', 'places', 'fitness', 'screen_time']),
  primary key (owner_id, friend_id),
  check (owner_id <> friend_id)
);
create index on public.sharing (friend_id);

-- Goals a friend shouldn't hear about, for an owner who shares goals with them.
create table public.hidden_goal (
  goal_id bigint not null references public.goal (id) on delete cascade,
  friend_id bigint not null references public.friend (id) on delete cascade,
  primary key (goal_id, friend_id)
);
create index on public.hidden_goal (friend_id);

-- Posts waiting for a chat's weekly recap.
create table public.held_post (
  id bigint generated always as identity primary key,
  group_id bigint not null references public.friend_group (id) on delete cascade,
  friend_id bigint not null references public.friend (id) on delete cascade, -- who it's about
  category text not null,
  goal_id bigint references public.goal (id) on delete cascade,
  text text not null,
  created_at timestamptz not null default now()
);
create index on public.held_post (group_id, friend_id);
create index on public.held_post (friend_id);
create index on public.held_post (goal_id);

alter table public.sharing enable row level security;
alter table public.hidden_goal enable row level security;
alter table public.held_post enable row level security; -- no policy: only the agent service reads it
create policy "your own sharing rules" on public.sharing for select to authenticated
  using (owner_id = (select app.me()));
create policy "which of your goals are hidden" on public.hidden_goal for select to authenticated
  using (exists (select 1 from public.goal g where g.id = goal_id and g.friend_id = (select app.me())));

-- Only the owner's own devices hear that a rule changed.
create function app.on_sharing_change() returns trigger language plpgsql security definer set search_path = '' as $$
declare r jsonb := to_jsonb(case when tg_op = 'DELETE' then old else new end);
begin
  perform app.poke(array[coalesce((r ->> 'owner_id')::bigint,
    (select friend_id from public.goal where id = (r ->> 'goal_id')::bigint))], 'me');
  return null;
end $$;
create trigger tell_owner after insert or update or delete on public.sharing for each row execute function app.on_sharing_change();
create trigger tell_owner after insert or update or delete on public.hidden_goal for each row execute function app.on_sharing_change();

-- ============================ the rule ============================

-- Whether a chat may hear something about p_owner: 'now', 'weekly' (in the
-- recap) or 'no'. The strictest rule among the others in the chat decides.
create function app.chat_sharing(p_group_id bigint, p_owner_id bigint, p_category text, p_goal_id bigint default null) returns text language sql stable security definer set search_path = '' as $$
  select case
    when not coalesce(bool_and(coalesce(s.frequency, 'now') <> 'paused'
                               and p_category = any (coalesce(s.shares, app.default_shares()))
                               and h.goal_id is null), false) then 'no'
    when bool_or(s.frequency = 'weekly') then 'weekly'
    else 'now' end
  from public.membership m
  left join public.sharing s on s.owner_id = p_owner_id and s.friend_id = m.friend_id
  left join public.hidden_goal h on h.goal_id = p_goal_id and h.friend_id = m.friend_id
  where m.group_id = p_group_id and m.friend_id <> p_owner_id;
$$;

-- For plans: what p_friend_id's agent may bring to this chat. Weekly recaps
-- are about when updates are posted, so they don't limit a plan.
create function public.shared_in_chat(p_group_id bigint, p_friend_id bigint) returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'checkins', app.chat_sharing(p_group_id, p_friend_id, 'checkins') <> 'no',
    'availability', app.chat_sharing(p_group_id, p_friend_id, 'availability') <> 'no',
    'goal_ids', (select coalesce(jsonb_agg(g.id order by g.id), '[]') from public.goal g
                 where g.friend_id = p_friend_id and app.chat_sharing(p_group_id, p_friend_id, 'goals', g.id) <> 'no'));
$$;

-- ============================ choosing ============================

-- Sets the same rule for one or more friends. p_shares lists what's shared.
create function public.set_sharing(p_friend_ids bigint[], p_frequency text, p_shares text[]) returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  o bigint;
begin
  if p_frequency is null or p_frequency not in ('now', 'weekly', 'paused') then perform app.fail('unknown frequency'); end if;
  if p_shares is null or array_position(p_shares, null) is not null
     or not p_shares <@ array['checkins', 'goals', 'availability', 'places', 'fitness', 'screen_time'] then
    perform app.fail('unknown thing to share');
  end if;
  foreach o in array p_friend_ids loop
    if not app.are_friends(v, o) then perform app.fail('friend ' || o || ' is not your friend'); end if;
  end loop;
  insert into public.sharing (owner_id, friend_id, frequency, shares)
    select v, x, p_frequency, p_shares from (select distinct unnest(p_friend_ids) as x) f
    on conflict (owner_id, friend_id) do update set frequency = excluded.frequency, shares = excluded.shares;
end $$;

create function public.set_goal_sharing(p_goal_id bigint, p_friend_id bigint, p_share boolean) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if not exists (select 1 from public.goal where id = p_goal_id and friend_id = v) then perform app.fail('no such goal'); end if;
  if not app.are_friends(v, p_friend_id) then perform app.fail('friend ' || p_friend_id || ' is not your friend'); end if;
  if p_share is null then perform app.fail('say whether to share it'); end if;
  if p_share then
    delete from public.hidden_goal where goal_id = p_goal_id and friend_id = p_friend_id;
  else
    insert into public.hidden_goal values (p_goal_id, p_friend_id) on conflict do nothing;
  end if;
end $$;

-- Keeps the goal, and so who it's hidden from. Adding it again under the new
-- name would show it to everyone.
create function public.rename_goal(p_goal_id bigint, p_description text) returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.goal set description = app.clean(p_description, 'description') where id = p_goal_id and friend_id = app.caller();
  if not found then perform app.fail('no such goal'); end if;
end $$;

-- ============================ posting ============================

-- As before, plus: a post about a friend says what it shares (p_category),
-- and goes out only if everyone in the chat may hear it. Returns true if it
-- was posted, false if it was kept for the chat's weekly recap.
drop function public.post_feed_item(bigint, bigint, text, text, bigint, text);
create function public.post_feed_item(p_group_id bigint, p_friend_id bigint, p_kind text, p_text text, p_reply_to_id bigint default 0, p_local_date text default '', p_category text default null, p_goal_id bigint default null) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  about_friend boolean := p_kind in ('highlight', 'goal_hit', 'obscure_place', 'roast');
  category text := case p_kind when 'goal_hit' then 'goals' when 'obscure_place' then 'places' when 'roast' then 'screen_time' else p_category end;
  allowed text;
begin
  if p_kind = 'message' then perform app.fail('agents post highlights, not messages'); end if;
  if not exists (select 1 from public.friend_group where id = p_group_id) then perform app.fail('no such group'); end if;
  perform app.check_reply_to(p_group_id, p_reply_to_id);
  if p_friend_id <> 0 and not app.is_member(p_group_id, p_friend_id) then perform app.fail('friend is not in this group'); end if;
  if p_kind = 'roast' and not coalesce((select roast_ok from public.friend_settings where friend_id = p_friend_id), false) then
    perform app.fail('this friend has not allowed roasts');
  end if;
  if about_friend then
    if p_friend_id = 0 then perform app.fail(p_kind || ' posts must be about a friend'); end if;
    if p_local_date !~ '^\d{4}-\d{2}-\d{2}$' then perform app.fail('the local date must be YYYY-MM-DD'); end if;
    -- Local dates span UTC-12..UTC+14, so a real one is within a day of UTC.
    if abs(extract(epoch from (p_local_date || 'T12:00:00Z')::timestamptz - now())) > 36 * 3600 then
      perform app.fail('the local date is not today in any time zone');
    end if;
    if category is null then perform app.fail('say what this post shares'); end if;
    allowed := app.chat_sharing(p_group_id, p_friend_id, category, p_goal_id);
    if allowed = 'no' then perform app.fail('not shared with everyone in this chat'); end if;
    if allowed = 'weekly' then
      insert into public.held_post (group_id, friend_id, category, goal_id, text)
        values (p_group_id, p_friend_id, category, p_goal_id, app.clean(p_text));
      return false;
    end if;
    if p_kind <> 'goal_hit' then
      perform pg_advisory_xact_lock(hashtext('daily:' || p_group_id || ':' || p_friend_id));
      if exists (select 1 from public.feed_item where friend_id = p_friend_id and group_id = p_group_id
                 and created_by = 'agent' and local_date = p_local_date and kind in ('highlight', 'obscure_place', 'roast')) then
        perform app.fail('already posted about this friend today');
      end if;
    end if;
  end if;
  insert into public.feed_item (group_id, friend_id, kind, text, created_by, reply_to_id, local_date)
    values (p_group_id, p_friend_id, p_kind, app.clean(p_text), 'agent', coalesce(p_reply_to_id, 0), case when about_friend then p_local_date else '' end);
  return true;
end $$;

-- As before, but only to chats where everyone may hear about this goal.
-- Returns how many chats it went to now, not counting weekly recaps.
create or replace function public.post_goal_win(p_goal_id bigint, p_text text) returns int language plpgsql security definer set search_path = '' as $$
declare
  g public.goal;
  chat bigint;
  posted int := 0;
begin
  select * into g from public.goal where id = p_goal_id for update;
  if g.won_at is null then return 0; end if; -- deleted, corrected or already posted
  for chat in
    select m.group_id from public.membership m where m.friend_id = g.friend_id
      and app.chat_sharing(m.group_id, g.friend_id, 'goals', g.id) <> 'no'
      order by 1
  loop
    if public.post_feed_item(chat, g.friend_id, 'goal_hit', p_text, 0, app.local_day(g.friend_id, now())::text, 'goals', g.id) then
      posted := posted + 1;
    end if;
  end loop;
  update public.goal set won_at = null, celebrated_on = app.local_day(g.friend_id, g.won_at) where id = p_goal_id;
  return posted;
end $$;

-- ============================ weekly recaps ============================

-- The latest Sunday 6 PM where the friend lives.
create function app.last_recap(p_friend_id bigint, p_now timestamptz) returns timestamptz language plpgsql stable security definer set search_path = '' as $$
declare tz text := (select timezone from public.friend where id = p_friend_id);
begin
  -- Weeks start on Monday, so six hours later it's a new week.
  return (date_trunc('week', p_now at time zone tz + interval '6 hours') - interval '6 hours') at time zone tz;
exception when invalid_parameter_value then -- empty or unknown zone name in a profile
  return (date_trunc('week', p_now at time zone 'UTC' + interval '6 hours') - interval '6 hours') at time zone 'UTC';
end $$;

-- Posts one recap per friend per chat for everything held before their last
-- Sunday evening, checking the rules again: something hidden since then is
-- dropped. Late is fine, so a week with the agents down is still caught up on.
create function public.post_recaps(p_now timestamptz default now()) returns int language plpgsql security definer set search_path = '' as $$
declare
  r record;
  lines text[];
  posted int := 0;
begin
  perform pg_advisory_xact_lock(hashtext('recaps')); -- a second agent waits, then finds nothing left
  for r in
    select h.group_id, h.friend_id, split_part(f.name, ' ', 1) as first, app.last_recap(h.friend_id, p_now) as until
    from public.held_post h join public.friend f on f.id = h.friend_id
    group by h.group_id, h.friend_id, f.name
    having min(h.created_at) <= app.last_recap(h.friend_id, p_now)
  loop
    select array_agg('• ' || case when char_length(t.text) > 200 then left(t.text, 199) || '…' else t.text end order by t.id) into lines
    from (
      select h.id, h.text from public.held_post h
      where h.group_id = r.group_id and h.friend_id = r.friend_id and h.created_at <= r.until
        and app.is_member(h.group_id, h.friend_id)
        and app.chat_sharing(h.group_id, h.friend_id, h.category, h.goal_id) <> 'no'
      order by h.id desc limit 6
    ) t;
    delete from public.held_post where group_id = r.group_id and friend_id = r.friend_id and created_at <= r.until;
    if lines is not null then
      insert into public.feed_item (group_id, friend_id, kind, text, created_by, local_date)
        values (r.group_id, r.friend_id, 'highlight', r.first || '’s week:' || E'\n' || array_to_string(lines, E'\n'), 'agent',
                app.local_day(r.friend_id, p_now)::text);
      posted := posted + 1;
    end if;
  end loop;
  return posted;
end $$;

-- ============================ permissions ============================

revoke all on public.sharing, public.hidden_goal, public.held_post from anon, authenticated;
grant all on public.sharing, public.hidden_goal, public.held_post to service_role;
grant select on public.sharing, public.hidden_goal to authenticated;

revoke all on function
  app.default_shares(), app.on_sharing_change(), app.chat_sharing(bigint, bigint, text, bigint), app.last_recap(bigint, timestamptz),
  public.shared_in_chat(bigint, bigint), public.set_sharing(bigint[], text, text[]), public.set_goal_sharing(bigint, bigint, boolean),
  public.rename_goal(bigint, text), public.post_feed_item(bigint, bigint, text, text, bigint, text, text, bigint), public.post_recaps(timestamptz)
from public, anon, authenticated;
grant execute on function
  public.shared_in_chat(bigint, bigint), public.post_feed_item(bigint, bigint, text, text, bigint, text, text, bigint), public.post_recaps(timestamptz)
to service_role;
grant execute on function
  public.set_sharing(bigint[], text, text[]), public.set_goal_sharing(bigint, bigint, boolean), public.rename_goal(bigint, text)
to authenticated, service_role;
