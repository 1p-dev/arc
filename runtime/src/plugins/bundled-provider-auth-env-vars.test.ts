import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { afterEach } from "vitest";
import {
  collectBundledProviderAuthEnvVars,
  writeBundledProviderAuthEnvVarModule,
} from "../../scripts/generate-bundled-provider-auth-env-vars.mjs";
import { BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES } from "./bundled-provider-auth-env-vars.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const tempDirs: string[] = [];

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("bundled provider auth env vars", () => {
  it("matches the generated manifest snapshot", () => {
    expect(BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES).toEqual(collectBundledProviderAuthEnvVars({ repoRoot }));
  });

  it("reads bundled provider auth env vars from plugin manifests", () => {
    expect(BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES["github-copilot"]).toEqual([
      "COPILOT_GITHUB_TOKEN",
      "GH_TOKEN",
      "GITHUB_TOKEN",
    ]);
    expect(BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES.perplexity).toEqual(["PERPLEXITY_API_KEY"]);
    expect(BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES["minimax-portal"]).toEqual([
      "MINIMAX_OAUTH_TOKEN",
      "MINIMAX_CODE_PLAN_KEY",
    ]);
    expect(BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES.openai).toEqual(["OPENAI_API_KEY"]);
    expect(BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES.fal).toEqual(["FAL_KEY"]);
    expect("openai-codex" in BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES).toBe(false);
  });

  it("declares no environment key for a search provider, whose search runs on its connection", () => {
    // One provider connection, phase 4: a search key in the environment is never read, so the search
    // plugins declare none, and an OpenRouter key is never Perplexity's.
    for (const pluginId of ["brave", "exa", "tavily", "firecrawl"]) {
      expect(pluginId in BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES).toBe(false);
    }
    expect(BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES.perplexity).not.toContain("OPENROUTER_API_KEY");
  });

  it("supports check mode for stale generated artifacts", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-provider-auth-env-vars-"));
    tempDirs.push(tempRoot);

    writeJson(path.join(tempRoot, "extensions", "alpha", "1p.plugin.json"), {
      id: "alpha",
      providerAuthEnvVars: {
        alpha: ["ALPHA_TOKEN"],
      },
    });

    const initial = writeBundledProviderAuthEnvVarModule({
      repoRoot: tempRoot,
      outputPath: "src/plugins/bundled-provider-auth-env-vars.generated.ts",
    });
    expect(initial.wrote).toBe(true);

    const current = writeBundledProviderAuthEnvVarModule({
      repoRoot: tempRoot,
      outputPath: "src/plugins/bundled-provider-auth-env-vars.generated.ts",
      check: true,
    });
    expect(current.changed).toBe(false);
    expect(current.wrote).toBe(false);

    fs.writeFileSync(
      path.join(tempRoot, "src/plugins/bundled-provider-auth-env-vars.generated.ts"),
      "// stale\n",
      "utf8",
    );

    const stale = writeBundledProviderAuthEnvVarModule({
      repoRoot: tempRoot,
      outputPath: "src/plugins/bundled-provider-auth-env-vars.generated.ts",
      check: true,
    });
    expect(stale.changed).toBe(true);
    expect(stale.wrote).toBe(false);
  });

  it("keeps an optional add-on's env vars when its folder is not in the tree", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-provider-auth-env-vars-optional-"));
    tempDirs.push(tempRoot);
    writeJson(path.join(tempRoot, "extensions", "anthropic", "1p.plugin.json"), {
      id: "anthropic",
      configSchema: { type: "object" },
      providerAuthEnvVars: { anthropic: ["ANTHROPIC_API_KEY"] },
    });
    writeJson(path.join(tempRoot, "extensions", "anthropic", "package.json"), {
      name: "@1p-dev/anthropic",
      "player-one": { extensions: ["./index.ts"] },
    });
    // The add-on's entry sits in the committed bundled plugin metadata; its folder is not here.
    const entry = {
      dirName: "anthropic-subscription",
      manifest: {
        id: "anthropic-subscription",
        providerAttachments: ["anthropic"],
        providerAuthEnvVars: { anthropic: ["ANTHROPIC_OAUTH_TOKEN"] },
      },
    };
    fs.mkdirSync(path.join(tempRoot, "src", "plugins"), { recursive: true });
    fs.writeFileSync(
      path.join(tempRoot, "src", "plugins", "bundled-plugin-metadata.generated.ts"),
      `export const GENERATED_BUNDLED_PLUGIN_METADATA = ${JSON.stringify([entry], null, 2)} as const;\n`,
      "utf8",
    );

    // The subscription token keeps its place ahead of the API key, as with the folder there.
    expect(collectBundledProviderAuthEnvVars({ repoRoot: tempRoot })).toEqual({
      anthropic: ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
    });
  });
});
