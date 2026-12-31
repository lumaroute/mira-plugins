// A snapshot is what an MCP server tells a client about itself: its tools and its instructions. The hash of a
// snapshot is how this plugin knows "nothing changed". The plugin defines the hash and only compares strings.
//
// Canonical form: keys sorted at every level, tools sorted by name, strings kept byte for byte (no trimming, no
// Unicode normalisation, so an added invisible character changes the hash).
import { createHash } from "crypto";

export interface ToolSnapshot {
  name: string;
  title?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
}

export interface Snapshot {
  instructions?: string;
  tools: ToolSnapshot[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Keep only the fields that are hashed. Anything else a server adds (icons, _meta) is not part of the snapshot. */
export function toSnapshot(instructions: unknown, tools: unknown[]): Snapshot {
  const out: ToolSnapshot[] = [];
  for (const t of tools) {
    if (!isObj(t) || typeof t.name !== "string") continue;
    const s: ToolSnapshot = { name: t.name };
    for (const k of ["title", "description", "inputSchema", "outputSchema", "annotations"] as const) if (t[k] !== undefined) s[k] = t[k];
    out.push(s);
  }
  return { ...(typeof instructions === "string" ? { instructions } : {}), tools: out };
}

/** JSON with sorted keys and no extra spaces. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (isObj(v)) {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

const byCanonical = (a: ToolSnapshot, b: ToolSnapshot): number => {
  const x = canonicalJson(a);
  const y = canonicalJson(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

/** Tools in a fixed order (a changed order is not drift). The name is the first key of the canonical text. */
export const sortedTools = (s: Snapshot): ToolSnapshot[] => [...s.tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : byCanonical(a, b)));

export function canonicalSnapshot(s: Snapshot): string {
  return canonicalJson({ instructions: s.instructions, tools: sortedTools(s) });
}

export const hashSnapshot = (s: Snapshot): string => createHash("sha256").update(canonicalSnapshot(s), "utf8").digest("hex");

export interface Diff {
  added: string[];
  removed: string[];
  /** Tool name and which fields changed. */
  changed: Array<{ name: string; fields: string[] }>;
  instructionsChanged: boolean;
}

const FIELDS = ["title", "description", "inputSchema", "outputSchema", "annotations"] as const;

/** What is different between two snapshots, by name and field. It carries no server text except names. */
export function diffSnapshots(before: Snapshot, after: Snapshot): Diff {
  const index = (s: Snapshot): Map<string, ToolSnapshot> => new Map(sortedTools(s).map((t) => [t.name, t]));
  const a = index(before);
  const b = index(after);
  const diff: Diff = { added: [], removed: [], changed: [], instructionsChanged: before.instructions !== after.instructions };
  for (const [name, t] of b) {
    const old = a.get(name);
    if (!old) diff.added.push(name);
    else {
      const fields = FIELDS.filter((f) => canonicalJson(old[f]) !== canonicalJson(t[f]));
      if (fields.length) diff.changed.push({ name, fields: [...fields] });
    }
  }
  for (const name of a.keys()) if (!b.has(name)) diff.removed.push(name);
  // Two tools with one name: the maps keep the last. If only that differs, still report it.
  if (before.tools.length !== after.tools.length && !diff.added.length && !diff.removed.length) diff.changed.push({ name: "(duplicate tool names)", fields: ["tools"] });
  return diff;
}

export const isEmptyDiff = (d: Diff): boolean => !d.added.length && !d.removed.length && !d.changed.length && !d.instructionsChanged;
