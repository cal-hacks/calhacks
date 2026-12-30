-- Waggle's database: tables, who may read what, and every action.
--
-- Two kinds of caller:
-- - A signed-in person (role `authenticated`), tied to one `friend` row by
--   friend.user_id. They read tables through row level security and change
--   things only by calling the functions below.
-- - The agent service (role `service_role`, the secret key), which reads
--   everything and may act for a friend by passing p_friend_id.
-- Signed-out callers (role `anon`) get nothing.
--
-- An id of 0 means "none" (ids start at 1).

create schema app; -- helpers; not exposed through the API

-- ============================ tables ============================

create table public.friend (
  id bigint generated always as identity primary key,
  user_id uuid unique references auth.users (id) on delete cascade,
  -- The demo cast (supabase/demo.sql): people nobody signs in as, voiced by
  -- the agent service. Everyone else always has a sign-in.
  is_cast boolean not null default false,
  username text not null unique,
  name text not null,
  city text not null default '',
  timezone text not null default '', -- IANA, e.g. America/New_York
  avatar text not null default '',
  onboarded boolean not null default false,
  created_at timestamptz not null default now(),
  check (is_cast = (user_id is null))
);

-- A request from from_id to to_id; accepted makes them friends. One row a pair.
create table public.friendship (
  id bigint generated always as identity primary key,
  from_id bigint not null references public.friend (id) on delete cascade,
  to_id bigint not null references public.friend (id) on delete cascade,
  status text not null check (status in ('pending', 'accepted')),
  created_at timestamptz not null default now(),
  check (from_id <> to_id)
);
create unique index friendship_pair on public.friendship (least(from_id, to_id), greatest(from_id, to_id));
create index on public.friendship (from_id);
create index on public.friendship (to_id);

-- A chat: a 1:1 between two friends (is_direct) or a group made of friends.
create table public.friend_group (
  id bigint generated always as identity primary key,
  name text not null,
  is_direct boolean not null default false
);

create table public.membership (
  id bigint generated always as identity primary key,
  group_id bigint not null references public.friend_group (id) on delete cascade,
  friend_id bigint not null references public.friend (id) on delete cascade,
  unique (group_id, friend_id)
);
create index on public.membership (friend_id);

create table public.consent (
  id bigint generated always as identity primary key,
  friend_id bigint not null references public.friend (id) on delete cascade,
  source text not null check (source in ('calendar', 'canvas', 'health', 'screen_time', 'photos')),
  share_level text not null check (share_level in ('highlights', 'planning_only', 'off')),
  unique (friend_id, source)
);

create table public.friend_settings (
  friend_id bigint primary key references public.friend (id) on delete cascade,
  roast_ok boolean not null default false,
  check_on_me boolean not null default false,
  trusted_friend_ids bigint[] not null default '{}',
  nudge_preview boolean not null default true
);

create table public.nudge (
  id bigint generated always as identity primary key,
  about_friend_id bigint not null references public.friend (id) on delete cascade,
  to_friend_id bigint not null references public.friend (id) on delete cascade,
  text text not null,
  status text not null check (status in ('pending_preview', 'delivered', 'vetoed')),
  created_at timestamptz not null default now()
);
create index on public.nudge (about_friend_id);
create index on public.nudge (to_friend_id);

create table public.stat (
  id bigint generated always as identity primary key,
  friend_id bigint not null references public.friend (id) on delete cascade,
  type text not null, -- steps | sleep | workout | screen_time | canvas_deadlines | ...
  value text not null, -- JSON
  recorded_at timestamptz not null,
  source text not null check (source in ('shortcut', 'upload', 'calendar', 'canvas', 'manual', 'seed'))
);
create index on public.stat (friend_id);

create table public.photo (
  id bigint generated always as identity primary key,
  friend_id bigint not null references public.friend (id) on delete cascade,
  place_name text not null,
  taken_at timestamptz not null,
  obscurity_score double precision not null check (obscurity_score between 0 and 1),
  caption text not null
);
create index on public.photo (friend_id);

create table public.photo_location (
  photo_id bigint primary key references public.photo (id) on delete cascade,
  lat double precision not null,
  lng double precision not null
);

create table public.free_block (
  id bigint generated always as identity primary key,
  friend_id bigint not null references public.friend (id) on delete cascade,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  check (ends_at > starts_at)
);
create index on public.free_block (friend_id);

