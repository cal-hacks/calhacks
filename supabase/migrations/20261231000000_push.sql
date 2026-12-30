-- Push notifications. The database decides who hears about what and when; the
-- agent service only delivers (agent/agent_service/push.py).
--
-- Triggers put a row in app.push for each person and thing. Every few seconds
-- the agent service claims what's due, already worded and bundled, sends it to
-- the person's devices, and reports back. Rows wait here if it's asleep.
--
-- Notifications show on locked screens, so they name people and chats but
-- never quote a message, goal or plan.

-- ============================ tables ============================
-- In `app`, so no API can read them; everything goes through functions below.

-- A browser (or Home Screen app) that said yes to notifications.
create table app.push_device (
  id bigint generated always as identity primary key,
  friend_id bigint not null references public.friend (id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);
create index on app.push_device (friend_id);

-- No row means the defaults.
create table app.push_settings (
  friend_id bigint primary key references public.friend (id) on delete cascade,
  messages boolean not null default true,
  plans boolean not null default true,
  wins boolean not null default true,
  requests boolean not null default true,
  -- Hours of the day where the person lives. Quiet runs from the start of the
  -- first to the start of the second, usually past midnight.
  quiet boolean not null default true,
  quiet_from smallint not null default 22 check (quiet_from between 0 and 23),
  quiet_to smallint not null default 8 check (quiet_to between 0 and 23)
);

create table app.push_chat (
  friend_id bigint not null references public.friend (id) on delete cascade,
  group_id bigint not null references public.friend_group (id) on delete cascade,
  muted boolean not null default false,
  seen_at timestamptz, -- when they last had this chat open
  primary key (friend_id, group_id)
);
create index on app.push_chat (group_id);

create table app.push (
  id bigint generated always as identity primary key,
  friend_id bigint not null references public.friend (id) on delete cascade, -- who to tell
  type text not null check (type in ('message', 'plan_new', 'plan_vote', 'plan_locked', 'plan_tomorrow', 'win', 'request')),
  group_id bigint references public.friend_group (id) on delete cascade,
  plan_id bigint references public.plan (id) on delete cascade,
  about_id bigint references public.friend (id) on delete cascade,
  once text, -- the same thing is never queued twice for one person
  created_at timestamptz not null default now(),
  send_after timestamptz not null default now(),
  leased_until timestamptz, -- being sent; tried again after this if we never hear back
  sent_at timestamptz,
  unique (friend_id, once)
);
create index on app.push (send_after) where sent_at is null;
create index on app.push (group_id);
create index on app.push (plan_id);
create index on app.push (about_id);

-- ============================ helpers ============================

-- Where a friend lives, or UTC if their profile has no usable zone.
create function app.zone(p_friend_id bigint) returns text language plpgsql stable security definer set search_path = '' as $$
declare z text;
begin
  select timezone into z from public.friend where id = p_friend_id;
  perform now() at time zone z;
  return coalesce(z, 'UTC');
exception when invalid_parameter_value then
  return 'UTC';
end $$;

create function app.is_quiet(p_friend_id bigint) returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  s app.push_settings;
  h int := extract(hour from now() at time zone app.zone(p_friend_id));
begin
  select * into s from app.push_settings where friend_id = p_friend_id;
  if not coalesce(s.quiet, true) then return false; end if;
  s.quiet_from := coalesce(s.quiet_from, 22);
  s.quiet_to := coalesce(s.quiet_to, 8);
  if s.quiet_from <= s.quiet_to then return h >= s.quiet_from and h < s.quiet_to; end if;
  return h >= s.quiet_from or h < s.quiet_to;
end $$;

create function app.wants_push(p_friend_id bigint, p_type text, p_group_id bigint) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from app.push_device where friend_id = p_friend_id)
    and coalesce((select case p_type when 'message' then messages when 'win' then wins when 'request' then requests else plans end
                  from app.push_settings where friend_id = p_friend_id), true)
    and (p_group_id is null or (app.is_member(p_group_id, p_friend_id)
         and not exists (select 1 from app.push_chat where friend_id = p_friend_id and group_id = p_group_id and muted)));
$$;

create function app.queue_push(p_to bigint[], p_type text, p_group_id bigint, p_plan_id bigint, p_about_id bigint, p_once text, p_wait interval default '0') returns void language sql security definer set search_path = '' as $$
  insert into app.push (friend_id, type, group_id, plan_id, about_id, once, send_after)
    select distinct x, p_type, p_group_id, p_plan_id, p_about_id, p_once, now() + p_wait
    from unnest(p_to) x where app.wants_push(x, p_type, p_group_id)
    on conflict do nothing;
$$;

-- ============================ what sets one off ============================

create function app.on_push_event() returns trigger language plpgsql security definer set search_path = '' as $$
declare
  g bigint;
  everyone bigint[];
  starts timestamptz;
