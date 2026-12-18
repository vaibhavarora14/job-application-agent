// Forgiving argument handling and area-specific usage for the job-application CLI.
// Usage errors only ever echo known command tokens, never caller-supplied values,
// because error messages feed bounded skill_error analytics.
import { stripSnippetSourceArgs } from './install-source.mjs';

export { stripSnippetSourceArgs };

export const COMMAND_USAGE = Object.freeze({
  cloud: 'cloud status | configure --stdin | reconcile [--dry-run] | export [path] | lease-acquire | lease-renew | lease-release | intent-prepare --stdin | intent-sent --stdin | intent-confirm --stdin',
  profile: 'profile set --stdin | migrate --stdin | check | field <name>',
  resume: 'resume import <google-doc-url-or-local-pdf> | import --stdin | path',
  score: 'score --stdin | guard | guard-reset',
  form: 'form open --stdin',
  ledger: 'ledger check|add|outcome|review-ack|delivery|retry --stdin | outcome <application-id-or-url> --status <status> [--note <text>] | close-stale | list [--status <status>] [--company <name>] [--json] | review | deliveries [application-id]',
  autonomy: 'autonomy grant --stdin | status | preview | revoke',
  review: 'review <any> (removed in 3.8.6: a no-op that explains batch review is gone)',
  round: 'round start|lead|source|confirm|complete --stdin | status [round-id] | leads [round-id]',
  sources: 'sources list [--stdin] | jobs [--stdin] | suggest --stdin | pending | sync | sharing status|enable|disable|reset',
  attention: 'attention add|resolve --stdin | list',
  friction: 'friction record --stdin | list',
  telemetry: 'telemetry status|enable|disable|reset | preview|record --stdin | contact status|enable|disable | identity status|enable|disable',
  updates: 'updates check',
  outreach: 'outreach policy status|enable --stdin|disable --stdin | assess|draft|handoff|record|suppress|clear --stdin | list | show <id> | review',
});

export const KNOWN_AREAS = Object.freeze(Object.keys(COMMAND_USAGE));

// Subcommands that read one JSON object from stdin; used for --stdin hints.
const STDIN_ACTIONS = Object.freeze({
  cloud: ['configure', 'intent-prepare', 'intent-sent', 'intent-confirm'],
  profile: ['set', 'migrate'],
  form: ['open'],
  ledger: ['check', 'add', 'outcome', 'review-ack', 'delivery', 'retry'],
  autonomy: ['grant'],
  review: ['stage', 'approve'],
  round: ['start', 'lead', 'source', 'confirm', 'complete'],
  sources: ['suggest'],
  attention: ['add', 'resolve'],
  friction: ['record'],
  telemetry: ['preview', 'record'],
});

const KNOWN_ACTIONS = new Set(Object.values(COMMAND_USAGE)
  .flatMap((line) => line.split(/[\s|]+/))
  .filter((token) => /^[a-z][a-z-]*$/.test(token)));

const HELP = new Set(['help', '--help', '-h']);
const VERSION = new Set(['version', '--version', '-v']);
// Most commands already print JSON, so agents' extra `--json` / `--pretty` flags are no-ops.
// `ledger list` is the exception: plain text unless `--json` is present, so that flag is kept.
const NO_OP_FLAGS = new Set(['--json', '--pretty']);
const ACTION_ALIASES = Object.freeze({
  profile: { show: 'check', status: 'check', get: 'field' },
  autonomy: { show: 'status', check: 'status' },
  attention: { ls: 'list' },
  friction: { ls: 'list' },
  ledger: { submit: 'add', record: 'add', log: 'add' },
});

function profileFieldName(value, profileFields) {
  if (typeof value !== 'string' || !Array.isArray(profileFields)) return null;
  const matches = profileFields.filter((field) => field.toLowerCase() === value.toLowerCase());
  return matches.length === 1 ? matches[0] : null;
}

