import { readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const libDir = dirname(fileURLToPath(import.meta.url));
const examplesDir = join(libDir, "examples");
const tests = readdirSync(examplesDir)
  .map((name) => join(examplesDir, name))
  .filter((path) => statSync(path).isDirectory())
  .flatMap((dir) => readdirSync(dir)
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => join(dir, name)))
  .sort();

const failures = [];
for (const testPath of tests) {
  const label = relative(examplesDir, testPath).replaceAll("\\", "/");
  console.log(`\n=== ${label} ===`);
  const result = spawnSync(process.execPath, [testPath], {
    cwd: dirname(testPath),
    env: process.env,
    stdio: "inherit",
  });
  if (result.status !== 0) failures.push(label);
}

if (failures.length > 0) {
  console.error(`\nREFERENCE TESTS FAILED (${failures.length}/${tests.length}): ${failures.join(", ")}`);
  process.exitCode = 1;
} else {
  console.log(`\nREFERENCE TESTS PASSED (${tests.length}/${tests.length})`);
}
