-- More nudges to get in touch: a friend you haven't talked to in a while (at
-- most one a week), friendversaries, plans from a year ago, and Check on me.
--
-- Check on me is off unless someone turns it on and picks who. If they've been
-- quiet on Waggle for a week, those friends are told they might like to hear
-- from them; by default the person is asked first. It only goes by when they
-- last posted here. It never looks at health, sleep or screen time.
--
-- Each app asks what to show (my_nudges). The agent service calls
-- find_nudges() every hour to pick the first and last kinds.

-- ============================ tables ============================

alter table public.reminder_settings
  add column quiet boolean not null default true, -- friends I haven't talked to in a while
  add column friendversaries boolean not null default true; -- and plans from a year ago

-- Who someone was last nudged to get in touch with, and when.
create table app.quiet_pick (
  friend_id bigint not null references public.friend (id) on delete cascade,
  about_id bigint not null references public.friend (id) on delete cascade,
  picked_at timestamptz not null default now(),
  primary key (friend_id, about_id)
);
create index on app.quiet_pick (about_id);

-- When Check on me was turned on, so the week starts from then.
alter table public.friend_settings add column check_since timestamptz not null default now();
create function app.on_check_setting() returns trigger language plpgsql set search_path = '' as $$
begin
  if new.check_on_me and not old.check_on_me then new.check_since := now(); end if;
  return new;
end $$;
create trigger check_since before update on public.friend_settings for each row execute function app.on_check_setting();

-- ============================ who's been in touch ============================

-- When someone last posted: a message, a check-in or goal progress.
create function app.last_active(p_friend_id bigint) returns timestamptz language sql stable security definer set search_path = '' as $$
  select greatest(
    (select max(created_at) from public.feed_item where friend_id = p_friend_id and kind = 'message' and created_by = 'friend'),
    (select max(created_at) from public.checkin where friend_id = p_friend_id),
    (select max(created_at) from public.goal_log where friend_id = p_friend_id and created_at <= now()));
$$;

-- When two friends last talked: either wrote in their 1:1, both wrote in a
-- group, or a plan in a chat they share happened. Null if never.
create function app.last_talked(a bigint, b bigint) returns timestamptz language sql stable security definer set search_path = '' as $$
  with chats as (
    select g.id, g.is_direct from public.friend_group g where app.is_member(g.id, a) and app.is_member(g.id, b)
  ), said as (
    select c.id, c.is_direct,
      (select max(created_at) from public.feed_item where group_id = c.id and friend_id = a and kind = 'message') as by_a,
      (select max(created_at) from public.feed_item where group_id = c.id and friend_id = b and kind = 'message') as by_b
    from chats c
  )
  select greatest(
    (select max(case when is_direct then greatest(by_a, by_b) when by_a is not null and by_b is not null then least(by_a, by_b) end) from said),
    (select max(o.starts_at) from public.plan p join public.plan_option o on o.id = p.confirmed_option_id
      where p.status = 'confirmed' and p.group_id in (select id from chats) and o.starts_at <= now()));
$$;

-- ============================ finding them ============================

create function public.find_nudges() returns void language plpgsql security definer set search_path = '' as $$
begin
  -- Two copies of the service overlap during a deploy; one at a time.
  if not pg_try_advisory_xact_lock(hashtext('find_nudges')) then return; end if;

  -- One friend a week, whoever it's been longest with, and nobody twice in 8 weeks.
  insert into app.quiet_pick (friend_id, about_id)
    select me.id, pick.id
    from public.friend me
    left join public.reminder_settings s on s.friend_id = me.id
    cross join lateral (
      select f.id
      from public.friendship x
      join public.friend f on f.id = case when x.from_id = me.id then x.to_id else x.from_id end
      cross join lateral (select greatest(x.created_at, app.last_talked(me.id, f.id)) as at) last
      where x.status = 'accepted' and me.id in (x.from_id, x.to_id) and last.at < now() - interval '21 days'
        and not exists (select 1 from app.quiet_pick q where q.friend_id = me.id and q.about_id = f.id and q.picked_at > now() - interval '56 days')
      order by last.at, f.id limit 1
    ) pick
    where me.user_id is not null and coalesce(s.quiet, true)
      and not exists (select 1 from app.quiet_pick q where q.friend_id = me.id and q.picked_at > now() - interval '7 days')
    on conflict (friend_id, about_id) do update set picked_at = now();

  -- Check on me: quiet for a week, at most once every two weeks.
  delete from public.nudge where created_at < now() - interval '30 days';
  insert into public.nudge (about_friend_id, to_friend_id, text, status)
    select s.friend_id, t.id, split_part(btrim(f.name), ' ', 1) || ' might like to hear from you.',
      case when s.nudge_preview then 'pending_preview' else 'delivered' end
    from public.friend_settings s
    join public.friend f on f.id = s.friend_id
    cross join lateral unnest(s.trusted_friend_ids) t (id)
    where s.check_on_me and app.are_friends(s.friend_id, t.id)
      and greatest(s.check_since, app.last_active(s.friend_id)) < now() - interval '7 days'
      and not exists (select 1 from public.nudge n where n.about_friend_id = s.friend_id and n.created_at > now() - interval '14 days');
