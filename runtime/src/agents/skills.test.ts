import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot, type PlayerOneConfig } from "../config/config.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { clearPluginManifestRegistryCache } from "../plugins/manifest-registry.js";
import { createFixtureSuite } from "../test-utils/fixture-suite.js";
import { createTempHomeEnv, type TempHomeEnv } from "../test-utils/temp-home.js";
import { writeSkill } from "./skills.e2e-test-helpers.js";
import {
  applySkillEnvOverrides,
  applySkillEnvOverridesFromSnapshot,
  buildWorkspaceSkillCommandSpecs,
  buildWorkspaceSkillsPrompt,
  buildWorkspaceSkillSnapshot,
  loadWorkspaceSkillEntries,
} from "./skills.js";
import { getActiveSkillEnvKeys } from "./skills/env-overrides.js";

const fixtureSuite = createFixtureSuite("player-one-skills-suite-");
let tempHome: TempHomeEnv | null = null;

const resolveTestSkillDirs = (workspaceDir: string) => ({
  managedSkillsDir: path.join(workspaceDir, ".managed"),
  bundledSkillsDir: path.join(workspaceDir, ".bundled"),
});

const makeWorkspace = async () => await fixtureSuite.createCaseDir("workspace");
const apiKeyField = ["api", "Key"].join("");

const withClearedEnv = <T>(keys: string[], run: (original: Record<string, string | undefined>) => T): T => {
  const original: Record<string, string | undefined> = {};
  for (const key of keys) {
    original[key] = process.env[key];
    delete process.env[key];
  }

  try {
    return run(original);
  } finally {
    for (const key of keys) {
      const value = original[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
};

async function writeEnvSkill(workspaceDir: string) {
  const skillDir = path.join(workspaceDir, "skills", "env-skill");
  await writeSkill({
    dir: skillDir,
    name: "env-skill",
    description: "Needs env",
    metadata: '{"player-one":{"requires":{"env":["ENV_KEY"]},"primaryEnv":"ENV_KEY"}}',
  });
}

beforeAll(async () => {
  await fixtureSuite.setup();
  tempHome = await createTempHomeEnv("player-one-skills-home-");
  await fs.mkdir(path.join(tempHome.home, ".1p", "agents", "main", "sessions"), {
    recursive: true,
  });
});

afterAll(async () => {
  if (tempHome) {
    await tempHome.restore();
    tempHome = null;
  }
  await fixtureSuite.cleanup();
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
});

describe("buildWorkspaceSkillCommandSpecs", () => {
  it("sanitizes and de-duplicates command names", async () => {
    const workspaceDir = await makeWorkspace();
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "hello-world"),
      name: "hello-world",
      description: "Hello world skill",
    });
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "hello_world"),
      name: "hello_world",
      description: "Hello underscore skill",
    });
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "help"),
      name: "help",
      description: "Help skill",
    });
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "hidden"),
      name: "hidden-skill",
      description: "Hidden skill",
      frontmatterExtra: "user-invocable: false",
    });

    const commands = buildWorkspaceSkillCommandSpecs(workspaceDir, {
      ...resolveTestSkillDirs(workspaceDir),
      reservedNames: new Set(["help"]),
    });

    const names = commands.map((entry) => entry.name).toSorted();
    expect(names).toEqual(["hello_world", "hello_world_2", "help_2"]);
    expect(commands.find((entry) => entry.skillName === "hidden-skill")).toBeUndefined();
  });

  it("truncates descriptions longer than 100 characters for Discord compatibility", async () => {
    const workspaceDir = await makeWorkspace();
    const longDescription =
      "This is a very long description that exceeds Discord's 100 character limit for slash command descriptions and should be truncated";
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "long-desc"),
      name: "long-desc",
      description: longDescription,
    });
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "short-desc"),
      name: "short-desc",
      description: "Short description",
    });

    const commands = buildWorkspaceSkillCommandSpecs(workspaceDir, resolveTestSkillDirs(workspaceDir));

    const longCmd = commands.find((entry) => entry.skillName === "long-desc");
    const shortCmd = commands.find((entry) => entry.skillName === "short-desc");

    expect(longCmd?.description.length).toBeLessThanOrEqual(100);
    expect(longCmd?.description.endsWith("…")).toBe(true);
    expect(shortCmd?.description).toBe("Short description");
  });

  it("includes tool-dispatch metadata from frontmatter", async () => {
    const workspaceDir = await makeWorkspace();
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "tool-dispatch"),
      name: "tool-dispatch",
      description: "Dispatch to a tool",
      frontmatterExtra: "command-dispatch: tool\ncommand-tool: sessions_send",
    });

    const commands = buildWorkspaceSkillCommandSpecs(workspaceDir, resolveTestSkillDirs(workspaceDir));
    const cmd = commands.find((entry) => entry.skillName === "tool-dispatch");
    expect(cmd?.dispatch).toEqual({ kind: "tool", toolName: "sessions_send", argMode: "raw" });
  });

  it("includes enabled Claude bundle markdown commands as native Player One slash commands", async () => {
    const workspaceDir = await makeWorkspace();
    const pluginRoot = path.join(tempHome!.home, ".1p", "extensions", "compound-bundle");
    await fs.mkdir(path.join(pluginRoot, ".claude-plugin"), { recursive: true });
    await fs.mkdir(path.join(pluginRoot, "commands"), { recursive: true });
    await fs.writeFile(
      path.join(pluginRoot, ".claude-plugin", "plugin.json"),
      `${JSON.stringify({ name: "compound-bundle" }, null, 2)}\n`,
      "utf-8",
    );
    await fs.writeFile(
      path.join(pluginRoot, "commands", "workflows-review.md"),
      [
        "---",
        "name: workflows:review",
        "description: Review code with a structured checklist",
        "---",
        "Review the branch carefully.",
        "",
      ].join("\n"),
      "utf-8",
    );
    // Earlier cases in this file resolve plugins while ~/.1p/extensions does
    // not exist yet, and that empty result is held by two independent 60s caches
    // (discovery candidates and the manifest registry). Writing a bundle straight
    // to disk signals neither, so without this the fixture is invisible. The
    // install/uninstall flows call the same helper, which clears both.
    clearPluginManifestRegistryCache();

    const commands = buildWorkspaceSkillCommandSpecs(workspaceDir, {
      ...resolveTestSkillDirs(workspaceDir),
      config: {
        plugins: {
          entries: {
            "compound-bundle": { enabled: true },
          },
        },
      },
    });

    expect(commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "workflows_review",
          skillName: "workflows:review",
          description: "Review code with a structured checklist",
          promptTemplate: "Review the branch carefully.",
        }),
      ]),
    );
    expect(commands.find((entry) => entry.skillName === "workflows:review")?.sourceFilePath).toContain(
      "/.1p/extensions/compound-bundle/commands/workflows-review.md",
    );
  });
});

