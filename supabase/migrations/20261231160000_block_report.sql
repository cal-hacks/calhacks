-- Blocking and reporting people, and limits on messages and friend requests.
--
-- Blocking ends the friendship and the 1:1 chat, and neither can find, add or
-- invite the other. In groups they share, whoever blocked stops seeing the
-- other's messages, and their own agent stops posting about them there.
-- Nobody is told they were blocked.

-- ============================ tables ============================

create table public.block (
  blocker_id bigint not null references public.friend (id) on delete cascade,
  blocked_id bigint not null references public.friend (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);
create index on public.block (blocked_id);
alter table public.block enable row level security; -- no policy: people see theirs through my_blocks()

-- For whoever runs Waggle to read in the Supabase dashboard.
create table public.report (
  id bigint generated always as identity primary key,
  reporter_id bigint not null references public.friend (id) on delete cascade,
  about_id bigint not null references public.friend (id) on delete cascade,
  reason text not null check (reason in ('harassment', 'spam', 'inappropriate', 'impersonation', 'safety', 'other')),
  note text not null default '',
  message text not null default '', -- a copy of the message, if it was about one
  created_at timestamptz not null default now()
);
create index on public.report (reporter_id);
create index on public.report (about_id);
alter table public.report enable row level security; -- no policy: nobody can read these through the app

-- ============================ helpers ============================

-- Either one blocked the other.
create function app.blocked(a bigint, b bigint) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.block where (blocker_id = a and blocked_id = b) or (blocker_id = b and blocked_id = a));
$$;

create function app.my_blocks() returns setof bigint language sql stable security definer set search_path = '' as $$
  select blocked_id from public.block where blocker_id = app.me();
$$;

create policy "not from people you blocked" on public.feed_item as restrictive for select to authenticated
  using (friend_id not in (select app.my_blocks()));
create policy "not from people you blocked" on public.reaction as restrictive for select to authenticated
  using (friend_id not in (select app.my_blocks()));

-- ============================ actions ============================

