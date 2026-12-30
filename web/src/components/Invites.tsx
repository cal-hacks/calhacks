import { useEffect, useState } from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import { acceptInvite, firstName, openChat, seeInvite, stopInvites, useLive, type Invite } from "../lib/live";
import { dropInvite, inviteLink, keepInvite, waitingInvite, type InviteLink } from "../lib/invite";
import { APP_NAME } from "../lib/meta";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** /join/<token>: keeps the invite, then goes wherever this person needs to be first. */
export function JoinPage() {
  const { token = "" } = useParams();
  const ok = /^[0-9a-f]{32}$/.test(token);
  if (ok) keepInvite(token);
  // The route guards send people who aren't signed in or set up yet to do that.
  return <Navigate to="/friends" replace />;
}

/** Makes a link, then offers to share or copy it. */
export function InviteButton({ group }: { group?: { id: number; name: string } }) {
  const [link, setLink] = useState<InviteLink | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = (job: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    setNote(null);
    job()
      .catch((e) => setError(errorText(e)))
      .finally(() => setBusy(false));
  };

  if (!link) {
    return (
      <div className="stack-sm">
        <button type="button" className="btn btn-primary btn-sm self-start" disabled={busy} onClick={() => run(async () => setLink(await inviteLink(group)))}>
          {busy ? "Making a link…" : "Invite with a link"}
        </button>
        {note && <p className="small muted" role="status">{note}</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
    );
  }
  return (
    <div className="stack-sm">
      <input className="input" readOnly value={link.url} aria-label="Invite link" onFocus={(e) => e.target.select()} />
      <div className="row-actions wrap">
        {typeof navigator.share === "function" && (
          // Closing the share sheet counts as an error; there's nothing to say about it.
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void navigator.share(link).catch(() => {})}>Share</button>
        )}
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() =>
            navigator.clipboard?.writeText(link.url).then(
              () => setNote("Copied."),
              () => setNote("Select the link above to copy it."),
            ) ?? setNote("Select the link above to copy it.")
          }
        >
          Copy link
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={() => {
            if (!confirm("Turn off every invite link you've shared? People who already joined stay.")) return;
            run(async () => {
              await stopInvites();
              setLink(null);
              setNote("Your links are off.");
            });
          }}
        >
          Turn off my links
        </button>
      </div>
      <p className="small muted">
        Anyone with this link can become your friend{group ? ` and join ${group.name}` : ""}. It works for 14 days.
      </p>
      {note && <p className="small muted" role="status">{note}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
  );
}

/** Someone opened an invite link: says who it's from, and joins only when they say yes. */
export function InvitePrompt() {
  const live = useLive();
  const navigate = useNavigate();
  const [token, setToken] = useState(waitingInvite);
  const [invite, setInvite] = useState<Invite | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = live.status === "ready";

  useEffect(() => {
    if (!token || !ready) return;
    let current = true;
    seeInvite(token).then(
      (i) => current && setInvite(i),
      (e) => current && setError(errorText(e)),
    );
    return () => {
      current = false;
    };
  }, [token, ready]);

  if (!token || !ready || (invite === undefined && !error)) return null;
  const done = () => {
    dropInvite();
    setToken(null);
  };
  const join = async () => {
    setBusy(true);
    setError(null);
    try {
      const chat = await acceptInvite(token);
      done();
      openChat(chat);
      navigate("/group");
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const who = firstName(invite?.name);
  const usable = invite && !invite.mine;
  return (
    <aside className="banner push-prompt" aria-label="Invite">
      {invite === null && <p><strong>This invite link no longer works.</strong> Ask your friend for a new one.</p>}
      {invite?.mine && <p><strong>This is your own invite link.</strong> Send it to a friend to add them.</p>}
      {usable && (
        <p>
          <strong>
            {invite.avatar} {invite.name} invited you{invite.group_name ? ` to ${invite.group_name}` : ` to be friends on ${APP_NAME}`}.
          </strong>{" "}
          {invite.joined
            ? "You're already in."
            : `You and ${who} will be friends and see each other's city.${invite.group_name ? ` ${invite.people} ${invite.people === 1 ? "person is" : "people are"} in the group.` : ""} You choose what your agent shares.`}
        </p>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="row-actions wrap">
        {usable && (
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void join()}>
            {invite.joined ? "Open the chat" : busy ? "Joining…" : invite.group_name ? "Join" : "Accept"}
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={done}>{usable && !invite.joined ? "Not now" : "Close"}</button>
      </div>
    </aside>
  );
}
