"""Supabase's REST API over in-memory tables, recording the actions called."""

import json

import httpx

from agent_service.db import KEYS, Db

PAGING = {"select", "order", "limit", "offset"}


class FakeDb:
    def __init__(self, **tables: list[dict]):
        self.tables = tables
        self.calls: list[tuple[str, dict]] = []
        # What a chat likes, and its lowest budget. Only read, so not in `calls`.
        self.context = {"budget": None, "interests": "", "dietary": "", "avoid": "", "travel_miles": 20}
        self.attempts: list[str] = []  # every action tried, refused ones too
        self.reject: str | None = None  # what every action is refused with

    def client(self) -> Db:
        return Db("http://db", "sb_secret_test", http=httpx.AsyncClient(transport=httpx.MockTransport(self.handler)))

    def handler(self, request: httpx.Request) -> httpx.Response:
        name = request.url.path.rsplit("/", 1)[-1]
        if request.method == "POST":
            if name == "plan_context":
                return httpx.Response(200, json=self.context)
            self.attempts.append(name)
            if self.reject:
                return httpx.Response(400, json={"code": "P0001", "message": self.reject})
            args = {k.removeprefix("p_"): v for k, v in json.loads(request.content).items()}
            self.calls.append((name, args))
            result = self.on_call(name, args)
            return httpx.Response(204) if result is None else httpx.Response(200, json=result)
        return httpx.Response(200, json=self.read(name, dict(request.url.params)))

    def on_call(self, action: str, args: dict):
        """Subclasses can make an action change the tables, and return something."""

    def read(self, table: str, params: dict) -> list[dict]:
        rows = self.tables.get(table, [])
        for column, test in params.items():
            if column in PAGING:
                continue
            op, _, value = test.partition(".")
            if op == "gt":
                rows = [r for r in rows if r[column] > int(value)]
            else:
                rows = [r for r in rows if (str(r[column]).lower() if isinstance(r[column], bool) else str(r[column])) == value]
        key = KEYS.get(table, "id")
        rows = sorted(rows, key=lambda r: r.get(key, 0), reverse=params["order"].endswith(".desc"))
        start = int(params["offset"])
        return [{c: r[c] for c in params["select"].split(",")} for r in rows[start:start + int(params["limit"])]]
