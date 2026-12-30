-- The demo world: a cast of people nobody signs in as, for development and
-- demos. NEVER run this on the production project: reset_demo() deletes every
-- account and message.
--
-- Class of '25's group chat died after graduation. Riley (San Francisco) and
-- Priya (Berkeley) live close; Maya (Austin) is one run from her goal; Sam
-- (Seattle) opted into roasts; Jordan (New York) has a heavy week, so plans
-- land after it; Alex (Boston) knows nobody yet. They accept friend requests
-- at once and the agent service gives them a voice (director.py).

-- The cast share everything with their friends.
create or replace function app.share_all(p_owner_id bigint, p_friend_id bigint) returns void language sql security definer set search_path = '' as $$
  insert into public.sharing (owner_id, friend_id, shares)
    values (p_owner_id, p_friend_id, array['checkins', 'goals', 'availability', 'places', 'fitness', 'screen_time'])
    on conflict do nothing;
$$;

create or replace function app.greet(p_cast_id bigint, p_other_id bigint) returns void language plpgsql security definer set search_path = '' as $$
declare line text;
begin
  select case username
    when 'demo' then 'hiii welcome!! 🐝 this app genuinely brought our group chat back from the dead'
    when 'maya_runs' then 'hey hey 🏃‍♀️ one more run this week and I hit my goal, hold me accountable'
    when 'sam_l' then 'yo!! welcome to the chaos 🦙 ask me about Gerald'
    when 'jordanp' then 'hi!! buried in briefs this week ⚖️ but I promise I read everything'
    when 'priya.k' then 'hiii 👋 just moved to Berkeley for my PhD, tell me your favorite spots'
    when 'alexr' then 'hey! glad you found me 🧗 always down for a climbing buddy'
  end into line from public.friend where id = p_cast_id and is_cast;
  if line is not null then
    perform app.share_all(p_cast_id, p_other_id);
    insert into public.feed_item (group_id, friend_id, kind, text, created_by)
      values (app.direct_chat(p_cast_id, p_other_id), p_cast_id, 'message', line, 'friend');
  end if;
end $$;

create or replace function public.reset_demo() returns void language plpgsql security definer set search_path = '' as $$
begin
  -- "where true": Supabase refuses a delete without a where.
  delete from public.friend_group where true;
  delete from public.agent_event where true;
  delete from public.secret where true;
  delete from auth.users where id in (select user_id from public.friend); -- takes their profile with it
  delete from public.friend where true;
end $$;

-- When it's `hour` o'clock for them, `day` days from today.
create or replace function app.local_time(p_tz text, p_day int, p_hour numeric) returns timestamptz language sql stable set search_path = '' as $$
  select (date_trunc('day', now() at time zone p_tz) + make_interval(days => p_day, mins => (p_hour * 60)::int)) at time zone p_tz;
$$;

create or replace function public.seed_demo() returns void language plpgsql security definer set search_path = '' as $$
declare
  riley bigint; priya bigint; maya bigint; sam bigint; jordan bigint;
  chat bigint; dm bigint; llama bigint;
  a bigint; b bigint; f public.friend; d int; weekend boolean; opens timestamptz;
