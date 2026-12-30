import { useSyncExternalStore } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import {
  fromRow,
  type AgentEvent,
  type Consent,
  type FeedItem,
  type Friend,
  type FriendGroup,
  type FriendSettings,
  type Friendship,
  type GuestVote,
  type HiddenGoal,
  type Holiday,
  type LiveGoal,
  type Membership,
  type Nudge,
  type PastPlan,
  type Person,
  type Plan,
  type PlanMaybe,
  type PlanOption,
  type PlanVote,
  type Reaction,
  type Reminder,
  type ReminderSettings,
  type SharingRule,
} from "./rows";
import type { Connection, Permissions, User } from "./types";
import { getDB, mutate } from "./db";
import { exchangeGoals } from "./goalSync";
import { celebrate } from "./celebrate";
import { fromOldSharing, type SharingPrefs } from "./sharing";
import { randomSalt, sha256 } from "./hash";
import { onForeground, storage, supabase } from "./supabase";

// The shared, live side of Waggle: who's signed up, friendships, chats (1:1
// and groups), agent posts, plans and whatever each friend chose to share. It
// lives in Supabase (supabase/migrations). Goals and their
// history are synced by goalSync.ts. Other people and
// friendships are mirrored into db.ts as users with a remoteId and
// connections, so the Friends pages read them like everything else.
//
// How updates arrive: the database sends "something changed: feed" to each
// person's own private channel, and we read that part again under our normal
// permissions. Keep this file the same in web/ and mobile/.

export type LiveStatus = "offline" | "connecting" | "joining" | "ready" | "error";

export interface LiveState {
  status: LiveStatus;
  error?: string;
  me?: Friend;
  /** Every chat I'm in: 1:1s with friends and groups. */
  groups: FriendGroup[];
  /** The open chat, if any; `feed` is this chat's. */
  group?: FriendGroup;
  /** Everyone signed up. City and time zone are blank unless we're friends. */
  friends: Person[];
  friendships: Friendship[];
  /** Memberships of every chat I'm in. */
  members: Membership[];
  feed: FeedItem[];
  /** Recent items in all my chats, for chat-list previews. */
  allFeed: FeedItem[];
  reactions: Reaction[];
  plans: Plan[];
  options: PlanOption[];
  votes: PlanVote[];
  guestVotes: GuestVote[];
  maybes: PlanMaybe[];
  /** My own shared goals. */
  goals: LiveGoal[];
  myConsent: Consent[];
  mySettings?: FriendSettings;
  /** What I share with each friend I've chosen for. */
  sharing: SharingRule[];
  hiddenGoals: HiddenGoal[];
  /** Plans to ask me about: "Did you go?" */
  pastPlans: PastPlan[];
  /** Birthdays and holidays in the next week. */
  reminders: Reminder[];
  /** Reasons to get in touch. */
  nudges: Nudge[];
  /** Undefined until loaded. */
  reminderSettings?: ReminderSettings;
  /** The holidays there are to pick from. */
  holidays: Holiday[];
  /** Text to start the open chat's message box with. */
  draft?: string;
}

const EMPTY: LiveState = {
  status: "offline",
  groups: [],
  friends: [],
  friendships: [],
  members: [],
  feed: [],
  allFeed: [],
  reactions: [],
  plans: [],
  options: [],
  votes: [],
  guestVotes: [],
  maybes: [],
  goals: [],
  myConsent: [],
  sharing: [],
  hiddenGoals: [],
  pastPlans: [],
  reminders: [],
  nudges: [],
  holidays: [],
};

let state: LiveState = EMPTY;
let connectedUserId: string | null = null;
let channel: RealtimeChannel | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
let openGroupId: number | null = null;
// Newest feed item id seen once the first load finished; null until then, so
// history doesn't set off confetti.
let feedSeen: number | null = null;

const maxId = (rows: { id: number }[]) => rows.reduce((m, r) => Math.max(m, r.id), 0);

/** A friend's goal win that just arrived (not history): confetti, once per batch. */
function celebrateNewWins(feed: FeedItem[], me: Friend | undefined, friends: Person[]) {
  if (feedSeen === null) return;
  const seen = feedSeen;
  const win = feed.find((f) => f.id > seen && f.kind === "goal_hit" && f.createdBy === "agent" && f.friendId !== me?.id);
  feedSeen = Math.max(maxId(feed), seen);
  if (!win) return;
  const who = friends.find((f) => f.id === win.friendId)?.name.split(" ")[0] ?? "A friend";
  celebrate({ title: `${who} reached a goal! 🎉`, detail: win.text });
}