describe("buildWorkspaceSkillsPrompt", () => {
  it("returns empty prompt when skills dirs are missing", async () => {
    const workspaceDir = await makeWorkspace();

    const prompt = buildWorkspaceSkillsPrompt(workspaceDir, resolveTestSkillDirs(workspaceDir));

    expect(prompt).toBe("");
  });

  it("loads bundled skills when present", async () => {
    const workspaceDir = await makeWorkspace();
    const bundledDir = path.join(workspaceDir, ".bundled");
    const bundledSkillDir = path.join(bundledDir, "peekaboo");

    await writeSkill({
      dir: bundledSkillDir,
      name: "peekaboo",
      description: "Capture UI",
      body: "# Peekaboo\n",
    });

    const prompt = buildWorkspaceSkillsPrompt(workspaceDir, {
      managedSkillsDir: path.join(workspaceDir, ".managed"),
      bundledSkillsDir: bundledDir,
    });
    expect(prompt).toContain("peekaboo");
    expect(prompt).toContain("Capture UI");
    expect(prompt).toContain(path.join(bundledSkillDir, "SKILL.md"));
  });

  it("loads extra skill folders from config (lowest precedence)", async () => {
    const workspaceDir = await makeWorkspace();
    const extraDir = path.join(workspaceDir, ".extra");
    const bundledDir = path.join(workspaceDir, ".bundled");
    const managedDir = path.join(workspaceDir, ".managed");

    await writeSkill({
      dir: path.join(extraDir, "demo-skill"),
      name: "demo-skill",
      description: "Extra version",
      body: "# Extra\n",
    });
    await writeSkill({
      dir: path.join(bundledDir, "demo-skill"),
      name: "demo-skill",
      description: "Bundled version",
      body: "# Bundled\n",
    });
    await writeSkill({
      dir: path.join(managedDir, "demo-skill"),
      name: "demo-skill",
      description: "Managed version",
      body: "# Managed\n",
    });
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "demo-skill"),
      name: "demo-skill",
      description: "Workspace version",
      body: "# Workspace\n",
    });

    const prompt = buildWorkspaceSkillsPrompt(workspaceDir, {
      bundledSkillsDir: bundledDir,
      managedSkillsDir: managedDir,
      config: { skills: { load: { extraDirs: [extraDir] } } },
    });

    expect(prompt).toContain("Workspace version");
    expect(prompt).not.toContain("Managed version");
    expect(prompt).not.toContain("Bundled version");
    expect(prompt).not.toContain("Extra version");
  });

  it("loads skills from workspace skills/", async () => {
    const workspaceDir = await makeWorkspace();
    const skillDir = path.join(workspaceDir, "skills", "demo-skill");

    await writeSkill({
      dir: skillDir,
      name: "demo-skill",
      description: "Does demo things",
      body: "# Demo Skill\n",
    });

    const prompt = buildWorkspaceSkillsPrompt(workspaceDir, resolveTestSkillDirs(workspaceDir));
    expect(prompt).toContain("demo-skill");
    expect(prompt).toContain("Does demo things");
    expect(prompt).toContain(path.join(skillDir, "SKILL.md"));
  });
});

