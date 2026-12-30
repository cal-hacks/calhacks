import { PHOTO_BUCKET, type PhotoFile } from "./live";
import { supabase } from "./supabase";

// Chat photos, in the browser: getting one ready to send, and showing one.
// mobile/src/lib/photos.ts does the same with the phone's own tools.

/** Longest side, in pixels. Sharp on a phone, and about 300 KB: free storage and data are limited. */
const LONGEST = 1600;
/** What the bucket takes (supabase/migrations/*_chat_photos.sql). */
const MAX_BYTES = 2 * 1024 * 1024;

/**
 * Shrinks a photo and saves it as a new JPEG. Only the pixels are redrawn, so
 * where and when it was taken, and everything else in the file, stays behind.
 */
export async function shrinkPhoto(file: Blob): Promise<PhotoFile> {
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error("That file couldn't be opened as a photo. Try a JPEG or PNG.");
  }
  const scale = Math.min(1, LONGEST / Math.max(image.width, image.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const draw = canvas.getContext("2d")!;
  draw.fillStyle = "#fff"; // JPEGs have no see-through parts
  draw.fillRect(0, 0, canvas.width, canvas.height);
  draw.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  for (const quality of [0.8, 0.6, 0.4]) {
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", quality));
    if (blob && blob.size <= MAX_BYTES) return { bytes: await blob.arrayBuffer(), width: canvas.width, height: canvas.height };
  }
  throw new Error("That photo is too big to send.");
}

const shown = new Map<string, Promise<string>>();

/** Downloads a photo as the signed-in person. The address it returns works only in this tab. */
export function photoUrl(name: string): Promise<string> {
  let url = shown.get(name);
  if (!url) {
    url = (async () => {
      const { data, error } = await supabase.storage.from(PHOTO_BUCKET).download(name);
      if (error) throw error;
      return URL.createObjectURL(data);
    })();
    shown.set(name, url);
    url.catch(() => shown.delete(name)); // so it can be tried again
  }
  return url;
}
