-- What Claude costs. The agent service adds one row per Claude call
-- (agent/agent_service/costs.py). To read it, in the SQL Editor:
--
--   select * from app.claude_costs;
--
-- No text from the call and no names, so it says nothing about anyone.

-- In `app`, so no API can read it.
create table app.claude_call (
  id bigint generated always as identity primary key,
  called_at timestamptz not null default now(),
  purpose text not null, -- plan, post, digest, photo, screen_time, coach, demo_cast, other
  model text not null,
  input_tokens int not null, -- not counting cached ones
  output_tokens int not null,
  cache_read_tokens int not null,
  cache_write_tokens int not null,
  searches int not null,
  cost_usd numeric(12, 6) -- null: unknown (we stopped waiting, or no price for the model)
);

create function public.log_claude_call(p_purpose text, p_model text, p_input_tokens int, p_output_tokens int, p_cache_read_tokens int, p_cache_write_tokens int, p_searches int, p_cost_usd numeric) returns void language sql security definer set search_path = '' as $$
  insert into app.claude_call (purpose, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, searches, cost_usd)
    values (p_purpose, p_model, p_input_tokens, p_output_tokens, p_cache_read_tokens, p_cache_write_tokens, p_searches, p_cost_usd);
$$;

-- One line per day (UTC) and purpose, newest first.
create view app.claude_costs as
  select (called_at at time zone 'UTC')::date as day, purpose,
    count(*) as calls,
    count(*) filter (where cost_usd is null) as unknown_cost, -- not in cost_usd, so the real total is higher
    sum(searches) as searches,
    round(coalesce(sum(cost_usd), 0), 4) as cost_usd
  from app.claude_call group by 1, 2 order by 1 desc, 6 desc;

revoke all on app.claude_call, app.claude_costs from public, anon, authenticated;
revoke all on function public.log_claude_call(text, text, int, int, int, int, int, numeric) from public, anon, authenticated;
grant execute on function public.log_claude_call(text, text, int, int, int, int, int, numeric) to service_role;

-- 'note': the coordinator telling a chat something that isn't a plan, such as
-- reaching the day's limit. Skipped if another migration already allowed it.
do $$
begin
  if (select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.feed_item'::regclass and conname = 'feed_item_kind_check') not like '%''note''%' then
    alter table public.feed_item drop constraint feed_item_kind_check;
    alter table public.feed_item add constraint feed_item_kind_check
      check (kind in ('message', 'highlight', 'goal_hit', 'obscure_place', 'roast', 'plan_proposal', 'plan_locked', 'note'));
  end if;
end $$;