const listeners = new Set<() => void>();

function set(patch: Partial<LiveState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

function message(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return /failed to fetch|network request failed|load failed|networkerror/i.test(text) ? "no connection" : text;
}

// ---------- reading ----------

type Answer = { data: unknown; error: { message: string } | null };

async function rows<T>(query: PromiseLike<Answer>): Promise<T[]> {
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return ((data ?? []) as Record<string, unknown>[]).map((r) => fromRow<T>(r));
}

async function rpc<T = void>(action: string, args: Record<string, unknown> = {}): Promise<T> {
  const params = Object.fromEntries(Object.entries(args).map(([k, v]) => [`p_${k}`, v]));
  const { data, error } = await supabase.rpc(action, params);
  if (error) throw new Error(error.message);
  return data as T;
}

const FEED = "id, group_id, friend_id, kind, text, created_by, reply_to_id, created_at, photo, photo_width, photo_height";
const FEED_LIMIT = 500;
const CHAT_LIMIT = 200;
// Messages sent at the same moment can land slightly out of order, so each
// catch-up also looks a little behind the newest one we have.
const OVERLAP = 30;

const newest = (table: string, columns: string, limit: number) =>
  supabase.from(table).select(columns).order("id", { ascending: false }).limit(limit);

const openChatFeed = () =>
  openGroupId === null ? Promise.resolve([]) : rows<FeedItem>(newest("feed_item", FEED, CHAT_LIMIT).eq("group_id", openGroupId));

function merged(...lists: FeedItem[][]): FeedItem[] {
  const byId = new Map(lists.flat().map((f) => [f.id, f]));
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

const NO_REMINDER_SETTINGS: ReminderSettings = { birthMonth: null, birthDay: null, birthdays: true, holidays: [], quiet: true, friendversaries: true };

/** What can change, as the database names it (app.on_change), and how to read it again. */
const PARTS = {
  async social() {
    const [me, friends, friendships, groups, members, recent, chat] = await Promise.all([
      rows<Friend>(supabase.from("friend").select("id, username, name, city, timezone, avatar, onboarded")),
      rows<Person>(supabase.rpc("people")),
      rows<Friendship>(supabase.from("friendship").select("id, from_id, to_id, status, created_at")),
      rows<FriendGroup>(supabase.from("friend_group").select("id, name, is_direct")),
      rows<Membership>(supabase.from("membership").select("id, group_id, friend_id")),
      rows<FeedItem>(newest("feed_item", FEED, FEED_LIMIT)),
      openChatFeed(),
    ]);
    return { me: me[0], friends, friendships, groups, members, allFeed: merged(recent, chat) };
  },
  async feed() {
    const query = supabase.from("feed_item").select(FEED).gt("id", maxId(state.allFeed) - OVERLAP).order("id").limit(FEED_LIMIT);
    const fresh = await rows<FeedItem>(query);
    return { allFeed: merged(state.allFeed, fresh) };
  },
  async reactions() {
    return { reactions: await rows<Reaction>(newest("reaction", "id, feed_item_id, friend_id, emoji", 1000)) };
  },
  async plans() {
    const [plans, options, votes, guestVotes, maybes] = await Promise.all([
      rows<Plan>(newest("plan", "id, group_id, title, status, confirmed_option_id, created_at", 100)),
      rows<PlanOption>(newest("plan_option", "id, plan_id, label, detail, starts_at, link, map_link, suggested_by", 300)),
      rows<PlanVote>(newest("plan_vote", "id, plan_id, friend_id, option_id", 1000)),
      rows<GuestVote>(newest("guest_vote", "id, plan_id, option_id, name", 1000)),
      rows<PlanMaybe>(supabase.from("plan_maybe").select("plan_id, option_id, friend_id").order("option_id", { ascending: false }).limit(1000)),
    ]);
    return { plans: plans.reverse(), options: options.reverse(), votes: votes.reverse(), guestVotes: guestVotes.reverse(), maybes };
  },
  async me() {
    const [goals, myConsent, settings, sharing, hiddenGoals] = await Promise.all([
      rows<LiveGoal>(supabase.from("goal").select("id, friend_id, description, target, progress, status").order("id")),
      rows<Consent>(supabase.from("consent").select("source, share_level")),
      rows<FriendSettings>(supabase.from("friend_settings").select("roast_ok, check_on_me, trusted_friend_ids, nudge_preview")),
      rows<SharingRule>(supabase.from("sharing").select("friend_id, frequency, shares")),
      rows<HiddenGoal>(supabase.from("hidden_goal").select("goal_id, friend_id")),
    ]);
    return { goals, myConsent, mySettings: settings[0], sharing, hiddenGoals };
  },
  async goals() {
    if (connectedUserId) await exchangeGoals(connectedUserId);
    return {};
  },
  async reminders() {
    void reload("pastPlans").catch(warn("past plans")); // due at the same times
    void reload("nudges").catch(warn("nudges"));
    const [reminders, settings, holidays] = await Promise.all([
      rows<Reminder>(supabase.rpc("my_reminders")),
      rows<ReminderSettings>(supabase.from("reminder_settings").select("birth_month, birth_day, birthdays, holidays, quiet, friendversaries")),
      rows<Holiday>(supabase.from("holiday").select("key, name, emoji").order("sort")),
    ]);
    // Choices still being saved are newer than what was just read.
    return { reminders, holidays, ...(reminderSaves === 0 && { reminderSettings: settings[0] ?? NO_REMINDER_SETTINGS }) };
  },
  async nudges() {
    return { nudges: await rows<Nudge>(supabase.rpc("my_nudges")) };
  },
  async pastPlans() {
    return { pastPlans: await rows<PastPlan>(supabase.rpc("plans_to_check")) };
  },
} satisfies Record<string, () => Promise<Partial<LiveState>>>;

type Part = keyof typeof PARTS;
// Needed before the app can open. Goals and reminders load after, so a problem
// with them never keeps anyone out.
const ALL: Part[] = ["social", "reactions", "plans", "me"];
let goalRetry: ReturnType<typeof setTimeout> | undefined;
function loadGoals() {
  reload("goals").catch((e) => {
    warn("goals")(e);
    clearTimeout(goalRetry);
    goalRetry = setTimeout(syncGoals, 60_000);
  });
}
const loadReminders = () => void reload("reminders").catch(warn("reminders"));

// One read of a part at a time; a change during a read means one more after it.
const reading = new Map<Part, Promise<void>>();
const again = new Set<Part>();

function reload(part: Part): Promise<void> {
  const busy = reading.get(part);
  if (busy) {
    again.add(part);
    return busy;
  }
  const userId = connectedUserId;
  const run = (async () => {
    try {
      do {
        again.delete(part);
        const patch = await PARTS[part]();
        if (connectedUserId !== userId) return; // signed out meanwhile
        apply(patch);
      } while (again.has(part));
    } finally {
      reading.delete(part);
      again.delete(part);
    }
  })();
  reading.set(part, run);
  return run;
}

function apply(patch: Partial<LiveState>) {
  // What was just chosen on screen is newer than what was read meanwhile.
  if (sharingWrites) patch = { ...patch, sharing: state.sharing, hiddenGoals: state.hiddenGoals };
  const next = { ...state, ...patch };
  if (patch.allFeed) celebrateNewWins(next.allFeed, next.me, next.friends);
  if (patch.friends) mirror(next.me, next.friends, next.friendships);
  set({
    ...patch,
    group: next.groups.find((g) => g.id === openGroupId),
    feed: next.allFeed.filter((f) => f.groupId === openGroupId),
  });
}

// ---------- connecting ----------

/** Connect the signed-in person. Safe to call on every render. */
export function connectAs(user: User) {
  if (connectedUserId === user.id) return;
  disconnect();
  connectedUserId = user.id;
  set({ ...EMPTY, status: "connecting" });
  void join(user);
}

async function join(user: User) {
  const current = () => connectedUserId === user.id;
  try {
    const mine = await rows<Friend>(supabase.from("friend").select("id, onboarded"));
    if (!current()) return;
    let id = mine[0]?.id;
    if (id === undefined) {
      set({ status: "joining" });
      id = await register(user);
    }
    await Promise.all(ALL.map(reload));
    if (!current()) return;
    feedSeen = maxId(state.allFeed);
    set({ status: "ready", error: undefined });
    moveOldSharing(user.id).catch(warn("sharing"));
    loadGoals();
    loadReminders();
    await listen(id, current);
  } catch (e) {
    if (!current()) return;
    set({ status: "error", error: `Can't reach Waggle (${message(e)}). Trying again…` });
    clearTimeout(retry);
    retry = setTimeout(() => void join(user), 4000);
  }
}

/** Signs up. Usernames come from the account's email, so add digits if it's taken. */
async function register(user: User): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    const suffix = attempt ? String(Math.floor(Math.random() * 10 ** Math.min(attempt + 1, 6))) : "";
    try {
      return await rpc<number>("register", {
        username: user.username.slice(0, 24 - suffix.length) + suffix,
        name: user.displayName,
        city: user.city,
        timezone: user.timezone,
        avatar: user.avatar.emoji,
      });
    } catch (e) {
      if (attempt >= 5 || !/taken/.test(message(e))) throw e;
    }
  }
}

