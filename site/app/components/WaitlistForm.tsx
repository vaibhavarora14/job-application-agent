"use client";

import { useId, useState, type FormEvent } from "react";
import { readUtmFromLocation } from "../../lib/landing-analytics.mjs";
import { useLandingAnalytics } from "./LandingAnalytics";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Phase = "editing" | "pending" | "active";

/** Free Cloud waitlist: double opt-in by email, nothing else collected (#414). */
export function WaitlistForm() {
  const [phase, setPhase] = useState<Phase>("editing");
  const [email, setEmail] = useState("");
  const [company, setCompany] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const analytics = useLandingAnalytics();
  const fieldId = useId();
  const errorId = `${fieldId}-error`;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entered = email.trim();
    if (!EMAIL_PATTERN.test(entered) || entered.length > 254) {
      setError("Enter a valid email address.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/waitlist", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ email: entered, company }),
      });
      const data = await response.json().catch(() => ({})) as { error?: string; state?: string };
      if (!response.ok) {
        setError(typeof data.error === "string" ? data.error : "Couldn't join the waitlist. Try again.");
        return;
      }
      // Never send the email itself to analytics: only that a request went through.
      if (analytics?.ready) analytics.capture("cloud_waitlist_requested", { ...readUtmFromLocation() });
      setEmail(entered);
      setPhase(data.state === "active" ? "active" : "pending");
    } catch {
      setError("Couldn't join the waitlist. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (phase !== "editing") {
    return <p className="waitlist-status" role="status">
      {phase === "active" ? "You're already on the waitlist." : `Check ${email} and confirm to keep your place.`}
    </p>;
  }

  return <form className="waitlist-form" onSubmit={onSubmit} noValidate>
    <label className="visually-hidden" htmlFor={fieldId}>Email address</label>
    <input
      id={fieldId}
      type="email"
      autoComplete="email"
      placeholder="you@example.com"
      value={email}
      maxLength={254}
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? errorId : undefined}
      onChange={(event) => { setEmail(event.target.value); if (error) setError(""); }}
    />
    {/* Honeypot for bots; hidden from people and assistive tech. */}
    <input className="waitlist-trap" type="text" name="company" tabIndex={-1} autoComplete="off" aria-hidden="true" value={company} onChange={(event) => setCompany(event.target.value)} />
    <button className="button" type="submit" disabled={busy}>{busy ? "Joining…" : "Join the free waitlist"}</button>
    {error ? <p id={errorId} className="waitlist-error" role="alert">{error}</p> : null}
  </form>;
}
