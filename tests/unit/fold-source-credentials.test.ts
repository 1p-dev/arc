import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  deleteFoldSourceCredential,
  hasFoldSourceCredential,
  listFoldSourceCredentialIds,
  readFoldSourceCredential,
  setFoldSourceCredential,
} from "../../plugin/src/fold-source-credentials.js";
import { setStateDir } from "../../plugin/src/openclaw-paths.js";

describe("Fold source credentials", () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "easy-fold-source-credentials-"));
    setStateDir(stateDir);
  });

  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  it("stores credentials outside easy.db and never exposes them as metadata", async () => {
    expect(await hasFoldSourceCredential("manual-fold:one")).toBe(false);

    await setFoldSourceCredential("manual-fold:one", "fold-secret-one");

    expect(await hasFoldSourceCredential("manual-fold:one")).toBe(true);
    expect(await readFoldSourceCredential("manual-fold:one")).toBe("fold-secret-one");
    const stored = await readFile(
      path.join(stateDir, "credentials", "fold-sources.json"),
      "utf8",
    );
    expect(stored).toContain("fold-secret-one");
    expect(stored).not.toContain("apiKey");

    expect(await deleteFoldSourceCredential("manual-fold:one")).toBe(true);
    expect(await readFoldSourceCredential("manual-fold:one")).toBeNull();
    expect(await deleteFoldSourceCredential("manual-fold:one")).toBe(false);
  });

  it("serialises concurrent updates without dropping either source", async () => {
    await Promise.all([
      setFoldSourceCredential("manual-fold:one", "secret-one"),
      setFoldSourceCredential("manual-fold:two", "secret-two"),
    ]);

    expect(await readFoldSourceCredential("manual-fold:one")).toBe("secret-one");
    expect(await readFoldSourceCredential("manual-fold:two")).toBe("secret-two");
    expect(
      await listFoldSourceCredentialIds([
        "manual-fold:missing",
        "manual-fold:two",
        "manual-fold:one",
      ]),
    ).toEqual(new Set(["manual-fold:two", "manual-fold:one"]));
  });
});
