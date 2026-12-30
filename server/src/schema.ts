// Tables for the shared world state. Every table is private: only the database
// owner (the agent service) can read it directly. Browsers read just the rows
// they're allowed to see through the per-caller views in index.ts. Never mark
// a table public: anyone can read those without an account.
//
// Enum-like columns are plain strings, validated in reducers, so the Python
// agent service can pass them over the HTTP API without SATS enum encoding.
// A friendId of 0 means "no friend" (ids start at 1).

import { schema, table, t, type InferSchema, type ReducerCtx } from 'spacetimedb/server';

const id = () => t.u64().primaryKey().autoInc();

// --- People (found by username through the `people` view) ---

export const friend = table(
  {},
  {
    id: id(),
    // Bound when a browser joins or claims this friend; unset for seeded
    // friends nobody has claimed yet. Uniqueness is enforced in reducers
    // (option columns can't carry a unique constraint).
    identity: t.option(t.identity()),
    name: t.string(),
    city: t.string(),
    timezone: t.string(), // IANA, e.g. "America/New_York"
    avatar: t.string(),
    // Lowercase handle for search; unique among non-empty ones (checked in
    // reducers). Empty for people who joined before usernames existed.
    username: t.string().default(''),
  }
);

// --- Friendships and chats (private: members read theirs through views) ---

// A friend request from `fromId` to `toId`; accepted makes them friends.
// At most one row per pair, in either direction.
export const friendship = table(
  {},
  {
    id: id(),
    fromId: t.u64().index('btree'),
    toId: t.u64().index('btree'),
    status: t.string(), // pending | accepted
    createdAt: t.timestamp(),
  }
);

// A chat: a 1:1 between two friends (isDirect) or a group made of friends.
// Not `group`: GROUP is a reserved SQL word.
export const friendGroup = table(
  {},
  {
    id: id(),
    name: t.string(),
    isDirect: t.bool().default(false),
  }
);

export const membership = table(
  {},
  {
    id: id(),
    groupId: t.u64().index('btree'),
    friendId: t.u64().index('btree'),
  }
);

// --- Private per-friend data ---

// Invite codes: kind "group" joins as a new friend, kind "friend" claims an
// existing (seeded) friend row.
export const invite = table(
  {},
  {
    code: t.string().primaryKey(),
    kind: t.string(),
    targetId: t.u64(),
  }
);

// One row per friend per source.
export const consent = table(
  {},
  {
    id: id(),
    friendId: t.u64().index('btree'),
    source: t.string(), // calendar | canvas | health | screen_time | photos
    shareLevel: t.string(), // highlights | planning_only | off
  }
);

// One row per friend.
export const friendSettings = table(
  {},
  {
    friendId: t.u64().primaryKey(),
    roastOk: t.bool(),
    checkOnMe: t.bool(),
    trustedFriendIds: t.array(t.u64()),
    nudgePreview: t.bool(),
  }
);

export const nudge = table(
  {},
  {
    id: id(),
    aboutFriendId: t.u64().index('btree'),
    toFriendId: t.u64(),
    text: t.string(),
    status: t.string(), // pending_preview | delivered | vetoed
    createdAt: t.timestamp(),
  }
);

export const stat = table(
  {},
  {
    id: id(),
    friendId: t.u64().index('btree'),
    type: t.string(), // steps | sleep | workout | screen_time | busy_week | ...
    value: t.string(), // JSON
    recordedAt: t.timestamp(),
    source: t.string(), // shortcut | upload | calendar | canvas | manual | seed
  }
);

export const photoLocation = table(
  {},
  {
    photoId: t.u64().primaryKey(),
    lat: t.f64(),
    lng: t.f64(),
  }
);

export const freeBlock = table(
  {},
  {
    id: id(),
    friendId: t.u64().index('btree'),
    start: t.timestamp(),
    end: t.timestamp(),
  }
);

// Lets the iOS Shortcut and browser uploads prove which friend they are to
// the agent service. The browser makes a random token with Web Crypto and
// stores only its SHA-256 hash here (ctx.random is seeded from the timestamp,
// so it can't make secrets).
export const ingestToken = table(
  {},
  {
    friendId: t.u64().primaryKey(),
    tokenHash: t.string(), // 64 lowercase hex chars
    createdAt: t.timestamp(),
  }
);

// The agent service's saved logins (Google refresh tokens, Canvas tokens),
// one JSON row per kind. Its host's disk is wiped on every restart, so they
// live here instead. Private: only the database owner (the agent) reads it.
export const secret = table(
  {},
  {
    key: t.string().primaryKey(), // google_tokens | canvas_logins
    value: t.string(), // JSON
    updatedAt: t.timestamp(),
  }
);

