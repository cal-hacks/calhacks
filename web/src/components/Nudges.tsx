import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { answerCheck, chatTitle, directChatWith, firstName, hideNudge, openChat, setNudges, setSettings, useLive, liveFriends } from "../lib/live";
import { fromISODate } from "../lib/dates";
import type { FriendSettings, Nudge } from "../lib/rows";
import { Toggle } from "./Toggle";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const yearOf = (n: Nudge) => (n.day ? fromISODate(n.day).getFullYear() : "");

/** What a nudge says, and the message it offers to start. */
function words(n: Nudge): { emoji: string; title: string; more?: string; button: string; draft: string } {
  const who = firstName(n.label);
  switch (n.kind) {
    case "check_on":
      return { emoji: "💛", title: `${who} might like to hear from you`, more: `${who} picked you to be told when they've been quiet on Waggle.`, button: "Say hi", draft: `Hey ${who}! Thinking of you. How's it going?` };
    case "friendversary":
      return { emoji: "🎉", title: `You and ${who} became friends on Waggle around this day in ${yearOf(n)}`, button: "Say happy friendversary", draft: `Happy friendversary, ${who}! 🎉` };
    case "memory": {
      // Labels read "What · when".
      const what = n.label.split(" · ").slice(0, -1).join(" · ") || n.label;
      return { emoji: "📸", title: `Around this day in ${yearOf(n)}, you all planned: ${what}`, button: "Plan another", draft: `Remember ${what}? Let's plan something again!` };
    }
    default:
      return { emoji: "👋", title: `You and ${who} haven't talked here in a while`, button: "Say hi", draft: `Hey ${who}! It's been a while. How have you been?` };
  }
}

/** Reasons to get in touch with someone. */
export function Nudges() {
  const { nudges } = useLive();
  return nudges.map((n) => (n.kind === "check_me" ? <CheckMeCard key={n.key} n={n} /> : <NudgeCard key={n.key} n={n} />));
}

function NudgeCard({ n }: { n: Nudge }) {
  const live = useLive();
  const navigate = useNavigate();
  const chat = n.groupId ? live.groups.find((g) => g.id === n.groupId) : directChatWith(n.friendId);
  const [error, setError] = useState<string | null>(null);
  if (!chat) return null;
  const w = words(n);
  return (
    <section className="banner" aria-label={w.title}>
      <p>
        <strong><span aria-hidden>{w.emoji}</span> {w.title}{n.kind === "memory" ? ` (${chatTitle(live, chat)})` : ""}</strong>
        {w.more && <>. {w.more}</>}
      </p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="row-actions wrap">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => {
            openChat(chat.id, w.draft);
            navigate("/group");
          }}
        >
          {w.button}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => hideNudge(n.key).catch(() => {})}>Hide</button>
        {n.kind === "quiet" && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNudges({ quiet: false }).catch((e) => setError(errorText(e)))}>Stop these</button>
        )}
      </div>
    </section>
  );
}

/** Check on me: asks before the friends they picked are told. */
function CheckMeCard({ n }: { n: Nudge }) {
  const [error, setError] = useState<string | null>(null);
  const answer = (yes: boolean) => {
    setError(null);
    answerCheck(yes).catch((e) => setError(errorText(e)));
  };
  return (
    <section className="banner" aria-label="Check on me">
      <p>
        <strong><span aria-hidden>💛</span> It's been quiet. Want {n.label} to check in?</strong> They'll only be told that you might like to hear from them.
      </p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="row-actions wrap">
        <button type="button" className="btn btn-primary btn-sm" onClick={() => answer(true)}>Yes, please</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => answer(false)}>No, I'm good</button>
      </div>
    </section>
  );
}

/** Which nudges I get, and who hears when I've been quiet. */
export function NudgeSettings() {
  const live = useLive();
  const [error, setError] = useState<string | null>(null);
  const saved = live.reminderSettings;
  const mine = live.mySettings;
  const friends = liveFriends(live);
  if (!saved) return <div className="card muted">Loading…</div>;

  const run = (job: Promise<unknown>) => {
    setError(null);
    job.catch((e) => setError(errorText(e)));
  };
  // Someone unfriended since can't stay picked: saving them would be refused.
  const picked = (mine?.trustedFriendIds ?? []).filter((id) => friends.some((f) => f.id === id));
  const save = (patch: Partial<FriendSettings>) => run(setSettings({ trustedFriendIds: picked, ...patch }));
  const on = mine?.checkOnMe ?? false;

  return (
    <section className="card stack">
      <div className="toggle-list">
        <Toggle label="Friends I haven't talked to in a while" hint="At most one a week. They aren't told." checked={saved.quiet} onChange={(quiet) => run(setNudges({ quiet }))} />
        <Toggle label="Friendversaries and plans from past years" checked={saved.friendversaries} onChange={(friendversaries) => run(setNudges({ friendversaries }))} />
        <Toggle
          label="Check on me"
          hint="If you haven't posted here for a week, friends you pick are told you might like to hear from them. It never looks at your health, sleep or screen time."
          checked={on}
          onChange={(checkOnMe) => save({ checkOnMe })}
        />
        {on && <Toggle label="Ask me first" hint="Nobody is told unless you say yes." checked={mine?.nudgePreview ?? true} onChange={(nudgePreview) => save({ nudgePreview })} />}
      </div>
      {on && (
        <div className="stack-sm">
          <h3>Who should check on you?</h3>
          <p className="muted small">{friends.length === 0 ? "Add a friend first." : picked.length === 0 ? "Pick one or two friends. Until you do, nobody is told." : "Up to two friends."}</p>
          <div className="chips">
            {friends.map((f) => {
              const chosen = picked.includes(f.id);
              return (
                <button
                  key={f.id}
                  type="button"
                  className="chip"
                  aria-pressed={chosen}
                  disabled={!chosen && picked.length >= 2}
                  onClick={() => save({ trustedFriendIds: chosen ? picked.filter((id) => id !== f.id) : [...picked, f.id] })}
                >
                  {f.avatar} {f.name}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
  );
}
