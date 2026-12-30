-- Goal wins wait in the database until an agent has posted them, so a win
-- that lands while the agents are asleep or restarting is still celebrated,
-- and never twice.

alter table public.goal
  add column created_at timestamptz not null default now(),
  -- When the goal was reached, until the agent has posted about it.
  add column won_at timestamptz,
  -- The friend's local day of the last win that was posted.
  add column celebrated_on date;

create function app.local_day(p_friend_id bigint, p_at timestamptz) returns date language plpgsql stable security definer set search_path = '' as $$
begin
  return (p_at at time zone (select timezone from public.friend where id = p_friend_id))::date;
exception when invalid_parameter_value then -- empty or unknown zone name in a profile
  return (p_at at time zone 'UTC')::date;
end $$;

-- Marks the goal done when progress reaches the target, and notes the win.
-- Goals start over each period, so the same goal can be won again.
create or replace function public.update_goal_progress(p_goal_id bigint, p_progress double precision) returns void language plpgsql security definer set search_path = '' as $$
declare
  g public.goal;
  today date;
  win timestamptz;
begin
  select * into g from public.goal where id = p_goal_id for update;
  if g.id is null then perform app.fail('no such goal'); end if;
  if not app.is_agent() and app.caller() <> g.friend_id then perform app.fail('you can only update your own goals'); end if;
  if not coalesce(p_progress >= 0, false) then perform app.fail('progress cannot be negative'); end if;
  today := app.local_day(g.friend_id, now());
  win := g.won_at;
  if p_progress < g.target then
    -- Back under the target the same day is a correction. Later it's a new
    -- period starting, and the win still stands.
    if app.local_day(g.friend_id, g.won_at) = today then win := null; end if;
  elsif g.status <> 'done'
    -- An app adding a goal it had already reached isn't news.
    and g.created_at < now() - interval '10 seconds'
    -- Undone and redone on the day it was celebrated is the same win.
    and g.celebrated_on is distinct from today then
    win := now();
  end if;
  update public.goal
    set progress = p_progress, status = case when p_progress >= target then 'done' else 'active' end, won_at = win
    where id = p_goal_id;
end $$;

-- Posts a waiting win to every chat where someone can hear it, and settles it
-- in the same transaction: a crash or a second agent can't post it twice.
-- Returns how many chats it went to.
create function public.post_goal_win(p_goal_id bigint, p_text text) returns int language plpgsql security definer set search_path = '' as $$
declare
  g public.goal;
  chat bigint;
  posted int := 0;
begin
  select * into g from public.goal where id = p_goal_id for update;
  if g.won_at is null then return 0; end if; -- deleted, corrected or already posted
  for chat in
    select m.group_id from public.membership m where m.friend_id = g.friend_id
      and exists (select 1 from public.membership o where o.group_id = m.group_id and o.friend_id <> g.friend_id)
      order by 1
  loop
    perform public.post_feed_item(chat, g.friend_id, 'goal_hit', p_text, 0, app.local_day(g.friend_id, now())::text);
    posted := posted + 1;
  end loop;
  update public.goal set won_at = null, celebrated_on = app.local_day(g.friend_id, g.won_at) where id = p_goal_id;
  return posted;
end $$;

revoke all on function app.local_day(bigint, timestamptz), public.post_goal_win(bigint, text) from public, anon, authenticated;
grant execute on function public.post_goal_win(bigint, text) to service_role;
