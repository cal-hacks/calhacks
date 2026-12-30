import { useEffect, useState } from "react";
import { supabase } from "../lib/supabase";

const CHOICES: { dollars: number | null; label: string }[] = [
  { dollars: null, label: "No limit" },
  { dollars: 0, label: "Free only" },
  ...[15, 30, 60, 100].map((dollars) => ({ dollars, label: `Up to $${dollars}` })),
];

/** The most you want to spend on one hangout. Only you ever see it. */
export function BudgetSettings() {
  // undefined until loaded; null means no limit.
  const [budget, setBudget] = useState<number | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    void supabase.rpc("my_budget").then(({ data, error }) => {
      if (gone) return;
      if (error) setError(`Your budget didn't load: ${error.message}`);
      else setBudget(data as number | null);
    });
    return () => {
      gone = true;
    };
  }, []);

  const choose = async (dollars: number | null) => {
    setBusy(true);
    setError(null);
    const { error } = await supabase.rpc("set_budget", { p_dollars: dollars });
    if (error) setError(`That wasn't saved: ${error.message}`);
    else setBudget(dollars);
    setBusy(false);
  };

  return (
    <section className="card stack-sm">
      <h3>💸 The most I'd spend on a hangout</h3>
      <p className="muted small">
        Per person, for each plan. Friends never see this. If yours is the lowest in a chat, plans quietly fit it, and Waggle doesn't say there was a limit.
      </p>
      <div className="chips">
        {CHOICES.map((c) => (
          <button key={c.label} type="button" className="chip" aria-pressed={budget === c.dollars} disabled={busy || budget === undefined} onClick={() => void choose(c.dollars)}>
            {c.label}
          </button>
        ))}
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
  );
}