create function public.block_person(p_friend_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  perform app.need_friend(p_friend_id);
  if p_friend_id = v then perform app.fail('you cannot block yourself'); end if;
  insert into public.block (blocker_id, blocked_id) values (v, p_friend_id) on conflict do nothing;
  delete from public.friend_group where id = app.direct_chat(v, p_friend_id);
  delete from public.friendship where (from_id = v and to_id = p_friend_id) or (from_id = p_friend_id and to_id = v);
  insert into public.sharing (owner_id, friend_id, frequency) values (v, p_friend_id, 'paused')
    on conflict (owner_id, friend_id) do update set frequency = 'paused';
  update public.friend_settings set trusted_friend_ids = array_remove(trusted_friend_ids, p_friend_id)
    where friend_id = v and p_friend_id = any (trusted_friend_ids);
end $$;

-- They stay unfriended, and sharing with them stays paused.
create function public.unblock_person(p_friend_id bigint) returns void language sql security definer set search_path = '' as $$
  delete from public.block where blocker_id = app.caller() and blocked_id = p_friend_id;
$$;

create function public.my_blocks() returns table (id bigint, username text, name text, avatar text) language sql stable security definer set search_path = '' as $$
  select f.id, f.username, f.name, f.avatar from public.block b join public.friend f on f.id = b.blocked_id
  where b.blocker_id = app.me() order by b.created_at desc;
$$;

-- p_feed_item_id: the message it's about, or 0.
create function public.report_person(p_friend_id bigint, p_reason text, p_note text default '', p_feed_item_id bigint default 0) returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  said text := '';
begin
  perform app.need_friend(p_friend_id);
  if p_friend_id = v then perform app.fail('you cannot report yourself'); end if;
  if p_reason is null or p_reason not in ('harassment', 'spam', 'inappropriate', 'impersonation', 'safety', 'other') then perform app.fail('pick a reason'); end if;
  if char_length(coalesce(p_note, '')) > 1000 then perform app.fail('that note is over 1000 characters'); end if;
  if (select count(*) from public.report where reporter_id = v and created_at > now() - interval '1 day') >= 20 then
    perform app.fail('that’s a lot of reports for one day. Try again tomorrow');
  end if;
  if coalesce(p_feed_item_id, 0) <> 0 then
    select text into said from public.feed_item f
      where f.id = p_feed_item_id and f.friend_id = p_friend_id and f.kind = 'message' and app.is_member(f.group_id, v);
    if said is null then perform app.fail('no such message'); end if;
  end if;
  insert into public.report (reporter_id, about_id, reason, note, message) values (v, p_friend_id, p_reason, btrim(coalesce(p_note, '')), said);
end $$;

-- ============================ existing actions, minding blocks and limits ============================

-- As before, but people who blocked each other don't appear.
create or replace function public.people()
returns table (id bigint, username text, name text, avatar text, city text, timezone text)
language sql stable security definer set search_path = '' as $$
  with me as (select app.me() as id)
  select f.id, f.username, f.name, f.avatar,
         case when c.close then f.city else '' end,
         case when c.close then f.timezone else '' end
  from me
  cross join public.friend f
  cross join lateral (select f.id = me.id or app.are_friends(me.id, f.id) as close) c
  where me.id is not null
    -- People in a group together still need each other's names.
    and (not app.blocked(me.id, f.id) or exists (
      select 1 from public.membership a join public.membership b on b.group_id = a.group_id
      where a.friend_id = me.id and b.friend_id = f.id));
$$;

-- As before, plus blocks and at most 30 requests waiting from one day.
create or replace function public.send_friend_request(p_to_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  existing public.friendship;
  cast_member boolean;
begin
  perform app.need_friend(p_to_id);
  if p_to_id = v then perform app.fail('you cannot add yourself'); end if;
  if exists (select 1 from public.block where blocker_id = v and blocked_id = p_to_id) then
    perform app.fail('you blocked this person. Unblock them in Profile first');
  end if;
  if app.blocked(v, p_to_id) then perform app.fail('you can’t add this person'); end if;
  if (select count(*) from public.friendship where from_id = v and status = 'pending' and created_at > now() - interval '1 day') >= 30 then
    perform app.fail('that’s a lot of requests for one day. Try again tomorrow');
  end if;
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

-- As before, plus at most 30 messages a minute.
create or replace function public.send_message(p_group_id bigint, p_text text, p_reply_to_id bigint default 0) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if not app.is_member(p_group_id, v) then perform app.fail('you are not in this group'); end if;
  if (select count(*) from public.feed_item where friend_id = v and kind = 'message' and created_at > now() - interval '1 minute') >= 30 then
    perform app.fail('you’re sending messages very fast. Wait a moment');
  end if;
  perform app.check_reply_to(p_group_id, p_reply_to_id);
  insert into public.feed_item (group_id, friend_id, kind, text, created_by, reply_to_id)
    values (p_group_id, v, 'message', app.clean(p_text), 'friend', coalesce(p_reply_to_id, 0));
end $$;

-- As before, but never about someone they blocked.
create or replace function app.queue_push(p_to bigint[], p_type text, p_group_id bigint, p_plan_id bigint, p_about_id bigint, p_once text, p_wait interval default '0') returns void language sql security definer set search_path = '' as $$
  insert into app.push (friend_id, type, group_id, plan_id, about_id, once, send_after)
    select distinct x, p_type, p_group_id, p_plan_id, p_about_id, p_once, now() + p_wait
    from unnest(p_to) x where app.wants_push(x, p_type, p_group_id)
      and not exists (select 1 from public.block where blocker_id = x and blocked_id = p_about_id)
    on conflict do nothing;
$$;

-- As before, but not between people who blocked each other.
create or replace function app.live_invite(p_token text) returns app.invite language sql stable security definer set search_path = '' as $$
  select i.* from app.invite i
  where i.token = p_token and i.expires_at > now() and (i.group_id is null or app.is_member(i.group_id, i.inviter_id))
    and not coalesce(app.blocked(i.inviter_id, app.me()), false);
$$;

-- ============================ permissions ============================

revoke all on public.block, public.report from anon, authenticated;
grant all on public.block, public.report to service_role;
revoke all on function
  app.blocked(bigint, bigint), app.my_blocks(), public.block_person(bigint), public.unblock_person(bigint),
  public.my_blocks(), public.report_person(bigint, text, text, bigint)
from public, anon, authenticated;
grant execute on function app.my_blocks() to authenticated; -- used by the policies
grant execute on function
  public.block_person(bigint), public.unblock_person(bigint), public.my_blocks(), public.report_person(bigint, text, text, bigint)
to authenticated;
