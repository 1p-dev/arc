import { describe, expect, it } from "vitest";
import { buildSandboxEnv } from "../bash-tools.shared.js";
import { createDockerSandboxBackendHandle } from "./docker-backend.js";
import { buildSandboxCreateArgs } from "./docker.js";
import { sanitizeSandboxContainerEnv } from "./sanitize-env-vars.js";
import type { SandboxDockerConfig } from "./types.js";

function makeDockerCfg(env: Record<string, string>): SandboxDockerConfig {
  return {
    image: "player-one-sandbox:test",
    containerPrefix: "player-one-sbx-",
    workdir: "/workspace",
    readOnlyRoot: true,
    tmpfs: [],
    network: "none",
    capDrop: ["ALL"],
    env,
  };
}

function collectEnvArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === "--env") {
      out.push(args[i + 1]);
    }
  }
  return out;
}

describe("sandbox container env sanitization", () => {
  it("applies strict allowlist mode by default while keeping standard non-secret container variables", () => {
    const args = buildSandboxCreateArgs({
      name: "player-one-sbx-strict",
      cfg: makeDockerCfg({
        LANG: "C.UTF-8",
        NODE_ENV: "production",
        HTTPS_PROXY: "http://proxy.internal:8080",
        CI: "true",
        DEBIAN_FRONTEND: "noninteractive",
        PYTHONUNBUFFERED: "1",
        UNLISTED_CUSTOM_VAR: "value",
        OPENAI_API_KEY: "sk-test-value", // secret-scan-ok: test fixture
      }),
      scopeKey: "agent:test",
    });

    const envArgs = collectEnvArgs(args);
    expect(envArgs).toContain("LANG=C.UTF-8");
    expect(envArgs).toContain("NODE_ENV=production");
    expect(envArgs).toContain("HTTPS_PROXY=http://proxy.internal:8080");
    expect(envArgs).toContain("CI=true");
    expect(envArgs).toContain("DEBIAN_FRONTEND=noninteractive");
    expect(envArgs).toContain("PYTHONUNBUFFERED=1");
    expect(envArgs.some((entry) => entry.startsWith("UNLISTED_CUSTOM_VAR="))).toBe(false);
    expect(envArgs.some((entry) => entry.startsWith("OPENAI_API_KEY="))).toBe(false); // secret-scan-ok: assertion on blocked env var name
  });

  it("separates sensitive blocks from non-allowlisted omissions", () => {
    const res = sanitizeSandboxContainerEnv({
      LANG: "C.UTF-8",
      UNLISTED_CUSTOM_VAR: "value",
      OPENAI_API_KEY: "sk-test-value", // secret-scan-ok: test fixture
    });
    expect(res.allowed).toEqual({ LANG: "C.UTF-8" });
    expect(res.blockedSensitive).toEqual(["OPENAI_API_KEY"]);
    expect(res.omittedNonAllowlisted).toEqual(["UNLISTED_CUSTOM_VAR"]);
  });

  it("sanitizes handle.env and buildSandboxEnv consistently for docker exec", () => {
    const handle = createDockerSandboxBackendHandle({
      containerName: "player-one-sbx-exec",
      workdir: "/workspace",
      image: "player-one-sandbox:test",
      env: {
        LANG: "C.UTF-8",
        CI: "1",
        UNLISTED_CUSTOM_VAR: "value",
        OPENAI_API_KEY: "sk-test-value", // secret-scan-ok: test fixture
      },
    });
    expect(handle.env).toEqual({ LANG: "C.UTF-8", CI: "1" });

    const execEnv = buildSandboxEnv({
      defaultPath: "/usr/bin:/bin",
      containerWorkdir: "/workspace",
      sandboxEnv: {
        LANG: "C.UTF-8",
        UNLISTED_CUSTOM_VAR: "value",
        OPENAI_API_KEY: "sk-test-value", // secret-scan-ok: test fixture
      },
      paramsEnv: {
        SAFE_CMD_FLAG: "yes",
        GITHUB_TOKEN: "gh-secret", // secret-scan-ok: test fixture
      },
    });
    expect(execEnv.LANG).toBe("C.UTF-8");
    expect(execEnv.SAFE_CMD_FLAG).toBe("yes");
    expect(execEnv.UNLISTED_CUSTOM_VAR).toBeUndefined();
    expect(execEnv.OPENAI_API_KEY).toBeUndefined();
    expect(execEnv.GITHUB_TOKEN).toBeUndefined();
  });

  it("allows callers to extend the allowlist via envSanitizationOptions", () => {
    const args = buildSandboxCreateArgs({
      name: "player-one-sbx-custom-allow",
      cfg: makeDockerCfg({
        LANG: "C.UTF-8",
        CUSTOM_FLAG: "enabled",
        OPENAI_API_KEY: "sk-test-value", // secret-scan-ok: test fixture
      }),
      scopeKey: "agent:test",
      envSanitizationOptions: {
        customAllowedPatterns: [/^CUSTOM_FLAG$/],
      },
    });

    const envArgs = collectEnvArgs(args);
    expect(envArgs).toContain("LANG=C.UTF-8");
    expect(envArgs).toContain("CUSTOM_FLAG=enabled");
    expect(envArgs.some((entry) => entry.startsWith("OPENAI_API_KEY="))).toBe(false); // secret-scan-ok: assertion on blocked env var name
  });
});
