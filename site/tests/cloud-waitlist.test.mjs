import assert from "node:assert/strict";
import test from "node:test";
import {
  confirmWaitlist,
  createMemoryWaitlistStore,
  createSqlWaitlistStore,
  ensureWaitlistSchema,
  joinWaitlist,
  leaveWaitlist,
  purgeExpiredWaitlist,
  RESEND_COOLDOWN_MS,
  renderWaitlistConfirmEmail,
  waitlistConfirmState,
} from "../lib/cloud-waitlist.mjs";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-18T09:00:00.000Z");
const ORIGIN = "https://jobappagent.com";
const EMAIL = "reader@example.com";

function box({ ok = true, enabled = true } = {}) {
  const sent = [];
  return { enabled, sent, async send(message) { sent.push(message); return ok ? { ok: true } : { ok: false, error: "provider" }; } };
}

const token = (message, kind) => new URL(kind === "confirm" ? message.toLinks.confirmUrl : message.toLinks.unsubscribeUrl).searchParams.get("token");

async function openStores() {
  const opened = [["memory", () => createMemoryWaitlistStore()]];
  try {
    const sqlite = await import("node:sqlite");
    opened.push(["sql", async () => {
      const db = new sqlite.DatabaseSync(":memory:");
      const wrapped = { prepare(sql) { return { bind(...args) { const stmt = db.prepare(sql); return {
        async first() { return stmt.get(...args) ?? null; },
        async run() { return { meta: { changes: Number(stmt.run(...args).changes) } }; },
      }; } }; } };
      await ensureWaitlistSchema(wrapped);
      return createSqlWaitlistStore(wrapped);
    }]);
  } catch {
    // Node 20 has no node:sqlite. Memory coverage still runs.
  }
  return opened;
}

