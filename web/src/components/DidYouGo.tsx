import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { answerPlan, chatTitle, openChat, useLive } from "../lib/live";
import type { PastPlan } from "../lib/rows";

/** Asks about the latest plan that happened, then offers to start the next one. */
export function DidYouGo() {
  const live = useLive();
  const navigate = useNavigate();
  const [answered, setAnswered] = useState<{ plan: PastPlan; went: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const plan = answered?.plan ?? live.pastPlans[0];
  const group = plan && live.groups.find((g) => g.id === plan.groupId);
  if (!plan || !group) return null;

  const answer = (went: boolean | null) => {
    setError(null);
    if (went !== null) setAnswered({ plan, went });
    answerPlan(plan.planId, went).catch((e) => {
      setAnswered(null);
      setError(`That didn't save (${e instanceof Error ? e.message : String(e)}). Try again.`);
    });
  };
  // Labels read "What · when".
  const what = plan.label.split(" · ").slice(0, -1).join(" · ") || plan.label;
  const when = plan.startsAt.toLocaleDateString(undefined, { weekday: "long" });

  const open = (draft?: string) => {
    setAnswered(null);
    openChat(group.id, draft);
    navigate("/group");
  };

  if (answered) {
    const draft = answered.went ? "That was fun! When can we catch up again?" : "Sorry I missed it! Can we find another time to catch up?";
    return (
      <section className="banner" aria-label="Plan the next one">
        <strong>{answered.went ? "Love it! 🎉 Got photos to share, or want to plan the next one?" : "No worries. Want to find another time?"}</strong>
        <div className="row-actions wrap">
          {answered.went && <button type="button" className="btn btn-primary btn-sm" onClick={() => open()}>Share photos</button>}
          <button type="button" className={`btn btn-sm ${answered.went ? "btn-secondary" : "btn-primary"}`} onClick={() => open(draft)}>
            Write to {chatTitle(live, group)}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAnswered(null)}>Not now</button>
        </div>
      </section>
    );
  }
  return (
    <section className="banner" aria-label="Did you go?">
      <p><strong>Did you go? {what}</strong> on {when} with {chatTitle(live, group)}. Your friends won't see your answer.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="row-actions wrap">
        <button type="button" className="btn btn-primary btn-sm" onClick={() => answer(true)}>Yes</button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => answer(false)}>No</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => answer(null)}>Skip</button>
      </div>
    </section>
  );
}
