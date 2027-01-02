import { execFileSync, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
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

const hasPwsh = spawnSync("pwsh", ["--version"], { encoding: "utf8" }).status === 0;

describe("Windows Docker Desktop launcher and helper image", () => {
  it("ships the digest-pinned helper Dockerfile and thin Windows .cmd starters without task IDs", () => {
    const requiredFiles = [
      "deploy/Dockerfile.installer",
      "deploy/install.ps1",
      "deploy/upgrade.cmd",
      "deploy/restore.cmd",
      "deploy/smoke-check.cmd",
    ];
    for (const rel of requiredFiles) {
      expect(existsSync(path.join(repoRoot, rel)), rel).toBe(true);
      const text = read(rel);
      expect(text, rel).not.toMatch(/\b[TD]-\d{4}\b|\bT-31f364023e09\b|\bA-1125\b/u);
    }

    const dockerfile = read("deploy/Dockerfile.installer");
    expect(dockerfile).toMatch(/^FROM docker:28\.5-cli@sha256:[0-9a-f]{64}$/mu);
    expect(dockerfile).toContain("apk add --no-cache");
    for (const pkg of ["bash", "curl", "gzip", "jq", "openssl", "tar"]) {
      expect(dockerfile, `Dockerfile.installer installs ${pkg}`).toContain(pkg);
    }
    expect(dockerfile).toContain('DOCKER_TLS_CERTDIR=""');
    expect(dockerfile).toContain('TAR_OPTIONS="--no-same-owner"');
    expect(dockerfile).toContain("COPY install.sh /opt/arc/install.sh");
    expect(dockerfile).toContain("WORKDIR /arc");
    expect(dockerfile).toContain("ENTRYPOINT []");

    for (const action of ["upgrade", "restore", "smoke-check"] as const) {
      const cmd = read(`deploy/${action}.cmd`);
      const lines = cmd.replace(/\r?\n$/u, "").split(/\r?\n/u);
      expect(
        lines,
        `deploy/${action}.cmd must be exactly one line so self-replacement is safe`,
      ).toHaveLength(1);
      expect(lines[0]).toBe(
        `@powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" -ArcAction ${action} %* & call exit /b %%ERRORLEVEL%%`,
      );
    }

    // README.md and deploy/README.md do not reference install.ps1.
    expect(read("README.md")).not.toContain("install.ps1");
    expect(read("deploy/README.md")).not.toContain("install.ps1");
  });

  it("never puts && in any text or command for Windows", () => {
    for (const rel of [
      "deploy/install.ps1",
      "deploy/upgrade.cmd",
      "deploy/restore.cmd",
      "deploy/smoke-check.cmd",
    ]) {
      expect(read(rel), `${rel} must work in PowerShell 5.1 (no &&)`).not.toContain("&&");
    }

    const installSh = read("deploy/install.sh");
    const containerBlocks = [
      ...installSh.matchAll(
        /if \[\[ "\$\{ARC_IN_CONTAINER:-0\}" == "1" \]\]; then([\s\S]*?)(?:else|fi)/gu,
      ),
    ];
    expect(containerBlocks.length).toBeGreaterThanOrEqual(3);
    for (const match of containerBlocks) {
      const block = match[1] ?? "";
      expect(block, "ARC_IN_CONTAINER block must not contain &&").not.toContain("&&");
    }
    expect(installSh).toContain("%%USERPROFILE%%\\\\.wslconfig");
    expect(installSh).toContain("wsl --shutdown");
  });

  it("enforces local-only Docker, digest-pinned helper image, pre-run folder ACL lock, and safe iex handling in install.ps1", () => {
    const ps1 = read("deploy/install.ps1");

    // Positional binding is disabled so positional args (version, backup folder) land in $PassArgs.
    expect(ps1).toMatch(/\[CmdletBinding\(PositionalBinding = \$false\)\]\r?\nparam\(/u);

    // Helper image is pinned by SHA-256 digest on GHCR and always runs ephemerally with --rm.
    expect(ps1).toContain(
      "^ghcr\\.io/1p-dev/arc/installer@sha256:[0-9a-f]{64}$",
    );
    expect(ps1).toContain("'run', '--rm'");
    expect(ps1).not.toMatch(/['"]-d['"]|['"]--detach['"]/u);
    expect(ps1).toContain("'/var/run/docker.sock:/var/run/docker.sock'");
    expect(ps1).toContain('"${installDir}:/arc"');
    expect(ps1).toContain("'ARC_IN_CONTAINER=1'");
    expect(ps1).not.toContain("SMOKE_IN_CONTAINER");

    // Local npipe:// endpoint check runs before docker info and never prints the endpoint.
    const npipeIdx = ps1.indexOf("(?i)^npipe://");
    const infoIdx = ps1.indexOf("Run-Tool 'docker' @('info'");
    expect(npipeIdx).toBeGreaterThan(-1);
    expect(infoIdx).toBeGreaterThan(npipeIdx);
    expect(ps1).not.toContain("endpoint ($endpoint)");
    expect(ps1).toContain("--allow-remote-docker");
    expect(ps1).toContain("--backup-dir");
    expect(ps1).toContain("Pass -ArcDir instead of --dir on Windows.");
    expect(ps1).toContain("^([A-Za-z]:|[/\\\\])|(^|[/\\\\])\\.\\.($|[/\\\\])");

    // Install folder ACL lock runs before docker run, only for created/empty folders, and fails closed.
    // Non-empty folders are accepted as Arc installs only when versions.env contains ARC_VERSION=.
    const icaclsIdx = ps1.indexOf("Run-Tool 'icacls.exe'");
    const dockerRunIdx = ps1.indexOf("& docker @dockerArgs");
    expect(icaclsIdx).toBeGreaterThan(-1);
    expect(dockerRunIdx).toBeGreaterThan(icaclsIdx);
    expect(ps1).toContain("Join-Path $dir 'versions.env'");
    expect(ps1).toContain("(?m)^ARC_VERSION=");
    expect(ps1).toContain("Choose an empty folder.");
    expect(ps1).toContain("'/inheritance:r'");
    expect(ps1).toContain('"*${userSid}:(OI)(CI)F"');
    expect(ps1).toContain("'*S-1-5-18:(OI)(CI)F'");
    expect(ps1).toContain("Stopping before writing secrets.");

    // Windows localhost health check reads HTTP_PORT from .env.
    expect(ps1).toContain("http://localhost:${port}/health");

    // Safe iex structure: Set-StrictMode and $ErrorActionPreference live only inside Invoke-ArcWindows,
    // Invoke-ArcWindows is not captured into a variable, and exit is only called when $PSCommandPath is set.
    const fnStart = ps1.indexOf("function Invoke-ArcWindows([ref]$ExitCode) {");
    const runnerStart = ps1.indexOf("\n$arcExit = 0\n");
    expect(fnStart).toBeGreaterThan(-1);
    expect(runnerStart).toBeGreaterThan(fnStart);
    const outerText = `${ps1.slice(0, fnStart)}\n${ps1.slice(runnerStart)}`;
    const innerText = ps1.slice(fnStart, runnerStart);

    expect(innerText).toContain("Set-StrictMode -Version Latest");
    expect(innerText).toContain("$ErrorActionPreference = 'Stop'");
    expect(innerText).not.toMatch(/^\s*exit\b/mu);
    expect(outerText).not.toContain("Set-StrictMode");
    expect(outerText).not.toContain("ErrorActionPreference");
    expect(outerText).not.toMatch(/=\s*Invoke-ArcWindows/u);
    expect(outerText).toContain("Invoke-ArcWindows ([ref]$arcExit)");
    expect(outerText).toContain("[Console]::Error.WriteLine($_.Exception.Message)");
    const exitLines = [...ps1.matchAll(/^\s*exit\b.*$/gmu)];
    expect(exitLines).toHaveLength(1);
    expect(outerText).toMatch(/if \(\$PSCommandPath\) \{\r?\n\s*exit \$arcExit\r?\n\}/u);
  });

  it.runIf(hasPwsh)(
    "keeps the PowerShell session open after a failure under iex and exits non-zero when run as a file",
    () => {
      const ps1Path = path.join(repoRoot, "deploy/install.ps1");
      const iexRes = spawnSync(
        "pwsh",
        [
          "-NoProfile",
          "-Command",
          "$ErrorActionPreference = 'Continue'; Set-StrictMode -Off; Invoke-Expression (Get-Content -Raw -LiteralPath $env:ARC_TEST_PS1); $null = $arcUnsetProbeVar; Write-Output ('SESSION_OPEN:' + $ErrorActionPreference)",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            ARC_TEST_PS1: ps1Path,
            DOCKER_HOST: "tcp://127.0.0.1:2375",
          },
          timeout: 30_000,
        },
      );
      expect(iexRes.status, iexRes.stderr).toBe(0);
      expect(iexRes.stdout).toContain("SESSION_OPEN:Continue");
      expect(iexRes.stderr).toMatch(
        /Refusing helper image|Docker Desktop is not installed|Refusing non-local Docker endpoint/u,
      );

      const fileRes = spawnSync(
        "pwsh",
        ["-NoProfile", "-File", ps1Path, "-ArcHelperImage", "invalid:tag"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            DOCKER_HOST: "tcp://127.0.0.1:2375",
          },
          timeout: 30_000,
        },
      );
      expect(fileRes.status).toBe(1);
      expect(fileRes.stderr).toContain("Refusing helper image 'invalid:tag'");

      // Exercise positional argument routing (PositionalBinding = $false) and Arc folder detection
      // using a stubbed docker binary with no real Docker daemon.
      const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "arc-ps1-test-"));
      try {
        const stubBin = path.join(tmpRoot, "bin");
        const arcDir = path.join(tmpRoot, "arc-dir");
        const foreignDir = path.join(tmpRoot, "foreign-dir");
        const partialArcDir = path.join(tmpRoot, "partial-arc-dir");
        const dockerLog = path.join(tmpRoot, "docker.log");
        mkdirSync(stubBin, { recursive: true });
        mkdirSync(arcDir, { recursive: true });
        mkdirSync(foreignDir, { recursive: true });
        mkdirSync(partialArcDir, { recursive: true });

        const stubDocker = path.join(stubBin, "docker");
        writeFileSync(
          stubDocker,
          [
            "#!/usr/bin/env bash",
            'case "${1:-}" in',
            '  info) echo "linux"; exit 0 ;;',
            "  compose) exit 0 ;;",
            "  run)",
            '    : > "${ARC_TEST_DOCKER_LOG:?}"',
            '    for a in "$@"; do printf \'%s\\n\' "$a" >> "${ARC_TEST_DOCKER_LOG}"; done',
            "    exit 0",
            "    ;;",
            "esac",
            "exit 0",
            "",
          ].join("\n"),
        );
        chmodSync(stubDocker, 0o755);

        const copiedPs1 = path.join(arcDir, "install.ps1");
        writeFileSync(copiedPs1, read("deploy/install.ps1"));
        writeFileSync(path.join(arcDir, ".env"), "HTTP_PORT=8080\n");
        writeFileSync(path.join(arcDir, "versions.env"), "ARC_VERSION=4.1.0\n");
        writeFileSync(path.join(foreignDir, ".env"), "OTHER=1\n");
        writeFileSync(path.join(foreignDir, "docker-compose.yml"), "services: {}\n");
        writeFileSync(path.join(foreignDir, "versions.env"), "OTHER_VERSION=1.0\n");
        writeFileSync(path.join(partialArcDir, "versions.env"), "ARC_VERSION=4.1.0\n");

        const helperImg = `ghcr.io/1p-dev/arc/installer@sha256:${"0".repeat(64)}`;
        const stubEnv = {
          ...process.env,
          PATH: `${stubBin}${path.delimiter}${process.env.PATH ?? ""}`,
          DOCKER_HOST: "npipe:////./pipe/docker_engine",
          ARC_TEST_DOCKER_LOG: dockerLog,
        };
        const resolvedArcDir = realpathSync(arcDir);
        const resolvedPartialDir = realpathSync(partialArcDir);

        // 1. Printed upgrade command with version (no -ArcDir passed, matching upgrade.cmd v4.2.3).
        const upgRes = spawnSync(
          "pwsh",
          [
            "-NoProfile",
            "-File",
            copiedPs1,
            "-ArcAction",
            "upgrade",
            "-ArcHelperImage",
            helperImg,
            "v4.2.3",
            "--skip-smoke",
          ],
          { encoding: "utf8", env: stubEnv, timeout: 30_000 },
        );
        expect(upgRes.status, upgRes.stderr).toBe(0);
        const upgArgs = readFileSync(dockerLog, "utf8").trim().split("\n");
        expect(upgArgs).toContain(`${resolvedArcDir}:/arc`);
        expect(upgArgs.slice(-6)).toEqual([
          "bash",
          "/arc/upgrade.sh",
          "--dir",
          "/arc",
          "v4.2.3",
          "--skip-smoke",
        ]);

        // 2. Restore with folder (no -ArcDir passed, matching restore.cmd backups\2026-12-31).
        const resRes = spawnSync(
          "pwsh",
          [
            "-NoProfile",
            "-File",
            copiedPs1,
            "-ArcAction",
            "restore",
            "-ArcHelperImage",
            helperImg,
            "backups\\2026-12-31",
            "--skip-smoke",
          ],
          { encoding: "utf8", env: stubEnv, timeout: 30_000 },
        );
        expect(resRes.status, resRes.stderr).toBe(0);
        const resArgs = readFileSync(dockerLog, "utf8").trim().split("\n");
        expect(resArgs).toContain(`${resolvedArcDir}:/arc`);
        expect(resArgs.slice(-6)).toEqual([
          "bash",
          "/arc/restore.sh",
          "--dir",
          "/arc",
          "backups/2026-12-31",
          "--skip-smoke",
        ]);

        // 3. Upgrade with --restore <folder> (no -ArcDir passed, matching upgrade.cmd --restore backups\2026-12-31).
        const upgResRes = spawnSync(
          "pwsh",
          [
            "-NoProfile",
            "-File",
            copiedPs1,
            "-ArcAction",
            "upgrade",
            "-ArcHelperImage",
            helperImg,
            "--restore",
            "backups\\2026-12-31",
            "--skip-smoke",
          ],
          { encoding: "utf8", env: stubEnv, timeout: 30_000 },
        );
        expect(upgResRes.status, upgResRes.stderr).toBe(0);
        const upgResArgs = readFileSync(dockerLog, "utf8").trim().split("\n");
        expect(upgResArgs).toContain(`${resolvedArcDir}:/arc`);
        expect(upgResArgs.slice(-7)).toEqual([
          "bash",
          "/arc/upgrade.sh",
          "--dir",
          "/arc",
          "--restore",
          "backups/2026-12-31",
          "--skip-smoke",
        ]);

        // 4. Foreign folder holding .env, docker-compose.yml, and a non-Arc versions.env is refused.
        writeFileSync(dockerLog, "");
        const foreignRes = spawnSync(
          "pwsh",
          [
            "-NoProfile",
            "-File",
            ps1Path,
            "-ArcAction",
            "install",
            "-ArcDir",
            foreignDir,
            "-ArcHelperImage",
            helperImg,
            "--dry-run",
          ],
          { encoding: "utf8", env: stubEnv, timeout: 30_000 },
        );
        expect(foreignRes.status).toBe(1);
        expect(foreignRes.stderr).toContain("Choose an empty folder.");
        expect(readFileSync(dockerLog, "utf8")).toBe("");

        // 5. Half-finished Arc folder (versions.env with ARC_VERSION=, no .env yet) is allowed to continue.
        const partialRes = spawnSync(
          "pwsh",
          [
            "-NoProfile",
            "-File",
            ps1Path,
            "-ArcAction",
            "install",
            "-ArcDir",
            partialArcDir,
            "-ArcHelperImage",
            helperImg,
            "--dry-run",
          ],
          { encoding: "utf8", env: stubEnv, timeout: 30_000 },
        );
        expect(partialRes.status, partialRes.stderr).toBe(0);
        const partialArgs = readFileSync(dockerLog, "utf8").trim().split("\n");
        expect(partialArgs).toContain(`${resolvedPartialDir}:/arc`);
        expect(partialArgs.slice(-5)).toEqual([
          "bash",
          "/opt/arc/install.sh",
          "--dir",
          "/arc",
          "--dry-run",
        ]);
      } finally {
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