async function listen(friendId: number, current: () => boolean) {
  await supabase.realtime.setAuth(); // private channels need the person's token
  if (!current()) return;
  channel = supabase
    .channel(`friend:${friendId}`, { config: { private: true } })
    .on("broadcast", { event: "changed" }, ({ payload }) => {
      const what = payload?.what as string;
      if (what === "agents") agentListeners.forEach((l) => l());
      else if (what in PARTS) reload(what as Part).catch(warn(what));
      if (what === "social") loadReminders(); // a new friend may have a birthday coming up
    })
    .subscribe((status) => {
      if (status !== "SUBSCRIBED") return;
      // Anything from between the first load and now, or while we were
      // disconnected, wasn't heard: read it all again.
      refresh();
    });
}

/** Reads everything again, e.g. after the phone slept. */
function refresh() {
  if (state.status !== "ready") return;
  for (const part of ALL) reload(part).catch(warn(part));
  loadGoals();
  loadReminders();
  agentListeners.forEach((l) => l());
}
onForeground(refresh);

export function disconnect() {
  clearTimeout(retry);
  if (channel) void supabase.removeChannel(channel);
  channel = null;
  connectedUserId = null;
  openGroupId = null;
  feedSeen = null;
  mirrored = "";
  reading.clear();
  again.clear();
  set(EMPTY);
}

