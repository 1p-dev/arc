import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveControlUiRootOverrideSync } from "./control-ui-assets.js";

describe("resolveControlUiRootOverrideSync", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-control-ui-root-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("accepts the bundle directory and the index.html inside it", () => {
    const bundle = path.join(root, "ui-dist");
    const indexPath = path.join(bundle, "index.html");
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(indexPath, "<html></html>\n");

    expect(resolveControlUiRootOverrideSync(bundle)).toBe(bundle);
    expect(resolveControlUiRootOverrideSync(indexPath)).toBe(bundle);
  });

  it("refuses a directory with no index.html", () => {
    const bundle = path.join(root, "empty");
    fs.mkdirSync(bundle, { recursive: true });

    expect(resolveControlUiRootOverrideSync(bundle)).toBeNull();
  });

  it("refuses a file that is not an index.html, and a path that is not there", () => {
    const other = path.join(root, "app.js");
    fs.writeFileSync(other, "console.log('hi');\n");

    expect(resolveControlUiRootOverrideSync(other)).toBeNull();
    expect(resolveControlUiRootOverrideSync(path.join(root, "missing"))).toBeNull();
  });
});
