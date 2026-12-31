// Where the plugin finds Mira Scan, and how a marketplace install gets it without the person running npm.
// Order: MIRA_SCAN_BIN, then `mira-scan` on the PATH, then the copy this plugin put in its own data folder.
// The copy is installed with `npm install --prefix <data folder>`: no admin rights, nothing global, removed with the plugin.
import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";

export const SCAN_PACKAGE = "@mira-tools/scan";
/** The Mira Scan versions this plugin was tested with. A new minor of the plugin moves this. */
export const SCAN_RANGE = "~0.1.1";
const LOCK_STALE_MS = 10 * 60_000;

export const onPath = (name: string, env: NodeJS.ProcessEnv = process.env): boolean => {
  const exts = process.platform === "win32" ? [".exe", ".com"] : [""]; // a .cmd shim cannot be started without a shell
  for (const dir of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      try {
        const file = path.join(dir, name + ext);
        if (fs.statSync(file).isFile() && (process.platform === "win32" || (fs.statSync(file).mode & 0o111) !== 0)) return true;
      } catch { /* not here */ }
    }
  }
  return false;
};

export const localInstallDir = (env: NodeJS.ProcessEnv): string | null => (env.CLAUDE_PLUGIN_DATA ? path.join(env.CLAUDE_PLUGIN_DATA, "cli") : null);
/** The CLI's entry file inside the plugin's own copy, or null when there is none. */
export function localScanEntry(env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = localInstallDir(env);
  if (!dir) return null;
  const pkgDir = path.join(dir, "node_modules", ...SCAN_PACKAGE.split("/"));
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as { bin?: Record<string, string> | string };
    const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["mira-scan"];
    const entry = rel ? path.join(pkgDir, rel) : null;
    return entry && fs.existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

/** "0.1.7" fits "~0.1.1": same major and minor, patch the same or newer. */
export function fitsRange(version: string, range: string = SCAN_RANGE): boolean {
  const v = /^(\d+)\.(\d+)\.(\d+)/.exec(version), r = /^~(\d+)\.(\d+)\.(\d+)$/.exec(range);
  return !!v && !!r && v[1] === r[1] && v[2] === r[2] && Number(v[3]) >= Number(r[3]);
}

export function localScanVersion(env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = localInstallDir(env);
  if (!dir) return null;
  try {
    return (JSON.parse(fs.readFileSync(path.join(dir, "node_modules", ...SCAN_PACKAGE.split("/"), "package.json"), "utf8")) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

export interface EnsureResult {
  action: "present" | "on-path" | "installing" | "already-installing" | "cannot";
  message?: string;
}

export interface EnsureDeps {
  env: NodeJS.ProcessEnv;
  now: () => number;
  /** Start `npm install` without waiting for it (so session start is not held up). */
  startInstall: (dir: string, spec: string, logFile: string) => void;
}

/**
 * Called when a session starts. Does nothing when Mira Scan is already there. Otherwise starts the install in the
 * background and says so once. A session that starts before it ends has no scan yet: the hooks then say "not scanned".
 */
export function ensureScan(deps: EnsureDeps): EnsureResult {
  const { env } = deps;
  if (env.MIRA_SCAN_BIN) return { action: "present" };
  if (onPath("mira-scan", env)) return { action: "on-path" };
  const dir = localInstallDir(env);
  if (!dir) return { action: "cannot", message: `Mira Scan is not installed. Install it with: npm install -g ${SCAN_PACKAGE}` };
  const have = localScanVersion(env);
  if (have && fitsRange(have) && localScanEntry(env)) return { action: "present" };
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, ".installing");
  try {
    if (deps.now() - fs.statSync(lock).mtimeMs < LOCK_STALE_MS) return { action: "already-installing" };
  } catch { /* no lock */ }
  fs.writeFileSync(lock, String(deps.now()));
  deps.startInstall(dir, `${SCAN_PACKAGE}@${SCAN_RANGE}`, path.join(dir, "install.log"));
  return { action: "installing", message: `Mira Scan is not installed. Installing it for this plugin in the background (${SCAN_PACKAGE}@${SCAN_RANGE}). Scans work from the next session, or in a minute.` };
}

export const realStartInstall: EnsureDeps["startInstall"] = (dir, spec, logFile) => {
  const log = fs.openSync(logFile, "w");
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  // A fixed command line: the package spec is this plugin's own constant, never read from anywhere else.
  const child = spawn(npm, ["install", "--prefix", dir, spec, "--no-audit", "--no-fund", "--omit=dev"], { detached: true, stdio: ["ignore", log, log], shell: process.platform === "win32", windowsHide: true });
  child.on("exit", () => { try { fs.rmSync(path.join(dir, ".installing"), { force: true }); } catch { /* gone */ } });
  child.unref();
};
