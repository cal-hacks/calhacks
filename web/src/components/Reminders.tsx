import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { chatTitle, directChatWith, hideReminder, openChat, useLive } from "../lib/live";
import { birthdayMessage, chatsToPlanIn, planMessage, reminderTitle } from "../lib/reminders";
import { DidYouGo } from "./DidYouGo";
import { Nudges } from "./Nudges";
import type { FriendGroup, Reminder } from "../lib/rows";

/** What to act on now: plans that just happened, then birthdays and holidays coming up, then friends to get in touch with. */
export function Reminders() {
  const { reminders } = useLive();
  return (
    <>
      <DidYouGo />
      {reminders.map((r) => <ReminderCard key={r.key} r={r} />)}
      <Nudges />
    </>
  );
}

function ReminderCard({ r }: { r: Reminder }) {
  const live = useLive();
  const navigate = useNavigate();
  const [choosing, setChoosing] = useState(false);
  const chats = chatsToPlanIn(live, r);
  const direct = r.kind === "birthday" && r.daysAway === 0 ? directChatWith(r.friendId) : undefined;

  const start = (chat: FriendGroup, text: string) => {
    openChat(chat.id, text);
    navigate("/group");
  };

  return (
    <section className="banner" aria-label={reminderTitle(r)}>
      <strong><span aria-hidden>{r.emoji}</span> {reminderTitle(r)}</strong>
      <div className="row-actions wrap">
        {direct && (
          <button type="button" className="btn btn-primary btn-sm" onClick={() => start(direct, birthdayMessage(r))}>Say happy birthday</button>
        )}
        {chats.length > 0 && (
          <button
            type="button"
            className={`btn btn-sm ${direct ? "btn-secondary" : "btn-primary"}`}
            aria-expanded={chats.length > 1 ? choosing : undefined}
            onClick={() => (chats.length === 1 ? start(chats[0], planMessage(r, chats[0])) : setChoosing((v) => !v))}
          >
            Plan something
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => hideReminder(r.key).catch(() => {})}>Hide</button>
      </div>
      {choosing && (
        <div className="stack-sm">
          <p className="small muted">Which chat? You can edit the message before it sends.</p>
          <div className="chips">
            {chats.map((g) => (
              <button key={g.id} type="button" className="chip" onClick={() => start(g, planMessage(r, g))}>{chatTitle(live, g)}</button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
