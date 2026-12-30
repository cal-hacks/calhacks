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
- **Live updates:** when something changes, the database sends `{"what": "feed"}`
  (or `reactions`, `plans`, `social`, `me`, `reminders`, `agents`) to the private channel
  `friend:<id>` of everyone who may see it, and the app reads that part again.
  The content itself never goes over the channel.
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
- **Reminders:** `my_reminders()` works out which friends' birthdays and chosen
  holidays fall in the next week each time an app asks. Holidays that move, such
  as Easter and Diwali, have dates up to 2029 in `holiday_date`; add more after.
- **Agents:** the agent service uses the secret key, which skips row level
  security. Only it can post as an agent.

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
