import { getDB, mutate, newId } from "./db";
import { defaultPermissions, defaultSharing, sampleGoalsFor } from "./seed";
import { today } from "./dates";
import { currentProgress } from "./goals";
import { celebrate } from "./celebrate";
import * as live from "./live";
import { supabase } from "./supabase";
import type {
  CalendarProvider,
  DB,
  Goal,
  GoalLog,
  Id,
  Permissions,
  SharingPrefs,
  User,
} from "./types";

// Everything the UI can do. Actions that other people should see go to the
// server (live.ts); goal history and per-friend choices stay on this device.

export class ApiError extends Error {}

const AVATAR_COLORS = ["#2a78d6", "#eb6834", "#1baf7a", "#6250d6", "#e87ba4", "#008300", "#e34948", "#eda100"];
const AVATAR_EMOJI = ["🙂", "🌻", "🚀", "🎧", "🌊", "🍜", "🎨", "🪴", "⚡", "🐢"];

function pick<T>(arr: T[], seed: string): T {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) | 0;
  return arr[Math.abs(h) % arr.length];
}

function guessTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "America/Los_Angeles";
  } catch {
    return "America/Los_Angeles";
  }
}

function newUser(p: Pick<User, "username" | "displayName" | "authProvider"> & Partial<User>): User {
  return {
    id: newId("u"),
    bio: "",
    city: "",
    timezone: guessTimezone(),
    avatar: { emoji: pick(AVATAR_EMOJI, p.username), color: pick(AVATAR_COLORS, p.username) },
    profileVisibility: { city: true, bio: true, goals: true },
    onboarded: false,
    createdAt: Date.now(),
    ...p,
  };
}

// ---------- auth ----------

// Accounts are Supabase's. Each signed-in person also has a local record with
// the same id, which holds what isn't on the server yet.

/** Follows Supabase's sign-in state. Call once at launch. */
export function startSession() {
  supabase.auth.onAuthStateChange((_event, session) => {
    // Later, because Supabase holds a lock while it tells us.
    setTimeout(() => adopt(session?.user), 0);
  });
}

function adopt(account: { id: string; email?: string; app_metadata: { provider?: string }; user_metadata: Record<string, unknown> } | undefined) {
  const db = getDB();
  if ((account?.id ?? null) === db.session.userId) return;
  if (!account) {
    live.disconnect();
    mutate((d) => ({ ...d, session: { userId: null } }));
    return;
  }
  let users = db.users;
  let permissions = db.permissions;
  if (!users.some((u) => u.id === account.id)) {
    const meta = account.user_metadata;
    const handle = account.email?.split("@")[0] ?? "";
    const name = String(meta.full_name ?? meta.name ?? appleName ?? handle).trim();
    const user = newUser({
      id: account.id,
      username: usernameFrom(handle || name),
      displayName: name || "Friend",
      email: account.email,
      authProvider: account.app_metadata.provider === "google" ? "google" : account.app_metadata.provider === "apple" ? "apple" : "password",
    });
    const picture = meta.avatar_url ?? meta.picture;
    if (typeof picture === "string") user.avatar.imageDataUrl = picture;
    users = [...users, user];
    permissions = [...permissions, defaultPermissions(user.id)];
  }
  mutate((d) => ({ ...d, users, permissions, session: { userId: account.id } }));
}

/** A first guess at a username; the server adds digits if it's taken. */
function usernameFrom(text: string): string {
  const clean = text.toLowerCase().replace(/[^a-z0-9._]/g, "").slice(0, 20);
  return clean.length >= 3 ? clean : `${clean}friend`;
}

function check(error: { message: string } | null) {
  if (error) throw new ApiError(error.message);
}

/** Finishes Google sign-in with the ID token Google gave us. */
export async function signInWithGoogle(idToken: string, nonce?: string) {
  check((await supabase.auth.signInWithIdToken({ provider: "google", token: idToken, nonce })).error);
}

// Apple shares a person's name once, on their first sign-in, and only here.
let appleName: string | undefined;

export async function signInWithApple(profile: { idToken: string; name: string | null }) {
  appleName = profile.name ?? undefined;
  check((await supabase.auth.signInWithIdToken({ provider: "apple", token: profile.idToken })).error);
}

/** Development and tests only (EMAIL_LOGIN). */
export async function signInWithEmail(mode: "signup" | "login", email: string, password: string, name = "") {
  if (mode === "login") {
    check((await supabase.auth.signInWithPassword({ email, password })).error);
    return;
  }
  const { data, error } = await supabase.auth.signUp({ email, password, options: { data: { full_name: name } } });
  check(error);
  if (!data.session) throw new ApiError("Check your email to confirm your account, then log in.");
}

export async function logOut() {
  live.disconnect();
  await supabase.auth.signOut({ scope: "local" });
}

function requireUser(): User {
  const db = getDB();
  const user = db.users.find((u) => u.id === db.session.userId);
  if (!user) throw new ApiError("You're signed out.");
  return user;
}

