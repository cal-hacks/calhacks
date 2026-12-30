"""The Supabase database, over its REST API: read tables and call actions.

This service uses the project's secret key, which skips row level security:
it can read every table and call the actions only the agent may use (see
supabase/migrations). Never send that key to a browser or phone.

    rows = await db.select("goal", "id, description", friend_id=3)
    await db.call("post_feed_item", group_id=1, friend_id=2, ...)
"""

from datetime import datetime
from typing import Any

import httpx

# Supabase returns at most this many rows per request.
PAGE = 1000
# What rows are sorted by, for the few tables without an `id`.
KEYS = {"friend_settings": "friend_id", "ingest_token": "friend_id", "secret": "key"}


class Rejected(Exception):
    """A rule said no: consent off, daily limit, etc.

    Skip it; retrying gives the same answer.
    """


def _decode(row: dict) -> dict:
    return {k: datetime.fromisoformat(v) if k.endswith("_at") and v else v for k, v in row.items()}


class Db:
    def __init__(self, url: str, key: str, *, http: httpx.AsyncClient | None = None):
        self._base = f"{url.rstrip('/')}/rest/v1"
        self._headers = {"apikey": key}
        # Older service_role keys are JWTs and go here too; sb_secret_ keys must not.
        if not key.startswith("sb_"):
            self._headers["Authorization"] = f"Bearer {key}"
        self._http = http or httpx.AsyncClient(timeout=10)

    async def aclose(self) -> None:
        await self._http.aclose()

    async def call(self, action: str, **args: Any) -> Any:
        """Calls a database function and returns what it returns."""
        r = await self._http.post(
            f"{self._base}/rpc/{action}", json={f"p_{k}": v for k, v in args.items()}, headers=self._headers
        )
        # P0001 is what the actions raise when a rule says no (app.fail).
        if r.status_code == 400 and r.json().get("code") == "P0001":
            raise Rejected(r.json()["message"])
        r.raise_for_status()
        return r.json() if r.content else None

    async def select(
        self, table: str, columns: str, *, after: int | None = None, latest: int | None = None, **where: Any
    ) -> list[dict]:
        """Rows where every `where` column equals its value, oldest first.

        `after` keeps rows with a higher id; `latest` keeps only the newest few.
        """
        key = KEYS.get(table, "id")
        params = {"select": columns.replace(" ", ""), "order": f"{key}.desc" if latest else key}
        params |= {k: f"eq.{str(v).lower() if isinstance(v, bool) else v}" for k, v in where.items()}
        if after is not None:
            params[key] = f"gt.{after}"
        rows: list[dict] = []
        while True:
            size = min(PAGE, latest - len(rows)) if latest else PAGE
            r = await self._http.get(
                f"{self._base}/{table}", params=params | {"limit": size, "offset": len(rows)}, headers=self._headers
            )
            r.raise_for_status()
            page = r.json()
            rows += page
            if len(page) < size or len(rows) == latest:
                break
        return [_decode(row) for row in (reversed(rows) if latest else rows)]

    async def remove_files(self, bucket: str, names: list[str]) -> None:
        """Deletes files from Supabase Storage, which SQL can't do."""
        url = f"{self._base.removesuffix('/rest/v1')}/storage/v1/object/{bucket}"
        r = await self._http.request("DELETE", url, json={"prefixes": names}, headers=self._headers)
        r.raise_for_status()

    async def newest(self, table: str) -> int:
        """The highest id in a table, or 0 if it's empty."""
        rows = await self.select(table, "id", latest=1)
        return rows[0]["id"] if rows else 0
