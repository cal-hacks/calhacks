import { useState } from "react";
import { sharePlan } from "../lib/live";
import type { Plan } from "../lib/rows";

/** Makes the plan's link, for friends in any chat, on Waggle or not. */
export function SharePlan({ plan }: { plan: Plan }) {
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  if (!url) {
    return (
      <div className="stack-sm">
        <button
          type="button"
          className="btn btn-secondary btn-sm self-start"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setNote(null);
            sharePlan(plan.id)
              .then((token) => setUrl(`${window.location.origin}/plan/${token}`))
              .catch((e) => setNote(e instanceof Error ? e.message : String(e)))
              .finally(() => setBusy(false));
          }}
        >
          {plan.status === "open" ? "Get votes from anyone" : "Share this plan"}
        </button>
        {note && <p className="form-error" role="alert">{note}</p>}
      </div>
    );
  }
  const select = () => setNote("Select the link above to copy it.");
  return (
    <div className="stack-sm">
      <input className="input" readOnly value={url} aria-label="Plan link" onFocus={(e) => e.target.select()} />
      <div className="row-actions wrap">
        {typeof navigator.share === "function" && (
          // Closing the share sheet counts as an error; there's nothing to say about it.
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void navigator.share({ url }).catch(() => {})}>Share</button>
        )}
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => navigator.clipboard?.writeText(url).then(() => setNote("Copied."), select) ?? select()}
        >
          Copy link
        </button>
      </div>
      <p className="small muted">
        Anyone with this link can see this plan{plan.status === "open" ? " and vote with just a name" : ""}, but not your chat. It works for 14 days.
      </p>
      {note && <p className="small muted" role="status">{note}</p>}
    </div>
  );
}
