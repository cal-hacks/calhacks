-- Birthday and holiday reminders: a heads-up from a week before, and one on
-- the day.
--
-- Nothing is sent or saved ahead of time. Each app asks what's coming up
-- (my_reminders), so a reminder can't be missed while the agents are down.
-- Friends learn of a birthday only in the week before it. Nobody but you can
-- see which holidays you picked.

create table public.holiday (
  key text primary key,
  name text not null,
  emoji text not null,
  sort int not null, -- roughly the order they fall in the year
  approximate boolean not null default false -- can shift a day by place or moon sighting
);

-- When each one falls. Fixed dates go to 2036; the ones that move go to 2029
-- and then need more rows here.
create table public.holiday_date (
  holiday_key text not null references public.holiday (key) on delete cascade,
  day date not null,
  primary key (holiday_key, day)
);

create table public.reminder_settings (
  friend_id bigint primary key references public.friend (id) on delete cascade,
  -- Day and month only: we never ask for the year.
  birth_month int,
  birth_day int,
  birthdays boolean not null default true, -- remind me of friends' birthdays
  holidays text[] not null default '{}', -- the ones I picked; none to start with
  check ((birth_month is null) = (birth_day is null))
);

-- Reminders someone has put away.
create table public.reminder_hidden (
  friend_id bigint not null references public.friend (id) on delete cascade,
  key text not null,
  hidden_at timestamptz not null default now(),
  primary key (friend_id, key)
);

insert into public.holiday (key, name, emoji, sort, approximate) values
  ('lunar_new_year', 'Lunar New Year', '🧧', 1, false),
  ('valentines', 'Valentine’s Day', '💌', 2, false),
  ('eid_al_fitr', 'Eid al-Fitr', '🌙', 3, true),
  ('st_patricks', 'St. Patrick’s Day', '☘️', 4, false),
  ('holi', 'Holi', '🎨', 5, true),
  ('easter', 'Easter', '🐣', 6, false),
  ('passover', 'Passover (first night)', '🍷', 7, false),
  ('eid_al_adha', 'Eid al-Adha', '🕌', 8, true),
  ('juneteenth', 'Juneteenth', '✊🏾', 9, false),
  ('july_4', 'Fourth of July', '🎆', 10, false),
  ('rosh_hashanah', 'Rosh Hashanah (first night)', '🍎', 11, false),
  ('diwali', 'Diwali', '🪔', 12, true),
  ('halloween', 'Halloween', '🎃', 13, false),
  ('thanksgiving', 'Thanksgiving (US)', '🦃', 14, false),
  ('hanukkah', 'Hanukkah (first night)', '🕎', 15, false),
  ('christmas', 'Christmas', '🎄', 16, false),
  ('kwanzaa', 'Kwanzaa (first day)', '🕯️', 17, false),
  ('new_year', 'New Year’s Eve', '🥂', 18, false);

insert into public.holiday_date (holiday_key, day)
  select f.key, make_date(y, f.m, f.d)
  from generate_series(2026, 2036) y
  cross join (values ('valentines', 2, 14), ('st_patricks', 3, 17), ('juneteenth', 6, 19), ('july_4', 7, 4),
    ('halloween', 10, 31), ('christmas', 12, 25), ('kwanzaa', 12, 26), ('new_year', 12, 31)) f (key, m, d);

-- The fourth Thursday of November.
insert into public.holiday_date (holiday_key, day)
  select 'thanksgiving', make_date(y, 11, 22) + (11 - extract(isodow from make_date(y, 11, 22))::int) % 7
  from generate_series(2026, 2036) y;

insert into public.holiday_date (holiday_key, day) values
  ('lunar_new_year', '2027-02-06'), ('lunar_new_year', '2028-01-26'), ('lunar_new_year', '2029-02-13'),
  ('eid_al_fitr', '2027-03-09'), ('eid_al_fitr', '2028-02-26'), ('eid_al_fitr', '2029-02-14'),
  ('holi', '2027-03-22'), ('holi', '2028-03-11'), ('holi', '2029-03-01'),
  ('easter', '2027-03-28'), ('easter', '2028-04-16'), ('easter', '2029-04-01'),
  ('passover', '2027-04-21'), ('passover', '2028-04-10'), ('passover', '2029-03-30'),
  ('eid_al_adha', '2027-05-16'), ('eid_al_adha', '2028-05-05'), ('eid_al_adha', '2029-04-24'),
  ('rosh_hashanah', '2027-10-01'), ('rosh_hashanah', '2028-09-20'), ('rosh_hashanah', '2029-09-09'),
  ('diwali', '2027-10-29'), ('diwali', '2028-10-17'), ('diwali', '2029-11-05'),
  ('hanukkah', '2027-12-24'), ('hanukkah', '2028-12-12'), ('hanukkah', '2029-12-01');

-- ============================ what's coming up ============================

-- The next time a birthday comes round, today included. February 29 is kept
-- on the 28th in other years.
create function app.next_birthday(p_month int, p_day int, p_today date) returns date language sql immutable set search_path = '' as $$
  select min(d) from (
    select least(make_date(y, p_month, 1) + p_day - 1, (make_date(y, p_month, 1) + interval '1 month' - interval '1 day')::date) as d
    from generate_series(extract(year from p_today)::int, extract(year from p_today)::int + 1) y
  ) x where d >= p_today;
$$;

