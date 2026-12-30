"""Watches the shared world state and acts on it (plan flows B and C).

- A goal reaching its target: always posted (the friend marked the goal
  shareable), worded by Claude.
- A friend's check-in, a workout or big step day (Health), or a Screen Time
  win: Claude decides whether it's worth a post, and the friend's agent posts
  it. An unusual photo becomes a "weirdest place" post.
- "We should catch up" (and similar) in a chat (1:1 or group): the coordinator
  finds times everyone in that chat is free, pairs each with something to do
  (in person for friends who live close), and posts a plan to vote on.

Agent posts about a friend are offered to every chat they're in, 1:1s included.
The database takes only the ones everyone in that chat may hear, by the
friend's choices for each person, and keeps some for a weekly recap. Screen
Time comparisons ("least in the group") go only to group chats.

This polls and remembers the last ids it saw. The first poll only records
where things are, so restarting the agents never re-posts old news. Goal wins
are different: the database keeps each one until it's posted, so wins from
while the agents were down are caught up on.
"""

import json
import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

from .coordinator import propose
from .costs import spending_on
from .events import EVENTS, chat_name
from .group import FriendUpdate, demo_group_id, friend_update, group_friends
from .llm import Llm
from .db import Db, Rejected

log = logging.getLogger(__name__)

CATCH_UP = re.compile(
    r"\b(catch ?up|hang ?out|get together|plan something|video call|facetime|let'?s (call|meet|hop on))\b",
    re.I,
)
# How far back a plan looks for what each friend shared.
LOOKBACK = timedelta(days=7)
# A win older than this isn't worded as if it just happened.
OLD_WIN = timedelta(hours=12)

STORY_SYSTEM = """You are a friend's agent in a group chat of college friends who moved to different cities. \
You decide whether one thing that just happened is worth a short post to the group, and write it.

Rules:
- Celebrate wins. Never shame, compare friends, or point out something negative.
- No health interpretations or diagnoses. Don't mention sleep, weight or mood unless it's an obvious win the friend shared.
- If it's too personal, sad, or unclear, set share to false.
- Write in third person about the friend, one or two short sentences, warm and a little playful, one emoji at most.
- Where it fits, end with a light hook for friends to reply to ("Anyone want to join?")."""

ROAST_SYSTEM = """You are a friend's agent in a group chat of college friends. This friend has explicitly \
opted in to being gently roasted. Write one short, affectionate, clearly playful line (third person, one \
emoji at most) that crowns them champion of the stat you're given. Never mean, never about health or worth. \
Set share to false if it could land badly."""

# Steps worth a post on their own.
STEP_WIN = 10_000
# Photos at least this unusual become "weirdest place" posts.
OBSCURE_PLACE = 0.6

STORY_SCHEMA = {
    "type": "object",
    "properties": {
        "share": {"type": "boolean"},
        "text": {"type": "string"},
    },
    "required": ["share", "text"],
    "additionalProperties": False,
}


Gather = Callable[[int], Awaitable[list[FriendUpdate]]]


@dataclass
class Friendly:
    id: int
    name: str
    timezone: str

    @property
    def first(self) -> str:
        return self.name.split()[0]

    def local_date(self, now: datetime | None = None) -> str:
        now = now or datetime.now(UTC)
        try:
            return now.astimezone(ZoneInfo(self.timezone)).date().isoformat()
        except Exception:  # unknown zone name from a profile
            return now.date().isoformat()


