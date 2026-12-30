"""Real free time from Google Calendar.

The web app connects Google with the browser token flow and posts the access
token to `POST /calendar/google/token`. We keep it here (on disk, never
readable by an app), ask Google's freeBusy API for the next week, turn busy times
into free blocks inside sensible hangout hours, and store those with the
agent-only set_free_blocks action.

Browser tokens have no refresh token and last about an hour, so a friend's
blocks are refreshed while the token works and kept as they are after that.
"""

import json
import logging
import os
from dataclasses import asdict, dataclass
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx

from .persist import Mirror
from .db import Db, Rejected

log = logging.getLogger(__name__)

FREEBUSY_URL = "https://www.googleapis.com/calendar/v3/freeBusy"
CALENDAR_LIST_URL = "https://www.googleapis.com/calendar/v3/users/me/calendarList"
# Google's name for a person's main calendar, the only one that counts until they choose.
PRIMARY = "primary"
# The most calendars Google checks in one freeBusy request.
MAX_CALENDARS = 50
DAYS_AHEAD = 7
MIN_BLOCK = timedelta(minutes=30)
REFRESH_EVERY = timedelta(minutes=15)

# Local hours a friend could plausibly hop on a call: evenings on weekdays,
# most of the day on weekends.
WEEKDAY_HOURS = (time(18), time(23))
WEEKEND_HOURS = (time(10), time(23))

Block = tuple[datetime, datetime]


TOKEN_URL = "https://oauth2.googleapis.com/token"
REVOKE_URL = "https://oauth2.googleapis.com/revoke"


@dataclass
class GoogleToken:
    access_token: str
    expires_at: datetime
    # When we last tried to sync; None means try on the next refresh.
    synced_at: datetime | None = None
    # From the server-side sign-in flow (google_oauth.py). With it, an expired
    # access token is renewed instead of dropped.
    refresh_token: str | None = None
    # Ids of the calendars whose busy times count; None means only the main one.
    calendars: list[str] | None = None


@dataclass(frozen=True)
class OAuthClient:
    client_id: str
    client_secret: str


async def refresh_access_token(http: httpx.AsyncClient, oauth: OAuthClient, token: GoogleToken, now: datetime) -> bool:
    """Swap the refresh token for a new access token. False if Google refused it."""
    r = await http.post(
        TOKEN_URL,
        data={
            "client_id": oauth.client_id,
            "client_secret": oauth.client_secret,
            "refresh_token": token.refresh_token,
            "grant_type": "refresh_token",
        },
    )
    if r.status_code in (400, 401):
        return False
    r.raise_for_status()
    body = r.json()
    token.access_token = body["access_token"]
    token.expires_at = now + timedelta(seconds=int(body.get("expires_in", 3600)))
    return True


async def disconnect(http: httpx.AsyncClient, store: "TokenStore", friend_id: int) -> bool:
    """Forget a friend's Google login and hand the access back to Google.

    Ours goes first, so it's gone even if Google can't be reached. Returns
    whether Google confirmed (also true when there was nothing to revoke).
    """
    token = store.tokens.get(friend_id)
    if token is None:
        return True
    store.drop(friend_id)
    try:
        r = await http.post(REVOKE_URL, data={"token": token.refresh_token or token.access_token})
    except httpx.HTTPError:
        log.warning("Couldn't reach Google to revoke friend %s's access", friend_id)
        return False
    # 400: the token had already expired or been revoked.
    return r.status_code in (200, 400)


class TokenStore:
    """Google tokens by friend id, in a JSON file only this user can read and,
    once `attach`ed, the database's secret table (persist.py)."""

    def __init__(self, path: Path):
        self.path = path
        self.tokens: dict[int, GoogleToken] = {}
        self.mirror: Mirror | None = None
        if path.exists():
            self._load(json.loads(path.read_text()))

    def _load(self, data: dict) -> None:
        for fid, t in data.items():
            self.tokens[int(fid)] = GoogleToken(
                t["access_token"],
                datetime.fromisoformat(t["expires_at"]),
                datetime.fromisoformat(t["synced_at"]) if t.get("synced_at") else None,
                t.get("refresh_token"),
                t.get("calendars"),
            )

    async def attach(self, mirror: Mirror) -> None:
        """Keep tokens in `mirror` too; start from it when the disk was wiped."""
        self.mirror = mirror
        if not self.tokens:
            self._load(await mirror.load())
            if self.tokens:
                log.info("Restored %d Google logins", len(self.tokens))

    def put(self, friend_id: int, token: GoogleToken) -> None:
        self.tokens[friend_id] = token
        self.save()

    def drop(self, friend_id: int) -> None:
        if self.tokens.pop(friend_id, None):
            self.save()

    def save(self) -> None:
        data = {
            str(fid): {
                **asdict(t),
                "expires_at": t.expires_at.isoformat(),
                "synced_at": t.synced_at.isoformat() if t.synced_at else None,
            }
            for fid, t in self.tokens.items()
        }
        if self.mirror is not None:
            self.mirror.push(data)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data))
        os.chmod(tmp, 0o600)
        tmp.replace(self.path)


