"""The coordinator's answers: a catch-up digest and a plan from shared free time.

Kept apart from the uAgents wiring so it can be tested without Agentverse.
"""

import json
import logging
import math
import re
from datetime import UTC, datetime, timedelta

from .activities import (
    GEOCODER, Geocoder, Idea, Nearby, Preferences, fallback_ideas, locate_friends, miles_between, price_text, suggest,
)
from .config import plans_per_day
from .costs import spending_on
from .events import EVENTS, chat_name
from .google_calendar import candidate_windows
from .group import Friend, FriendUpdate, common_free_windows, format_time
from .llm import Llm
from .db import Db, Rejected

log = logging.getLogger(__name__)

PLAN_WORDS = re.compile(r"\b(plan|meet|meetup|call|hang ?out|get together|catch up)\b", re.I)

DIGEST_SYSTEM = """You write a short catch-up digest for a group of college friends who \
live in different cities. You get what each friend's agent chose to share.

Rules:
- Use only the facts given. Don't invent events or numbers.
- Celebrate; never shame or compare who did worse.
- One or two short lines per friend, warm and a little playful. Plain text, no headings.
- End with one line that nudges the group to reply to each other."""


def wants_plan(text: str) -> bool:
    return bool(PLAN_WORDS.search(text))


def plain_digest(updates: list[FriendUpdate]) -> str:
    lines = []
    for u in updates:
        news = "; ".join(u.highlights) if u.highlights else "quiet week so far"
        lines.append(f"• {u.friend.name} ({u.friend.city}): {news}")
    return "\n".join(lines)


async def digest(llm: Llm, updates: list[FriendUpdate]) -> str:
    facts = "\n".join(
        f"{u.friend.name} ({u.friend.city}): "
        + (" | ".join(u.highlights) if u.highlights else "nothing shared")
        for u in updates
    )
    with spending_on("digest"):
        return await llm.write(DIGEST_SYSTEM, facts) or plain_digest(updates)


async def recent_messages(db: Db, group_id: int, friends: list[Friend], limit: int = 20) -> list[str]:
    """The chat's last messages as 'Maya: text', oldest first, so ideas fit the conversation.
    Photos themselves are never read, only their captions."""
    rows = await db.select("feed_item", "id, friend_id, text", group_id=group_id, kind="message", latest=limit)
    who = {f.id: f.name.split()[0] for f in friends}
    return [f"{who.get(r['friend_id'], 'Someone')}: {r['text'] or '(sent a photo)'}" for r in rows]


def plan_title(ideas: list[Idea]) -> str:
    """Names the mix, so a plan of meetups doesn't read as a call."""
    in_person = sum(i.in_person for i in ideas)
    if in_person == len(ideas):
        return "Meetup 📍"
    return "Hangout plans 🎉" if in_person else "Virtual hangout 🎬"


def usual_free_times(updates: list[FriendUpdate], now: datetime) -> list[tuple[datetime, datetime]]:
    """Evenings and weekends that suit everyone's time zone, for a chat where
    nobody has shared a calendar. A guess, so the plan says so."""
    soon = now + timedelta(hours=1)
    usual = [
        FriendUpdate(u.friend, free_blocks=[w for w in candidate_windows(u.friend.timezone, now) if w[0] >= soon])
        for u in updates
    ]
    return common_free_windows(usual, limit=7)


async def over_limit(db: Db, group_id: int, now: datetime) -> str | None:
    """What to tell a chat that has had its plans for the day, or None if it can have another.

    Each plan is a paid web search. Any 24 hours count rather than a calendar
    day, because the friends in a chat live in different time zones.
    """
    limit = plans_per_day()
    if limit <= 0:
        return None
    recent = await db.select("plan", "id, created_at", group_id=group_id, latest=limit)
    if len(recent) < limit:
        return None
    wait = recent[0]["created_at"] + timedelta(days=1) - now
    if wait <= timedelta(0):
        return None
    hours = math.ceil(wait / timedelta(hours=1))
    return (
        f"I've reached my limit for this chat: {limit} plan{'s' if limit > 1 else ''} in 24 hours. "
        f"Ask me again in about {'an hour' if hours == 1 else f'{hours} hours'}! "
        "If a plan is still open, you can keep voting on it."
    )


