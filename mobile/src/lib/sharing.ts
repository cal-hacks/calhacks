import type { FeedItem, FriendGroup, HiddenGoal, SharingRule } from "./rows";
import type { LiveState } from "./live";

// What I share with each friend. The database holds these rules and applies
// them whenever an agent posts or plans (supabase/migrations/*_sharing.sql);
// this file is for showing and choosing them. Agents post to whole chats, so
// the strictest rule among the people in a chat wins.
// Keep this file the same in web/ and mobile/.

export type ShareCategory = "checkins" | "goals" | "availability" | "places" | "fitness" | "screen_time";
export type Frequency = SharingRule["frequency"];
export type SharingPrefs = Pick<SharingRule, "frequency" | "shares">;

export const SHARE_CATEGORIES: {
  key: ShareCategory;
  label: string;
  icon: string;
  hint: string;
  /** The source it comes from, and whether that has to be shared as highlights. */
  source?: string;
  highlights?: boolean;
}[] = [
  { key: "checkins", label: "Check-ins", icon: "💬", hint: "Things you tell your agent, like “ran my first 10K”" },
  { key: "goals", label: "Goals", icon: "🏆", hint: "Wins, and progress on goals you've marked shareable" },
  { key: "availability", label: "Free time", icon: "🗓️", hint: "Used to suggest times, never event details", source: "calendar" },
  { key: "places", label: "Places", icon: "📍", hint: "Unusual spots from photos you add", source: "photos", highlights: true },
  { key: "fitness", label: "Fitness", icon: "🏃", hint: "Workouts and big step days", source: "health", highlights: true },
  { key: "screen_time", label: "Screen time", icon: "📱", hint: "Only wins, unless you allow roasts", source: "screen_time", highlights: true },
];

export const FREQUENCIES: { key: Frequency; label: string; hint: string }[] = [
  { key: "now", label: "Right away", hint: "As it happens: goal wins, plus up to one other update a day" },
  { key: "weekly", label: "Weekly recap", hint: "One roundup on Sunday evening" },
  { key: "paused", label: "Paused", hint: "Nothing is shared, and they aren't told" },
];

/** What a friend gets until I choose; the same as the database's defaults. */
const DEFAULTS: SharingPrefs = { frequency: "now", shares: ["checkins", "goals", "availability"] };

export const PRESETS: ({ key: string; label: string } & SharingPrefs)[] = [
  { key: "close", label: "Close friend", frequency: "now", shares: SHARE_CATEGORIES.map((c) => c.key) },
  { key: "friend", label: "Friend", ...DEFAULTS },
  { key: "acquaintance", label: "Acquaintance", frequency: "weekly", shares: ["goals"] },
];

const sameShares = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** The preset these choices match, if any. */
export const presetOf = (p: SharingPrefs) =>
  PRESETS.find((x) => x.frequency === p.frequency && sameShares(x.shares, p.shares))?.key;

export function sharingWith(live: Pick<LiveState, "sharing">, friendId: number): SharingRule {
  return live.sharing.find((r) => r.friendId === friendId) ?? { friendId, ...DEFAULTS };
}

export const isGoalHidden = (hidden: HiddenGoal[], goalId: number, friendId: number) =>
  hidden.some((h) => h.goalId === goalId && h.friendId === friendId);

/** One line for the friends list. */
export function sharingSummary(p: SharingPrefs): string {
  if (p.frequency === "paused") return "Paused: nothing is shared";
  const on = SHARE_CATEGORIES.filter((c) => p.shares.includes(c.key)).map((c) => c.label);
  return `${FREQUENCIES.find((f) => f.key === p.frequency)!.label} · ${on.length ? on.join(", ") : "nothing selected"}`;
}

export interface ChatView {
  group: FriendGroup;
  /** Never "paused": then `sees` is empty. */
  frequency: Frequency;
  sees: string[];
}

export interface FriendView {
  /** Each chat we share, and what my agent may bring to it. */
  chats: ChatView[];
  /** Allowed for them, but the source isn't connected or isn't shared as highlights. */
  notConnected: string[];
  /** The latest agent posts about me that they can read. */
  recent: FeedItem[];
}

/** "What Maya sees": the rules as the database applies them, chat by chat. */
export function whatTheySee(live: LiveState, friendId: number): FriendView {
  const me = live.me?.id;
  const sourceReady = (c: (typeof SHARE_CATEGORIES)[number]) => {
    if (!c.source) return true;
    const level = live.myConsent.find((x) => x.source === c.source)?.shareLevel ?? "off";
    return c.highlights ? level === "highlights" : level !== "off";
  };
  const chatIds = new Set(live.members.filter((m) => m.friendId === friendId).map((m) => m.groupId));
  const chats = live.groups
    .filter((g) => chatIds.has(g.id))
    .sort((a, b) => Number(b.isDirect) - Number(a.isDirect) || a.id - b.id)
    .map((group): ChatView => {
      const others = live.members.filter((m) => m.groupId === group.id && m.friendId !== me).map((m) => m.friendId);
      const rules = others.map((id) => sharingWith(live, id));
      const goals = live.goals.filter((g) => !others.some((id) => isGoalHidden(live.hiddenGoals, g.id, id)));
      const sees = rules.some((r) => r.frequency === "paused")
        ? []
        : SHARE_CATEGORIES.filter((c) => rules.every((r) => r.shares.includes(c.key)) && sourceReady(c)).flatMap((c) => {
            if (c.key !== "goals" || goals.length === live.goals.length) return [c.label];
            return goals.length ? [`Goals (${goals.map((g) => g.description).join(", ")})`] : [];
          });
      return { group, frequency: rules.some((r) => r.frequency === "weekly") ? "weekly" : "now", sees };
    });
  const rule = sharingWith(live, friendId);
  return {
    chats,
    notConnected:
      rule.frequency === "paused" ? [] : SHARE_CATEGORIES.filter((c) => rule.shares.includes(c.key) && !sourceReady(c)).map((c) => c.label),
    recent: live.allFeed.filter((f) => f.createdBy === "agent" && f.friendId === me && chatIds.has(f.groupId)).slice(-3).reverse(),
  };
}

// ---------- choices saved on this device by older versions ----------

export interface OldSharing {
  ownerId: string;
  friendId: string;
  frequency: "realtime" | "daily" | "weekly" | "monthly" | "paused";
  categories: Record<string, boolean>;
  goals: Record<string, boolean>;
}

export function fromOldSharing(old: OldSharing): SharingPrefs {
  const c = old.categories;
  const on: Record<ShareCategory, boolean> = {
    checkins: c.checkins,
    goals: c.goals,
    availability: c.availability,
    places: c.places && c.photos, // places come from photos
    fitness: c.fitness,
    screen_time: c.screenTime,
  };
  return {
    frequency: old.frequency === "paused" ? "paused" : old.frequency === "weekly" || old.frequency === "monthly" ? "weekly" : "now",
    shares: SHARE_CATEGORIES.map((x) => x.key).filter((k) => on[k]),
  };
}
