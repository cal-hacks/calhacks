import json

import http_ece
import httpx
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from py_vapid import Vapid02

from agent_service.push import Pusher, b64
from tests.fakedb import FakeDb

AUTH = b"0123456789abcdef"


class PushDb(FakeDb):
    """Hands out `due` once and keeps the first signing key."""

    def __init__(self, due=()):
        super().__init__()
        self.due = list(due)
        self.saved = None

    def on_call(self, action, args):
        if action == "claim_pushes":
            due, self.due = self.due, []
            return due
        if action == "keep_vapid_key":
            self.saved = self.saved or args["value"]
            return self.saved

    def finished(self):
        return [args for name, args in self.calls if name == "finish_pushes"]


@pytest.fixture
def phone():
    return ec.generate_private_key(ec.SECP256R1())


def device(phone, endpoint="https://web.push.apple.com/abc"):
    n = phone.public_key().public_numbers()
    point = b"\x04" + n.x.to_bytes(32, "big") + n.y.to_bytes(32, "big")
    return {"endpoint": endpoint, "p256dh": b64(point), "auth": b64(AUTH)}


def push(*devices, ids=(1,)):
    return {"ids": list(ids), "title": "Weekend crew", "body": "New message from Maya", "url": "/group?chat=1",
            "tag": "chat-1", "devices": list(devices)}


def pusher(db, answer):
    http = httpx.AsyncClient(transport=httpx.MockTransport(answer))
    return Pusher(db.client(), http, "https://waggle.example")


async def test_a_phone_can_decrypt_it_and_the_push_service_can_check_who_sent_it(phone):
    requests = []

    def answer(r):
        requests.append(r)
        return httpx.Response(201)

    db = PushDb([push(device(phone), ids=(4, 5))])
    p = pusher(db, answer)
    await p.deliver()

    [r] = requests
    message = json.loads(http_ece.decrypt(r.content, private_key=phone, auth_secret=AUTH, version="aes128gcm"))
    assert message == {"title": "Weekend crew", "body": "New message from Maya", "url": "/group?chat=1", "tag": "chat-1"}
    assert Vapid02.verify(r.headers["authorization"])
    assert r.headers["authorization"].endswith(f"k={await p.public_key()}")
    assert r.headers["ttl"] == "86400" and r.headers["topic"] == "chat-1"
    assert db.finished() == [{"sent": [4, 5], "gone": []}]


@pytest.mark.parametrize(("status", "sent", "gone"), [
    (410, [1], ["https://web.push.apple.com/abc"]),  # they took permission back
    (403, [1], []),  # asking again won't help
    (503, [], []),  # left unsettled, so it's claimed again
])
async def test_what_happens_when_a_push_service_says_no(phone, status, sent, gone):
    db = PushDb([push(device(phone))])
    await pusher(db, lambda r: httpx.Response(status)).deliver()
    assert db.finished() == [{"sent": sent, "gone": gone}]


async def test_one_unreachable_device_doesnt_repeat_it_on_the_others(phone):
    def answer(r):
        if r.url.host == "fcm.googleapis.com":
            raise httpx.ConnectError("down")
        return httpx.Response(201)

    db = PushDb([push(device(phone), device(phone, "https://fcm.googleapis.com/x"))])
    await pusher(db, answer).deliver()
    assert db.finished() == [{"sent": [1], "gone": []}]


async def test_a_device_with_broken_keys_doesnt_stop_the_rest(phone):
    broken = device(phone, "https://web.push.apple.com/bad") | {"p256dh": "B" + "a" * 86}
    db = PushDb([push(broken), push(device(phone), ids=(2,))])
    await pusher(db, lambda r: httpx.Response(201)).deliver()
    assert db.finished() == [{"sent": [1, 2], "gone": ["https://web.push.apple.com/bad"]}]


async def test_the_signing_key_survives_restarts(phone):
    db = PushDb()
    first = await pusher(db, None).public_key()
    assert await pusher(db, None).public_key() == first
