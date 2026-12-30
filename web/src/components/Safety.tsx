import { useEffect, useState, type FormEvent } from "react";
import { blockPerson, firstName, myBlocks, reportPerson, unblockPerson, useLive, type BlockedPerson } from "../lib/live";
import { APP_NAME } from "../lib/meta";
import type { FeedItem } from "../lib/rows";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const REASONS = [
  { key: "harassment", label: "Bullying or harassment" },
  { key: "spam", label: "Spam or a scam" },
  { key: "inappropriate", label: "Inappropriate content" },
  { key: "impersonation", label: "Pretending to be someone else" },
  { key: "safety", label: "Someone may be in danger" },
  { key: "other", label: "Something else" },
];

/** Block or report someone, optionally about one of their messages. */
export function SafetyButton({ person, about, label = "Block or report" }: { person: { id: number; name: string }; about?: FeedItem; label?: string }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = firstName(person.name);
  const thing = about?.photo ? "photo" : "message";

  const run = async (job: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await job();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const report = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await reportPerson(person.id, reason, note.trim(), about?.id);
      setSent(true);
    });
  };
  const block = () => {
    if (!confirm(`Block ${person.name}? You'll stop being friends, your 1:1 chat is deleted, and you won't see what they write or the photos they send in groups. They aren't told.`)) return;
    void run(() => blockPerson(person.id));
  };

  if (!open) {
    return (
      <button type="button" className="btn btn-ghost btn-sm" aria-label={`Block or report ${person.name}`} onClick={() => setOpen(true)}>
        {label}
      </button>
    );
  }
  return (
    <div className="safety stack-sm">
      {sent ? (
        <p className="small" role="status">Thanks, your report was sent. {first} isn't told. You can also block them.</p>
      ) : (
        <form className="stack-sm" onSubmit={report}>
          <label className="field">
            <span>{about ? `Report this ${thing}` : `Report ${first}`}</span>
            <select className="input" value={reason} onChange={(e) => setReason(e.target.value)}>
              <option value="">Pick a reason</option>
              {REASONS.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
            </select>
          </label>
          <textarea className="input" rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Anything else we should know (optional)" aria-label="Details" />
          <p className="small muted">
            Goes to the people who run {APP_NAME}{about ? `, with a copy of the ${thing}` : ""}. If anyone is in danger, call your local emergency number.
          </p>
          <button className="btn btn-secondary btn-sm self-start" disabled={busy || !reason}>Send report</button>
        </form>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="row-actions wrap">
        <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={block}>Block {first}</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(false)}>Close</button>
      </div>
    </div>
  );
}

/** Everyone I blocked, in Profile. Nothing shows if that's nobody. */
export function BlockedPeople() {
  const ready = useLive().status === "ready";
  const [people, setPeople] = useState<BlockedPerson[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!ready) return;
    let current = true;
    myBlocks().then(
      (p) => current && setPeople(p),
      (e) => current && setError(errorText(e)),
    );
    return () => {
      current = false;
    };
  }, [ready]);

  if (people.length === 0 && !error) return null;
  return (
    <section className="card stack">
      <h2 className="card-title">Blocked people</h2>
      <ul className="people">
        {people.map((p) => (
          <li key={p.id} className="person">
            <span className="person-text">
              <strong>{p.avatar} {p.name}</strong>
              <small className="muted">@{p.username}</small>
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setError(null);
                unblockPerson(p.id).then(
                  () => setPeople((all) => all.filter((x) => x.id !== p.id)),
                  (e) => setError(errorText(e)),
                );
              }}
            >
              Unblock
            </button>
          </li>
        ))}
      </ul>
      <p className="muted small">Unblocking doesn't make you friends again.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
  );
}
