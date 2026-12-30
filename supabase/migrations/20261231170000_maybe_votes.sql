-- "Maybe" on a plan's options, and suggesting another time for one.
--
-- A maybe tells the chat you could make it work. It never counts towards
-- locking the plan in.

create table public.plan_maybe (
  plan_id bigint not null references public.plan (id) on delete cascade,
  option_id bigint not null references public.plan_option (id) on delete cascade,
  friend_id bigint not null references public.friend (id) on delete cascade,
  primary key (option_id, friend_id)
);
create index on public.plan_maybe (plan_id);
create index on public.plan_maybe (friend_id);
alter table public.plan_maybe enable row level security;
create policy "maybes in your chats" on public.plan_maybe for select to authenticated
  using (exists (select 1 from public.plan p where p.id = plan_id and p.group_id in (select app.my_groups())));

-- Who suggested this time; null for the agent's own options.
alter table public.plan_option add column suggested_by bigint references public.friend (id) on delete set null;
create index on public.plan_option (suggested_by);

create function app.on_maybe() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform app.poke(app.members((select group_id from public.plan where id = coalesce(new.plan_id, old.plan_id))), 'plans');
  return null;
end $$;
create trigger tell_people after insert or delete on public.plan_maybe for each row execute function app.on_maybe();

-- Voting for an option replaces your maybe on it.
create function app.on_vote() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.plan_maybe where option_id = new.option_id and friend_id = new.friend_id;
  return null;
end $$;
create trigger drop_maybe after insert or update on public.plan_vote for each row execute function app.on_vote();

-- Says maybe to an option, or takes it back. Saying maybe to the one you
-- voted for takes your vote back.
create function public.maybe_option(p_option_id bigint, p_maybe boolean) returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  p public.plan;
begin
  select pl.* into p from public.plan pl join public.plan_option o on o.plan_id = pl.id where o.id = p_option_id;
  if p.id is null or not app.is_member(p.group_id, v) then perform app.fail('no such option'); end if;
  p := app.lock_open_plan(p.id);
  if p_maybe then
    delete from public.plan_vote where friend_id = v and option_id = p_option_id;
    insert into public.plan_maybe (plan_id, option_id, friend_id) values (p.id, p_option_id, v) on conflict do nothing;
  else
    delete from public.plan_maybe where option_id = p_option_id and friend_id = v;
  end if;
end $$;

-- 'Sat Oct 24, 7:00 PM EDT / 4:00 PM PDT': a time in each of the chat's zones,
-- as the agents write it.
create function app.time_label(p_at timestamptz, p_group_id bigint) returns text language plpgsql security definer set search_path = '' as $$
declare
  was text := current_setting('timezone');
  zone text;
  label text := '';
begin
  for zone in
    select app.zone(m.friend_id) as z from public.membership m where m.group_id = p_group_id group by z order by min(m.id)
  loop
    perform set_config('timezone', zone, true);
    label := label || case when label = '' then to_char(p_at, 'Dy Mon FMDD, ') else ' / ' end || to_char(p_at, 'FMHH12:MI AM TZ');
  end loop;
  perform set_config('timezone', was, true);
  return label;
end $$;

-- Adds the same thing at another time, votes for it, and says so in the chat
-- as a message from whoever suggested it. Returns the new option.
create function public.suggest_time(p_option_id bigint, p_starts_at timestamptz) returns bigint language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  o public.plan_option;
  p public.plan;
  what text;
  at_label text;
  new_id bigint;
begin
  select * into o from public.plan_option where id = p_option_id;
  select * into p from public.plan where id = o.plan_id;
  if p.id is null or not app.is_member(p.group_id, v) then perform app.fail('no such option'); end if;
  p := app.lock_open_plan(p.id);
  if p_starts_at is null or p_starts_at <= now() then perform app.fail('pick a time that hasn’t passed'); end if;
  if p_starts_at > now() + interval '60 days' then perform app.fail('pick a time in the next 60 days'); end if;
  if (select count(*) from public.plan_option where plan_id = p.id and suggested_by = v) >= 2 then
    perform app.fail('you’ve already suggested 2 times for this plan');
  end if;
  if (select count(*) from public.plan_option where plan_id = p.id) >= 8 then perform app.fail('this plan has all the options it can take'); end if;
  -- Labels read 'What · when'.
  what := case when o.starts_at is null then o.label else regexp_replace(o.label, ' · [^·]*$', '') end;
  if exists (select 1 from public.plan_option x where x.plan_id = p.id and x.starts_at = p_starts_at and starts_with(x.label, what)) then
    perform app.fail('that time is already an option');
  end if;
  at_label := app.time_label(p_starts_at, p.group_id);
  insert into public.plan_option (plan_id, label, detail, starts_at, link, map_link, suggested_by)
    values (p.id, what || ' · ' || at_label,
      -- The last part says who was free at the old time.
      (select coalesce(string_agg(part, ' · ' order by n), '') from unnest(string_to_array(o.detail, ' · ')) with ordinality x (part, n)
       where part !~ '^(Everyone''s free|Evening or weekend)'),
      p_starts_at, o.link, o.map_link, v)
    returning id into new_id;
  insert into public.feed_item (group_id, friend_id, kind, text, created_by)
    values (p.group_id, v, 'message', left('How about ' || at_label || ' for ' || what || '? I added it to the plan.', 500), 'friend');
  perform public.vote_plan(p.id, new_id);
  return new_id;
end $$;

revoke all on public.plan_maybe from anon, authenticated;
grant all on public.plan_maybe to service_role;
grant select on public.plan_maybe to authenticated;
revoke all on function
  app.on_maybe(), app.on_vote(), app.time_label(timestamptz, bigint),
  public.maybe_option(bigint, boolean), public.suggest_time(bigint, timestamptz)
from public, anon, authenticated;
grant execute on function public.maybe_option(bigint, boolean), public.suggest_time(bigint, timestamptz) to authenticated;
