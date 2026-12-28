// Opt-in cross-repository integration. Ordinary CI does not need qt-sources.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const sourceRoot = path.resolve(root, process.argv[2] ?? "../qt-sources");
const entry = path.join(sourceRoot, "dist", "quietmusic.wyy.qtplugin");
if (!existsSync(entry)) {
  console.error(`Missing platform plugin: ${entry}\nBuild the trusted qt-sources checkout first, then run pnpm test:account-integration <path>.`);
  process.exitCode = 1;
} else {
  const require = createRequire(import.meta.url);
  const vitest = path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs");
  console.log(`Account integration uses the desktop host and a built platform plugin: ${entry}`);
  const result = spawnSync(process.execPath, [vitest, "run", "--configLoader", "native", "tests/account-auth-session.test.ts"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, QT_ACCOUNT_PLUGIN_FILE: entry.split(path.sep).join("/") },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
