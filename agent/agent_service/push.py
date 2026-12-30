"""Delivers push notifications to browsers and Home Screen apps (Web Push).

The database decides who hears about what and when, and words it
(supabase/migrations/*_push.sql). This asks what's due every few seconds,
encrypts each notification for its devices, hands it to the browser maker's
push service (Apple, Google, Mozilla, Microsoft), and reports what was sent.
"""

import asyncio
import base64
import json
import logging
import time
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, HTTPException, Request
from py_vapid import Vapid02
from pywebpush import WebPusher

from .db import Db

log = logging.getLogger(__name__)
router = APIRouter()

POLL_SECONDS = 3
# After an error, e.g. the database is down or doesn't have the migration yet.
RETRY_SECONDS = 60
# How long a push service keeps trying a phone that's off.
TTL_SECONDS = 24 * 3600


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


class Pusher:
    def __init__(self, db: Db, http: httpx.AsyncClient, contact: str):
        self.db = db
        self.http = http
        # Push services want a way to reach whoever is sending: an https or mailto URL.
        self.contact = contact
        self._key: Vapid02 | None = None

    async def key(self) -> Vapid02:
        """Our signing key. Made once and kept in the database, because every
        device that said yes is tied to it."""
        if self._key is None:
            new = Vapid02()
            new.generate_keys()
            raw = b64(new.private_key.private_numbers().private_value.to_bytes(32, "big"))
            self._key = Vapid02.from_raw((await self.db.call("keep_vapid_key", value=raw)).encode())
        return self._key

    async def public_key(self) -> str:
        """What a browser needs to subscribe (its applicationServerKey)."""
        n = (await self.key()).public_key.public_numbers()
        return b64(b"\x04" + n.x.to_bytes(32, "big") + n.y.to_bytes(32, "big"))

    async def run(self) -> None:
        wait = POLL_SECONDS
        while True:
            await asyncio.sleep(wait)
            try:
                await self.deliver()
                wait = POLL_SECONDS
            except Exception:
                log.exception("Couldn't deliver notifications")
                wait = RETRY_SECONDS

    async def deliver(self) -> None:
        """Sends everything due."""
        pushes = await self.db.call("claim_pushes")
        if not pushes:
            return
        sent: list[int] = []
        gone: list[str] = []
        for push in pushes:
            results = await asyncio.gather(*(self.send(push, d) for d in push["devices"]))
            gone += [d["endpoint"] for d, r in zip(push["devices"], results, strict=True) if r == "gone"]
            # Tried again in a couple of minutes only if no device could take it.
            if "retry" not in results or "sent" in results:
                sent += push["ids"]
        await self.db.call("finish_pushes", sent=sent, gone=gone)

    async def send(self, push: dict, device: dict) -> str:
        """"sent", "gone" (permission taken back), "retry" or "refused"."""
        endpoint = device["endpoint"]
        url = urlsplit(endpoint)
        try:
            message = json.dumps({k: push[k] for k in ("title", "body", "url", "tag")}).encode()
            keys = {"p256dh": device["p256dh"], "auth": device["auth"]}
            body = WebPusher({"endpoint": endpoint, "keys": keys}).encode(message)["body"]
        except Exception:  # keys that aren't a real device's
            log.warning("Dropped a device with unusable keys", exc_info=True)
            return "gone"
        claims = {"aud": f"{url.scheme}://{url.netloc}", "exp": int(time.time()) + 12 * 3600, "sub": self.contact}
        headers = (await self.key()).sign(claims) | {
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            "TTL": str(TTL_SECONDS),
            "Urgency": "high",
            # A newer one replaces an older one the phone hasn't received yet.
            "Topic": push["tag"],
        }
        try:
            r = await self.http.post(endpoint, content=body, headers=headers)
        except httpx.HTTPError as e:
            log.warning("Couldn't reach %s: %r", url.netloc, e)
            return "retry"
        if r.is_success:
            return "sent"
        if r.status_code in (404, 410):
            return "gone"
        log.warning("%s refused a notification: %s %s", url.netloc, r.status_code, r.text[:200])
        return "retry" if r.status_code == 429 or r.status_code >= 500 else "refused"


@router.get("/push/key")
async def push_key(request: Request):
    try:
        return {"key": await request.app.state.pusher.public_key()}
    except httpx.HTTPError as e:
        raise HTTPException(503, "Notifications aren't ready yet. Try again in a minute.") from e
