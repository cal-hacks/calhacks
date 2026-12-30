import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { supabase } from "../lib/supabase";

interface Preferences {
  interests: string;
  dietary: string;
  avoid: string;
  travel_miles: number;
}

const NONE: Preferences = { interests: "", dietary: "", avoid: "", travel_miles: 20 };
const TEXTS: { key: "interests" | "dietary" | "avoid"; label: string; placeholder: string }[] = [
  { key: "interests", label: "Things you like", placeholder: "Live music, board games, hiking" },
  { key: "dietary", label: "Dietary needs", placeholder: "One vegetarian, no peanuts" },
  { key: "avoid", label: "Things to avoid", placeholder: "Loud bars, early mornings" },
];

/** What a chat likes, for better plan ideas. Everyone in the chat can see and change it. */
export function GroupPreferences({ groupId }: { groupId: number }) {
  const [draft, setDraft] = useState<Preferences>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    void supabase.from("group_preferences").select("interests, dietary, avoid, travel_miles").eq("group_id", groupId).maybeSingle()
      .then(({ data, error }) => {
        if (gone) return;
        if (error) setError(`Preferences didn't load: ${error.message}`);
        else setDraft((data as Preferences | null) ?? NONE);
      });
    return () => {
      gone = true;
    };
  }, [groupId]);

  if (!draft) return <section className="card">{error ? <p className="form-error" role="alert">{error}</p> : <p className="muted">Loading…</p>}</section>;

  const change = (patch: Partial<Preferences>) => {
    setDraft({ ...draft, ...patch });
    setSaved(false);
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { error } = await supabase.rpc("set_group_preferences", {
      p_group_id: groupId, p_interests: draft.interests, p_dietary: draft.dietary, p_avoid: draft.avoid, p_travel_miles: draft.travel_miles,
    });
    if (error) setError(`That wasn't saved: ${error.message}`);
    setSaved(!error);
    setBusy(false);
  };

  return (
    <form className="card stack-sm" onSubmit={save}>
      <h3>What should plans fit?</h3>
      <p className="muted small">
        Everyone in this chat can see and change these. Budgets are separate and private: <Link to="/settings">set yours in Profile</Link>.
      </p>
      {TEXTS.map((t) => (
        <label key={t.key} className="field">
          <span>{t.label}</span>
          <input className="input" maxLength={200} disabled={busy} value={draft[t.key]} placeholder={t.placeholder} onChange={(e) => change({ [t.key]: e.target.value })} />
        </label>
      ))}
      <label className="field">
        <span>Suggest meeting in person when you live within</span>
        <select className="input" disabled={busy} value={draft.travel_miles} onChange={(e) => change({ travel_miles: Number(e.target.value) })}>
          {[5, 10, 20, 50].map((m) => <option key={m} value={m}>{m} miles</option>)}
        </select>
      </label>
      <div className="row-actions">
        <button className="btn btn-primary btn-sm" disabled={busy || saved}>{saved ? "✓ Saved" : "Save"}</button>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
    </form>
  );
}
