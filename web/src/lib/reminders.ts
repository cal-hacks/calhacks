// Words for birthday and holiday reminders, and the message each one offers to
// start. The database decides what's due (my_reminders in supabase/migrations).
// Keep this file the same in web/ and mobile/.
import { fromISODate } from "./dates";
import { chatMembers, directChatWith, firstName, type LiveState } from "./live";
import type { FriendGroup, Reminder } from "./rows";

export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Days in a month, counting February 29. */
export const daysIn = (month: number) => new Date(2000, month, 0).getDate();

/** "today", "tomorrow" or "Friday, Jan 8". */
function when(r: Reminder): string {
  if (r.daysAway === 0) return "today";
  if (r.daysAway === 1) return "tomorrow";
  return fromISODate(r.day).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });
}

/** "Maya's birthday is tomorrow" */
export function reminderTitle(r: Reminder): string {
  const what = r.kind === "birthday" ? `${firstName(r.name)}'s birthday` : r.name;
  return `${what} is ${r.approximate ? "around " : ""}${when(r)}`;
}

/** Chats a plan could start in, likeliest first. */
export function chatsToPlanIn(live: LiveState, r: Reminder): FriendGroup[] {
  const groups = live.groups.filter((g) => !g.isDirect && chatMembers(live, g.id).length > 0);
  if (r.kind === "holiday") {
    return [...groups, ...live.groups.filter((g) => g.isDirect && chatMembers(live, g.id).length > 0)];
  }
  const direct = directChatWith(r.friendId);
  const withThem = (g: FriendGroup) => chatMembers(live, g.id).some((f) => f.id === r.friendId);
  // Groups they aren't in come last: good for a surprise.
  return [...(direct ? [direct] : []), ...groups.filter(withThem), ...groups.filter((g) => !withThem(g))];
}

/** "plan something" is what makes the agents suggest times (CATCH_UP in agent_service/watcher.py). */
export function planMessage(r: Reminder, chat: FriendGroup): string {
  const what = r.kind === "birthday" && chat.isDirect ? `Your birthday is ${when(r)}` : reminderTitle(r);
  return `${what}! Let's plan something ${r.emoji}`;
}

export const birthdayMessage = (r: Reminder) => `Happy birthday, ${firstName(r.name)}! 🎂`;