// ---------- people and friendships, mirrored into db.ts ----------

const AVATAR_COLORS = ["#2a78d6", "#eb6834", "#1baf7a", "#6250d6", "#e87ba4", "#008300", "#e34948", "#eda100"];

export const remoteUserId = (friendId: number) => `f_${friendId}`;

/** The live friend id behind a mirrored user id (`f_12`), if it is one. */
export function liveFriendId(userId: string): number | undefined {
  return /^f_\d+$/.test(userId) ? Number(userId.slice(2)) : undefined;
}

function remoteUser(f: Person): User {
  let h = 0;
  for (const ch of f.username) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return {
    id: remoteUserId(f.id),
    remoteId: String(f.id),
    username: f.username,
    authProvider: "password",
    displayName: f.name,
    bio: "",
    city: f.city,
    timezone: f.timezone,
    avatar: { emoji: f.avatar || "🙂", color: AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length] },
    profileVisibility: { city: true, bio: false, goals: true },
    onboarded: true,
    createdAt: 0,
  };
}

let mirrored = "";

/**
 * Other signed-up people become users, and my friendships become connections.
 * My own profile comes from the server too, so every device shows the same one.
 */
function mirror(me: Friend | undefined, friends: Person[], friendships: Friendship[]) {
  const localId = connectedUserId;
  if (!me || !localId) return;
  const toLocal = (id: number) => (id === me.id ? localId : remoteUserId(id));
  const users = friends.filter((f) => f.id !== me.id).map(remoteUser);
  const connections: Connection[] = friendships.map((f) => ({
    id: `fs_${f.id}`,
    fromId: toLocal(f.fromId),
    toId: toLocal(f.toId),
    status: f.status === "accepted" ? "accepted" : "pending",
    createdAt: f.createdAt.getTime(),
  }));
  // Skip the write (and the save) when nothing changed.
  const key = JSON.stringify([localId, me, users, connections]);
  if (key === mirrored) return;
  mirrored = key;
  mutate((db) => ({
    ...db,
    users: [
      ...db.users
        .filter((u) => !u.remoteId)
        .map((u) =>
          u.id !== localId
            ? u
            : {
                ...u,
                username: me.username,
                displayName: me.name,
                city: me.city,
                timezone: me.timezone || u.timezone,
                avatar: { ...u.avatar, emoji: me.avatar || u.avatar.emoji },
                onboarded: u.onboarded || me.onboarded,
              },
        ),
      ...users,
    ],
    connections: [...db.connections.filter((c) => c.fromId !== localId && c.toId !== localId), ...connections],
  }));
}

