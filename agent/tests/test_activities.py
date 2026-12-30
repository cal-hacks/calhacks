"""Prices, private budgets, links and what a chat likes."""

import json
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from agent_service.activities import (
    IDEAS_SYSTEM, Idea, Nearby, check_links, fallback_ideas, map_link, price_text, public_page, read_ideas, read_price,
)
from agent_service.coordinator import propose
from agent_service.events import EVENTS
from agent_service.group import Friend, FriendUpdate
from tests.fakedb import FakeDb

MAYA = Friend(1, "Maya Chen", "Austin, TX", "America/Chicago")
SAM = Friend(2, "Sam Lee", "Round Rock, TX", "America/Chicago")
START = datetime(2026, 10, 24, 23, tzinfo=UTC)
UPDATES = [FriendUpdate(f, free_blocks=[(START + timedelta(days=d), START + timedelta(days=d, hours=3)) for d in range(3)])
           for f in (MAYA, SAM)]


class IdeasLlm:
    def __init__(self, *options):
        self.options, self.sent = list(options), []

    async def search_json(self, system, prompt):
        self.sent += [system, prompt]
        return {"options": self.options}


def option(slot, name, low, high, **more):
    return {"slot": slot, "name": name, "label": f"🎉 {name}", "detail": f"{name} it is.", "price_min": low, "price_max": high, **more}


SPREAD = [option(1, "Fancy dinner", 60, 90), option(2, "Big concert", 45, 80), option(3, "Taco crawl", 10, 15),
          option(1, "Trivia", 0, 0), option(2, "Mystery", None, None), option(2, "Food trucks", 12, 18)]


async def plan(budget, *options, **context):
    db = FakeDb()
    db.context |= {"budget": budget, **context}
    llm = IdeasLlm(*options)
    said = await propose(db.client(), 7, UPDATES, llm=llm if options else None)
    (_, body), = db.calls
    return body, llm, said


async def test_ideas_over_the_lowest_budget_are_dropped_and_the_title_never_mentions_them():
    body, _, _ = await plan(15, *SPREAD)
    assert [o["label"].split(" · ")[0] for o in body["options"][:2]] == ["🎉 Taco crawl", "🎉 Trivia"]
    assert body["title"] == "Taco crawl + Trivia"
    assert "About $10–15 each" in body["options"][0]["detail"]
    assert "· Free ·" in body["options"][1]["detail"]
    # Still three to vote on, and the filler fits too.
    assert len(body["options"]) == 3
    assert not any(word in json.dumps(body) for word in ("dinner", "concert", "Mystery", "trucks"))


async def test_with_no_budget_the_best_ideas_win():
    body, _, _ = await plan(None, *SPREAD)
    assert [o["label"].split(" · ")[0] for o in body["options"]] == ["🎉 Fancy dinner", "🎉 Big concert", "🎉 Taco crawl"]


async def test_a_budget_never_reaches_claude_or_the_chat(monkeypatch, caplog):
    events = []

    async def emit(kind, text, **more):
        events.append(f"{text} {more.get('detail', '')}")

    monkeypatch.setattr(EVENTS, "emit", emit)
    caplog.set_level("DEBUG")
    # The same chat asks twice; only the budget differs. 37 appears nowhere else.
    sent, seen = [], []
    for budget in (None, 37):
        events.clear()
        body, llm, said = await plan(budget, *SPREAD)
        sent.append(llm.sent)
        seen.append(json.dumps([body, said, events]))
    assert sent[0] == sent[1]
    assert "budget" not in (IDEAS_SYSTEM + sent[1][1]).lower()
    assert "37" not in seen[1] and "budget" not in seen[1].lower()
    assert "budget" not in caplog.text.lower()


async def test_nothing_affordable_falls_back_without_a_different_story(monkeypatch):
    events = []

    async def emit(kind, text, **more):
        events.append(text)

    monkeypatch.setattr(EVENTS, "emit", emit)
    body, _, _ = await plan(0, option(1, "Fancy dinner", 60, 90))
    assert [o["label"].split(" · ")[0] for o in body["options"]] == [
        "🌳 Walk and hang in Austin", "🎲 Board games in Austin", "🌳 Walk and hang in Austin"]
    assert not any("quick ideas" in e for e in events)


