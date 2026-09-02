import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { requireEasyEnvAlias } from "./canon/env-names.js";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const dockerfilePath = join(repoRoot, "Dockerfile");
const releaseDockerfilePath = resolve(repoRoot, "..", "Dockerfile");

describe("Dockerfile", () => {
  it("uses shared multi-arch base image refs for all root Node stages", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    // The dual-ARG compat shape (1.2 flip): the legacy ARG carries the pinned
    // digest default, the Easy ARG defaults to it. Legacy names composed from
    // the canon pair so no legacy literal lands here for a future sweep.
    const image = requireEasyEnvAlias("EASY_NODE_BOOKWORM_IMAGE").legacy;
    const slim = requireEasyEnvAlias("EASY_NODE_BOOKWORM_SLIM_IMAGE").legacy;
    expect(dockerfile).toContain(
      `ARG ${image}="node:24-bookworm@sha256:3a09aa6354567619221ef6c45a5051b671f953f0a1924d1f819ffb236e520e6b"`,
    );
    expect(dockerfile).toContain(`ARG EASY_NODE_BOOKWORM_IMAGE=\${${image}}`);
    expect(dockerfile).toContain(
      `ARG ${slim}="node:24-bookworm-slim@sha256:e8e2e91b1378f83c5b2dd15f0247f34110e2fe895f6ca7719dbb780f929368eb"`,
    );
    expect(dockerfile).toContain(`ARG EASY_NODE_BOOKWORM_SLIM_IMAGE=\${${slim}}`);
    expect(dockerfile).toContain("FROM ${EASY_NODE_BOOKWORM_IMAGE} AS ext-deps");
    expect(dockerfile).toContain("FROM ${EASY_NODE_BOOKWORM_IMAGE} AS build");
    expect(dockerfile).toContain("FROM ${EASY_NODE_BOOKWORM_IMAGE} AS base-default");
    expect(dockerfile).toContain("FROM ${EASY_NODE_BOOKWORM_SLIM_IMAGE} AS base-slim");
    expect(dockerfile).toContain("current multi-arch manifest list entry");
    expect(dockerfile).not.toContain("current amd64 entry");
  });

  it("installs optional browser dependencies after pnpm install", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    const installIndex = dockerfile.indexOf("pnpm install --frozen-lockfile");
    const browserArgIndex = dockerfile.indexOf("ARG EASY_INSTALL_BROWSER");

    expect(installIndex).toBeGreaterThan(-1);
    expect(browserArgIndex).toBeGreaterThan(-1);
    expect(browserArgIndex).toBeGreaterThan(installIndex);
    expect(dockerfile).toContain(
      "node /app/node_modules/playwright-core/cli.js install --with-deps chromium",
    );
    expect(dockerfile).toContain("tigervnc-standalone-server tigervnc-tools websockify");
    expect(dockerfile).toContain("wmctrl x11-xserver-utils");
  });

  it("pins release-image Playwright and Chrome Headless Shell versions", async () => {
    const dockerfile = await readFile(releaseDockerfilePath, "utf8");

    expect(dockerfile).toContain('ARG PLAYWRIGHT_CORE_VERSION="1.61.1"');
    expect(dockerfile).toContain('ARG CHROME_HEADLESS_SHELL_VERSION="151.0.7922.47"');
    expect(dockerfile).toContain(
      "https://storage.googleapis.com/chrome-for-testing-public/${CHROME_HEADLESS_SHELL_VERSION}/linux64/chrome-headless-shell-linux64.zip",
    );
    expect(dockerfile).toContain('npm install -g "playwright-core@${PLAYWRIGHT_CORE_VERSION}"');
    expect(dockerfile).not.toContain("last-known-good-versions-with-downloads.json");
  });

  it("type-checks EasyClaw before the release image build", async () => {
    const dockerfile = await readFile(releaseDockerfilePath, "utf8");
    const typecheckIndex = dockerfile.indexOf("RUN pnpm typecheck");
    const buildIndex = dockerfile.indexOf('GIT_COMMIT="${BUILD_COMMIT}" pnpm build:docker');

    expect(typecheckIndex).toBeGreaterThan(-1);
    expect(buildIndex).toBeGreaterThan(typecheckIndex);
  });

  it("prunes runtime dependencies after the build stage", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    expect(dockerfile).toContain("FROM build AS runtime-assets");
    expect(dockerfile).toContain("CI=true pnpm prune --prod");
    expect(dockerfile).not.toContain('npm install --prefix "extensions/$ext" --omit=dev --silent');
    expect(dockerfile).toContain(
      "COPY --from=runtime-assets --chown=node:node /app/node_modules ./node_modules",
    );
  });

  it("pins bundled plugin discovery to copied source extensions in runtime images", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    // Deliberately the legacy spelling (1.2 flip): an image-baked EASY_*
    // default would outrank a chart-set legacy override under the Easy-wins
    // mapping in start.sh. Composed from the canon pair.
    expect(dockerfile).toContain(
      `ENV ${requireEasyEnvAlias("EASY_BUNDLED_PLUGINS_DIR").legacy}=/app/extensions`,
    );
  });

  it("normalizes plugin and agent paths permissions in image layers", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    expect(dockerfile).toContain("for dir in /app/extensions /app/.agent /app/.agents");
    expect(dockerfile).toContain('find "$dir" -type d -exec chmod 755 {} +');
    expect(dockerfile).toContain('find "$dir" -type f -exec chmod 644 {} +');
  });

  it("Docker GPG fingerprint awk uses correct quoting for EASY_SANDBOX=1 build", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    expect(dockerfile).toContain('== "fpr" {');
    expect(dockerfile).not.toContain('\\"fpr\\"');
  });

  it("keeps runtime pnpm available", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    expect(dockerfile).toContain("ENV COREPACK_HOME=/usr/local/share/corepack");
    expect(dockerfile).toContain(
      'corepack prepare "$(node -p "require(\'./package.json\').packageManager")" --activate',
    );
  });
});
