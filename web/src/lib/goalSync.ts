import type { DB, Goal, GoalLog, Id } from "./types";
import { getDB, mutate } from "./db";
import { today } from "./dates";
import { supabase } from "./supabase";

// Goals and their history are saved to the person's account (sync_goals in
// supabase/migrations). The copy in db.ts is what screens read, so everything
// works offline: changes are noted in db.unsaved and sent when we can.
//
// A device that has never synced has no entry in db.unsaved. Its first sync
// carries over all the goals it kept to itself until then.
// Keep this file the same in web/ and mobile/.

/** Notes goals and logs that were just added, changed or removed. */
export function touch(db: DB, userId: Id, goals: Id[], logs: Id[] = []): DB {
  const before = db.unsaved?.[userId];
  if (!before) return db; // the first sync sends everything
  const add = (a: Id[], b: Id[]) => [...new Set([...a, ...b])];
  return { ...db, unsaved: { ...db.unsaved, [userId]: { goals: add(before.goals, goals), logs: add(before.logs, logs) } } };
}

/** Whether everything on this device is in the person's account. */
export function goalsSaved(db: DB, userId: Id): boolean {
  const left = db.unsaved?.[userId];
  return !!left && left.goals.length + left.logs.length === 0;
}

interface Answer {
  goals: Omit<Goal, "userId">[];
  logs: Omit<GoalLog, "userId">[];
  /** Goals that turned out to be ones already saved: old id → saved id. */
  merged: Record<Id, Id>;
}

type Item = Goal | GoalLog;

/** An item's content as text, whatever order its fields are in. */
const content = (x: Item) => JSON.stringify(Object.entries(x).filter(([, v]) => v !== undefined && v !== "").sort(([a], [b]) => (a < b ? -1 : 1)));
const byId = <T extends Item>(items: T[], userId: Id) => new Map(items.filter((x) => x.userId === userId).map((x) => [x.id, x]));

/** The items to send, and what each looked like (null: deleted). */
function pack<T extends Item>(items: Map<Id, T>, ids: Id[]) {
  const sent = new Map(ids.map((id) => [id, items.has(id) ? content(items.get(id)!) : null]));
  return { sent, save: ids.flatMap((id) => items.get(id) ?? []), gone: ids.filter((id) => !items.has(id)) };
}

/** Which of `ids` changed again after they were sent. */
const changedSince = <T extends Item>(sent: Map<Id, string | null>, items: Map<Id, T>, ids: Iterable<Id>) =>
  [...new Set(ids)].filter((id) => !sent.has(id) || sent.get(id) !== (items.has(id) ? content(items.get(id)!) : null));

const byAge = (a: Item, b: Item) => a.createdAt - b.createdAt;

/** Sends what's new on this device and takes in what's new elsewhere. */
export async function exchangeGoals(userId: Id): Promise<void> {
  const start = getDB();
  const unsaved = start.unsaved?.[userId];
  const first = !unsaved;
  const myGoals = byId(start.goals, userId);
  const myLogs = byId(start.logs, userId);
  const goals = pack(myGoals, unsaved?.goals ?? [...myGoals.keys()]);
  const logs = pack(myLogs, unsaved?.logs ?? [...myLogs.keys()]);

  const { data, error } = await supabase.rpc("sync_goals", {
    p_today: today(),
    p_first: first,
    p_goals: goals.save,
    p_logs: logs.save,
    p_gone_goals: goals.gone,
    p_gone_logs: logs.gone,
  });
  if (error) throw new Error(error.message);
  const answer = data as Answer;

  const db = getDB();
  if (!db.users.some((u) => u.id === userId)) return; // account deleted meanwhile
  // Whatever changed here while we waited is newer than the answer.
  const goalsNow = byId(db.goals, userId);
  const logsNow = byId(db.logs, userId);
  const newerGoals = changedSince(goals.sent, goalsNow, first ? [...goals.sent.keys(), ...goalsNow.keys()] : (db.unsaved?.[userId]?.goals ?? []))
    .filter((id) => !answer.merged[id]);
  const newerLogs = changedSince(logs.sent, logsNow, first ? [...logs.sent.keys(), ...logsNow.keys()] : (db.unsaved?.[userId]?.logs ?? []));

  const nextGoals = [
    ...answer.goals.filter((g) => !newerGoals.includes(g.id)).map((g) => ({ ...g, userId })),
    ...newerGoals.flatMap((id) => goalsNow.get(id) ?? []),
  ].sort(byAge);
  const kept = new Set(nextGoals.map((g) => g.id));
  const skip = new Set(newerLogs);
  const nextLogs = [
    ...answer.logs.filter((l) => !skip.has(l.id)).map((l) => ({ ...l, userId })),
    ...newerLogs.flatMap((id) => logsNow.get(id) ?? []).map((l) => ({ ...l, goalId: answer.merged[l.goalId] ?? l.goalId })),
  ]
    .filter((l) => kept.has(l.goalId))
    .sort(byAge);

  // Skip the write (and redrawing) when nothing changed.
  const same = (a: Map<Id, Item>, b: Item[]) => a.size === b.length && b.every((x) => a.has(x.id) && content(a.get(x.id)!) === content(x));
  const left = { goals: newerGoals, logs: newerLogs };
  if (JSON.stringify(db.unsaved?.[userId]) === JSON.stringify(left) && same(goalsNow, nextGoals) && same(logsNow, nextLogs)) return;
  mutate((d) => ({
    ...d,
    goals: [...d.goals.filter((g) => g.userId !== userId), ...nextGoals],
    logs: [...d.logs.filter((l) => l.userId !== userId), ...nextLogs],
    unsaved: { ...d.unsaved, [userId]: left },
  }));
}
