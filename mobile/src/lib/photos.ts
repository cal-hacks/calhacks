import * as ImageManipulator from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";
import { PHOTO_BUCKET, type PhotoFile } from "./live";
import { supabase, SUPABASE_KEY, SUPABASE_URL } from "./supabase";

// Chat photos, on the phone: getting them ready to send, and showing them.
// web/src/lib/photos.ts does the same in a browser.

/** Longest side, in pixels. Sharp on a phone, and about 300 KB: free storage and data are limited. */
const LONGEST = 1600;
/** What the bucket takes (supabase/migrations/*_chat_photos.sql). */
const MAX_BYTES = 2 * 1024 * 1024;

/** A photo ready to send, with the shrunk copy on this phone to show meanwhile. */
export type PickedPhoto = PhotoFile & { uri: string };

/**
 * Lets the person pick photos, then shrinks each and saves it as a new JPEG.
 * Only the pixels are kept: where and when it was taken stays behind. The
 * system's picker shows the library, so this needs no permission.
 */
export async function pickPhotos(limit: number): Promise<PickedPhoto[]> {
  const res = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsMultipleSelection: limit > 1,
    selectionLimit: limit,
    quality: 1,
    exif: false,
  });
  if (res.canceled) return [];
  const photos: PickedPhoto[] = [];
  // One at a time: full-size photos take a lot of memory.
  for (const asset of res.assets.slice(0, limit)) photos.push(await shrink(asset.uri));
  return photos;
}

async function shrink(uri: string): Promise<PickedPhoto> {
  // The picker's sizes can be sideways, so measure the photo itself, turned upright.
  const full = await ImageManipulator.ImageManipulator.manipulate(uri).renderAsync();
  const side = full.width >= full.height ? { width: LONGEST } : { height: LONGEST };
  const image = Math.max(full.width, full.height) > LONGEST ? await ImageManipulator.ImageManipulator.manipulate(full).resize(side).renderAsync() : full;
  for (const compress of [0.8, 0.6, 0.4]) {
    const saved = await image.saveAsync({ format: ImageManipulator.SaveFormat.JPEG, compress });
    const bytes = await (await fetch(saved.uri)).arrayBuffer();
    if (bytes.byteLength <= MAX_BYTES) return { bytes, width: saved.width, height: saved.height, uri: saved.uri };
  }
  throw new Error("That photo is too big to send.");
}

/** Where an <Image> loads a photo from, as the signed-in person. */
export async function photoSource(name: string): Promise<{ uri: string; headers: Record<string, string> }> {
  const { data } = await supabase.auth.getSession();
  return {
    uri: `${SUPABASE_URL}/storage/v1/object/authenticated/${PHOTO_BUCKET}/${name}`,
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${data.session?.access_token ?? ""}` },
  };
}