-- Proves which friend an iOS Shortcut or upload is from. Only the SHA-256
-- hash is kept; the token stays on the person's device.
create table public.ingest_token (
  friend_id bigint primary key references public.friend (id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now()
);

-- The agent service's saved logins (Google refresh tokens, Canvas tokens).
create table public.secret (
  key text primary key check (key in ('google_tokens', 'canvas_logins')),
  value text not null, -- JSON
  updated_at timestamptz not null default now()
);

create table public.goal (
  id bigint generated always as identity primary key,
  friend_id bigint not null references public.friend (id) on delete cascade,
  description text not null,
  target double precision not null check (target > 0),
  progress double precision not null default 0 check (progress >= 0),
  status text not null default 'active' check (status in ('active', 'done'))
);
create index on public.goal (friend_id);

create table public.checkin (
  id bigint generated always as identity primary key,
  friend_id bigint not null references public.friend (id) on delete cascade,
  text text not null,
  created_at timestamptz not null default now(),
  source text not null check (source in ('app', 'asi_one'))
);
create index on public.checkin (friend_id);

-- A chat's stream: friends' messages and agent posts.
create table public.feed_item (
  id bigint generated always as identity primary key,
  group_id bigint not null references public.friend_group (id) on delete cascade,
  friend_id bigint not null default 0, -- author, or who an agent post is about; 0 for the whole chat
  kind text not null check (kind in ('message', 'highlight', 'goal_hit', 'obscure_place', 'roast', 'plan_proposal', 'plan_locked')),
  text text not null,
  created_by text not null check (created_by in ('agent', 'friend')),
  reply_to_id bigint not null default 0,
  created_at timestamptz not null default now(),
  local_date text not null default '' -- YYYY-MM-DD where the friend lives; '' if not limited
);
create index on public.feed_item (group_id, id);
create index on public.feed_item (friend_id);

create table public.reaction (
  id bigint generated always as identity primary key,
  feed_item_id bigint not null references public.feed_item (id) on delete cascade,
  friend_id bigint not null references public.friend (id) on delete cascade,
  emoji text not null,
  unique (feed_item_id, friend_id, emoji)
);

create table public.plan (
  id bigint generated always as identity primary key,
  group_id bigint not null references public.friend_group (id) on delete cascade,
  title text not null,
  status text not null default 'open' check (status in ('open', 'confirmed', 'cancelled')),
  confirmed_option_id bigint not null default 0,
  created_at timestamptz not null default now()
);
create index on public.plan (group_id);

create table public.plan_option (
  id bigint generated always as identity primary key,
  plan_id bigint not null references public.plan (id) on delete cascade,
  label text not null,
  detail text not null default '',
  starts_at timestamptz
);
create index on public.plan_option (plan_id);

create table public.plan_vote (
  id bigint generated always as identity primary key,
  plan_id bigint not null references public.plan (id) on delete cascade,
  friend_id bigint not null references public.friend (id) on delete cascade,
  option_id bigint not null references public.plan_option (id) on delete cascade,
  unique (plan_id, friend_id)
);

-- What the agents are doing, for the Agent Network screen. Lines can quote
-- chats and things an agent then chose not to share.
create table public.agent_event (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('trigger', 'request', 'reply', 'think', 'search', 'post', 'vote', 'react', 'say')),
  actor_friend_id bigint not null default 0, -- 0 for the coordinator
  target_friend_id bigint not null default 0,
  group_id bigint not null default 0,
  text text not null,
  detail text not null default '',
  created_at timestamptz not null default now()
);

-- Goes up whenever something an agent might act on changes, so the agent
-- service can ask "anything new?" cheaply instead of re-reading everything.
create table app.pulse (one boolean primary key default true check (one), n bigint not null default 0);
insert into app.pulse default values;

-- ============================ helpers ============================

create function app.fail(message text) returns void language plpgsql set search_path = '' as $$
begin
  raise exception using errcode = 'P0001', message = message;
end $$;

-- The signed-in person's friend id, or null.
create function app.me() returns bigint language sql stable security definer set search_path = '' as $$
  select id from public.friend where user_id = (select auth.uid());
$$;

create function app.my_groups() returns setof bigint language sql stable security definer set search_path = '' as $$
  select group_id from public.membership where friend_id = app.me();
$$;

create function app.is_agent() returns boolean language sql stable set search_path = '' as $$
  select coalesce(current_setting('role', true), '') = 'service_role';
$$;

-- The caller's own friend id; fails if they haven't signed up.
create function app.caller() returns bigint language plpgsql stable security definer set search_path = '' as $$
declare v bigint := app.me();
begin
  if v is null then perform app.fail('finish signing up first'); end if;
  return v;
end $$;

create function app.need_friend(p_id bigint) returns bigint language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.friend where id = p_id) then perform app.fail('no friend with id ' || coalesce(p_id::text, 'null')); end if;
  return p_id;
end $$;

-- The agent acts for p_friend_id; a person acts as themself (0 or their own id).
create function app.acting(p_friend_id bigint) returns bigint language plpgsql stable security definer set search_path = '' as $$
declare v bigint;
begin
  if app.is_agent() then
    if coalesce(p_friend_id, 0) = 0 then perform app.fail('the agent must pass a friend id'); end if;
    return app.need_friend(p_friend_id);
  end if;
  v := app.caller();
  if coalesce(p_friend_id, 0) not in (0, v) then perform app.fail('you can only change your own data'); end if;
  return v;
end $$;

create function app.clean(p_text text, p_field text default 'text') returns text language plpgsql immutable set search_path = '' as $$
declare v text := btrim(coalesce(p_text, ''), E' \t\r\n');
begin
  if v = '' then perform app.fail(p_field || ' is empty'); end if;
  if char_length(v) > 500 then perform app.fail(p_field || ' is over 500 characters'); end if;
  return v;
end $$;

create function app.clean_username(p_raw text) returns text language plpgsql immutable set search_path = '' as $$
declare v text := regexp_replace(lower(btrim(coalesce(p_raw, ''))), '^@', '');
begin
  if v !~ '^[a-z0-9._]{3,24}$' then
    perform app.fail('usernames are 3–24 characters: letters, numbers, dots, underscores');
  end if;
  return v;
end $$;

create function app.is_member(p_group_id bigint, p_friend_id bigint) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.membership where group_id = p_group_id and friend_id = p_friend_id);
$$;

create function app.are_friends(a bigint, b bigint) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.friendship
    where status = 'accepted' and ((from_id = a and to_id = b) or (from_id = b and to_id = a)));