class GoogleAuthError(Exception):
    """Google refused the token (expired or revoked)."""


class NeedsPermission(Exception):
    """They connected before Waggle asked to see the names of their calendars, or said no to it."""


@dataclass(frozen=True)
class CalendarInfo:
    id: str  # PRIMARY for the main one
    name: str


async def list_calendars(http: httpx.AsyncClient, access_token: str) -> list[CalendarInfo]:
    """The calendars in someone's Google Calendar, main one first. We never store the names."""
    found, page = [], None
    while True:
        r = await http.get(
            CALENDAR_LIST_URL,
            params={"maxResults": 250, "fields": "nextPageToken,items(id,summary,summaryOverride,primary)", **({"pageToken": page} if page else {})},
            headers={"Authorization": f"Bearer {access_token}"},
        )
        if r.status_code == 403 and "insufficient" in r.text.lower():
            raise NeedsPermission
        if r.status_code == 401:
            raise GoogleAuthError(r.text)
        r.raise_for_status()
        body = r.json()
        for c in body.get("items", []):
            name = c.get("summaryOverride") or c.get("summary") or c["id"]
            found.append(CalendarInfo(PRIMARY if c.get("primary") else c["id"], name))
        page = body.get("nextPageToken")
        if not page:
            return sorted(found, key=lambda c: (c.id != PRIMARY, c.name.casefold()))


async def fetch_busy(
    http: httpx.AsyncClient, access_token: str, start: datetime, end: datetime, calendars: list[str] | None = None,
) -> list[Block]:
    """When any of `calendars` (the main one by default) is busy."""
    ids = calendars or [PRIMARY]
    r = await http.post(
        FREEBUSY_URL,
        json={"timeMin": start.isoformat(), "timeMax": end.isoformat(), "timeZone": "UTC", "items": [{"id": i} for i in ids]},
        headers={"Authorization": f"Bearer {access_token}"},
    )
    if r.status_code in (401, 403):
        raise GoogleAuthError(r.text)
    r.raise_for_status()
    answers = r.json()["calendars"]
    busy, gone = [], 0
    for i in ids:
        if errors := answers[i].get("errors"):
            if i == PRIMARY:
                raise GoogleAuthError(str(errors))
            if any(e.get("reason") != "notFound" for e in errors):
                # Better to keep the last free times than to call someone free when we can't tell.
                raise RuntimeError(f"Google couldn't check a calendar: {errors}")
            gone += 1  # deleted, or no longer shared with them
            continue
        busy += [
            (datetime.fromisoformat(b["start"]).astimezone(UTC), datetime.fromisoformat(b["end"]).astimezone(UTC))
            for b in answers[i].get("busy", [])
        ]
    if gone == len(ids):
        return await fetch_busy(http, access_token, start, end)
    return busy


def candidate_windows(timezone: str, start: datetime, days: int = DAYS_AHEAD) -> list[Block]:
    """Hangout hours in the friend's zone for `days` days, from `start` on."""
    try:
        zone = ZoneInfo(timezone)
    except Exception:  # unknown zone name from a profile
        zone = ZoneInfo("UTC")
    first: date = start.astimezone(zone).date()
    end = start + timedelta(days=days)
    windows = []
    for d in range(days + 1):
        day = first + timedelta(days=d)
        lo, hi = WEEKEND_HOURS if day.weekday() >= 5 else WEEKDAY_HOURS
        w0 = max(datetime.combine(day, lo, zone).astimezone(UTC), start)
        w1 = min(datetime.combine(day, hi, zone).astimezone(UTC), end)
        if w0 < w1:
            windows.append((w0, w1))
    return windows


