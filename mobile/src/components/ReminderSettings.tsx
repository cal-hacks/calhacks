import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { setBirthday, setReminders, toggleHoliday, useLive } from "../lib/live";
import { MONTHS, daysIn } from "../lib/reminders";
import { Button, Card, Chip, Chips, ErrorText, Input, Row, ToggleList, ToggleRow, Txt } from "./ui";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Your birthday, and which birthdays and holidays you hear about. */
export function ReminderSettings({ onChange }: { onChange?: () => void }) {
  const { reminderSettings: saved, holidays } = useLive();
  const [month, setMonth] = useState(0);
  const [dayText, setDayText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setMonth(saved?.birthMonth ?? 0);
    setDayText(saved?.birthDay ? String(saved.birthDay) : "");
  }, [saved?.birthMonth, saved?.birthDay]);

  if (!saved) return <Card><Txt muted>Loading…</Txt></Card>;

  const day = Number(dayText);
  const valid = month > 0 && day >= 1 && day <= daysIn(month);
  const has = saved.birthMonth !== null;
  const same = month === saved.birthMonth && day === saved.birthDay;
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onChange?.();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <Txt bold>🎂 Your birthday</Txt>
      <Txt small muted>Friends get a heads-up in the week before, and a reminder on the day. We never ask for the year.</Txt>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }} keyboardShouldPersistTaps="handled">
        {MONTHS.map((name, i) => <Chip key={name} label={name} active={month === i + 1} onPress={() => setMonth(i + 1)} />)}
      </ScrollView>
      <Row wrap>
        <Input
          value={dayText}
          onChangeText={(v) => setDayText(v.replace(/\D/g, ""))}
          placeholder="Day"
          accessibilityLabel="Day of the month"
          keyboardType="number-pad"
          maxLength={2}
          style={{ width: 80 }}
        />
        <Button small title={has && same ? "✓ Saved" : "Save birthday"} disabled={busy || !valid || same} onPress={() => void run(() => setBirthday({ month, day }))} />
        {has && <Button small variant="ghost" title="Remove" disabled={busy} onPress={() => void run(() => setBirthday(null))} />}
      </Row>
      {month > 0 && day > daysIn(month) && <Txt small muted>{MONTHS[month - 1]} has {daysIn(month)} days.</Txt>}

      <ToggleList>
        <ToggleRow
          last
          label="Remind me of friends' birthdays"
          hint="Only friends who added theirs."
          value={saved.birthdays}
          onChange={(birthdays) => void run(() => setReminders({ birthdays }))}
        />
      </ToggleList>

      <View style={{ gap: 4 }}>
        <Txt bold>Holidays to remind me of</Txt>
        <Txt small muted>Pick any you'd like to make plans around. Only you can see these.</Txt>
      </View>
      <Chips>
        {holidays.map((h) => (
          <Chip key={h.key} label={`${h.emoji} ${h.name}`} active={saved.holidays.includes(h.key)} onPress={() => void run(() => toggleHoliday(h.key))} />
        ))}
      </Chips>
      <ErrorText>{error}</ErrorText>
    </Card>
  );
}