begin
  if exists (select 1 from public.friend_group) then perform app.fail('data already exists; call reset_demo first'); end if;

  insert into public.friend (username, name, city, timezone, avatar, onboarded, is_cast) values ('demo', 'Riley Demo', 'San Francisco, CA', 'America/Los_Angeles', '📚', true, true) returning id into riley;
  insert into public.friend (username, name, city, timezone, avatar, onboarded, is_cast) values ('priya.k', 'Priya Kumar', 'Berkeley, CA', 'America/Los_Angeles', '🩺', true, true) returning id into priya;
  insert into public.friend (username, name, city, timezone, avatar, onboarded, is_cast) values ('maya_runs', 'Maya Chen', 'Austin, TX', 'America/Chicago', '🏃‍♀️', true, true) returning id into maya;
  insert into public.friend (username, name, city, timezone, avatar, onboarded, is_cast) values ('sam_l', 'Sam Lee', 'Seattle, WA', 'America/Los_Angeles', '🦙', true, true) returning id into sam;
  insert into public.friend (username, name, city, timezone, avatar, onboarded, is_cast) values ('jordanp', 'Jordan Park', 'New York, NY', 'America/New_York', '⚖️', true, true) returning id into jordan;
  insert into public.friend (username, name, city, timezone, avatar, onboarded, is_cast) values ('alexr', 'Alex Rivera', 'Boston, MA', 'America/New_York', '🧗', true, true);

  perform app.create_defaults(x.id) from public.friend x;
  update public.consent c set share_level = v.level
    from (values
      (riley, 'calendar', 'highlights'), (riley, 'canvas', 'planning_only'), (riley, 'screen_time', 'highlights'), (riley, 'photos', 'highlights'),
      (priya, 'calendar', 'highlights'), (priya, 'photos', 'highlights'),
      (maya, 'calendar', 'highlights'), (maya, 'canvas', 'planning_only'), (maya, 'photos', 'highlights'),
      (sam, 'calendar', 'highlights'), (sam, 'screen_time', 'highlights'), (sam, 'photos', 'highlights'),
      (jordan, 'calendar', 'highlights'), (jordan, 'canvas', 'highlights'), (jordan, 'screen_time', 'highlights')
    ) as v (who, source, level)
    where c.friend_id = v.who and c.source = v.source;
  update public.friend_settings set roast_ok = true where friend_id = sam;
  update public.friend_settings set check_on_me = true, trusted_friend_ids = array[sam] where friend_id = maya;
  -- Maya's birthday is always a few days off.
  insert into public.reminder_settings (friend_id, birth_month, birth_day)
    select maya, extract(month from t.d), extract(day from t.d) from (select app.local_day(maya, now()) + 4 as d) t;

  -- The group are all friends with each other, each pair with a 1:1 chat.
  insert into public.friend_group (name) values ('Class of ’25 🎓') returning id into chat;
  foreach a in array array[riley, priya, maya, sam, jordan] loop
    insert into public.membership (group_id, friend_id) values (chat, a);
    foreach b in array array[riley, priya, maya, sam, jordan] loop
      if a < b then perform app.befriend(a, b); end if;
      if a <> b then perform app.share_all(a, b); end if;
    end loop;
  end loop;

  insert into public.stat (friend_id, type, value, recorded_at, source) values
    (sam, 'screen_time', '{"daily_avg_hours": 6.4, "top_apps": ["TikTok", "Instagram", "YouTube"], "pickups": 142}', now() - interval '1 day', 'seed'),
    (jordan, 'screen_time', '{"daily_avg_hours": 2.1, "top_apps": ["Canvas", "Slack", "Safari"], "pickups": 58}', now() - interval '1 day', 'seed'),
    (jordan, 'busy_week', jsonb_build_object('reason', 'deadlines', 'count', 4, 'through', (now() at time zone 'America/New_York')::date + 2)::text, now() - interval '1 day', 'seed'),
    (jordan, 'canvas_deadlines', '{"items": ["Moot court brief", "Contracts memo", "Evidence reading", "Clinic intake notes"]}', now() - interval '1 day', 'seed');
  insert into public.goal (friend_id, description, target, progress) values
    (maya, 'Run 4 times this week', 4, 3), (sam, 'Read 2 books this month', 2, 1), (jordan, 'Finish moot court brief', 1, 0);
  insert into public.photo (friend_id, place_name, taken_at, obscurity_score, caption)
    values (sam, 'Llama farm near Snohomish, WA', now() - interval '3 days', 0.92, 'Sam made a new friend. He is fluffier than all of us.') returning id into llama;
  insert into public.photo_location values (llama, 47.91, -122.09);

  dm := app.direct_chat(riley, priya);
  insert into public.feed_item (group_id, friend_id, kind, text, created_by, created_at) values
    (chat, jordan, 'message', 'is it just me or has this chat been dead since graduation 💀', 'friend', app.local_time('America/New_York', -10, 21)),
    (chat, maya, 'message', 'it’s not just you lol', 'friend', app.local_time('America/Chicago', -10, 22)),
    (chat, priya, 'message', 'update: I moved to Berkeley for my PhD 🐻 Riley we’re like 20 min apart now', 'friend', app.local_time('America/Los_Angeles', -2, 12)),
    (dm, priya, 'message', 'you’re in SF right?? we NEED to hang now that I’m close', 'friend', app.local_time('America/Los_Angeles', -2, 13)),
    (dm, riley, 'message', 'yes!! I’ll find us something fun', 'friend', app.local_time('America/Los_Angeles', -2, 13.5));

  -- Free time for the next week: evenings, and most of the weekend.
  for f in select * from public.friend where id in (riley, priya, maya, sam, jordan) loop
    for d in 0..6 loop
      continue when f.id = jordan and d <= 2; -- deadlines
      weekend := extract(isodow from (now() at time zone f.timezone)::date + d) >= 6;
      opens := app.local_time(f.timezone, d, case when weekend then 10 else 18 end);
      continue when app.local_time(f.timezone, d, 22) < now() + interval '1 hour';
      insert into public.free_block (friend_id, starts_at, ends_at) values (f.id, greatest(opens, now()), app.local_time(f.timezone, d, 22));
    end loop;
  end loop;
end $$;

revoke all on function public.reset_demo(), public.seed_demo() from public, anon, authenticated;
grant execute on function public.reset_demo(), public.seed_demo() to service_role;
