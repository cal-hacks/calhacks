"""The agent service's web server: real data in (Health Shortcut, Screen Time
screenshots, photos, Google Calendar free/busy, Canvas deadlines) and the
goal-coach chat (`POST /agent/chat`, from app/main.py).

Run from agent/:  uv run uvicorn agent_service.main:app --host 0.0.0.0 --port 8000
"""

import asyncio
import logging
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime, timedelta
from typing import Annotated

import httpx
from fastapi import Depends, FastAPI, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from app.main import router as coach_router

from . import canvas, heartbeat
from .auth import current_friend
from .config import load_settings
from .costs import COSTS
from .google_calendar import (
    MAX_CALENDARS, PRIMARY, CalendarInfo, GoogleAuthError, GoogleToken, NeedsPermission, OAuthClient, TokenStore,
    list_calendars, refresh_due, sync_device_busy, sync_friend, usable_token,
)
from .google_oauth import router as google_oauth_router
from .ingest import router as ingest_router
from .llm import Llm
from .persist import Mirror
from .push import Pusher
from .push import router as push_router
from .db import Db

log = logging.getLogger(__name__)
settings = load_settings()

CALENDAR_POLL_SECONDS = 60
NUDGE_POLL_SECONDS = 3600
PHOTO_POLL_SECONDS = 3600


async def refresh_calendars(app: FastAPI) -> None:
    while True:
        await asyncio.sleep(CALENDAR_POLL_SECONDS)
        try:
            await refresh_due(app.state.db, app.state.google, app.state.tokens, oauth=app.state.google_oauth)
            await canvas.refresh_due(app.state.db, app.state.google, app.state.canvas)
        except Exception:
            log.exception("Calendar refresh failed")


async def find_nudges(app: FastAPI) -> None:
    """The database picks who to nudge about whom (supabase/migrations/*_nudges.sql)."""
    wait = 60  # soon after starting, then every hour
    while True:
        await asyncio.sleep(wait)
        wait = NUDGE_POLL_SECONDS
        try:
            await app.state.db.call("find_nudges")
        except Exception:
            log.exception("Couldn't look for nudges")


async def delete_photos(db: Db) -> None:
    """Deletes the files of chat photos nobody can see any more (supabase/migrations/*_chat_photos.sql)."""
    if names := await db.call("photos_to_delete"):
        await db.remove_files("chat-photos", names)
        log.info("Deleted %d chat photos no longer in use", len(names))


async def clean_up_photos(app: FastAPI) -> None:
    wait = 60
    while True:
        await asyncio.sleep(wait)
        wait = PHOTO_POLL_SECONDS
        try:
            await delete_photos(app.state.db)
        except Exception:
            log.exception("Couldn't delete old photos")


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Tests replace app.state.db, .google and .tokens before the first request.
    if not hasattr(app.state, "db"):
        app.state.db = Db(settings.supabase_url, settings.supabase_secret_key)
    COSTS.use(app.state.db)
    if not hasattr(app.state, "google"):
        app.state.google = httpx.AsyncClient(timeout=10)
    if not hasattr(app.state, "tokens"):
        app.state.tokens = TokenStore(settings.google_token_file)
        # The host's disk doesn't survive restarts: keep logins in the database too.
        await app.state.tokens.attach(Mirror(app.state.db, "google_tokens"))
    if not hasattr(app.state, "canvas"):
        app.state.canvas = canvas.CanvasStore(settings.google_token_file.with_name(".canvas_tokens.json"))
        await app.state.canvas.attach(Mirror(app.state.db, "canvas_logins"))
    if not hasattr(app.state, "llm"):
        app.state.llm = Llm(settings.anthropic_api_key, login=settings.claude_login)
    if not hasattr(app.state, "google_oauth"):
        app.state.google_oauth = (
            OAuthClient(settings.google_client_id, settings.google_client_secret)
            if settings.google_client_id and settings.google_client_secret
            else None
        )
    app.state.public_url = settings.public_url
    app.state.web_origins = settings.web_origins
    # Shared outbound client (Google, Canvas, OpenStreetMap).
    app.state.http = app.state.google
    contact = settings.public_url if settings.public_url.startswith("https://") else "https://waggle-ai.onrender.com"
    app.state.pusher = Pusher(app.state.db, app.state.http, contact)
    jobs = (refresh_calendars(app), find_nudges(app), clean_up_photos(app), app.state.pusher.run())
    background = [asyncio.create_task(job) for job in jobs]
    yield
    for task in background:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
    await app.state.google.aclose()
    await app.state.db.aclose()


app = FastAPI(title="Agent service", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.web_origins,
    allow_methods=["*"],
    allow_headers=["Authorization", "Content-Type"],
)

Friend = Annotated[int, Depends(current_friend)]


@app.get("/health")
async def health(response: Response):
    """Render restarts the service when this keeps failing, so it covers the agents too."""
    if problem := await heartbeat.problem(settings.fetch_port):
        response.status_code = 503
        return {"ok": False, "agents": problem}
    return {"ok": True}


app.include_router(coach_router)
app.include_router(ingest_router)
app.include_router(google_oauth_router)
app.include_router(push_router)