begin
  if tg_table_name = 'feed_item' then
    everyone := array_remove(app.members(new.group_id), new.friend_id);
    if new.kind = 'message' then
      -- A moment's wait, so someone reading along in the chat isn't pinged.
      perform app.queue_push(everyone, 'message', new.group_id, null, new.friend_id, null, '10 seconds');
    elsif new.kind in ('goal_hit', 'highlight') and new.friend_id <> 0 then
      -- A win is posted to every chat they share; tell each person once.
      perform app.queue_push(everyone, 'win', new.group_id, null, new.friend_id,
        'win:' || new.friend_id || ':' || new.local_date || ':' || md5(new.text));
    end if;

  elsif tg_table_name = 'plan' and tg_op = 'INSERT' then
    perform app.queue_push(app.members(new.group_id), 'plan_new', new.group_id, new.id, null, 'new:' || new.id);

  elsif tg_table_name = 'plan' then
    if new.status = 'confirmed' and old.status <> 'confirmed' then
      everyone := app.members(new.group_id);
      -- Whoever cast the deciding vote is looking at it.
      perform app.queue_push(array_remove(everyone, app.me()), 'plan_locked', new.group_id, new.id, null, 'locked:' || new.id);
      select starts_at into starts from public.plan_option where id = new.confirmed_option_id;
      -- At 6 pm the day before, where each person lives. Queued for everyone:
      -- they may turn notifications on by then, and it's checked again.
      insert into app.push (friend_id, type, group_id, plan_id, once, send_after)
        select x, 'plan_tomorrow', new.group_id, new.id, 'tomorrow:' || new.id, t.remind_at
        from unnest(everyone) x
        cross join lateral (select app.zone(x) as z) zone
        cross join lateral (select ((starts at time zone z)::date - 1 + time '18:00') at time zone z as remind_at) t
        where t.remind_at > now()
        on conflict do nothing;
    end if;

  elsif tg_table_name = 'plan_vote' then
    select group_id into g from public.plan where id = new.plan_id and status = 'open';
    everyone := app.members(g);
    -- One more vote for the leader is a majority, and this one wasn't yet.
    if (select 2 * max(n) <= cardinality(everyone) and 2 * (max(n) + 1) > cardinality(everyone)
        from (select count(*) as n from public.plan_vote where plan_id = new.plan_id group by option_id) c) then
      perform app.queue_push(
        array(select x from unnest(everyone) x where not exists (select 1 from public.plan_vote where plan_id = new.plan_id and friend_id = x)),
        'plan_vote', g, new.plan_id, null, 'vote:' || new.plan_id, '10 seconds');
    end if;

  elsif tg_table_name = 'friendship' and new.status = 'pending' then
    perform app.queue_push(array[new.to_id], 'request', null, null, new.from_id, null);
  end if;
  return null;
exception when others then
  -- A message or vote matters more than its notification.
  raise warning 'no notification for %: %', tg_table_name, sqlerrm;
  return null;
end $$;

create trigger push_people after insert on public.feed_item for each row execute function app.on_push_event();
create trigger push_people after insert or update of status on public.plan for each row execute function app.on_push_event();
create trigger push_people after insert or update on public.plan_vote for each row execute function app.on_push_event();
create trigger push_people after insert on public.friendship for each row execute function app.on_push_event();

-- ============================ for people ============================

create function public.notifications() returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  s app.push_settings;
begin
  select * into s from app.push_settings where friend_id = v;
  return jsonb_build_object(
    'messages', coalesce(s.messages, true), 'plans', coalesce(s.plans, true),
    'wins', coalesce(s.wins, true), 'requests', coalesce(s.requests, true),
    'quiet', coalesce(s.quiet, true), 'quiet_from', coalesce(s.quiet_from, 22), 'quiet_to', coalesce(s.quiet_to, 8),
    'muted', (select coalesce(jsonb_agg(group_id), '[]') from app.push_chat where friend_id = v and muted));
end $$;

create function public.set_notifications(p_messages boolean, p_plans boolean, p_wins boolean, p_requests boolean, p_quiet boolean, p_quiet_from int, p_quiet_to int) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if not coalesce(p_quiet_from between 0 and 23 and p_quiet_to between 0 and 23, false) then
    perform app.fail('quiet hours must be between 0 and 23');
  end if;
  insert into app.push_settings values (v, p_messages, p_plans, p_wins, p_requests, p_quiet, p_quiet_from, p_quiet_to)
    on conflict (friend_id) do update set messages = excluded.messages, plans = excluded.plans, wins = excluded.wins,
      requests = excluded.requests, quiet = excluded.quiet, quiet_from = excluded.quiet_from, quiet_to = excluded.quiet_to;
end $$;