/** Push shared goals and this period's progress; `dropped` names ones to take off the server. */
function pushGoals(...dropped: string[]) {
  const db = getDB();
  if (db.session.userId) live.syncGoals(db.session.userId, db.goals, db.logs, dropped);
}

/** Apply a change to one goal's logs; confetti if it just reached its target this period. */
function logAndCelebrate(goalId: Id, change: (db: DB) => DB) {
  const goal = getDB().goals.find((g) => g.id === goalId);
  const before = goal ? currentProgress(goal, getDB().logs).hit : true;
  mutate(change);
  if (goal && !before && currentProgress(goal, getDB().logs).hit) {
    celebrate({ title: "Goal reached! 🎉", detail: goal.title });
  }
}

function patchUser(id: Id, patch: Partial<User>) {
  mutate((db) => ({ ...db, users: db.users.map((u) => (u.id === id ? { ...u, ...patch } : u)) }));
}

export function completeOnboarding() {
  patchUser(requireUser().id, { onboarded: true });
  live.finishOnboarding();
}

export function updateProfile(patch: Partial<Pick<User, "displayName" | "bio" | "city" | "timezone" | "avatar" | "profileVisibility" | "email" | "phone">>) {
  patchUser(requireUser().id, patch);
  live.syncProfile(requireUser());
}

/** Deletes the account on the server and everything about it here. */
export async function deleteAccount() {
  const id = requireUser().id;
  await live.deleteMyAccount();
  await logOut();
  mutate((db) => ({
    ...db,
    users: db.users.filter((u) => u.id !== id),
    permissions: db.permissions.filter((p) => p.userId !== id),
    connections: db.connections.filter((c) => c.fromId !== id && c.toId !== id),
    sharing: db.sharing.filter((s) => s.ownerId !== id && s.friendId !== id),
    goals: db.goals.filter((g) => g.userId !== id),
    logs: db.logs.filter((l) => l.userId !== id),
    chats: db.chats?.filter((c) => c.userId !== id),
    session: { userId: null },
  }));
}

// ---------- permissions (set_consent) ----------

export function setPermissions(patch: Partial<Omit<Permissions, "userId" | "calendars">>) {
  const id = requireUser().id;
  mutate((db) => ({
    ...db,
    permissions: db.permissions.map((p) => (p.userId === id ? { ...p, ...patch } : p)),
  }));
  live.syncConsent(permissionsOf(getDB(), id), [
    ...("photos" in patch ? (["photos"] as const) : []),
    ...("screenTime" in patch ? (["screen_time"] as const) : []),
  ]);
}

export function setCalendar(provider: CalendarProvider, connected: boolean, account?: string) {
  const id = requireUser().id;
  mutate((db) => ({
    ...db,
    permissions: db.permissions.map((p) =>
      p.userId === id
        ? {
            ...p,
            calendars: {
              ...p.calendars,
              [provider]: connected ? { connected, account, connectedAt: Date.now() } : { connected: false },
            },
          }
        : p,
    ),
  }));
  live.syncConsent(permissionsOf(getDB(), id), ["calendar"]);
}

// ---------- connections ----------

// Friends live on the server (live.ts); its mirror keeps db.users and
// db.connections in step, so these just make the calls.

function liveId(userId: Id): number {
  const id = live.liveFriendId(userId);
  if (id === undefined) throw new ApiError("That person isn't on the server.");
  return id;
}

export async function sendFriendRequest(toId: Id) {
  await live.sendFriendRequest(liveId(toId));
}

export async function acceptFriendRequest(connectionId: Id) {
  const me = requireUser().id;
  const conn = getDB().connections.find((c) => c.id === connectionId);
  if (!conn || conn.toId !== me) throw new ApiError("That request is gone.");
  await live.acceptFriendRequest(liveId(conn.fromId));
}

/** Decline, cancel or unfriend. */
export async function removeConnection(friendId: Id) {
  const me = requireUser().id;
  await live.removeFriend(liveId(friendId));
  mutate((db) => ({
    ...db,
    sharing: db.sharing.filter(
      (s) => !((s.ownerId === me && s.friendId === friendId) || (s.ownerId === friendId && s.friendId === me)),
    ),
  }));
}

export function setSharing(friendId: Id, patch: Partial<Omit<SharingPrefs, "ownerId" | "friendId">>) {
  const me = requireUser().id;
  mutate((db) => {
    const current = db.sharing.find((s) => s.ownerId === me && s.friendId === friendId) ?? defaultSharing(me, friendId);
    const next = { ...current, ...patch };
    return {
      ...db,
      sharing: [...db.sharing.filter((s) => !(s.ownerId === me && s.friendId === friendId)), next],
    };
  });
}

/** Apply the same prefs to every friend (the "apply to all" shortcut). */
export function setSharingForAll(prefs: Pick<SharingPrefs, "frequency" | "categories">) {
  const me = requireUser().id;
  for (const f of friendsOf(getDB(), me)) setSharing(f.id, prefs);
}

export interface ContactEntry {
  name?: string;
  email?: string;
  phone?: string;
}