$$;

create function app.direct_chat(a bigint, b bigint) returns bigint language sql stable security definer set search_path = '' as $$
  select g.id from public.friend_group g
  join public.membership x on x.group_id = g.id and x.friend_id = a
  join public.membership y on y.group_id = g.id and y.friend_id = b
  where g.is_direct limit 1;
$$;

create function app.share_level(p_friend_id bigint, p_source text) returns text language sql stable security definer set search_path = '' as $$
  select coalesce((select share_level from public.consent where friend_id = p_friend_id and source = p_source), 'off');
$$;

-- Everything is opt-in: new people start with every source off.
create function app.create_defaults(p_friend_id bigint) returns void language sql security definer set search_path = '' as $$
  insert into public.consent (friend_id, source, share_level)
    select p_friend_id, s, 'off' from unnest(array['calendar', 'canvas', 'health', 'screen_time', 'photos']) s;
  insert into public.friend_settings (friend_id) values (p_friend_id);
$$;

-- Accepts a friendship and opens the pair's 1:1 chat.
create function app.befriend(p_from bigint, p_to bigint) returns void language plpgsql security definer set search_path = '' as $$
declare chat bigint;
begin
  update public.friendship set status = 'accepted'
    where (from_id = p_from and to_id = p_to) or (from_id = p_to and to_id = p_from);
  if not found then
    insert into public.friendship (from_id, to_id, status) values (p_from, p_to, 'accepted');
  end if;
  if app.direct_chat(p_from, p_to) is null then
    insert into public.friend_group (name, is_direct) values ('', true) returning id into chat;
    insert into public.membership (group_id, friend_id) values (chat, p_from), (chat, p_to);
  end if;
end $$;

-- What a demo cast member says when befriended. Does nothing unless
-- supabase/demo.sql replaces it.
create function app.greet(p_cast_id bigint, p_other_id bigint) returns void language sql set search_path = '' as $$ select $$;

create function app.check_reply_to(p_group_id bigint, p_reply_to_id bigint) returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if coalesce(p_reply_to_id, 0) <> 0
     and not exists (select 1 from public.feed_item where id = p_reply_to_id and group_id = p_group_id) then
    perform app.fail('reply target is not in this group');
  end if;
end $$;

-- ============================ live updates ============================
--
-- Each person listens on their own private channel, friend:<id>. A message
-- only names what changed ("feed", "plans", ...); the app then reads it again
-- under its normal permissions, so nothing private travels on the channel.

create function app.poke(p_friend_ids bigint[], p_what text) returns void language plpgsql security definer set search_path = '' as $$
declare f bigint;
begin
  for f in select distinct x from unnest(p_friend_ids) x where x > 0 loop
    perform realtime.send(jsonb_build_object('what', p_what), 'changed', 'friend:' || f, true);
  end loop;
end $$;

create function app.members(p_group_id bigint) returns bigint[] language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(friend_id), '{}') from public.membership where group_id = p_group_id;
$$;

-- The changed row as JSON, so one function can serve every table.
create function app.on_change() returns trigger language plpgsql security definer set search_path = '' as $$
declare
  r jsonb := to_jsonb(case when tg_op = 'DELETE' then old else new end);
  g bigint;
begin
  case tg_table_name
    when 'feed_item' then
      -- A deletion (someone left for good) needs a full reload.
      perform app.poke(app.members((r ->> 'group_id')::bigint), case when tg_op = 'INSERT' then 'feed' else 'social' end);
    when 'reaction' then
      select group_id into g from public.feed_item where id = (r ->> 'feed_item_id')::bigint;
      perform app.poke(app.members(g), 'reactions');
    when 'plan' then
      perform app.poke(app.members((r ->> 'group_id')::bigint), 'plans');
    when 'plan_vote' then
      select group_id into g from public.plan where id = (r ->> 'plan_id')::bigint;
      perform app.poke(app.members(g), 'plans');
    when 'membership' then
      perform app.poke(app.members((r ->> 'group_id')::bigint) || (r ->> 'friend_id')::bigint, 'social');
    when 'friendship' then
      perform app.poke(array[(r ->> 'from_id')::bigint, (r ->> 'to_id')::bigint], 'social');
    when 'friend' then
      perform app.poke(
        (select coalesce(array_agg(case when from_id = (r ->> 'id')::bigint then to_id else from_id end), '{}')
           from public.friendship where (r ->> 'id')::bigint in (from_id, to_id)) || (r ->> 'id')::bigint, 'social');
    when 'agent_event' then
      g := (r ->> 'group_id')::bigint;
      perform app.poke(
        case when g <> 0 then app.members(g)
             else array[(r ->> 'actor_friend_id')::bigint, (r ->> 'target_friend_id')::bigint] end, 'agents');
    else -- goal, consent, friend_settings
      perform app.poke(array[(r ->> 'friend_id')::bigint], 'me');
  end case;
  return null;
end $$;

create function app.on_beat() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update app.pulse set n = n + 1 where one; -- Supabase refuses an update without a where
  return null;
end $$;

do $$
declare t text;
begin
  foreach t in array array['feed_item', 'reaction', 'plan', 'plan_vote', 'membership', 'friendship', 'friend', 'goal', 'consent', 'friend_settings'] loop
    execute format('create trigger tell_people after insert or update or delete on public.%I for each row execute function app.on_change()', t);
  end loop;
  -- Old events are trimmed on every insert; nobody needs to hear about that.
  create trigger tell_people after insert on public.agent_event for each row execute function app.on_change();
  foreach t in array array['friend', 'friend_group', 'membership', 'checkin', 'goal', 'feed_item', 'stat', 'photo', 'plan', 'plan_vote'] loop
    execute format('create trigger beat after insert or update or delete on public.%I for each statement execute function app.on_beat()', t);
  end loop;