@dataclass
class Watcher:
    db: Db
    llm: Llm
    primed: bool = False
    last_checkin: int = 0
    last_message: int = 0
    last_stat: int = 0
    last_photo: int = 0
    # The demo group: reset_demo + seed_demo makes a new one. New 1:1s and
    # groups appear all the time and don't change it.
    demo_group: int | None = None

    async def tick(self, gather: Gather) -> None:
        """One poll. `gather` asks the friend agents what they may bring to a chat (used for plans)."""
        friends = {
            r["id"]: Friendly(r["id"], r["name"], r["timezone"])
            for r in await self.db.select("friend", "id, name, timezone")
        }
        # reset_demo + seed_demo makes a new group, and ids keep counting up, so
        # the reseeded history would look new. Start over when that happens.
        demo_group = await demo_group_id(self.db)
        if not self.primed or demo_group != self.demo_group:
            self.last_checkin = await self.db.newest("checkin")
            self.last_message = await self.db.newest("feed_item")
            self.last_stat = await self.db.newest("stat")
            self.last_photo = await self.db.newest("photo")
            self.demo_group = demo_group
            self.primed = True
            await self.goal_wins(friends)
            return

        for c in await self.db.select("checkin", "id, friend_id, text", after=self.last_checkin):
            self.last_checkin = c["id"]
            if friend := friends.get(c["friend_id"]):
                await self.share(friend, "highlight", "checkins", f"{friend.first} checked in: \"{c['text']}\"",
                                 fallback=f"{friend.first} checked in: {c['text']}")

        await self.goal_wins(friends)

        if new_stats := await self.db.select("stat", "id, friend_id, type, value, source", after=self.last_stat):
            self.last_stat = new_stats[-1]["id"]
            await self.stats(friends, new_stats)

        for p in await self.db.select("photo", "id, friend_id, obscurity_score, caption", after=self.last_photo):
            self.last_photo = p["id"]
            friend = friends.get(p["friend_id"])
            if friend and p["obscurity_score"] >= OBSCURE_PLACE:
                # The caption was already written (and consent checked) when it was added.
                await self.post(friend, "obscure_place", "places", f"Weirdest place of the week: {p['caption']}")

        for m in await self.db.select("feed_item", "id, group_id, friend_id, text", kind="message", after=self.last_message):
            self.last_message = m["id"]
            if CATCH_UP.search(m["text"]):
                who = friends.get(m["friend_id"])
                said = m["text"] if len(m["text"]) <= 70 else m["text"][:69] + "…"
                await EVENTS.emit(
                    "trigger",
                    f"{who.first if who else 'Someone'} said “{said}” in {await chat_name(self.db, m['group_id'])}",
                    actor=m["friend_id"],
                    group=m["group_id"],
                    pause=True,
                )
                await self.plan(m["group_id"], gather)

    async def goal_wins(self, friends: dict[int, Friendly]) -> None:
        """Posts the wins the database is holding, including any from while the agents were down."""
        now = datetime.now(UTC)
        for g in await self.db.select("goal", "id, friend_id, description, won_at"):
            friend = friends.get(g["friend_id"])
            if friend is None or g["won_at"] is None or now - g["won_at"] > LOOKBACK:
                continue
            what = f"{friend.first} just reached their goal: {g['description']}."
            if now - g["won_at"] > OLD_WIN:
                what = f"{friend.first} reached their goal {(now - g['won_at']).days or 1} day(s) ago, and the group hasn't heard yet: {g['description']}."
            await EVENTS.emit("trigger", f"{friend.first} reached their goal: {g['description']}", actor=friend.id, pause=True)
            await EVENTS.emit("think", f"{friend.first}’s agent is writing a post", actor=friend.id, detail=what)
            with spending_on("post"):
                story = await self.llm.write_json(STORY_SYSTEM, what, STORY_SCHEMA)
            # Always posted: the friend chose to share this goal.
            text = ((story or {}).get("text") or f"{friend.first} hit their goal: {g['description']} 🎯")[:500]
            try:
                posted = await self.db.call("post_goal_win", goal_id=g["id"], text=text)
            except Rejected as e:
                log.warning("Couldn't post goal %s for %s: %s", g["id"], friend.name, e)
                continue
            log.info("Posted goal %s for %s in %s chats", g["id"], friend.name, posted)
            await self.told(friend, posted, text)

    async def told(self, friend: Friendly, posted: int, text: str) -> None:
        if posted:
            where = "1 chat" if posted == 1 else f"{posted} chats"
            await EVENTS.emit("post", f"{friend.first}’s agent posted to {where}", actor=friend.id, detail=text)

    async def stats(self, friends: dict[int, Friendly], new: list[dict]) -> None:
        """Real data (not seed) becomes a post only if the friend shares that source as highlights."""
        consent = {
            (r["friend_id"], r["source"]): r["share_level"]
            for r in await self.db.select("consent", "friend_id, source, share_level")
        }
        roast_ok = {
            r["friend_id"]: r["roast_ok"] for r in await self.db.select("friend_settings", "friend_id, roast_ok")
        }
        for x in new:
            friend = friends.get(x["friend_id"])
            if friend is None or x["source"] == "seed":
                continue
            try:
                value = json.loads(x["value"])
            except ValueError:
                continue
            health = consent.get((friend.id, "health")) == "highlights"
            if x["type"] == "workout" and health:
                bits = [value.get("kind", "workout")]
                if value.get("distance_km"):
                    bits.append(f"{value['distance_km']} km")
                if value.get("minutes"):
                    bits.append(f"{value['minutes']} min")
                await self.share(friend, "highlight", "fitness", f"{friend.first} just logged a workout: {', '.join(bits)}.",
                                 fallback=f"{friend.first} got a workout in: {', '.join(bits)} 💪")
            elif x["type"] == "steps" and health and value.get("count", 0) >= STEP_WIN:
                await self.share(friend, "highlight", "fitness", f"{friend.first} walked {value['count']:,} steps today.",
                                 fallback=f"{friend.first} walked {value['count']:,} steps today 👟")
            elif consent.get((friend.id, "screen_time")) == "highlights":
                await self.screen_time(friend, value, friends, consent, roast_ok)
            # Sleep and Canvas deadlines are never posted: they're for check-on-me and planning only.

    async def screen_time(self, friend, value, friends, consent, roast_ok) -> None:
        """Lowest in the group gets praised; highest only as an opted-in roast."""
        latest: dict[int, float] = {}
        for x in await self.db.select("stat", "friend_id, value", type="screen_time"):
            if consent.get((x["friend_id"], "screen_time")) == "highlights":
                try:
                    latest[x["friend_id"]] = float(json.loads(x["value"])["daily_avg_hours"])
                except (ValueError, KeyError, TypeError):
                    pass
        if len(latest) < 2 or friend.id not in latest:
            return
        hours = latest[friend.id]
        if hours == min(latest.values()):
            await self.share(friend, "highlight", "screen_time",
                             f"{friend.first} has the least screen time in the group: {hours:g} hours a day.",
                             fallback=f"Least screen time in the group: {friend.first}, at {hours:g}h a day 🌿", groups_only=True)
        elif hours == max(latest.values()) and roast_ok.get(friend.id):
            await self.share(friend, "roast", "screen_time",
                             f"{friend.first} has the most screen time in the group: {hours:g} hours a day.",
                             fallback=f"Screen Time champion of the week 📱👑 {friend.first}, at {hours:g}h a day.",
                             system=ROAST_SYSTEM, groups_only=True)

    async def share(
        self,
        friend: Friendly,
        kind: str,
        category: str,
        what: str,
        *,
        fallback: str,
        system: str = STORY_SYSTEM,
        groups_only: bool = False,
    ) -> None:
        """Claude decides whether to post at all, and words it."""
        await EVENTS.emit(
            "think",
            f"{friend.first}’s agent: worth sharing?",
            actor=friend.id,
            detail=what,
        )
        with spending_on("post"):
            story = await self.llm.write_json(system, what, STORY_SCHEMA)
        if story is not None and not story["share"]:
            log.info("Agent for %s chose not to share: %s", friend.name, what)
            await EVENTS.emit("think", f"{friend.first}’s agent kept it private", actor=friend.id, detail="Too personal to post")
            return
        text = (story or {}).get("text") or fallback
        await self.told(friend, await self.post(friend, kind, category, text, groups_only=groups_only), text)

    async def post(self, friend: Friendly, kind: str, category: str, text: str, *, groups_only: bool = False) -> int:
        """Offers it to each of the friend's chats; returns how many got it now. `category` is what it shares."""
        posted = 0
        for group in await self.chats_of(friend.id, groups_only=groups_only):
            try:
                now = await self.db.call(
                    "post_feed_item",
                    group_id=group,
                    friend_id=friend.id,
                    kind=kind,
                    text=text,
                    reply_to_id=0,
                    local_date=friend.local_date(),
                    category=category,
                )
                log.info("%s %s for %s in chat %s", "Posted" if now else "Kept for the recap:", kind, friend.name, group)
                posted += bool(now)
            except Rejected as e:
                # Daily limit, consent or what they share with someone there: the database said no, so skip this chat.
                log.info("Skipped %s for %s in chat %s: %s", kind, friend.name, group, e)
        return posted

    async def plan(self, group_id: int, gather: Gather) -> None:
        """Plans for the people in this chat only. Friends without a running
        agent (signed up since the agents started) are read directly."""
        members = await group_friends(self.db, group_id)
        ids = {f.id for f in members}
        for f in members:
            await EVENTS.emit("request", f"Coordinator asked {f.name.split()[0]}’s agent for their week",
                              target=f.id, group=group_id, pause=True)
        updates = [u for u in await gather(group_id) if u.friend.id in ids]
        have = {u.friend.id for u in updates}
        since = datetime.now(UTC) - LOOKBACK
        updates += [await friend_update(self.db, f, since, group_id) for f in members if f.id not in have]
        if EVENTS.db is not None:
            private = await kept_private(self.db, updates)
            for u in updates:
                await EVENTS.emit("reply", shared_summary(u), actor=u.friend.id, group=group_id,
                                  detail=f"🔒 kept private: {', '.join(private[u.friend.id])}", pause=True)
        result = await propose(self.db, group_id, updates, llm=self.llm)
        log.info("Catch-up request: %s", result.splitlines()[0])

    async def chats_of(self, friend_id: int, *, groups_only: bool = False) -> list[int]:
        """Chats the friend is in that still have someone to hear it (a 1:1 left
        by an unfriended friend has one member), optionally group chats only."""
        members = await self.db.select("membership", "group_id, friend_id")
        mine = {m["group_id"] for m in members if m["friend_id"] == friend_id}
        size = {g: sum(m["group_id"] == g for m in members) for g in mine}
        groups = await self.db.select("friend_group", "id, is_direct")
        return sorted(
            g["id"] for g in groups
            if g["id"] in mine and size[g["id"]] > 1 and not (groups_only and g["is_direct"])
        )


