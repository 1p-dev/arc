import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";
it("keeps the public transfer boundary independent of A2A and agent execution", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const result = await build({
    absWorkingDir: root,
    entryPoints: ["src/instance-transfer/index.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  const inputs = Object.keys(result.metafile.inputs);
  expect(inputs.some((p) => p.endsWith("instance-transfer/component.ts"))).toBe(true);
  expect(inputs.filter((p) => /^(src\/(a2a|agents)|extensions)\//.test(p))).toEqual([]);
});
