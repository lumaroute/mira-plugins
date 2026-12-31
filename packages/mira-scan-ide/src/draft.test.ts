import { describe, expect, it } from "vitest";
import { draftRemoteConfig } from "./draft";

describe("draftRemoteConfig", () => {
  it("holds no secret value: headers are named environment variables", () => {
    const d = draftRemoteConfig("demo", "https://x.test/mcp", { Authorization: "Bearer sk-live-123456", "X-Org": "acme-secret" });
    const text = JSON.stringify(d.config);
    expect(text).not.toContain("sk-live-123456");
    expect(text).not.toContain("acme-secret");
    expect(d.config.auth).toEqual({ type: "custom", headers: {}, headersFromEnv: { Authorization: "MIRA_SCAN_IDE_H0", "X-Org": "MIRA_SCAN_IDE_H1" } });
    expect(d.env).toEqual({ MIRA_SCAN_IDE_H0: "Bearer sk-live-123456", MIRA_SCAN_IDE_H1: "acme-secret" });
  });
  it("uses no auth block content when there are no headers", () => {
    const d = draftRemoteConfig("demo", "https://x.test/mcp", {});
    expect(d.config).toEqual({ name: "demo", mode: "live", target: { kind: "remote", url: "https://x.test/mcp" }, auth: { type: "none" } });
    expect(d.env).toEqual({});
  });
});