// ---------- actions (the group page calls these directly) ----------

function requireLive() {
  if (state.status !== "ready") throw new Error(state.error ?? "Not connected yet. Try again in a moment.");
}

/** Does something, then reads what it changed without waiting to hear about it. */
async function act<T = void>(action: string, args: Record<string, unknown>, ...parts: Part[]): Promise<T> {
  requireLive();
  const result = await rpc<T>(action, args);
  await Promise.all(parts.map((p) => reload(p).catch(warn(p))));
  return result;
}

/** Open a chat (or go back to the list with null), optionally with a message ready to edit and send. */
export function openChat(groupId: number | null, draft?: string) {
  openGroupId = groupId;
  apply({ draft });
  if (groupId === null) return;
  // Its older messages may not be among the recent ones already here.
  openChatFeed()
    .then((chat) => openGroupId === groupId && apply({ allFeed: merged(state.allFeed, chat) }))
    .catch(warn("chat"));
}

/** The 1:1 chat with a friend, by their live friend id. */
export function directChatWith(friendId: number): FriendGroup | undefined {
  const dmIds = new Set(state.groups.filter((g) => g.isDirect).map((g) => g.id));
  const m = state.members.find((x) => x.friendId === friendId && dmIds.has(x.groupId));
  return m && state.groups.find((g) => g.id === m.groupId);
}

/** Members of one of my chats, other than me. */
export function chatMembers(s: LiveState, groupId: number): Person[] {
  const ids = new Set(s.members.filter((m) => m.groupId === groupId).map((m) => m.friendId));
  return s.friends.filter((f) => ids.has(f.id) && f.id !== s.me?.id);
}

/** A 1:1 is named after the friend; a group by its name. */
export function chatTitle(s: LiveState, group: FriendGroup): string {
  if (!group.isDirect) return group.name;
  return chatMembers(s, group.id)[0]?.name ?? "Former friend";
}

/** My accepted friends, as live friend rows. */
export function liveFriends(s: LiveState): Person[] {
  const me = s.me?.id;
  const ids = new Set(
    s.friendships.filter((f) => f.status === "accepted").map((f) => (f.fromId === me ? f.toId : f.fromId)),
  );
  return s.friends.filter((f) => ids.has(f.id));
}

export async function sendMessage(text: string, replyToId = 0) {
  if (!state.group) throw new Error("Open a chat first.");
  await act("send_message", { group_id: state.group.id, text, reply_to_id: replyToId }, "feed", "nudges"); // getting in touch settles a nudge
}

/** A photo ready to send: a JPEG made by photos.ts, which shrinks it and leaves out where it was taken. */
export interface PhotoFile {
  bytes: ArrayBuffer;
  width: number;
  height: number;
}

/** The private place photos are kept. Only people in a photo's chat can download it. */
export const PHOTO_BUCKET = "chat-photos";

/** Uploads a photo and posts it to a chat. */
export async function sendPhoto(groupId: number, photo: PhotoFile, caption = "") {
  const name = await act<string>("start_photo", { group_id: groupId });
  // Names are never reused, so devices can keep their copy for a week.
  const { error } = await supabase.storage.from(PHOTO_BUCKET).upload(name, photo.bytes, { contentType: "image/jpeg", cacheControl: "604800" });
  if (error) throw new Error(`The photo didn't upload (${message(error)}). Try again.`);
  await act("send_photo", { photo: name, width: photo.width, height: photo.height, text: caption }, "feed", "nudges");
}

/** Takes back a photo I sent, for everyone. */
export const deletePhoto = (feedItemId: number) => act("delete_photo", { feed_item_id: feedItemId }, "social", "reactions");

/** A message in a line of text. */
export const messageText = (item: FeedItem) => (item.photo ? `📷 ${item.text || "Photo"}` : item.text);

export const sendFriendRequest = (toId: number) => act("send_friend_request", { to_id: toId }, "social");

export const acceptFriendRequest = (fromId: number) => act("accept_friend_request", { from_id: fromId }, "social");