# Lets the web app and the Shortcut check that an ingest token works.
@app.get("/me")
async def me(friend_id: Friend):
    rows = await app.state.db.select("friend", "id, name", id=friend_id)
    if not rows:
        raise HTTPException(404, "friend not found")
    return {"friend_id": friend_id, "name": rows[0]["name"]}


class GoogleTokenIn(BaseModel):
    access_token: str = Field(min_length=1, max_length=4096)
    # Seconds, as Google's token response gives it.
    expires_in: int = Field(default=3600, gt=0, le=86400)


# The web app's Google Calendar connect flow hands us its access token. We
# keep it (never readable by any app), store real free blocks now, and refresh
# them while the token lasts.
@app.post("/calendar/google/token")
async def google_calendar_token(body: GoogleTokenIn, friend_id: Friend):
    now = datetime.now(UTC)
    app.state.tokens.put(
        friend_id, GoogleToken(body.access_token, now + timedelta(seconds=body.expires_in))
    )
    status = await sync_friend(app.state.db, app.state.google, app.state.tokens, friend_id, now=now, oauth=app.state.google_oauth)
    if status == "expired":
        raise HTTPException(400, "Google didn't accept that token")
    return {"status": status}


async def their_calendars(friend_id: int) -> tuple[str, list[CalendarInfo]]:
    """'ok' and their calendars, or why we can't see them: 'not_connected' or 'reconnect'."""
    s = app.state
    try:
        token = await usable_token(s.google, s.tokens, friend_id, s.google_oauth, datetime.now(UTC))
        if token is None:
            return "not_connected", []
        return "ok", await list_calendars(s.google, token.access_token)
    except NeedsPermission:
        return "reconnect", []
    except GoogleAuthError:
        s.tokens.drop(friend_id)
        return "not_connected", []
    except httpx.HTTPError as e:
        raise HTTPException(502, "Google didn't answer. Try again in a moment.") from e


# The calendar card's "Choose calendars": what there is, and what counts now.
@app.post("/calendar/google/list")
async def google_calendar_list(friend_id: Friend):
    status, found = await their_calendars(friend_id)
    if status != "ok":
        return {"status": status, "calendars": []}
    chosen = set(app.state.tokens.tokens[friend_id].calendars or [PRIMARY]) & {c.id for c in found} or {PRIMARY}
    return {"status": status, "calendars": [{"id": c.id, "name": c.name, "main": c.id == PRIMARY, "counts": c.id in chosen} for c in found]}


class CalendarsIn(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=MAX_CALENDARS)


@app.post("/calendar/google/choose")
async def choose_google_calendars(body: CalendarsIn, friend_id: Friend):
    status, found = await their_calendars(friend_id)
    if status != "ok":
        return {"status": status}
    ids = [c.id for c in found if c.id in body.ids]
    if not ids:
        raise HTTPException(422, "Pick at least one calendar.")
    s = app.state
    token = s.tokens.tokens[friend_id]
    token.calendars = None if ids == [PRIMARY] else ids
    token.synced_at = None  # if checking them now fails, the next refresh tries again
    s.tokens.save()
    try:
        synced = await sync_friend(s.db, s.google, s.tokens, friend_id, oauth=s.google_oauth)
    except Exception:
        log.exception("Couldn't check friend %s's calendars", friend_id)
        synced = "error"
    return {"status": "not_connected" if synced == "expired" else "ok"}


class BusyIn(BaseModel):
    start: datetime
    end: datetime


class DeviceBusyIn(BaseModel):
    # Busy times only: the phone never sends event titles or attendees.
    busy: list[BusyIn] = Field(max_length=500)


# The phone app reads the calendars on the device (one iOS permission covers
# iCloud, Outlook and Google accounts) and sends just the busy times for the
# next week. We turn them into free blocks, like the Google flow.
@app.post("/calendar/device/busy")
async def device_calendar_busy(body: DeviceBusyIn, friend_id: Friend):
    busy = []
    for b in body.busy:
        if b.start.tzinfo is None or b.end.tzinfo is None:
            raise HTTPException(422, "busy times need a time zone offset")
        if b.end > b.start:
            busy.append((b.start.astimezone(UTC), b.end.astimezone(UTC)))
    status = await sync_device_busy(app.state.db, friend_id, busy)
    if status == "unknown_friend":
        raise HTTPException(404, "friend not found")
    return {"status": status}


class CanvasIn(BaseModel):
    base_url: str = Field(min_length=8, max_length=200)
    token: str = Field(min_length=10, max_length=200)


# The web app's Canvas card: we keep the token (never readable by any app) and
# store the friend's deadlines for the coming week, refreshed hourly.
@app.post("/canvas/token")
async def canvas_token(body: CanvasIn, friend_id: Friend):
    try:
        base = canvas.clean_base_url(body.base_url)
    except ValueError as e:
        raise HTTPException(422, str(e)) from e
    app.state.canvas.put(friend_id, canvas.CanvasLogin(base, body.token.strip()))
    try:
        status = await canvas.sync_friend(app.state.db, app.state.google, app.state.canvas, friend_id)
    except httpx.HTTPError as e:
        app.state.canvas.drop(friend_id)
        raise HTTPException(502, "couldn't reach that Canvas") from e
    if status == "expired":
        raise HTTPException(400, "Canvas didn't accept that token")
    if status == "skipped":
        raise HTTPException(403, "Canvas sharing is off. Turn it on first.")
    return {"status": status}
