import { useState, type FormEvent } from "react";
import { suggestTime } from "../lib/live";
import type { PlanOption } from "../lib/rows";

/** An option's label without its time. */
const idea = (o: PlanOption) => (o.startsAt ? o.label.split(" · ").slice(0, -1).join(" · ") || o.label : o.label);

/** 2026-12-31T18:00, as a date and time field wants it, in this device's time zone. */
const fieldTime = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

/** Adds one of a plan's ideas at a time that suits me better. */
export function SuggestTime({ options }: { options: PlanOption[] }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Each idea once, however many times it has.
  const ideas = [...new Map(options.map((o) => [idea(o), o.id]).reverse() as [string, number][])].reverse();
  const [optionId, setOptionId] = useState(ideas[0]?.[1] ?? 0);

  if (!open) {
    return <button type="button" className="btn btn-secondary btn-sm self-start" onClick={() => setOpen(true)}>Suggest another time</button>;
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await suggestTime(optionId, new Date(at));
      setAt("");
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="stack-sm" onSubmit={submit}>
      {ideas.length > 1 && (
        <label className="field">
          <span>What</span>
          <select className="input" value={optionId} onChange={(e) => setOptionId(Number(e.target.value))}>
            {ideas.map(([what, id]) => <option key={id} value={id}>{what}</option>)}
          </select>
        </label>
      )}
      <label className="field">
        <span>When, in your time</span>
        <input className="input" type="datetime-local" required value={at} min={fieldTime(new Date())} onChange={(e) => setAt(e.target.value)} />
      </label>
      <p className="small muted">This adds it to the plan with your vote, and sends a message to the chat. We don't check calendars for it.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="row-actions">
        <button className="btn btn-primary btn-sm" disabled={busy || !at}>{busy ? "Adding…" : "Suggest it"}</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(false)}>Close</button>
      </div>
    </form>
  );
}
