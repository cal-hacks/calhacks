import { useEffect, useState } from "react";
import { setBirthday, setReminders, toggleHoliday, useLive } from "../lib/live";
import { MONTHS, daysIn } from "../lib/reminders";
import { Toggle } from "./Toggle";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Your birthday, and which birthdays and holidays you hear about. */
export function ReminderSettings({ onChange }: { onChange?: () => void }) {
  const { reminderSettings: saved, holidays } = useLive();
  const [month, setMonth] = useState(0);
  const [day, setDay] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setMonth(saved?.birthMonth ?? 0);
    setDay(saved?.birthDay ?? 0);
  }, [saved?.birthMonth, saved?.birthDay]);

  if (!saved) return <div className="card muted">Loading…</div>;

  const has = saved.birthMonth !== null;
  const same = month === (saved.birthMonth ?? 0) && day === (saved.birthDay ?? 0);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onChange?.();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card stack">
      <form
        className="stack-sm"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => setBirthday({ month, day }));
        }}
      >
        <h3>🎂 Your birthday</h3>
        <p className="muted small">Friends get a heads-up in the week before, and a reminder on the day. We never ask for the year.</p>
        <div className="row-actions wrap">
          <select
            className="input" style={{ width: "auto" }} aria-label="Month" value={month}
            onChange={(e) => {
              const m = Number(e.target.value);
              setMonth(m);
              if (m && day > daysIn(m)) setDay(0);
            }}
          >
            <option value={0} disabled>Month</option>
            {MONTHS.map((name, i) => <option key={name} value={i + 1}>{name}</option>)}
          </select>
          <select className="input" style={{ width: "auto" }} aria-label="Day" value={day} onChange={(e) => setDay(Number(e.target.value))}>
            <option value={0} disabled>Day</option>
            {Array.from({ length: month ? daysIn(month) : 31 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
          </select>
          <button className="btn btn-primary btn-sm" disabled={busy || !month || !day || same}>{has && same ? "✓ Saved" : "Save birthday"}</button>
          {has && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => run(() => setBirthday(null))}>Remove</button>}
        </div>
      </form>
      <div className="toggle-list">
        <Toggle
          label="Remind me of friends' birthdays"
          hint="Only friends who added theirs."
          checked={saved.birthdays}
          onChange={(birthdays) => void run(() => setReminders({ birthdays }))}
        />
      </div>
      <div className="stack-sm">
        <h3>Holidays to remind me of</h3>
        <p className="muted small">Pick any you'd like to make plans around. Only you can see these.</p>
        <div className="chips">
          {holidays.map((h) => (
            <button key={h.key} type="button" className="chip" aria-pressed={saved.holidays.includes(h.key)} onClick={() => void run(() => toggleHoliday(h.key))}>
              <span aria-hidden>{h.emoji}</span> {h.name}
            </button>
          ))}
        </div>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
  );
}