function normPhone(p?: string) {
  const digits = (p ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : "";
}

/** Match imported contacts against people on the platform. */
export function matchContacts(contacts: ContactEntry[]): { contact: ContactEntry; user?: User }[] {
  // Only people on the server can be added. They share no email or phone,
  // so this matches nothing until the server keeps (hashed) contact details.
  const others = getDB().users.filter((u) => u.remoteId);
  return contacts.map((contact) => {
    const email = contact.email?.trim().toLowerCase();
    const phone = normPhone(contact.phone);
    const user = others.find(
      (u) => (email && u.email?.toLowerCase() === email) || (phone && normPhone(u.phone) === phone),
    );
    return { contact, user };
  });
}

/** Search everyone signed up on the server by username or name. */
export function searchUsers(query: string): User[] {
  const q = query.trim().toLowerCase().replace(/^@/, "");
  if (q.length < 2) return [];
  return getDB()
    .users.filter((u) => u.remoteId)
    .filter((u) => u.username.includes(q) || u.displayName.toLowerCase().includes(q))
    .slice(0, 8);
}

// ---------- goals (set_goal) ----------

export function createGoal(input: Omit<Goal, "id" | "userId" | "archived" | "createdAt">): Goal {
  const me = requireUser().id;
  if (!input.title.trim()) throw new ApiError("Give your goal a name.");
  if (!(input.target > 0)) throw new ApiError("Target must be more than zero.");
  const goal: Goal = { ...input, id: newId("g"), userId: me, archived: false, createdAt: Date.now() };
  mutate((db) => ({ ...db, goals: [...db.goals, goal] }));
  pushGoals();
  return goal;
}

const goalTitle = (id: Id) => getDB().goals.find((g) => g.id === id)?.title.trim() ?? "";

export function updateGoal(id: Id, patch: Partial<Goal>) {
  const before = goalTitle(id);
  mutate((db) => ({ ...db, goals: db.goals.map((g) => (g.id === id ? { ...g, ...patch } : g)) }));
  pushGoals(before); // if it was renamed or stopped being shared
}

export function deleteGoal(id: Id) {
  const title = goalTitle(id);
  mutate((db) => ({
    ...db,
    goals: db.goals.filter((g) => g.id !== id),
    logs: db.logs.filter((l) => l.goalId !== id),
  }));
  pushGoals(title);
}

export function logProgress(goalId: Id, amount: number, date = today(), note?: string): GoalLog {
  const me = requireUser().id;
  const goal = getDB().goals.find((g) => g.id === goalId);
  if (!goal) throw new ApiError("Goal not found.");
  if (!(amount > 0)) throw new ApiError("Enter an amount above zero.");
  const entry: GoalLog = { id: newId("l"), goalId, userId: me, amount, date, source: "manual", note, createdAt: Date.now() };
  logAndCelebrate(goalId, (db) => ({ ...db, logs: [...db.logs, entry] }));
  pushGoals();
  return entry;
}

/**
 * Set (not add) the amount an automatic source measured for a day, e.g. Screen
 * Time minutes so far today. Replaces that source's earlier reading for the day.
 */
export function setTrackedAmount(goalId: Id, date: string, amount: number, source: GoalLog["source"]) {
  const me = requireUser().id;
  logAndCelebrate(goalId, (db) => {
    const others = db.logs.filter((l) => !(l.goalId === goalId && l.date === date && l.source === source));
    const entry: GoalLog = { id: newId("l"), goalId, userId: me, amount, date, source, createdAt: Date.now() };
    return { ...db, logs: [...others, entry] };
  });
}

export function loadSampleData() {
  const me = requireUser().id;
  const { goals, logs } = sampleGoalsFor(me, me.length * 7919);
  mutate((db) => ({
    ...db,
    goals: [...db.goals.filter((g) => !goals.some((s) => s.id === g.id)), ...goals],
    logs: [...db.logs.filter((l) => !logs.some((s) => s.id === l.id)), ...logs],
  }));
  pushGoals();
}

// ---------- selectors ----------

export function currentUser(db: DB): User | undefined {
  return db.users.find((u) => u.id === db.session.userId);
}

export function permissionsOf(db: DB, userId: Id): Permissions {
  return db.permissions.find((p) => p.userId === userId) ?? defaultPermissions(userId);
}

export function friendsOf(db: DB, userId: Id): User[] {
  const ids = db.connections
    .filter((c) => c.status === "accepted" && (c.fromId === userId || c.toId === userId))
    .map((c) => (c.fromId === userId ? c.toId : c.fromId));
  return db.users.filter((u) => ids.includes(u.id));
}

export function relationship(db: DB, me: Id, other: Id): "friends" | "outgoing" | "incoming" | "none" {
  const c = db.connections.find((x) => (x.fromId === me && x.toId === other) || (x.fromId === other && x.toId === me));
  if (!c) return "none";
  if (c.status === "accepted") return "friends";
  return c.fromId === me ? "outgoing" : "incoming";
}

export function sharingWith(db: DB, me: Id, friendId: Id): SharingPrefs {
  return db.sharing.find((s) => s.ownerId === me && s.friendId === friendId) ?? defaultSharing(me, friendId);
}
