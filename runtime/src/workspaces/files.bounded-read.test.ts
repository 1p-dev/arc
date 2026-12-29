import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readWorkspaceFileBounded } from "./files.js";

/** What a bounded read does with a file above its limit: a reference by default, a refusal when asked for one. */
let root = "";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bounded-read-"));
  fs.writeFileSync(path.join(root, "ten.txt"), "0123456789");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

it.each([true, false])("refuses a larger file only when asked (contained=%s)", async (enforcePhysicalContainment) => {
  const read = (maxBytes: number, refuseLarger?: boolean) =>
    readWorkspaceFileBounded({ provider: "local", uri: root }, "ten.txt", {
      maxBytes,
      refuseLarger,
      enforcePhysicalContainment,
    });
  await expect(read(9, true)).rejects.toThrow("workspace_file_too_large");
  expect(await read(9)).toMatchObject({ truncated: true, size: 10 });
  expect(await read(10, true)).toMatchObject({ truncated: false, bytes: Buffer.from("0123456789") });
});
