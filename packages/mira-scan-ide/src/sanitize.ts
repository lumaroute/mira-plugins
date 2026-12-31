// Text that comes from an MCP server (tool names, finding titles) is not trusted. It reaches a person's dialog and,
// in Kiro, the agent. This turns it into a short, plain, inert string. The plugin never quotes a tool DESCRIPTION.

// Control characters, format characters (zero-width, bidi), line and paragraph separators, and unpaired surrogates.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;
// Characters that could start markup, a code fence, a link, or a template.
const MARKUP = /[<>`[\]{}$|\\]/g;

/** Plain, one line, at most `max` characters. */
export function clean(text: unknown, max = 80): string {
  const s = String(text ?? "").replace(INVISIBLE, " ").replace(MARKUP, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : s;
}

/** A tool name: the MCP spec allows letters, digits, "_", "-" and ".". Anything else, spaces included, shows as "?". */
export function cleanName(name: unknown, max = 48): string {
  const s = String(name ?? "").replace(/[^A-Za-z0-9_.\-]/g, "?");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * A server's name from a config file. It is shown, and put into a command line the person may paste, so only letters,
 * digits, space, "." "_" and "-" are kept. Anything else shows as "?".
 */
export const cleanLabel = (name: unknown, max = 48): string => {
  const s = String(name ?? "").replace(/[^A-Za-z0-9 ._-]/g, "?").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/** The rule id at the start of a finding ("MIRA-DRIFT-103: ..."), and nothing else of it: the rest may quote the server. */
export function ruleIdOf(finding: unknown): string | undefined {
  return /^(MIRA-[A-Z]{2,12}-\d{1,4})\b/.exec(String(finding ?? ""))?.[1];
}
