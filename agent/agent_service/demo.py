"""Reset the demo before a run-through.

    uv run python -m agent_service.demo          # reseed: the scene is set, nothing has happened yet
    uv run python -m agent_service.demo --plan   # reseed + a ready-made plan in the Class of '25

Wipes the database (every account, not just the cast, and the Agent Network
history) and seeds the demo world (supabase/demo.sql): a quiet group chat
and a few hints. The demo itself (a goal win, "let's catch up", the cast
replying and voting) happens live. --plan is a backup that posts a real plan
up front: the coordinator reads the chat, geocodes everyone's city and has
Claude search the web, so there's something to show if the network is slow.

Restart the agents after a reset, or wait for them to notice (a few seconds).

Only works where supabase/demo.sql has been run, which must never be the
production project.
"""

import argparse
import asyncio
import logging
from datetime import UTC, datetime

from .config import load_settings
from .coordinator import propose
from .costs import COSTS
from .group import demo_group_id, friend_update, group_friends
from .llm import Llm
from .db import Db
from .watcher import LOOKBACK

log = logging.getLogger(__name__)


async def reset(plan: bool = False) -> None:
    settings = load_settings()
    db = Db(settings.supabase_url, settings.supabase_secret_key)
    COSTS.use(db)
    await db.call("reset_demo")
    await db.call("seed_demo")
    print(f"Reseeded {settings.supabase_url}.")
    if not plan:
        return
    group = await demo_group_id(db)
    if group is None:
        raise SystemExit("No group after seeding; check supabase/demo.sql is applied.")
    if not settings.anthropic_api_key and not settings.claude_login:
        print("No ANTHROPIC_API_KEY: the plan uses the plain fallback ideas.")
    members = await group_friends(db, group)
    since = datetime.now(UTC) - LOOKBACK
    updates = [await friend_update(db, f, since, group) for f in members]
    print("Asking Claude for plan ideas (web search; about a minute)…")
    print(await propose(db, group, updates, llm=Llm(settings.anthropic_api_key, login=settings.claude_login)))


def main() -> None:
    parser = argparse.ArgumentParser(description="Reset the Waggle demo world.")
    parser.add_argument("--plan", action="store_true", help="also post a ready-made plan in the Class of '25")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    asyncio.run(reset(plan=args.plan))


if __name__ == "__main__":
    main()