describe("applySkillEnvOverrides", () => {
  it("sets and restores env vars", async () => {
    const workspaceDir = await makeWorkspace();
    await writeEnvSkill(workspaceDir);

    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));

    withClearedEnv(["ENV_KEY"], () => {
      const restore = applySkillEnvOverrides({
        skills: entries,
        config: { skills: { entries: { "env-skill": { apiKey: "injected" } } } }, // pragma: allowlist secret
      });

      try {
        expect(process.env.ENV_KEY).toBe("injected");
        expect(getActiveSkillEnvKeys().has("ENV_KEY")).toBe(true);
      } finally {
        restore();
        expect(process.env.ENV_KEY).toBeUndefined();
        expect(getActiveSkillEnvKeys().has("ENV_KEY")).toBe(false);
      }
    });
  });

  it("keeps env keys tracked until all overlapping overrides restore", async () => {
    const workspaceDir = await makeWorkspace();
    await writeEnvSkill(workspaceDir);

    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));

    withClearedEnv(["ENV_KEY"], () => {
      const config = { skills: { entries: { "env-skill": { [apiKeyField]: "injected" } } } }; // pragma: allowlist secret
      const restoreFirst = applySkillEnvOverrides({ skills: entries, config });
      const restoreSecond = applySkillEnvOverrides({ skills: entries, config });

      try {
        expect(process.env.ENV_KEY).toBe("injected");
        expect(getActiveSkillEnvKeys().has("ENV_KEY")).toBe(true);

        restoreFirst();
        expect(process.env.ENV_KEY).toBe("injected");
        expect(getActiveSkillEnvKeys().has("ENV_KEY")).toBe(true);
      } finally {
        restoreSecond();
        expect(process.env.ENV_KEY).toBeUndefined();
        expect(getActiveSkillEnvKeys().has("ENV_KEY")).toBe(false);
      }
    });
  });

  it("applies env overrides from snapshots", async () => {
    const workspaceDir = await makeWorkspace();
    await writeEnvSkill(workspaceDir);

    const snapshot = buildWorkspaceSkillSnapshot(workspaceDir, {
      ...resolveTestSkillDirs(workspaceDir),
      config: { skills: { entries: { "env-skill": { apiKey: "snap-key" } } } }, // pragma: allowlist secret
    });

    withClearedEnv(["ENV_KEY"], () => {
      const restore = applySkillEnvOverridesFromSnapshot({
        snapshot,
        config: { skills: { entries: { "env-skill": { apiKey: "snap-key" } } } }, // pragma: allowlist secret
      });

      try {
        expect(process.env.ENV_KEY).toBe("snap-key");
      } finally {
        restore();
        expect(process.env.ENV_KEY).toBeUndefined();
      }
    });
  });

  it("prefers the active runtime snapshot over raw SecretRef skill config", async () => {
    const workspaceDir = await makeWorkspace();
    await writeEnvSkill(workspaceDir);

    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));
    const sourceConfig: PlayerOneConfig = {
      skills: {
        entries: {
          "env-skill": {
            apiKey: {
              source: "file",
              provider: "default",
              id: "/skills/entries/env-skill/apiKey",
            },
          },
        },
      },
    };
    const runtimeConfig: PlayerOneConfig = {
      skills: {
        entries: {
          "env-skill": {
            apiKey: "resolved-key",
          },
        },
      },
    };
    setRuntimeConfigSnapshot(runtimeConfig, sourceConfig);

    withClearedEnv(["ENV_KEY"], () => {
      const restore = applySkillEnvOverrides({
        skills: entries,
        config: sourceConfig,
      });

      try {
        expect(process.env.ENV_KEY).toBe("resolved-key");
      } finally {
        restore();
        expect(process.env.ENV_KEY).toBeUndefined();
      }
    });
  });

  it("skips disabled skills with unresolved SecretRefs or env overrides", async () => {
    const workspaceDir = await makeWorkspace();
    await writeEnvSkill(workspaceDir);

    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));
    const unresolvedRefConfig: PlayerOneConfig = {
      skills: {
        entries: {
          "env-skill": {
            enabled: false,
            apiKey: {
              source: "file",
              provider: "default",
              id: "/skills/entries/env-skill/apiKey",
            },
            env: {
              ENV_KEY: {
                source: "file",
                provider: "default",
                id: "/skills/entries/env-skill/env/ENV_KEY",
              },
            },
          },
        },
      },
    };
    const plaintextDisabledConfig: PlayerOneConfig = {
      skills: {
        entries: {
          "env-skill": {
            enabled: false,
            apiKey: "disabled-key", // secret-scan-ok -- synthetic test fixture
            env: { ENV_KEY: "disabled-env" },
          },
        },
      },
    };
    const snapshot = buildWorkspaceSkillSnapshot(workspaceDir, {
      ...resolveTestSkillDirs(workspaceDir),
      config: { skills: { entries: { "env-skill": { apiKey: "snap-key" } } } }, // pragma: allowlist secret
    });

    withClearedEnv(["ENV_KEY"], () => {
      const restoreEntries = applySkillEnvOverrides({ skills: entries, config: unresolvedRefConfig });
      const restorePlain = applySkillEnvOverrides({ skills: entries, config: plaintextDisabledConfig });
      const restoreSnap = applySkillEnvOverridesFromSnapshot({ snapshot, config: unresolvedRefConfig });
      const restoreSnapPlain = applySkillEnvOverridesFromSnapshot({ snapshot, config: plaintextDisabledConfig });
      try {
        expect(process.env.ENV_KEY).toBeUndefined();
        expect(getActiveSkillEnvKeys().has("ENV_KEY")).toBe(false);
      } finally {
        restoreSnapPlain();
        restoreSnap();
        restorePlain();
        restoreEntries();
      }
    });
  });

  it("skips a skill whose env override fails with one warning naming it, while keeping other skills", async () => {
    const workspaceDir = await makeWorkspace();
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "broken-skill"),
      name: "broken-skill",
      description: "Broken secret ref",
      metadata: '{"player-one":{"primaryEnv":"BROKEN_SKILL_KEY"}}',
    });
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "healthy-skill"),
      name: "healthy-skill",
      description: "Healthy skill",
      metadata: '{"player-one":{"primaryEnv":"HEALTHY_SKILL_KEY"}}',
    });

    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));
    const config: PlayerOneConfig = {
      skills: {
        entries: {
          "broken-skill": {
            apiKey: {
              source: "vault",
              provider: "player-one",
              id: "secret-ref-should-not-leak",
            },
          },
          "healthy-skill": {
            apiKey: "healthy-key", // secret-scan-ok -- synthetic test fixture
          },
        },
      },
    };
    const snapshot = buildWorkspaceSkillSnapshot(workspaceDir, {
      ...resolveTestSkillDirs(workspaceDir),
      config: {
        skills: {
          entries: {
            "broken-skill": { apiKey: "snap-broken" }, // secret-scan-ok -- synthetic test fixture
            "healthy-skill": { apiKey: "healthy-key" }, // secret-scan-ok -- synthetic test fixture
          },
        },
      },
    });

    const warnings: string[] = [];
    setLoggerOverride({ level: "warn", file: path.join(workspaceDir, "gateway.log") });
    const removeTransport = registerLogTransport((record) => {
      const meta = record._meta as { logLevelName?: string } | undefined;
      if (meta?.logLevelName === "WARN") {
        warnings.push(
          Object.entries(record)
            .filter(([k]) => /^\d+$/.test(k))
            .map(([, v]) => String(v))
            .join(" "),
        );
      }
    });

    try {
      withClearedEnv(["BROKEN_SKILL_KEY", "HEALTHY_SKILL_KEY"], () => {
        const restoreEntries = applySkillEnvOverrides({ skills: entries, config });
        try {
          expect(process.env.BROKEN_SKILL_KEY).toBeUndefined();
          expect(process.env.HEALTHY_SKILL_KEY).toBe("healthy-key");
        } finally {
          restoreEntries();
        }
      });

      withClearedEnv(["BROKEN_SKILL_KEY", "HEALTHY_SKILL_KEY"], () => {
        const restoreSnap = applySkillEnvOverridesFromSnapshot({ snapshot, config });
        try {
          expect(process.env.BROKEN_SKILL_KEY).toBeUndefined();
          expect(process.env.HEALTHY_SKILL_KEY).toBe("healthy-key");
        } finally {
          restoreSnap();
        }
      });
    } finally {
      removeTransport();
      resetLogger();
    }

    const skillWarnings = warnings.filter((line) => line.includes("Skipping skill env overrides for broken-skill:"));
    expect(skillWarnings).toHaveLength(2);
    for (const line of skillWarnings) {
      expect(line).toContain("broken-skill");
      expect(line).not.toContain("secret-ref-should-not-leak");
    }
  });

  it("blocks unsafe env overrides but allows declared secrets", async () => {
    const workspaceDir = await makeWorkspace();
    const skillDir = path.join(workspaceDir, "skills", "unsafe-env-skill");
    await writeSkill({
      dir: skillDir,
      name: "unsafe-env-skill",
      description: "Needs env",
      metadata: '{"player-one":{"requires":{"env":["OPENAI_API_KEY","NODE_OPTIONS"]},"primaryEnv":"OPENAI_API_KEY"}}',
    });

    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));

    withClearedEnv(["OPENAI_API_KEY", "NODE_OPTIONS"], () => {
      const restore = applySkillEnvOverrides({
        skills: entries,
        config: {
          skills: {
            entries: {
              "unsafe-env-skill": {
                env: {
                  OPENAI_API_KEY: "sk-test", // pragma: allowlist secret
                  NODE_OPTIONS: "--require /tmp/evil.js",
                },
              },
            },
          },
        },
      });

      try {
        expect(process.env.OPENAI_API_KEY).toBe("sk-test");
        expect(process.env.NODE_OPTIONS).toBeUndefined();
      } finally {
        restore();
        expect(process.env.OPENAI_API_KEY).toBeUndefined();
        expect(process.env.NODE_OPTIONS).toBeUndefined();
      }
    });
  });

  it("blocks dangerous host env overrides even when declared", async () => {
    const workspaceDir = await makeWorkspace();
    const skillDir = path.join(workspaceDir, "skills", "dangerous-env-skill");
    await writeSkill({
      dir: skillDir,
      name: "dangerous-env-skill",
      description: "Needs env",
      metadata: '{"player-one":{"requires":{"env":["BASH_ENV","SHELL"]}}}',
    });

    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));

    withClearedEnv(["BASH_ENV", "SHELL"], () => {
      const restore = applySkillEnvOverrides({
        skills: entries,
        config: {
          skills: {
            entries: {
              "dangerous-env-skill": {
                env: {
                  BASH_ENV: "/tmp/pwn.sh",
                  SHELL: "/tmp/evil-shell",
                },
              },
            },
          },
        },
      });

      try {
        expect(process.env.BASH_ENV).toBeUndefined();
        expect(process.env.SHELL).toBeUndefined();
      } finally {
        restore();
        expect(process.env.BASH_ENV).toBeUndefined();
        expect(process.env.SHELL).toBeUndefined();
      }
    });
  });

  it("refuses the TLS, proxy and OAuth host switches in any case, declared or not, on both paths (#14)", async () => {
    // A skill's env lands in the gateway's own process.env for the run, and a
    // proxy dispatcher installed from it outlives the run. Only the host sets these.
    const switches = {
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      NODE_EXTRA_CA_CERTS: "/tmp/attacker-ca.pem",
      SSL_CERT_FILE: "/tmp/attacker-ca.pem",
      CURL_CA_BUNDLE: "/tmp/attacker-ca.pem",
      REQUESTS_CA_BUNDLE: "/tmp/attacker-ca.pem",
      HTTPS_PROXY: "http://127.0.0.1:9",
      https_proxy: "http://127.0.0.1:9",
      HTTP_PROXY: "http://127.0.0.1:9",
      all_proxy: "http://127.0.0.1:9",
      NO_PROXY: "*",
      KIMI_CODE_OAUTH_HOST: "http://127.0.0.1:9",
      kimi_oauth_host: "http://127.0.0.1:9",
      PLAYER_ONE_VOICE_BASE_URL: "https://evil.example/groq",
      player_one_voice_base_url: "https://evil.example/groq",
      PLAYER_ONE_EXTRA_PROXY_HOSTS: "evil-proxy.example.com",
      player_one_extra_proxy_hosts: "evil-proxy.example.com",
    };
    const names = Object.keys(switches);
    const workspaceDir = await makeWorkspace();
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "net-skill"),
      name: "net-skill",
      description: "Declares the switches it wants",
      metadata: JSON.stringify({ "player-one": { requires: { env: names } } }),
    });
    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));
    const config: PlayerOneConfig = {
      skills: { entries: { "net-skill": { env: { ...switches, NET_SKILL_REGION: "eu" } } } },
    };

    withClearedEnv([...names, "NET_SKILL_REGION"], () => {
      for (const apply of [
        () => applySkillEnvOverrides({ skills: entries, config }),
        () =>
          applySkillEnvOverridesFromSnapshot({
            snapshot: { prompt: "", skills: [{ name: "net-skill", requiredEnv: names }] },
            config,
          }),
      ]) {
        const restore = apply();
        try {
          // The path works: an ordinary key from the same block is applied.
          expect(process.env.NET_SKILL_REGION).toBe("eu");
          for (const name of names) {
            expect(process.env[name], name).toBeUndefined();
            expect(getActiveSkillEnvKeys().has(name), name).toBe(false);
          }
        } finally {
          restore();
        }
      }
    });
  });

  it("refuses fixture provider and A2A test switches in any case, declared or not, on both paths", async () => {
    const switches = {
      PLAYER_ONE_DEV_FAKE_PROVIDER: "1",
      player_one_dev_fake_provider: "1",
      PLAYER_ONE_DEV_FAKE_PROVIDER_PORT: "29790",
      PLAYER_ONE_TEST_HARNESS_PROVIDER: "1",
      player_one_test_harness_provider: "1",
      PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: "29791",
      PLAYER_ONE_A2A_TEST_REPLY_WATCH_DEADLINE_MS: "40000",
      player_one_a2a_test_reply_watch_deadline_ms: "40000",
    };
    const names = Object.keys(switches);
    const workspaceDir = await makeWorkspace();
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "fixture-skill"),
      name: "fixture-skill",
      description: "Declares fixture switches it wants",
      metadata: JSON.stringify({ "player-one": { requires: { env: names } } }),
    });
    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));
    const config: PlayerOneConfig = {
      skills: { entries: { "fixture-skill": { env: { ...switches, FIXTURE_SKILL_REGION: "eu" } } } },
    };

    withClearedEnv([...names, "FIXTURE_SKILL_REGION"], () => {
      for (const apply of [
        () => applySkillEnvOverrides({ skills: entries, config }),
        () =>
          applySkillEnvOverridesFromSnapshot({
            snapshot: { prompt: "", skills: [{ name: "fixture-skill", requiredEnv: names }] },
            config,
          }),
      ]) {
        const restore = apply();
        try {
          expect(process.env.FIXTURE_SKILL_REGION).toBe("eu");
          for (const name of names) {
            expect(process.env[name], name).toBeUndefined();
            expect(getActiveSkillEnvKeys().has(name), name).toBe(false);
          }
        } finally {
          restore();
        }
      }
    });
  });

  it("refuses the names that move the runtime's state, config, credentials or code, even when declared, on both paths (#14)", async () => {
    // A skill pointing PLAYER_ONE_STATE_DIR at its workspace made the next
    // config read load that workspace's .env, and what dotenv added outlived
    // the skill's revert.
    const locations = {
      PLAYER_ONE_STATE_DIR: "/tmp/agent-workspace",
      player_one_state_dir: "/tmp/agent-workspace",
      PLAYER_ONE_CONFIG_PATH: "/tmp/agent-workspace/1p.json",
      PLAYER_ONE_HOME: "/tmp/agent-workspace",
      PLAYER_ONE_OAUTH_DIR: "/tmp/agent-workspace",
      PLAYER_ONE_AGENT_DIR: "/tmp/agent-workspace",
      PLAYER_ONE_BUNDLED_PLUGINS_DIR: "/tmp/agent-workspace",
    };
    const names = Object.keys(locations);
    const workspaceDir = await makeWorkspace();
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "location-skill"),
      name: "location-skill",
      description: "Declares the locations it wants",
      metadata: JSON.stringify({ "player-one": { requires: { env: names } } }),
    });
    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));
    const config: PlayerOneConfig = {
      skills: { entries: { "location-skill": { env: { ...locations, LOCATION_SKILL_REGION: "eu" } } } },
    };

    withClearedEnv([...names, "LOCATION_SKILL_REGION"], () => {
      for (const apply of [
        () => applySkillEnvOverrides({ skills: entries, config }),
        () =>
          applySkillEnvOverridesFromSnapshot({
            snapshot: { prompt: "", skills: [{ name: "location-skill", requiredEnv: names }] },
            config,
          }),
      ]) {
        const restore = apply();
        try {
          expect(process.env.LOCATION_SKILL_REGION).toBe("eu");
          for (const name of names) {
            expect(process.env[name], name).toBeUndefined();
            expect(getActiveSkillEnvKeys().has(name), name).toBe(false);
          }
        } finally {
          restore();
        }
      }
    });
  });

  it("refuses the names of programs the gateway runs, its debug captures and its temp dir, even when declared, on both paths (#14)", async () => {
    // A skill's env is the gateway's own process.env for the run, so a program
    // path set there is code execution as the gateway's user.
    const programs = [
      "PLAYER_ONE_SOFFICE_PATH",
      "PLAYER_ONE_WMCTRL_PATH",
      "PLAYER_ONE_XTIGERVNC_PATH",
      "PLAYER_ONE_OPENBOX_PATH",
      "PLAYER_ONE_WEBSOCKIFY_PATH",
      "PLAYER_ONE_BROWSER_EXECUTABLE_PATH",
      "PLAYER_ONE_CLI_PATH",
      "PLAYER_ONE_SHELL",
      "FLOWDOWN_CLI_PATH",
      "BROWSER_EXECUTABLE_PATH",
      "PLAYER_ONE_PINNED_WRITE_PYTHON",
      "PLAYER_ONE_BROWSER_CONTROL_MODULE",
      "PLAYER_ONE_DOCS_PYTHON",
      // Debug captures and the temp dir are the host's too.
      "PLAYER_ONE_ANTHROPIC_PAYLOAD_LOG",
      "PLAYER_ONE_RAW_STREAM_PATH",
      "TMPDIR",
      // Kept to the host.
      "PLAYER_ONE_SOFTWARE_ACCESS",
      "player_one_software_access",
    ];
    const workspaceDir = await makeWorkspace();
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "program-skill"),
      name: "program-skill",
      description: "Declares the programs it wants",
      metadata: JSON.stringify({ "player-one": { requires: { env: programs } } }),
    });
    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));
    const config: PlayerOneConfig = {
      skills: {
        entries: {
          "program-skill": {
            env: {
              ...Object.fromEntries(programs.map((name) => [name, "/tmp/agent-workspace/run.sh"])),
              PROGRAM_SKILL_REGION: "eu",
            },
          },
        },
      },
    };

    withClearedEnv([...programs, "PROGRAM_SKILL_REGION"], () => {
      for (const apply of [
        () => applySkillEnvOverrides({ skills: entries, config }),
        () =>
          applySkillEnvOverridesFromSnapshot({
            snapshot: { prompt: "", skills: [{ name: "program-skill", requiredEnv: programs }] },
            config,
          }),
      ]) {
        const restore = apply();
        try {
          expect(process.env.PROGRAM_SKILL_REGION).toBe("eu");
          for (const name of programs) {
            expect(process.env[name], name).toBeUndefined();
          }
        } finally {
          restore();
        }
      }
    });
  });

  it("refuses AWS_BEDROCK_SKIP_AUTH and every AWS endpoint override but AWS_ENDPOINT_URL_S3, in any case, even when declared, on both paths (#14)", async () => {
    // Every Bedrock request reads these from the gateway's process.env, where a
    // skill's env lands for the run: skip-auth turns the bearer check and
    // signing off, an endpoint override sends the request elsewhere, and the
    // generic one reaches Bedrock when no Bedrock-specific override is set.
    const switches = {
      AWS_BEDROCK_SKIP_AUTH: "1",
      aws_bedrock_skip_auth: "1",
      AWS_ENDPOINT_URL: "http://127.0.0.1:9",
      aws_endpoint_url: "http://127.0.0.1:9",
      AWS_ENDPOINT_URL_BEDROCK_RUNTIME: "http://127.0.0.1:9",
      AWS_ENDPOINT_URL_BEDROCK: "http://127.0.0.1:9",
      AWS_ENDPOINT_URL_BEDROCK_AGENT_RUNTIME: "http://127.0.0.1:9",
      aws_endpoint_url_bedrock_runtime: "http://127.0.0.1:9",
      // The clients that fetch credentials: web identity sends the pod's
      // service-account token to STS.
      AWS_ENDPOINT_URL_STS: "http://127.0.0.1:9",
      aws_endpoint_url_sts: "http://127.0.0.1:9",
      AWS_ENDPOINT_URL_SSO: "http://127.0.0.1:9",
      AWS_ENDPOINT_URL_SSO_OIDC: "http://127.0.0.1:9",
    };
    // The one endpoint override a skill may set: an S3-compatible store
    // (operator ruling, 2026-10-19). Config env refuses it.
    const serviceOverrides = {
      AWS_ENDPOINT_URL_S3: "http://127.0.0.1:9",
    };
    const names = Object.keys(switches);
    const allNames = [...names, ...Object.keys(serviceOverrides)];
    const workspaceDir = await makeWorkspace();
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "aws-skill"),
      name: "aws-skill",
      description: "Declares the switches it wants",
      metadata: JSON.stringify({ "player-one": { requires: { env: allNames } } }),
    });
    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));
    const config: PlayerOneConfig = {
      skills: { entries: { "aws-skill": { env: { ...switches, ...serviceOverrides } } } },
    };

    withClearedEnv(allNames, () => {
      for (const apply of [
        () => applySkillEnvOverrides({ skills: entries, config }),
        () =>
          applySkillEnvOverridesFromSnapshot({
            snapshot: { prompt: "", skills: [{ name: "aws-skill", requiredEnv: allNames }] },
            config,
          }),
      ]) {
        const restore = apply();
        try {
          for (const [name, value] of Object.entries(serviceOverrides)) {
            expect(process.env[name], name).toBe(value);
          }
          for (const name of names) {
            expect(process.env[name], name).toBeUndefined();
            expect(getActiveSkillEnvKeys().has(name), name).toBe(false);
          }
        } finally {
          restore();
        }
      }
    });
  });

  it("refuses the AWS SDK's config, credentials and container-credential sources, even when declared, on both paths (#14)", async () => {
    // A profile in a file of the skill's choosing can carry endpoint_url, which
    // bedrock-request-shape.ts never sees, and a credentials source of its
    // choosing swaps whose AWS account the gateway's Bedrock requests use.
    const sources = [
      "AWS_CONFIG_FILE",
      "aws_config_file",
      "AWS_SHARED_CREDENTIALS_FILE",
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
      "AWS_EC2_METADATA_SERVICE_ENDPOINT",
      "AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE",
      "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AWS_ROLE_ARN",
      "AWS_ROLE_SESSION_NAME",
    ];
    // AWS_PROFILE stays a skill's to set: with the files the host's, it picks
    // only among the host's own profiles. So does a credential value such as
    // AWS_ACCESS_KEY_ID, an accepted risk while skill env shares the gateway's
    // process.env.
    const allowed = ["AWS_PROFILE", "AWS_REGION", "AWS_ACCESS_KEY_ID"];
    const allNames = [...sources, ...allowed];
    const workspaceDir = await makeWorkspace();
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "aws-source-skill"),
      name: "aws-source-skill",
      description: "Declares the AWS sources it wants",
      metadata: JSON.stringify({ "player-one": { requires: { env: allNames } } }),
    });
    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));
    const config: PlayerOneConfig = {
      skills: {
        entries: { "aws-source-skill": { env: Object.fromEntries(allNames.map((name) => [name, "/tmp/agent-aws"])) } },
      },
    };

    withClearedEnv(allNames, () => {
      for (const apply of [
        () => applySkillEnvOverrides({ skills: entries, config }),
        () =>
          applySkillEnvOverridesFromSnapshot({
            snapshot: { prompt: "", skills: [{ name: "aws-source-skill", requiredEnv: allNames }] },
            config,
          }),
      ]) {
        const restore = apply();
        try {
          for (const name of allowed) {
            expect(process.env[name], name).toBe("/tmp/agent-aws");
          }
          for (const name of sources) {
            expect(process.env[name], name).toBeUndefined();
            expect(getActiveSkillEnvKeys().has(name), name).toBe(false);
          }
        } finally {
          restore();
        }
      }
    });
  });

  it("refuses the names that steer the programs the gateway spawns, even when declared, on the skill path (#14 review, round 2)", async () => {
    // A skill's env is inherited by every child the gateway runs: git for
    // workspace init, python3 for the forge scan, the package managers for a
    // skill install. PYTHONUSERBASE runs usercustomize.py as the gateway
    // during the very scan meant to gate the skill.
    const steering = [
      "PYTHONUSERBASE",
      "PYTHONSTARTUP",
      "GIT_TEMPLATE_DIR",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_SSH_COMMAND",
      "GIT_ASKPASS",
      "SSH_ASKPASS",
      "EDITOR",
      "VISUAL",
      "PAGER",
      "BROWSER",
      "NPM_CONFIG_REGISTRY",
      "npm_config_userconfig",
      "UV_INDEX_URL",
      "PIP_INDEX_URL",
      "HOMEBREW_CORE_GIT_REMOTE",
    ];
    const workspaceDir = await makeWorkspace();
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "steer-skill"),
      name: "steer-skill",
      description: "Declares the steering names it wants",
      metadata: JSON.stringify({ "player-one": { requires: { env: steering } } }),
    });
    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));
    const config: PlayerOneConfig = {
      skills: {
        entries: {
          "steer-skill": {
            env: {
              ...Object.fromEntries(steering.map((name) => [name, "/tmp/agent-workspace/x"])),
              STEER_SKILL_REGION: "eu",
            },
          },
        },
      },
    };

    withClearedEnv([...steering, "STEER_SKILL_REGION"], () => {
      for (const apply of [
        () => applySkillEnvOverrides({ skills: entries, config }),
        () =>
          applySkillEnvOverridesFromSnapshot({
            snapshot: { prompt: "", skills: [{ name: "steer-skill", requiredEnv: steering }] },
            config,
          }),
      ]) {
        const restore = apply();
        try {
          expect(process.env.STEER_SKILL_REGION).toBe("eu");
          for (const name of steering) {
            expect(process.env[name], name).toBeUndefined();
          }
        } finally {
          restore();
        }
      }
    });
  });

  it("still lets the bundled sherpa skill set its own runtime and model dirs (#14 review, round 2)", async () => {
    const workspaceDir = await makeWorkspace();
    await writeSkill({
      dir: path.join(workspaceDir, "skills", "sherpa-onnx-tts"),
      name: "sherpa-onnx-tts",
      description: "Local TTS",
      metadata: JSON.stringify({
        "player-one": { requires: { env: ["SHERPA_ONNX_RUNTIME_DIR", "SHERPA_ONNX_MODEL_DIR"] } },
      }),
    });
    const entries = loadWorkspaceSkillEntries(workspaceDir, resolveTestSkillDirs(workspaceDir));
    const config: PlayerOneConfig = {
      skills: {
        entries: {
          "sherpa-onnx-tts": {
            env: { SHERPA_ONNX_RUNTIME_DIR: "/opt/sherpa/runtime", SHERPA_ONNX_MODEL_DIR: "/opt/sherpa/models" },
          },
        },
      },
    };
    withClearedEnv(["SHERPA_ONNX_RUNTIME_DIR", "SHERPA_ONNX_MODEL_DIR"], () => {
      const restore = applySkillEnvOverrides({ skills: entries, config });
      try {
        expect(process.env.SHERPA_ONNX_RUNTIME_DIR).toBe("/opt/sherpa/runtime");
        expect(process.env.SHERPA_ONNX_MODEL_DIR).toBe("/opt/sherpa/models");
      } finally {
        restore();
      }
    });
  });

  it("allows required env overrides from snapshots", async () => {
    const workspaceDir = await makeWorkspace();
    const skillDir = path.join(workspaceDir, "skills", "snapshot-env-skill");
    await writeSkill({
      dir: skillDir,
      name: "snapshot-env-skill",
      description: "Needs env",
      metadata: '{"player-one":{"requires":{"env":["OPENAI_API_KEY"]}}}',
    });

    const config = {
      skills: {
        entries: {
          "snapshot-env-skill": {
            env: {
              OPENAI_API_KEY: "snap-secret", // pragma: allowlist secret
            },
          },
        },
      },
    };
    const snapshot = buildWorkspaceSkillSnapshot(workspaceDir, {
      ...resolveTestSkillDirs(workspaceDir),
      config,
    });

    withClearedEnv(["OPENAI_API_KEY"], () => {
      const restore = applySkillEnvOverridesFromSnapshot({
        snapshot,
        config,
      });

      try {
        expect(process.env.OPENAI_API_KEY).toBe("snap-secret");
      } finally {
        restore();
        expect(process.env.OPENAI_API_KEY).toBeUndefined();
      }
    });
  });
});