// The agent service's identity. It must also be the database owner so it can
// read private tables over HTTP SQL.
export const agentIdentity = table(
  {},
  {
    identity: t.identity().primaryKey(),
  }
);

// --- Shared content ---

export const photo = table(
  {},
  {
    id: id(),
    friendId: t.u64().index('btree'),
    placeName: t.string(),
    takenAt: t.timestamp(),
    obscurityScore: t.f64(), // 0..1
    caption: t.string(),
  }
);

export const goal = table(
  {},
  {
    id: id(),
    friendId: t.u64().index('btree'),
    description: t.string(),
    target: t.f64(),
    progress: t.f64(),
    status: t.string(), // active | done
  }
);

export const checkin = table(
  {},
  {
    id: id(),
    friendId: t.u64().index('btree'),
    text: t.string(),
    createdAt: t.timestamp(),
    source: t.string(), // app | asi_one
  }
);

// A chat's stream: friends' messages and agent posts. Private: members read
// it through the my_feed view.
export const feedItem = table(
  {},
  {
    id: id(),
    groupId: t.u64().index('btree'),
    friendId: t.u64().index('btree'), // author for messages, subject for agent posts; 0 for group-level
    kind: t.string(), // message | highlight | goal_hit | obscure_place | roast | plan_proposal
    text: t.string(),
    createdBy: t.string(), // agent | friend
    replyToId: t.u64(), // feed item this answers; 0 if none
    createdAt: t.timestamp(),
    localDate: t.string(), // YYYY-MM-DD in the friend's time zone; '' if not limited
  }
);

export const reaction = table(
  {},
  {
    id: id(),
    feedItemId: t.u64().index('btree'),
    friendId: t.u64(),
    emoji: t.string(),
  }
);

export const plan = table(
  {},
  {
    id: id(),
    groupId: t.u64().index('btree'),
    title: t.string(),
    status: t.string(), // open | confirmed | cancelled
    confirmedOptionId: t.u64(), // 0 until confirmed
    createdAt: t.timestamp(),
  }
);

export const planOption = table(
  {},
  {
    id: id(),
    planId: t.u64().index('btree'),
    label: t.string(),
    detail: t.string(),
    startsAt: t.option(t.timestamp()),
  }
);

export const planVote = table(
  {},
  {
    id: id(),
    planId: t.u64().index('btree'),
    friendId: t.u64(),
    optionId: t.u64(),
  }
);

// What the agents are doing, for the Agent Network screen: who asked whom
// for what, what was shared or kept private, searches, posts, votes. Lines can
// quote chats and what an agent considered sharing, so people read only their
// own through my_agent_events. Written only by the agent service.
export const agentEvent = table(
  {},
  {
    id: id(),
    kind: t.string(), // trigger | request | reply | think | search | post | vote | react | say
    actorFriendId: t.u64(), // whose agent acted; 0 for the coordinator
    targetFriendId: t.u64(), // whose agent it was sent to; 0 for none
    groupId: t.u64(), // the chat it's about; 0 for none
    text: t.string(), // one readable line
    detail: t.string(), // optional second line ('' if none)
    createdAt: t.timestamp(),
  }
);

// What other people see of someone. Not a table: the `people` view returns it.
export const person = t.row('Person', {
  id: t.u64(),
  name: t.string(),
  username: t.string(),
  avatar: t.string(),
  city: t.string(), // '' unless you're friends
  timezone: t.string(), // '' unless you're friends
});

const spacetimedb = schema({
  friend,
  friendship,
  friendGroup,
  membership,
  invite,
  consent,
  friendSettings,
  nudge,
  stat,
  photoLocation,
  freeBlock,
  ingestToken,
  agentIdentity,
  photo,
  goal,
  checkin,
  feedItem,
  reaction,
  plan,
  planOption,
  planVote,
  agentEvent,
  secret,
});

export default spacetimedb;

export type Ctx = ReducerCtx<InferSchema<typeof spacetimedb>>;

export const CONSENT_SOURCES = [
  'calendar',
  'canvas',
  'health',
  'screen_time',
  'photos',
] as const;

// Everything is opt-in: new friends start with every source off.
export function createDefaults(ctx: Ctx, friendId: bigint) {
  for (const source of CONSENT_SOURCES) {
    ctx.db.consent.insert({ id: 0n, friendId, source, shareLevel: 'off' });
  }
  ctx.db.friendSettings.insert({
    friendId,
    roastOk: false,
    checkOnMe: false,
    trustedFriendIds: [],
    nudgePreview: true,
  });
}
