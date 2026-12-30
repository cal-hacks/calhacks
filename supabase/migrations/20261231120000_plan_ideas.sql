-- Better plan ideas: links on plan options, what a chat likes, and private
-- budgets.
--
-- A budget is only ever shown to its owner. The agent service gets one number
-- per chat, the lowest anyone set, with no name attached. It uses that number
-- to drop ideas that cost more, and never tells Claude or the chat about it.

-- ============================ tables ============================

-- link: a page to book or read more. map_link: where it is, for places.
alter table public.plan_option
  add column link text not null default '' check (link = '' or (link ~ '^https://[^\s]+$' and char_length(link) <= 2000)),
  add column map_link text not null default '' check (map_link = '' or (map_link ~ '^https://[^\s]+$' and char_length(map_link) <= 2000));

-- The most someone wants to spend on one hangout, in US dollars. No row means
-- they haven't said. In `app`, so no API can read it.
create table app.budget (
  friend_id bigint primary key references public.friend (id) on delete cascade,
  dollars int not null check (dollars between 0 and 1000)
);

-- What a chat likes. Everyone in it can see and change this.
create table public.group_preferences (
  group_id bigint primary key references public.friend_group (id) on delete cascade,
  interests text not null default '' check (char_length(interests) <= 200),
  dietary text not null default '' check (char_length(dietary) <= 200),
  avoid text not null default '' check (char_length(avoid) <= 200),
  -- How far apart people can live and still meet up.
  travel_miles int not null default 20 check (travel_miles in (5, 10, 20, 50))
);

alter table public.group_preferences enable row level security;
create policy "preferences of your chats" on public.group_preferences for select to authenticated
  using (group_id in (select app.my_groups()));

create function app.on_preferences_change() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform app.poke(app.members(new.group_id), 'social');
  return null;
end $$;
create trigger tell_people after insert or update on public.group_preferences for each row execute function app.on_preferences_change();

-- ============================ choosing ============================

create function public.my_budget() returns int language sql stable security definer set search_path = '' as $$
  select dollars from app.budget where friend_id = app.me();
$$;

-- null removes it.
create function public.set_budget(p_dollars int) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if p_dollars is null then
    delete from app.budget where friend_id = v;
    return;
  end if;
  if p_dollars not between 0 and 1000 then perform app.fail('a budget is between $0 and $1,000'); end if;
  insert into app.budget values (v, p_dollars) on conflict (friend_id) do update set dollars = excluded.dollars;
end $$;

create function public.set_group_preferences(p_group_id bigint, p_interests text, p_dietary text, p_avoid text, p_travel_miles int) returns void language plpgsql security definer set search_path = '' as $$
begin
  if not app.is_member(p_group_id, app.caller()) then perform app.fail('you are not in this group'); end if;
  if greatest(char_length(btrim(p_interests)), char_length(btrim(p_dietary)), char_length(btrim(p_avoid))) > 200 then
    perform app.fail('keep each answer under 200 characters');
  end if;
  if p_travel_miles is null or p_travel_miles not in (5, 10, 20, 50) then perform app.fail('pick 5, 10, 20 or 50 miles'); end if;
  insert into public.group_preferences
    values (p_group_id, btrim(coalesce(p_interests, '')), btrim(coalesce(p_dietary, '')), btrim(coalesce(p_avoid, '')), p_travel_miles)
    on conflict (group_id) do update set interests = excluded.interests, dietary = excluded.dietary,
      avoid = excluded.avoid, travel_miles = excluded.travel_miles;
end $$;

-- ============================ planning ============================

-- What to plan around. `budget` is the lowest in the chat, or null if nobody
-- set one. It deliberately doesn't say whose it is.
create function public.plan_context(p_group_id bigint) returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'budget', (select min(b.dollars) from app.budget b join public.membership m on m.friend_id = b.friend_id where m.group_id = p_group_id),
    'interests', coalesce(p.interests, ''), 'dietary', coalesce(p.dietary, ''), 'avoid', coalesce(p.avoid, ''),
    'travel_miles', coalesce(p.travel_miles, 20))
  from (select) one left join public.group_preferences p on p.group_id = p_group_id;
$$;

-- As before, plus links. p_options: [{label, detail?, startsAt?, link?, mapLink?}].
create or replace function public.propose_plan(p_group_id bigint, p_title text, p_options jsonb) returns bigint language plpgsql security definer set search_path = '' as $$
declare new_id bigint;
begin
  if not exists (select 1 from public.friend_group where id = p_group_id) then perform app.fail('no such group'); end if;
  if jsonb_typeof(p_options) is distinct from 'array' or jsonb_array_length(p_options) not between 1 and 3 then
    perform app.fail('options must be a list of 1–3 entries');
  end if;
  insert into public.plan (group_id, title) values (p_group_id, app.clean(p_title, 'title')) returning id into new_id;
  insert into public.plan_option (plan_id, label, detail, starts_at, link, map_link)
    select new_id, app.clean(o ->> 'label', 'label'), btrim(coalesce(o ->> 'detail', '')), nullif(o ->> 'startsAt', '')::timestamptz,
           coalesce(o ->> 'link', ''), coalesce(o ->> 'mapLink', '')
    from jsonb_array_elements(p_options) with ordinality as x (o, n) order by n;
  insert into public.feed_item (group_id, kind, text, created_by)
    values (p_group_id, 'plan_proposal', app.clean(p_title, 'title'), 'agent');
  return new_id;
end $$;

-- ============================ permissions ============================

revoke all on public.group_preferences from anon, authenticated;
grant all on public.group_preferences to service_role;
grant select on public.group_preferences to authenticated;

revoke all on function
  app.on_preferences_change(), public.my_budget(), public.set_budget(int),
  public.set_group_preferences(bigint, text, text, text, int), public.plan_context(bigint)
from public, anon, authenticated;
grant execute on function public.plan_context(bigint) to service_role;
grant execute on function public.my_budget(), public.set_budget(int), public.set_group_preferences(bigint, text, text, text, int) to authenticated;