end $$;

-- ============================ showing them ============================

-- kind: quiet, friendversary, memory (a plan a year or more ago), check_on (a
-- friend who might like to hear from me) or check_me (may we tell them?).
-- day: when the friendship or plan was. label: the friend, the friends, or the plan.
create function public.my_nudges()
returns table (key text, kind text, friend_id bigint, group_id bigint, label text, day date)
language sql stable security definer set search_path = '' as $$
  with me as (
    select f.id, app.zone(f.id) as zone, app.local_day(f.id, now()) as today, coalesce(s.quiet, true) as quiet, coalesce(s.friendversaries, true) as friendversaries
    from public.friend f left join public.reminder_settings s on s.friend_id = f.id where f.id = app.me()
  ), friends as (
    select f.id, f.name, x.created_at, (x.created_at at time zone me.zone)::date as since
    from me join public.friendship x on x.status = 'accepted' and me.id in (x.from_id, x.to_id)
    join public.friend f on f.id = case when x.from_id = me.id then x.to_id else x.from_id end
  ), found as (
    select 1 as place, 'check_me:' || max(n.id) as key, 'check_me' as kind, 0::bigint as friend_id, 0::bigint as group_id,
      string_agg(split_part(btrim(f.name), ' ', 1), ' and ' order by f.id) as label, null::date as day
    from me join public.nudge n on n.about_friend_id = me.id and n.status = 'pending_preview' and n.created_at > now() - interval '7 days'
    join friends f on f.id = n.to_friend_id
    where coalesce(app.last_active(me.id), '-infinity') < n.created_at
    having count(*) > 0
    union all
    select 2, 'check_on:' || n.id, 'check_on', f.id, 0, f.name, null
    from me join public.nudge n on n.to_friend_id = me.id and n.status = 'delivered' and n.created_at > now() - interval '14 days'
    join friends f on f.id = n.about_friend_id
    where coalesce(app.last_active(f.id), '-infinity') < n.created_at
    union all
    select 3, 'friendversary:' || f.id || ':' || extract(year from age(me.today, f.since)), 'friendversary', f.id, 0, f.name, f.since
    from me join friends f on extract(year from age(me.today, f.since)) >= 1
      and me.today - (f.since + make_interval(years => extract(year from age(me.today, f.since))::int))::date <= 2
    where me.friendversaries
    union all
    select 4, 'memory:' || p.id || ':' || extract(year from age(me.today, d.day)), 'memory', 0, p.group_id, o.label, d.day
    from me join public.plan p on p.status = 'confirmed' and app.is_member(p.group_id, me.id)
    join public.plan_option o on o.id = p.confirmed_option_id and o.starts_at < now()
    cross join lateral (select (o.starts_at at time zone me.zone)::date as day) d
    where me.friendversaries and extract(year from age(me.today, d.day)) >= 1
      and me.today - (d.day + make_interval(years => extract(year from age(me.today, d.day))::int))::date <= 2
      and not exists (select 1 from public.plan_outcome x where x.plan_id = p.id and x.friend_id = me.id and x.went is false)
    union all
    select 5, 'quiet:' || f.id || ':' || q.picked_at::date, 'quiet', f.id, 0, f.name, null
    from me join app.quiet_pick q on q.friend_id = me.id and q.picked_at > now() - interval '7 days'
    join friends f on f.id = q.about_id
    where me.quiet and coalesce(app.last_talked(me.id, f.id), '-infinity') < q.picked_at - interval '14 days'
  )
  select n.key, n.kind, n.friend_id, n.group_id, n.label, n.day from found n
  where not exists (select 1 from public.reminder_hidden h where h.friend_id = app.me() and h.key = n.key)
  order by n.place, n.key;
$$;

create function public.hide_nudge(p_key text) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  insert into public.reminder_hidden (friend_id, key) select v, n.key from public.my_nudges() n where n.key = p_key on conflict do nothing;
end $$;