async def propose(
    db: Db,
    group_id: int,
    updates: list[FriendUpdate],
    *,
    llm: Llm | None = None,
    geo: Geocoder | None = None,
) -> str:
    """Posts a plan to the group chat and returns the options as text.

    Each option is one shared free window plus something to do: in person
    for friends who live close, otherwise a specific virtual hangout. Claude
    (with web search) picks timely ideas; without it, simple ones still post.
    Asking again while a plan is still open replaces it, if there's a new one to post.
    """
    if sorry := await over_limit(db, group_id, datetime.now(UTC)):
        await EVENTS.emit("think", "This chat has had its plans for today", group=group_id)
        await db.call("post_feed_item", group_id=group_id, friend_id=0, kind="note", text=sorry)
        return sorry

    friends = [u.friend for u in updates]
    guessing = not any(u.free_blocks for u in updates)
    windows = usual_free_times(updates, datetime.now(UTC)) if guessing else common_free_windows(updates, limit=7)
    if not windows:
        await EVENTS.emit("think", "No time this week when everyone’s free", group=group_id)
        sorry = "I couldn't find a time this week when everyone's free. Ask me again in a few days!"
        if await db.select("plan", "id", group_id=group_id, status="open"):
            sorry += " The plan you already have is still open for votes."
        # Someone asked in the chat, so answer there rather than go quiet.
        await db.call("post_feed_item", group_id=group_id, friend_id=0, kind="note", text=sorry)
        return sorry
    # Prefer times after anyone's heavy week, if there are any.
    busy = [(u.friend, u.busy_through) for u in updates if u.busy_through]
    last_busy = max((d for _, d in busy), default=None)
    after = [w for w in windows if last_busy is None or w[0].date() > last_busy]
    picked = (after or windows)[:3]
    note = ""
    unknown = [u.friend.name.split()[0] for u in updates if not u.free_blocks]
    if unknown and not guessing:
        note += f"; not checked against {' and '.join(unknown)}'s calendar"
    if busy and after:
        names = " and ".join(f.name.split()[0] for f, _ in busy)
        note += f"; after {names}'s deadlines"

    await EVENTS.emit(
        "think",
        "No calendars shared: trying evenings and the weekend" if guessing else f"Found {len(windows)} times everyone’s free",
        detail=f"Waiting until after {' and '.join(f.name.split()[0] for f, _ in busy)}’s deadlines" if busy and after else "",
        group=group_id,
        pause=True,
    )

    geo = geo or GEOCODER
    context = await db.call("plan_context", group_id=group_id)
    # The lowest budget in the chat. Private: it only filters ideas, and is never shown, logged or sent to Claude.
    budget = context["budget"]
    likes = Preferences(context["interests"], context["dietary"], context["avoid"])
    nearby = await locate_friends(friends, geo, context["travel_miles"])
    await explain_nearby(nearby, geo, group_id)
    messages = await recent_messages(db, group_id, friends)
    starts = [start for start, _ in picked]
    searching = llm is not None and getattr(llm, "available", True)
    if searching:
        await EVENTS.emit("think", "Asking Claude for ideas, with web search", detail="Reads the chat and what friends shared", group=group_id)
    with spending_on("plan"):
        suggested = await suggest(llm, friends, nearby, updates, starts, messages, likes=likes, budget=budget)
    for query in getattr(llm, "last_queries", []):
        await EVENTS.emit("search", f"Searched “{query}”", group=group_id, pause=True)
    if suggested is None and searching:
        await EVENTS.emit("think", "Search took too long: using quick ideas", group=group_id)
    title, ideas = suggested or ("", fallback_ideas(friends, nearby, len(picked), budget))
    options = []
    for idea in ideas:
        start, end = picked[idea.window]
        free = (
            f"Evening or weekend, not checked against calendars{note}" if guessing
            else f"Everyone's free for {int((end - start).total_seconds() // 3600)}h+{note}"
        )
        options.append({
            "label": f"{idea.label} · {format_time(start, idea.who)}",
            "detail": " · ".join(filter(None, [idea.detail, price_text(idea.price), free])),
            "startsAt": start.isoformat(),
            "link": idea.link,
            "mapLink": idea.map_link,
        })
    # A new plan replaces one still waiting for votes, so a chat is never stuck
    # behind a plan nobody voted on. The old one goes only once the new one is up.
    open_plans = await db.select("plan", "id", group_id=group_id, status="open")
    try:
        await db.call(
            "propose_plan",
            group_id=group_id,
            title=title or plan_title(ideas),
            options=options,
        )
    except Rejected as e:
        return f"I couldn't post the plan: {e}"
    for p in open_plans:
        try:
            await db.call("cancel_plan", plan_id=p["id"])
        except Rejected as e:
            log.info("Couldn't cancel plan %s: %s", p["id"], e)
    if open_plans:
        await EVENTS.emit("think", "Replaced the plan nobody locked in with a fresh one", group=group_id)
    await EVENTS.emit(
        "post",
        f"Posted a plan to {await chat_name(db, group_id)}",
        detail=" · ".join(idea.label for idea in ideas),
        group=group_id,
    )
    listed = "\n".join(f"{i}. {o['label']}" for i, o in enumerate(options, 1))
    when = "for this week" if guessing else "for when everyone's free"
    return f"Here are some plans {when}:\n{listed}\nI posted these to the group chat to vote on."


async def explain_nearby(nearby: Nearby, geo: Geocoder, group_id: int) -> None:
    """Who could meet in person, with the distance, for the Agent Network screen."""
    for group in nearby.groups:
        a, b = (await geo.locate(group[0].city), await geo.locate(group[1].city))
        miles = f"{miles_between(a, b):.1f} mi" if a and b else "close"
        names = " and ".join(f.name.split()[0] for f in group)
        await EVENTS.emit("think", f"{names} live {miles} apart → an in-person idea", group=group_id, pause=True)
    if not nearby.groups and len(nearby.unknown) < 2:
        await EVENTS.emit("think", "Everyone lives far apart → virtual ideas", group=group_id, pause=True)


async def answer(
    db: Db, llm: Llm, group_id: int, updates: list[FriendUpdate], text: str
) -> str:
    reply = await digest(llm, updates)
    if wants_plan(text):
        reply += "\n\n" + await propose(db, group_id, updates, llm=llm)
    return reply
