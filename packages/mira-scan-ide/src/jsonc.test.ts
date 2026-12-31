import { describe, expect, it } from "vitest";
import { parseJsonc } from "./jsonc";

describe("parseJsonc", () => {
  it("reads plain JSON and says it is safe to rewrite", () => {
    expect(parseJsonc('{"a":1}')).toEqual({ value: { a: 1 }, lossy: false });
  });
  it("skips comments and trailing commas, and says a rewrite would lose them", () => {
    const r = parseJsonc('{\n // c\n "a": [1,2,], /* x */ "b": 2,\n}');
    expect(r.value).toEqual({ a: [1, 2], b: 2 });
    expect(r.lossy).toBe(true);
  });
  it("leaves // and commas inside strings alone", () => {
    expect(parseJsonc('{"u":"https://x.test/a,}"}')).toEqual({ value: { u: "https://x.test/a,}" }, lossy: false });
  });
  it("reads a file that starts with a byte-order mark", () => {
    expect(parseJsonc('\ufeff{"a":1}').value).toEqual({ a: 1 });
  });
  it("throws on text that is not JSON", () => {
    expect(() => parseJsonc("{nope")).toThrow();
  });
});
