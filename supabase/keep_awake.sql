-- Keeps the agent service awake. Render's free plan stops a service after 15
-- minutes without a request, so the database asks for its health page every 5.
--
-- Run once in the real project's SQL Editor. It isn't a migration because
-- local databases have no agents on Render to wake. Running it again is safe.
--
-- One always-on service uses about 744 of the 750 free hours Render gives a
-- workspace each month: a second free service there would use them up, and
-- Render would stop both until the next month.

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

select cron.schedule('keep-agents-awake', '*/5 * * * *', $$
  select net.http_get('https://waggle-ai.onrender.com/health', timeout_milliseconds := 60000)
$$);

-- Did it work? After 5 minutes, this shows the newest answers (200 is healthy):
--   select created, status_code, content, error_msg from net._http_response order by created desc limit 5;
-- To stop it:
--   select cron.unschedule('keep-agents-awake');
