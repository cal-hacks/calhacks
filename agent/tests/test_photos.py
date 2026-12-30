import json

import httpx

from agent_service.coordinator import Friend, recent_messages
from agent_service.db import Db
from agent_service.main import delete_photos
from tests.fakedb import FakeDb


def storage(unused):
    seen = []

    def handler(request):
        seen.append((request.method, request.url.path, json.loads(request.content), dict(request.headers)))
        return httpx.Response(200, json=unused if request.url.path.endswith("photos_to_delete") else [])

    return Db("http://db", "sb_secret_test", http=httpx.AsyncClient(transport=httpx.MockTransport(handler))), seen


async def test_unused_photos_are_deleted_through_the_storage_api():
    db, seen = storage(["1/a.jpg", "2/b.jpg"])
    await delete_photos(db)
    method, path, body, headers = seen[-1]
    assert (method, path, body) == ("DELETE", "/storage/v1/object/chat-photos", {"prefixes": ["1/a.jpg", "2/b.jpg"]})
    assert headers["apikey"] == "sb_secret_test" and "authorization" not in headers


async def test_nothing_to_delete_asks_storage_nothing():
    db, seen = storage([])
    await delete_photos(db)
    assert [path for _, path, _, _ in seen] == ["/rest/v1/rpc/photos_to_delete"]


async def test_a_photo_without_a_caption_still_reads_as_a_message():
    fake = FakeDb(feed_item=[{"id": 1, "group_id": 1, "friend_id": 2, "kind": "message", "text": ""}])
    maya = Friend(id=2, name="Maya R", city="", timezone="UTC")
    assert await recent_messages(fake.client(), 1, [maya]) == ["Maya: (sent a photo)"]
