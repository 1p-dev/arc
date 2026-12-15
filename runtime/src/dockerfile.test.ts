import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const dockerfilePath = join(repoRoot, "Dockerfile");
const releaseDockerfilePath = resolve(repoRoot, "..", "Dockerfile");

describe("Dockerfile", () => {
  it("uses shared multi-arch base image refs for all root Node stages", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    expect(dockerfile).toContain(
      'ARG PLAYER_ONE_NODE_BOOKWORM_IMAGE="node:24-bookworm@sha256:3a09aa6354567619221ef6c45a5051b671f953f0a1924d1f819ffb236e520e6b"',
    );
    expect(dockerfile).toContain(
      'ARG PLAYER_ONE_NODE_BOOKWORM_SLIM_IMAGE="node:24-bookworm-slim@sha256:e8e2e91b1378f83c5b2dd15f0247f34110e2fe895f6ca7719dbb780f929368eb"',
    );
    expect(dockerfile).toContain("FROM ${PLAYER_ONE_NODE_BOOKWORM_IMAGE} AS ext-deps");
    expect(dockerfile).toContain("FROM ${PLAYER_ONE_NODE_BOOKWORM_IMAGE} AS build");
    expect(dockerfile).toContain("FROM ${PLAYER_ONE_NODE_BOOKWORM_IMAGE} AS base-default");
    expect(dockerfile).toContain("FROM ${PLAYER_ONE_NODE_BOOKWORM_SLIM_IMAGE} AS base-slim");
    expect(dockerfile).toContain("current multi-arch manifest list entry");
    expect(dockerfile).not.toContain("current amd64 entry");
  });

  it("installs optional browser dependencies after pnpm install", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    const installIndex = dockerfile.indexOf("pnpm install --frozen-lockfile");
    const browserArgIndex = dockerfile.indexOf("ARG PLAYER_ONE_INSTALL_BROWSER");

    expect(installIndex).toBeGreaterThan(-1);
    expect(browserArgIndex).toBeGreaterThan(-1);
    expect(browserArgIndex).toBeGreaterThan(installIndex);
    expect(dockerfile).toContain("node /app/node_modules/playwright-core/cli.js install --with-deps chromium");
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

  it("installs arm64 Chromium and headless_shell via Playwright while keeping amd64 CfT", async () => {
    const dockerfile = await readFile(releaseDockerfilePath, "utf8");

    expect(dockerfile).toContain('if [ "${TARGETARCH:-amd64}" = "amd64" ]; then');
    expect(dockerfile).toContain('-name "chrome" -path "*/chrome-linux64/*"');
    expect(dockerfile).toContain('-name "chrome" -path "*/chrome-linux/*"');
    expect(dockerfile).toContain('-name "headless_shell" -path "*/chrome-linux/*"');
    expect(dockerfile).toContain('ln -sf "$HEADLESS_SHELL_PATH" /opt/chrome-headless-shell/chrome-headless-shell');
    expect(dockerfile).toContain('ln -sf "$CHROMIUM_PATH" /usr/bin/chromium');
  });

  it("type-checks Player One before the release image build", async () => {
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
    expect(dockerfile).toContain("COPY --from=runtime-assets --chown=node:node /app/node_modules ./node_modules");
  });

  it("pins bundled plugin discovery to copied source extensions in runtime images", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    expect(dockerfile).toContain("ENV PLAYER_ONE_BUNDLED_PLUGINS_DIR=/app/extensions");
  });

  it("normalizes plugin and agent paths permissions in image layers", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    expect(dockerfile).toContain("for dir in /app/extensions /app/.agent /app/.agents");
    expect(dockerfile).toContain('find "$dir" -type d -exec chmod 755 {} +');
    expect(dockerfile).toContain('find "$dir" -type f -exec chmod 644 {} +');
  });

  it("Docker GPG fingerprint awk uses correct quoting for PLAYER_ONE_SANDBOX=1 build", async () => {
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

/**
 * The UI image bundles three runtime modules on their own, with esbuild and a
 * hand-written list of COPY lines, and a module those three import has to be
 * on that list or esbuild cannot resolve it. That list went stale the day the
 * extension ids gained an owner (9501ce6a2): the stage failed with
 * `Could not resolve "../infra/sidekick-extension-ids.js"`, and nothing caught it,
 * because a bare-metal deploy does not build this image. A tagged release
 * would have.
 *
 * So the closure is walked here instead: start at the generator, follow every
 * relative import it reaches, and assert each file is copied. It reads the
 * imports rather than type-checking them, which is enough, because the rule it
 * enforces is about files being present.
 */
describe("Dockerfile.ui's policy generator", () => {
  const uiDockerfilePath = resolve(repoRoot, "..", "Dockerfile.ui");
  const entry = join(repoRoot, "scripts/generate-ui-nginx-policy.ts");

  async function importClosure(from: string, seen = new Set<string>()): Promise<Set<string>> {
    if (seen.has(from)) {
      return seen;
    }
    seen.add(from);
    const source = await readFile(from, "utf8");
    for (const match of source.matchAll(/from\s+"(\.[^"]+)"/gu)) {
      const specifier = match[1].replace(/\.js$/u, ".ts");
      await importClosure(resolve(join(from, ".."), specifier), seen);
    }
    return seen;
  }

  it("copies every file the generator imports, however deep", async () => {
    const dockerfile = await readFile(uiDockerfilePath, "utf8");
    const copied = new Set(
      [...dockerfile.matchAll(/^COPY\s+(runtime\/\S+\.ts)\s/gmu)].map((match) => resolve(repoRoot, "..", match[1])),
    );
    const needed = await importClosure(entry);
    const missing = [...needed].filter((file) => !copied.has(file));
    expect(
      missing.map((file) => file.replace(`${resolve(repoRoot, "..")}/`, "")),
      "add a COPY line for each of these to Dockerfile.ui's policy-generator stage",
    ).toEqual([]);
  });

  it("selects ngx_brotli compiler flags by TARGETARCH instead of hardcoding x86-64", async () => {
    const dockerfile = await readFile(uiDockerfilePath, "utf8");

    expect(dockerfile).toContain('case "${TARGETARCH:-amd64}" in');
    expect(dockerfile).toContain('amd64) BROTLI_ARCH_FLAGS="-m64 -march=x86-64 -mtune=generic" ;;');
    expect(dockerfile).toContain('arm64) BROTLI_ARCH_FLAGS="-march=armv8-a -mtune=generic" ;;');
    expect(dockerfile).not.toContain('-DCMAKE_C_FLAGS="-Ofast -m64 -march=x86-64');
    expect(dockerfile).not.toContain('-DCMAKE_CXX_FLAGS="-Ofast -m64 -march=x86-64');
  });
});
