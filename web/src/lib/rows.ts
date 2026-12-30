// Rows of the Supabase tables (supabase/migrations), as the app uses them:
// camelCase, with times as Dates. An id of 0 means "none".
// Keep this file the same in web/ and mobile/.

export interface Friend {
  id: number;
  username: string;
  name: string;
  city: string;
  timezone: string;
  avatar: string;
  onboarded: boolean;
}

/** Anyone signed up. City and time zone are blank unless we're friends. */
export type Person = Omit<Friend, "onboarded">;

export interface Friendship {
  id: number;
  fromId: number;
  toId: number;
  status: "pending" | "accepted";
  createdAt: Date;
}

export interface FriendGroup {
  id: number;
  name: string;
  isDirect: boolean;
}

export interface Membership {
  id: number;
  groupId: number;
  friendId: number;
}

export interface FeedItem {
  id: number;
  groupId: number;
  /** Who wrote it, or who an agent post is about (0: the whole chat). */
  friendId: number;
  kind: string;
  text: string;
  createdBy: "agent" | "friend";
  replyToId: number;
  createdAt: Date;
  /** The photo's file name in storage, or "". Its caption, if any, is `text`. */
  photo: string;
  photoWidth: number;
  photoHeight: number;
}

export interface Reaction {
  id: number;
  feedItemId: number;
  friendId: number;
  emoji: string;
}

export interface Plan {
  id: number;
  groupId: number;
  title: string;
  status: "open" | "confirmed" | "cancelled";
  confirmedOptionId: number;
  createdAt: Date;
}

export interface PlanOption {
  id: number;
  planId: number;
  label: string;
  detail: string;
  startsAt: Date | null;
  /** A page to book or read more; "" if there isn't one. */
  link: string;
  /** Where it is, for places; "" otherwise. */
  mapLink: string;
  /** The friend who suggested this time; null if an agent did. */
  suggestedBy: number | null;
}

/** Someone who could make an option work. It doesn't count as a vote. */
export interface PlanMaybe {
  planId: number;
  optionId: number;
  friendId: number;
}

/** A locked-in plan that has happened, which I haven't said anything about yet. */
export interface PastPlan {
  planId: number;
  groupId: number;
  label: string;
  startsAt: Date;
}

export interface PlanVote {
  id: number;
  planId: number;
  friendId: number;
  optionId: number;
}

/** A vote from someone without an account, through the plan's link. */
export interface GuestVote {
  id: number;
  planId: number;
  optionId: number;
  name: string;
}

export interface LiveGoal {
  id: number;
  friendId: number;
  description: string;
  target: number;
  progress: number;
  status: "active" | "done";
}

export interface Consent {
  source: string;
  shareLevel: "highlights" | "planning_only" | "off";
}

/** What I share with one friend. No row means the defaults (sharing.ts). */
export interface SharingRule {
  friendId: number;
  frequency: "now" | "weekly" | "paused";
  shares: string[];
}

/** One of my goals that one friend shouldn't hear about. */
export interface HiddenGoal {
  goalId: number;
  friendId: number;
}

export interface FriendSettings {
  roastOk: boolean;
  checkOnMe: boolean;
  trustedFriendIds: number[];
  nudgePreview: boolean;
}

/** A friend's birthday or a holiday I picked, coming up within a week. */
export interface Reminder {
  key: string;
  kind: "birthday" | "holiday";
  /** YYYY-MM-DD */
  day: string;
  daysAway: number;
  /** Whose birthday; 0 for a holiday. */
  friendId: number;
  /** The friend's or the holiday's name. */
  name: string;
  emoji: string;
  /** The date can shift a day by place or moon sighting. */
  approximate: boolean;
}

/** A reason to get in touch (my_nudges in the database). */
export interface Nudge {
  key: string;
  /** memory: a plan from a year or more ago. check_on: a friend who might like to hear from me. check_me: may we tell the friends I picked? */
  kind: "quiet" | "friendversary" | "memory" | "check_on" | "check_me";
  /** 0 if it isn't about one friend. */
  friendId: number;
  /** A memory's chat, or 0. */
  groupId: number;
  /** The friend, the friends to tell, or the plan. */
  label: string;
  /** When the friendship or plan was, YYYY-MM-DD. */
  day: string | null;
}

export interface ReminderSettings {
  birthMonth: number | null;
  birthDay: number | null;
  /** Remind me of friends' birthdays. */
  birthdays: boolean;
  /** Keys of the holidays I picked. */
  holidays: string[];
  /** Friends I haven't talked to in a while. */
  quiet: boolean;
  /** And plans from a year ago. */
  friendversaries: boolean;
}

export interface Holiday {
  key: string;
  name: string;
  emoji: string;
}

export interface AgentEvent {
  id: number;
  kind: string;
  actorFriendId: number;
  targetFriendId: number;
  text: string;
  detail: string;
  createdAt: Date;
}

/** A database row (snake_case, times as text) in the shapes above. */
export function fromRow<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const key = k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    out[key] = k.endsWith("_at") && typeof v === "string" ? new Date(v) : v;
  }
  return out as T;
}
