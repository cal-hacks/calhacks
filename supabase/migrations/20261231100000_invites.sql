-- Invite links, and room for the coordinator to answer "no time suits everyone".
--
-- One link makes you friends with the person who shared it and, if they shared
-- it from a group, puts you in that group. You need an account to open one:
-- signed-out callers still get nothing.

-- ============================ the coordinator's notes ============================

-- 'note' is the coordinator talking to a whole chat about anything but a plan.
alter table public.feed_item drop constraint feed_item_kind_check;
alter table public.feed_item add constraint feed_item_kind_check
  check (kind in ('message', 'highlight', 'goal_hit', 'obscure_place', 'roast', 'plan_proposal', 'plan_locked', 'note'));

-- ============================ invite links ============================

-- In `app`, so no API can read it. A person has at most one live link per
-- group, plus one that only makes friends.
create table app.invite (
  id bigint generated always as identity primary key,
  token text not null unique default replace(gen_random_uuid()::text, '-', ''),
  inviter_id bigint not null references public.friend (id) on delete cascade,
  group_id bigint references public.friend_group (id) on delete cascade,
  uses int not null default 0,
  expires_at timestamptz not null default now() + interval '14 days',
  unique nulls not distinct (inviter_id, group_id)
);
create index on app.invite (group_id);

-- The link's token. Sharing again gives the same link, good for another 14 days.
create function public.create_invite(p_group_id bigint default null) returns text language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  t text;
begin
  if p_group_id is not null then
    if not app.is_member(p_group_id, v) then perform app.fail('you are not in this group'); end if;
    if (select is_direct from public.friend_group where id = p_group_id) then
      perform app.fail('1:1 chats stay 1:1; make a group instead');
    end if;
  end if;
  delete from app.invite where expires_at <= now(); -- an expired link never comes back
  insert into app.invite (inviter_id, group_id) values (v, p_group_id)
    on conflict (inviter_id, group_id) do update set expires_at = excluded.expires_at
    returning token into t;
  return t;
end $$;

-- Turns off every link you've shared.
create function public.stop_invites() returns void language sql security definer set search_path = '' as $$
  delete from app.invite where inviter_id = app.caller();
$$;

-- A link that still works. Someone who left a group can't let people into it.
create function app.live_invite(p_token text) returns app.invite language sql stable security definer set search_path = '' as $$
  select i.* from app.invite i
  where i.token = p_token and i.expires_at > now() and (i.group_id is null or app.is_member(i.group_id, i.inviter_id));
$$;

-- What to show before someone says yes; null if the link no longer works.
create function public.see_invite(p_token text) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  i app.invite := app.live_invite(p_token);
begin
  if i.id is null then return null; end if;
  return (select jsonb_build_object(
      'name', f.name, 'avatar', f.avatar,
      'group_name', (select name from public.friend_group where id = i.group_id),
      'people', case when i.group_id is not null then cardinality(app.members(i.group_id)) end,
      'mine', i.inviter_id = v,
      'joined', app.are_friends(v, i.inviter_id) and (i.group_id is null or app.is_member(i.group_id, v)))
    from public.friend f where f.id = i.inviter_id);
end $$;

-- Says yes. Returns the chat to open: the group, or the new 1:1.
create function public.accept_invite(p_token text) returns bigint language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  i app.invite;
begin
  perform 1 from app.invite where token = p_token for update; -- one at a time
  i := app.live_invite(p_token);
  if i.id is null then perform app.fail('this invite link no longer works. Ask your friend for a new one'); end if;
  if i.inviter_id = v then perform app.fail('this is your own invite link'); end if;
  if app.are_friends(v, i.inviter_id) and (i.group_id is null or app.is_member(i.group_id, v)) then
    return coalesce(i.group_id, app.direct_chat(v, i.inviter_id));
  end if;
  if not app.are_friends(v, i.inviter_id) then perform app.befriend(i.inviter_id, v); end if;
  if i.group_id is not null and not app.is_member(i.group_id, v) then
    perform 1 from public.friend_group where id = i.group_id for update;
    if cardinality(app.members(i.group_id)) >= 20 then perform app.fail('groups hold up to 20 people'); end if;
    insert into public.membership (group_id, friend_id) values (i.group_id, v);
  end if;
  -- A link that got passed around too far stops; sharing again makes a new one.
  update app.invite set uses = uses + 1 where id = i.id;
  delete from app.invite where id = i.id and uses >= 20;
  return coalesce(i.group_id, app.direct_chat(v, i.inviter_id));
exception when unique_violation then
  perform app.fail('that didn’t go through. Try again'); -- they sent a request at the same moment
end $$;

-- Someone you unfriended, or whose request you declined, can't come back
-- through a link you shared earlier.
create function app.on_unfriend() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from app.invite where (old.status = 'accepted' and inviter_id in (old.from_id, old.to_id))
    or (inviter_id = old.to_id and old.to_id = app.me());
  return null;
end $$;
create trigger stop_invites after delete on public.friendship for each row execute function app.on_unfriend();

-- ============================ permissions ============================

revoke all on app.invite from public, anon, authenticated;
revoke all on function
  app.live_invite(text), app.on_unfriend(),
  public.create_invite(bigint), public.stop_invites(), public.see_invite(text), public.accept_invite(text)
from public, anon, authenticated;
grant execute on function
  public.create_invite(bigint), public.stop_invites(), public.see_invite(text), public.accept_invite(text)
to authenticated;
