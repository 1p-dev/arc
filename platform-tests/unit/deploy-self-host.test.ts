import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const read = (rel: string): string => readFileSync(path.join(repoRoot, rel), "utf8");

// Secret-shaped environment variable names in deploy/.env.example that must not
// leak into search-indexer or fold via `env_file: .env`.
const SECRET_ENV_NAME_RE = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|PRIVATE)(?:_|$)/u;

// Names each service legitimately reads from .env via env_file.
const SEARCH_INDEXER_ALLOWED_SECRETS = new Set([
  // Shared API key guarding search-indexer write routes.
  "SEARCH_INDEXER_API_KEY",
]);
const FOLD_ALLOWED_SECRETS = new Set([
  // Fold's own embedding provider keys (at most one set in .env).
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  // Fold's own admin token (read into ADMIN_BOOTSTRAP_TOKEN / ADMIN_API_KEY, then unset before exec).
  "FOLD_TOKEN",
  // Gateway token read by Fold's entrypoint to derive LLM_PROVIDER_ARC_API_KEY, then unset before exec.
  "PLAYER_ONE_GATEWAY_TOKEN",
]);

function extractSecretEnvNames(envExample: string): string[] {
  const names = new Set<string>();
  for (const match of envExample.matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*)=/gmu)) {
    const name = match[1];
    if (name && SECRET_ENV_NAME_RE.test(name)) {
      names.add(name);
    }
  }
  return [...names].toSorted();
}

function extractComposeServiceBlock(compose: string, serviceName: string): string {
  const lines = compose.split(/\r?\n/u);
  const startHeader = `  ${serviceName}:`;
  const startIdx = lines.findIndex((line) => line === startHeader);
  if (startIdx === -1) {
    throw new Error(`Service '${serviceName}' not found in docker-compose.yml`);
  }
  const block: string[] = [lines[startIdx]];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^(?:  [a-z0-9_-]+:|[a-z])/u.test(line)) {
      break;
    }
    block.push(line);
  }
  return block.join("\n");
}

function extractBlankedEnvNames(serviceBlock: string): Set<string> {
  const lines = serviceBlock.split(/\r?\n/u);
  const envStart = lines.findIndex((line) => line === "    environment:");
  const blanked = new Set<string>();
  if (envStart === -1) {
    return blanked;
  }
  for (let i = envStart + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^    [a-z]/u.test(line)) {
      break;
    }
    const mapMatch = /^\s{6,}([A-Z][A-Z0-9_]*):\s*(?:""|'')\s*(?:#.*)?$/u.exec(line);
    if (mapMatch?.[1]) {
      blanked.add(mapMatch[1]);
      continue;
    }
    const listMatch = /^\s{6,}-\s*([A-Z][A-Z0-9_]*)=\s*(?:#.*)?$/u.exec(line);
    if (listMatch?.[1]) {
      blanked.add(listMatch[1]);
    }
  }
  return blanked;
}

function extractEntrypointUnsetNames(serviceBlock: string): Set<string> {
  const lines = serviceBlock.split(/\r?\n/u);
  const epStart = lines.findIndex((line) => line === "    entrypoint:");
  const unsetNames = new Set<string>();
  if (epStart === -1) {
    return unsetNames;
  }
  const epLines: string[] = [];
  for (let i = epStart + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^    [a-z]/u.test(line)) {
      break;
    }
    if (!/^\s*#/u.test(line)) {
      epLines.push(line);
    }
  }
  const script = epLines.join("\n");
  // Stop at the shell `exec` command (not `find ... -exec`).
  const beforeExec = script.split(/(?:^|;)\s*exec\s+/u)[0] ?? script;
  // Match only unconditional `unset ...` statements (at start or after `;`),
  // never conditional `[ -n ... ] || unset VAR`.
  for (const match of beforeExec.matchAll(/(?:^|;)\s*unset\s+([A-Z0-9_ ]+?)(?=;|$)/gmu)) {
    for (const token of match[1].trim().split(/\s+/u)) {
      if (/^[A-Z][A-Z0-9_]*$/u.test(token)) {
        unsetNames.add(token);
      }
    }
  }
  return unsetNames;
}