-- What to remind one person of, by their own calendar day. The key changes on
-- the day itself, so putting away the heads-up doesn't hide that one.
create function app.reminders_for(p_friend_id bigint)
returns table (key text, kind text, day date, days_away int, friend_id bigint, name text, emoji text, approximate boolean)
language sql stable security definer set search_path = '' as $$
  with me as (
    select p_friend_id as id, app.local_day(p_friend_id, now()) as today,
      coalesce(s.birthdays, true) as birthdays, coalesce(s.holidays, '{}') as holidays
    from (select 1) one left join public.reminder_settings s on s.friend_id = p_friend_id
  ), found as (
    select 'birthday:' || f.id as what, 'birthday' as kind, app.next_birthday(b.birth_month, b.birth_day, me.today) as day,
      f.id as friend_id, f.name, '🎂' as emoji, false as approximate
    from me
    join public.friendship x on x.status = 'accepted' and me.id in (x.from_id, x.to_id)
    join public.friend f on f.id = case when x.from_id = me.id then x.to_id else x.from_id end
    join public.reminder_settings b on b.friend_id = f.id and b.birth_month is not null
    where me.birthdays
    union all
    select 'holiday:' || h.key, 'holiday', d.day, 0, h.name, h.emoji, h.approximate
    from me
    join public.holiday h on h.key = any (me.holidays)
    join public.holiday_date d on d.holiday_key = h.key
  ), due as (
    select f.what || ':' || f.day || case when f.day = me.today then ':today' else ':soon' end as key, f.*, f.day - me.today as days_away
    from found f cross join me
    where f.day between me.today and me.today + 7
  )
  select d.key, d.kind, d.day, d.days_away, d.friend_id, d.name, d.emoji, d.approximate
  from due d
  where not exists (select 1 from public.reminder_hidden h where h.friend_id = p_friend_id and h.key = d.key)
  order by d.day, d.kind, d.name;
$$;

create function public.my_reminders()
returns table (key text, kind text, day date, days_away int, friend_id bigint, name text, emoji text, approximate boolean)
language sql stable security definer set search_path = '' as $$
  select * from app.reminders_for(app.me());
$$;

-- ============================ actions ============================

-- Your birthday, or null and null to remove it.
create function public.set_birthday(p_month int, p_day int) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  if (p_month is null) <> (p_day is null) then perform app.fail('pick both a month and a day'); end if;
  begin
    perform make_date(2000, p_month, p_day); -- a leap year, so February 29 counts
  exception when datetime_field_overflow then
    perform app.fail('that day isn’t in the calendar');
  end;
  insert into public.reminder_settings (friend_id, birth_month, birth_day) values (v, p_month, p_day)
    on conflict (friend_id) do update set birth_month = excluded.birth_month, birth_day = excluded.birth_day;
end $$;

create function public.set_reminders(p_birthdays boolean, p_holidays text[]) returns void language plpgsql security definer set search_path = '' as $$
declare
  v bigint := app.caller();
  picked text[] := array(select h.key from public.holiday h where h.key = any (p_holidays) order by h.sort);
begin
  insert into public.reminder_settings (friend_id, birthdays, holidays) values (v, coalesce(p_birthdays, true), picked)
    on conflict (friend_id) do update set birthdays = excluded.birthdays, holidays = excluded.holidays;
end $$;

-- Puts one away. Keys carry their date, so old ones can go.
create function public.hide_reminder(p_key text) returns void language plpgsql security definer set search_path = '' as $$
declare v bigint := app.caller();
begin
  delete from public.reminder_hidden where friend_id = v and hidden_at < now() - interval '30 days';
  insert into public.reminder_hidden (friend_id, key)
    select v, r.key from app.reminders_for(v) r where r.key = p_key
    on conflict do nothing;
end $$;

-- ============================ live updates ============================

create function app.on_reminder_change() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform app.poke(array[new.friend_id], 'reminders');
  return null;
end $$;

-- A birthday added, moved or removed changes what friends are reminded of.
create function app.on_birthday_change() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform app.poke(
    (select array_agg(case when x.from_id = new.friend_id then x.to_id else x.from_id end)
       from public.friendship x where x.status = 'accepted' and new.friend_id in (x.from_id, x.to_id)), 'reminders');
  return null;
end $$;

create trigger tell_me after insert or update on public.reminder_settings for each row execute function app.on_reminder_change();
create trigger tell_me after insert on public.reminder_hidden for each row execute function app.on_reminder_change();
create trigger tell_friends_new after insert on public.reminder_settings for each row
  when (new.birth_month is not null) execute function app.on_birthday_change();
create trigger tell_friends_changed after update on public.reminder_settings for each row
  when ((new.birth_month, new.birth_day) is distinct from (old.birth_month, old.birth_day)) execute function app.on_birthday_change();

-- ============================ permissions ============================

alter table public.holiday enable row level security;
alter table public.holiday_date enable row level security;
alter table public.reminder_settings enable row level security;
alter table public.reminder_hidden enable row level security;
create policy "everyone can pick from the list" on public.holiday for select to authenticated using (true);
create policy "your own reminder settings" on public.reminder_settings for select to authenticated
  using (friend_id = (select app.me()));

revoke all on public.holiday, public.holiday_date, public.reminder_settings, public.reminder_hidden from anon, authenticated;
grant select on public.holiday, public.reminder_settings to authenticated;
grant all on public.holiday, public.holiday_date, public.reminder_settings, public.reminder_hidden to service_role;

revoke all on function
  app.next_birthday(int, int, date), app.reminders_for(bigint), app.on_reminder_change(), app.on_birthday_change(),
  public.my_reminders(), public.set_birthday(int, int), public.set_reminders(boolean, text[]), public.hide_reminder(text)
from public, anon, authenticated;
grant execute on function
  public.my_reminders(), public.set_birthday(int, int), public.set_reminders(boolean, text[]), public.hide_reminder(text)
to authenticated, service_role;