@pytest.mark.parametrize("budget", [0, 5, 10, 15, 35, None])
def test_simple_ideas_fit_the_budget(budget):
    everyone = Nearby(groups=[[MAYA, SAM]], everyone=True)
    ideas = fallback_ideas([MAYA, SAM], everyone, 3, budget)
    assert len(ideas) == 3
    assert all(budget is None or i.price[1] <= budget for i in ideas)


async def test_what_the_chat_likes_reaches_claude_and_travel_distance_decides_who_is_close():
    _, llm, _ = await plan(None, *SPREAD, dietary="vegan", avoid="loud bars", travel_miles=50)
    assert "- Dietary needs: vegan\n- Avoid: loud bars" in llm.sent[1]
    assert "Interests" not in llm.sent[1]
    assert "Near each other (within 50 miles): Maya and Sam" in llm.sent[1]
    _, llm, _ = await plan(None, *SPREAD, travel_miles=5)
    assert "Nobody lives within 5 miles" in llm.sent[1]
    assert "likes and needs" not in llm.sent[1]


@pytest.mark.parametrize("low, high, price, text", [
    (0, 0, (0, 0), "Free"), (0, 12, (0, 12), "Up to $12 each"), (15, 15, (15, 15), "About $15 each"),
    (30, 9.5, (9, 30), "About $9–30 each"), (None, 5, None, ""), ("5", "9", None, ""), (-1, 5, None, ""), (True, 5, None, ""),
    (5, float("nan"), None, ""),
])
def test_prices(low, high, price, text):
    assert read_price({"price_min": low, "price_max": high}) == price
    assert price_text(price) == text


def test_only_links_a_search_found_are_kept():
    found = ["https://venue.example/tickets?id=4", "https://venue.example/"]
    links = ["https://venue.example/tickets?id=4#seats", "https://venue.example/tickets?id=5", "https://evil.example", None, ""]
    ideas = read_ideas({"options": [option(1, "Show", 0, 0, link=link) for link in links]}, [MAYA, SAM], Nearby(), 1, found)
    assert [i.link for _, i in ideas] == [found[0], "", "", "", ""]


def test_maps_are_only_for_places_people_go():
    near = Nearby(groups=[[MAYA, SAM]], everyone=True)
    ideas = read_ideas({"options": [option(1, "Tacos", 5, 9, place="Taco & Co, Austin", in_person=["Maya", "Sam"]),
                                    option(1, "Film", 0, 0, place="Online")]}, [MAYA, SAM], near, 1)
    assert [i.map_link for _, i in ideas] == [map_link("Taco & Co, Austin"), ""]
    assert "Taco+%26+Co%2C+Austin" in ideas[0][1].map_link


@pytest.mark.parametrize("url, ok", [
    ("https://venue.example/a", True), ("http://venue.example/a", False), ("https://127.0.0.1/", False), ("https://[::1]/", False),
    ("https://localhost/", False), ("https://db.internal/", False), ("https://venue.example:8443/", False),
    ("https://user:pw@venue.example/", False), ("javascript:alert(1)", False), ("https://[bad", False),
])
def test_public_pages(url, ok):
    assert public_page(url) is ok


async def test_links_that_dont_open_are_dropped_but_the_idea_stays():
    def handler(request: httpx.Request):
        path = request.url.path
        if path == "/moved":
            return httpx.Response(301, headers={"location": "/tickets"})
        if path == "/over":
            return httpx.Response(302, headers={"location": "/"})
        if path == "/inside":
            return httpx.Response(302, headers={"location": "https://169.254.169.254/latest"})
        if path == "/loop":
            return httpx.Response(302, headers={"location": "/loop"})
        if path == "/down":
            raise httpx.ConnectError("no")
        return httpx.Response({"/tickets": 200, "/": 200, "/bots": 403, "/gone": 404, "/broken": 500}[path])

    paths = {"/tickets": True, "/": True, "/moved": True, "/bots": True, "/over": False, "/inside": False, "/loop": False,
             "/down": False, "/gone": False, "/broken": False}
    ideas = [Idea(0, path, "", [MAYA], link=f"https://venue.example{path}") for path in paths]
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        await check_links(ideas, http)
    assert {i.label: bool(i.link) for i in ideas} == paths
