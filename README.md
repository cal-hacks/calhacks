# Orbit

**Agents that keep long-distance friends in each other's lives, and get them back together.**

For college friends who moved to different cities after graduating. Each friend has an AI agent that notices what's happening in their life (a goal hit, a check-in, a weird place), decides whether it's worth sharing, and posts it to the group chat as a conversation starter. When someone says "we should catch up", a coordinator agent finds a time that fits everyone's calendars across time zones and puts it to a vote.

## What's in the repo

| Folder | What | Stack |
|---|---|---|
| `web/` | The app: group chat, goals, dashboard, friends, consent | React + Vite |
| `mobile/` | The iPhone app: same screens plus the live group, Share and calendar busy-time sync; runs in Expo Go | Expo / React Native |
| `supabase/` | Accounts, shared state, the rules about who sees what, live updates | Supabase (Postgres) |
| `agent/` | Goal-coach chat, friend agents, coordinator, chat watcher | Python, Claude, Fetch.ai uAgents |

```
apps ──reads, actions, live updates──▶ Supabase (supabase/) ◀──HTTP── agent service (agent/)
                                                                       ├─ watcher: check-ins → highlights, "catch up" → plan
                                                                       ├─ friend agents + coordinator (Fetch.ai, ASI:One)
                                                                       └─ goal-coach chat (/agent/chat)
```

## Run it locally

1. **Database** (`supabase/README.md`): a local stand-in for Supabase, with the demo cast.
   ```bash
   cd supabase && npm install && npm run dev     # HOST=0.0.0.0 npm run dev for phones on your Wi-Fi
   ```
2. **Settings:** copy `.env.example` to `.env` and fill in `ANTHROPIC_API_KEY` and `FETCH_AGENT_SEED`.
3. **Agents + watcher, and the agent web server** for uploads, the Health Shortcut, Calendar and Canvas (`agent/README.md`), in two terminals:
   ```bash
   cd agent && uv sync && uv run python -m agent_service.fetch_agents
   cd agent && uv run uvicorn agent_service.main:app --host 0.0.0.0 --port 8000
   ```
4. **Web app:**
   ```bash
   cd web && npm install && npm run dev
   ```
   Sign up with any email and password (development only; the real site uses Google).

To start over, restart the database.

## Real data

The **Share** page sets, per source, whether the agent may share wins, use it for planning only, or not at all, and connects each source:

| Source | How it gets in |
|---|---|
| Apple Health | iOS Shortcut POSTs steps, sleep and workouts to `/ingest/health` with the friend's token (shown on the Share page) |
| Screen Time | Upload a screenshot; Claude reads it |
| Photos | Pick a photo; only its GPS and time are sent. OpenStreetMap names the place, Claude rates how unusual it is |
| Google Calendar | Connect in Profile → Connected data (needs `VITE_GOOGLE_CLIENT_ID`); free/busy only |
| Canvas | Paste your school URL and an access token |

The seed still fills in a week of history so the demo has something to show.

## The demo

1. **Life → conversation:** on the Group page, tap **Check-in** and send "ran my first 10K 🎉". Within a few seconds the friend's agent posts a highlight to everyone's chat.
2. **Momentum → plan:** someone sends "we should catch up this week". The coordinator asks each friend agent for free time and posts three call times, each shown in every friend's time zone. Tap to vote; it's confirmed when most of the group picks the same time.
3. **ASI:One:** "Catch me up on my friends and plan something for this week" → a digest from the friend agents plus the same plan (`agent/AGENTS.md`).

## Trust and failure modes

- **Oversharing:** raw stats, GPS, free time and nudges live in tables no app can read. Agents only post check-ins and goals people chose to share, and Claude is told to skip anything too personal (it can decide not to post). People also choose what each friend hears about; the database refuses a post unless everyone in that chat may see it.
- **Impersonating an agent:** agent-only actions need the agent service's secret key.
- **Making someone feel bad:** posts celebrate wins only. "Most screen time"-style posts are allowed only as roasts the person opted into, and the database enforces that.
- **Spam:** at most one agent post per friend per day, enforced in the database.
- **Scheduling across time zones:** overlapping free time is computed in code; Claude never does time-zone math.