end $$;

-- ============================ who may read what ============================

do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

create policy "your own profile" on public.friend for select to authenticated
  using (user_id = (select auth.uid()));
create policy "requests and friendships you're part of" on public.friendship for select to authenticated
  using ((select app.me()) in (from_id, to_id));
create policy "chats you're in" on public.friend_group for select to authenticated
  using (id in (select app.my_groups()));
create policy "who's in your chats" on public.membership for select to authenticated
  using (group_id in (select app.my_groups()));
create policy "messages in your chats" on public.feed_item for select to authenticated
  using (group_id in (select app.my_groups()));
create policy "reactions in your chats" on public.reaction for select to authenticated
  using (exists (select 1 from public.feed_item f where f.id = feed_item_id and f.group_id in (select app.my_groups())));
create policy "plans in your chats" on public.plan for select to authenticated
  using (group_id in (select app.my_groups()));
create policy "plan options in your chats" on public.plan_option for select to authenticated
  using (exists (select 1 from public.plan p where p.id = plan_id and p.group_id in (select app.my_groups())));
create policy "plan votes in your chats" on public.plan_vote for select to authenticated
  using (exists (select 1 from public.plan p where p.id = plan_id and p.group_id in (select app.my_groups())));
create policy "your own goals" on public.goal for select to authenticated
  using (friend_id = (select app.me()));
create policy "your own consent" on public.consent for select to authenticated
  using (friend_id = (select app.me()));
create policy "your own settings" on public.friend_settings for select to authenticated
  using (friend_id = (select app.me()));
create policy "nudges about you to review, or delivered to you" on public.nudge for select to authenticated
  using ((about_friend_id = (select app.me()) and status = 'pending_preview')
      or (to_friend_id = (select app.me()) and status = 'delivered'));
-- An event with no chat can hold things an agent then chose not to post, so
-- only the person it's about sees it.
create policy "agent activity in your chats, and your own agent's" on public.agent_event for select to authenticated
  using (case when group_id = 0 then (select app.me()) in (actor_friend_id, target_friend_id)
              else group_id in (select app.my_groups()) end);
-- stat, photo, photo_location, free_block, checkin, ingest_token and secret
-- have no policy: only the agent service reads them.

create policy "listen to your own channel" on realtime.messages for select to authenticated
  using ((select realtime.topic()) = 'friend:' || (select app.me()));

-- Everyone signed up, so people can find each other. Where someone lives is
-- only for their friends.
create function public.people()
returns table (id bigint, username text, name text, avatar text, city text, timezone text)
language sql stable security definer set search_path = '' as $$
  with me as (select app.me() as id)
  select f.id, f.username, f.name, f.avatar,
         case when c.close then f.city else '' end,
         case when c.close then f.timezone else '' end
  from me
  cross join public.friend f
  cross join lateral (select f.id = me.id or app.are_friends(me.id, f.id) as close) c
  where me.id is not null;
$$;

-- ============================ people ============================

-- A new person: no friends and no chats yet.
create function public.register(p_username text, p_name text, p_city text, p_timezone text, p_avatar text)
returns bigint language plpgsql security definer set search_path = '' as $$
declare new_id bigint;
begin
  if (select auth.uid()) is null then perform app.fail('sign in first'); end if;
  if app.me() is not null then perform app.fail('you already joined'); end if;
  insert into public.friend (user_id, username, name, city, timezone, avatar)
    values ((select auth.uid()), app.clean_username(p_username), app.clean(p_name, 'name'),
            left(btrim(coalesce(p_city, '')), 100), left(btrim(coalesce(p_timezone, '')), 60), left(btrim(coalesce(p_avatar, '')), 16))
    returning id into new_id;
  perform app.create_defaults(new_id);
  return new_id;
exception when unique_violation then
  perform app.fail('that username is taken');
end $$;

create function public.set_username(p_username text) returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.friend set username = app.clean_username(p_username) where id = app.caller();
exception when unique_violation then
  perform app.fail('that username is taken');
end $$;

create function public.update_profile(p_name text, p_city text, p_timezone text, p_avatar text) returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.friend f set
    name = app.clean(p_name, 'name'), city = left(btrim(coalesce(p_city, '')), 100),
    timezone = left(btrim(coalesce(p_timezone, '')), 60), avatar = left(btrim(coalesce(p_avatar, '')), 16)
  where f.id = app.caller()
    -- Saving the same profile again shouldn't wake everyone's app.
    and (f.name, f.city, f.timezone, f.avatar) is distinct from
        (btrim(p_name), btrim(coalesce(p_city, '')), btrim(coalesce(p_timezone, '')), btrim(coalesce(p_avatar, '')));
end $$;

create function public.complete_onboarding() returns void language sql security definer set search_path = '' as $$
  update public.friend set onboarded = true where id = app.caller() and not onboarded;
$$;

