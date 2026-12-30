"""Fetch.ai agents: one friend agent per friend plus the group coordinator.

The coordinator speaks the Agent Chat Protocol, so ASI:One can find and talk
to it. When asked, it messages every friend agent for an update, then answers
with a digest and, if asked, a plan posted to the in-app group chat.

Run from agent/:  uv run python -m agent_service.fetch_agents
Each agent prints an Agentverse inspector link on start; open it once per
agent to connect its mailbox.
"""

import asyncio
import logging
import re
import socket
from datetime import UTC, date, datetime
from pathlib import Path
from time import monotonic
from urllib.parse import quote

from uagents import Agent, Bureau, Context, Model, Protocol
from uagents_core.contrib.protocols.chat import (
    ChatAcknowledgement,
    ChatMessage,
    EndSessionContent,
    TextContent,
    chat_protocol_spec,
)

from . import heartbeat
from .config import load_settings
from .coordinator import answer
from .costs import COSTS
from .director import Director
from .events import EVENTS
from .group import Friend, FriendUpdate, demo_group_id, friend_update, group_friends
from .llm import Llm
from .db import Db
from .watcher import LOOKBACK, Watcher

log = logging.getLogger(__name__)
# How often to look for weekly recaps that are due.
RECAP_CHECK_S = 300
README = Path(__file__).resolve().parents[1] / "AGENTS.md"


class UpdateRequest(Model):
    since: str  # ISO time; only share things from after this
    group_id: int  # the chat it's for; only share what everyone there may know


class UpdateReply(Model):
    friend_id: int
    name: str
    city: str
    timezone: str
    highlights: list[str]
    free_blocks: list[list[str]]  # [[start, end], ...] ISO
    busy_through: str | None = None  # ISO date; planning only


def to_reply(u: FriendUpdate) -> UpdateReply:
    return UpdateReply(
        friend_id=u.friend.id,
        name=u.friend.name,
        city=u.friend.city,
        timezone=u.friend.timezone,
        highlights=u.highlights,
        free_blocks=[[s.isoformat(), e.isoformat()] for s, e in u.free_blocks],
        busy_through=u.busy_through.isoformat() if u.busy_through else None,
    )


def from_reply(r: UpdateReply) -> FriendUpdate:
    return FriendUpdate(
        Friend(r.friend_id, r.name, r.city, r.timezone),
        r.highlights,
        [(datetime.fromisoformat(s), datetime.fromisoformat(e)) for s, e in r.free_blocks],
        date.fromisoformat(r.busy_through) if r.busy_through else None,
    )


def slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def friend_agent(friend: Friend, seed: str, db: Db, *, mailbox: bool = True) -> Agent:
    # Keyed by name, not id: ids change on every reseed, and a new address
    # would have to be connected to Agentverse again.
    agent = Agent(
        name=f"catchup-friend-{slug(friend.name)}",
        seed=f"{seed}/friend/{slug(friend.name)}",
        mailbox=mailbox,
        description=f"Shares {friend.name}'s highlights and free time with their friend group.",
    )

    @agent.on_message(UpdateRequest, replies=UpdateReply)
    async def on_request(ctx: Context, sender: str, msg: UpdateRequest):
        # Look the friend up again: reset_demo/seed_demo give everyone new ids.
        rows = await db.select("friend", "id, name, city, timezone", is_cast=True)
        current = next((Friend(**r) for r in rows if slug(r["name"]) == slug(friend.name)), friend)
        update = await friend_update(db, current, datetime.fromisoformat(msg.since), msg.group_id)
        await ctx.send(sender, to_reply(update))

    return agent