for (const [kind, open] of await openStores()) {
  test(`${kind}: join sends one double opt-in email and confirm activates`, async () => {
    const store = await open();
    const mail = box();
    assert.deepEqual(await joinWaitlist(store, mail, { email: " Reader@Example.com ", origin: ORIGIN, now: NOW }), { ok: true, state: "pending" });
    assert.equal(mail.sent.length, 1);
    const [message] = mail.sent;
    assert.equal(message.to, EMAIL);
    assert.match(message.subject, /Cloud waitlist/);
    assert.match(message.headers["List-Unsubscribe"], /\/api\/waitlist\/unsubscribe\?token=/);
    assert.equal(message.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
    assert.equal((await store.getByEmail(EMAIL)).status, "pending");
    assert.equal(await waitlistConfirmState(store, token(message, "confirm"), NOW + 1000), "ready");
    assert.deepEqual(await confirmWaitlist(store, token(message, "confirm"), NOW + 1000), { ok: true });
    const row = await store.getByEmail(EMAIL);
    assert.equal(row.status, "active");
    assert.equal(row.confirmTokenHash, null);
    // A confirmed address gets no more mail and the same answer as a new one, so the form reveals nothing.
    assert.deepEqual(await joinWaitlist(store, mail, { email: EMAIL, origin: ORIGIN, now: NOW + RESEND_COOLDOWN_MS * 2 }), { ok: true, state: "pending" });
    assert.equal(mail.sent.length, 1);
    // The confirm token works once.
    assert.deepEqual(await confirmWaitlist(store, token(message, "confirm"), NOW + 3000), { ok: false, error: "invalid" });
  });

  test(`${kind}: unsubscribe deletes the row and is safe to repeat`, async () => {
    const store = await open();
    const mail = box();
    await joinWaitlist(store, mail, { email: EMAIL, origin: ORIGIN, now: NOW });
    const unsubscribe = token(mail.sent[0], "unsubscribe");
    assert.deepEqual(await leaveWaitlist(store, unsubscribe), { ok: true, removed: true });
    assert.equal(await store.getByEmail(EMAIL), null);
    assert.deepEqual(await leaveWaitlist(store, unsubscribe), { ok: true, removed: false });
    assert.deepEqual(await leaveWaitlist(store, "not-a-token"), { ok: true, removed: false });
  });

  test(`${kind}: rejoining while pending waits out the cooldown, then rotates the token on one row`, async () => {
    const store = await open();
    const mail = box();
    await joinWaitlist(store, mail, { email: EMAIL, origin: ORIGIN, now: NOW });
    // Inside the cooldown: same answer, no second email, the first link still works.
    assert.deepEqual(await joinWaitlist(store, mail, { email: EMAIL, origin: ORIGIN, now: NOW + 60_000 }), { ok: true, state: "pending" });
    assert.equal(mail.sent.length, 1);
    const later = NOW + RESEND_COOLDOWN_MS + 1;
    await joinWaitlist(store, mail, { email: EMAIL, origin: ORIGIN, now: later });
    assert.equal(mail.sent.length, 2);
    assert.equal(token(mail.sent[0], "unsubscribe"), token(mail.sent[1], "unsubscribe"));
    assert.equal(await waitlistConfirmState(store, token(mail.sent[0], "confirm"), later + 1000), "invalid");
    assert.equal(await waitlistConfirmState(store, token(mail.sent[1], "confirm"), later + 1000), "ready");
  });

  test(`${kind}: the daily purge removes week-old pending rows and keeps confirmed ones`, async () => {
    const store = await open();
    const mail = box();
    await joinWaitlist(store, mail, { email: "old@example.com", origin: ORIGIN, now: NOW });
    await joinWaitlist(store, mail, { email: EMAIL, origin: ORIGIN, now: NOW });
    await confirmWaitlist(store, token(mail.sent[1], "confirm"), NOW + 1000);
    assert.deepEqual(await purgeExpiredWaitlist(store, NOW + 7 * DAY + 1), { removed: 1 });
    assert.equal(await store.getByEmail("old@example.com"), null);
    assert.equal((await store.getByEmail(EMAIL)).status, "active");
  });

  test(`${kind}: a duplicate insert race answers pending without a second email`, async () => {
    const store = await open();
    const mail = box();
    const racing = { ...store, getByEmail: async () => null };
    await joinWaitlist(store, mail, { email: EMAIL, origin: ORIGIN, now: NOW });
    assert.deepEqual(await joinWaitlist(racing, mail, { email: EMAIL, origin: ORIGIN, now: NOW + 1 }), { ok: true, state: "pending" });
    assert.equal(mail.sent.length, 1);
  });

  test(`${kind}: simultaneous rejoins after the cooldown send one email, not one each`, async () => {
    const store = await open();
    const mail = box();
    await joinWaitlist(store, mail, { email: EMAIL, origin: ORIGIN, now: NOW });
    const slow = { enabled: true, sent: mail.sent, async send(message) { await new Promise((done) => setTimeout(done, 20)); mail.sent.push(message); return { ok: true }; } };
    const later = NOW + RESEND_COOLDOWN_MS + 1;
    const answers = await Promise.all(Array.from({ length: 8 }, () => joinWaitlist(store, slow, { email: EMAIL, origin: ORIGIN, now: later })));
    assert.ok(answers.every((answer) => answer.ok && answer.state === "pending"));
    assert.equal(mail.sent.length, 2);
    // The one email that went out carries the link that works.
    assert.equal(await waitlistConfirmState(store, token(mail.sent[1], "confirm"), later + 1000), "ready");
  });

  test(`${kind}: a failed resend restores the earlier link`, async () => {
    const store = await open();
    const mail = box();
    await joinWaitlist(store, mail, { email: EMAIL, origin: ORIGIN, now: NOW });
    const later = NOW + RESEND_COOLDOWN_MS + 1;
    assert.deepEqual(await joinWaitlist(store, box({ ok: false }), { email: EMAIL, origin: ORIGIN, now: later }), { ok: false, error: "mail_failed" });
    assert.equal(await waitlistConfirmState(store, token(mail.sent[0], "confirm"), later + 1000), "ready");
  });

  test(`${kind}: expired confirmations and week-old pending rows are deleted`, async () => {
    const store = await open();
    const mail = box();
    await joinWaitlist(store, mail, { email: EMAIL, origin: ORIGIN, now: NOW });
    assert.equal(await waitlistConfirmState(store, token(mail.sent[0], "confirm"), NOW + 8 * DAY), "expired");
    assert.equal(await store.getByEmail(EMAIL), null);
    await joinWaitlist(store, mail, { email: "first@example.com", origin: ORIGIN, now: NOW });
    await joinWaitlist(store, mail, { email: "second@example.com", origin: ORIGIN, now: NOW + 7 * DAY + 1 });
    assert.equal(await store.getByEmail("first@example.com"), null);
    assert.equal((await store.getByEmail("second@example.com")).status, "pending");
  });

  test(`${kind}: invalid email, honeypot, disabled mail and failed mail store nothing`, async () => {
    const store = await open();
    const mail = box();
    assert.deepEqual(await joinWaitlist(store, mail, { email: "nope", origin: ORIGIN, now: NOW }), { ok: false, error: "invalid_email" });
    assert.deepEqual(await joinWaitlist(store, mail, { email: EMAIL, trap: "Acme", origin: ORIGIN, now: NOW }), { ok: true, state: "pending" });
    assert.equal(mail.sent.length, 0);
    assert.equal(await store.getByEmail(EMAIL), null);
    assert.deepEqual(await joinWaitlist(store, box({ enabled: false }), { email: EMAIL, origin: ORIGIN, now: NOW }), { ok: false, error: "waitlist_disabled" });
    assert.deepEqual(await joinWaitlist(store, box({ ok: false }), { email: EMAIL, origin: ORIGIN, now: NOW }), { ok: false, error: "mail_failed" });
    assert.equal(await store.getByEmail(EMAIL), null);
  });
}

test("confirmation email links to confirm and to leave the list", () => {
  const message = renderWaitlistConfirmEmail({ origin: `${ORIGIN}/`, confirmToken: "a".repeat(43), unsubscribeToken: "b".repeat(43) });
  assert.equal(message.toLinks.confirmUrl, `${ORIGIN}/waitlist/confirm?token=${"a".repeat(43)}`);
  assert.match(message.html, /Confirm my place/);
  assert.match(message.html, new RegExp(`href="${ORIGIN}/waitlist/unsubscribe\\?token=${"b".repeat(43)}"`));
  assert.match(message.text, /Leave the list: https:\/\/jobappagent\.com\/waitlist\/unsubscribe\?token=/);
  assert.doesNotMatch(message.html + message.text, /when Cloud opens/i);
});