create function public.mute_chat(p_group_id bigint, p_muted boolean) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if not app.is_member(p_group_id, v) then perform app.fail('you are not in this group'); end if;
  insert into app.push_chat (friend_id, group_id, muted) values (v, p_group_id, p_muted)
    on conflict (friend_id, group_id) do update set muted = excluded.muted;
end $$;

-- The chat is open in front of them: no need to notify about what's in it.
create function public.saw_chat(p_group_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if not app.is_member(p_group_id, v) then return; end if;
  insert into app.push_chat (friend_id, group_id, seen_at) values (v, p_group_id, now())
    on conflict (friend_id, group_id) do update set seen_at = excluded.seen_at;
end $$;

create function public.save_push_device(p_endpoint text, p_p256dh text, p_auth text) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  -- Our server posts to this address, so only the browsers' own push services.
  if char_length(p_endpoint) > 1000 or p_endpoint !~
     '^https://(fcm\.googleapis\.com|[a-z0-9.-]+\.push\.apple\.com|[a-z0-9.-]+\.push\.services\.mozilla\.com|[a-z0-9.-]+\.notify\.windows\.com)/' then
    perform app.fail('this browser’s notifications aren’t supported');
  end if;
  if p_p256dh !~ '^[A-Za-z0-9_-]{87}=?$' or p_auth !~ '^[A-Za-z0-9_-]{22}(==)?$' then perform app.fail('bad device keys'); end if;
  -- A shared browser belongs to whoever signed in last.
  insert into app.push_device (friend_id, endpoint, p256dh, auth) values (v, p_endpoint, p_p256dh, p_auth)
    on conflict (endpoint) do update set friend_id = excluded.friend_id, p256dh = excluded.p256dh, auth = excluded.auth;
  delete from app.push_device where friend_id = v
    and id not in (select id from app.push_device where friend_id = v order by id desc limit 10);
end $$;

create function public.remove_push_device(p_endpoint text) returns void language sql security definer set search_path = '' as $$
  delete from app.push_device where endpoint = p_endpoint and friend_id = app.caller();
$$;

-- ============================ agent service only ============================

-- What to send now: [{ids, title, body, url, tag, devices: [{endpoint, p256dh, auth}]}].
-- One entry is one notification, however many things it covers.
create function public.claim_pushes() returns jsonb language plpgsql security definer set search_path = '' as $$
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
      when 'win' then 'Tap to see it and cheer them on.'
      else 'Tap to answer.' end,
    'url', case when type = 'request' then '/friends' else '/group?chat=' || group_id end,
    'tag', case type when 'message' then 'chat-' || group_id when 'win' then 'wins' when 'request' then 'requests' else 'plan-' || plan_id end,
    'devices', (select jsonb_agg(jsonb_build_object('endpoint', d.endpoint, 'p256dh', d.p256dh, 'auth', d.auth))
                from app.push_device d where d.friend_id = named.friend_id)
  )) into out from named;
  return coalesce(out, '[]');
end $$;

-- p_sent: ids to settle. p_gone: endpoints whose browser took permission back.
create function public.finish_pushes(p_sent bigint[], p_gone text[]) returns void language sql security definer set search_path = '' as $$
  update app.push set sent_at = now() where id = any (p_sent);
  delete from app.push_device where endpoint = any (p_gone);
$$;

-- The key pair that proves to browsers' push services that a notification is
-- ours. Devices are tied to it, so the first one made is kept forever.
alter table public.secret drop constraint secret_key_check;
alter table public.secret add constraint secret_key_check check (key in ('google_tokens', 'canvas_logins', 'vapid_key'));

create function public.keep_vapid_key(p_value text) returns text language sql security definer set search_path = '' as $$
  insert into public.secret (key, value) values ('vapid_key', p_value) on conflict (key) do nothing;
  select value from public.secret where key = 'vapid_key';
$$;

-- ============================ permissions ============================

revoke all on all tables in schema app from public, anon, authenticated;
revoke all on function
  app.zone(bigint), app.is_quiet(bigint), app.wants_push(bigint, text, bigint), app.on_push_event(),
  app.queue_push(bigint[], text, bigint, bigint, bigint, text, interval),
  public.notifications(), public.set_notifications(boolean, boolean, boolean, boolean, boolean, int, int),
  public.mute_chat(bigint, boolean), public.saw_chat(bigint), public.save_push_device(text, text, text),
  public.remove_push_device(text), public.claim_pushes(), public.finish_pushes(bigint[], text[]), public.keep_vapid_key(text)
from public, anon, authenticated;
grant execute on function
  public.notifications(), public.set_notifications(boolean, boolean, boolean, boolean, boolean, int, int),
  public.mute_chat(bigint, boolean), public.saw_chat(bigint), public.save_push_device(text, text, text),
  public.remove_push_device(text)
to authenticated;
grant execute on function public.claim_pushes(), public.finish_pushes(bigint[], text[]), public.keep_vapid_key(text) to service_role;
