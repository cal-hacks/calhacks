import { useSyncExternalStore } from "react";
import { AGENT_URL } from "./agentApi";
import { storage, supabase } from "./supabase";

// Push notifications on this device, and what to be told about. The database
// decides who hears what (supabase/migrations/*_push.sql), the agent service
// sends it, and public/sw.js shows it.

export interface PushPrefs {
  messages: boolean;
  plans: boolean;
  wins: boolean;
  requests: boolean;
  quiet: boolean;
  /** Hours of the day, 0–23, where the person lives. */
  quietFrom: number;
  quietTo: number;
}

/**
 * - `install`: an iPhone or iPad, where only a Home Screen app may notify
 * - `blocked`: they said no in the browser, and only its settings can undo that
 */
export type PushPhase = "loading" | "unsupported" | "install" | "blocked" | "off" | "on";

export interface PushState {
  phase: PushPhase;
  /** Missing until loaded. */
  prefs?: PushPrefs;
  muted: number[];
}

const NOTHING: PushState = { phase: "loading", muted: [] };
let state = NOTHING;
let userId: string | null = null;
const listeners = new Set<() => void>();

function set(patch: Partial<PushState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export function usePush(): PushState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

// Whose notifications this browser gets, if it was turned on here.
const OWNER = "waggle.pushOwner";

const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isInstalled = () => matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;

function phaseNow(on: boolean): PushPhase {
  if (isIOS && !isInstalled()) return "install";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  return on && Notification.permission === "granted" ? "on" : "off";
}

async function rpc<T = void>(action: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await supabase.rpc(action, args);
  if (error) throw new Error(error.message);
  return data as T;
}

/** Loads the signed-in person's choices. Call once they've joined. */
export async function startPush(id: string) {
  if (userId === id) return;
  userId = id;
  const owner = await storage.get(OWNER);
  if (owner && owner !== id) await forgetDevice(); // someone else signed in here before
  if (userId !== id) return;
  set({ ...NOTHING, phase: phaseNow(owner === id) });
  try {
    const { muted, quiet_from, quiet_to, ...rest } = await rpc<
      Omit<PushPrefs, "quietFrom" | "quietTo"> & { quiet_from: number; quiet_to: number; muted: number[] }
    >("notifications");
    if (userId !== id) return;
    set({ prefs: { ...rest, quietFrom: quiet_from, quietTo: quiet_to }, muted });
    // Browsers replace a device's address now and then, so send it every time.
    if (state.phase === "on") await subscribe();
  } catch (e) {
    console.warn("Waggle notifications:", e);
  }
}

function keyBytes(key: string): Uint8Array {
  const text = atob(key.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

async function subscribe() {
  await navigator.serviceWorker.register("/sw.js");
  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    const answer = await fetch(`${AGENT_URL}/push/key`).catch(() => null);
    if (!answer?.ok) throw new Error("Waggle's notifications aren't reachable right now. Try again in a minute.");
    const { key } = (await answer.json()) as { key: string };
    subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
  }
  const { endpoint, keys } = subscription.toJSON();
  await rpc("save_push_device", { p_endpoint: endpoint, p_p256dh: keys?.p256dh, p_auth: keys?.auth });
}

/** Turns notifications on here. Call straight from a tap: browsers insist. */
export async function turnOnPush() {
  const id = userId;
  if (!id) return;
  const answer = await Notification.requestPermission();
  if (answer !== "granted") {
    set({ phase: phaseNow(false) });
    return;
  }
  await subscribe();
  await storage.set(OWNER, id);
  set({ phase: phaseNow(true) });
}

export async function turnOffPush() {
  await forgetDevice();
  set({ phase: phaseNow(false) });
}

/** Stops notifications on this device, e.g. on signing out. Needs the session, so call it first. */
export async function forgetDevice() {
  await storage.remove(OWNER);
  if (!("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager?.getSubscription();
  if (!subscription) return;
  await rpc("remove_push_device", { p_endpoint: subscription.endpoint }).catch(() => {});
  await subscription.unsubscribe();
}

export function stopPush() {
  userId = null;
  set(NOTHING);
}

export async function setPushPrefs(patch: Partial<PushPrefs>) {
  const before = state.prefs;
  if (!before) return;
  const p = { ...before, ...patch };
  set({ prefs: p });
  try {
    await rpc("set_notifications", {
      p_messages: p.messages, p_plans: p.plans, p_wins: p.wins, p_requests: p.requests,
      p_quiet: p.quiet, p_quiet_from: p.quietFrom, p_quiet_to: p.quietTo,
    });
  } catch (e) {
    set({ prefs: before });
    throw e;
  }
}

export async function muteChat(groupId: number, muted: boolean) {
  await rpc("mute_chat", { p_group_id: groupId, p_muted: muted });
  set({ muted: muted ? [...state.muted, groupId] : state.muted.filter((g) => g !== groupId) });
}

/** This chat is open in front of them, so it needs no notification. */
export function sawChat(groupId: number) {
  if (document.visibilityState !== "visible" || !document.hasFocus()) return;
  rpc("saw_chat", { p_group_id: groupId }).catch(() => {});
  if (state.phase !== "on") return;
  navigator.serviceWorker
    .getRegistration()
    .then((r) => r?.getNotifications({ tag: `chat-${groupId}` }))
    .then((shown) => shown?.forEach((n) => n.close()))
    .catch(() => {});
}
