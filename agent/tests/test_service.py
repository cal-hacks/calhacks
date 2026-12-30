import json
import os
import socket
import time
from dataclasses import replace
from datetime import UTC, datetime

import httpx
import pytest
from fastapi.testclient import TestClient

from agent_service import heartbeat, main
from agent_service.auth import hash_token
from agent_service.db import Db, Rejected
from tests.fakedb import FakeDb


def client_with(handler, key="sb_secret_test") -> Db:
    return Db("http://db", key, http=httpx.AsyncClient(transport=httpx.MockTransport(handler)))


async def test_call_sends_prefixed_args_and_the_key():
    seen = []

    def handler(request: httpx.Request):
        seen.append(request)
        return httpx.Response(200, json=12)

    assert await client_with(handler).call("propose_plan", group_id=1, title="hi") == 12
    assert str(seen[0].url) == "http://db/rest/v1/rpc/propose_plan"
    assert json.loads(seen[0].content) == {"p_group_id": 1, "p_title": "hi"}
    # Secret keys go in `apikey` only; Supabase rejects them as a bearer token.
    assert seen[0].headers["apikey"] == "sb_secret_test" and "authorization" not in seen[0].headers
    await client_with(handler, key="eyJ.old.jwt").call("propose_plan")
    assert seen[1].headers["authorization"] == "Bearer eyJ.old.jwt"


async def test_a_rule_saying_no_is_rejected_and_anything_else_is_an_error():
    db = client_with(lambda r: httpx.Response(400, json={"code": "P0001", "message": "already posted about this friend today"}))
    with pytest.raises(Rejected, match="already posted"):
        await db.call("post_feed_item", group_id=1)
    db = client_with(lambda r: httpx.Response(400, json={"code": "23514", "message": "violates check constraint"}))
    with pytest.raises(httpx.HTTPStatusError):
        await db.call("post_feed_item", group_id=1)


async def test_select_filters_and_decodes_times():
    seen = []

    def handler(request: httpx.Request):
        seen.append(dict(request.url.params))
        return httpx.Response(200, json=[{"id": 6, "text": "hi", "created_at": "2026-10-24T01:30:00+00:00"}])

    rows = await client_with(handler).select("feed_item", "id, text, created_at", after=5, group_id=7, is_direct=False)
    assert rows == [{"id": 6, "text": "hi", "created_at": datetime(2026, 10, 24, 1, 30, tzinfo=UTC)}]
    assert seen == [{"select": "id,text,created_at", "order": "id", "group_id": "eq.7", "is_direct": "eq.false",
                     "id": "gt.5", "limit": "1000", "offset": "0"}]


async def test_select_reads_past_the_row_limit():
    fake = FakeDb(goal=[{"id": i} for i in range(1, 2501)])
    db = fake.client()
    assert [r["id"] for r in await db.select("goal", "id")] == list(range(1, 2501))
    assert [r["id"] for r in await db.select("goal", "id", latest=3)] == [2498, 2499, 2500]
    assert await db.newest("goal") == 2500 and await db.newest("plan") == 0


# --- /me with an ingest token ---

MAYA_TOKEN = "maya-secret-token"


@pytest.fixture
def api():
    from agent_service.main import app

    app.state.db = FakeDb(
        ingest_token=[{"friend_id": 1, "token_hash": hash_token(MAYA_TOKEN)}], friend=[{"id": 1, "name": "Maya Chen"}]
    ).client()
    with TestClient(app) as client:
        yield client
    del app.state.db


def test_me_with_valid_token(api):
    r = api.get("/me", headers={"Authorization": f"Bearer {MAYA_TOKEN}"})
    assert r.status_code == 200
    assert r.json() == {"friend_id": 1, "name": "Maya Chen"}


@pytest.mark.parametrize("header", ["", "Bearer", "Basic abc", "Bearer wrong-token"])
def test_me_rejects_bad_tokens(api, header):
    r = api.get("/me", headers={"Authorization": header} if header else {})
    assert r.status_code == 401


def test_health_is_only_ok_while_the_agents_work(api, monkeypatch, tmp_path):
    monkeypatch.setattr(heartbeat.tempfile, "gettempdir", lambda: str(tmp_path))
    with socket.socket() as agents:
        agents.bind(("127.0.0.1", 0))
        port = agents.getsockname()[1]
        monkeypatch.setattr(main, "settings", replace(main.settings, fetch_port=port))

        def health():
            r = api.get("/health")
            return r.status_code, r.json().get("agents")

        assert health() == (503, "not running")
        agents.listen()
        assert health() == (503, "starting")
        heartbeat.beat(port)
        assert health() == (200, None)
        old = time.time() - heartbeat.STALE_SECONDS - 1
        os.utime(heartbeat._file(port), (old, old))
        assert health() == (503, "stuck")
