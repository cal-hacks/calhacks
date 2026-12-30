import { useSyncExternalStore } from "react";
import type { DB } from "./types";

// What's only on this device: goal history, per-friend sharing choices and
// device permissions, plus a copy of the people and friendships on the server
// (live.ts). Screens read it through useDB() and write through api.ts.

const STORAGE_KEY = "orbit.db";
// Bumped when the shape changes; older data is dropped.
const DB_VERSION = 4;

const emptyDB = (): DB => ({
  users: [],
  permissions: [],
  connections: [],
  sharing: [],
  goals: [],
  logs: [],
  session: { userId: null },
  version: DB_VERSION,
});

type Listener = () => void;
const listeners = new Set<Listener>();

function load(): DB {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as DB;
      if (parsed.version === DB_VERSION) return parsed;
    }
  } catch {
    // Storage blocked or corrupt; start empty.
  }
  return emptyDB();
}

let state: DB = load();

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Quota or private mode: keep working in memory.
  }
}

export function getDB(): DB {
  return state;
}

/** Apply an immutable update and notify subscribers. */
export function mutate(fn: (db: DB) => DB) {
  state = fn(state);
  persist();
  listeners.forEach((l) => l());
}

function subscribe(l: Listener) {
  listeners.add(l);
  return () => listeners.delete(l);
}

// Keep tabs in sync so two windows behave like two live clients.
window.addEventListener("storage", (e) => {
  if (e.key !== STORAGE_KEY || !e.newValue) return;
  try {
    state = JSON.parse(e.newValue) as DB;
    listeners.forEach((l) => l());
  } catch {
    // Ignore partial writes from the other tab.
  }
});

export function useDB(): DB {
  return useSyncExternalStore(subscribe, getDB);
}

export function newId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
}
