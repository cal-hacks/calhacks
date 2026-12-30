import { randomSalt } from "./hash";
import { storage, supabase } from "./supabase";

// One plan, for anyone with its link (/plan/<token>), signed in or not. This
// only calls the two functions the database lets signed-out visitors use.

export interface SharedPlan {
  title: string;
  status: "open" | "confirmed" | "cancelled";
  /** First name of whoever shared the link. */
  from: string;
  /** The plan's chat, if I'm in it. */
  chat: number | null;
  my_option: number | null;
  my_name: string | null;
  /** `detail` is only the price: the rest of it is for the chat. */
  options: { id: number; label: string; detail: string; link: string; map_link: string; starts_at: string | null; votes: number; won: boolean }[];
}

const KEY = "waggle.guest";
let made: string | null = null; // for browsers that block storage

/** This browser's own random key, so its vote can be changed later. */
async function guestKey(): Promise<string> {
  const saved = made ?? (await storage.get(KEY));
  if (saved && /^[0-9a-f]{32}$/.test(saved)) return saved;
  made = randomSalt();
  await storage.set(KEY, made);
  return made;
}

async function call<T>(action: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(action, args);
  if (error) throw new Error(/fetch|network|load failed/i.test(error.message) ? "No connection. Try again in a moment." : error.message);
  return data as T;
}

/** Null if the link doesn't work any more. */
export const seePlan = async (token: string) => call<SharedPlan | null>("shared_plan", { p_token: token, p_guest: await guestKey() });

export const voteAsGuest = async (token: string, name: string, optionId: number) =>
  call<void>("vote_shared_plan", { p_token: token, p_guest: await guestKey(), p_name: name, p_option_id: optionId });