/** Decline, cancel or unfriend. */
export const removeFriend = (friendId: number) => act("remove_friend", { friend_id: friendId }, "social");

export interface BlockedPerson {
  id: number;
  username: string;
  name: string;
  avatar: string;
}

export const myBlocks = () => act<BlockedPerson[]>("my_blocks", {});

/** Ends the friendship and 1:1 chat, and hides what they write in groups. */
export async function blockPerson(friendId: number) {
  const chat = directChatWith(friendId);
  await act("block_person", { friend_id: friendId }, "social", "reactions", "me");
  if (chat && chat.id === openGroupId) openChat(null);
}

export const unblockPerson = (friendId: number) => act("unblock_person", { friend_id: friendId }, "social", "reactions");

/** Tells whoever runs Waggle about someone, or one of their messages. */
export const reportPerson = (friendId: number, reason: string, note: string, feedItemId = 0) =>
  act("report_person", { friend_id: friendId, reason, note, feed_item_id: feedItemId });

/** Make a group chat of friends and open it. */
export async function createGroup(name: string, friendIds: number[]) {
  openChat(await act<number>("create_group", { name, friend_ids: friendIds }, "social"));
}

export const addGroupMember = (groupId: number, friendId: number) =>
  act("add_group_member", { group_id: groupId, friend_id: friendId }, "social");

/** What an invite link offers, as the database words it (see_invite). */
export interface Invite {
  name: string;
  avatar: string;
  /** Null if the link only makes you friends. */
  group_name: string | null;
  people: number | null;
  /** I shared this link myself. */
  mine: boolean;
  /** I already have everything it offers. */
  joined: boolean;
}

/** The token of my invite link: to a group, or just to be friends. */
export const createInvite = (groupId?: number) => act<string>("create_invite", { group_id: groupId ?? null });

/** Turns off every invite link I've shared. */
export const stopInvites = () => act("stop_invites", {});

/** Who an invite is from and to what; null if it no longer works. */
export const seeInvite = (token: string) => act<Invite | null>("see_invite", { token });

/** Says yes to an invite. Returns the chat to open. */
export const acceptInvite = (token: string) => act<number>("accept_invite", { token }, "social");

export async function leaveGroup(groupId: number) {
  await act("leave_group", { group_id: groupId }, "social");
  openChat(null);
}

export const addCheckin = (text: string) => act("add_checkin", { friend_id: 0, text });

export const toggleReaction = (feedItemId: number, emoji: string) =>
  act("toggle_reaction", { feed_item_id: feedItemId, emoji }, "reactions");

export const votePlan = (planId: number, optionId: number) => act("vote_plan", { plan_id: planId, option_id: optionId }, "plans");

/** Says maybe to an option, or takes it back. */
export const maybeOption = (optionId: number, maybe: boolean) => act("maybe_option", { option_id: optionId, maybe }, "plans");

/** Adds an option's idea at another time, with my vote and a message in the chat. */
export const suggestTime = (optionId: number, at: Date) =>
  act<number>("suggest_time", { option_id: optionId, starts_at: at.toISOString() }, "plans", "feed");

/** The token of a plan's link, which anyone can open and vote with (/plan/<token>). */
export const sharePlan = (planId: number) => act<string>("share_plan", { plan_id: planId });

/** Call off an open plan (anyone in the chat can), so a new one can be made. */
export const cancelPlan = (planId: number) => act("cancel_plan", { plan_id: planId }, "plans");

/** Whether I went to a plan (null: rather not say). My friends don't see it. */
export async function answerPlan(planId: number, went: boolean | null) {
  const before = state.pastPlans;
  set({ pastPlans: before.filter((p) => p.planId !== planId) });
  try {
    await act("answer_plan", { plan_id: planId, went }, "pastPlans");
  } catch (e) {
    set({ pastPlans: before });
    throw e;
  }
}

/** What a source may be used for: shared as highlights, planning only, or off. */
export const setConsent = (source: string, shareLevel: Consent["shareLevel"]) =>
  act("set_consent", { source, share_level: shareLevel }, "me");

/** Turn a source on for planning if it's off (connecting it means "use it"); finer choices are kept. */
export async function shareForPlanning(source: string) {
  const level = state.myConsent.find((c) => c.source === source)?.shareLevel ?? "off";
  if (level === "off") await setConsent(source, "planning_only");
}

