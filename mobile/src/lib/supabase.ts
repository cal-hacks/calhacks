// supabase-js needs a full URL implementation, which React Native lacks.
import "react-native-url-polyfill/auto";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createClient } from "@supabase/supabase-js";
import { AppState, Platform } from "react-native";
import { devHost } from "./devHost";

// The Supabase project: accounts, the database and live updates. The key here
// is the publishable one: it only lets people do what the database's rules
// allow (supabase/migrations), so it's fine in an app.

// Default: the local stand-in (supabase/dev) on the Mac running Expo's dev
// server, as this device can reach it (see devHost.ts).
export const SUPABASE_URL = process.env.EXPO_PUBLIC_SUPABASE_URL || `http://${devHost()}:54321`;
export const SUPABASE_KEY = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "sb_publishable_local";

export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { storage: AsyncStorage, detectSessionInUrl: false } });

/** Email and password sign-in, for development and tests. People use Google. */
export const EMAIL_LOGIN = __DEV__ || process.env.EXPO_PUBLIC_EMAIL_LOGIN === "1";

/** Small values kept on this device. */
export const storage = {
  get: (key: string) => AsyncStorage.getItem(key),
  set: (key: string, value: string) => AsyncStorage.setItem(key, value),
  remove: (key: string) => AsyncStorage.removeItem(key),
};

/** Runs `cb` whenever the app comes back to the foreground. */
export function onForeground(cb: () => void) {
  AppState.addEventListener("change", (state) => state === "active" && cb());
}

// Timers stop in the background, so refresh sign-ins only while in use.
if (Platform.OS !== "web") {
  void supabase.auth.startAutoRefresh();
  AppState.addEventListener("change", (state) => {
    if (state === "active") void supabase.auth.startAutoRefresh();
    else void supabase.auth.stopAutoRefresh();
  });
}
