import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const read = (rel: string): string => readFileSync(path.join(repoRoot, rel), "utf8");

describe("top-level self-host deploy directory (T-31f364023e09)", () => {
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

    // Fold and voice-bot are optional profiles; Fold is disabled unless FOLD_URL is set.
    // Compose interpolates ${VAR:?} across ALL services before filtering profiles, so
    // optional-profile vars must never use `:?` or default `docker compose up -d` fails.
    expect(compose).toContain('profiles: ["fold"]');
    expect(compose).toContain('profiles: ["voice-bot"]');
    expect(compose).toContain("FOLD_URL: ${FOLD_URL:-}");
    expect(compose).not.toMatch(/^\s*FOLD_URL:\s*http:\/\/fold:3030\s*$/mu);
    expect(compose).not.toContain("${FOLD_TOKEN:?");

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
