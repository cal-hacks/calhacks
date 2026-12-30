import type { OldSharing } from "./sharing";

export type Id = string;

export type AuthProvider = "password" | "google" | "apple";

export interface Avatar {
  emoji: string;
  color: string;
  imageDataUrl?: string;
}

export interface User {
  id: Id;
  username: string;
  email?: string;
  phone?: string;
  authProvider: AuthProvider;
  displayName: string;
  bio: string;
  city: string;
  timezone: string;
  avatar: Avatar;
  /** Which profile fields friends can see. */
  profileVisibility: { city: boolean; bio: boolean; goals: boolean };
  onboarded: boolean;
  /**
   * Set for people mirrored from the live server (other signed-up users): their
   * friend id there. Their `id` is `f_<remoteId>`. They can't log in here.
   */
  remoteId?: string;
  createdAt: number;
}

export type CalendarProvider = "google" | "outlook" | "apple";
export type PermissionState = "granted" | "denied" | "off";
export type ScreenTimeMethod = "apple" | "shortcut" | "screenshot" | "off";

export interface Permissions {
  userId: Id;
  calendars: Record<CalendarProvider, { connected: boolean; account?: string; connectedAt?: number }>;
  /** Calendar accounts found on the device (iOS reads all of them with one permission). */
  calendarAccounts?: { provider: CalendarProvider | "other"; account: string; calendars: number }[];
  location: PermissionState;
  photos: PermissionState;
  screenTime: ScreenTimeMethod;
  contacts: PermissionState;
}

export interface Connection {
  id: Id;
  fromId: Id;
  toId: Id;
  status: "pending" | "accepted";
  createdAt: number;
}

export type GoalPeriod = "daily" | "weekly" | "monthly" | "yearly";
export type GoalCategory = "study" | "fitness" | "wellness" | "social" | "custom";
export type TrackingSource = "location" | "calendar" | "health" | "screenTime" | "manual";
export type GoalDirection = "atLeast" | "atMost";

export interface Goal {
  id: Id;
  userId: Id;
  title: string;
  category: GoalCategory;
  period: GoalPeriod;
  target: number;
  unit: string;
  direction: GoalDirection;
  trackBy: TrackingSource;
  /** For location goals, e.g. "Green Library". */
  place?: string;
  shareWithFriends: boolean;
  archived: boolean;
  createdAt: number;
}

export interface GoalLog {
  id: Id;
  goalId: Id;
  userId: Id;
  amount: number;
  /** Local calendar date, YYYY-MM-DD. */
  date: string;
  source: TrackingSource | "seed";
  note?: string;
  createdAt: number;
}

/** One item in the agent chat as shown in the UI. */
export interface ChatItem {
  id: Id;
  role: "user" | "assistant" | "action" | "error";
  text: string;
  createdAt: number;
}

/**
 * Agent conversation for one user. `api` holds the exact Messages API history
 * (content blocks, including thinking blocks, passed back unchanged), and
 * `items` is the readable transcript derived as the conversation happens.
 */
export interface Chat {
  userId: Id;
  api: { role: "user" | "assistant"; content: unknown[] }[];
  items: ChatItem[];
}

export interface DB {
  users: User[];
  permissions: Permissions[];
  connections: Connection[];
  /** Only from older versions; moved to the server on the next connection (live.ts). */
  sharing?: OldSharing[];
  goals: Goal[];
  logs: GoalLog[];
  /** By user: goals and logs changed here but not saved to their account yet (goalSync.ts). */
  unsaved?: Record<Id, { goals: Id[]; logs: Id[] }>;
  chats?: Chat[];
  session: { userId: Id | null };
  version: number;
}
