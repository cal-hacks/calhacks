import type { Goal, GoalLog, Id, Permissions, SharingPrefs } from "./types";
import { addDays, toISODate } from "./dates";

export function defaultPermissions(userId: Id): Permissions {
  return {
    userId,
    calendars: {
      google: { connected: false },
      outlook: { connected: false },
      apple: { connected: false },
    },
    location: "off",
    photos: "off",
    screenTime: "off",
    contacts: "off",
  };
}

/** Conservative defaults: wins and availability only, nothing sensitive. */
export function defaultSharing(ownerId: Id, friendId: Id): SharingPrefs {
  return {
    ownerId,
    friendId,
    frequency: "daily",
    categories: {
      photos: false,
      places: false,
      availability: true,
      fitness: false,
      sleep: false,
      screenTime: false,
      checkins: true,
      goals: true,
    },
    goals: {},
    roastOk: false,
  };
}

// Deterministic PRNG so seeded history is stable across reloads/resets.
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Sample goal history for a user: ~120 days of logs. Used by "Load sample data". */
export function sampleGoalsFor(userId: Id, seed = 42): { goals: Goal[]; logs: GoalLog[] } {
  const rand = mulberry32(seed);
  const created = addDays(new Date(), -120).getTime();
  const g = (id: string, p: Omit<Goal, "id" | "userId" | "archived" | "createdAt">): Goal => ({
    id: `${userId}_${id}`,
    userId,
    archived: false,
    createdAt: created,
    ...p,
  });

  const goals: Goal[] = [
    g("library", { title: "Study at the library", category: "study", period: "daily", target: 90, unit: "minutes", direction: "atLeast", trackBy: "location", place: "Green Library", shareWithFriends: true }),
    g("psets", { title: "Finish problem sets", category: "study", period: "weekly", target: 4, unit: "times", direction: "atLeast", trackBy: "manual", shareWithFriends: false }),
    g("run", { title: "Go for a run", category: "fitness", period: "weekly", target: 3, unit: "times", direction: "atLeast", trackBy: "manual", shareWithFriends: true }),
    g("screen", { title: "Keep screen time under 3h", category: "wellness", period: "daily", target: 180, unit: "minutes", direction: "atMost", trackBy: "screenTime", shareWithFriends: true }),
    g("call", { title: "Call a friend", category: "social", period: "monthly", target: 4, unit: "times", direction: "atLeast", trackBy: "manual", shareWithFriends: true }),
    g("books", { title: "Read 24 books", category: "custom", period: "yearly", target: 24, unit: "books", direction: "atLeast", trackBy: "manual", shareWithFriends: false }),
  ];

  const logs: GoalLog[] = [];
  let n = 0;
  const log = (goalId: string, date: Date, amount: number, source: GoalLog["source"]) =>
    logs.push({ id: `${userId}_seedlog_${n++}`, goalId: `${userId}_${goalId}`, userId, amount, date: toISODate(date), source, createdAt: date.getTime() });

  const now = new Date();
  for (let i = 119; i >= 0; i--) {
    const d = addDays(now, -i);
    const weekend = d.getDay() === 0 || d.getDay() === 6;
    // Habit gets better over time: later days hit more often.
    const momentum = 0.55 + 0.35 * ((119 - i) / 119);
    if (rand() < (weekend ? momentum * 0.5 : momentum)) log("library", d, Math.round(40 + rand() * 110), "seed");
    if (!weekend && rand() < 0.6) log("psets", d, 1, "seed");
    if (rand() < 0.42) log("run", d, 1, "seed");
    log("screen", d, Math.round(120 + rand() * 120 - momentum * 30), "seed");
    if (rand() < 0.17) log("call", d, 1, "seed");
    if (rand() < 0.07) log("books", d, 1, "seed");
  }
  return { goals, logs };
}