def free_blocks(windows: list[Block], busy: list[Block], min_length: timedelta = MIN_BLOCK) -> list[Block]:
    """`windows` with every busy interval cut out, keeping pieces >= min_length."""
    busy = sorted(busy)
    out = []
    for w0, w1 in windows:
        cursor = w0
        for b0, b1 in busy:
            if b1 <= cursor or b0 >= w1:
                continue
            if b0 - cursor >= min_length:
                out.append((cursor, b0))
            cursor = max(cursor, b1)
        if w1 - cursor >= min_length:
            out.append((cursor, w1))
    return out


async def usable_token(
    http: httpx.AsyncClient, store: TokenStore, friend_id: int, oauth: OAuthClient | None, now: datetime,
) -> GoogleToken | None:
    """The friend's login, renewed if it's about to expire. None (and forgotten) if Google won't renew it."""
    token = store.tokens.get(friend_id)
    # Renew a minute early so nothing runs on a token about to expire.
    if token and token.expires_at <= now + timedelta(minutes=1):
        if not (token.refresh_token and oauth and await refresh_access_token(http, oauth, token, now)):
            store.drop(friend_id)
            return None
        store.save()
    return token


async def sync_friend(
    db: Db,
    http: httpx.AsyncClient,
    store: TokenStore,
    friend_id: int,
    *,
    now: datetime | None = None,
    oauth: OAuthClient | None = None,
) -> str:
    """Refreshes one friend's free blocks. Returns what happened, for logs and the API."""
    now = now or datetime.now(UTC)
    token = store.tokens.get(friend_id)
    if token is None:
        return "no_token"
    consent = await db.select("consent", "share_level", friend_id=friend_id, source="calendar")
    if consent and consent[0]["share_level"] == "off":
        # Switched off: don't read their calendar at all until it's back on.
        token.synced_at = None
        return "skipped"
    if await usable_token(http, store, friend_id, oauth, now) is None:
        return "expired"
    rows = await db.select("friend", "timezone", id=friend_id)
    if not rows:
        store.drop(friend_id)
        return "unknown_friend"
    try:
        busy = await fetch_busy(http, token.access_token, now, now + timedelta(days=DAYS_AHEAD), token.calendars)
    except GoogleAuthError as e:
        log.info("Google refused the token for friend %s: %s", friend_id, e)
        # Access revoked or scopes changed: the refresh token won't help either.
        store.drop(friend_id)
        return "expired"
    if not await store_free_blocks(db, friend_id, rows[0]["timezone"], busy, now):
        # Calendar consent is off (or not synced from the app yet): try again
        # on the next refresh.
        token.synced_at = None
        store.save()
        return "skipped"
    token.synced_at = now
    store.save()
    return "synced"


async def store_free_blocks(db: Db, friend_id: int, timezone: str, busy: list[Block], now: datetime) -> bool:
    """Turns busy times into free blocks for the next week and stores them. False if consent refused it."""
    blocks = free_blocks(candidate_windows(timezone, now), busy)
    try:
        await db.call(
            "set_free_blocks",
            friend_id=friend_id,
            blocks=[{"start": s.isoformat(), "end": e.isoformat()} for s, e in blocks],
        )
    except Rejected as e:
        log.info("Skipped free blocks for friend %s: %s", friend_id, e)
        return False
    log.info("Stored %d free blocks for friend %s", len(blocks), friend_id)
    return True


async def sync_device_busy(db: Db, friend_id: int, busy: list[Block], *, now: datetime | None = None) -> str:
    """Free blocks from busy times the phone read from its own calendars (iCloud, Outlook, Google...)."""
    now = now or datetime.now(UTC)
    rows = await db.select("friend", "timezone", id=friend_id)
    if not rows:
        return "unknown_friend"
    return "synced" if await store_free_blocks(db, friend_id, rows[0]["timezone"], busy, now) else "skipped"


async def refresh_due(
    db: Db,
    http: httpx.AsyncClient,
    store: TokenStore,
    *,
    now: datetime | None = None,
    oauth: OAuthClient | None = None,
) -> dict[int, str]:
    """Syncs every friend whose blocks are stale or whose last try was skipped."""
    now = now or datetime.now(UTC)
    results = {}
    for friend_id, token in list(store.tokens.items()):
        if token.synced_at is None or now - token.synced_at >= REFRESH_EVERY:
            try:
                results[friend_id] = await sync_friend(db, http, store, friend_id, now=now, oauth=oauth)
            except Exception:
                # One friend's bad response shouldn't stop the others.
                log.exception("Calendar refresh failed for friend %s", friend_id)
                results[friend_id] = "error"
    return results
