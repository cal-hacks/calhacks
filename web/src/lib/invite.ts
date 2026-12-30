import { createInvite } from "./live";
import { APP_NAME } from "./meta";

// Invite links look like /join/<token>. Opening one may mean signing up first,
// so the token waits on this device until the person can answer it.

const KEY = "waggle.invite";
let waiting: string | null = null; // for browsers that block storage

export function keepInvite(token: string) {
  waiting = token;
  try {
    localStorage.setItem(KEY, token);
  } catch {
    // Kept in memory; it's just forgotten on reload.
  }
}

export function waitingInvite(): string | null {
  try {
    return localStorage.getItem(KEY) ?? waiting;
  } catch {
    return waiting;
  }
}

export function dropInvite() {
  waiting = null;
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Storage blocked: nothing saved to forget.
  }
}

export interface InviteLink {
  url: string;
  text: string;
}

/** My link, for a group or (without one) just to be friends. It uses whatever address the app is on. */
export async function inviteLink(group?: { id: number; name: string }): Promise<InviteLink> {
  const token = await createInvite(group?.id);
  return {
    url: `${window.location.origin}/join/${token}`,
    text: group ? `Join ${group.name} on ${APP_NAME} so we actually keep up:` : `Join me on ${APP_NAME} so we actually keep up:`,
  };
}
