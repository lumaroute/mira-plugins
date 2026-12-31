// Test helper: a temp HOME with a real Mira Scan database in it, made by applying the CLI's own migrations in order.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DatabaseSync } from "node:sqlite";

/** The CLI's migrations: from its source when this sits beside it, else from the installed @mira-tools/scan package. */
function findMigrations(): string {
  if (process.env.MIRA_SCAN_MIGRATIONS) return process.env.MIRA_SCAN_MIGRATIONS;
  const beside = path.resolve(__dirname, "..", "..", "mira-scan-cli", "src", "storage", "migrations");
  if (fs.existsSync(beside)) return beside;
  for (let dir = __dirname; ; dir = path.dirname(dir)) {
    const installed = path.join(dir, "node_modules", "@mira-tools", "scan", "dist", "storage", "migrations");
    if (fs.existsSync(installed)) return installed;
    if (path.dirname(dir) === dir) throw new Error("The Mira Scan migrations were not found. Run npm ci (it installs @mira-tools/scan).");
  }
}
export const MIGRATIONS = findMigrations();

const templates = new Map<string, string>();

/** Create ~/.mira-scan/mira-scan.db under `home`, with every migration up to `upTo` (default: all). Built once per process, then copied. */
export function createDatabase(home: string, upTo?: string): string {
  const file = path.join(home, ".mira-scan", "mira-scan.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const key = upTo ?? "all";
  let tpl = templates.get(key);
  if (!tpl) {
    tpl = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mira-ide-tpl-")), "t.db");
    buildDatabase(tpl, upTo);
    templates.set(key, tpl);
  }
  fs.copyFileSync(tpl, file);
  return file;
}

function buildDatabase(file: string, upTo?: string): void {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (const f of fs.readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql")).sort()) {
    if (upTo && f > upTo) break;
    db.exec(fs.readFileSync(path.join(MIGRATIONS, f), "utf8"));
    db.prepare("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)").run(f, new Date().toISOString());
  }
  db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE");
  db.close();
}

export interface TestHome {
  home: string;
  db: string;
  cleanup: () => void;
}

/** A fresh HOME (and USERPROFILE) with a ready database. Pass `database: false` for a home with none. */
export function makeHome(opts: { database?: boolean; upTo?: string } = {}): TestHome {
  const oldHome = process.env.HOME;
  const oldProfile = process.env.USERPROFILE;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ide-home-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const db = opts.database === false ? path.join(home, ".mira-scan", "mira-scan.db") : createDatabase(home, opts.upTo);
  return {
    home,
    db,
    cleanup: () => {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      if (oldProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = oldProfile;
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Open the test database directly, to look at what the plugin wrote. */
export function peek(home: string): DatabaseSync {
  return new DatabaseSync(path.join(home, ".mira-scan", "mira-scan.db"));
}
