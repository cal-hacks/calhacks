"""Choosing which Google calendars count (google_calendar.py, main.py)."""

import json
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from fastapi.testclient import TestClient

from agent_service.google_calendar import CALENDAR_LIST_URL, FREEBUSY_URL, GoogleToken, TokenStore, sync_friend
from tests.test_google_calendar import MAYA_TOKEN, NOW, CalendarDb, utc

AUTH = {"Authorization": f"Bearer {MAYA_TOKEN}"}
WORK, CLUB = "work@group.calendar.google.com", "club@group.calendar.google.com"


class FakeGoogle:
    """A main, a work and a club calendar, listed over two pages."""

    def __init__(self, busy=None, errors=None, may_list=True):
        self.busy = busy or {}
        self.errors = errors or {}
        self.may_list = may_list
        self.asked: list[list[str]] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        if str(request.url).startswith(CALENDAR_LIST_URL):
            if not self.may_list:
                return httpx.Response(403, json={"error": {"message": "Request had insufficient authentication scopes."}})
            if "pageToken" not in request.url.params:
                return httpx.Response(200, json={"nextPageToken": "2", "items": [
                    {"id": WORK, "summary": "work@x", "summaryOverride": "Work"}, {"id": CLUB, "summary": "Climbing club"}]})
            return httpx.Response(200, json={"items": [{"id": "maya@gmail.com", "summary": "maya@gmail.com", "primary": True}]})
        assert str(request.url) == FREEBUSY_URL
        ids = [i["id"] for i in json.loads(request.content)["items"]]
        self.asked.append(ids)
        return httpx.Response(200, json={"calendars": {i: (
            {"errors": [{"reason": self.errors[i]}], "busy": []} if i in self.errors
            else {"busy": [{"start": s.isoformat(), "end": e.isoformat()} for s, e in self.busy.get(i, [])]}
        ) for i in ids}})

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self.handler))


@pytest.fixture
def store(tmp_path):
    s = TokenStore(tmp_path / "tokens.json")
    s.put(1, GoogleToken("ya29.maya", NOW + timedelta(hours=1), calendars=["primary", WORK]))
    return s


@pytest.fixture
def api(tmp_path):
    from agent_service.main import app

    db, google = CalendarDb(), FakeGoogle()
    app.state.db = db.client()
    app.state.google = google.client()
    app.state.tokens = TokenStore(tmp_path / "tokens.json")
    app.state.tokens.put(1, GoogleToken("ya29.maya", datetime.now(UTC) + timedelta(hours=1), synced_at=datetime.now(UTC)))
    with TestClient(app) as client:
        yield client, db, google, app.state.tokens
    del app.state.db, app.state.google, app.state.tokens


async def test_every_chosen_calendar_counts(store):
    db = CalendarDb()
    google = FakeGoogle(busy={"primary": [(utc(0, 22), utc(0, 23))], WORK: [(utc(1, 1), utc(1, 3))]})
    assert await sync_friend(db.client(), google.client(), store, 1, now=NOW) == "synced"
    assert google.asked == [["primary", WORK]]
    assert db.blocks()[0] == (utc(0, 23), utc(1, 1))


def test_the_choice_survives_a_restart(store):
    assert TokenStore(store.path).tokens[1].calendars == ["primary", WORK]


def test_logins_saved_before_this_still_load(tmp_path):
    path = tmp_path / "tokens.json"
    path.write_text(json.dumps({"1": {"access_token": "a", "expires_at": NOW.isoformat(), "synced_at": None, "refresh_token": "r"}}))
    assert TokenStore(path).tokens[1] == GoogleToken("a", NOW, refresh_token="r")


async def test_a_calendar_that_is_gone_is_left_out(store):
    db, google = CalendarDb(), FakeGoogle(busy={"primary": [(utc(0, 22), utc(1, 3))]}, errors={WORK: "notFound"})
    assert await sync_friend(db.client(), google.client(), store, 1, now=NOW) == "synced"
    assert db.blocks()[0][0] == utc(1, 14)


async def test_if_all_are_gone_the_main_one_counts(store):
    store.tokens[1].calendars = [WORK]
    db, google = CalendarDb(), FakeGoogle(errors={WORK: "notFound"})
    assert await sync_friend(db.client(), google.client(), store, 1, now=NOW) == "synced"
    assert google.asked == [[WORK], ["primary"]]


async def test_a_calendar_google_cannot_check_never_reads_as_free(store):
    db, google = CalendarDb(), FakeGoogle(errors={WORK: "internalError"})
    with pytest.raises(RuntimeError):
        await sync_friend(db.client(), google.client(), store, 1, now=NOW)
    assert db.calls == [] and 1 in store.tokens


def test_list_shows_the_main_calendar_counting_at_first(api):
    client, *_ = api
    assert client.post("/calendar/google/list", headers=AUTH).json() == {"status": "ok", "calendars": [
        {"id": "primary", "name": "maya@gmail.com", "main": True, "counts": True},
        {"id": CLUB, "name": "Climbing club", "main": False, "counts": False},
        {"id": WORK, "name": "Work", "main": False, "counts": False},
    ]}


def test_choosing_saves_and_checks_them_right_away(api):
    client, db, google, tokens = api
    r = client.post("/calendar/google/choose", json={"ids": [WORK, "primary", "someone@else.com"]}, headers=AUTH)
    assert r.json() == {"status": "ok"}
    assert tokens.tokens[1].calendars == ["primary", WORK]  # only calendars they really have
    assert google.asked == [["primary", WORK]] and db.blocks()
    listed = client.post("/calendar/google/list", headers=AUTH).json()["calendars"]
    assert [c["counts"] for c in listed] == [True, False, True]
    client.post("/calendar/google/choose", json={"ids": ["primary"]}, headers=AUTH)
    assert tokens.tokens[1].calendars is None


@pytest.mark.parametrize("ids", [[], ["someone@else.com"]])
def test_at_least_one_must_count(api, ids):
    client, _, _, tokens = api
    assert client.post("/calendar/google/choose", json={"ids": ids}, headers=AUTH).status_code == 422
    assert tokens.tokens[1].calendars is None


def test_without_the_new_permission_the_main_calendar_keeps_working(api):
    client, db, google, tokens = api
    google.may_list = False
    assert client.post("/calendar/google/list", headers=AUTH).json() == {"status": "reconnect", "calendars": []}
    assert client.post("/calendar/google/choose", json={"ids": [WORK]}, headers=AUTH).json() == {"status": "reconnect"}
    assert 1 in tokens.tokens and tokens.tokens[1].calendars is None and db.calls == []


def test_needs_a_login_and_a_friend(api):
    client, _, _, tokens = api
    assert client.post("/calendar/google/list").status_code == 401
    assert client.post("/calendar/google/choose", json={"ids": ["primary"]}).status_code == 401
    tokens.drop(1)
    assert client.post("/calendar/google/list", headers=AUTH).json()["status"] == "not_connected"
