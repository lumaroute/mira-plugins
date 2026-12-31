import { defineConfig } from "vitest/config";

// Every test file starts with its own empty HOME, so no test can reach the real ~/.mira-scan.
export default defineConfig({ test: { setupFiles: ["./test/setup-home.ts"] } });
