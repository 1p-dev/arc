import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const read = (rel: string): string => readFileSync(path.join(repoRoot, rel), "utf8");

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
      "image: ${FOLD_IMAGE:-ghcr.io/1p-dev/fold-community:${FOLD_VERSION:-0.6.3}}",
    );
    expect(compose).toMatch(/QDRANT_IMAGE:-qdrant\/qdrant:v\d+\.\d+\.\d+/u);

    // No literal default gateway token in compose.
    expect(compose).not.toContain("dev-gateway-token-12345");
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
    expect(versions).toContain("FOLD_VERSION=0.6.3");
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
      // Leave headroom under Vitest's 120 s testTimeout for loaded runners and future installer tests.
      timeout: 115_000,
    });
    expect(out).toContain("0 failed");
  });
});
