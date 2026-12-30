import { useEffect, useState } from "react";
import { chooseCalendars, googleCalendars, type GoogleCalendar } from "../lib/integrations";
import { Toggle } from "./Toggle";

/** Which of someone's Google calendars make them busy. `onReconnect` starts Google's sign-in again. */
export function CalendarPicker({ onReconnect, onClose }: { onReconnect: () => void; onClose?: () => void }) {
  const [calendars, setCalendars] = useState<GoogleCalendar[] | null>(null);
  const [ask, setAsk] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const show = (status: string) => {
    if (status === "reconnect") setAsk("Waggle needs one more Google permission to see the names of your calendars. Until you reconnect, your main calendar keeps counting as it does now.");
    if (status === "not_connected") setAsk("Google Calendar isn't connected any more. Connect it again to choose.");
  };
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  useEffect(() => {
    let gone = false;
    googleCalendars()
      .then((r) => {
        if (gone) return;
        if (r.status === "ok") setCalendars(r.calendars);
        else show(r.status);
      })
      .catch((e) => !gone && fail(e));
    return () => {
      gone = true;
    };
  }, []);

  const picked = calendars?.filter((c) => c.counts) ?? [];
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const { status } = await chooseCalendars(picked.map((c) => c.id));
      if (status === "ok") setSaved(true);
      else show(status);
    } catch (e) {
      fail(e);
    } finally {
      setSaving(false);
    }
  };

  if (ask) {
    return (
      <div className="stack-sm">
        <p className="small">{ask}</p>
        <div className="perm-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onReconnect}>Reconnect Google Calendar</button>
          {onClose && <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>Not now</button>}
        </div>
      </div>
    );
  }

  return (
    <div className="stack-sm">
      <p className="muted small">When something on these calendars makes you busy, Waggle won't suggest that time.</p>
      {!calendars && !error && <p className="muted small">Getting your calendars…</p>}
      {calendars?.map((c) => (
        <Toggle
          key={c.id}
          label={c.name}
          hint={c.main ? "Your main calendar" : undefined}
          checked={c.counts}
          disabled={saving}
          onChange={(counts) => {
            setSaved(false);
            setCalendars(calendars.map((x) => (x.id === c.id ? { ...x, counts } : x)));
          }}
        />
      ))}
      {error && <p className="form-error small">{error}</p>}
      {calendars && (
        <div className="perm-actions">
          <button type="button" className="btn btn-primary btn-sm" disabled={saving || saved || !picked.length} onClick={save}>
            {saving ? "Saving…" : saved ? "Saved" : "Save"}
          </button>
          {onClose && <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>Close</button>}
          {!picked.length && <span className="muted small">Pick at least one.</span>}
        </div>
      )}
    </div>
  );
}