-- Whether the friends I picked may be told I might like to hear from them.
create function public.answer_check(p_yes boolean) returns void language sql security definer set search_path = '' as $$
  update public.nudge set status = case when p_yes then 'delivered' else 'vetoed' end
    where about_friend_id = app.caller() and status = 'pending_preview';
$$;

create function public.set_nudges(p_quiet boolean, p_friendversaries boolean) returns void language sql security definer set search_path = '' as $$
  insert into public.reminder_settings (friend_id, quiet, friendversaries) values (app.caller(), coalesce(p_quiet, true), coalesce(p_friendversaries, true))
    on conflict (friend_id) do update set quiet = excluded.quiet, friendversaries = excluded.friendversaries;
$$;

-- ============================ live updates and notifications ============================

create function app.on_nudge() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform app.poke(array[new.about_friend_id, new.to_friend_id], 'reminders');
  if new.status = 'pending_preview' then
    perform app.queue_push(array[new.about_friend_id], 'check_me', null, null, new.about_friend_id, 'check_me:' || new.created_at::date);
  elsif new.status = 'delivered' then
    perform app.queue_push(array[new.to_friend_id], 'check_on', null, null, new.about_friend_id, 'check_on:' || new.id);
  end if;
  return null;
end $$;
create trigger tell_people after insert or update on public.nudge for each row execute function app.on_nudge();

create function app.on_quiet_pick() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform app.poke(array[new.friend_id], 'reminders');
  return null;
end $$;
create trigger tell_me after insert or update on app.quiet_pick for each row execute function app.on_quiet_pick();

alter table app.push drop constraint push_type_check;
alter table app.push add constraint push_type_check
  check (type in ('message', 'plan_new', 'plan_vote', 'plan_locked', 'plan_tomorrow', 'plan_after', 'win', 'request', 'check_me', 'check_on'));

-- As before, plus 'check_me' and 'check_on', which people opted in to.
create or replace function app.wants_push(p_friend_id bigint, p_type text, p_group_id bigint) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from app.push_device where friend_id = p_friend_id)
    and coalesce((select case p_type when 'message' then messages when 'win' then wins when 'request' then requests
                    when 'check_me' then true when 'check_on' then true else plans end
                  from app.push_settings where friend_id = p_friend_id), true)
    and (p_group_id is null or (app.is_member(p_group_id, p_friend_id)
         and not exists (select 1 from app.push_chat where friend_id = p_friend_id and group_id = p_group_id and muted)));
$$;

-- As in 20261231150000_did_you_go.sql, plus 'check_me' and 'check_on'.
create or replace function public.claim_pushes() returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  due bigint[];
  out jsonb;
