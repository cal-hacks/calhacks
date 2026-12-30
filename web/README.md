# Orbit web app

React + TypeScript + Vite. Mobile and laptop layouts.

```bash
cd web
npm install
cp .env.example .env   # optional, see below
npm run dev            # http://localhost:5173 (also on your LAN IP for phones)
```

In development it talks to the local stand-in for Supabase: run `npm run dev` in
`supabase/` first, then make an account with any email and password.

## Pages

| Route | Page |
|---|---|
| `/auth` | Sign in with Google (email and password in development only) |
| `/welcome` | Permissions (calendars, location, photos, Screen Time). Shown once, right after sign-up |
| `/friends` | Requests, search, link contacts (picker / .vcf / paste), per-friend update frequency and what to share |
| `/settings` | Profile friends see, notifications, connected data (add calendars), log out, delete |
| `/goals` | Daily / weekly / monthly / yearly goals, how the agent tracks each, share toggle, manual logging |
| `/` | Dashboard: study hours this month, goals met per cadence, streaks, history |
| `/group` | The group chat (live): friends' messages, agent highlights, plan votes, check-ins |
| `/share` | Consent per source (share wins / planning only / off), Screen Time and photo uploads, Health Shortcut setup, Canvas |

## Notifications

`src/lib/push.ts` turns them on for a device and `public/sw.js` shows them. On
iPhone and iPad they only work once Waggle is added to the Home Screen (iOS 16.4
or later), so Safari there shows how. They need https, or localhost.

## Data layer

Two stores:

- **Live** (`src/lib/live.ts`, Supabase, see `supabase/`): accounts, profiles,
  friendships, chats, agent posts, plans and votes, plus what each person shares
  (shared goals with this period's progress, consent, roast opt-in, and the
  choices for each friend in `src/lib/sharing.ts`).
- **Local** (`src/lib/db.ts`, localStorage): this device's copy of your goals and
  their history, so they work offline. They only change through `src/lib/api.ts`,
  and `src/lib/goalSync.ts` saves them to your account and brings in changes from
  your other devices.

`live.ts`, `goalSync.ts`, `rows.ts` and `sharing.ts` are the same files in `mobile/`; change both.

## Env

- `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`: the Supabase project
  (default: the local stand-in, port 54321 on the host that served the page).
- `VITE_EMAIL_LOGIN=1`: show the email and password form in a production build too.
- `VITE_GOOGLE_CLIENT_ID`: enables real Google sign-in and Google Calendar
  (free/busy) consent.
- `VITE_AGENT_API_URL`: agent service base URL (default: port 8000 on the host
  that served the page). Uploads, the Health Shortcut, Google Calendar tokens
  (`/calendar/google/token`) and Canvas go there with the friend's ingest token.
  Only when it's set explicitly, Outlook / Apple calendar connect redirects to
  `${VITE_AGENT_API_URL}/oauth/<provider>/start?user_id=…&return_to=…` and expects
  a redirect back with `?connected=<provider>&account=<email>`.
