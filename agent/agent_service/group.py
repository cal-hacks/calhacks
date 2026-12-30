"""What a friend agent may share about its friend, and when the group is free.

Friend agents pass on what's already in that chat (agent posts about the
friend), plus check-ins, goals and free times that everyone in the chat may
know. The database decides that from the friend's choices for each person.
"""

import json
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from .db import Db

# Agent posts the coordinator repeats in a digest.
HIGHLIGHT_KINDS = {"highlight", "goal_hit", "obscure_place", "roast"}


@dataclass
class Friend:
    id: int
    name: str
    city: str
    timezone: str


@dataclass
class FriendUpdate:
    friend: Friend
    highlights: list[str] = field(default_factory=list)
    free_blocks: list[tuple[datetime, datetime]] = field(default_factory=list)
    # Last day of a heavy week (Canvas deadlines). Planning only: never shown in a digest.
    busy_through: date | None = None


async def group_friends(db: Db, group_id: int) -> list[Friend]:
    member_ids = {
        r["friend_id"]
        for r in await db.select("membership", "friend_id", group_id=group_id)
    }
    rows = await db.select("friend", "id, name, city, timezone")
    return [Friend(**r) for r in rows if r["id"] in member_ids]


async def demo_group_id(db: Db) -> int | None:
    """The demo cast's group chat, or None where there's no demo data.

    ASI:One can be asked about this group by anyone, so it must never be a
    real group.
    """
    cast = {r["id"] for r in await db.select("friend", "id", is_cast=True)}
    if not cast:
        return None
    return next((g["id"] for g in await db.select("friend_group", "id", is_direct=False)), None)


async def friend_update(db: Db, friend: Friend, since: datetime, group_id: int) -> FriendUpdate:
    """What the friend's agent may bring to this chat."""
    fid = friend.id
    update = FriendUpdate(friend)
    allowed = await db.call("shared_in_chat", group_id=group_id, friend_id=fid)

    posts = await db.select("feed_item", "kind, text, created_at", group_id=group_id, friend_id=fid, created_by="agent", latest=200)
    for p in posts:
        if p["kind"] in HIGHLIGHT_KINDS and p["created_at"] >= since \
                and p["text"] not in update.highlights:
            update.highlights.append(p["text"])

    checkins = await db.select("checkin", "text, created_at", friend_id=fid, latest=100) if allowed["checkins"] else []
    for c in checkins:
        if c["created_at"] >= since:
            update.highlights.append(f"Check-in: {c['text']}")

    goals = await db.select("goal", "id, description, target, progress, status", friend_id=fid)
    for g in goals:
        if g["id"] not in allowed["goal_ids"]:
            continue
        state = "done" if g["status"] == "done" else f"{g['progress']:g}/{g['target']:g}"
        update.highlights.append(f"Goal: {g['description']} ({state})")

    if not allowed["availability"]:
        return update
    calendar = await db.select("consent", "share_level", friend_id=fid, source="calendar")
    if calendar and calendar[0]["share_level"] != "off":
        blocks = await db.select("free_block", "starts_at, ends_at", friend_id=fid)
        update.free_blocks = sorted((b["starts_at"], b["ends_at"]) for b in blocks)
    update.busy_through = await busy_through(db, fid)
    return update


async def busy_through(db: Db, friend_id: int) -> date | None:
    """From the latest Canvas deadlines (or seeded busy_week) stat, if it's a busy week."""
    rows = await db.select("stat", "type, value", friend_id=friend_id, latest=200)
    for r in reversed(rows):
        if r["type"] not in ("canvas_deadlines", "busy_week"):
            continue
        try:
            value = json.loads(r["value"])
        except ValueError:
            return None
        busy = value.get("busy", r["type"] == "busy_week")
        through = value.get("through")
        return date.fromisoformat(through) if busy and through else None
    return None


def common_free_windows(
    updates: list[FriendUpdate],
    *,
    min_length: timedelta = timedelta(hours=1),
    limit: int = 3,
) -> list[tuple[datetime, datetime]]:
    """Earliest windows when every friend is free, at least `min_length` long.

    Friends with no free-time data (calendar off, or nothing synced yet) don't
    constrain the plan: their availability is unknown, not "never free".
    """
    known = [u for u in updates if u.free_blocks]
    if not known:
        return []
    windows = known[0].free_blocks
    for u in known[1:]:
        windows = [
            (max(a0, b0), min(a1, b1))
            for a0, a1 in windows
            for b0, b1 in u.free_blocks
            if max(a0, b0) < min(a1, b1)
        ]
    long_enough = sorted(w for w in windows if w[1] - w[0] >= min_length)
    # One option per day reads better than three back-to-back slots.
    picked, days = [], set()
    for start, end in long_enough:
        if start.date() not in days:
            picked.append((start, end))
            days.add(start.date())
        if len(picked) == limit:
            break
    return picked


def format_time(moment: datetime, friends: list[Friend]) -> str:
    """'Sat Oct 24, 7:00 PM EDT / 4:00 PM PDT', one time per distinct zone."""
    zones = list(dict.fromkeys(f.timezone for f in friends))
    parts = []
    for i, zone in enumerate(zones):
        local = moment.astimezone(ZoneInfo(zone))
        clock = local.strftime("%-I:%M %p %Z")
        parts.append(local.strftime("%a %b %-d, ") + clock if i == 0 else clock)
    return " / ".join(parts)
