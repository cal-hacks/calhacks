import { useEffect, useState } from "react";
import { ActivityIndicator, Image, Modal, Pressable, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { FeedItem } from "../lib/rows";
import { photoSource, type PickedPhoto } from "../lib/photos";
import { Button } from "./ui";
import { radius, useColors } from "./theme";

/** How many photos can go in one send. Each becomes its own message. */
export const MAX_PHOTOS = 10;

/** The photos about to be sent. */
export function PhotoTray({ photos, disabled, onRemove }: { photos: PickedPhoto[]; disabled: boolean; onRemove: (photo: PickedPhoto) => void }) {
  const c = useColors();
  if (photos.length === 0) return null;
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10, paddingTop: 8, paddingRight: 8 }}>
      {photos.map((p, i) => (
        <View key={p.uri}>
          <Image source={{ uri: p.uri }} accessibilityLabel={`Photo ${i + 1}`} style={{ width: 72, height: 72, borderRadius: radius.md }} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Remove photo ${i + 1}`}
            disabled={disabled}
            hitSlop={8}
            onPress={() => onRemove(p)}
            style={{ position: "absolute", top: -8, right: -8, width: 26, height: 26, borderRadius: 13, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: c.border, backgroundColor: c.surface }}
          >
            <Text style={{ fontSize: 13, color: c.text }}>✕</Text>
          </Pressable>
        </View>
      ))}
    </ScrollView>
  );
}

type Source = Awaited<ReturnType<typeof photoSource>>;

/** A photo in a chat; opens large when tapped. Older ones (`load` off) wait for a tap, to save data. */
export function ChatPhoto({ item, from, load }: { item: FeedItem; from: string; load: boolean }) {
  const c = useColors();
  const insets = useSafeAreaInsets();
  const [wanted, setWanted] = useState(load);
  const [source, setSource] = useState<Source | null>(null);
  const [state, setState] = useState<"loading" | "shown" | "failed">("loading");
  const [large, setLarge] = useState(false);
  const label = item.text ? `Photo from ${from}: ${item.text}` : `Photo from ${from}`;

  useEffect(() => {
    if (!wanted || source) return;
    let current = true;
    photoSource(item.photo).then(
      (s) => current && setSource(s),
      () => current && setState("failed"),
    );
    return () => {
      current = false;
    };
  }, [wanted, source, item.photo]);

  const onPress = () => {
    if (state === "shown") setLarge(true);
    else if (state === "failed") {
      setState("loading");
      setSource(null); // asks again, with a fresh sign-in
    } else setWanted(true);
  };
  const ratio = item.photoWidth / item.photoHeight;
  return (
    <>
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={state === "failed" ? "The photo didn't load. Try again" : label}
        onPress={onPress}
        // Its shape is known before it arrives, so the chat doesn't jump.
        style={{ width: Math.min(230, 300 * ratio), aspectRatio: ratio, marginVertical: 4, borderRadius: radius.md, overflow: "hidden", alignItems: "center", justifyContent: "center", backgroundColor: c.surface }}
      >
        {source && state !== "failed" && (
          <Image source={source} onLoad={() => setState("shown")} onError={() => setState("failed")} style={{ position: "absolute", width: "100%", height: "100%" }} />
        )}
        {state === "failed" ? <Text style={{ fontSize: 13, color: c.text2 }}>Didn't load. Tap to try again</Text>
          : !wanted ? <Text style={{ fontSize: 13, color: c.text2 }}>Tap to see photo</Text>
          : state === "loading" ? <ActivityIndicator /> : null}
      </Pressable>
      <Modal visible={large} animationType="fade" onRequestClose={() => setLarge(false)}>
        <View style={{ flex: 1, backgroundColor: "#000", paddingTop: insets.top, paddingBottom: insets.bottom + 12, gap: 12 }}>
          {source && <Image source={source} resizeMode="contain" accessibilityLabel={label} style={{ flex: 1 }} />}
          <Button small variant="secondary" title="Close" onPress={() => setLarge(false)} style={{ alignSelf: "center" }} />
        </View>
      </Modal>
    </>
  );
}