def shared_summary(u: FriendUpdate) -> str:
    """What a friend's agent handed the coordinator, in one line."""
    first = u.friend.name.split()[0]
    bits = [f"{len(u.free_blocks)} free times" if u.free_blocks else "no free times to offer"]
    if u.busy_through:
        bits.append(f"busy until {u.busy_through:%a}")
    wins = [h for h in u.highlights if not h.startswith("Goal: ")]
    if wins:
        bits.append(f"{len(wins)} win{'s' if len(wins) > 1 else ''} to share")
    return f"{first}’s agent: {', '.join(bits)}"


async def kept_private(db: Db, updates: list[FriendUpdate]) -> dict[int, list[str]]:
    """What each friend's agent knows but never hands over. The whole chat can
    read this, so it doesn't hint at anything held back from someone in it."""
    ids = {u.friend.id for u in updates}
    consent = {(r["friend_id"], r["source"]): r["share_level"]
               for r in await db.select("consent", "friend_id, source, share_level") if r["friend_id"] in ids}
    stats = [r for r in await db.select("stat", "friend_id, type, value") if r["friend_id"] in ids]
    photos = {r["friend_id"] for r in await db.select("photo", "friend_id")}
    out: dict[int, list[str]] = {}
    for u in updates:
        f = u.friend
        items = []
        if u.free_blocks:
            items.append("event titles")
        for x in stats:
            if x["friend_id"] != f.id:
                continue
            if x["type"] == "canvas_deadlines":
                try:
                    n = len(json.loads(x["value"]).get("items", []))
                except (ValueError, AttributeError):
                    n = 0
                items.append(f"{n} Canvas deadline titles" if n else "Canvas deadlines")
            elif consent.get((f.id, "screen_time")) != "highlights":
                items.append("Screen Time numbers")
        if f.id in photos:
            items.append("exact photo locations")
        out[f.id] = list(dict.fromkeys(items)) or ["nothing else on file"]
    return out
