// Reads JSON that may carry comments and trailing commas (VS Code, OpenCode and others allow both).
// Reading is tolerant. Writing is not: a file that has comments is never rewritten, because a rewrite would drop them.

/** Remove // and /* *\/ comments outside strings. Reports whether any were found. */
function stripComments(text: string): { text: string; found: boolean } {
  let out = "";
  let found = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      found = true;
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      found = true;
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return { text: out, found };
}

/** Drop a comma that sits right before a closing brace or bracket. */
function stripTrailingCommas(text: string): { text: string; found: boolean } {
  let out = "";
  let found = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") found = true;
      else out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return { text: out, found };
}

export interface ParsedJsonc {
  value: unknown;
  /** True when comments or trailing commas were present, so the file must not be rewritten by this tool. */
  lossy: boolean;
}

/** Throws a SyntaxError when the text is not JSON even after comments and trailing commas are removed. */
export function parseJsonc(raw: string): ParsedJsonc {
  const noBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const a = stripComments(noBom);
  const b = stripTrailingCommas(a.text);
  return { value: JSON.parse(b.text), lossy: a.found || b.found };
}
