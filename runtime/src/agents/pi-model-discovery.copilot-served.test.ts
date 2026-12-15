// The auth single-store auto-detects ON from the dev box's real ~/.1p auth-profiles.json, so a test using a temp
// agentDir would read and write the canonical HOME store. Module scope, above the imports (see
// pi-model-discovery.stored-endpoint.test.ts).
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import githubCopilotPlugin from "../../extensions/github-copilot/index.js";
import playerOneModelsPlugin from "../../extensions/player-one-models/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { realCatalogue } from "../../test/helpers/models.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveModel } from "./pi-embedded-runner/model.js";
import { AuthProfilesCredentialStore, discoverModels } from "./pi-model-discovery.js";
import { COPILOT_MODELS_METADATA_KEY } from "./providers/github-copilot-models.js";

// Bundled plugins through vitest's own import, not the plugin loader: the loader
// would jiti-transpile the runtime's source graph behind each one on one core,
// which took the first test here to 110-128 s on a busy runner (T-1207;
// test/helpers/bundled-provider-plugins.ts).
vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([githubCopilotPlugin, playerOneModelsPlugin]);

/**
 * Frank's live bug on instance.example.com (22 Nov 2026): main on a Copilot Free account was sent Claude Sonnet 5.5, the
 * catalogue's GitHub Copilot default, then Gemini 4 Argon, and GitHub refused both. Free serves GPT-4.1 alone through
 * the API. With the account's served models stored on its credential, the registry the picker, routing and Arc's
 * endpoint read holds only those rows, and a turn pinned to another is refused before any request with a sentence
 * naming what the account is served. The key is fake and never sent.
 */

const FIXTURE_KEY = "github_pat_fixture_never_sent"; // secret-scan-ok: inert fixture
const saved = { agentDir: process.env.PLAYER_ONE_AGENT_DIR };
let root: string;

/** A Copilot account as `providers.connect` stores it, with GitHub's answer for its plan or without one. */
function connect(agentDir: string, served?: string): void {
  fs.mkdirSync(agentDir, { recursive: true });
  saveAuthProfileStore(
    {
      version: 1,
      profiles: {
        "github-copilot:default": {
          type: "api_key",
          provider: "github-copilot",
          key: FIXTURE_KEY,
          ...(served === undefined ? {} : { metadata: { [COPILOT_MODELS_METADATA_KEY]: served } }),
        },
      },
    },
    agentDir,
  );
}

function copilotIds(registry: Awaited<ReturnType<typeof discoverModels>>): string[] {
  return registry
    .getAll()
    .filter((model) => model.provider === "github-copilot")
    .map((model) => model.id)
    .toSorted();
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-served-"));
});

afterAll(() => {
  if (saved.agentDir === undefined) {
    delete process.env.PLAYER_ONE_AGENT_DIR;
  } else {
    process.env.PLAYER_ONE_AGENT_DIR = saved.agentDir;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a GitHub Copilot Free account, once GitHub's answer for its plan is stored", () => {
  it("is offered GPT-4.1 alone, and a turn pinned to Claude Sonnet 5.5 is refused before any request", async () => {
    const agentDir = path.join(root, "free");
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    connect(agentDir, "gpt-4.1,gpt-4.1-2025-04-14");
    const modelRegistry = await discoverModels(new AuthProfilesCredentialStore({}), agentDir);
    expect(copilotIds(modelRegistry)).toEqual(["gpt-4.1"]);
    expect(resolveModel("github-copilot", "gpt-4.1", agentDir, undefined, { modelRegistry }).model?.api).toBe(
      "openai-completions",
    );
    for (const pinned of ["claude-sonnet-5.5", "gemini-4-argon"]) {
      const { model, error } = resolveModel("github-copilot", pinned, agentDir, undefined, { modelRegistry });
      expect(model, pinned).toBeUndefined();
      expect(error, pinned).toContain("GitHub Copilot does not serve");
      expect(error, pinned).toContain("It serves GPT-4.1");
    }
  });
});

describe("a GitHub Copilot account connected before Arc read its plan's models", () => {
  it("is offered every row, as before, until its next account read stores GitHub's answer", async () => {
    const agentDir = path.join(root, "older");
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    connect(agentDir);
    const modelRegistry = await discoverModels(new AuthProfilesCredentialStore({}), agentDir);
    const rows = realCatalogue
      .all()
      .filter((handle) => handle.provider === "github-copilot")
      .map((handle) => handle.id)
      .toSorted();
    expect(copilotIds(modelRegistry)).toEqual(rows);
  });
});
