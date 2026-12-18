"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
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
  // Spoken only when focus is already on the field (Enter in the field): there the
  // field's aria-describedby is not read again, so this live region says it once.
  const [announcement, setAnnouncement] = useState("");
  const [busy, setBusy] = useState(false);
  const analytics = useLandingAnalytics();
  const fieldId = useId();
  const errorId = `${fieldId}-error`;
  const statusRef = useRef<HTMLParagraphElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  /**
   * Show an error once for screen readers. When focus is elsewhere (a click on the
   * button, which is disabled while sending), focus moves to the field and its
   * aria-describedby reads the error. When the field already has focus, focus does
   * not move, so the live region speaks it instead. Never both.
   * flushSync writes the error and the emptied live region to the page first, also
   * after an awaited fetch, so focus lands on a field that already describes the
   * error and a repeated identical message is still a change the live region speaks.
   */
  function showError(message: string) {
    const fieldHasFocus = document.activeElement === inputRef.current;
    flushSync(() => {
      setError(message);
      setAnnouncement("");
    });
    requestAnimationFrame(() => {
      if (fieldHasFocus && document.activeElement === inputRef.current) setAnnouncement(message);
      else inputRef.current?.focus();
    });
  }

  // Move focus to the confirmation so keyboard and screen reader users land on it.
  useEffect(() => {
    if (phase === "sent") statusRef.current?.focus();
  }, [phase]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entered = email.trim();
    if (!EMAIL_PATTERN.test(entered) || entered.length > 254) {
      showError("Enter a valid email address.");
      return;
    }
    setBusy(true);
    setError("");
    setAnnouncement("");
    try {
      const response = await fetch("/api/waitlist", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ email: entered, hp_extra: trap }),
      });
      const data = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) {
        showError(typeof data.error === "string" ? data.error : "Couldn't join the waitlist. Try again.");
        return;
      }
      // Never send the email itself to analytics: only that a request went through.
      if (analytics?.ready) analytics.capture("cloud_waitlist_requested", { ...readUtmFromLocation() });
      setEmail(entered);
      setPhase("sent");
    } catch {
      // The button was disabled while sending; showError puts focus back where the user can retry.
      showError("Couldn't join the waitlist. Try again.");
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
      onChange={(event) => { setEmail(event.target.value); if (error) { setError(""); setAnnouncement(""); } }}
    />
    {/* Honeypot for bots; hidden from people and assistive tech. */}
    <input className="waitlist-trap" type="text" name="hp_extra" tabIndex={-1} autoComplete="new-password" aria-hidden="true" value={trap} onChange={(event) => setTrap(event.target.value)} />
    <button className="button" type="submit" disabled={busy}>{busy ? "Joining…" : "Join the free waitlist"}</button>
    {error ? <p id={errorId} className="waitlist-error">{error}</p> : null}
    <p className="visually-hidden" role="alert">{announcement}</p>
  </form></>;
}