def coordinator_agent(
    seed: str,
    db: Db,
    llm: Llm,
    friend_addresses: list[str],
    *,
    mailbox: bool = True,
    port: int = 8001,
) -> Agent:
    agent = Agent(
        name="catchup-coordinator",
        seed=f"{seed}/coordinator",
        mailbox=mailbox,
        readme_path=str(README) if README.exists() else None,
        description=(
            "Catches you up on your long-distance friends and finds a time "
            "everyone's free to call."
        ),
    )
    chat = Protocol(spec=chat_protocol_spec)

    async def gather(ctx: Context, chat_id: int) -> list[FriendUpdate]:
        since = (datetime.now(UTC) - LOOKBACK).isoformat()
        results = await asyncio.gather(
            *(
                ctx.send_and_receive(addr, UpdateRequest(since=since, group_id=chat_id), response_type=UpdateReply, timeout=20)
                for addr in friend_addresses
            )
        )
        updates = []
        for reply, status in results:
            if isinstance(reply, UpdateReply):
                updates.append(from_reply(reply))
            else:
                ctx.logger.warning("No update from a friend agent: %s", status)
        # Cast added since startup have no agent until the next restart; read
        # their shared updates directly so they still count.
        group = await demo_group_id(db)
        if group is not None:
            have = {u.friend.id for u in updates}
            for friend in await group_friends(db, group):
                if friend.id not in have:
                    updates.append(await friend_update(db, friend, datetime.fromisoformat(since), chat_id))
        return updates

    @chat.on_message(ChatMessage)
    async def on_chat(ctx: Context, sender: str, msg: ChatMessage):
        await ctx.send(sender, ChatAcknowledgement(acknowledged_msg_id=msg.msg_id))
        text = msg.text().strip()
        if not text:
            return
        ctx.logger.info("Chat from %s: %s", sender, text)
        # Anyone on ASI:One can ask, so only the demo group is ever discussed.
        group = await demo_group_id(db)
        if group is None:
            reply = "Your friends' news is only in the Waggle app. Open a chat there and say \"let's catch up\"!"
            await ctx.send(sender, ChatMessage(content=[TextContent(text=reply), EndSessionContent()]))
            return
        updates = await gather(ctx, group)
        reply = await answer(db, llm, group, updates, text)
        ctx.logger.info("Replied with %d characters", len(reply))
        await ctx.send(sender, ChatMessage(content=[TextContent(text=reply), EndSessionContent()]))

    watcher = Watcher(db, llm)
    seen: int | None = None  # the pulse at the last good poll
    recaps_checked = float("-inf")
    director = Director(db, llm)
    # What the agents do shows up live on the Agent Network screen (web /agents).
    EVENTS.use(db)
    COSTS.use(db)

    @agent.on_interval(period=3.0)
    async def watch(ctx: Context):
        # A bad poll (network blip) is tried again next time; it never stops the loop.
        nonlocal seen, recaps_checked
        # Recaps come due with time, not when something changes.
        if monotonic() - recaps_checked > RECAP_CHECK_S:
            recaps_checked = monotonic()
            try:
                if posted := await db.call("post_recaps"):
                    ctx.logger.info("Posted %s weekly recaps", posted)
            except Exception:
                ctx.logger.exception("Couldn't post weekly recaps")
        try:
            pulse = await db.call("agent_pulse")
        except Exception:
            ctx.logger.exception("Couldn't reach the database")
            return
        if pulse == seen:
            heartbeat.beat(port)
            return  # nothing changed, so don't re-read anything
        # The first poll only records where things are; look again after it.
        ok = watcher.primed and director.primed
        try:
            await watcher.tick(lambda chat_id: gather(ctx, chat_id))
        except Exception:
            ok = False
            ctx.logger.exception("Watcher poll failed")
        try:
            await director.tick()
        except Exception:
            ok = False
            ctx.logger.exception("Cast director poll failed")
        if ok:
            seen = pulse
            heartbeat.beat(port)

    @chat.on_message(ChatAcknowledgement)
    async def on_ack(ctx: Context, sender: str, msg: ChatAcknowledgement):
        pass

    agent.include(chat, publish_manifest=True)
    return agent


async def load_cast(settings) -> list[Friend]:
    """Who gets their own Fetch agent: the demo group. Everyone else's updates are read directly."""
    db = Db(settings.supabase_url, settings.supabase_secret_key)
    try:
        group_id = await demo_group_id(db)
        return await group_friends(db, group_id) if group_id else []
    finally:
        await db.aclose()


def port_in_use(port: int) -> bool:
    with socket.socket() as s:
        try:
            s.bind(("0.0.0.0", port))
        except OSError:
            return True
    return False


def build_bureau() -> Bureau:
    settings = load_settings()
    if port_in_use(settings.fetch_port):
        raise SystemExit(
            f"Port {settings.fetch_port} is in use: the agents are probably already running "
            "in another terminal. Stop that one with Ctrl+C first, or set FETCH_PORT."
        )
    if not settings.fetch_agent_seed:
        raise SystemExit("Set FETCH_AGENT_SEED in .env (any long random string; it fixes the agent addresses).")
    # uAgents runs on the current event loop, so load on that loop and keep it open.
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    friends = loop.run_until_complete(load_cast(settings))

    db = Db(settings.supabase_url, settings.supabase_secret_key)
    llm = Llm(settings.anthropic_api_key, login=settings.claude_login)
    friends_agents = [friend_agent(f, settings.fetch_agent_seed, db) for f in friends]
    coordinator = coordinator_agent(
        settings.fetch_agent_seed, db, llm, [a.address for a in friends_agents], port=settings.fetch_port
    )
    bureau = Bureau(port=settings.fetch_port)
    for a in [coordinator, *friends_agents]:
        bureau.add(a)
    # Agents in a Bureau don't print their inspector links, so print them here.
    local = quote(f"http://127.0.0.1:{settings.fetch_port}", safe="")
    named = [("coordinator", coordinator), *((f"friend {f.name}", a) for f, a in zip(friends, friends_agents))]
    for label, a in named:
        log.info("%s: %s", label, a.address)
        log.info("  connect: %s/inspect/?uri=%s&address=%s", a.agentverse.url, local, a.address)
    return bureau


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    build_bureau().run()
