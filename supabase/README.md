# Waggle database (Supabase)

Everything people share lives in one Supabase project: accounts (Google
sign-in), tables, the rules about who may see and do what, and live updates.

| File | What |
|---|---|
| `migrations/` | The whole database: tables, row level security, and the actions the apps and agents call |
| `demo.sql` | The demo cast and `seed_demo()` / `reset_demo()`. **Never run it on the real project** |
| `keep_awake.sql` | Pings the agent service so Render's free plan doesn't put it to sleep. Run once, on the real project only |
| `dev.ts` | A stand-in for Supabase on your own machine |
| `test/` | Tests of the rules, on a real Postgres in-process |

```bash
cd supabase
npm install
npm test
npm run dev                  # http://localhost:54321, in memory, demo cast loaded
HOST=0.0.0.0 npm run dev     # also reachable from phones on your Wi-Fi
```

The stand-in only knows email and password sign-in, and forgets everything when
it stops. The apps use it by default in development.

## How it works

- **Reading:** apps read tables directly. Row level security returns only what
  the signed-in person may see. Stats, photos, GPS, free time, check-ins and
  tokens can't be read by any app.
- **Doing:** nobody writes to tables. Apps call actions (`send_message`,
  `vote_plan`, ...), which check the rules. A refusal has code `P0001` and a
  message meant for people.
- **Did you go?:** `plans_to_check()` lists locked-in plans from the day after until
  you answer or a week passes. Answers stay private. To see how plans turn out,
  run this in the SQL Editor: `select plan_id, count(*) filter (where went) as went,
  count(*) filter (where not went) as missed from plan_outcome group by 1;`
- **Live updates:** when something changes, the database sends `{"what": "feed"}`
  (or `reactions`, `plans`, `social`, `me`, `goals`, `reminders`, `agents`) to the private channel
  `friend:<id>` of everyone who may see it, and the app reads that part again.
  The content itself never goes over the channel.
- **Plan page:** `share_plan()` makes the token in `/plan/<token>`. `shared_plan()` and
  `vote_shared_plan()` are the only functions signed-out callers may use; both need
  that token and reach only that plan. `web/api/plan.js` adds the link preview.
- **Notifications:** triggers queue who should hear about what in `app.push`. The
  agent service calls `claim_pushes()` every few seconds, sends what's due, and
  settles it with `finish_pushes()`. Quiet hours, mutes, bundling and wording
  are all decided in `claim_pushes()`.
- **Invite links:** `create_invite()` makes the token in `/join/<token>`. Opening one
  needs an account, so signed-out callers still get nothing. Links last 14 days
  from when they were last shared.
- **Blocks and reports:** `block_person()` ends the friendship; row level security
  then hides the other's messages in shared groups. Read reports in the SQL Editor:
  `select r.*, a.username as reporter, b.username as about from report r join friend a on a.id = r.reporter_id join friend b on b.id = r.about_id order by r.id desc;`
- **Photos in chats:** files are in the private Storage bucket `chat-photos`, as
  `<chat id>/<random>.jpg`. `start_photo()` gives a name, the app uploads the file, and
  `send_photo()` posts it. `can_see_photo()` checks every download: you must be in the
  chat and not have blocked the sender. SQL can't delete files, so the agent service
  deletes the ones `photos_to_delete()` finds, every hour. Limits: 2 MB a file, 50 a
  day each, and 900 MB in all, because the free plan holds 1 GB (raise it in
  `app.photo_problem()` on a bigger plan). A report's `photo` is the file to open under
  Storage in the dashboard; delete the report once it's dealt with, or the file stays.
- **Goals:** a person's goals and history are in `my_goal` and `goal_log`, which
  only they can read. `sync_goals()` saves what changed on a device and returns
  everything. Goals the agents may share also get a row in `goal`, with this
  period's progress, which `sync_goals()` keeps in step.
- **Maybe and other times:** `maybe_option()` marks an option without voting, and
  never counts. `suggest_time()` adds an option at another time and posts a message.
- **Reminders:** `my_reminders()` works out which friends' birthdays and chosen
  holidays fall in the next week each time an app asks. Holidays that move, such
  as Easter and Diwali, have dates up to 2029 in `holiday_date`; add more after.
- **Budgets:** `my_budget()` shows people only their own. `plan_context()` gives the
  agent service the lowest in a chat, without whose it is. It drops ideas that cost
  more after Claude answers; Claude and the chat are never told there's a budget.
- **Nudges:** the agent service calls `find_nudges()` every hour. It picks a friend
  someone hasn't talked to (one a week) and handles Check on me. `my_nudges()` is
  what each app shows, including friendversaries and plans from past years.
- **Agents:** the agent service uses the secret key, which skips row level
  security. Only it can post as an agent.

## What Claude costs

One row per Claude call lands in `app.claude_call`, which no app can read. In the
SQL Editor:

```sql
select * from app.claude_costs;                              -- by day and purpose
select date_trunc('month', called_at) as month, sum(cost_usd) from app.claude_call group by 1;
```

`unknown_cost` counts calls the agent service stopped waiting for (a plan search
past `SEARCH_TIMEOUT_S`). Claude may still bill those, so the invoice in the Claude Console
can be higher than these totals.

## Setting up the real project

1. Create a project at supabase.com (the free plan allows 2 active projects).
2. SQL Editor: run the files in `migrations/`, in order. Not `demo.sql`.
   Then run `keep_awake.sql`, so the agents on Render stay awake.
3. Authentication → Sign In / Providers:
   - **Google:** turn on. Client IDs: the web client ID, then the iOS one, separated
     by a comma. Client secret: the web client's. For the iPhone app, also turn on
     "Skip nonce checks".
   - **Email:** turn off, so Google is the only way in.
4. Google Cloud Console → the web client → Authorized JavaScript origins: add the
   site's address.
5. Project Settings → API Keys, then set:

   | Where | Variable | Value |
   |---|---|---|
   | Vercel | `VITE_SUPABASE_URL` | Project URL |
   | Vercel | `VITE_SUPABASE_PUBLISHABLE_KEY` | `sb_publishable_...` |
   | Render, `.env` | `SUPABASE_URL` | Project URL |
   | Render, `.env` | `SUPABASE_SECRET_KEY` | `sb_secret_...` |

   The secret key can read and change everything. It never goes in a `VITE_` or
   `EXPO_PUBLIC_` variable.

A free project pauses after a week without activity.
