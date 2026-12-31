// Drafts, from an IDE's MCP entry, the remote-server config document that `mira-scan server apply` reads
// (the format documented in the CLI's README: name, mode, target, auth).
//
// The draft holds NO secret. Every header value is handed to the CLI through a numbered environment variable that
// only the CLI process gets (`auth.headersFromEnv` names the variable, never its value), so nothing secret reaches
// a file, a command line or a log.
export interface DraftConfig {
  name: string;
  mode: "live";
  target: { kind: "remote"; url: string };
  auth: { type: "none" } | { type: "custom"; headers: Record<string, string>; headersFromEnv: Record<string, string> };
}

export interface Draft {
  config: DraftConfig;
  /** Environment variables to give the CLI process. These ARE secrets: memory only. */
  env: Record<string, string>;
}

export function draftRemoteConfig(name: string, url: string, headers: Record<string, string>): Draft {
  const headersFromEnv: Record<string, string> = {};
  const env: Record<string, string> = {};
  Object.entries(headers).forEach(([header, value], i) => {
    const varName = `MIRA_SCAN_IDE_H${i}`;
    headersFromEnv[header] = varName;
    env[varName] = value;
  });
  const hasHeaders = Object.keys(headersFromEnv).length > 0;
  return {
    config: { name, mode: "live", target: { kind: "remote", url }, auth: hasHeaders ? { type: "custom", headers: {}, headersFromEnv } : { type: "none" } },
    env,
  };
}
