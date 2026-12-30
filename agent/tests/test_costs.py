"""What each Claude call costs, and the daily limit on plans."""

import asyncio
from datetime import UTC, datetime, timedelta

import pytest

from agent_service.coordinator import over_limit, propose
from agent_service.costs import COSTS, spending_on
from agent_service.group import Friend, FriendUpdate
from tests.fakedb import FakeDb
from tests.test_llm import RESULT, SEARCH, fake_llm, message

NOW = datetime(2026, 12, 30, 18, tzinfo=UTC)


@pytest.fixture
def saved():
    db = FakeDb()
    COSTS.use(db.client())
    yield db.calls
    COSTS.db = None


def reply(usage, text="{}", model="claude-opus-5-5"):
    return message([{"type": "text", "text": text}]) | {"model": model, "usage": usage}


async def test_a_plan_counts_every_round_and_search(saved):
    paused = message([SEARCH], stop_reason="pause_turn") | {
        "usage": {"input_tokens": 10_000, "output_tokens": 1_000, "server_tool_use": {"web_search_requests": 2, "web_fetch_requests": 0}}}
    done = message([RESULT, {"type": "text", "text": '{"title": "x"}'}]) | {
        "usage": {"input_tokens": 1_000, "output_tokens": 100, "cache_read_input_tokens": 10_000, "cache_creation_input_tokens": 2_000}}
    llm, _ = fake_llm([paused, done])
    with spending_on("plan"):
        assert await llm.search_json("system", "plan") == {"title": "x"}
    first, second = [args for _, args in saved]
    assert first["purpose"] == second["purpose"] == "plan"
    # 10k in at $4 + 1k out at $20 per million, + 2 searches at 1 cent.
    assert first["searches"] == 2 and first["cost_usd"] == pytest.approx(0.04 + 0.02 + 0.02)
    # 1k in, 100 out, 10k from the cache at $0.20, 2k into it at $5.
    assert second["cost_usd"] == pytest.approx(0.004 + 0.002 + 0.002 + 0.01)


async def test_a_fallback_model_is_counted_at_its_own_price(saved):
    attempt = {"input_tokens": 1_000, "output_tokens": 0, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
    llm, _ = fake_llm([reply({"input_tokens": 1_000, "output_tokens": 1_000, "iterations": [
        {**attempt, "type": "message", "model": "claude-opus-5-5"},
        {**attempt, "type": "fallback_message", "model": "claude-opus-4-8", "output_tokens": 1_000},
    ]}, "hi", model="claude-opus-4-8")])
    assert await llm.write("system", "hello") == "hi"
    assert [(a["model"], a["cost_usd"]) for _, a in saved] == [("claude-opus-5-5", 0.004), ("claude-opus-4-8", 0.03)]
    assert saved[0][1]["purpose"] == "other"


@pytest.mark.parametrize("model, tokens, cost", [
    ("claude-haiku-5-5", 100_000, 0.01),
    ("claude-haiku-5-5", 200_000, 0.1),  # a long prompt costs more per token
    ("claude-haiku-5-5-20261101", 100_000, 0.01),
    ("claude-from-the-future", 100_000, None),
])
async def test_prices(saved, model, tokens, cost):
    llm, _ = fake_llm([reply({"input_tokens": tokens, "output_tokens": 0}, model=model)])
    await llm.write("system", "hello", model="claude-haiku-5-5")
    (_, args), = saved
    assert args["input_tokens"] == tokens and args["cost_usd"] == cost


async def test_a_search_we_stop_waiting_for_is_recorded_as_unknown(saved):
    llm, _ = fake_llm([])

    async def slow(*_):
        await asyncio.sleep(5)

    llm._search = slow
    assert await llm.search_json("system", "plan", timeout=0.01) is None
    (_, args), = saved
    assert args["cost_usd"] is None


async def test_a_failed_write_never_breaks_the_call():
    db = FakeDb()
    db.reject = "no"
    COSTS.use(db.client())
    try:
        llm, _ = fake_llm([reply({"input_tokens": 1, "output_tokens": 1}, "hi")])
        assert await llm.write("system", "hello") == "hi"
    finally:
        COSTS.db = None


def plans(*hours_ago, now=NOW):
    return FakeDb(plan=[
        {"id": i, "group_id": 7, "status": "open", "created_at": (now - timedelta(hours=h)).isoformat()}
        for i, h in enumerate(hours_ago, 1)
    ] + [{"id": 99, "group_id": 8, "status": "open", "created_at": now.isoformat()}])


async def test_the_limit_counts_one_chats_last_24_hours(monkeypatch):
    monkeypatch.delenv("PLANS_PER_DAY", raising=False)
    assert await over_limit(plans(20, 9, 5, 2).client(), 7, NOW) is None  # four so far
    assert await over_limit(plans(25, 9, 5, 2, 1).client(), 7, NOW) is None  # the first was yesterday
    text = await over_limit(plans(30, 20.5, 9, 5, 2, 1).client(), 7, NOW)
    assert "5 plans in 24 hours" in text and "about 4 hours" in text
    assert "about an hour" in await over_limit(plans(23.5, 9, 5, 2, 1).client(), 7, NOW)
    monkeypatch.setenv("PLANS_PER_DAY", "0")
    assert await over_limit(plans(9, 5, 2, 1, 1).client(), 7, NOW) is None
    monkeypatch.setenv("PLANS_PER_DAY", "1")
    assert "1 plan in 24 hours" in await over_limit(plans(1).client(), 7, NOW)


async def test_past_the_limit_the_chat_gets_a_reply_and_keeps_its_open_plan(monkeypatch):
    monkeypatch.delenv("PLANS_PER_DAY", raising=False)

    class NoClaude:
        async def search_json(self, *_):
            raise AssertionError("asked Claude past the limit")

    db = plans(5, 4, 3, 2, 1, now=datetime.now(UTC))
    text = await propose(db.client(), 7, [FriendUpdate(Friend(1, "Maya", "Austin", "America/Chicago"))], llm=NoClaude())
    assert db.calls == [("post_feed_item", {"group_id": 7, "friend_id": 0, "kind": "note", "text": text})]
