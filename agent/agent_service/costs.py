"""What each Claude call costs.

Every call becomes one row in the private table app.claude_call: what it was
for, which model answered, tokens, web searches and dollars. No text from the
call and nobody's name. See "What Claude costs" in supabase/README.md for how
to read it.

    with spending_on("plan"):
        await llm.search_json(...)

Recording is off until `COSTS.use(db)`, so tests and scripts don't write any,
and a failed write never breaks the call it describes.
"""

import logging
import re
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any

from .db import Db

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Price:
    """Dollars per million tokens."""

    input: float
    output: float
    cache_read: float
    cache_write: float  # the 5-minute cache, the only one we use


# From https://platform.claude.com/docs/en/about-claude/pricing on 2026-12-30.
# Includes models we don't ask for: a declined request can be answered by another.
PRICES = {
    "claude-opus-5-6": Price(4, 20, 0.20, 5),
    "claude-opus-5-5": Price(4, 20, 0.20, 5),
    "claude-opus-5": Price(5, 25, 0.50, 6.25),
    "claude-opus-4-8": Price(5, 25, 0.50, 6.25),
    "claude-sonnet-5-6": Price(2, 10, 0.10, 2.50),
    "claude-sonnet-5-5": Price(2, 10, 0.10, 2.50),
    "claude-sonnet-5": Price(2, 10, 0.20, 2.50),
    "claude-haiku-5-5": Price(0.10, 0.50, 0.01, 0.125),
}
# Haiku charges more for the whole request once its prompt is longer than this.
LONG_PROMPT = 100_000
LONG_PRICES = {"claude-haiku-5-5": Price(0.50, 2.50, 0.05, 0.625)}
WEB_SEARCH = 10 / 1000

_purpose: ContextVar[str] = ContextVar("claude_purpose", default="other")


@contextmanager
def spending_on(purpose: str) -> Iterator[None]:
    """Labels the Claude calls made inside the block."""
    token = _purpose.set(purpose)
    try:
        yield
    finally:
        _purpose.reset(token)


@dataclass(frozen=True)
class Spend:
    model: str
    input_tokens: int = 0  # not counting cached ones
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    searches: int = 0
    # None when we can't tell: a model without a price here, or a call we gave up on.
    cost_usd: float | None = None


def price_of(model: str, prompt_tokens: int) -> Price | None:
    model = re.sub(r"-\d{8}$", "", model)  # a dated snapshot costs the same
    if prompt_tokens > LONG_PROMPT and model in LONG_PRICES:
        return LONG_PRICES[model]
    return PRICES.get(model)


def spends(response: Any) -> list[Spend]:
    """What one response cost: usually one entry, more if a fallback model stepped in.

    `usage` alone covers only the model that answered; `usage.iterations` has
    every attempt. A request declined before any output is sometimes free, so
    this can come out slightly high, never low.
    """
    usage = response.usage
    found: list[Spend] = []
    for part in getattr(usage, "iterations", None) or [usage]:
        model = getattr(part, "model", None) or response.model
        fresh, out = part.input_tokens or 0, part.output_tokens or 0
        read = getattr(part, "cache_read_input_tokens", None) or 0
        write = getattr(part, "cache_creation_input_tokens", None) or 0
        price = price_of(model, fresh + read + write)
        cost = None
        if price:
            cost = (fresh * price.input + out * price.output + read * price.cache_read + write * price.cache_write) / 1e6
        else:
            log.warning("No price for %s: add it to costs.py", model)
        found.append(Spend(model, fresh, out, read, write, 0, cost))
    # Searches are counted once per response, not per attempt.
    tools = getattr(usage, "server_tool_use", None)
    if searches := (getattr(tools, "web_search_requests", None) or 0):
        last = found[-1]
        cost = None if last.cost_usd is None else last.cost_usd + searches * WEB_SEARCH
        found[-1] = Spend(last.model, last.input_tokens, last.output_tokens, last.cache_read_tokens,
                          last.cache_write_tokens, searches, cost)
    return found


class Costs:
    def __init__(self) -> None:
        self.db: Db | None = None

    def use(self, db: Db) -> None:
        self.db = db

    async def record(self, response: Any) -> None:
        try:
            for spend in spends(response):
                await self._save(spend)
        except Exception:
            log.warning("Couldn't record what a Claude call cost", exc_info=True)

    async def record_unknown(self, model: str) -> None:
        """A call we stopped waiting for. It may still be billed, but we never see how much."""
        try:
            await self._save(Spend(model))
        except Exception:
            log.warning("Couldn't record a Claude call we gave up on", exc_info=True)

    async def _save(self, s: Spend) -> None:
        purpose = _purpose.get()
        log.info("Claude %s: %s, %s", purpose, s.model, "cost unknown" if s.cost_usd is None else f"${s.cost_usd:.4f}")
        if self.db is None:
            return
        await self.db.call(
            "log_claude_call",
            purpose=purpose,
            model=s.model,
            input_tokens=s.input_tokens,
            output_tokens=s.output_tokens,
            cache_read_tokens=s.cache_read_tokens,
            cache_write_tokens=s.cache_write_tokens,
            searches=s.searches,
            cost_usd=None if s.cost_usd is None else round(s.cost_usd, 6),
        )


COSTS = Costs()
