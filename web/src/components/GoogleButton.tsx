import { useEffect, useRef, useState } from "react";
import { GOOGLE_CLIENT_ID, loadGoogleIdentity } from "../lib/integrations";
import { signInWithGoogle } from "../lib/api";
import { randomSalt, sha256 } from "../lib/hash";

/**
 * Google's own sign-in button. Google hands us an ID token, which Supabase
 * checks and turns into a session. The nonce ties that token to this button:
 * Google signs its hash and Supabase compares it with the original.
 */
export function GoogleButton() {
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!GOOGLE_CLIENT_ID) return;
    let cancelled = false;
    const fail = (e: unknown) => !cancelled && setError(e instanceof Error ? e.message : String(e));
    const nonce = randomSalt();
    loadGoogleIdentity()
      .then(() => {
        if (cancelled || !ref.current) return;
        window.google.accounts.id.initialize({
          client_id: GOOGLE_CLIENT_ID,
          nonce: sha256(nonce),
          callback: (r: { credential: string }) => {
            setError(null);
            signInWithGoogle(r.credential, nonce).catch(fail);
          },
        });
        window.google.accounts.id.renderButton(ref.current, {
          theme: "outline",
          size: "large",
          shape: "pill",
          width: ref.current.clientWidth || 320,
          text: "continue_with",
        });
      })
      .catch(fail);
    return () => {
      cancelled = true;
    };
  }, []);

  if (!GOOGLE_CLIENT_ID) {
    return <p className="muted small center">Google sign-in isn't set up here (<code>VITE_GOOGLE_CLIENT_ID</code>).</p>;
  }
  return (
    <>
      <div ref={ref} className="gsi-slot" />
      {error && <p className="form-error" role="alert">{error}</p>}
    </>
  );
}
