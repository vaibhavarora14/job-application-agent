/**
 * ATS fill plans. Browser automation stays outside this module: a runner passes
 * the page HTML (or a fixture file) and receives fill instructions, an
 * attention pause, or the approve-submit question for the candidate.
 *
 * Greenhouse, Ashby, and Lever stay on their existing submit adapters.
 * Workday (issue #195) fills each wizard step, hands sign-in, account creation,
 * email verification, and CAPTCHA to the candidate, and always stops on Review.
 * Phase 2 allows Submit only after the candidate replies "submit" in chat to the
 * review-each message for that exact Review page (review-each only, never
 * routine-auto). A submission is recorded only after visible confirmation.
 * Fill and submit are tested on owned fixtures; a live Workday submit has not
 * been verified, so the public compare page stays "listed but not yet
 * submitted to or tested".
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { WORKDAY_ALREADY_APPLIED, WORKDAY_CONFIRMATION_TEXT, detectAbsoluteBlockers } from "./submit-adapters.mjs";
import { buildHandoff } from "./handoff.mjs";

export { WORKDAY_CONFIRMATION_TEXT };

const FIXTURE_DIR = fileURLToPath(new URL("../../fixtures/workday/", import.meta.url));

/**
 * Code-level coverage note. Do not copy this onto the public compare page:
 * Workday submit is tested on owned fixtures only, never on a live tenant.
 */
export const WORKDAY_FILL_COVERAGE = Object.freeze({
  issue: 195,
  phase: 2,
  fillTested: true,
  submitTested: "fixture-only",
  submitBehindReviewEach: true,
  routineAutoSubmit: false,
  stopsBeforeSubmit: true,
  recordsSubmission: "after-visible-confirmation",
  publicCompareStatus: "listed-not-submitted-or-tested",
  liveVerified: Object.freeze([
    "posting-apply-button",
    "start-application-chooser",
    "progress-bar",
    "sign-in-form",
    "create-account-form",
    "honeypot-field",
  ]),
  fixtureOnly: Object.freeze([
    "my-information",
    "my-experience",
    "application-questions",
    "voluntary-disclosures",
    "review",
    "confirmation",
    "email-verification",
  ]),
  steps: Object.freeze([
    "my-information",
    "my-experience",
    "application-questions",
    "voluntary-disclosures",
    "review",
  ]),
  pauses: Object.freeze([
    "account-creation",
    "sign-in",
    "email-verification",
    "captcha",
    "legal",
    "demographic",
  ]),
});

const LIVE_WORKDAY_HOST = /(^|\.)myworkdayjobs\.com$|(^|\.)myworkday\.com$|(^|\.)myworkdaysite\.com$/i;

/** Pauses that use the existing attention blocker and required-action enums. */
export const FILL_PAUSE_ATTENTION = Object.freeze({
  authentication: Object.freeze({ stage: "application", blocker: "authentication", requiredActions: Object.freeze(["sign-in"]) }),
  mfa: Object.freeze({ stage: "application", blocker: "mfa", requiredActions: Object.freeze(["complete-mfa"]) }),
  captcha: Object.freeze({ stage: "application", blocker: "captcha", requiredActions: Object.freeze(["complete-captcha"]) }),
  "legal-attestation": Object.freeze({ stage: "legal", blocker: "legal-attestation", requiredActions: Object.freeze(["review-legal"]) }),
  demographic: Object.freeze({ stage: "demographic", blocker: "demographic", requiredActions: Object.freeze(["choose-demographic"]) }),
  "government-id": Object.freeze({ stage: "application", blocker: "government-id", requiredActions: Object.freeze(["provide-government-id"]) }),
  judgment: Object.freeze({ stage: "questions", blocker: "judgment", requiredActions: Object.freeze(["provide-judgment"]) }),
  "ambiguous-authorization": Object.freeze({ stage: "questions", blocker: "ambiguous-authorization", requiredActions: Object.freeze(["provide-authorization"]) }),
  "ambiguous-compensation": Object.freeze({ stage: "questions", blocker: "ambiguous-compensation", requiredActions: Object.freeze(["provide-compensation"]) }),
});

const PAUSE_PRIORITY = Object.freeze([
  "authentication",
  "mfa",
  "captcha",
  "legal-attestation",
  "demographic",
  "government-id",
  "judgment",
  "ambiguous-authorization",
  "ambiguous-compensation",
]);

/** Auth and CAPTCHA stay paused until the candidate leaves that page. */
const NEVER_AUTO_RESOLVE = new Set(["authentication", "mfa", "captcha"]);

const BLOCKER_FROM_HINT = Object.freeze({
  captcha: "captcha",
  authentication: "authentication",
  mfa: "mfa",
  "legal-attestation": "legal-attestation",
  judgment: "judgment",
  "government-id": "government-id",
  demographic: "demographic",
});