-- Removes one person and everything tied to them: friendships, their 1:1
-- chats, their messages, reactions, votes, agent posts about them, goals,
-- stats, photos, settings, tokens and their sign-in. Group chats carry on
-- without them. Most of it cascades; this trigger does the rest, so deleting
-- someone in the Supabase dashboard is just as thorough.
create function app.on_leaving() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.friend_group g using public.membership m
    where m.group_id = g.id and m.friend_id = old.id and (g.is_direct or cardinality(app.members(g.id)) = 1);
  delete from public.feed_item where friend_id = old.id;
  delete from public.agent_event where old.id in (actor_friend_id, target_friend_id);
  update public.friend_settings set trusted_friend_ids = array_remove(trusted_friend_ids, old.id)
    where old.id = any (trusted_friend_ids)
      -- When several people go at once, some may be gone already.
      and friend_id in (select id from public.friend);
  return old;
end $$;
create trigger leaving before delete on public.friend for each row execute function app.on_leaving();

-- People delete themselves (p_friend_id 0); the agent by id.
create function public.delete_account(p_friend_id bigint default 0) returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.acting(p_friend_id);
  login uuid;
begin
  delete from public.friend where id = v returning user_id into login;
  if login is not null then delete from auth.users where id = login; end if;
end $$;

-- ============================ friends and chats ============================