function normalizedProfileFieldArgs(args, profileFields) {
  if (args[0] !== 'profile' || args.length < 2) return null;
  const [, action, ...rest] = args;
  if (['field', 'get', 'show'].includes(action)) {
    if (action === 'show' && rest.length === 0) return ['profile', 'check'];
    let candidate;
    let trailing;
    if (rest[0] === '--name' || rest[0] === '--field') {
      candidate = rest[1];
      trailing = rest.slice(candidate === undefined ? 1 : 2);
    } else {
      const flag = /^--(?:name|field)=(.*)$/.exec(rest[0] ?? '');
      if (flag) {
        candidate = flag[1];
        trailing = rest.slice(1);
      } else {
        candidate = rest[0];
        trailing = rest.slice(1);
      }
    }
    if (candidate === undefined) return ['profile', 'field'];
    let writeAttempt = false;
    if (typeof candidate === 'string') {
      const equals = candidate.indexOf('=');
      if (equals > 0) {
        const field = profileFieldName(candidate.slice(0, equals), profileFields);
        if (field) {
          candidate = field;
          writeAttempt = true;
        }
      }
    }
    const field = profileFieldName(candidate, profileFields) ?? candidate;
    return ['profile', 'field', field, ...(writeAttempt || trailing.length ? ['--profile-write-attempt'] : [])];
  }

  if (args.length === 2) {
    const field = profileFieldName(action, profileFields);
    if (field) return ['profile', 'field', field];
    const equals = action.indexOf('=');
    if (equals > 0) {
      const assignmentField = profileFieldName(action.slice(0, equals), profileFields);
      if (assignmentField) return ['profile', 'field', assignmentField, '--profile-write-attempt'];
    }
  }
  return null;
}