begin
  -- Two copies of the service overlap during a deploy; one at a time.
  if not pg_try_advisory_xact_lock(hashtext('claim_pushes')) then return '[]'; end if;
  if not exists (select 1 from app.push where sent_at is null and send_after <= now()) then return '[]'; end if;

  delete from app.push where sent_at < now() - interval '14 days' or (sent_at is null and send_after < now() - interval '1 day');
  -- Things that stopped mattering while they waited.
  delete from app.push p where p.sent_at is null and p.send_after <= now() and (
    not app.wants_push(p.friend_id, p.type, p.group_id)
    or case p.type
      when 'message' then exists (select 1 from app.push_chat c where c.friend_id = p.friend_id and c.group_id = p.group_id and c.seen_at >= p.created_at)
      when 'plan_new' then not exists (select 1 from public.plan where id = p.plan_id and status = 'open')
        or exists (select 1 from public.plan_vote v where v.plan_id = p.plan_id and v.friend_id = p.friend_id)
        or exists (select 1 from app.push o where o.friend_id = p.friend_id and o.plan_id = p.plan_id and o.type = 'plan_vote' and o.sent_at is null)
      when 'plan_vote' then not exists (select 1 from public.plan where id = p.plan_id and status = 'open')
        or exists (select 1 from public.plan_vote v where v.plan_id = p.plan_id and v.friend_id = p.friend_id)
      when 'plan_tomorrow' then not exists (select 1 from public.plan join public.plan_option o on o.id = confirmed_option_id
        where plan.id = p.plan_id and o.starts_at > now())
      when 'plan_after' then exists (select 1 from public.plan_outcome o where o.plan_id = p.plan_id and o.friend_id = p.friend_id)
      when 'check_me' then not exists (select 1 from public.nudge n where n.about_friend_id = p.friend_id and n.status = 'pending_preview')
      when 'check_on' then not app.are_friends(p.friend_id, p.about_id) or app.last_active(p.about_id) > p.created_at
      when 'request' then not exists (select 1 from public.friendship f where f.from_id = p.about_id and f.to_id = p.friend_id and f.status = 'pending')
      else false end);

  due := array(
    select p.id from app.push p
    where p.sent_at is null and p.send_after <= now() and coalesce(p.leased_until, '-infinity') < now()
      and not app.is_quiet(p.friend_id)
      -- A busy chat gets one notification every 5 minutes, not one a message.
      and not (p.type = 'message' and exists (select 1 from app.push o
        where o.friend_id = p.friend_id and o.group_id = p.group_id and o.type = 'message' and o.sent_at > now() - interval '5 minutes')));
  update app.push set leased_until = now() + interval '2 minutes' where id = any (due);

  with bundle as (
    select p.friend_id, p.type, p.plan_id,
           case when p.type = 'message' then p.group_id end as chat,
           array_agg(p.id order by p.id) as ids, count(*) as n, count(distinct p.about_id) as people,
           (array_agg(p.group_id order by p.id desc))[1] as group_id,
           (array_agg(split_part(btrim(f.name), ' ', 1) order by p.id desc))[1] as who
    from app.push p left join public.friend f on f.id = p.about_id
    where p.id = any (due)
    group by 1, 2, 3, 4
  ), named as (
    select b.*, g.is_direct,
           case when g.is_direct then coalesce((select split_part(btrim(f.name), ' ', 1) from public.membership m join public.friend f on f.id = m.friend_id
                                                where m.group_id = g.id and m.friend_id <> b.friend_id), 'Waggle')
                else g.name end as chat_name,
           (select (o.starts_at at time zone app.zone(b.friend_id))::date = (now() at time zone app.zone(b.friend_id))::date
              from public.plan pl join public.plan_option o on o.id = pl.confirmed_option_id where pl.id = b.plan_id) as is_today
    from bundle b left join public.friend_group g on g.id = b.group_id
  )
  select jsonb_agg(jsonb_build_object(
    'ids', ids,
    'title', case type
      when 'win' then case when people > 1 then people || ' friends shared wins' when n > 1 then who || ' shared ' || n || ' wins' else who || ' shared a win' end
      when 'request' then case when people > 1 then people || ' new friend requests' else who || ' wants to be friends' end
      when 'check_me' then 'Want a friend to check in?'
      when 'check_on' then who || ' might like to hear from you'
      else chat_name end,
    'body', case type
      when 'message' then case
        when is_direct then case when n > 1 then n || ' new messages' else 'Sent you a message' end
        when people > 1 then n || ' new messages'
        else case when n > 1 then n || ' new messages from ' else 'New message from ' end || who end
      when 'plan_new' then 'There’s a new plan. Tap to see the options and vote.'
      when 'plan_vote' then 'Your vote could lock in the plan.'
      when 'plan_locked' then 'It’s a plan! Tap to see what won.'
      when 'plan_tomorrow' then case when is_today then 'Your plan is today. Tap for the details.' else 'Your plan is tomorrow. Tap for the details.' end
      when 'plan_after' then 'Did your plan happen? Tap to say.'
      when 'check_me' then 'It’s been quiet. Tap to choose.'
      when 'check_on' then 'Tap to say hi.'
      when 'win' then 'Tap to see it and cheer them on.'
      else 'Tap to answer.' end,
    'url', case when type = 'request' then '/friends' when type in ('plan_after', 'check_me', 'check_on') then '/' else '/group?chat=' || group_id end,
    'tag', case type when 'message' then 'chat-' || group_id when 'win' then 'wins' when 'request' then 'requests' when 'check_me' then type when 'check_on' then type else 'plan-' || plan_id end,
    'devices', (select jsonb_agg(jsonb_build_object('endpoint', d.endpoint, 'p256dh', d.p256dh, 'auth', d.auth))
                from app.push_device d where d.friend_id = named.friend_id)
  )) into out from named;
  return coalesce(out, '[]');
end $$;

-- ============================ permissions ============================

revoke all on app.quiet_pick from public, anon, authenticated;
revoke all on function
  app.on_check_setting(), app.last_active(bigint), app.last_talked(bigint, bigint), app.on_nudge(), app.on_quiet_pick(),
  public.find_nudges(), public.my_nudges(), public.hide_nudge(text), public.answer_check(boolean), public.set_nudges(boolean, boolean)
from public, anon, authenticated;
grant execute on function public.find_nudges() to service_role;
grant execute on function public.my_nudges(), public.hide_nudge(text), public.answer_check(boolean), public.set_nudges(boolean, boolean) to authenticated;