// Order matters: the first matching rule wins, so narrow labels come first
// ("Phone Device Type" before "Phone", "Country Phone Code" before "Country").
const FILL_RULES = Object.freeze([
  { key: "heardAbout", re: /how did you hear|where did you (?:hear|find)|referral source/i, category: "source" },
  { key: "previousWorker", re: /previously (?:worked|been employed)|former (?:employee|worker)|ever (?:worked|been employed) (?:for|at|by)|(?:have|did) you (?:ever )?(?:worked|work|been employed) (?:for|at|with|by) (?:this|our|the) (?:company|organi[sz]ation|employer)|\bworked (?:for|at) [\w .&'-]{1,60} before\b/i, category: "history", choice: "previousWorker" },
  { key: "firstName", re: /first name|given name/i, category: "contact" },
  { key: "lastName", re: /last name|family name|surname/i, category: "contact" },
  { key: "email", re: /e-?mail/i, category: "contact" },
  { key: "phoneType", re: /phone (?:device )?type/i, category: "contact" },
  { key: "countryPhoneCode", re: /country phone code|phone country code|country code/i, category: "contact" },
  { key: "phoneExtension", re: /phone extension|^extension$/i, category: "contact" },
  { key: "phone", re: /\bphone\b|\bmobile\b/i, category: "contact" },
  { key: "postalCode", re: /postal|zip code/i, category: "location" },
  { key: "state", re: /^(?:state|province|region|state\/province)\b/i, category: "location" },
  { key: "country", re: /\bcountry\b/i, category: "location" },
  { key: "addressLine2", re: /address line\s*2|address line two/i, category: "location" },
  { key: "streetAddress", re: /address line|street address|mailing address|home address|\bstreet\b/i, category: "location" },
  { key: "city", re: /\bcity\b/i, category: "location" },
  { key: "location", re: /\blocation\b/i, category: "location" },
  { key: "linkedin", re: /linkedin/i, category: "links" },
  { key: "resume", re: /r[eé]sum[eé]|curriculum vitae|\bcv\b/i, category: "resume", upload: true },
  { key: "workAuthorization", re: /authorized to work|legally authorized|work authorization/i, category: "authorization", choice: "authorization" },
  { key: "sponsorship", re: /sponsor/i, category: "authorization", choice: "sponsorship" },
  { key: "jobTitle", re: /job title|position title/i, category: "experience" },
  { key: "company", re: /\bcompany\b|\bemployer\b/i, category: "experience" },
  { key: "startDate", re: /start date/i, category: "experience" },
  // A bare "From" is a work start date only inside a work-experience group;
  // Education has its own "From" (year attended) that this must never fill.
  { key: "startDate", re: /^from$/i, category: "experience", idRe: /work|experience|job/i },
  { key: "school", re: /\bschool\b|\buniversity\b|\binstitution\b/i, category: "experience" },
  { key: "degree", re: /\bdegree\b/i, category: "experience" },
]);

const STEP_FROM_TEXT = Object.freeze([
  ["create-account", /create account/i],
  ["sign-in", /sign in|log in/i],
  ["my-information", /my information/i],
  ["my-experience", /my experience/i],
  ["application-questions", /application questions/i],
  ["voluntary-disclosures", /voluntary disclosures|self-identification|self identify/i],
  ["review", /\breview\b/i],
]);

/** Progress-bar labels on the live apply flow ("current step 2 of 6 My Information"). */
const STEP_FROM_PROGRESS = Object.freeze([
  ["sign-in", /create account|sign in/i],
  ["my-information", /my information/i],
  ["my-experience", /my experience|experience/i],
  ["application-questions", /questions/i],
  ["voluntary-disclosures", /voluntary disclosures|self[- ]identif/i],
  ["review", /\breview\b/i],
]);

/** Email-verification / one-time-code screens. The candidate enters the code. */
const VERIFY_ACCOUNT = /verify your (?:email|account)|verification (?:code|email|link)|enter the code|one-time (?:code|passcode|password)|(?:emailed|sent|texted) (?:you )?(?:a|an|the) (?:\d+[- ]digit )?(?:code|passcode)|\d+[- ]digit (?:code|passcode)/i;

/** A code box on the page (autocomplete="one-time-code") is also email verification. */
const CODE_INPUT = /<input\b[^>]*\bautocomplete\s*=\s*["']one-time-code["']/i;


/** Page chrome that repeats on every step and must not drive step or blocker detection. */
const CHROME_AUTOMATION_IDS = Object.freeze([
  "progressBar",
  "jobTitleHeading",
  "backToJobPosting",
  "utilityButtonSignIn",
  "utilityMenuButton",
]);

/** Footer and widget buttons that are never a final Submit. */
const NON_SUBMIT_AUTOMATION_IDS = new Set([
  "select-files",
  "add-button",
  "pageFooterBackButton",
  "delete-file",
  "createAccountExpandButton",
]);

/**
 * @param {string} url
 */
export function assertNotLiveWorkdayTenant(url) {
  let host = "";
  try {
    host = new URL(String(url)).hostname;
  } catch {
    return;
  }
  if (LIVE_WORKDAY_HOST.test(host)) {
    throw new Error(
      `Refusing live Workday tenant ${host}. Fixture runs must use local HTML under fixtures/workday/.`,
    );
  }
}

/**
 * @param {string} [fixturesDir]
 */
export function loadWorkdayFixtures(fixturesDir = FIXTURE_DIR) {
  const read = (name) => readFileSync(join(fixturesDir, name), "utf8");
  const page = (name, url) => {
    assertNotLiveWorkdayTenant(url);
    return { url, html: read(name) };
  };
  const base = "https://jobappagent.com/fixtures/workday";
  return {
    start: page("index.html", `${base}/`),
    createAccount: page("create-account.html", `${base}/create-account.html`),
    signIn: page("sign-in.html", `${base}/sign-in.html`),
    verifyEmail: page("verify-email.html", `${base}/verify-email.html`),
    confirmation: page("confirmation.html", `${base}/confirmation.html`),
    captcha: page("captcha.html", `${base}/captcha.html`),
    legal: page("application-questions-legal.html", `${base}/application-questions-legal.html`),
    judgment: page("application-questions-judgment.html", `${base}/application-questions-judgment.html`),
    steps: WORKDAY_FILL_COVERAGE.steps.map((step) => page(`${step}.html`, `${base}/${step}.html`)),
  };
}

const NAMED_HTML_ENTITIES = new Map([
  ["nbsp", " "],
  ["quot", "\""],
  ["apos", "'"],
  ["#39", "'"],
  ["lt", "<"],
  ["gt", ">"],
]);

/**
 * @param {string} char
 */
function isTagNameChar(char) {
  if (!char) return false;
  const code = char.charCodeAt(0);
  return (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122);
}

/**
 * @param {string} source
 * @param {number} index
 * @param {string} literal
 */
function startsWithIgnoreCase(source, index, literal) {
  if (index < 0 || index + literal.length > source.length) return false;
  for (let i = 0; i < literal.length; i += 1) {
    if (source[index + i].toLowerCase() !== literal[i]) return false;
  }
  return true;
}

/**
 * @param {string} source
 * @param {number} index
 */
function isTagStart(source, index) {
  if (source[index] !== "<") return false;
  const next = source[index + 1];
  if (!next) return false;
  return next === "/" || next === "!" || next === "?" || isTagNameChar(next);
}

/**
 * @param {string} source
 * @param {number} index
 * @param {string} name
 */
function isNamedTagAt(source, index, name) {
  if (!isTagStart(source, index) || source[index + 1] === "/") return false;
  if (!startsWithIgnoreCase(source, index + 1, name)) return false;
  return !isTagNameChar(source[index + 1 + name.length]);
}

/**
 * @param {string} source
 * @param {number} index
 * @param {string} name
 */
function isCloseTagAt(source, index, name) {
  if (source[index] !== "<" || source[index + 1] !== "/") return false;
  if (!startsWithIgnoreCase(source, index + 2, name)) return false;
  return !isTagNameChar(source[index + 2 + name.length]);
}

/**
 * Consume one tag, including an unclosed tag through the end of the string.
 * Quoted attribute values may contain `>`.
 * @param {string} source
 * @param {number} index
 */
function skipTag(source, index) {
  let i = index + 1;
  let quote = "";
  let afterEquals = false;
  while (i < source.length) {
    const char = source[i];
    if (quote) {
      if (char === quote) quote = "";
      i += 1;
      continue;
    }
    // A quote opens only an attribute value (right after "="), so an unquoted
    // value such as content=O'Reilly does not swallow the rest of the page.
    if ((char === "\"" || char === "'") && afterEquals) {
      quote = char;
      afterEquals = false;
      i += 1;
      continue;
    }
    if (char === "=") afterEquals = true;
    else if (!/\s/.test(char)) afterEquals = false;
    if (char === ">") return i + 1;
    i += 1;
  }
  return source.length;
}

/**
 * Drop a script or style element, including its contents.
 * An unclosed element consumes the remainder of the string.
 * @param {string} source
 * @param {number} index
 * @param {string} name
 */
function skipRawTextElement(source, index, name) {
  let i = skipTag(source, index);
  while (i < source.length) {
    if (isCloseTagAt(source, i, name)) return skipTag(source, i);
    i += 1;
  }
  return source.length;
}

/**
 * One-pass entity decode. Named entities are resolved before `&amp;`, and the
 * replacement is not scanned again, so `&amp;lt;` stays `&lt;`.
 * @param {string} text
 */
function decodeHtmlEntities(text) {
  const chars = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "&") {
      chars.push(text[i]);
      continue;
    }
    const semi = text.indexOf(";", i + 1);
    const name = semi === -1 ? "" : text.slice(i + 1, semi);
    const key = name.toLowerCase();
    const named = name.length > 0 && name.length <= 10 ? NAMED_HTML_ENTITIES.get(key) : undefined;
    if (named !== undefined) {
      chars.push(named);
      i = semi;
      continue;
    }
    if (key === "amp") {
      chars.push("&");
      i = semi;
      continue;
    }
    chars.push("&");
  }
  return chars.join("");
}

/**
 * Visible text of an HTML fragment. Tags are removed by a scan, not a regexp,
 * so `<script>` / `<style>` (any case, with attributes, or left unclosed) do
 * not leak their contents.
 * @param {string} html
 */
export function htmlToVisibleText(html) {
  const source = String(html ?? "");
  const chars = [];
  let i = 0;
  while (i < source.length) {
    if (!isTagStart(source, i)) {
      chars.push(source[i]);
      i += 1;
      continue;
    }
    if (isNamedTagAt(source, i, "script")) {
      i = skipRawTextElement(source, i, "script");
      chars.push(" ");
      continue;
    }
    if (isNamedTagAt(source, i, "style")) {
      i = skipRawTextElement(source, i, "style");
      chars.push(" ");
      continue;
    }
    i = skipTag(source, i);
    chars.push(" ");
  }
  return decodeHtmlEntities(chars.join("")).replace(/\s+/g, " ").trim();
}

/**
 * @param {string} html
 */
function textContent(html) {
  return htmlToVisibleText(html);
}

/**
 * @param {string} raw
 */
function parseAttrs(raw) {
  const attrs = {};
  const re = /([^\s"'=<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
  let match;
  while ((match = re.exec(String(raw ?? "")))) {
    const key = match[1].toLowerCase();
    if (match[2] !== undefined) attrs[key] = match[2];
    else if (match[3] !== undefined) attrs[key] = match[3];
    else attrs[key] = "";
  }
  return attrs;
}

/**
 * @param {string} label
 */
function cleanLabel(label) {
  return textContent(label).replace(/\s*\*$/, "").trim();
}

/**
 * @param {string} html
 */
function stepFromText(html) {
  const text = textContent(html);
  for (const [step, pattern] of STEP_FROM_TEXT) {
    if (pattern.test(text)) return step;
  }
  return "unknown";
}

/**
 * @param {string} inner
 */
function parseOptions(inner) {
  const options = [];
  const re = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
  let match;
  while ((match = re.exec(inner))) {
    const attrs = parseAttrs(match[1]);
    const label = textContent(match[2]);
    options.push({ value: attrs.value ?? label, label });
  }
  return options;
}

/**
 * @param {Record<string, string>} attrs
 */
function isRequiredAttr(attrs) {
  return Object.hasOwn(attrs, "required") || String(attrs["aria-required"] ?? "").toLowerCase() === "true";
}

/**
 * Hidden "beecatcher" honeypot on Workday sign-in pages. A person never sees it;
 * filling it marks the visitor as a bot. Never fill it.
 * @param {Record<string, string>} attrs
 */
function isHoneypot(attrs) {
  if (attrs["data-automation-id"] === "beecatcher") return true;
  return attrs.name === "website" && attrs.tabindex === "-1";
}

/**
 * @param {Record<string, string>} attrs
 * @param {string} label
 * @param {{ kind: string, options?: { value: string, label: string }[], required?: boolean, currentValue?: string, parts?: object }} extra
 */
function controlFrom(attrs, label, extra) {
  return {
    kind: extra.kind,
    id: attrs.id ?? "",
    name: attrs.name ?? "",
    label,
    required: extra.required ?? isRequiredAttr(attrs),
    inputType: (extra.kind === "listbox" || extra.kind === "date-parts" ? extra.kind : attrs.type ?? extra.kind).toLowerCase(),
    automationId: attrs["data-automation-id"] ?? "",
    autocomplete: attrs.autocomplete ?? "",
    options: extra.options ?? [],
    ...(extra.currentValue !== undefined ? { currentValue: extra.currentValue } : {}),
    ...(extra.parts ? { parts: extra.parts } : {}),
  };
}

/**
 * @param {string} inner
 */
function parseFieldset(inner) {
  const legend = inner.match(/<legend\b[^>]*>([\s\S]*?)<\/legend>/i);
  const label = legend ? cleanLabel(legend[1]) : "";
  const starred = legend ? /\*/.test(textContent(legend[1])) : false;
  const options = [];
  let name = "";
  let id = "";
  let required = false;
  let kind = "radio";
  const labelRe = /<label\b([^>]*)>([\s\S]*?)<\/label>/gi;
  let match;
  while ((match = labelRe.exec(inner))) {
    const input = match[2].match(/<input\b([^>]*?)\/?>/i);
    if (!input) continue;
    const attrs = parseAttrs(input[1]);
    const type = (attrs.type ?? "text").toLowerCase();
    if (type !== "radio" && type !== "checkbox") continue;
    kind = type === "checkbox" ? "checkbox" : "radio";
    name = name || attrs.name || "";
    id = id || attrs.id || "";
    if (isRequiredAttr(attrs)) required = true;
    options.push({
      value: attrs.value ?? "on",
      label: cleanLabel(match[2].replace(/<input\b[^>]*\/?>/i, " ")),
    });
  }
  if (!options.length) return null;
  return {
    kind: options.length > 1 && kind === "checkbox" ? "radio" : kind,
    id,
    name,
    label,
    required: required || starred,
    inputType: kind,
    automationId: "",
    options,
  };
}

/**
 * @param {string} html
 */
function labelInfo(html) {
  const map = new Map();
  const re = /<label\b([^>]*)>([\s\S]*?)<\/label>/gi;
  let match;
  while ((match = re.exec(html))) {
    const attrs = parseAttrs(match[1]);
    if (/<input\b|<select\b|<textarea\b/i.test(match[2])) continue;
    if (attrs.for) map.set(attrs.for, { label: cleanLabel(match[2]), starred: /\*/.test(textContent(match[2])) });
  }
  return map;
}

/**
 * The last <label> or <legend> text before `index`. Workday date widgets have
 * no label[for]; the field label sits just before the month/year inputs.
 * @param {string} html
 * @param {number} index
 */
function labelBefore(html, index) {
  const re = /<(label|legend)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let found = null;
  let match;
  while ((match = re.exec(html)) && match.index < index) {
    if (!/<input\b/i.test(match[2])) found = match[2];
  }
  if (found == null) return { label: "", starred: false };
  return { label: cleanLabel(found), starred: /\*/.test(textContent(found)) };
}

const DATE_PART_RE = /<input\b([^>]*\bdata-automation-id\s*=\s*["']dateSection(Month|Day|Year)-input["'][^>]*?)\/?>/gi;

/**
 * Workday split dates: month / (day) / year spinbuttons.
 * @param {string} scope
 */
function parseDateParts(scope) {
  const controls = [];
  const parts = [];
  let match;
  DATE_PART_RE.lastIndex = 0;
  while ((match = DATE_PART_RE.exec(scope))) {
    parts.push({ index: match.index, kind: match[2].toLowerCase(), attrs: parseAttrs(match[1]) });
  }
  const used = new Set();
  for (let i = 0; i < parts.length; i += 1) {
    let group = null;
    if (parts[i].kind === "month") {
      group = { month: parts[i] };
      const members = [i];
      for (let j = i + 1; j < parts.length && parts[j].kind !== "month"; j += 1) {
        if (!group[parts[j].kind]) {
          group[parts[j].kind] = parts[j];
          members.push(j);
        }
        if (parts[j].kind === "year") break;
      }
      if (!group.year) continue;
      for (const member of members) used.add(member);
    } else if (parts[i].kind === "year" && !used.has(i)) {
      // Year-only dates (education "From"/"To") are still fields: fill or report them.
      group = { year: parts[i] };
      used.add(i);
    } else {
      continue;
    }
    const first = group.month ?? group.year;
    const { label, starred } = labelBefore(scope, first.index);
    const selectors = Object.fromEntries(
      Object.entries(group).map(([kind, part]) => [kind, controlSelector({ id: part.attrs.id ?? "", name: part.attrs.name ?? "" })]),
    );
    controls.push(controlFrom(first.attrs, label, {
      kind: "date-parts",
      required: starred || Object.values(group).some((part) => isRequiredAttr(part.attrs)),
      parts: selectors,
    }));
  }
  return { controls, rest: scope.replace(DATE_PART_RE, "") };
}

const LISTBOX_RE = /<button\b([^>]*\baria-haspopup\s*=\s*["']listbox["'][^>]*)>([\s\S]*?)<\/button>/gi;

/**
 * Workday dropdowns are buttons that open a listbox. The option list usually
 * renders only after a click, so `options` may be empty.
 * @param {string} scope
 * @param {Map<string, { label: string, starred: boolean }>} labels
 */
function parseListboxes(scope, labels) {
  const controls = [];
  let rest = scope.replace(LISTBOX_RE, (full, attrText, inner) => {
    const attrs = parseAttrs(attrText);
    const info = labels.get(attrs.id ?? "");
    const current = textContent(inner);
    const aria = String(attrs["aria-label"] ?? "");
    const label = info?.label || aria.replace(/\s+required\s*$/i, "").replace(current, "").trim() || attrs.name || attrs.id || "";
    const listId = attrs["aria-controls"] ?? "";
    const options = [];
    if (listId) {
      const list = scope.match(new RegExp(`<ul\\b[^>]*\\bid\\s*=\\s*["']${escapeRegExp(listId)}["'][^>]*>([\\s\\S]*?)<\\/ul>`, "i"));
      if (list) {
        const optionRe = /<li\b([^>]*\brole\s*=\s*["']option["'][^>]*)>([\s\S]*?)<\/li>/gi;
        let option;
        while ((option = optionRe.exec(list[1]))) {
          const optionAttrs = parseAttrs(option[1]);
          const optionLabel = textContent(option[2]);
          options.push({ value: optionAttrs["data-value"] ?? optionLabel, label: optionLabel });
        }
      }
    }
    controls.push(controlFrom(attrs, label, {
      kind: "listbox",
      options,
      required: isRequiredAttr(attrs) || Boolean(info?.starred) || /\brequired\b/i.test(aria),
      currentValue: /^(?:select one|select|choose one)?$/i.test(current) ? "" : current,
    }));
    return "";
  });
  rest = rest.replace(/<ul\b[^>]*\brole\s*=\s*["']listbox["'][^>]*>[\s\S]*?<\/ul>/gi, "");
  return { controls, rest };
}

/**
 * @param {string} value
 */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * @param {string} scope
 */
export function parseFormControls(scope) {
  const controls = [];
  const source = String(scope ?? "").replace(/<input\b([^>]*?)\/?>/gi, (full, attrText) => (isHoneypot(parseAttrs(attrText)) ? "" : full));
  const labels = labelInfo(source);

  const dates = parseDateParts(source);
  controls.push(...dates.controls);
  const listboxes = parseListboxes(dates.rest, labels);
  controls.push(...listboxes.controls);

  let rest = listboxes.rest.replace(/<fieldset\b[^>]*>([\s\S]*?)<\/fieldset>/gi, (full, inner) => {
    const control = parseFieldset(inner);
    if (control) {
      controls.push(control);
      return "";
    }
    // Not a choice group: keep the inner controls for the passes below.
    return inner.replace(/<legend\b[^>]*>[\s\S]*?<\/legend>/i, " ");
  });

  rest = rest.replace(/<label\b([^>]*)>([\s\S]*?)<\/label>/gi, (full, attrText, inner) => {
    if (!/<input\b/i.test(inner)) return full;
    const attrs = parseAttrs((inner.match(/<input\b([^>]*?)\/?>/i) ?? [, ""])[1]);
    const type = (attrs.type ?? "text").toLowerCase();
    const label = cleanLabel(inner.replace(/<input\b[^>]*\/?>/i, " "));
    const kind = type === "checkbox" || type === "radio"
      ? type
      : type === "file"
        ? "file"
        : type === "password"
          ? "password"
          : "text";
    controls.push(controlFrom(attrs, label, {
      kind,
      options: kind === "checkbox" || kind === "radio"
        ? [{ value: attrs.value ?? "on", label }]
        : [],
    }));
    return "";
  });

  const labelFor = (attrs) => labels.get(attrs.id ?? "")?.label || labels.get(attrs.name ?? "")?.label || attrs.name || attrs.id || "";
  const starredFor = (attrs) => Boolean(labels.get(attrs.id ?? "")?.starred);

  rest.replace(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi, (full, attrText, inner) => {
    const attrs = parseAttrs(attrText);
    controls.push(controlFrom(attrs, labelFor(attrs), { kind: "select", options: parseOptions(inner) }));
    return "";
  });
  rest.replace(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi, (full, attrText) => {
    const attrs = parseAttrs(attrText);
    controls.push(controlFrom(attrs, labelFor(attrs), { kind: "textarea", required: isRequiredAttr(attrs) || starredFor(attrs) }));
    return "";
  });
  rest.replace(/<input\b([^>]*?)\/?>/gi, (full, attrText) => {
    const attrs = parseAttrs(attrText);
    const type = (attrs.type ?? "text").toLowerCase();
    if (type === "hidden" || type === "submit" || type === "button") return "";
    const kind = type === "file" ? "file" : type === "password" ? "password" : type === "checkbox" ? "checkbox" : type === "radio" ? "radio" : "text";
    controls.push(controlFrom(attrs, labelFor(attrs), { kind, required: isRequiredAttr(attrs) || starredFor(attrs) }));
    return "";
  });
  return controls;
}

/**
 * @param {string} html
 */
function parseButtons(html) {
  const buttons = [];
  const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  let match;
  while ((match = re.exec(html))) {
    const attrs = parseAttrs(match[1]);
    if (String(attrs["aria-haspopup"] ?? "").toLowerCase() === "listbox") continue;
    buttons.push({
      type: (attrs.type ?? "submit").toLowerCase(),
      action: attrs["data-action"] ?? "",
      text: textContent(match[2]),
      id: attrs.id ?? "",
      automationId: attrs["data-automation-id"] ?? "",
    });
  }
  return buttons;
}

/**
 * @param {string} text
 */
function isContinueText(text) {
  return /save and continue|^continue$|^next$/i.test(String(text ?? "").trim());
}

/**
 * Only an explicit Submit counts. Workday's Review page reuses the footer
 * "next" button with the text "Submit"; a bare type="submit" (dropdowns,
 * "Add", "Select files") is not a final Submit.
 * @param {{ action?: string, text?: string, type?: string, automationId?: string }} button
 */
function isSubmitButton(button) {
  if (NON_SUBMIT_AUTOMATION_IDS.has(button.automationId ?? "")) return false;
  if (button.action === "submit" || button.automationId === "submitButton") return true;
  return /^submit(\s+application)?$/i.test(String(button.text ?? "").trim());
}

/**
 * @param {{ action?: string, text?: string, type?: string, automationId?: string }} button
 */
function buttonRole(button) {
  const text = String(button.text ?? "").trim();
  if (button.action === "create-account" || button.automationId === "createAccountSubmitButton" || /^create account$/i.test(text)) return "account";
  if (button.action === "sign-in" || button.automationId === "signInSubmitButton" || /^sign in$/i.test(text)) return "sign-in";
  if (isSubmitButton(button)) return "submit";
  if (button.action === "continue" || isContinueText(text)) return "continue";
  return "other";
}

/**
 * @param {{ action?: string, text?: string, automationId?: string }} button
 */
function buttonSelector(button) {
  if (button.action) return `button[data-action="${button.action}"]`;
  if (button.automationId) return `button[data-automation-id="${button.automationId}"]`;
  if (button.id) return `#${button.id}`;
  return "button";
}

/**
 * @param {{ id?: string, name?: string, kind?: string }} control
 * @param {string} [optionValue]
 */
function controlSelector(control, optionValue) {
  if ((control.kind === "radio" || control.kind === "checkbox") && control.name && optionValue != null) {
    return `input[name="${control.name}"][value="${optionValue}"]`;
  }
  if (control.id) return /^[A-Za-z_][\w-]*$/.test(control.id) ? `#${control.id}` : `[id="${control.id}"]`;
  if (control.name) return `[name="${control.name}"]`;
  return null;
}

/**
 * @param {object[]} buttons
 * @param {boolean} clickContinue
 */
function planClicks(buttons, clickContinue, clickSubmit = false) {
  return buttons.map((button) => {
    const role = buttonRole(button);
    return {
      role,
      selector: buttonSelector(button),
      text: button.text,
      click: (clickContinue && role === "continue") || (clickSubmit && role === "submit"),
    };
  });
}

/**
 * @param {string} label
 */
function controlPause(control) {
  if (control.kind === "password" || control.inputType === "password") return "authentication";
  const label = String(control.label ?? "");
  if (/gender|race|ethnicity|veteran|disability|hispanic|latino|voluntary disclosure|self-identif/i.test(label)) return "demographic";
  if (/i agree|terms of use|terms and conditions|privacy policy|\backnowledge\b|\bi consent\b|\bconsent to\b|\bi certify\b|\bcertify that\b|\battest/i.test(label)) return "legal-attestation";
  if (/verification code|one-time (?:code|passcode)|\bpasscode\b|^code$/i.test(label) || /one-time-code/i.test(control.autocomplete ?? "")) return "mfa";
  if (/passport|government issued id|driver'?s license/i.test(label)) return "government-id";
  if (/why (?:do )?you (?:want to )?work|in your own words|cover letter/i.test(label)) return "judgment";
  if (/desired (?:salary|compensation)|compensation expectation|pay expectation/i.test(label)) return "ambiguous-compensation";
  return null;
}

/**
 * @param {string} html
 */
function hasCaptcha(html) {
  // A CAPTCHA script loaded on every page is not a challenge; only a rendered
  // widget or iframe is.
  return /g-recaptcha|h-captcha|hcaptcha|cf-turnstile|data-testid=["']captcha|recaptcha|arkoselabs|funcaptcha|<iframe\b[^>]*\b(?:src|title)\s*=\s*["'][^"']*captcha/i.test(renderedMarkup(html));
}

/**
 * Markup that can render: scripts, link and meta tags, and unrendered
 * templates are dropped by a scan (declarative shadow roots stay).
 * @param {unknown} html
 */
function renderedMarkup(html) {
  const source = String(html ?? "");
  const out = [];
  let i = 0;
  while (i < source.length) {
    if (source.startsWith("<!--", i)) {
      const end = source.indexOf("-->", i + 4);
      i = end === -1 ? source.length : end + 3;
      out.push(" ");
      continue;
    }
    if (isNamedTagAt(source, i, "script")) {
      i = skipRawTextElement(source, i, "script");
      out.push(" ");
      continue;
    }
    // Only the opening tag (bounded) is checked for a declarative shadow root.
    if (isNamedTagAt(source, i, "template")
      && !/\bshadowroot(?:mode)?\s*=/i.test(source.slice(i, Math.min(skipTag(source, i), i + 2048)))) {
      i = skipRawTextElement(source, i, "template");
      out.push(" ");
      continue;
    }
    if (isNamedTagAt(source, i, "link") || isNamedTagAt(source, i, "meta")) {
      i = skipTag(source, i);
      out.push(" ");
      continue;
    }
    out.push(source[i]);
    i += 1;
  }
  return out.join("");
}

/**
 * @param {object} profile
 */
function splitName(profile) {
  if (profile.firstName || profile.lastName) {
    return { firstName: String(profile.firstName ?? "").trim(), lastName: String(profile.lastName ?? "").trim() };
  }
  const parts = String(profile.name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { firstName: parts[0] ?? "", lastName: "" };
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

/**
 * @param {object} profile
 * @param {string[]} keys
 */
function firstProfileString(profile, keys) {
  for (const key of keys) {
    const value = String(profile?.[key] ?? "").trim();
    if (value) return value;
  }
  return "";
}

/**
 * The city of a "City, Region" location ("Austin, TX" gives "Austin"). "India",
 * "Remote (US)" or "Remote, US" has no city, so the planner asks instead.
 * @param {unknown} location
 */
function cityFromLocation(location) {
  const city = /^\s*([^,()]+?)\s*,\s*[^,]+/.exec(String(location ?? ""))?.[1] ?? "";
  return /\b(?:remote|anywhere|hybrid|worldwide|global|on-?site|wfh)\b/i.test(city) ? "" : city;
}

function profileValue(profile, key) {
  const name = splitName(profile ?? {});
  const job = Array.isArray(profile?.experience) ? profile.experience[0] : null;
  const school = Array.isArray(profile?.education) ? profile.education[0] : null;
  const values = {
    firstName: name.firstName,
    lastName: name.lastName,
    email: profile?.email ?? "",
    phone: profile?.phone ?? "",
    phoneType: profile?.phoneType ?? profile?.phoneDeviceType ?? "",
    countryPhoneCode: profile?.countryPhoneCode ?? "",
    phoneExtension: profile?.phoneExtension ?? "",
    // Only a two-letter code is taken from location ("Austin, TX" gives "TX"), so
    // "Pune, India" never partial-matches a state such as "Indiana".
    state: profile?.state ?? profile?.region ?? (/^[^,]+,\s*([A-Z]{2})\s*$/.exec(String(profile?.location ?? ""))?.[1] ?? ""),
    heardAbout: profile?.heardAbout ?? "",
    // Street lines are not profile.location. That field is only a city or country.
    streetAddress: firstProfileString(profile, ["streetAddress", "addressLine1", "addressLine", "street"]),
    addressLine2: firstProfileString(profile, ["addressLine2"]),
    location: profile?.location ?? profile?.city ?? "",
    // A city field takes only the city of a "City, Region" location ("Austin, TX"
    // gives "Austin"). "India" or "Remote (US)" is not a city, so it asks instead.
    city: profile?.city ?? cityFromLocation(profile?.location),
    country: profile?.country ?? "",
    postalCode: profile?.postalCode ?? "",
    linkedin: profile?.linkedin ?? "",
    jobTitle: job?.title ?? profile?.currentTitle ?? "",
    company: job?.company ?? "",
    startDate: job?.start ?? "",
    school: school?.school ?? "",
    degree: school?.degree ?? "",
  };
  return String(values[key] ?? "").trim();
}

/** Negation may have a few words between "not" and the status it cancels. */
const AUTHORIZATION_NEGATION = Object.freeze([
  /\bunauthorized\b/,
  /\bno authorization\b/,
  /\bineligible\b/,
  /\bnot\b(?:\s+\w+){0,5}\s+authorized\b/,
  /\bnot\b(?:\s+\w+){0,5}\s+eligible\b/,
  /\bnot\b(?:\s+\w+){0,5}\s+citizen\b/,
]);

/**
 * A sponsorship requirement does not answer "are you authorized?".
 * "will not require sponsorship" is not this phrase.
 * @param {string} value
 */
function mentionsSponsorshipRequirement(value) {
  if (/\bnot\b(?:\s+\w+){0,3}\s+require\b/.test(value)) return false;
  return /\b(?:will|would)\s+require\s+sponsorship\b/.test(value)
    || /\brequires?\s+sponsorship\b/.test(value);
}

/**
 * @param {object} profile
 * @returns {"yes" | "no" | null}
 */
function authorizationChoice(profile) {
  const value = String(profile?.workAuthorization ?? "").trim().toLowerCase();
  if (!value || /unclear|unknown|\bask\b/.test(value)) return null;
  if (AUTHORIZATION_NEGATION.some((pattern) => pattern.test(value))) return "no";
  if (mentionsSponsorshipRequirement(value)) return null;
  if (/\b(?:authorized|citizen|permanent resident|green card)\b/.test(value)) return "yes";
  return null;
}

/**
 * @param {string} iso
 */
function isCalendarDate(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * Native date inputs need YYYY-MM-DD. A month-only value becomes the first of that month.
 * @param {string} raw
 * @returns {string | null}
 */
function dateInputValue(raw) {
  const text = String(raw ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return isCalendarDate(text) ? text : null;
  const month = /^(\d{4})-(\d{2})$/.exec(text);
  if (!month) return null;
  const normalized = `${month[1]}-${month[2]}-01`;
  return isCalendarDate(normalized) ? normalized : null;
}

/**
 * @param {object} profile
 */
function previousWorkerChoice(profile) {
  const value = profile?.previouslyEmployedHere;
  if (value === true) return "yes";
  if (value === false) return "no";
  const text = String(value ?? "").trim().toLowerCase();
  return text === "yes" || text === "no" ? text : null;
}

/**
 * @param {object} profile
 */
function sponsorshipChoice(profile) {
  if (profile?.requiresSponsorship === true) return "yes";
  if (profile?.requiresSponsorship === false) return "no";
  const value = String(profile?.requiresSponsorship ?? "").trim().toLowerCase();
  if (value === "yes" || value === "no") return value;
  return null;
}

/**
 * Pick the one option that names the fact exactly (label or value, after
 * fixed aliases). Never a substring: "MA" must not pick "Alabama", nor "US"
 * "Australia". No single exact match gives null, and the caller asks.
 * @param {{ kind: string, options?: { value: string, label: string }[] }} control
 * @param {string} desired
 * @param {{ key?: string, profile?: object }} [context]
 */
function matchChoice(control, desired, context = {}) {
  const key = context.key ?? "";
  const profile = context.profile ?? {};
  const wants = new Set(choiceAliases(key, desired, profile).map(normChoice).filter(Boolean));
  if (!wants.size) return null;
  const options = (control.options ?? []).filter((option) => String(option.value ?? "").trim());
  const exact = options.filter((option) => wants.has(normChoice(option.value)) || wants.has(normChoice(option.label)));
  if (exact.length === 1) return exact[0].value;
  if (exact.length > 1) {
    const byLabel = exact.filter((option) => wants.has(normChoice(option.label)));
    return byLabel.length === 1 ? byLabel[0].value : null;
  }
  // Yes/no questions: "Yes, I am authorized" starts with the word "yes".
  if (key === "yesno") {
    const [want] = wants;
    const lead = options.filter((option) => normChoice(option.label).split(" ")[0] === want);
    return lead.length === 1 ? lead[0].value : null;
  }
  // Country phone code: the one option naming the candidate's country,
  // e.g. "United States of America (+1)", never the first "+1" in the list.
  if (key === "countryPhoneCode") {
    const country = String(profile.country ?? "").trim();
    if (!country) return null;
    const names = new Set(choiceAliases("country", country, profile).map(normChoice));
    const code = normChoice(desired).replace(/^\+/, "");
    const named = options.filter((option) => {
      const label = normChoice(option.label);
      const name = label.replace(/\s*\+?\d[\d ]*$/, "").trim();
      return names.has(name) && (!code || label.endsWith(code));
    });
    return named.length === 1 ? named[0].value : null;
  }
  return null;
}

/** @param {unknown} value */
function normChoice(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[()]/g, " ")
    .replace(/[.,]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const US_STATES = Object.freeze({
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut",
  DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
  IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland",
  MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana",
  NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
  NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania",
  PR: "Puerto Rico", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas",
  UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
});

const CA_PROVINCES = Object.freeze({
  AB: "Alberta", BC: "British Columbia", MB: "Manitoba", NB: "New Brunswick", NL: "Newfoundland and Labrador",
  NS: "Nova Scotia", NT: "Northwest Territories", NU: "Nunavut", ON: "Ontario", PE: "Prince Edward Island",
  QC: "Quebec", SK: "Saskatchewan", YT: "Yukon",
});

const COUNTRY_ALIASES = Object.freeze([
  ["us", "usa", "united states", "united states of america", "u s", "u s a"],
  ["uk", "united kingdom", "great britain", "united kingdom of great britain and northern ireland"],
  ["uae", "united arab emirates"],
]);

/**
 * Spellings of one fact that mean the same option. Nothing here is a guess:
 * a two-letter code names exactly one US state (or Canadian province when the
 * profile country is Canada), and the country aliases are fixed.
 * @param {string} key
 * @param {string} desired
 * @param {object} profile
 */
function choiceAliases(key, desired, profile) {
  const value = String(desired ?? "").trim();
  const out = [value];
  if (key === "state" && /^[A-Za-z]{2}$/.test(value)) {
    // "TN" is Tennessee only in the US; in India it is Tamil Nadu. Expand a code
    // only when the profile country says which list it belongs to.
    const code = value.toUpperCase();
    const country = normChoice(profile?.country ?? "");
    const name = COUNTRY_ALIASES[0].includes(country)
      ? US_STATES[code]
      : /^(?:ca|can|canada)$/.test(country) ? CA_PROVINCES[code] : undefined;
    if (name) out.push(name);
  }
  if (key === "country") {
    const group = COUNTRY_ALIASES.find((names) => names.includes(normChoice(value)));
    if (group) out.push(...group);
  }
  return out;
}

/**
 * @param {string} blocker
 * @param {string} step
 */
function pauseKind(blocker, step) {
  if (blocker === "authentication" && step === "create-account") return "account-creation";
  if (blocker === "authentication") return "sign-in";
  if (blocker === "mfa") return "email-verification";
  if (blocker === "legal-attestation") return "legal";
  if (blocker === "demographic") return "demographic";
  if (blocker === "captcha") return "captcha";
  return blocker;
}

/**
 * @param {string[]} blockers
 */
function highestPause(blockers) {
  for (const id of PAUSE_PRIORITY) {
    if (blockers.includes(id)) return id;
  }
  return null;
}

/**
 * @param {string} blocker
 * @param {string} step
 * @param {string} pageUrl
 * @param {{ label: string }[]} judgmentControls
 */
function attentionFor(blocker, step, pageUrl, judgmentControls) {
  const spec = FILL_PAUSE_ATTENTION[blocker] ?? FILL_PAUSE_ATTENTION.authentication;
  const questions = blocker === "judgment"
    ? judgmentControls.slice(0, 4).map((control) => ({
      prompt: control.label,
      kind: /why/i.test(control.label) ? "why-us" : "judgment",
      required: true,
    }))
    : [];
  return {
    url: pageUrl,
    stage: spec.stage,
    blocker: spec.blocker,
    requiredActions: [...spec.requiredActions],
    ...(questions.length ? { questions } : {}),
    pauseKind: pauseKind(blocker, step),
  };
}

/**
 * Remove page chrome (progress bar, job title, back link, header sign-in) so
 * "Sign In" in the progress bar or "Review" in a job title never drives a pause.
 * @param {string} html
 */
function stripChrome(html) {
  let out = String(html ?? "");
  for (const id of CHROME_AUTOMATION_IDS) {
    const re = new RegExp(`<(ol|ul|h1|h2|h3|a|button|nav|header)\\b[^>]*\\bdata-automation-id\\s*=\\s*["']${id}["'][^>]*>[\\s\\S]*?<\\/\\1>`, "gi");
    out = out.replace(re, " ");
  }
  return out;
}

/**
 * @param {string} scope
 * @returns {{ step: string, label: string } | null}
 */
function progressStep(scope) {
  const match = scope.match(/<li\b[^>]*\bdata-automation-id\s*=\s*["']progressBarActiveStep["'][^>]*>([\s\S]*?)<\/li>/i);
  if (!match) return null;
  const label = textContent(match[1]).replace(/\b(?:current\s+)?step\s+\d+\s+of\s+\d+\b/gi, "").trim();
  for (const [step, pattern] of STEP_FROM_PROGRESS) {
    if (pattern.test(label)) return { step, label };
  }
  return { step: "unknown", label };
}

/**
 * @param {Record<string, string>} mainAttrs
 * @param {string} scope
 * @param {string} body
 */
function detectStep(mainAttrs, scope, body) {
  if (mainAttrs["data-step"]) return mainAttrs["data-step"];
  if (/\bdata-automation-id\s*=\s*["']applyManually["']/i.test(scope)) return "start-application";
  const text = textContent(body);
  const hasFields = /<(?:input|select|textarea)\b/i.test(body);
  const hasSubmit = parseButtons(body).some((button) => buttonRole(button) === "submit");
  if (WORKDAY_CONFIRMATION_TEXT.test(text) && !WORKDAY_ALREADY_APPLIED.test(text) && !hasFields && !hasSubmit) return "confirmation";
  if (VERIFY_ACCOUNT.test(text) || CODE_INPUT.test(body)) return "verify-account";
  const progress = progressStep(scope);
  if (progress && progress.step !== "unknown") {
    if (progress.step === "sign-in" && /createAccountSubmitButton|verifyPassword|createAccountCheckbox/i.test(scope)) {
      return "create-account";
    }
    return progress.step;
  }
  return stepFromText(body);
}

/**
 * Workday's "Errors Found" banner. The agent fixes the named fields (asking the
 * candidate for any missing fact) and plans the page again.
 * @param {string} body
 */
function pageErrors(body) {
  const errors = [];
  const re = /<(div|p|span|li)\b[^>]*\bdata-automation-id\s*=\s*["'](?:errorMessage|inputAlert)["'][^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = re.exec(body)) && errors.length < 8) {
    const text = textContent(match[2]);
    if (text) errors.push(text);
  }
  if (!errors.length && /\berrors? found\b/i.test(textContent(body))) errors.push("Errors Found");
  return errors;
}

const RESUME_TEXT = /r[eé]sum[eé]|curriculum vitae|\bcv\b/i;
const RESUME_RULE = FILL_RULES.find((rule) => rule.key === "resume");

/**
 * @param {string} raw
 * @returns {{ month: string, day: string, year: string } | null}
 */
function dateParts(raw) {
  const text = String(raw ?? "").trim();
  const full = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (full) return isCalendarDate(text) ? { year: full[1], month: full[2], day: full[3] } : null;
  const month = /^(\d{4})-(\d{2})$/.exec(text);
  if (!month || !isCalendarDate(`${month[1]}-${month[2]}-01`)) return null;
  return { year: month[1], month: month[2], day: "" };
}

/**
 * @param {string} value
 */
function cleanChatText(value) {
  return String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[*_`[\]<>#|]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/**
 * The review-each approve-submit message for a filled Workday Review page
 * (SKILL.md rule 11). It shows the job's `fitSummary.text` exactly as `score`
 * returned it and never writes its own fit reasons.
 *
 * `reminder` (after a reply that was not "submit" or "skip") gives one short
 * line instead of repeating the whole message; `skipped` gives the skip line.
 *
 * @param {{ company?: string, role?: string, fitSummary?: { text?: string, headline?: string } | null, decision?: string, changed?: boolean, reminder?: boolean, skipped?: boolean }} [job]
 */
export function buildWorkdayApprovalMessage(job = {}) {
  const role = cleanChatText(job.role ?? job.title);
  const company = cleanChatText(job.company);
  const title = role && company
    ? `**${role}** at ${company}`
    : role || company
      ? `**${role || company}**`
      : "**This job**";
  if (job.skipped) return `Skipped ${title}. Nothing was sent.`;
  if (job.unbound) {
    return `${title} is filled in your browser and stopped before Submit, but I can't confirm this page belongs to that job, so I won't submit it. Check the page in the open browser tab and click Submit yourself if it's right.`;
  }
  if (job.unconfirmed) {
    return `I clicked Submit for ${title}, but Workday didn't show a confirmation. I won't submit it again. Check your email or your Workday candidate home to see if it arrived.`;
  }
  if (job.reminder && !job.changed) {
    return `${title} is not submitted yet. To send it, reply with just the word **submit**, or **skip** to pass.`;
  }
  const lines = [];
  if (job.changed) lines.push("The Review page changed after you looked at it, so I'm asking again.", "");
  lines.push(`${title}: the Workday application is filled in your browser and stopped before Submit.`, "");
  const fit = typeof job.fitSummary?.text === "string" && job.fitSummary.text.trim() ? job.fitSummary.text : null;
  lines.push(fit ?? "Fit reasons are not available for this job.", "");
  // The ask line points at the fit points above, so it needs fit text to point at.
  const ask = Boolean(fit) && (job.decision === "ask" || job.fitSummary?.headline === "No fit score");
  lines.push(ask
    ? "Check the points above on the page, then reply **submit** to send it or **skip** to pass."
    : "Look over the Review page, then reply **submit** to send it or **skip** to pass.");
  return lines.join("\n");
}

/**
 * Exact reply check. Only "submit" or "skip" (any case, optional bold or a
 * trailing full stop) count. "yes", "ok", "go ahead", "submit all" do not.
 * @param {unknown} reply
 * @returns {"submit" | "skip" | null}
 */
export function normalizeApprovalReply(reply) {
  if (typeof reply !== "string") return null;
  // Only wrapping markup comes off ("**submit**", "submit."); "s*u*b*m*i*t" is not "submit".
  const text = reply
    .normalize("NFKC")
    .trim()
    .replace(/^[*_`"'“”‘’]+/u, "")
    .replace(/[*_`"'“”‘’.!]+$/u, "")
    .trim()
    .toLowerCase();
  if (text === "submit") return "submit";
  if (text === "skip") return "skip";
  return null;
}

/**
 * Hash of the Review page: the job title heading, the page path (which names
 * the requisition) and the visible answers. The approval names this hash, so a
 * reply for one job never submits another, and a page that changed after the
 * candidate looked at it needs a fresh reply.
 * @param {string} html
 * @param {string} [pageUrl]
 */
export function workdayReviewFingerprint(html, pageUrl = "") {
  return reviewBinding(html, pageUrl).fingerprint;
}

/**
 * @param {string} html
 * @param {string} [pageUrl]
 * @returns {{ fingerprint: string, bound: boolean }}
 */
function reviewBinding(html, pageUrl = "") {
  const source = String(html ?? "");
  const main = source.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const scope = main ? main[1] : source;
  const heading = scope.match(/<(h1|h2|h3|div|span)\b[^>]*\bdata-automation-id\s*=\s*["']jobTitleHeading["'][^>]*>([\s\S]*?)<\/\1>/i);
  let path = "";
  try {
    path = pageUrl ? new URL(String(pageUrl)).pathname.toLowerCase() : "";
  } catch {
    path = String(pageUrl).split(/[?#]/)[0].toLowerCase();
  }
  const text = textContent(stripChrome(scope)).toLowerCase();
  const title = heading ? textContent(heading[2]).toLowerCase() : "";
  const fingerprint = `wd-review-${createHash("sha256").update(JSON.stringify([title, path, text])).digest("hex").slice(0, 16)}`;
  // Without a job title or a page path, two jobs with the same answers share a
  // hash, so the approval cannot be tied to one job.
  // A path binds only when it names one job: a /job/ segment or a requisition id.
  return { fingerprint, bound: Boolean(title) || /\/(?:job\/[^/]+|details)\/[^/]*_[a-z]*-?\d{3,}(?:[-_]\d+)?(?:\/|$)/i.test(path) };
}

/**
 * @param {{ reply?: unknown, reviewFingerprint?: string, approval?: string, mode?: string } | null | undefined} approval
 * @param {string} fingerprint
 */
function approvalStatus(approval, fingerprint) {
  if (!approval || typeof approval !== "object") return "awaiting_reply";
  // Only a per-job "APPROVE SUBMIT" (or no label) counts. A standing or
  // routine-auto authorization, in any spelling, never covers Workday.
  const label = String(approval.approval ?? "").trim();
  if ((label && label !== "APPROVE SUBMIT") || String(approval.mode ?? "").trim().toLowerCase() === "routine-auto") {
    return "review_each_only";
  }
  if (approval.reply == null || String(approval.reply).trim() === "") return "awaiting_reply";
  const reply = normalizeApprovalReply(approval.reply);
  if (reply === "skip") return "skipped";
  if (reply !== "submit") return "not_explicit";
  if (typeof approval.reviewFingerprint !== "string" || !approval.reviewFingerprint) return "fingerprint_missing";
  if (approval.reviewFingerprint !== fingerprint) return "page_changed";
  return "approved";
}

const APPROVAL_NOTES = Object.freeze({
  awaiting_reply: "Send approval.message in chat and wait. Do not click Submit.",
  not_explicit: "That reply was not \"submit\" or \"skip\". Ask again with approval.message. Do not click Submit.",
  job_unbound: "This Review page has no job title heading and its pageUrl names no job, so a reply cannot be tied to this job. If the pageUrl was not the full browser URL, plan again with it. Otherwise send approval.message: the candidate checks the page and clicks Submit. Do not click Submit.",
  fingerprint_missing: "The approval has no reviewFingerprint, so it cannot be tied to this Review page. Send approval.message and pass its reviewFingerprint with the candidate's reply. Do not click Submit.",
  page_changed: "The Review page changed after the candidate looked at it. Ask again with approval.message. Do not click Submit.",
  review_each_only: "Workday submits are review-each only. A standing or routine-auto authorization never covers them. Ask in chat with approval.message.",
  submit_button_missing: "No Submit button was found on this page. Do not submit; look at the page again.",
});

/** @param {{ job?: unknown }} input */
function jobOf(input) {
  return input.job && typeof input.job === "object" ? input.job : {};
}

/**
 * @param {{ base: object, body: string, buttons: object[], unfilledRequired: object[], input: object }} context
 */
function reviewPlan({ base, scope, buttons, unfilledRequired, input }) {
  const { fingerprint, bound } = reviewBinding(scope, base.pageUrl);
  // Submit was already clicked and the page did not move on: never click again.
  if (input.submitClickedAfterApproval === true) {
    return {
      ...base,
      action: "submit_clicked_unconfirmed",
      fills: [],
      unfilledRequired,
      clicks: planClicks(buttons, false),
      attention: null,
      reviewFingerprint: fingerprint,
      approval: { needed: false, status: "submit_clicked", message: buildWorkdayApprovalMessage({ ...jobOf(input), unconfirmed: true }) },
      note: "Submit was already clicked for this job and Workday shows no confirmation. Do not click Submit again. Treat it as sent but unconfirmed (cloud intent-sent), record nothing as confirmed, and send approval.message.",
    };
  }
  let status = approvalStatus(input.approval, fingerprint);
  if (!bound && (status === "approved" || status === "awaiting_reply")) status = "job_unbound";
  const submitIndex = buttons.findIndex((button) => buttonRole(button) === "submit");
  if (status === "approved" && submitIndex === -1) status = "submit_button_missing";
  const job = jobOf(input);

  if (status === "skipped") {
    return {
      ...base,
      action: "skip",
      fills: [],
      unfilledRequired,
      clicks: planClicks(buttons, false),
      attention: null,
      reviewFingerprint: fingerprint,
      approval: { needed: false, status, message: buildWorkdayApprovalMessage({ ...job, skipped: true }) },
    };
  }
  if (status === "approved") {
    const clicks = planClicks(buttons, false).map((click, index) => ({ ...click, click: index === submitIndex }));
    return {
      ...base,
      action: "submit",
      fills: [],
      unfilledRequired,
      clicks,
      attention: null,
      reviewFingerprint: fingerprint,
      approval: { needed: false, status, reviewFingerprint: fingerprint },
      next: [
        "Click Submit once.",
        "Plan the next page with submitClickedAfterApproval: true.",
        "Record the submission only after visible confirmation. If confirmation is missing or unclear, treat it as sent but unconfirmed (cloud intent-sent) and never retry.",
      ],
    };
  }
  return {
    ...base,
    action: "stop_before_submit",
    fills: [],
    unfilledRequired,
    clicks: planClicks(buttons, false),
    attention: null,
    reviewFingerprint: fingerprint,
    approval: {
      needed: true,
      status,
      reviewFingerprint: fingerprint,
      replyOptions: ["submit", "skip"],
      message: buildWorkdayApprovalMessage({ ...job, unbound: status === "job_unbound", changed: status === "page_changed", reminder: status === "not_explicit" }),
      note: APPROVAL_NOTES[status],
    },
  };
}

/**
 * @param {{
 *   pageUrl?: string,
 *   pageHtml?: string,
 *   html?: string,
 *   profile?: object,
 *   resolvedBlockers?: string[],
 *   job?: { company?: string, role?: string, fitSummary?: object, decision?: string },
 *   approval?: { reply?: string, reviewFingerprint?: string, approval?: string, mode?: string },
 *   submitClickedAfterApproval?: boolean,
 * }} input
 */
export function planWorkdayFill(input = {}) {
  const pageUrl = String(input.pageUrl ?? input.url ?? "");
  const html = String(input.pageHtml ?? input.html ?? "");
  const profile = input.profile ?? {};
  const resolved = new Set(Array.isArray(input.resolvedBlockers) ? input.resolvedBlockers : []);
  const main = html.match(/<main\b([^>]*)>([\s\S]*?)<\/main>/i);
  const mainAttrs = main ? parseAttrs(main[1]) : {};
  const scope = main ? main[2] : html;
  const body = stripChrome(scope);
  const step = detectStep(mainAttrs, scope, body);
  const controls = parseFormControls(body);
  const buttons = parseButtons(body);
  const pageText = textContent(body);
  const base = {
    adapterId: "workday",
    step,
    pageUrl,
    submitted: false,
    recordSubmission: false,
    ledgerEntry: null,
    telemetryEvent: null,
    note: "Workday: fill each step and stop on Review. Submit only after the candidate replies \"submit\" to the review-each message for this Review page. Record only after visible confirmation.",
  };

  if (step === "start-application") {
    const choices = [
      ["applyManually", "apply-manually", true],
      ["autofillWithResume", "avoid", false],
      ["useMyLastApplication", "avoid", false],
      ["applyWithLinkedIn", "avoid", false],
    ].filter(([id]) => new RegExp(`data-automation-id\\s*=\\s*["']${id}["']`, "i").test(scope));
    return {
      ...base,
      action: "start_application",
      fills: [],
      unfilledRequired: [],
      clicks: choices.map(([id, role, click]) => ({ role, selector: `[data-automation-id="${id}"]`, text: id, click })),
      attention: null,
    };
  }

  if (step === "confirmation") {
    const clicked = input.submitClickedAfterApproval === true;
    return {
      ...base,
      action: clicked ? "confirmed" : "confirmation_unverified",
      submitted: clicked,
      recordSubmission: clicked,
      ledgerApproval: clicked ? "APPROVE SUBMIT" : null,
      fills: [],
      unfilledRequired: [],
      clicks: [],
      attention: null,
      note: clicked
        ? "Visible confirmation after the candidate replied \"submit\". Record it with ledger add and approval \"APPROVE SUBMIT\"."
        : "Confirmation text without a Submit click after the candidate's reply. Record nothing.",
    };
  }

  let pauses = [];
  if (step === "create-account" || step === "sign-in") pauses.push("authentication");
  if (step === "verify-account") pauses.push("mfa");
  if (step === "voluntary-disclosures") pauses.push("demographic");
  // CAPTCHA and sign-in dialogs can render outside <main>; check the whole page.
  const captcha = hasCaptcha(html);
  if (captcha) pauses.push("captcha");
  const outsideMain = main ? renderedMarkup(html.replace(main[0], " ")) : "";
  if (/<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(outsideMain)) pauses.push("authentication");

  // Review shows earlier answers, so only live challenges (CAPTCHA, sign-in, MFA) pause there.
  const absolute = detectAbsoluteBlockers({
    pageText,
    matchedBlockerSelectors: captcha ? ["captcha"] : [],
  }, { mode: step === "review" ? "resume" : "pause" });
  for (const hint of absolute.blockers) {
    const mapped = BLOCKER_FROM_HINT[hint];
    if (mapped) pauses.push(mapped);
  }

  const fills = [];
  const unfilledRequired = [];
  const judgmentControls = [];
  const missing = (control) => {
    if (control.required) unfilledRequired.push({ name: control.name || control.id, label: control.label });
  };

  for (const control of controls) {
    const sensitive = controlPause(control);
    if (sensitive) {
      pauses.push(sensitive);
      if (sensitive === "judgment") judgmentControls.push(control);
      continue;
    }
    let rule = FILL_RULES.find((candidate) => candidate.re.test(control.label)
      && (!candidate.idRe || candidate.idRe.test(`${control.id} ${control.name}`)));
    if (!rule && control.kind === "file" && RESUME_TEXT.test(pageText)) rule = RESUME_RULE;
    if (!rule) {
      if (!(control.kind === "listbox" && control.currentValue)) missing(control);
      continue;
    }
    if (rule.upload || control.kind === "file") {
      if (!rule.upload) {
        missing(control);
        continue;
      }
      fills.push({
        name: control.name || control.id,
        id: control.id || null,
        label: RESUME_RULE.re.test(control.label) && /\s|\//.test(control.label) ? control.label : "Resume/CV",
        category: "resume",
        action: "upload_canonical_resume",
        selector: controlSelector(control),
      });
      continue;
    }

    let desired = "";
    if (rule.choice) {
      const choice = rule.choice === "sponsorship"
        ? sponsorshipChoice(profile)
        : rule.choice === "previousWorker"
          ? previousWorkerChoice(profile)
          : authorizationChoice(profile);
      if (!choice) {
        if (rule.choice === "previousWorker") missing(control);
        else if (control.required) pauses.push("ambiguous-authorization");
        continue;
      }
      desired = choice;
    } else {
      desired = profileValue(profile, rule.key);
    }

    if (!desired) {
      if (!(control.kind === "listbox" && control.currentValue)) missing(control);
      continue;
    }

    if (control.kind === "date-parts") {
      const parts = dateParts(desired);
      const needed = Object.keys(control.parts ?? {});
      if (!parts || needed.some((part) => !parts[part])) {
        missing(control);
        continue;
      }
      for (const part of needed) {
        fills.push({
          name: `${control.id || rule.key}:${part}`,
          id: null,
          label: `${control.label} (${part})`,
          category: rule.category,
          action: "fill",
          value: parts[part],
          selector: control.parts[part],
        });
      }
      continue;
    }

    if (control.kind === "listbox") {
      const known = control.options.length > 0;
      const selected = known ? matchChoice(control, desired, { key: rule.choice ? "yesno" : rule.key, profile }) : desired;
      if (!selected) {
        if (!control.currentValue) missing(control);
        continue;
      }
      const option = known ? control.options.find((candidate) => candidate.value === selected) : null;
      const spelled = rule.key === "state" ? choiceAliases("state", desired, profile).at(-1) : desired;
      const optionText = option?.label ?? (rule.choice ? desired.charAt(0).toUpperCase() + desired.slice(1) : spelled);
      fills.push({
        name: control.name || control.id,
        id: control.id || null,
        label: control.label,
        category: rule.category,
        action: known ? "select" : "choose_option",
        value: known ? selected : optionText,
        optionText,
        selector: controlSelector(control),
        ...(known ? {} : { verify: "Open the list and pick the option whose text is exactly this. If none is, leave it and ask the candidate; never pick a near match." }),
      });
      continue;
    }

    let selected = control.kind === "select" || rule.choice
      ? matchChoice(control, desired, { key: rule.choice ? "yesno" : rule.key, profile })
      : desired;
    if (selected && control.inputType === "date") selected = dateInputValue(selected);
    if (!selected) {
      if (rule.choice && rule.choice !== "previousWorker" && control.required) pauses.push("ambiguous-authorization");
      else missing(control);
      continue;
    }
    fills.push({
      name: control.name || control.id,
      id: control.id || null,
      label: control.label,
      category: rule.category,
      action: control.kind === "select" || rule.choice ? "select" : "fill",
      value: selected,
      selector: controlSelector(control, control.kind === "select" ? undefined : rule.choice ? selected : undefined),
    });
  }

  // The candidate completes the whole self-identification page, consent box included.
  if (step === "voluntary-disclosures") {
    pauses = pauses.filter((pause) => NEVER_AUTO_RESOLVE.has(pause) || pause === "demographic");
  }

  // After the Submit click, a page that is neither a confirmation nor the Review
  // page (an "already applied" notice, a blank page) is sent but unconfirmed.
  // A live challenge (CAPTCHA, sign-in, MFA, session timeout) pauses instead, so
  // the candidate can finish it; the application may not have gone through.
  if (input.submitClickedAfterApproval === true && step !== "review"
    && !pauses.some((pause) => NEVER_AUTO_RESOLVE.has(pause))
    && !buttons.some((button) => buttonRole(button) === "submit")) {
    return {
      ...base,
      action: "submit_clicked_unconfirmed",
      fills: [],
      unfilledRequired: [],
      clicks: [],
      attention: null,
      approval: { needed: false, status: "submit_clicked", message: buildWorkdayApprovalMessage({ ...jobOf(input), unconfirmed: true }) },
      note: "Submit was already clicked for this job and Workday shows no confirmation. Do not click Submit again. Treat it as sent but unconfirmed (cloud intent-sent), record nothing as confirmed, and send approval.message.",
    };
  }

  const blocker = highestPause(pauses);
  if (blocker && !(resolved.has(blocker) && !NEVER_AUTO_RESOLVE.has(blocker))) {
    const blockedFills = NEVER_AUTO_RESOLVE.has(blocker) || blocker === "demographic" ? [] : fills;
    const clicked = input.submitClickedAfterApproval === true;
    const kind = pauseKind(blocker, step);
    // #407: sign-in, account, email code and CAPTCHA pauses carry the fixed hand-off message.
    const handoff = buildHandoff({ blocker, pauseKind: kind, ats: "workday", submitClicked: clicked });
    return {
      ...base,
      action: "pause",
      pauseKind: kind,
      fills: blockedFills,
      unfilledRequired,
      clicks: planClicks(buttons, false),
      // #407: after Submit, queue the pause at the submission stage so `attention add`
      // never tells the candidate that nothing was sent.
      attention: clicked
        ? { ...attentionFor(blocker, step, pageUrl, judgmentControls), stage: "submission" }
        : attentionFor(blocker, step, pageUrl, judgmentControls),
      ...(handoff ? { handoff } : {}),
      ...(clicked ? {
        submitClicked: true,
        note: "Submit was already clicked for this job. After the candidate finishes this step, keep planning every later page for this job with submitClickedAfterApproval: true. Never click Submit again.",
      } : {}),
    };
  }

  if (blocker && resolved.has(blocker)) {
    return {
      ...base,
      action: "pause_resolved_skip_sensitive",
      pauseKind: pauseKind(blocker, step),
      fills: blocker === "demographic" ? [] : fills,
      unfilledRequired: [],
      clicks: planClicks(buttons, false),
      attention: null,
    };
  }

  const errors = pageErrors(body);
  if (errors.length) {
    return {
      ...base,
      action: "fix_errors",
      errors,
      fills,
      unfilledRequired,
      clicks: planClicks(buttons, false),
      attention: null,
    };
  }

  const submitButtons = buttons.filter((button) => buttonRole(button) === "submit");
  const continueButton = buttons.some((button) => buttonRole(button) === "continue");
  if (step === "review" || (!continueButton && submitButtons.length)) {
    return reviewPlan({ base, scope, buttons, unfilledRequired, input });
  }

  if (unfilledRequired.length) {
    return {
      ...base,
      action: "needs_profile",
      fills,
      unfilledRequired,
      clicks: planClicks(buttons, false),
      attention: null,
    };
  }

  return {
    ...base,
    action: "fill",
    fills,
    unfilledRequired,
    clicks: planClicks(buttons, true),
    attention: null,
  };
}

/**
 * Attention payload for `attention add --stdin`. Prompts only; never answers,
 * passwords, CAPTCHA tokens, or demographic choices.
 *
 * @param {ReturnType<typeof planWorkdayFill>} plan
 * @param {{ roundId: string, applicationId: string }} ids
 */
export function toAttentionItem(plan, ids) {
  if (!plan?.attention) throw new Error("Workday plan has no attention pause.");
  const item = {
    roundId: ids.roundId,
    applicationId: ids.applicationId,
    url: plan.attention.url || plan.pageUrl,
    stage: plan.attention.stage,
    blocker: plan.attention.blocker,
    requiredActions: [...plan.attention.requiredActions],
  };
  if (plan.attention.questions?.length) item.questions = plan.attention.questions;
  return item;
}

const WALK_STOPS = new Map([
  ["pause", "paused"],
  ["needs_profile", "needs_profile"],
  ["fix_errors", "fix_errors"],
  ["stop_before_submit", "stopped_before_submit"],
  ["skip", "skipped"],
  ["confirmed", "submitted_confirmed"],
  ["confirmation_unverified", "confirmation_unverified"],
  ["submit_clicked_unconfirmed", "submit_clicked_unconfirmed"],
]);

/**
 * Walk already-loaded Workday pages. Does not fetch. Stops on an unresolved
 * pause, a missing required fact, page errors, and on Review unless the
 * candidate's "submit" reply names this exact Review page.
 *
 * @param {{ url: string, html: string }[]} pages
 * @param {object} profile
 * @param {{ resolvedBlockers?: string[], forbidLiveTenants?: boolean, job?: object, approval?: object }} [options]
 */
export function walkWorkdayFill(pages, profile, options = {}) {
  const steps = [];
  let submitClicked = false;
  for (const page of pages) {
    if (options.forbidLiveTenants !== false) assertNotLiveWorkdayTenant(page.url);
    const plan = planWorkdayFill({
      pageUrl: page.url,
      pageHtml: page.html,
      profile,
      resolvedBlockers: options.resolvedBlockers,
      job: options.job,
      approval: options.approval,
      submitClickedAfterApproval: submitClicked,
    });
    steps.push(plan);
    if (plan.action === "submit") submitClicked = true;
    if (WALK_STOPS.has(plan.action)) return finishWalk(WALK_STOPS.get(plan.action), steps);
  }
  return finishWalk(submitClicked ? "submit_clicked_unconfirmed" : "incomplete", steps);
}

/**
 * @param {string} status
 * @param {ReturnType<typeof planWorkdayFill>[]} steps
 */
function finishWalk(status, steps) {
  const clicks = steps.flatMap((step) => step.clicks ?? []);
  const confirmed = steps.some((step) => step.action === "confirmed");
  const last = steps.at(-1);
  return {
    adapterId: "workday",
    status,
    submitted: confirmed,
    recordSubmission: confirmed,
    ledgerApproval: confirmed ? "APPROVE SUBMIT" : null,
    ledgerEntry: null,
    telemetryEvent: null,
    resumeFieldPresent: steps.some((step) => step.fills?.some((fill) => fill.action === "upload_canonical_resume")),
    fieldsFilled: steps.reduce((count, step) => count + (step.fills?.length ?? 0), 0),
    steps,
    clicks,
    submitClicked: steps.some((step) => step.action === "submit"),
    attention: steps.find((step) => step.action === "pause")?.attention ?? null,
    approval: last?.approval ?? null,
    stoppedAt: last?.step ?? null,
  };
}

/**
 * Fixture walk. Refuses live Workday hosts and only reads local HTML.
 *
 * @param {object} profile
 * @param {{ resolvedBlockers?: string[], fixturesDir?: string, pages?: { url: string, html: string }[], job?: object, approval?: object }} [options]
 */
export function runWorkdayFixtureFill(profile, options = {}) {
  const pages = options.pages ?? loadWorkdayFixtures(options.fixturesDir).steps;
  return walkWorkdayFill(pages, profile, {
    resolvedBlockers: options.resolvedBlockers,
    job: options.job,
    approval: options.approval,
    forbidLiveTenants: true,
  });
}
