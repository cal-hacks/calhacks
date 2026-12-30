import { useState } from "react";
import { Alert, View } from "react-native";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { useDB } from "../../lib/db";
import { chatTitle, directChatWith, liveFriendId, liveFriends, openChat, setGoalShared, setSharing, useLive, type LiveState } from "../../lib/live";
import { currentUser, friendsOf, removeConnection } from "../../lib/api";
import { FREQUENCIES, PRESETS, SHARE_CATEGORIES, isGoalHidden, presetOf, sharingWith, whatTheySee } from "../../lib/sharing";
import { Avatar, Button, Card, Chip, Chips, H2, Row, Screen, ToggleList, ToggleRow, Txt } from "../../components/ui";

/** Run a server call; say what went wrong if it fails. */
function act(call: () => Promise<unknown>) {
  call().catch((e) => Alert.alert("Couldn't save that", e instanceof Error ? e.message : String(e)));
}

/** Per-friend sharing: how often updates go out and what's included. */
export default function FriendScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const db = useDB();
  const live = useLive();
  const me = currentUser(db);
  const [applied, setApplied] = useState(false);
  const [preview, setPreview] = useState(false);
  const friend = me ? friendsOf(db, me.id).find((f) => f.id === id) : undefined;
  if (!me || !friend) return null;

  const first = friend.displayName.split(" ")[0];
  const friendId = liveFriendId(friend.id)!; // friends are always on the server
  const chat = directChatWith(friendId);
  const onMessage = () => {
    if (!chat) return;
    openChat(chat.id);
    router.navigate("/group");
  };
  const prefs = sharingWith(live, friendId);
  const paused = prefs.frequency === "paused";
  const preset = presetOf(prefs);
  const save = (patch: Partial<typeof prefs>) => act(() => setSharing([friendId], { ...prefs, ...patch }));

  const onRemove = () =>
    Alert.alert(`Remove ${friend.displayName}?`, "Your 1:1 chat closes. In groups you're both in, your choices here still apply.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Remove",
        style: "destructive",
        onPress: () => {
          router.back();
          removeConnection(friend.id).catch((e) => Alert.alert("Couldn't remove them", e instanceof Error ? e.message : String(e)));
        },
      },
    ]);

  return (
    <>
      <Stack.Screen options={{ title: friend.displayName }} />
      <Screen header>
        <Row gap={14}>
          <Avatar user={friend} size={64} />
          <View style={{ flex: 1 }}>
            <H2>{friend.displayName}</H2>
            <Txt small muted>
              @{friend.username}
              {friend.city && friend.profileVisibility.city ? ` · ${friend.city}` : ""}
            </Txt>
            {friend.bio && friend.profileVisibility.bio ? <Txt small>{friend.bio}</Txt> : null}
          </View>
        </Row>
        <Button title={`💬 Message ${first}`} onPress={onMessage} disabled={!chat} />

        <View style={{ gap: 8 }}>
          <Txt bold>{first} is a…</Txt>
          <Chips>
            {PRESETS.map((p) => (
              <Chip key={p.key} label={p.label} active={preset === p.key} onPress={() => save({ frequency: p.frequency, shares: p.shares })} />
            ))}
          </Chips>
          <Txt small muted>A quick start. Change anything below. Only you can see these choices.</Txt>
        </View>

        <View style={{ gap: 8 }}>
          <Txt bold>How often should your agent send {first} updates?</Txt>
          <Chips>
            {FREQUENCIES.map((f) => (
              <Chip key={f.key} label={f.label} active={prefs.frequency === f.key} onPress={() => save({ frequency: f.key })} />
            ))}
          </Chips>
          <Txt small muted>{FREQUENCIES.find((f) => f.key === prefs.frequency)!.hint}</Txt>
        </View>

        <View style={{ gap: 8 }}>
          <Txt bold>What you're okay sharing with {first}</Txt>
          <ToggleList>
            {SHARE_CATEGORIES.map((x, i) => (
              <ToggleRow
                key={x.key}
                icon={x.icon}
                label={x.label}
                hint={x.hint}
                value={prefs.shares.includes(x.key)}
                disabled={paused}
                last={i === SHARE_CATEGORIES.length - 1}
                onChange={(v) => save({ shares: v ? [...prefs.shares, x.key] : prefs.shares.filter((k) => k !== x.key) })}
              />
            ))}
          </ToggleList>
        </View>

        {prefs.shares.includes("goals") && live.goals.length > 0 && (
          <View style={{ gap: 8 }}>
            <Txt bold>Which goals</Txt>
            <ToggleList>
              {live.goals.map((g, i) => (
                <ToggleRow
                  key={g.id}
                  label={g.description}
                  value={!isGoalHidden(live.hiddenGoals, g.id, friendId)}
                  disabled={paused}
                  last={i === live.goals.length - 1}
                  onChange={(v) => act(() => setGoalShared(g.id, friendId, v))}
                />
              ))}
            </ToggleList>
          </View>
        )}

        <Button variant="secondary" title={`👀 What ${first} sees`} onPress={() => setPreview((v) => !v)} />
        {preview && <WhatTheySee live={live} friendId={friendId} first={first} />}

        <Button
          variant="secondary"
          title={applied ? "✓ Applied to all friends" : "Apply these settings to all friends"}
          onPress={() =>
            act(async () => {
              await setSharing(liveFriends(live).map((f) => f.id), prefs);
              setApplied(true);
              setTimeout(() => setApplied(false), 2000);
            })
          }
        />
        <Button variant="danger" title="Remove connection" onPress={onRemove} />
      </Screen>
    </>
  );
}

function WhatTheySee({ live, friendId, first }: { live: LiveState; friendId: number; first: string }) {
  const { chats, notConnected, recent } = whatTheySee(live, friendId);
  return (
    <Card>
      <Txt small muted>What your agent may bring to each chat you share. In a group, it only shares what you allow for everyone there.</Txt>
      {chats.map(({ group, frequency, sees }) => (
        <View key={group.id}>
          <Txt bold>{group.isDirect ? `Your 1:1 with ${first}` : chatTitle(live, group)}</Txt>
          <Txt small>{sees.length ? `${sees.join(", ")}${frequency === "weekly" ? " · in Sunday's recap" : ""}` : "Nothing about you"}</Txt>
        </View>
      ))}
      {notConnected.length > 0 && (
        <Txt small muted>
          Also allowed, but {notConnected.join(", ").toLowerCase()} {notConnected.length > 1 ? "aren't" : "isn't"} turned on for sharing in your data settings, so nothing goes out.
        </Txt>
      )}
      <Txt small bold>Latest posts about you that {first} can read</Txt>
      {recent.length ? recent.map((f) => <Txt key={f.id} small>{f.text}</Txt>) : <Txt small muted>None yet.</Txt>}
    </Card>
  );
}