/** Roast me, Check on me and who gets nudged. Other settings keep their current values. */
export async function setSettings(patch: Partial<FriendSettings>) {
  const s = { roastOk: false, checkOnMe: false, trustedFriendIds: [], nudgePreview: true, ...state.mySettings, ...patch };
  await act(
    "set_friend_settings",
    { roast_ok: s.roastOk, check_on_me: s.checkOnMe, trusted_friend_ids: s.trustedFriendIds, nudge_preview: s.nudgePreview },
    "me",
  );
}

let sharingWrites = 0;
let sharingQueue: Promise<unknown> = Promise.resolve();

/** Shows a choice at once, then saves it, in order. If saving fails, the old choice comes back. */
async function saveSharing(patch: Partial<LiveState>, action: string, args: Record<string, unknown>) {
  requireLive();
  set(patch);
  sharingWrites++;
  const saved = sharingQueue.then(() => rpc(action, args));
  sharingQueue = saved.catch(() => {});
  try {
    await saved;
  } finally {
    if (--sharingWrites === 0) await reload("me").catch(warn("sharing"));
  }
}

/** Shares the same with each of these friends. */
export async function setSharing(friendIds: number[], { frequency, shares }: SharingPrefs) {
  if (friendIds.length === 0) return;
  const sharing = [
    ...state.sharing.filter((r) => !friendIds.includes(r.friendId)),
    ...friendIds.map((friendId) => ({ friendId, frequency, shares })),
  ];
  await saveSharing({ sharing }, "set_sharing", { friend_ids: friendIds, frequency, shares });
}

/** Shows or hides one of my goals for one friend. */
export async function setGoalShared(goalId: number, friendId: number, share: boolean) {
  const others = state.hiddenGoals.filter((h) => h.goalId !== goalId || h.friendId !== friendId);
  await saveSharing({ hiddenGoals: share ? others : [...others, { goalId, friendId }] }, "set_goal_sharing", {
    goal_id: goalId,
    friend_id: friendId,
    share,
  });
}

/** Older versions kept these choices on the device. Saves them once, unless newer ones exist. */
async function moveOldSharing(userId: string) {
  const db = getDB();
  const friends = new Set(liveFriends(state).map((f) => f.id));
  for (const old of (db.sharing ?? []).filter((s) => s.ownerId === userId)) {
    const friendId = liveFriendId(old.friendId);
    if (friendId === undefined || !friends.has(friendId) || state.sharing.some((r) => r.friendId === friendId)) continue;
    for (const [goalId, share] of Object.entries(old.goals)) {
      const title = db.goals.find((g) => g.id === goalId)?.title.trim();
      const goal = state.goals.find((g) => g.description === title);
      if (goal && !share) await setGoalShared(goal.id, friendId, false);
    }
    await setSharing([friendId], fromOldSharing(old));
  }
  if (connectedUserId === userId) mutate((d) => ({ ...d, sharing: d.sharing?.filter((s) => s.ownerId !== userId) }));
}

/** My birthday (day and month), or null to remove it. */
export const setBirthday = (date: { month: number; day: number } | null) =>
  act("set_birthday", { month: date?.month ?? null, day: date?.day ?? null }, "reminders");

let reminderSync: Promise<void> = Promise.resolve();
let reminderSaves = 0;

/** Which reminders I get. Shown at once and saved in order, so quick taps all count. */
export async function setReminders(patch: Partial<Pick<ReminderSettings, "birthdays" | "holidays">>): Promise<void> {
  requireLive();
  const next = { ...NO_REMINDER_SETTINGS, ...state.reminderSettings, ...patch };
  set({ reminderSettings: next });
  reminderSaves++;
  const save = reminderSync.then(() => rpc("set_reminders", { birthdays: next.birthdays, holidays: next.holidays }));
  reminderSync = save.catch(() => {});
  try {
    await save;
  } finally {
    reminderSaves--;
    loadReminders();
  }
}

/** Which nudges to get in touch I get. */
export async function setNudges(patch: Partial<Pick<ReminderSettings, "quiet" | "friendversaries">>): Promise<void> {
  const s = { ...NO_REMINDER_SETTINGS, ...state.reminderSettings, ...patch };
  await act("set_nudges", { quiet: s.quiet, friendversaries: s.friendversaries }, "reminders");
}