function findUnblankedSecrets(params: { envExample: string; compose: string }): {
  searchIndexer: string[];
  fold: string[];
} {
  const secretNames = extractSecretEnvNames(params.envExample);
  const searchIndexerBlanked = extractBlankedEnvNames(
    extractComposeServiceBlock(params.compose, "search-indexer"),
  );
  const foldBlock = extractComposeServiceBlock(params.compose, "fold");
  const foldBlanked = extractBlankedEnvNames(foldBlock);
  const foldUnset = extractEntrypointUnsetNames(foldBlock);

  const searchIndexer: string[] = [];
  const fold: string[] = [];
  for (const name of secretNames) {
    if (!SEARCH_INDEXER_ALLOWED_SECRETS.has(name) && !searchIndexerBlanked.has(name)) {
      searchIndexer.push(name);
    }
    if (!FOLD_ALLOWED_SECRETS.has(name) && !foldBlanked.has(name) && !foldUnset.has(name)) {
      fold.push(name);
    }
  }
  return { searchIndexer, fold };
}

describe("top-level self-host deploy directory", () => {
  it("ships the five-step self-host artefacts at top-level deploy/", () => {
    for (const rel of [
      "deploy/README.md",
      "deploy/.env.example",
      "deploy/docker-compose.yml",
      "deploy/smoke-check.sh",
      "deploy/start.sh",
      "deploy/1p.json",
      "deploy/docker-setup.mjs",
      "deploy/pin-bundled-plugins.mjs",
      "deploy/systemd/player-one-vault.service",
      "deploy/templates/BOOTSTRAP.md",
    ]) {
      expect(existsSync(path.join(repoRoot, rel)), rel).toBe(true);
    }
  });

  it("removes the literal default gateway token and PaaS-only keys from deploy/.env.example", () => {
    const envExample = read("deploy/.env.example");
    expect(envExample).not.toContain("dev-gateway-token-12345");
    for (const paasKey of [
      "INSTANCE_ID",
      "INSTANCE_DOMAIN",
      "INSTANCE_PLAN",
      "PLAYER_ONE_ADMIN_API_URL",
      "PLAYER_ONE_ADMIN_INSTANCE_TOKEN",
    ]) {
      expect(envExample).not.toContain(paasKey);
    }
    for (const requiredKey of [
      "PLAYER_ONE_GATEWAY_TOKEN=",
      "PLAYER_ONE_INTERNAL_SECRET=",
      "PLAYER_ONE_SEED_USERNAME=",
      "PLAYER_ONE_SEED_PASSWORD=",
      "PLAYER_ONE_PUBLIC_URL=",
    ]) {
      expect(envExample).toContain(requiredKey);
    }
  });

  it("uses public ghcr.io/1p-dev/arc/* images, named volumes, optional profiles, and no insecure dashboard", () => {
    const compose = read("deploy/docker-compose.yml");

    // Never point the public compose file at private hosted or non-public ghcr.io images.
    expect(compose).not.toContain("ghcr.io/1p-dev/1p/");
    for (const match of compose.matchAll(/ghcr\.io\/[^\s"'}]+/gu)) {
      expect(match[0]).toMatch(/^ghcr\.io\/1p-dev\/(?:arc\/|fold-community:)/u);
    }

    expect(compose).not.toContain("${ARC_VERSION:-latest}");
    for (const svc of ["gateway", "ui", "search-indexer", "voice-bot"]) {
      expect(compose).toContain(
        `ghcr.io/1p-dev/arc/${svc}:\${ARC_VERSION:?set ARC_VERSION in .env (the installer does this)}`,
      );
    }

    // No host bind-mount volumes or insecure Traefik dashboard by default.
    expect(compose).not.toContain(".docker-volumes");
    expect(compose).not.toContain("--api.insecure=true");
    expect(compose).not.toContain("8081:8080");

    // Fold is part of Arc: no profile, so an installed older upgrade.sh brings it up with
    // a plain `docker compose up -d`, and FOLD_URL / FOLD_TOKEN come from .env via env_file
    // (never shell interpolation); start.sh defaults FOLD_URL and makes FOLD_TOKEN if absent.
    expect(compose).not.toContain('profiles: ["fold"]');
    expect(compose).toContain('profiles: ["voice-bot"]');
    expect(compose).toContain("path: .env");
    expect(compose).not.toMatch(/(?<!\$)\$\{FOLD_URL/u);
    expect(compose).not.toMatch(/(?<!\$)\$\{FOLD_TOKEN/u);

    // Third-party and Fold images are pinned (never :latest).
    expect(compose).toMatch(/TRAEFIK_IMAGE:-traefik:v3\.6\.\d+/u);
    expect(compose).toContain(
      "image: ${FOLD_IMAGE:-ghcr.io/1p-dev/fold-community:${FOLD_VERSION:-0.6.4}}",
    );
    expect(compose).toMatch(/QDRANT_IMAGE:-qdrant\/qdrant:v\d+\.\d+\.\d+/u);

    // No literal default gateway token in compose.
    expect(compose).not.toContain("dev-gateway-token-12345");
  });

  it("mounts player-one-home at gateway's path in search-indexer so persisted workspace paths resolve", () => {
    const compose = read("deploy/docker-compose.yml");
    const gatewayBlock = extractComposeServiceBlock(compose, "gateway");
    const indexerBlock = extractComposeServiceBlock(compose, "search-indexer");

    const gatewayHomeMount = /^\s*-\s*player-one-home:([^\s:]+)\s*$/mu.exec(gatewayBlock)?.[1];
    expect(gatewayHomeMount).toBe("/home/node/.1p");

    // The gateway persists workspaces.localPath (in orchestration.db) and agent
    // workspace paths under its own player-one-home mount. Mounting the volume
    // elsewhere in search-indexer makes iterateWorkspaceScopes skip every
    // workspace and lets reconcile sweep live-ingested workspace_file rows away.
    expect(indexerBlock).toContain(`- player-one-home:${gatewayHomeMount}:ro`);
    expect(indexerBlock).not.toContain("- player-one-home:/player-one:ro");
    expect(indexerBlock).toContain(`SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME: ${gatewayHomeMount}`);
    expect(indexerBlock).toContain(
      `SEARCH_INDEXER_PLAYER_ONE_CONFIG_PATH: ${gatewayHomeMount}/1p.json`,
    );
    expect(indexerBlock).toContain(
      `SEARCH_INDEXER_WORKSPACE_BASE_PATH: ${gatewayHomeMount}/workspaces`,
    );
  });

  it("removes ops/deploy and retires podman/docker setup residue", () => {
    expect(existsSync(path.join(repoRoot, "ops/deploy"))).toBe(false);
    expect(existsSync(path.join(repoRoot, "ops/ui-host"))).toBe(false);
    expect(existsSync(path.join(repoRoot, "ops/deploy/ui-host"))).toBe(false);
    expect(existsSync(path.join(repoRoot, "ops/deploy/docker-compose.fold-local.yml"))).toBe(false);

    for (const deleted of [
      "runtime/scripts/podman/setup.sh",
      "runtime/scripts/podman/player-one.container.in",
      "runtime/scripts/run-player-one-podman.sh",
      "runtime/player-one.podman.env",
      "runtime/scripts/docker/setup.sh",
    ]) {
      expect(existsSync(path.join(repoRoot, deleted)), deleted).toBe(false);
    }
    // Keep the cleanup-smoke test fixture.
    expect(existsSync(path.join(repoRoot, "runtime/scripts/docker/cleanup-smoke/Dockerfile"))).toBe(
      true,
    );
  });
});

describe("one-line installer, upgrade, and restore scripts", () => {
  it("ships executable install, upgrade, restore, and test scripts alongside deploy/versions.env", () => {
    for (const rel of [
      "deploy/versions.env",
      "deploy/install.sh",
      "deploy/upgrade.sh",
      "deploy/restore.sh",
      "deploy/test/installer-unit-test.sh",
      "deploy/test/dind-harness.sh",
    ]) {
      expect(existsSync(path.join(repoRoot, rel)), rel).toBe(true);
    }
    for (const exe of [
      "deploy/install.sh",
      "deploy/upgrade.sh",
      "deploy/restore.sh",
      "deploy/test/installer-unit-test.sh",
      "deploy/test/dind-harness.sh",
    ]) {
      accessSync(path.join(repoRoot, exe), constants.X_OK);
    }
  });

  it("pins concrete versions in deploy/versions.env (never latest) with multi-arch Fold Community", () => {
    const versions = read("deploy/versions.env");
    expect(versions).toMatch(/^ARC_VERSION=\d+\.\d+\.\d+/mu);
    expect(versions).not.toMatch(/^ARC_VERSION=latest/mu);
    expect(versions).toContain("FOLD_VERSION=0.6.4");
    expect(versions).not.toMatch(/^FOLD_VERSION=latest/mu);
    expect(versions).not.toMatch(/^FOLD_IMAGE=/mu);
    expect(versions).toMatch(/^QDRANT_IMAGE=qdrant\/qdrant:v\d+\.\d+\.\d+/mu);
    expect(versions).toMatch(/^TRAEFIK_IMAGE=traefik:v3\.6\.\d+/mu);
    expect(versions).toMatch(/^BACKUP_HELPER_IMAGE=alpine:\d+\.\d+@sha256:[0-9a-f]{64}$/mu);
  });

  it("keeps companion image defaults identical across docker-compose.yml, versions.env, and install.sh", () => {
    const compose = read("deploy/docker-compose.yml");
    const versions = read("deploy/versions.env");
    const installSh = read("deploy/install.sh");

    const composeTraefik = compose.match(/\$\{TRAEFIK_IMAGE:-([^}]+)\}/u)?.[1];
    const versionsTraefik = versions.match(/^TRAEFIK_IMAGE=(.+)$/mu)?.[1]?.trim();
    const installTraefik = installSh.match(/^DEFAULT_TRAEFIK_IMAGE="([^"]+)"$/mu)?.[1];
    expect(composeTraefik).toBeTruthy();
    expect(composeTraefik).toBe(versionsTraefik);
    expect(installTraefik).toBe(versionsTraefik);

    const composeQdrant = compose.match(/\$\{QDRANT_IMAGE:-([^}]+)\}/u)?.[1];
    const versionsQdrant = versions.match(/^QDRANT_IMAGE=(.+)$/mu)?.[1]?.trim();
    const installQdrant = installSh.match(/^DEFAULT_QDRANT_IMAGE="([^"]+)"$/mu)?.[1];
    expect(composeQdrant).toBeTruthy();
    expect(composeQdrant).toBe(versionsQdrant);
    expect(installQdrant).toBe(versionsQdrant);

    const composeFold = compose.match(
      /\$\{FOLD_IMAGE:-ghcr\.io\/1p-dev\/fold-community:\$\{FOLD_VERSION:-([^}]+)\}\}/u,
    )?.[1];
    const versionsFold = versions.match(/^FOLD_VERSION=(.+)$/mu)?.[1]?.trim();
    const installFold = installSh.match(/^DEFAULT_FOLD_VERSION="([^"]+)"$/mu)?.[1];
    expect(composeFold).toBeTruthy();
    expect(composeFold).toBe(versionsFold);
    expect(installFold).toBe(versionsFold);

    // Pin Traefik v3.6 encodedCharacters flags so /__files__/<token>/<encodeURIComponent(filename)> passes.
    const dindHarness = read("deploy/test/dind-harness.sh");
    for (const flag of [
      "allowEncodedSlash",
      "allowEncodedBackSlash",
      "allowEncodedNullCharacter",
      "allowEncodedSemicolon",
      "allowEncodedPercent",
      "allowEncodedQuestionMark",
      "allowEncodedHash",
    ]) {
      const cliArg = `--entrypoints.web.http.encodedCharacters.${flag}=true`;
      expect(compose, cliArg).toContain(cliArg);
      expect(dindHarness, cliArg).toContain(cliArg);
    }
  });

  it("leads root README with the one-line installer and keeps manual steps in deploy/README.md", () => {
    const rootReadme = read("README.md");
    expect(rootReadme).toContain("curl -fsSL https://1p.dev/install | bash");
    expect(rootReadme).toContain("./upgrade.sh");
    expect(rootReadme).not.toContain("raw.githubusercontent.com/1p-dev/arc");
    expect(rootReadme).not.toContain("Replace `v4.1.0`");

    const deployReadme = read("deploy/README.md");
    expect(deployReadme).toContain("## One-line install (recommended)");
    expect(deployReadme).toContain("curl -fsSL https://1p.dev/install | bash");
    expect(deployReadme).toContain("## Five-step quick start (manual)");
    expect(deployReadme).toContain(
      "Database changes only go forward; going back needs this backup.",
    );
    expect(deployReadme).not.toContain("raw.githubusercontent.com/1p-dev/arc");
    expect(deployReadme).not.toContain("Replace `v4.1.0`");
    // Fold Community is multi-arch, so the old Apple Silicon amd64 workaround is gone.
    expect(deployReadme).not.toContain("DOCKER_DEFAULT_PLATFORM=linux/amd64");
    // Memory search indexing note and Docker context / DOCKER_HOST note.
    expect(deployReadme).toContain(
      "Memory search starts indexing by itself within a minute of connecting an AI account after sign-in.",
    );
    expect(deployReadme).toContain("docker context show");
    expect(deployReadme).toContain("DOCKER_HOST");
    // Windows newcomers: the steps live under one heading that the root README,
    // the deploy README and the installer's native-Windows refusal all link to.
    expect(deployReadme).toMatch(/^## Windows \(WSL2\)$/mu);
    expect(deployReadme).toContain("](#windows-wsl2)");
    expect(rootReadme).toContain("](deploy/README.md#windows-wsl2)");
    expect(read("deploy/install.sh")).toContain("deploy/README.md#windows-wsl2");
  });

  it("blanks or unsets every non-allowlisted secret from deploy/.env.example for search-indexer and fold", () => {
    const envExample = read("deploy/.env.example");
    const compose = read("deploy/docker-compose.yml");

    const secretNames = extractSecretEnvNames(envExample);
    expect(secretNames.length).toBeGreaterThan(0);
    for (const allowed of [...SEARCH_INDEXER_ALLOWED_SECRETS, ...FOLD_ALLOWED_SECRETS]) {
      expect(secretNames, `allowlist entry ${allowed} must exist in deploy/.env.example`).toContain(
        allowed,
      );
    }

    expect(findUnblankedSecrets({ envExample, compose })).toEqual({
      searchIndexer: [],
      fold: [],
    });

    // Fold's entrypoint derives its own tokens from FOLD_TOKEN and PLAYER_ONE_GATEWAY_TOKEN
    // and must unconditionally unset both before exec /app/fold.
    const foldUnset = extractEntrypointUnsetNames(extractComposeServiceBlock(compose, "fold"));
    expect(foldUnset.has("FOLD_TOKEN")).toBe(true);
    expect(foldUnset.has("PLAYER_ONE_GATEWAY_TOKEN")).toBe(true);

    // Red check: adding a new secret-shaped name (active or commented) to a copy of
    // .env.example without blanking it in compose must fail for both services.
    const withFakeSecrets = `${envExample}\nFAKE_SERVICE_TOKEN=\n# FAKE_COMMENTED_SECRET=\n`;
    expect(findUnblankedSecrets({ envExample: withFakeSecrets, compose })).toEqual({
      searchIndexer: ["FAKE_COMMENTED_SECRET", "FAKE_SERVICE_TOKEN"],
      fold: ["FAKE_COMMENTED_SECRET", "FAKE_SERVICE_TOKEN"],
    });
  });

  it("keeps telemetry off, enforces paired backup volumes, and omits internal task IDs", () => {
    const installSh = read("deploy/install.sh");
    expect(installSh).toContain("HOMEBREW_NO_ANALYTICS=1");
    expect(installSh).toContain("DO_NOT_TRACK=1");

    const restoreSh = read("deploy/restore.sh");
    expect(restoreSh).toContain("player-one-home");
    expect(restoreSh).toContain("player-one-state");
    expect(restoreSh).toContain("fold-data");
    expect(restoreSh).toContain("qdrant-data");

    const publicFiles = [
      "README.md",
      "deploy/README.md",
      "deploy/versions.env",
      "deploy/install.sh",
      "deploy/upgrade.sh",
      "deploy/restore.sh",
    ];
    for (const rel of publicFiles) {
      const text = read(rel);
      expect(text, rel).not.toMatch(/\bT-1214\b|\bT-31f364023e09\b|\bD-1214\b|\bA-1125\b/u);
    }
  });

  it("passes the bash unit test suite for install, upgrade, backup, and restore", () => {
    const out = execFileSync("bash", [path.join(repoRoot, "deploy/test/installer-unit-test.sh")], {
      encoding: "utf8",
      // Leave headroom under this test's 200 s Vitest timeout for loaded runners and future installer tests.
      timeout: 180_000,
    });
    expect(out).toContain("0 failed");
  }, 200_000);
});
