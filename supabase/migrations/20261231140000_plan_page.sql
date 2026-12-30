-- A page for one plan that anyone with its link can open and vote on, with or
-- without an account. Its two functions are the only things signed-out callers
-- may use. They need the link's token, which can't be guessed, and show that
-- one plan: not the chat, who's in it, or anything about when people are free.

-- ============================ tables ============================

create table app.plan_link (
  token text primary key default replace(gen_random_uuid()::text, '-', ''),
  plan_id bigint not null unique references public.plan (id) on delete cascade,
  shared_by bigint not null references public.friend (id) on delete cascade,
  expires_at timestamptz not null default now() + interval '14 days'
);
create index on app.plan_link (shared_by);

-- A vote from someone without an account. `guest` is the hash of a random key
-- their browser keeps, so they can change their vote and nobody else can.
create table public.guest_vote (
  id bigint generated always as identity primary key,
  plan_id bigint not null references public.plan (id) on delete cascade,
  option_id bigint not null references public.plan_option (id) on delete cascade,
  name text not null,
  guest text not null,
  unique (plan_id, guest)
);
create index on public.guest_vote (option_id);
alter table public.guest_vote enable row level security;
create policy "guest votes in your chats" on public.guest_vote for select to authenticated
  using (exists (select 1 from public.plan p where p.id = plan_id and p.group_id in (select app.my_groups())));

create function app.on_guest_vote() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform app.poke(app.members((select group_id from public.plan where id = new.plan_id)), 'plans');
  return null;
end $$;
create trigger tell_people after insert or update on public.guest_vote for each row execute function app.on_guest_vote();

-- ============================ counting ============================

-- Locks the plan in once an option has a strict majority of everyone who
-- counts: the whole chat, plus guests who voted. At least half the chat must
-- be for it too, so someone voting many times as a guest can't decide it.
create function app.settle_plan(p_plan_id bigint, p_option_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare
  chat int := (select cardinality(app.members(group_id)) from public.plan where id = p_plan_id);
  ours int := (select count(*) from public.plan_vote where plan_id = p_plan_id and option_id = p_option_id);
  guests int := (select count(*) from public.guest_vote where plan_id = p_plan_id);
  theirs int := (select count(*) from public.guest_vote where plan_id = p_plan_id and option_id = p_option_id);
begin
  if 2 * (ours + theirs) > chat + guests and 2 * ours >= chat then
    update public.plan set status = 'confirmed', confirmed_option_id = p_option_id where id = p_plan_id;
  end if;
end $$;

-- As before, but guests' votes count too.
create or replace function public.vote_plan(p_plan_id bigint, p_option_id bigint, p_friend_id bigint default 0) returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.acting(p_friend_id);
  p public.plan := app.lock_open_plan(p_plan_id);
begin
  if not app.is_member(p.group_id, v) then perform app.fail('not in this plan’s group'); end if;
  if not exists (select 1 from public.plan_option where id = p_option_id and plan_id = p.id) then perform app.fail('no such option'); end if;
  insert into public.plan_vote (plan_id, friend_id, option_id) values (p.id, v, p_option_id)
    on conflict (plan_id, friend_id) do update set option_id = excluded.option_id;
  perform app.settle_plan(p.id, p_option_id);
end $$;

-- ============================ the link ============================

-- The plan's link, for anyone in its chat. Sharing again gives the same one,
-- good for another 14 days, now in the name of whoever shared it last.
create function public.share_plan(p_plan_id bigint) returns text language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  t text;
begin
  if not exists (select 1 from public.plan where id = p_plan_id and app.is_member(group_id, v)) then perform app.fail('no such plan'); end if;
  if exists (select 1 from public.plan where id = p_plan_id and status = 'cancelled') then perform app.fail('plan is cancelled'); end if;
  delete from app.plan_link where expires_at <= now(); -- an expired link never comes back
  insert into app.plan_link (plan_id, shared_by) values (p_plan_id, v)
    on conflict (plan_id) do update set expires_at = excluded.expires_at, shared_by = excluded.shared_by
    returning token into t;
  return t;
end $$;

create function app.linked_plan(p_token text) returns bigint language sql stable security definer set search_path = '' as $$
  select l.plan_id from app.plan_link l join public.plan p on p.id = l.plan_id
  where l.token = p_token and l.expires_at > now() and app.is_member(p.group_id, l.shared_by);
$$;

create function app.guest_key(p_guest text) returns text language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to(p_guest, 'UTF8')), 'hex');
$$;

