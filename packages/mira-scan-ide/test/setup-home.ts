import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ide-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