export function hideNudge(key: string): Promise<void> {
  set({ nudges: state.nudges.filter((n) => n.key !== key) });
  return act("hide_nudge", { key }, "reminders");
}

/** Whether the friends I picked may be told I might like to hear from them. */
export const answerCheck = (yes: boolean) => act("answer_check", { yes }, "reminders");

/** Pick a holiday to be reminded of, or drop it. */
export function toggleHoliday(key: string): Promise<void> {
  const picked = state.reminderSettings?.holidays ?? [];
  return setReminders({ holidays: picked.includes(key) ? picked.filter((k) => k !== key) : [...picked, key] });
}

/** Put a reminder away. A birthday's heads-up and the day itself are separate. */
export function hideReminder(key: string): Promise<void> {
  set({ reminders: state.reminders.filter((r) => r.key !== key) });
  return act("hide_reminder", { key }, "reminders");
}

/** The chat has put the draft in its message box. */
export const takeDraft = () => set({ draft: undefined });

/** Deletes my account and everything tied to it, on the server. */
export const deleteMyAccount = () => act("delete_account", {});

export function finishOnboarding() {
  act("complete_onboarding", {}).catch(warn("onboarding"));
}

const INGEST_TOKEN_KEY = "waggle.ingestToken";

/**
 * This friend's ingest token for calls to the agent service. Made on first
 * need: the database keeps only its SHA-256 hash, this device keeps the token.
 * Null until we're connected, since the hash has to reach the database.
 */
export async function ingestToken(): Promise<string | null> {
  const me = state.me;
  if (state.status !== "ready" || !me) return null;
  const key = `${INGEST_TOKEN_KEY}.${me.id}`;
  const saved = await storage.get(key);
  if (saved) return saved;
  const token = randomSalt() + randomSalt();
  await rpc("set_ingest_token", { token_hash: sha256(token) });
  await storage.set(key, token);
  return token;
}

/** Drop a token the agent service no longer knows (another device made a newer one). */
export async function forgetIngestToken() {
  if (state.me) await storage.remove(`${INGEST_TOKEN_KEY}.${state.me.id}`);
}

// ---------- agent activity (the Agent Network page) ----------

const agentListeners = new Set<() => void>();

/** Calls `cb` whenever my agents (or ones in my chats) do something new. */
export function onAgentActivity(cb: () => void): () => void {
  agentListeners.add(cb);
  return () => {
    agentListeners.delete(cb);
  };
}

/** The newest agent events I may see, oldest first; only ones after `after` if given. */
export async function agentEvents(after = 0): Promise<AgentEvent[]> {
  const columns = "id, kind, actor_friend_id, target_friend_id, text, detail, created_at";
  return (await rows<AgentEvent>(newest("agent_event", columns, 300).gt("id", after))).reverse();
}

// ---------- sync from this device's store (api.ts calls these) ----------

function warn(what: string) {
  return (e: unknown) => console.warn(`Waggle live sync (${what}):`, message(e));
}

/** Saves goals and history to the account and reads what other devices added. */
export function syncGoals() {
  if (state.status === "ready") loadGoals();
}

/**
 * Device permissions gate each source: revoking one turns it off, and
 * granting one turns it on (as highlights) only if it was off. Finer choices
 * (planning only) are made on the Share page and kept. Only `sources` that
 * just changed are touched: another device may have connected the others.
 */
export function syncConsent(perms: Permissions, sources: ("calendar" | "photos" | "screen_time")[]) {
  if (state.status !== "ready") return;
  const granted = {
    calendar: Object.values(perms.calendars).some((cal) => cal.connected),
    photos: perms.photos === "granted",
    screen_time: perms.screenTime !== "off",
  };
  for (const source of sources) {
    const level = state.myConsent.find((c) => c.source === source)?.shareLevel ?? "off";
    const next = !granted[source] ? "off" : level === "off" ? "highlights" : level;
    if (next !== level) setConsent(source, next).catch(warn("consent"));
  }
}

export function syncProfile(user: User) {
  act("update_profile", { name: user.displayName, city: user.city, timezone: user.timezone, avatar: user.avatar.emoji }, "social").catch(
    warn("profile"),
  );
}

// ---------- selectors ----------

export function firstName(name: string | undefined): string {
  return (name ?? "").trim().split(/\s+/)[0] || "Someone";
}

// ---------- React ----------

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function useLive(): LiveState {
  return useSyncExternalStore(subscribe, () => state);
}
