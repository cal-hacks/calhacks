-- "Did you go?", asked the day after a locked-in plan. It's how we learn
-- whether Waggle gets people together, and a nudge to plan the next one.
--
-- Answers are private. Nobody in the chat sees who went or didn’t.

create table public.plan_outcome (
  plan_id bigint not null references public.plan (id) on delete cascade,
  friend_id bigint not null references public.friend (id) on delete cascade,
  went boolean, -- null: rather not say
  answered_at timestamptz not null default now(),
  primary key (plan_id, friend_id)
);
create index on public.plan_outcome (friend_id);
alter table public.plan_outcome enable row level security; -- no policy: only the agent service reads it

-- Plans to ask me about: from the day after, where I live, for a week.
create function public.plans_to_check() returns table (plan_id bigint, group_id bigint, label text, starts_at timestamptz)
language sql stable security definer set search_path = '' as $$
  with me as (select id, app.zone(id) as tz from (select app.me() as id) x where id is not null)
  select p.id, p.group_id, o.label, o.starts_at
  from me
  join public.membership m on m.friend_id = me.id
  join public.plan p on p.group_id = m.group_id and p.status = 'confirmed'
  join public.plan_option o on o.id = p.confirmed_option_id
  where (o.starts_at at time zone me.tz)::date < (now() at time zone me.tz)::date
    and o.starts_at > now() - interval '8 days'
    and not exists (select 1 from public.plan_outcome a where a.plan_id = p.id and a.friend_id = me.id)
  order by o.starts_at desc;
$$;

create function public.answer_plan(p_plan_id bigint, p_went boolean) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if not exists (select 1 from public.plan p join public.plan_option o on o.id = p.confirmed_option_id
                 where p.id = p_plan_id and p.status = 'confirmed' and o.starts_at < now() and app.is_member(p.group_id, v)) then
    perform app.fail('no such plan');
  end if;
  insert into public.plan_outcome (plan_id, friend_id, went) values (p_plan_id, v, p_went)
    on conflict (plan_id, friend_id) do update set went = excluded.went, answered_at = now();
end $$;

-- ============================ the notification ============================

alter table app.push drop constraint push_type_check;
alter table app.push add constraint push_type_check
  check (type in ('message', 'plan_new', 'plan_vote', 'plan_locked', 'plan_tomorrow', 'plan_after', 'win', 'request'));

-- At 11 am the day after, where each person lives.
create function app.ask_after_plan() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into app.push (friend_id, type, group_id, plan_id, once, send_after)
    select x, 'plan_after', new.group_id, new.id, 'after:' || new.id, ((o.starts_at at time zone z)::date + 1 + time '11:00') at time zone z
    from public.plan_option o
    cross join unnest(app.members(new.group_id)) x
    cross join lateral (select app.zone(x) as z) zone
    where o.id = new.confirmed_option_id and o.starts_at > now()
    on conflict do nothing;
  return null;
exception when others then
  raise warning 'no follow-up for plan %: %', new.id, sqlerrm; -- the plan matters more
  return null;
end $$;
create trigger ask_after after update of status on public.plan for each row
  when (new.status = 'confirmed' and old.status <> 'confirmed') execute function app.ask_after_plan();

-- As in 20261231000000_push.sql, plus 'plan_after'.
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
      when 'plan_after' then 'Did your plan happen? Tap to say.'
      when 'win' then 'Tap to see it and cheer them on.'
      else 'Tap to answer.' end,
    'url', case when type = 'request' then '/friends' when type = 'plan_after' then '/' else '/group?chat=' || group_id end,
    'tag', case type when 'message' then 'chat-' || group_id when 'win' then 'wins' when 'request' then 'requests' else 'plan-' || plan_id end,
    'devices', (select jsonb_agg(jsonb_build_object('endpoint', d.endpoint, 'p256dh', d.p256dh, 'auth', d.auth))
                from app.push_device d where d.friend_id = named.friend_id)
  )) into out from named;
  return coalesce(out, '[]');
end $$;

-- ============================ permissions ============================

revoke all on public.plan_outcome from anon, authenticated;
grant all on public.plan_outcome to service_role;
revoke all on function app.ask_after_plan(), public.plans_to_check(), public.answer_plan(bigint, boolean) from public, anon, authenticated;
grant execute on function public.plans_to_check(), public.answer_plan(bigint, boolean) to authenticated;
