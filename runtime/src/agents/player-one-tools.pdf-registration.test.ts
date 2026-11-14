// The auth single-store auto-detects ON from the machine's real ~/.1p store, so
// a temp agentDir's profiles would never resolve. Set before the first path
// resolution: module scope, above the imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import "./test-helpers/fast-core-tools.js";
import { createPlayerOneTools } from "./player-one-tools.js";

async function withTempAgentDir<T>(run: (agentDir: string) => Promise<T>): Promise<T> {
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-tools-pdf-"));
  try {
    return await run(agentDir);
  } finally {
    await fs.rm(agentDir, { recursive: true, force: true });
  }
}

const CFG: PlayerOneConfig = { agents: { defaults: { model: { primary: "openai/gpt-5-mini" } } } };

describe("createPlayerOneTools PDF registration", () => {
  // The tool is offered where a row of the Reading PDFs list can serve: a provider connected in the credential store.
  it("includes the pdf tool when a provider that reads PDFs is connected", async () => {
    await withTempAgentDir(async (agentDir) => {
      saveAuthProfileStore(
        {
          version: 1,
          profiles: { "openai:default": { type: "api_key", provider: "openai", key: "fixture-openai-key" } }, // secret-scan-ok: inert fixture
        },
        agentDir,
      );
      expect(createPlayerOneTools({ config: CFG, agentDir }).some((tool) => tool.name === "oc_pdf")).toBe(true);
    });
  });

  it("leaves the pdf tool out with no provider connected", async () => {
    await withTempAgentDir(async (agentDir) => {
      expect(createPlayerOneTools({ config: CFG, agentDir }).some((tool) => tool.name === "oc_pdf")).toBe(false);
    });
  });
});
