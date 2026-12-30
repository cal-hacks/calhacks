import { useState } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { chatTitle, directChatWith, hideReminder, openChat, useLive } from "../lib/live";
import { birthdayMessage, chatsToPlanIn, planMessage, reminderTitle } from "../lib/reminders";
import type { FriendGroup, Reminder } from "../lib/rows";
import { Button, Card, Chip, Chips, Row, Txt } from "./ui";
import { useColors } from "./theme";

/** Birthdays and holidays coming up, each with a message ready to start a plan. */
export function Reminders() {
  const { reminders } = useLive();
  return reminders.map((r) => <ReminderCard key={r.key} r={r} />);
}

function ReminderCard({ r }: { r: Reminder }) {
  const c = useColors();
  const live = useLive();
  const [choosing, setChoosing] = useState(false);
  const chats = chatsToPlanIn(live, r);
  const direct = r.kind === "birthday" && r.daysAway === 0 ? directChatWith(r.friendId) : undefined;

  const start = (chat: FriendGroup, text: string) => {
    setChoosing(false);
    openChat(chat.id, text);
    router.navigate("/group");
  };

  return (
    <Card style={{ backgroundColor: c.accentSoft }}>
      <Txt bold>{r.emoji} {reminderTitle(r)}</Txt>
      <Row wrap>
        {direct && <Button small title="Say happy birthday" onPress={() => start(direct, birthdayMessage(r))} />}
        {chats.length > 0 && (
          <Button
            small
            variant={direct ? "secondary" : "primary"}
            title="Plan something"
            onPress={() => (chats.length === 1 ? start(chats[0], planMessage(r, chats[0])) : setChoosing((v) => !v))}
          />
        )}
        <Button small variant="ghost" title="Hide" onPress={() => hideReminder(r.key).catch(() => {})} />
      </Row>
      {choosing && (
        <View style={{ gap: 8 }}>
          <Txt small muted>Which chat? You can edit the message before it sends.</Txt>
          <Chips>
            {chats.map((g) => <Chip key={g.id} label={chatTitle(live, g)} onPress={() => start(g, planMessage(r, g))} />)}
          </Chips>
        </View>
      )}
    </Card>
  );
}
