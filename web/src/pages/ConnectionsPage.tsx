import { useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useDB } from "../lib/db";
import { chatTitle, directChatWith, liveFriendId, liveFriends, openChat, setGoalShared, setSharing, useLive, type LiveState } from "../lib/live";
import {
  acceptFriendRequest,
  currentUser,
  friendsOf,
  matchContacts,
  relationship,
  removeConnection,
  searchUsers,
  sendFriendRequest,
  setPermissions,
  type ContactEntry,
} from "../lib/api";
import { contactPickerSupported, parseContactsText, pickContacts } from "../lib/integrations";
import { inviteLink } from "../lib/invite";
import { APP_NAME } from "../lib/meta";
import { FREQUENCIES, PRESETS, SHARE_CATEGORIES, isGoalHidden, presetOf, sharingSummary, sharingWith, whatTheySee } from "../lib/sharing";
import type { DB, User } from "../lib/types";
import { Avatar } from "../components/Avatar";
import { InviteButton } from "../components/Invites";
import { SafetyButton } from "../components/Safety";
import { Toggle } from "../components/Toggle";

/** Run a server call from a button; say what went wrong if it fails. */
function act(call: () => Promise<unknown>) {
  call().catch((e) => alert(`Couldn't do that: ${e instanceof Error ? e.message : String(e)}`));
}

