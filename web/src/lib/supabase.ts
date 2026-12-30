import { createClient } from "@supabase/supabase-js";

// The Supabase project: accounts, the database and live updates. The key here
// is the publishable one: it only lets people do what the database's rules
// allow (supabase/migrations), so it's fine in a browser.

// Default: the local stand-in (supabase/dev) on the machine serving this page,
// so phones opening the Mac's LAN URL reach the Mac rather than themselves.
const URL = import.meta.env.VITE_SUPABASE_URL || `http://${location.hostname}:54321`;
const KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || "sb_publishable_local";

export const supabase = createClient(URL, KEY, { auth: { detectSessionInUrl: false } });

/** Email and password sign-in, for development and tests. People use Google. */
export const EMAIL_LOGIN = import.meta.env.DEV || import.meta.env.VITE_EMAIL_LOGIN === "1";

/** Small values kept on this device. */
export const storage = {
  async get(key: string): Promise<string | null> {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  async set(key: string, value: string) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Private mode: it's just forgotten on reload.
    }
  },
  async remove(key: string) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Storage blocked: nothing saved to forget.
    }
  },
};

/** Runs `cb` whenever the app comes back into view. */
export function onForeground(cb: () => void) {
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && cb());
  window.addEventListener("online", cb);
}