-- Asks p_to_id to be friends. If they already asked, this accepts. The demo
-- cast accept at once, since nobody is there to tap Accept.
create function public.send_friend_request(p_to_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  existing public.friendship;
  cast_member boolean;
begin
  perform app.need_friend(p_to_id);
  if p_to_id = v then perform app.fail('you cannot add yourself'); end if;
  select * into existing from public.friendship
    where (from_id = v and to_id = p_to_id) or (from_id = p_to_id and to_id = v) for update;
  if existing.status = 'accepted' then perform app.fail('you are already friends'); end if;
  if existing.from_id = v then perform app.fail('request already sent'); end if;
  select is_cast into cast_member from public.friend where id = p_to_id;
  if existing.id is not null or cast_member then
    perform app.befriend(p_to_id, v);
    perform app.greet(p_to_id, v);
  else
    insert into public.friendship (from_id, to_id, status) values (v, p_to_id, 'pending');
  end if;
exception when unique_violation then
  perform app.fail('request already sent'); -- both asked at the same moment
end $$;

create function public.accept_friend_request(p_from_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if not exists (select 1 from public.friendship where from_id = p_from_id and to_id = v and status = 'pending') then
    perform app.fail('no request from them');
  end if;
  perform app.befriend(p_from_id, v);
  perform app.greet(p_from_id, v);
end $$;

-- Declines, cancels or unfriends. Unfriending also closes the 1:1 chat.
create function public.remove_friend(p_friend_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  delete from public.friendship
    where (from_id = v and to_id = p_friend_id) or (from_id = p_friend_id and to_id = v);
  if not found then perform app.fail('you are not connected'); end if;
  delete from public.friend_group where id = app.direct_chat(v, p_friend_id);
end $$;

create function public.create_group(p_name text, p_friend_ids bigint[]) returns bigint language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  others bigint[] := array(select distinct x from unnest(p_friend_ids) x where x <> v);
  o bigint;
  new_id bigint;
begin
  if cardinality(others) = 0 then perform app.fail('add at least one friend'); end if;
  if cardinality(others) + 1 > 20 then perform app.fail('groups hold up to 20 people'); end if;
  foreach o in array others loop
    if not app.are_friends(v, o) then perform app.fail('friend ' || o || ' is not your friend'); end if;
  end loop;
  insert into public.friend_group (name) values (app.clean(p_name, 'name')) returning id into new_id;
  insert into public.membership (group_id, friend_id) select new_id, x from unnest(v || others) x;
  return new_id;
end $$;

create function public.add_group_member(p_group_id bigint, p_friend_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if not app.is_member(p_group_id, v) then perform app.fail('you are not in this group'); end if;
  if (select is_direct from public.friend_group where id = p_group_id for update) then
    perform app.fail('1:1 chats stay 1:1; make a group instead');
  end if;
  if not app.are_friends(v, p_friend_id) then perform app.fail('you can only add your friends'); end if;
  if app.is_member(p_group_id, p_friend_id) then perform app.fail('they are already in this group'); end if;
  if cardinality(app.members(p_group_id)) >= 20 then perform app.fail('groups hold up to 20 people'); end if;
  insert into public.membership (group_id, friend_id) values (p_group_id, p_friend_id);
end $$;

create function public.leave_group(p_group_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if not exists (select 1 from public.friend_group where id = p_group_id and not is_direct) then perform app.fail('no such group'); end if;
  delete from public.membership where group_id = p_group_id and friend_id = v;
  if not found then perform app.fail('you are not in this group'); end if;
  delete from public.friend_group where id = p_group_id and cardinality(app.members(p_group_id)) = 0;
end $$;

create function public.send_message(p_group_id bigint, p_text text, p_reply_to_id bigint default 0) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if not app.is_member(p_group_id, v) then perform app.fail('you are not in this group'); end if;
  perform app.check_reply_to(p_group_id, p_reply_to_id);
  insert into public.feed_item (group_id, friend_id, kind, text, created_by, reply_to_id)
    values (p_group_id, v, 'message', app.clean(p_text), 'friend', coalesce(p_reply_to_id, 0));
end $$;

create function app.clean_emoji(p_emoji text) returns text language plpgsql immutable set search_path = '' as $$
begin
  if char_length(btrim(coalesce(p_emoji, ''))) not between 1 and 16 then perform app.fail('emoji must be 1–16 characters'); end if;
  return btrim(p_emoji);
end $$;

create function app.item_for(p_feed_item_id bigint, p_friend_id bigint) returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.feed_item f where f.id = p_feed_item_id and app.is_member(f.group_id, p_friend_id)) then
    perform app.fail('no such item');
  end if;
end $$;

-- Adds the emoji, or removes it if already there.
create function public.toggle_reaction(p_feed_item_id bigint, p_emoji text) returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  e text := app.clean_emoji(p_emoji);
begin
  perform app.item_for(p_feed_item_id, v);
  delete from public.reaction where feed_item_id = p_feed_item_id and friend_id = v and emoji = e;
  if not found then
    insert into public.reaction (feed_item_id, friend_id, emoji) values (p_feed_item_id, v, e) on conflict do nothing;
  end if;
end $$;

-- ============================ your data and settings ============================

create function public.set_ingest_token(p_token_hash text) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if p_token_hash !~ '^[0-9a-f]{64}$' then perform app.fail('the token hash must be 64 lowercase hex characters (SHA-256)'); end if;
  insert into public.ingest_token (friend_id, token_hash) values (v, p_token_hash)
    on conflict (friend_id) do update set token_hash = excluded.token_hash, created_at = now();
end $$;

create function public.clear_ingest_token() returns void language sql security definer set search_path = '' as $$
  delete from public.ingest_token where friend_id = app.caller();
$$;

create function public.set_consent(p_source text, p_share_level text) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if p_source not in ('calendar', 'canvas', 'health', 'screen_time', 'photos') then perform app.fail('unknown source'); end if;
  if p_share_level not in ('highlights', 'planning_only', 'off') then perform app.fail('unknown share level'); end if;
  insert into public.consent (friend_id, source, share_level) values (v, p_source, p_share_level)
    on conflict (friend_id, source) do update set share_level = excluded.share_level;
end $$;

create function public.set_friend_settings(p_roast_ok boolean, p_check_on_me boolean, p_trusted_friend_ids bigint[], p_nudge_preview boolean) returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  trusted bigint[] := array(select distinct x from unnest(p_trusted_friend_ids) x);
  o bigint;
begin
  if cardinality(trusted) > 2 then perform app.fail('pick at most 2 trusted friends'); end if;
  foreach o in array trusted loop
    if o = v then perform app.fail('you cannot be your own trusted friend'); end if;
    if not app.are_friends(v, o) then perform app.fail('friend ' || o || ' is not your friend'); end if;
  end loop;
  insert into public.friend_settings values (v, p_roast_ok, p_check_on_me, trusted, p_nudge_preview)
    on conflict (friend_id) do update set roast_ok = excluded.roast_ok, check_on_me = excluded.check_on_me,
      trusted_friend_ids = excluded.trusted_friend_ids, nudge_preview = excluded.nudge_preview;
end $$;

create function public.add_checkin(p_friend_id bigint, p_text text) returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.checkin (friend_id, text, source)
    values (app.acting(p_friend_id), app.clean(p_text), case when app.is_agent() then 'asi_one' else 'app' end);
end $$;

create function public.set_goal(p_description text, p_target double precision) returns bigint language plpgsql security definer set search_path = '' as $$
declare new_id bigint;
begin
  if not coalesce(p_target > 0, false) then perform app.fail('target must be positive'); end if;
  insert into public.goal (friend_id, description, target)
    values (app.caller(), app.clean(p_description, 'description'), p_target) returning id into new_id;
  return new_id;
end $$;

-- Marks the goal done when progress reaches the target.
create function public.update_goal_progress(p_goal_id bigint, p_progress double precision) returns void language plpgsql security definer set search_path = '' as $$
declare owner bigint;
begin
  select friend_id into owner from public.goal where id = p_goal_id;
  if owner is null then perform app.fail('no such goal'); end if;
  if not app.is_agent() and app.caller() <> owner then perform app.fail('you can only update your own goals'); end if;
  if not coalesce(p_progress >= 0, false) then perform app.fail('progress cannot be negative'); end if;
  update public.goal set progress = p_progress, status = case when p_progress >= target then 'done' else 'active' end
    where id = p_goal_id;
end $$;

create function public.delete_goal(p_goal_id bigint) returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.goal where id = p_goal_id and friend_id = app.caller();
  if not found then perform app.fail('no such goal'); end if;
end $$;

-- The friend a nudge is about approves or vetoes it.
create function public.review_nudge(p_nudge_id bigint, p_approve boolean) returns void language plpgsql security definer set search_path = '' as $$
declare s text;
begin
  select status into s from public.nudge where id = p_nudge_id and about_friend_id = app.caller() for update;
  if s is null then perform app.fail('no such nudge'); end if;
  if s <> 'pending_preview' then perform app.fail('this nudge was already reviewed'); end if;
  update public.nudge set status = case when p_approve then 'delivered' else 'vetoed' end where id = p_nudge_id;
end $$;

-- ============================ plans ============================

create function app.lock_open_plan(p_plan_id bigint) returns public.plan language plpgsql security definer set search_path = '' as $$
declare p public.plan;
begin
  -- Locked, so two votes at once can't both miss the majority.
  select * into p from public.plan where id = p_plan_id for update;
  if p.id is null then perform app.fail('no such plan'); end if;
  if p.status <> 'open' then perform app.fail('plan is ' || p.status); end if;
  return p;
end $$;

-- A person votes for themself; the agent relays votes with p_friend_id.
-- Voting again replaces the vote. A strict majority of the chat confirms.
create function public.vote_plan(p_plan_id bigint, p_option_id bigint, p_friend_id bigint default 0) returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.acting(p_friend_id);
  p public.plan := app.lock_open_plan(p_plan_id);
begin
  if not app.is_member(p.group_id, v) then perform app.fail('not in this plan’s group'); end if;
  if not exists (select 1 from public.plan_option where id = p_option_id and plan_id = p.id) then perform app.fail('no such option'); end if;
  insert into public.plan_vote (plan_id, friend_id, option_id) values (p.id, v, p_option_id)
    on conflict (plan_id, friend_id) do update set option_id = excluded.option_id;
  if 2 * (select count(*) from public.plan_vote where plan_id = p.id and option_id = p_option_id) > cardinality(app.members(p.group_id)) then
    update public.plan set status = 'confirmed', confirmed_option_id = p_option_id where id = p.id;
  end if;
end $$;

-- The agent, or anyone in the chat, can call off an open plan.
create function public.cancel_plan(p_plan_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare p public.plan := app.lock_open_plan(p_plan_id);
begin
  if not app.is_agent() and not app.is_member(p.group_id, app.caller()) then perform app.fail('not in this plan’s group'); end if;
  update public.plan set status = 'cancelled' where id = p.id;
end $$;

-- ============================ agent service only ============================

create function public.confirm_plan(p_plan_id bigint, p_option_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare p public.plan := app.lock_open_plan(p_plan_id);
begin
  if not exists (select 1 from public.plan_option where id = p_option_id and plan_id = p.id) then perform app.fail('no such option'); end if;
  update public.plan set status = 'confirmed', confirmed_option_id = p_option_id where id = p.id;
end $$;

-- p_options: [{label, detail?, startsAt?}], 1–3 entries. Also posts it to the chat.
create function public.propose_plan(p_group_id bigint, p_title text, p_options jsonb) returns bigint language plpgsql security definer set search_path = '' as $$
declare new_id bigint;
begin
  if not exists (select 1 from public.friend_group where id = p_group_id) then perform app.fail('no such group'); end if;
  if jsonb_typeof(p_options) is distinct from 'array' or jsonb_array_length(p_options) not between 1 and 3 then
    perform app.fail('options must be a list of 1–3 entries');
  end if;
  insert into public.plan (group_id, title) values (p_group_id, app.clean(p_title, 'title')) returning id into new_id;
  insert into public.plan_option (plan_id, label, detail, starts_at)
    select new_id, app.clean(o ->> 'label', 'label'), btrim(coalesce(o ->> 'detail', '')), nullif(o ->> 'startsAt', '')::timestamptz
    from jsonb_array_elements(p_options) with ordinality as x (o, n) order by n;
  insert into public.feed_item (group_id, kind, text, created_by)
    values (p_group_id, 'plan_proposal', app.clean(p_title, 'title'), 'agent');
  return new_id;
end $$;

-- Any non-message kind. Enforces one post a day per friend per chat (goal
-- wins always get through) and roast consent.
create function public.post_feed_item(p_group_id bigint, p_friend_id bigint, p_kind text, p_text text, p_reply_to_id bigint default 0, p_local_date text default '') returns void language plpgsql security definer set search_path = '' as $$
declare about_friend boolean := p_kind in ('highlight', 'goal_hit', 'obscure_place', 'roast');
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
end $$;

-- Which consent source governs each stat type. Unknown types need health.
create function app.stat_source(p_type text) returns text language sql immutable set search_path = '' as $$
  select case p_type
    when 'screen_time' then 'screen_time'
    when 'busy_week' then 'calendar'
    when 'canvas_deadlines' then 'canvas'
    else 'health' end;
$$;

create function public.add_stat(p_friend_id bigint, p_type text, p_value text, p_recorded_at timestamptz, p_source text) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app.need_friend(p_friend_id);
  if app.share_level(p_friend_id, app.stat_source(p_type)) = 'off' then
    perform app.fail(app.stat_source(p_type) || ' is off for this friend');
  end if;
  perform p_value::jsonb; -- must be valid JSON
  insert into public.stat (friend_id, type, value, recorded_at, source) values (p_friend_id, p_type, p_value, p_recorded_at, p_source);
end $$;

create function public.add_photo(p_friend_id bigint, p_place_name text, p_taken_at timestamptz, p_obscurity_score double precision, p_caption text, p_lat double precision, p_lng double precision) returns void language plpgsql security definer set search_path = '' as $$
declare new_id bigint;
begin
  perform app.need_friend(p_friend_id);
  if app.share_level(p_friend_id, 'photos') <> 'highlights' then perform app.fail('photo sharing is not on for this friend'); end if;
  insert into public.photo (friend_id, place_name, taken_at, obscurity_score, caption)
    values (p_friend_id, app.clean(p_place_name, 'place'), p_taken_at, p_obscurity_score, btrim(p_caption)) returning id into new_id;
  insert into public.photo_location values (new_id, p_lat, p_lng);
end $$;

-- Replaces a friend's free time with p_blocks: [{start, end}] (ISO).
create function public.set_free_blocks(p_friend_id bigint, p_blocks jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app.need_friend(p_friend_id);
  if app.share_level(p_friend_id, 'calendar') = 'off' then perform app.fail('calendar is off for this friend'); end if;
  if jsonb_typeof(p_blocks) is distinct from 'array' then perform app.fail('blocks must be a list'); end if;
  if exists (select 1 from jsonb_array_elements(p_blocks) b where not coalesce((b ->> 'end')::timestamptz > (b ->> 'start')::timestamptz, false)) then
    perform app.fail('a block ends before it starts');
  end if;
  delete from public.free_block where friend_id = p_friend_id;
  insert into public.free_block (friend_id, starts_at, ends_at)
    select p_friend_id, (b ->> 'start')::timestamptz, (b ->> 'end')::timestamptz from jsonb_array_elements(p_blocks) b;
end $$;

create function public.post_nudge(p_about_friend_id bigint, p_to_friend_id bigint, p_text text) returns void language plpgsql security definer set search_path = '' as $$
declare s public.friend_settings;
begin
  perform app.need_friend(p_about_friend_id);
  perform app.need_friend(p_to_friend_id);
  select * into s from public.friend_settings where friend_id = p_about_friend_id;
  if not coalesce(s.check_on_me, false) then perform app.fail('this friend has not turned on check-on-me'); end if;
  if not p_to_friend_id = any (s.trusted_friend_ids) then perform app.fail('recipient is not one of their trusted friends'); end if;
  -- Nudges never state numbers (hours slept, steps, etc.).
  if p_text ~ '\d' then perform app.fail('nudges cannot contain numbers'); end if;
  insert into public.nudge (about_friend_id, to_friend_id, text, status)
    values (p_about_friend_id, p_to_friend_id, app.clean(p_text), case when s.nudge_preview then 'pending_preview' else 'delivered' end);
end $$;

create function public.put_secret(p_key text, p_value text) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform p_value::jsonb;
  insert into public.secret (key, value) values (p_key, p_value)
    on conflict (key) do update set value = excluded.value, updated_at = now();
end $$;

-- Keeps the newest 300.
create function public.log_agent_event(p_kind text, p_actor_friend_id bigint, p_target_friend_id bigint, p_group_id bigint, p_text text, p_detail text) returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.agent_event (kind, actor_friend_id, target_friend_id, group_id, text, detail)
    values (p_kind, p_actor_friend_id, p_target_friend_id, p_group_id, app.clean(p_text), left(btrim(coalesce(p_detail, '')), 500));
  delete from public.agent_event where id <= (select id from public.agent_event order by id desc offset 300 limit 1);
end $$;

-- The demo cast have nobody signed in, so the agent can speak and react for
-- them. Never for a real person.
create function app.need_cast(p_friend_id bigint) returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.friend where id = p_friend_id and is_cast) then
    perform app.fail('only the demo cast can be voiced by the agent');
  end if;
end $$;

create function public.cast_send_message(p_friend_id bigint, p_group_id bigint, p_text text, p_reply_to_id bigint default 0) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app.need_cast(p_friend_id);
  if not app.is_member(p_group_id, p_friend_id) then perform app.fail('they are not in this chat'); end if;
  perform app.check_reply_to(p_group_id, p_reply_to_id);
  insert into public.feed_item (group_id, friend_id, kind, text, created_by, reply_to_id)
    values (p_group_id, p_friend_id, 'message', app.clean(p_text), 'friend', coalesce(p_reply_to_id, 0));
end $$;

create function public.cast_react(p_friend_id bigint, p_feed_item_id bigint, p_emoji text) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app.need_cast(p_friend_id);
  perform app.item_for(p_feed_item_id, p_friend_id);
  insert into public.reaction (feed_item_id, friend_id, emoji) values (p_feed_item_id, p_friend_id, app.clean_emoji(p_emoji)) on conflict do nothing;
end $$;

create function public.agent_pulse() returns bigint language sql stable security definer set search_path = '' as $$
  select n from app.pulse;
$$;

-- ============================ permissions ============================
--
-- Supabase grants everything in `public` to every role by default. Take it
-- all back, then allow exactly what each caller needs.

revoke all on all tables in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;
revoke all on all functions in schema app from public;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;
-- Postgres lets everyone run new functions unless told otherwise, and that can
-- only be turned off for all schemas at once.
alter default privileges revoke execute on functions from public;

grant all on all tables in schema public to service_role;
grant execute on all functions in schema public to service_role;

grant usage on schema app to authenticated;
grant execute on function app.me(), app.my_groups() to authenticated; -- used by the policies

grant select on
  public.friend, public.friendship, public.friend_group, public.membership, public.feed_item, public.reaction,
  public.plan, public.plan_option, public.plan_vote, public.goal, public.consent, public.friend_settings,
  public.nudge, public.agent_event
to authenticated;

grant execute on function
  public.people(), public.register(text, text, text, text, text), public.set_username(text),
  public.update_profile(text, text, text, text), public.complete_onboarding(), public.delete_account(bigint),
  public.send_friend_request(bigint), public.accept_friend_request(bigint), public.remove_friend(bigint),
  public.create_group(text, bigint[]), public.add_group_member(bigint, bigint), public.leave_group(bigint),
  public.send_message(bigint, text, bigint), public.toggle_reaction(bigint, text),
  public.set_ingest_token(text), public.clear_ingest_token(), public.set_consent(text, text),
  public.set_friend_settings(boolean, boolean, bigint[], boolean), public.add_checkin(bigint, text),
  public.set_goal(text, double precision), public.update_goal_progress(bigint, double precision), public.delete_goal(bigint),
  public.review_nudge(bigint, boolean), public.vote_plan(bigint, bigint, bigint), public.cancel_plan(bigint)
to authenticated;
