/** Primary Apply CTA once `job-application-agent@3.7.7+` ships `apply <url>`. */
export function buildApplyCliCommand(url) {
  return `npx job-application-agent@latest apply ${url} --source=jobs`;
}

/** MCP server command for Claude Code. The server tags its own installs. */
export function buildMcpAddCommand() {
  return "claude mcp add job-application-agent -- npx -y job-application-agent@latest mcp";
}

/**
 * Split a command only at deliberate browser wrapping points. Slashes stay attached to the
 * preceding segment, ordinary spaces trail the preceding word, and the space before `--`
 * starts the following segment so the separator stays visually together.
 */
export function commandWrapSegments(text) {
  const boundaries = new Set();
  const urlPrefixes = [...text.matchAll(/[A-Za-z][A-Za-z\d+.-]*:\/\/[^/\s]+\/?/g)]
    .map((match) => [match.index, match.index + match[0].length]);
  for (let index = 0; index < text.length;) {
    if (text[index] === "/") {
      do index += 1;
      while (text[index] === "/");
      const urlPrefixEnd = urlPrefixes.find(([start, end]) => start < index && index <= end)?.[1];
      if (urlPrefixEnd === index || urlPrefixEnd === undefined) boundaries.add(index);
      continue;
    }
    if (text[index] === " " && text.slice(index + 1, index + 3) === "--") {
      boundaries.add(index);
    } else if (text[index] === " ") {
      const insideMcpFlag = (text.slice(index - 2, index) === "--" && text.slice(index + 1).startsWith("npx -y"))
        || (text.slice(index - 3, index) === "npx" && text.slice(index + 1).startsWith("-y"));
      if (!insideMcpFlag) boundaries.add(index + 1);
    }
    index += 1;
  }

  const segments = [];
  let start = 0;
  for (const boundary of boundaries) {
    if (boundary > start) {
      segments.push(text.slice(start, boundary));
      start = boundary;
    }
  }
  if (start < text.length) segments.push(text.slice(start));
  return segments;
}

/**
 * Ready-to-paste prompt for an AI coding agent (Cursor, Claude Code, Codex) that applies
 * to one posting with JobAppAgent in review mode. Always carries the full posting URL.
 * @param {{ role: string, company: string, url: string }} job
 */
export function buildApplyAgentPrompt(job) {
  return [
    'Apply to this role with JobAppAgent in review mode (do not submit until I approve).',
    `Role: ${job.role} at ${job.company}`,
    `URL: ${job.url}`,
    '1. If JobAppAgent is not installed, run: npx job-application-agent@latest install --source=jobs',
    `2. Run: ${buildApplyCliCommand(job.url)} and follow the prompt it prints.`,
    '3. Use only facts from my verified resume and profile.',
    '4. Show me the full draft and stop before submit.',
  ].join('\n');
}
