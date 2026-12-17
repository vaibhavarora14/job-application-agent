"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { readUtmFromLocation } from "../../lib/landing-analytics.mjs";
import { useLandingAnalytics } from "./LandingAnalytics";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Phase = "editing" | "sent";

/** Free Cloud waitlist: double opt-in by email, nothing else collected (#414). */
export function WaitlistForm() {
  const [phase, setPhase] = useState<Phase>("editing");
  const [email, setEmail] = useState("");
  const [trap, setTrap] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const analytics = useLandingAnalytics();
  const fieldId = useId();
  const errorId = `${fieldId}-error`;
  const statusRef = useRef<HTMLParagraphElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Move focus to the confirmation so keyboard and screen reader users land on it.
  useEffect(() => {
    if (phase === "sent") statusRef.current?.focus();
  }, [phase]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entered = email.trim();
    if (!EMAIL_PATTERN.test(entered) || entered.length > 254) {
      setError("Enter a valid email address.");
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/waitlist", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ email: entered, hp_extra: trap }),
      });
      const data = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) {
        setError(typeof data.error === "string" ? data.error : "Couldn't join the waitlist. Try again.");
        requestAnimationFrame(() => inputRef.current?.focus());
        return;
      }
      // Never send the email itself to analytics: only that a request went through.
      if (analytics?.ready) analytics.capture("cloud_waitlist_requested", { ...readUtmFromLocation() });
      setEmail(entered);
      setPhase("sent");
    } catch {
      setError("Couldn't join the waitlist. Try again.");
      // The button was disabled while sending; put focus back where the user can retry.
      requestAnimationFrame(() => inputRef.current?.focus());
    } finally {
      setBusy(false);
    }
  }

  // The live region stays mounted so its text change is announced.
  const status = <p ref={statusRef} className="waitlist-status" role="status" aria-live="polite" tabIndex={-1} hidden={phase !== "sent"}>
    {phase === "sent" ? `Check ${email} for a confirmation link. If you're already on the list, there's nothing more to do.` : ""}
  </p>;

  if (phase === "sent") return status;

  return <>{status}<form className="waitlist-form" onSubmit={onSubmit} noValidate>
    <label className="visually-hidden" htmlFor={fieldId}>Email address</label>
    <input
      ref={inputRef}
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
    <input className="waitlist-trap" type="text" name="hp_extra" tabIndex={-1} autoComplete="new-password" aria-hidden="true" value={trap} onChange={(event) => setTrap(event.target.value)} />
    <button className="button" type="submit" disabled={busy}>{busy ? "Joining…" : "Join the free waitlist"}</button>
    {error ? <p id={errorId} className="waitlist-error" role="alert">{error}</p> : null}
  </form></>;
}
