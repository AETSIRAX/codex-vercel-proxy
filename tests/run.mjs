import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const build = mkdtempSync(join(tmpdir(), "codex-proxy-tests-"));
try {
  execFileSync(process.execPath, [
    resolve("node_modules/typescript/bin/tsc"), "--outDir", build, "--noEmit", "false", "--noEmitOnError",
  ], { stdio: "inherit" });
  writeFileSync(join(build, "package.json"), '{"type":"module"}');
  symlinkSync(resolve("node_modules"), join(build, "node_modules"), "junction");
  const tests = join(build, "tests");
  const files = readdirSync(tests).filter(file => file.endsWith(".test.js")).map(file => join(tests, file));
  if (process.env.TEST_PG_SOCKET) files.push(join(tests, "database.integration.js"));
  execFileSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
} catch (error) {
  if (!error.status) console.error(error);
  process.exitCode = error.status || 1;
} finally {
  rmSync(build, { recursive: true, force: true });
}
