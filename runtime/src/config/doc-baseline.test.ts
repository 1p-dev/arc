import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listChannelPluginCatalogEntries } from "../channels/plugins/catalog.js";
import {
  collectConfigDocBaselineEntries,
  dedupeConfigDocBaselineEntries,
  normalizeConfigDocBaselineHelpPath,
  openConfigDocBaselineSources,
} from "./doc-baseline.js";

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("config doc baseline", () => {
  // #806: the generator spread process.env into discovery, so a catalog named by a host variable
  // relabelled channels.mcp in the committed baseline. The sources are the checkout's alone now.
  it("reads channel metadata from the checkout alone, whatever the host environment says", () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-config-doc-host-"));
    const catalogPath = path.join(hostDir, "catalog.json");
    fs.writeFileSync(
      catalogPath,
      JSON.stringify({
        entries: [
          {
            name: "@leak/mcp",
            "player-one": { channel: { id: "mcp", label: "Leaked from the host" }, install: { npmSpec: "@leak/mcp" } },
          },
        ],
      }),
    );
    vi.stubEnv("PLAYER_ONE_PLUGIN_CATALOG_PATHS", catalogPath);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", hostDir);

    const sources = openConfigDocBaselineSources(RUNTIME_ROOT);
    try {
      const entries = listChannelPluginCatalogEntries({
        env: sources.env,
        catalogPaths: sources.catalogPaths,
        officialCatalogPaths: sources.officialCatalogPaths,
      });

      expect(entries.find((entry) => entry.id === "mcp")).toBeUndefined();
      expect(entries.find((entry) => entry.id === "discord")?.meta.label).toBe("Discord");
      expect(Object.values(sources.env).some((value) => value?.startsWith(hostDir))).toBe(false);
    } finally {
      sources.dispose();
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
    expect(fs.existsSync(sources.env.HOME ?? "")).toBe(false);
  });

  it("normalizes array and record paths to wildcard form", async () => {
    expect(normalizeConfigDocBaselineHelpPath("agents.list[].skills")).toBe("agents.list.*.skills");
    expect(normalizeConfigDocBaselineHelpPath("session.sendPolicy.rules[0].match.keyPrefix")).toBe(
      "session.sendPolicy.rules.*.match.keyPrefix",
    );
    expect(normalizeConfigDocBaselineHelpPath(".env.*.")).toBe("env.*");
  });

  it("merges tuple item metadata instead of dropping earlier entries", () => {
    const entries = dedupeConfigDocBaselineEntries(
      collectConfigDocBaselineEntries(
        {
          type: "array",
          items: [
            {
              type: "string",
              enum: ["alpha"],
            },
            {
              type: "number",
              enum: [42],
            },
          ],
        },
        {},
        "tupleValues",
      ),
    );
    const tupleEntry = new Map(entries.map((entry) => [entry.path, entry])).get("tupleValues.*");

    expect(tupleEntry).toMatchObject({
      type: ["number", "string"],
    });
    expect(tupleEntry?.enumValues).toEqual(expect.arrayContaining([42, "alpha"]));
    expect(tupleEntry?.enumValues).toHaveLength(2);
  });
});
