"""What a friend's agent may bring to a chat."""

from datetime import UTC, datetime, timedelta

from agent_service.group import Friend, FriendUpdate, friend_update
from agent_service.watcher import kept_private, shared_summary
from tests.fakedb import FakeDb

NOW = datetime.now(UTC)
MAYA = Friend(1, "Maya Chen", "Austin, TX", "America/Chicago")


class World(FakeDb):
    allowed = {"checkins": True, "availability": True, "goal_ids": [3, 4]}

    def on_call(self, action, args):
        if action == "shared_in_chat":
            return self.allowed


def world() -> World:
    at = NOW.isoformat()
    post = {"friend_id": 1, "created_by": "agent", "kind": "goal_hit", "created_at": at}
    return World(
        feed_item=[post | {"id": 1, "group_id": 7, "text": "Maya read a book"},
                   post | {"id": 2, "group_id": 8, "text": "Maya planned Sam's surprise party"}],
        checkin=[{"id": 1, "friend_id": 1, "text": "tough week", "created_at": at}],
        goal=[{"id": 3, "friend_id": 1, "description": "Run", "target": 4, "progress": 3, "status": "active"},
              {"id": 4, "friend_id": 1, "description": "Surprise party", "target": 1, "progress": 1, "status": "done"}],
        consent=[{"id": 1, "friend_id": 1, "source": "calendar", "share_level": "highlights"}],
        free_block=[{"id": 1, "friend_id": 1, "starts_at": at, "ends_at": (NOW + timedelta(hours=2)).isoformat()}],
        stat=[{"id": 1, "friend_id": 1, "type": "busy_week", "value": '{"through": "2027-01-05"}'}],
        photo=[],
    )


async def update(db: World) -> FriendUpdate:
    return await friend_update(db.client(), MAYA, NOW - timedelta(days=7), 7)


async def test_posts_from_other_chats_stay_there():
    u = await update(world())
    assert u.highlights == ["Maya read a book", "Check-in: tough week", "Goal: Run (3/4)", "Goal: Surprise party (done)"]
    assert u.free_blocks and u.busy_through


async def test_what_someone_in_the_chat_may_not_know_is_left_out():
    db = world()
    db.allowed = {"checkins": False, "availability": False, "goal_ids": [3]}
    u = await update(db)
    assert u.highlights == ["Maya read a book", "Goal: Run (3/4)"]
    assert u.free_blocks == [] and u.busy_through is None
    # The chat can read these lines, so they don't hint that a calendar is connected.
    assert "calendar" not in shared_summary(u)
    assert "event titles" not in (await kept_private(db.client(), [u]))[1]
