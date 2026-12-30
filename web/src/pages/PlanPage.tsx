import { useCallback, useEffect, useState } from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import { AddToCalendar } from "../components/AddToCalendar";
import { PlanLinks } from "../components/PlanLinks";
import { BeeLogo } from "../components/ui";
import { eventFor } from "../lib/calendar";
import { APP_NAME } from "../lib/meta";
import { seePlan, voteAsGuest, type SharedPlan } from "../lib/planPage";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** /plan/<token>: see one plan and vote with just a name. */
export function PlanPage() {
  const { token = "" } = useParams();
  const [plan, setPlan] = useState<SharedPlan | null>();
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const p = await seePlan(token);
      setPlan(p);
      setError(null);
      return p;
    } catch (e) {
      setError(errorText(e));
    }
  }, [token]);
  useEffect(() => {
    void load().then((p) => {
      setName(p?.my_name ?? "");
      setPicked(p?.my_option ?? null);
    });
    const refresh = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [load]);

  if (plan?.chat) return <Navigate to={`/group?chat=${plan.chat}`} replace />;

  const vote = async () => {
    if (picked === null) return;
    setBusy(true);
    setError(null);
    try {
      await voteAsGuest(token, name.trim(), picked);
      setSaved(true);
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const won = plan?.options.find((o) => o.won);
  const event = won?.starts_at
    ? eventFor({ uid: token, label: won.label, detail: won.detail, start: new Date(won.starts_at), link: window.location.href })
    : null;
  const open = plan?.status === "open";
  const changed = picked !== plan?.my_option || name.trim() !== plan?.my_name;

  return (
    <main className="onboarding plan-page">
      <div className="brand"><BeeLogo size={40} /> {APP_NAME}</div>
      {plan === undefined && !error && <p className="muted">Loading the plan…</p>}
      {plan === null && (
        <div className="card empty">
          <h1>This link no longer works</h1>
          <p>Ask your friend to share the plan again.</p>
        </div>
      )}
      {plan && (
        <>
          <header className="page-head">
            <h1>{plan.title}</h1>
            <p className="muted">
              {open && `${plan.from} wants to know what works for you. Pick one. You don't need an account.`}
              {plan.status === "confirmed" && "It's a plan!"}
              {plan.status === "cancelled" && "This plan was called off."}
            </p>
          </header>
          <div className="plan-card" role="group" aria-label="Options">
            {plan.options.map((o) => (
              <div key={o.id} className="plan-choice">
                <button
                  type="button"
                  className={`plan-option ${picked === o.id && open ? "voted" : ""} ${o.won ? "picked" : ""}`}
                  aria-pressed={picked === o.id}
                  disabled={!open}
                  onClick={() => {
                    setPicked(o.id);
                    setSaved(false);
                  }}
                >
                  <span className="plan-label">{o.label}</span>
                  {o.detail && <span className="small muted">{o.detail}</span>}
                  <span className="plan-voters small muted">{o.votes === 1 ? "1 vote" : `${o.votes} votes`}</span>
                </button>
                {plan.status !== "cancelled" && <PlanLinks label={o.label} link={o.link} mapLink={o.map_link} />}
              </div>
            ))}
          </div>
          {open && (
            <form
              className="stack-sm"
              onSubmit={(e) => {
                e.preventDefault();
                void vote();
              }}
            >
              <label className="field">
                <span>Your name</span>
                <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} autoComplete="given-name" placeholder="So your friends know who voted" />
              </label>
              <button className="btn btn-primary self-start" disabled={busy || picked === null || !name.trim() || !changed}>
                {busy ? "Saving…" : plan.my_option ? "Change my vote" : "Vote"}
              </button>
              {saved && !changed && <p className="small" role="status">Your vote is in. You can come back to this link to change it.</p>}
            </form>
          )}
          {event && <AddToCalendar event={event} />}
        </>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <aside className="privacy-note">
        <strong>{APP_NAME} helps friends who moved apart keep up,</strong> and turns "we should catch up" into a plan.{" "}
        <Link to="/">Get {APP_NAME}</Link>
      </aside>
    </main>
  );
}