-- For anyone with the link; null if it doesn't work. `chat` is set only for
-- someone in the plan's chat, so the app can take them there.
create function public.shared_plan(p_token text, p_guest text default '') returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'title', p.title, 'status', p.status,
    'from', (select split_part(btrim(f.name), ' ', 1) from app.plan_link l join public.friend f on f.id = l.shared_by where l.plan_id = p.id),
    'chat', case when app.is_member(p.group_id, app.me()) then p.group_id end,
    'my_option', (select option_id from public.guest_vote where plan_id = p.id and guest = app.guest_key(p_guest)),
    'my_name', (select name from public.guest_vote where plan_id = p.id and guest = app.guest_key(p_guest)),
    'options', (select jsonb_agg(jsonb_build_object(
        'id', o.id, 'label', o.label, 'starts_at', o.starts_at, 'won', p.status = 'confirmed' and o.id = p.confirmed_option_id,
        -- Only the price. The rest is written for the chat: it names people, what
        -- they shared, and whose calendar or deadlines it worked around.
        'detail', coalesce((select part from unnest(string_to_array(o.detail, ' · ')) with ordinality x (part, n)
                            where part ~ '^(Free|(About|Up to) \$[0-9–]+ each)$' order by n desc limit 1), ''),
        'link', o.link, 'map_link', o.map_link,
        'votes', (select count(*) from public.plan_vote where option_id = o.id) + (select count(*) from public.guest_vote where option_id = o.id)
      ) order by o.id) from public.plan_option o where o.plan_id = p.id))
  from public.plan p where p.id = app.linked_plan(p_token);
$$;

-- p_guest is the voter's own random key: 32 hex characters.
create function public.vote_shared_plan(p_token text, p_guest text, p_name text, p_option_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare
  id bigint := app.linked_plan(p_token);
  p public.plan;
  key text;
begin
  if id is null then perform app.fail('this link no longer works. Ask your friend for a new one'); end if;
  if p_guest is null or p_guest !~ '^[0-9a-f]{32}$' then perform app.fail('bad guest key'); end if;
  if char_length(btrim(coalesce(p_name, ''))) not between 1 and 40 then perform app.fail('your name must be 1–40 characters'); end if;
  p := app.lock_open_plan(id);
  if app.is_member(p.group_id, app.me()) then perform app.fail('vote in the chat instead'); end if;
  if not exists (select 1 from public.plan_option o where o.id = p_option_id and o.plan_id = p.id) then perform app.fail('no such option'); end if;
  key := app.guest_key(p_guest);
  if (select count(*) from public.guest_vote g where g.plan_id = p.id and g.guest <> key) >= 30 then
    perform app.fail('this plan has all the guests it can take');
  end if;
  insert into public.guest_vote (plan_id, option_id, name, guest) values (p.id, p_option_id, app.clean(p_name, 'name'), key)
    on conflict (plan_id, guest) do update set option_id = excluded.option_id, name = excluded.name;
  perform app.settle_plan(p.id, p_option_id);
end $$;

-- ============================ permissions ============================

revoke all on app.plan_link from public, anon, authenticated;
revoke all on public.guest_vote from anon, authenticated;
grant all on public.guest_vote to service_role;
grant select (id, plan_id, option_id, name) on public.guest_vote to authenticated;

revoke all on function
  app.on_guest_vote(), app.settle_plan(bigint, bigint), app.linked_plan(text), app.guest_key(text),
  public.share_plan(bigint), public.shared_plan(text, text), public.vote_shared_plan(text, text, text, bigint)
from public, anon, authenticated;
grant execute on function public.share_plan(bigint) to authenticated;
grant execute on function public.shared_plan(text, text), public.vote_shared_plan(text, text, text, bigint) to anon, authenticated;
