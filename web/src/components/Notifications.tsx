import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useLive } from "../lib/live";
import { muteChat, setPushPrefs, turnOffPush, turnOnPush, usePush, type PushPrefs } from "../lib/push";
import { storage } from "../lib/supabase";
import { Toggle } from "./Toggle";

const DISMISSED = "waggle.pushPromptDismissed";
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const TYPES: { key: "messages" | "plans" | "wins" | "requests"; label: string; hint: string }[] = [
  { key: "messages", label: "Messages", hint: "A busy chat is bundled into one" },
  { key: "plans", label: "Plans", hint: "New ones, when your vote could decide it, locked in, and the day before" },
  { key: "wins", label: "Friends' wins", hint: "When a friend's agent shares one" },
  { key: "requests", label: "Friend requests", hint: "When someone wants to be friends" },
];

const HOURS = Array.from({ length: 24 }, (_, h) => ({ h, label: new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric" }) }));

function InstallSteps() {
  return (
    <ol className="install-steps">
      <li>Tap Share. In some versions of Safari it's inside the ••• button.</li>
      <li>Choose <strong>Add to Home Screen</strong>.</li>
      <li>Open Waggle from your Home Screen, sign in, and turn on notifications.</li>
    </ol>
  );
}

function TurnOn({ onError, label = "Turn on notifications" }: { onError: (e: string | null) => void; label?: string }) {
  const [busy, setBusy] = useState(false);
  const go = () => {
    setBusy(true);
    onError(null);
    turnOnPush()
      .catch((e) => onError(errorText(e)))
      .finally(() => setBusy(false));
  };
  return <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={go}>{busy ? "Turning on…" : label}</button>;
}

/** Follows a tapped notification to its screen while the app is already open. */
export function useNotificationTaps() {
  const navigate = useNavigate();
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const go = (e: MessageEvent) => {
      if (typeof e.data?.open !== "string") return;
      const url = new URL(e.data.open);
      if (url.origin === location.origin) navigate(url.pathname + url.search);
    };
    navigator.serviceWorker.addEventListener("message", go);
    return () => navigator.serviceWorker.removeEventListener("message", go);
  }, [navigate]);
}

/** Offers notifications once there's a reason to want them: a first plan or win. */
export function PushPrompt() {
  const { phase } = usePush();
  const live = useLive();
  const [dismissed, setDismissed] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void storage.get(DISMISSED).then((v) => setDismissed(v === "1"));
  }, []);

  const worthIt = live.plans.length > 0 || live.allFeed.some((f) => f.kind === "goal_hit");
  if (dismissed || !worthIt || (phase !== "off" && phase !== "install")) return null;
  return (
    <aside className="banner push-prompt" aria-label="Notifications">
      <p><strong>Don't miss the next plan.</strong> Waggle can tell you when there's something to vote on or a friend has a win.</p>
      {phase === "install" && <InstallSteps />}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="row-actions wrap">
        {phase === "off" && <TurnOn onError={setError} />}
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => {
            setDismissed(true);
            void storage.set(DISMISSED, "1");
          }}
        >
          {phase === "install" ? "Got it" : "Not now"}
        </button>
      </div>
    </aside>
  );
}

export function NotificationSettings() {
  const { phase, prefs } = usePush();
  const [error, setError] = useState<string | null>(null);
  const save = (patch: Partial<PushPrefs>) => {
    setError(null);
    setPushPrefs(patch).catch((e) => setError(errorText(e)));
  };
  return (
    <section className="card stack" id="notifications">
      <div>
        <h2 className="card-title">Notifications</h2>
        <p className="muted small">They name the friend or chat, but never show what was said, so your lock screen stays private.</p>
      </div>

      {phase === "install" && (
        <div className="stack-sm">
          <p>On iPhone and iPad, notifications work once Waggle is on your Home Screen:</p>
          <InstallSteps />
        </div>
      )}
      {phase === "unsupported" && <p>This browser can't show notifications. On iPhone they need iOS 16.4 or later.</p>}
      {phase === "blocked" && <p>Notifications are blocked for Waggle. Allow them in your browser or phone settings, then reopen Waggle.</p>}
      {phase === "off" && <div className="row-actions"><TurnOn onError={setError} label="Turn on for this device" /></div>}
      {phase === "on" && (
        <div className="row-actions spread wrap">
          <p>✓ On for this device</p>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => turnOffPush().catch((e) => setError(errorText(e)))}>Turn off here</button>
        </div>
      )}

      {prefs && (
        <>
          <div className="toggle-list">
            {TYPES.map((t) => (
              <Toggle key={t.key} label={t.label} hint={t.hint} checked={prefs[t.key]} onChange={(v) => save({ [t.key]: v })} />
            ))}
            <Toggle label="Quiet hours" hint="Held until they end, then bundled" checked={prefs.quiet} onChange={(v) => save({ quiet: v })} />
          </div>
          {prefs.quiet && (
            <div className="grid-2">
              {([["quietFrom", "Quiet from"], ["quietTo", "Until"]] as const).map(([key, label]) => (
                <label key={key} className="field">
                  <span>{label}</span>
                  <select className="input" value={prefs[key]} onChange={(e) => save({ [key]: Number(e.target.value) })}>
                    {HOURS.map(({ h, label }) => <option key={h} value={h}>{label}</option>)}
                  </select>
                </label>
              ))}
            </div>
          )}
          <p className="muted small">These apply on all your devices. To mute one chat, open it and tap Mute.</p>
        </>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
  );
}

export function MuteButton({ groupId, onError }: { groupId: number; onError: (e: string) => void }) {
  const { prefs, muted } = usePush();
  if (!prefs) return null;
  const on = muted.includes(groupId);
  return (
    <button
      type="button"
      className="btn btn-ghost btn-sm"
      aria-pressed={on}
      onClick={() => muteChat(groupId, !on).catch((e) => onError(errorText(e)))}
    >
      {on ? "🔕 Muted" : "Mute"}
    </button>
  );
}
