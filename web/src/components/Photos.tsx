import { useEffect, useRef, useState } from "react";
import type { PhotoFile } from "../lib/live";
import type { FeedItem } from "../lib/rows";
import { photoUrl, shrinkPhoto } from "../lib/photos";
import { CloseIcon, PhotoIcon } from "./icons";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** How many photos can go in one send. Each becomes its own message. */
export const MAX_PHOTOS = 10;

/** Picks photos from the device and gets them ready to send. */
export function PhotoButton({ room, disabled, onPick, onError }: { room: number; disabled: boolean; onPick: (photos: PhotoFile[]) => void; onError: (text: string | null) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const pick = async (files: File[]) => {
    if (files.length === 0) return;
    setBusy(true);
    onError(files.length > room ? `You can send ${MAX_PHOTOS} photos at a time, so some were left out.` : null);
    try {
      // One at a time: full-size photos take a lot of memory on a phone.
      for (const file of files.slice(0, room)) onPick([await shrinkPhoto(file)]);
    } catch (e) {
      onError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <input
        ref={input}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = ""; // so the same photo can be picked again
          void pick(files);
        }}
      />
      <button type="button" className="chip" disabled={disabled || busy || room <= 0} onClick={() => input.current?.click()} aria-label="Add photos">
        <PhotoIcon size={20} /><span className="chip-text">{busy ? "Adding…" : "Photo"}</span>
      </button>
    </>
  );
}

/** The photos about to be sent. */
export function PhotoTray({ photos, disabled, onRemove }: { photos: PhotoFile[]; disabled: boolean; onRemove: (photo: PhotoFile) => void }) {
  if (photos.length === 0) return null;
  return (
    <ul className="photo-tray" aria-label="Photos to send">
      {photos.map((p, i) => (
        <li key={i}>
          <Thumb photo={p} label={`Photo ${i + 1}`} />
          <button type="button" className="photo-remove" disabled={disabled} aria-label={`Remove photo ${i + 1}`} onClick={() => onRemove(p)}>
            <CloseIcon size={14} />
          </button>
        </li>
      ))}
    </ul>
  );
}

function Thumb({ photo, label }: { photo: PhotoFile; label: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const made = URL.createObjectURL(new Blob([photo.bytes], { type: "image/jpeg" }));
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [photo]);
  return <img src={url} alt={label} />;
}

/** A photo in a chat. It downloads when it's about to scroll into view, and opens large when tapped. */
export function ChatPhoto({ item, from }: { item: FeedItem; from: string }) {
  const frame = useRef<HTMLButtonElement>(null);
  const large = useRef<HTMLDialogElement>(null);
  const [near, setNear] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const alt = item.text ? `Photo from ${from}: ${item.text}` : `Photo from ${from}`;

  useEffect(() => {
    if (!frame.current) return;
    const watch = new IntersectionObserver((seen) => seen.some((s) => s.isIntersecting) && setNear(true), { rootMargin: "400px" });
    watch.observe(frame.current);
    return () => watch.disconnect();
  }, []);
  useEffect(() => {
    if (!near || failed) return;
    let current = true;
    photoUrl(item.photo).then(
      (u) => current && setUrl(u),
      () => current && setFailed(true),
    );
    return () => {
      current = false;
    };
  }, [near, failed, item.photo]);

  return (
    <>
      <button
        ref={frame}
        type="button"
        className="chat-photo"
        // Its shape is known before it arrives, so the chat doesn't jump.
        style={{ aspectRatio: `${item.photoWidth} / ${item.photoHeight}`, width: Math.min(280, (320 * item.photoWidth) / item.photoHeight) }}
        aria-label={failed ? "The photo didn't load. Try again" : `Open ${alt}`}
        onClick={() => (failed ? setFailed(false) : url && large.current?.showModal())}
      >
        {url ? <img src={url} alt={alt} /> : <span className="small muted">{failed ? "Didn't load. Tap to try again" : "Loading…"}</span>}
      </button>
      <dialog ref={large} className="photo-large" aria-label={alt} onClick={() => large.current?.close()}>
        {url && <img src={url} alt={alt} />}
        <button type="button" className="btn btn-sm">Close</button>
      </dialog>
    </>
  );
}