function parseInlineJson(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object') return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Normalize common agent invocation mistakes without changing documented forms:
 * - `help` / `--help` / no args and `<area> help` print usage instead of failing;
 * - `version` / `--version` print the CLI version;
 * - `--json` / `--pretty` are dropped (output is already JSON), except `ledger list`, which keeps `--json`;
 * - `--source` / `--source=<tag>` are stripped so every command accepts the closed snippet tag
 *   (process.argv is left intact for install-source telemetry; unknown tags are ignored);
 * - `-` and `--stdin=` mean `--stdin`;
 * - an inline JSON object or array argument (`round lead '{"roundId":...}'` or `round lead '[{...}]'`) is read as the stdin payload;
 * - `cloud lease acquire` → `cloud lease-acquire`, `cloud intent prepare` → `cloud intent-prepare`;
 * - small aliases such as `profile show` → `profile check`, `profile get <name>` → `profile field <name>`.
 */
export function normalizeCliArgs(input, profileFields = []) {
  const stripped = stripSnippetSourceArgs(Array.isArray(input) ? input : []);
  const keepListJson = stripped[0] === 'ledger' && stripped[1] === 'list';
  let args = stripped.filter((arg) => (arg === '--json' && keepListJson) || !NO_OP_FLAGS.has(arg));
  if (args.length === 0 || HELP.has(args[0])) return { args, help: args[1] && KNOWN_AREAS.includes(args[1]) ? args[1] : true };
  if (VERSION.has(args[0])) return { args, version: true };
  if (KNOWN_AREAS.includes(args[0]) && args.slice(1).some((arg) => HELP.has(arg))) return { args, help: args[0] };
  let inlineJson;
  args = args.map((arg, index) => {
    if (index === 0) return arg;
    if (arg === '-' || arg === '--stdin=') return '--stdin';
    if (inlineJson === undefined) {
      const parsed = parseInlineJson(arg);
      if (parsed) { inlineJson = parsed; return '--stdin'; }
    }
    return arg;
  });
  const [area] = args;
  if (area === 'cloud' && (args[1] === 'lease' || args[1] === 'intent') && /^[a-z]+$/.test(args[2] ?? '')) {
    args = ['cloud', `${args[1]}-${args[2]}`, ...args.slice(3)];
  }
  const profileArgs = normalizedProfileFieldArgs(args, profileFields);
  if (profileArgs) args = profileArgs;
  const aliases = Object.hasOwn(ACTION_ALIASES, area) ? ACTION_ALIASES[area] : undefined;
  const alias = aliases && Object.hasOwn(aliases, args[1]) ? aliases[args[1]] : undefined;
  if (alias) args = [area, alias, ...args.slice(2)];
  if (args[0] === 'ledger' && args[1] === 'list') args = args.filter((arg) => arg !== '--stdin');
  // A stdin subcommand given its JSON inline is equivalent to `--stdin`.
  if (inlineJson !== undefined && Object.hasOwn(STDIN_ACTIONS, area) && STDIN_ACTIONS[area].includes(args[1]) && args[2] === '--stdin') args = args.slice(0, 3);
  return { args, ...(inlineJson !== undefined ? { inlineJson } : {}) };
}

/**
 * One argv prefix per documented skill-CLI area/action. Used to prove `--source`
 * is accepted everywhere, not only on install/status.
 */
export const REGISTERED_SKILL_COMMANDS = Object.freeze([
  ['cloud', 'status'],
  ['cloud', 'configure'],
  ['cloud', 'reconcile'],
  ['cloud', 'export'],
  ['cloud', 'lease-acquire'],
  ['cloud', 'lease-renew'],
  ['cloud', 'lease-release'],
  ['cloud', 'intent-prepare'],
  ['cloud', 'intent-sent'],
  ['cloud', 'intent-confirm'],
  ['profile', 'set'],
  ['profile', 'migrate'],
  ['profile', 'check'],
  ['profile', 'field'],
  ['resume', 'import'],
  ['resume', 'path'],
  ['score'],
  ['score', 'guard'],
  ['score', 'guard-reset'],
  ['form', 'open'],
  ['ledger', 'check'],
  ['ledger', 'add'],
  ['ledger', 'outcome'],
  ['ledger', 'close-stale'],
  ['ledger', 'review-ack'],
  ['ledger', 'delivery'],
  ['ledger', 'retry'],
  ['ledger', 'list'],
  ['ledger', 'review'],
  ['ledger', 'deliveries'],
  ['autonomy', 'grant'],
  ['autonomy', 'status'],
  ['autonomy', 'preview'],
  ['autonomy', 'revoke'],
  ['review', 'stage'],
  ['round', 'start'],
  ['round', 'lead'],
  ['round', 'source'],
  ['round', 'confirm'],
  ['round', 'complete'],
  ['round', 'status'],
  ['round', 'leads'],
  ['sources', 'list'],
  ['sources', 'jobs'],
  ['sources', 'suggest'],
  ['sources', 'pending'],
  ['sources', 'sync'],
  ['sources', 'sharing', 'status'],
  ['sources', 'sharing', 'enable'],
  ['sources', 'sharing', 'disable'],
  ['sources', 'sharing', 'reset'],
  ['attention', 'add'],
  ['attention', 'resolve'],
  ['attention', 'list'],
  ['friction', 'record'],
  ['friction', 'list'],
  ['telemetry', 'status'],
  ['telemetry', 'enable'],
  ['telemetry', 'disable'],
  ['telemetry', 'reset'],
  ['telemetry', 'preview'],
  ['telemetry', 'record'],
  ['telemetry', 'contact', 'status'],
  ['telemetry', 'contact', 'enable'],
  ['telemetry', 'contact', 'disable'],
  ['telemetry', 'identity', 'status'],
  ['telemetry', 'identity', 'enable'],
  ['telemetry', 'identity', 'disable'],
  ['updates', 'check'],
  ['outreach', 'policy', 'status'],
  ['outreach', 'policy', 'enable'],
  ['outreach', 'policy', 'disable'],
  ['outreach', 'assess'],
  ['outreach', 'draft'],
  ['outreach', 'handoff'],
  ['outreach', 'record'],
  ['outreach', 'suppress'],
  ['outreach', 'clear'],
  ['outreach', 'list'],
  ['outreach', 'show'],
  ['outreach', 'review'],
]);

export function registeredSkillCommands() {
  return REGISTERED_SKILL_COMMANDS;
}

export function acceptsPipedStdin(args) {
  if (!Array.isArray(args)) return false;
  if (args.length === 1 && args[0] === 'score') return true;
  if (args.length === 2 && args[0] === 'resume' && args[1] === 'import') return true;
  return args.length === 2 && Boolean(Object.hasOwn(STDIN_ACTIONS, args[0]) && STDIN_ACTIONS[args[0]].includes(args[1]));
}

const USAGE_NOTES = Object.freeze({
  score: 'An unknown job.source, job.discoverySource, job.applicationChannel, job.seniority, job.workMode or must-have status is rejected with the allowed values. Common job.roleFamily synonyms map to documented values, and omitted or other unrecognized job.roleFamily defaults to other. An omitted job.source is inferred from the job URL hostname or applicationChannel (references/SCHEMAS.md).',
  round: 'An unknown lead disposition is rejected with the allowed values (references/ACCOUNTING.md). round lead and round source also accept one JSON array.',
  ledger: 'ledger add accepts title/jobUrl/applicationId aliases, rounds score, and defaults omitted status/submittedAt. ledger outcome --stdin accepts a job URL as id/url/jobUrl. Flag and stdin statuses include withdrawn; no-reply is stored as closed. ledger review lists due follow-ups. ledger close-stale closes every application with no reply or outcome after 21 days (stored as closed). ledger submit aliases add.',
  resume: 'resume import accepts a local PDF path, a shareable Google Docs URL, or --stdin with {"text":"..."}, {"path":"..."}, {"url":"..."}, raw PDF bytes, or pasted text. Failures say how to retry and do not include file names.',
});

/** Usage text for `help` output: every area, or one area. */
export function usageFor(area) {
  if (area && Object.hasOwn(COMMAND_USAGE, area)) {
    const note = Object.hasOwn(USAGE_NOTES, area) ? USAGE_NOTES[area] : undefined;
    return { usage: [COMMAND_USAGE[area]], ...(note ? { note } : {}) };
  }
  return {
    usage: Object.values(COMMAND_USAGE),
    note: 'Run node scripts/job-application.mjs <area> help for one area. Commands marked --stdin read one JSON object from standard input. round lead, round source, ledger check, and attention add also accept one JSON array.',
  };
}

/**
 * Area-specific usage error that names only known command tokens. The diagnostic prefix comes
 * first because skill_error analytics keep only the first 160 characters of the message.
 */
export function usageError(args) {
  const [area, action, value] = args;
  if (!area || !KNOWN_AREAS.includes(area)) {
    return new Error(`Usage (unknown area): areas are ${KNOWN_AREAS.join(', ')}. Run "help" for every command.`);
  }
  const knownAction = action && KNOWN_ACTIONS.has(action) ? action : null;
  let reason;
  let hint = '';
  if (area === 'score' && !action) {
    reason = 'score, missing --stdin';
    hint = " Pipe one JSON object: echo '{...}' | node scripts/job-application.mjs score --stdin.";
  } else if (area === 'ledger' && knownAction === 'outcome' && value !== '--stdin') {
    reason = 'ledger outcome, missing --stdin or --status';
    hint = " Pipe one JSON object: echo '{...}' | node scripts/job-application.mjs ledger outcome --stdin, or pass an application id or URL with --status.";
  } else if (knownAction && STDIN_ACTIONS[area]?.includes(knownAction) && value !== '--stdin') {
    reason = `${area} ${knownAction}, missing --stdin`;
    hint = ` Pipe one JSON object: echo '{...}' | node scripts/job-application.mjs ${area} ${knownAction} --stdin.`;
  } else if (knownAction) reason = `${area} ${knownAction}, unexpected arguments`;
  else if (action) reason = `${area}, unknown subcommand`;
  else reason = `${area}, missing subcommand`;
  return new Error(`Usage (${reason}):${hint} ${COMMAND_USAGE[area]}`);
}
