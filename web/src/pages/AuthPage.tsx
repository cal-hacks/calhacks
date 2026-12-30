import { useState } from "react";
import { signInWithEmail } from "../lib/api";
import { waitingInvite } from "../lib/invite";
import { APP_NAME } from "../lib/meta";
import { EMAIL_LOGIN } from "../lib/supabase";
import { GoogleButton } from "../components/GoogleButton";
import { BeeLogo, HexBackground } from "../components/ui";
import { CalendarIcon, PeopleIcon, TargetIcon } from "../components/icons";

// Signing in changes the session, and the route guards in App.tsx take it from
// there: /welcome for new accounts, the app for everyone else.

export function AuthPage() {
  return (
    <div className="auth">
      <section className="auth-hero">
        <HexBackground />
        <div className="brand brand-lg">
          <BeeLogo size={72} title={`${APP_NAME} bee logo`} /> {APP_NAME}
        </div>
        <h1>
          <span className="highlight">Stay in each other's lives</span> after graduation.
        </h1>
        <p>
          Your agent notices the wins worth sharing, from a first 10K to a weird weekend spot, and turns them into
          plans with the friends who moved away.
        </p>
        <ul className="auth-points">
          <li><TargetIcon size={24} /> Set goals and let your agent track them</li>
          <li><PeopleIcon size={24} /> Choose exactly what each friend sees</li>
          <li><CalendarIcon size={24} /> Find time that works across time zones</li>
        </ul>
      </section>

      <section className="auth-card card">
        <h2 className="card-title">Sign up or log in</h2>
        {waitingInvite() && <p className="banner">A friend invited you. Sign in to see who and join them.</p>}
        <GoogleButton />
        <p className="muted small center">We use your Google name and email to make your account. Calendar access is separate, and up to you.</p>
        {EMAIL_LOGIN && <EmailForm />}
        <p className="muted small center"><a href="/about.html">About {APP_NAME}</a> · <a href="/privacy.html">Privacy policy</a></p>
      </section>
    </div>
  );
}

/** Email and password, for development and tests only. */
function EmailForm() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const go = async (mode: "signup" | "login") => {
    setBusy(true);
    setError(null);
    try {
      await signInWithEmail(mode, email.trim(), password, name.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="divider"><span>development only</span></div>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void go("login"); }} noValidate>
        <label className="field">
          <span>Email</span>
          <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" placeholder="riley@example.com" />
        </label>
        <label className="field">
          <span>Password</span>
          <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </label>
        <label className="field">
          <span>Your name (new accounts)</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" placeholder="Riley Chen" />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="row-actions">
          <button className="btn btn-primary" type="submit" disabled={busy}>Log in</button>
          <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => void go("signup")}>Create account</button>
        </div>
      </form>
    </>
  );
}