export function ConnectionsPage() {
  const db = useDB();
  const live = useLive();
  const me = currentUser(db)!;
  const [params] = useSearchParams();
  const welcome = params.get("welcome") === "1";

  const friends = friendsOf(db, me.id);
  const incoming = db.connections.filter((c) => c.toId === me.id && c.status === "pending");
  const outgoing = db.connections.filter((c) => c.fromId === me.id && c.status === "pending");
  const userById = (id: string) => db.users.find((u) => u.id === id);

  return (
    <div className="page">
      {welcome && (
        <div className="banner">
          <div className="steps" aria-label="Setup progress">
            <span className="step is-done">Account</span>
            <span className="step is-done">Permissions</span>
            <span className="step is-active" aria-current="step">Friends</span>
          </div>
          <p>Last step: add the friends you want to stay close to. You decide what each one sees.</p>
          <Link className="btn btn-primary btn-sm" to="/">Go to my dashboard →</Link>
        </div>
      )}

      <header className="page-head">
        <h1>Friends</h1>
        <p className="muted">Connect with friends on {APP_NAME} and choose what your agent shares with each of them, and how often. Only you can see these choices.</p>
      </header>

      {(incoming.length > 0 || outgoing.length > 0) && (
        <section className="card">
          <h2 className="card-title">Requests</h2>
          <ul className="people">
            {incoming.map((c) => {
              const u = userById(c.fromId);
              if (!u) return null;
              return (
                <li key={c.id} className="person">
                  <Avatar user={u} />
                  <PersonText user={u} extra="wants to connect" />
                  <div className="row-actions">
                    <button className="btn btn-ghost btn-sm" onClick={() => act(() => removeConnection(u.id))}>Decline</button>
                    <button className="btn btn-primary btn-sm" onClick={() => act(() => acceptFriendRequest(c.id))}>Accept</button>
                  </div>
                  <SafetyButton person={{ id: liveFriendId(u.id)!, name: u.displayName }} />
                </li>
              );
            })}
            {outgoing.map((c) => {
              const u = userById(c.toId);
              if (!u) return null;
              return (
                <li key={c.id} className="person">
                  <Avatar user={u} />
                  <PersonText user={u} extra="request sent" />
                  <button className="btn btn-ghost btn-sm" onClick={() => act(() => removeConnection(u.id))}>Cancel</button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {live.status !== "ready" && (
        <div className={live.status === "error" ? "banner warn" : "card"}>
          {live.status === "error" ? live.error : "Connecting to find friends…"}
        </div>
      )}

      <FindFriends db={db} me={me} />

      <section className="stack">
        <div className="section-head">
          <h2>Your connections <span className="muted">({friends.length})</span></h2>
        </div>
        {friends.length === 0 ? (
          <div className="card empty">
            <p>No connections yet. Send an invite link, search for a username above or link your contacts to find friends already on {APP_NAME}.</p>
          </div>
        ) : (
          friends.map((f) => <FriendCard key={f.id} live={live} friend={f} />)
        )}
      </section>
    </div>
  );
}

function PersonText({ user, extra }: { user: User; extra?: string }) {
  return (
    <span className="person-text">
      <strong>{user.displayName}</strong>
      <small className="muted">
        @{user.username}
        {user.city && user.profileVisibility.city ? ` · ${user.city}` : ""}
        {extra ? ` · ${extra}` : ""}
      </small>
    </span>
  );
}

function RelationButton({ db, me, user }: { db: DB; me: User; user: User }) {
  const rel = relationship(db, me.id, user.id);
  if (rel === "friends") return <span className="pill pill-on">✓ Connected</span>;
  if (rel === "outgoing") return <span className="pill pill-off">Requested</span>;
  return (
    <button className="btn btn-secondary btn-sm" onClick={() => act(() => sendFriendRequest(user.id))}>
      {rel === "incoming" ? "Accept" : "Add friend"}
    </button>
  );
}

function FindFriends({ db, me }: { db: DB; me: User }) {
  const [query, setQuery] = useState("");
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasted, setPasted] = useState("");
  const [contacts, setContacts] = useState<ContactEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Recomputed on every db change so request status stays live.
  const results = query ? searchUsers(query) : [];
  const matches = useMemo(() => (contacts ? matchContacts(contacts) : []), [contacts]);
  const onApp = matches.filter((m) => m.user);
  const notOnApp = matches.filter((m) => !m.user);

  const importContacts = (list: ContactEntry[]) => {
    setError(list.length ? null : "We couldn't find any emails or phone numbers there.");
    setContacts(list);
    setPermissions({ contacts: "granted" });
  };

  const onPick = async () => {
    try {
      importContacts(await pickContacts());
    } catch {
      setError("Contact access was cancelled.");
    }
  };

  const onFile = async (file?: File) => {
    if (file) importContacts(parseContactsText(await file.text()));
  };

  const invite = async (c: ContactEntry) => {
    const link = await inviteLink();
    const text = `${link.text} ${link.url}`;
    if (navigator.share) {
      await navigator.share({ text }).catch(() => {});
    } else if (c.phone) {
      window.location.href = `sms:${c.phone}?&body=${encodeURIComponent(text)}`;
    } else if (c.email) {
      window.location.href = `mailto:${c.email}?subject=${encodeURIComponent(`Join me on ${APP_NAME}`)}&body=${encodeURIComponent(text)}`;
    }
  };

  return (
    <section className="card stack">
      <h2 className="card-title">Find friends</h2>
      <InviteButton />
      <input
        className="input"
        type="search"
        placeholder="Search by name or @username"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-label="Search people"
      />
      {query.trim().length >= 2 && (
        <ul className="people">
          {results.length === 0 && <li className="muted small">No one matches “{query}”.</li>}
          {results.map((u) => (
            <li key={u.id} className="person">
              <Avatar user={u} />
              <PersonText user={u} />
              <RelationButton db={db} me={me} user={u} />
              <SafetyButton person={{ id: liveFriendId(u.id)!, name: u.displayName }} label="⋯" />
            </li>
          ))}
        </ul>
      )}

      <div className="link-contacts">
        <div>
          <strong>Link your contacts</strong>
          <p className="muted small">We match emails and phone numbers to people on {APP_NAME}. Contacts aren't stored or messaged.</p>
        </div>
        <div className="row-actions wrap">
          {contactPickerSupported && <button className="btn btn-secondary btn-sm" onClick={onPick}>Choose contacts</button>}
          <button className="btn btn-secondary btn-sm" onClick={() => fileRef.current?.click()}>Import .vcf / .csv</button>
          <button className="btn btn-ghost btn-sm" onClick={() => setPasteOpen((v) => !v)} aria-expanded={pasteOpen}>Paste emails or numbers</button>
          <input ref={fileRef} type="file" accept=".vcf,.csv,.txt,text/vcard,text/csv" hidden onChange={(e) => onFile(e.target.files?.[0])} />
        </div>
      </div>

      {pasteOpen && (
        <div className="stack">
          <textarea
            className="input"
            rows={3}
            placeholder={"maya@example.com\n(206) 555-0103"}
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            aria-label="Emails or phone numbers"
          />
          <button className="btn btn-primary btn-sm self-start" onClick={() => importContacts(parseContactsText(pasted))}>Find matches</button>
        </div>
      )}
      {error && <p className="form-error small">{error}</p>}

      {contacts && contacts.length > 0 && (
        <div className="stack">
          <h3 className="small-head">On {APP_NAME} ({onApp.length})</h3>
          {onApp.length === 0 ? (
            <p className="muted small">None of these contacts are here yet. Invite them below.</p>
          ) : (
            <ul className="people">
              {onApp.map(({ user }) => (
                <li key={user!.id} className="person">
                  <Avatar user={user!} />
                  <PersonText user={user!} />
                  <RelationButton db={db} me={me} user={user!} />
                </li>
              ))}
            </ul>
          )}
          {notOnApp.length > 0 && (
            <>
              <h3 className="small-head">Invite ({notOnApp.length})</h3>
              <ul className="people">
                {notOnApp.slice(0, 20).map(({ contact }, i) => (
                  <li key={i} className="person">
                    <span className="avatar avatar-empty" aria-hidden>?</span>
                    <span className="person-text">
                      <strong>{contact.name ?? contact.email ?? contact.phone}</strong>
                      <small className="muted">{contact.email ?? contact.phone}</small>
                    </span>
                    <button className="btn btn-ghost btn-sm" onClick={() => act(() => invite(contact))}>Invite</button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </section>
  );
}

function FriendCard({ live, friend }: { live: LiveState; friend: User }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState(false);
  const [applied, setApplied] = useState(false);
  const friendId = liveFriendId(friend.id)!; // friends are always on the server
  const chat = directChatWith(friendId);
  const first = friend.displayName.split(" ")[0];
  const prefs = sharingWith(live, friendId);
  const paused = prefs.frequency === "paused";
  const preset = presetOf(prefs);
  const save = (patch: Partial<typeof prefs>) => act(() => setSharing([friendId], { ...prefs, ...patch }));

  return (
    <article className={`card friend-card${open ? " is-open" : ""}`}>
      <button type="button" className="friend-summary" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Avatar user={friend} size={44} />
        <span className="person-text">
          <strong>{friend.displayName}</strong>
          <small className="muted">{sharingSummary(prefs)}</small>
        </span>
        <span className="chevron" aria-hidden>{open ? "▴" : "▾"}</span>
      </button>
      {chat && (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => {
            openChat(chat.id);
            navigate("/group");
          }}
        >
          💬 Message {first}
        </button>
      )}

      {open && (
        <div className="friend-body">
          <div className="field">
            <span>{first} is a…</span>
            <div className="chips" role="group" aria-label="Quick choices">
              {PRESETS.map((p) => (
                <button key={p.key} type="button" className="chip" aria-pressed={preset === p.key} onClick={() => save({ frequency: p.frequency, shares: p.shares })}>
                  {p.label}
                </button>
              ))}
            </div>
            <small className="muted">A quick start. Change anything below.</small>
          </div>

          <div className="field">
            <span>How often should your agent send {first} updates?</span>
            <div className="chips" role="radiogroup" aria-label="Update frequency">
              {FREQUENCIES.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  role="radio"
                  aria-checked={prefs.frequency === f.key}
                  className={`chip${prefs.frequency === f.key ? " is-active" : ""}`}
                  onClick={() => save({ frequency: f.key })}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <small className="muted">{FREQUENCIES.find((f) => f.key === prefs.frequency)!.hint}</small>
          </div>

          <div className="field">
            <span>What you're okay sharing with {first}</span>
            <div className="toggle-list">
              {SHARE_CATEGORIES.map((c) => (
                <Toggle
                  key={c.key}
                  icon={c.icon}
                  label={c.label}
                  hint={c.hint}
                  checked={prefs.shares.includes(c.key)}
                  disabled={paused}
                  onChange={(v) => save({ shares: v ? [...prefs.shares, c.key] : prefs.shares.filter((k) => k !== c.key) })}
                />
              ))}
            </div>
          </div>

          {prefs.shares.includes("goals") && live.goals.length > 0 && (
            <div className="field">
              <span>Which goals</span>
              <div className="toggle-list">
                {live.goals.map((g) => (
                  <Toggle
                    key={g.id}
                    label={g.description}
                    checked={!isGoalHidden(live.hiddenGoals, g.id, friendId)}
                    disabled={paused}
                    onChange={(v) => act(() => setGoalShared(g.id, friendId, v))}
                  />
                ))}
              </div>
            </div>
          )}

          <div className="field">
            <button type="button" className="btn btn-secondary btn-sm self-start" onClick={() => setPreview((v) => !v)} aria-expanded={preview}>
              👀 What {first} sees
            </button>
            {preview && <WhatTheySee live={live} friendId={friendId} first={first} />}
          </div>

          <div className="row-actions wrap spread">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                act(async () => {
                  await setSharing(liveFriends(live).map((f) => f.id), prefs);
                  setApplied(true);
                  setTimeout(() => setApplied(false), 2000);
                })
              }
            >
              {applied ? "✓ Applied to all friends" : "Apply to all friends"}
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={() => {
                if (confirm(`Remove ${friend.displayName}? Your 1:1 chat closes. In groups you're both in, your choices here still apply.`)) act(() => removeConnection(friend.id));
              }}
            >
              Remove connection
            </button>
          </div>
          <SafetyButton person={{ id: friendId, name: friend.displayName }} />
        </div>
      )}
    </article>
  );
}

function WhatTheySee({ live, friendId, first }: { live: LiveState; friendId: number; first: string }) {
  const { chats, notConnected, recent } = whatTheySee(live, friendId);
  return (
    <div className="card stack">
      <p className="muted small">What your agent may bring to each chat you share. In a group, it only shares what you allow for everyone there.</p>
      <ul className="people">
        {chats.map(({ group, frequency, sees }) => (
          <li key={group.id}>
            <strong>{group.isDirect ? `Your 1:1 with ${first}` : chatTitle(live, group)}</strong>
            <div className="small">
              {sees.length ? `${sees.join(", ")}${frequency === "weekly" ? " · in Sunday's recap" : ""}` : "Nothing about you"}
            </div>
          </li>
        ))}
      </ul>
      {notConnected.length > 0 && (
        <p className="muted small">
          Also allowed, but {notConnected.join(", ").toLowerCase()} {notConnected.length > 1 ? "aren't" : "isn't"} turned on for sharing in your data settings, so nothing goes out.
        </p>
      )}
      <div>
        <strong className="small">Latest posts about you that {first} can read</strong>
        {recent.length ? recent.map((f) => <p key={f.id} className="small post-text">{f.text}</p>) : <p className="muted small">None yet.</p>}
      </div>
    </div>
  );
}
