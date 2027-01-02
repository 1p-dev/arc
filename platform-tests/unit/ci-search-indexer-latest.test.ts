/**
 * Search-indexer `latest` promotion rules in `.github/workflows/search-indexer-build.yml`.
 *
 * A plain `v*` release tag publishes search-indexer under its version tags
 * (`X.Y.Z`, `X.Y`, `X`) without moving `latest` (`flavor: latest=false` stops
 * `docker/metadata-action` from adding `latest` implicitly for semver tags).
 * Only a `search-v*` tag with no pre-release suffix moves `latest`: when
 * `vX.Y.Z` exists in git it must name the same commit and the `X.Y.Z` image
 * must be found in the registry (amd64-only or multi-arch), promoting that
 * top-level index digest without rebuilding or touching version tags and
 * failing closed on mismatch or registry lookup failure; when `vX.Y.Z` does not
 * exist it fails if the image already exists and otherwise builds (or reuses
 * `tree-*`) as before.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repoRoot = [process.cwd(), dirname(fileURLToPath(import.meta.url))]
  .flatMap((location) => [location, resolve(location, ".."), resolve(location, "../..")])
  .find((location) => existsSync(resolve(location, ".github/workflows")));
if (!repoRoot) throw new Error("could not resolve the repository root");
const WORKFLOWS = resolve(repoRoot, ".github/workflows");

const readWorkflow = (file: string) => readFileSync(join(WORKFLOWS, file), "utf8");

/** Raw text of one top-level job block inside a workflow YAML file. */
function jobBlock(text: string, jobName: string): string {
  const start = text.indexOf(`\n  ${jobName}:\n`);
  if (start < 0) throw new Error(`could not find job ${jobName}`);
  const afterHeader = start + `\n  ${jobName}:\n`.length;
  const nextOffset = text.slice(afterHeader).search(/\n  [A-Za-z0-9_-]+:\s*\n/);
  return nextOffset >= 0 ? text.slice(start + 1, afterHeader + nextOffset) : text.slice(start + 1);
}

/** Extracts every `run: |` script from a job block, in order. */
function runScripts(file: string, jobName: string): string[] {
  const lines = jobBlock(readWorkflow(file), jobName).split("\n");
  const scripts: string[] = [];
  lines.forEach((line, index) => {
    if (!/^\s+run:\s*\|\s*$/.test(line)) return;
    const indent = line.search(/\S/) + 2;
    const body: string[] = [];
    for (const next of lines.slice(index + 1)) {
      if (next.trim() !== "" && next.search(/\S/) < indent) break;
      body.push(next.slice(indent));
    }
    scripts.push(body.join("\n"));
  });
  return scripts;
}

describe("search-indexer-build.yml latest gating and untouched sibling workflows", () => {
  it("disables implicit metadata-action latest and wires latest to move_latest in search-indexer-build.yml only", () => {
    const searchMerge = jobBlock(readWorkflow("search-indexer-build.yml"), "merge");
    expect(searchMerge).toMatch(/flavor:\s*\|\n\s+latest=false\b/);
    expect(searchMerge).toContain(
      "type=raw,value=latest,enable=${{ needs.release_on_main.outputs.move_latest == 'true' }}",
    );
    expect(searchMerge).not.toContain(
      "type=raw,value=latest,enable=${{ needs.release_on_main.outputs.stable == 'true' }}",
    );

    for (const other of ["gateway-build.yml", "ui-build.yml", "voice-bot-build.yml"] as const) {
      expect(jobBlock(readWorkflow(other), "merge"), other).toContain(
        "type=raw,value=latest,enable=${{ needs.release_on_main.outputs.stable == 'true' }}",
      );
    }
  });
});

describe("release_on_main gate resolves move_latest and release_tag_sha (live git)", () => {
  const dir = mkdtempSync(join(tmpdir(), "search-latest-gate-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const baseEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: baseEnv, encoding: "utf8" }).trim();
  const work = join(dir, "work");
  git(dir, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "a"), "a\n");
  git(work, "add", "a");
  git(work, "commit", "-q", "-m", "4.2.0");
  const commitOld = git(work, "rev-parse", "HEAD");
  // Annotated release tag (as real release tags are) to verify ^{commit} peeling.
  git(work, "tag", "-a", "v4.2.0", "-m", "4.2.0", commitOld);
  writeFileSync(join(work, "b"), "b\n");
  git(work, "add", "b");
  git(work, "commit", "-q", "-m", "4.2.2");
  const commitNew = git(work, "rev-parse", "HEAD");
  git(work, "tag", "-a", "v4.2.2", "-m", "4.2.2", commitNew);
  git(dir, "clone", "--bare", "-q", work, join(dir, "Org", "Repo.git"));

  const [gateScript] = runScripts("search-indexer-build.yml", "release_on_main");
  if (!gateScript) throw new Error("missing release_on_main gate script");

  const runGate = (extraEnv: Record<string, string>) => {
    const outFile = join(dir, `out-${Math.random().toString(36).slice(2)}`);
    writeFileSync(outFile, "");
    try {
      execFileSync("bash", ["-c", gateScript], {
        cwd: dir,
        env: {
          ...baseEnv,
          GH_TOKEN: "dummy-token",
          SERVER_URL: `file://${dir}`,
          REPO: "Org/Repo",
          GITHUB_OUTPUT: outFile,
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF: "refs/tags/v4.2.2",
          GITHUB_REF_NAME: "v4.2.2",
          GITHUB_SHA: commitNew,
          INPUT_TAG: "",
          REPO_IS_PRIVATE: "false",
          PRIVATE_TAG_IMAGE_NAMESPACE: "",
          PRIVATE_TAG_SKIP_ARM64: "",
          ...extraEnv,
        },
        encoding: "utf8",
        stdio: "pipe",
      });
    } catch (error) {
      const failed = error as { status?: number; stderr?: string };
      return { code: failed.status ?? 1, stderr: failed.stderr ?? "", outputs: {} as Record<string, string> };
    }
    const outputs = Object.fromEntries(
      readFileSync(outFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const idx = line.indexOf("=");
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
    ) as Record<string, string>;
    return { code: 0, stderr: "", outputs };
  };

  const cases = [
    { tag: "v4.2.2", version: "4.2.2", stable: "true", moveLatest: "false", releaseTagSha: "" },
    { tag: "v4.2.2-rc.1", version: "4.2.2-rc.1", stable: "false", moveLatest: "false", releaseTagSha: "" },
    { tag: "search-v4.2.2", version: "4.2.2", stable: "true", moveLatest: "true", releaseTagSha: commitNew },
    { tag: "search-v4.2.2-rc.1", version: "4.2.2-rc.1", stable: "false", moveLatest: "false", releaseTagSha: "" },
    { tag: "search-v4.2.2-dev.1", version: "4.2.2-dev.1", stable: "false", moveLatest: "false", releaseTagSha: "" },
  ] as const;

  it.each(cases)(
    "tag push $tag sets move_latest=$moveLatest",
    ({ tag, version, stable, moveLatest, releaseTagSha }) => {
      const res = runGate({
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: `refs/tags/${tag}`,
        GITHUB_REF_NAME: tag,
        GITHUB_SHA: commitNew,
      });
      expect(res.code, res.stderr).toBe(0);
      expect(res.outputs.version).toBe(version);
      expect(res.outputs.stable).toBe(stable);
      expect(res.outputs.move_latest).toBe(moveLatest);
      expect(res.outputs.release_tag_sha).toBe(releaseTagSha);
    },
  );

  it.each(cases)(
    "workflow_dispatch with tag $tag matches push behaviour",
    ({ tag, version, stable, moveLatest, releaseTagSha }) => {
      const res = runGate({
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_NAME: "main",
        GITHUB_SHA: commitNew,
        INPUT_TAG: tag,
      });
      expect(res.code, res.stderr).toBe(0);
      expect(res.outputs.version).toBe(version);
      expect(res.outputs.stable).toBe(stable);
      expect(res.outputs.move_latest).toBe(moveLatest);
      expect(res.outputs.release_tag_sha).toBe(releaseTagSha);
    },
  );

  it("peels annotated release tags for rollback and reports empty when the matching v* tag is missing", () => {
    const rollback = runGate({
      GITHUB_REF: "refs/tags/search-v4.2.0",
      GITHUB_REF_NAME: "search-v4.2.0",
      GITHUB_SHA: commitOld,
    });
    expect(rollback.code, rollback.stderr).toBe(0);
    expect(rollback.outputs.move_latest).toBe("true");
    expect(rollback.outputs.release_tag_sha).toBe(commitOld);

    const mismatched = runGate({
      GITHUB_REF: "refs/tags/search-v4.2.0",
      GITHUB_REF_NAME: "search-v4.2.0",
      GITHUB_SHA: commitNew,
    });
    expect(mismatched.code, mismatched.stderr).toBe(0);
    expect(mismatched.outputs.sha).toBe(commitNew);
    expect(mismatched.outputs.release_tag_sha).toBe(commitOld);

    const missing = runGate({
      GITHUB_REF: "refs/tags/search-v4.2.9",
      GITHUB_REF_NAME: "search-v4.2.9",
      GITHUB_SHA: commitNew,
    });
    expect(missing.code, missing.stderr).toBe(0);
    expect(missing.outputs.move_latest).toBe("true");
    expect(missing.outputs.release_tag_sha).toBe("");
  });
});

describe("check-reuse and merge promote existing version images by index digest", () => {
  const dir = mkdtempSync(join(tmpdir(), "search-latest-promote-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const baseEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const work = join(dir, "work");
  mkdirSync(join(work, "services", "search-indexer"), { recursive: true });
  writeFileSync(join(work, "services", "search-indexer", "index.ts"), "export const ok = true;\n");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: work, env: baseEnv });
  execFileSync("git", ["add", "."], { cwd: work, env: baseEnv });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: work, env: baseEnv });
  const treeHash = execFileSync("git", ["rev-parse", "HEAD:services/search-indexer"], {
    cwd: work,
    env: baseEnv,
    encoding: "utf8",
  }).trim();

  const bin = join(dir, "bin");
  mkdirSync(bin);
  const dockerLog = join(dir, "docker.log");
  const INDEX_DIGEST_AMD64_ONLY = `sha256:${"a".repeat(64)}`;
  const CHILD_DIGEST_AMD64 = `sha256:${"b".repeat(64)}`;
  const INDEX_DIGEST_MULTI = `sha256:${"c".repeat(64)}`;
  const CHILD_DIGEST_ARM64 = `sha256:${"d".repeat(64)}`;

  // Stand-in docker supporting imagetools inspect (human + --format) and create.
  writeFileSync(
    join(bin, "docker"),
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$@" '--' >> "$DOCKER_LOG"
if [[ "$1" == "buildx" && "$2" == "imagetools" && "$3" == "inspect" ]]; then
  ref="$4"
  fmt=""
  if [[ "\${5:-}" == "--format" ]]; then
    fmt="\${6:-}"
  fi
  case "$ref" in
    *:4.2.2)
      case "\${STUB_VER_MODE:-missing}" in
        amd64-only)
          if [[ -n "$fmt" ]]; then
            echo '"${INDEX_DIGEST_AMD64_ONLY}"'
          else
            printf 'Name: %s\\nDigest: ${INDEX_DIGEST_AMD64_ONLY}\\nManifests:\\n  Digest: ${CHILD_DIGEST_AMD64}\\n  Platform: linux/amd64\\n' "$ref"
          fi
          exit 0
          ;;
        both)
          if [[ -n "$fmt" ]]; then
            echo '"${INDEX_DIGEST_MULTI}"'
          else
            printf 'Name: %s\\nDigest: ${INDEX_DIGEST_MULTI}\\nManifests:\\n  Digest: ${CHILD_DIGEST_AMD64}\\n  Platform: linux/amd64\\n  Digest: ${CHILD_DIGEST_ARM64}\\n  Platform: linux/arm64\\n' "$ref"
          fi
          exit 0
          ;;
        *)
          exit 1
          ;;
      esac
      ;;
    *:tree-*)
      if [[ "\${STUB_TREE_MODE:-missing}" == "both" ]]; then
        printf 'Platform: linux/amd64\\nPlatform: linux/arm64\\n'
        exit 0
      fi
      exit 1
      ;;
    *:latest)
      printf 'Name: %s\\n' "$ref"
      exit 0
      ;;
    *)
      exit 1
      ;;
  esac
fi
if [[ "$1" == "buildx" && "$2" == "imagetools" && "$3" == "create" ]]; then
  exit 0
fi
exit 1
`,
  );
  chmodSync(join(bin, "docker"), 0o755);

  const [reuseScript] = runScripts("search-indexer-build.yml", "check-reuse");
  if (!reuseScript) throw new Error("missing check-reuse script");
  const mergeScript = runScripts("search-indexer-build.yml", "merge").find((text) =>
    text.includes("imagetools create"),
  );
  if (!mergeScript) throw new Error("missing merge imagetools create script");

  const SHA_MATCH = "1".repeat(40);
  const SHA_OTHER = "2".repeat(40);
  const IMAGE_NAME = "example-org/images/search-indexer";
  const IMAGE = `ghcr.io/${IMAGE_NAME}`;

  const runReuse = (extraEnv: Record<string, string>) => {
    const outFile = join(dir, `reuse-out-${Math.random().toString(36).slice(2)}`);
    writeFileSync(outFile, "");
    writeFileSync(dockerLog, "");
    try {
      const stdout = execFileSync("bash", ["-c", reuseScript], {
        cwd: work,
        env: {
          ...baseEnv,
          PATH: `${bin}:${process.env.PATH}`,
          DOCKER_LOG: dockerLog,
          GITHUB_OUTPUT: outFile,
          REGISTRY: "ghcr.io",
          IMAGE_NAME,
          VERSION: "4.2.2",
          MOVE_LATEST: "true",
          SHA: SHA_MATCH,
          RELEASE_TAG_SHA: SHA_MATCH,
          STUB_VER_MODE: "missing",
          STUB_TREE_MODE: "missing",
          ...extraEnv,
        },
        encoding: "utf8",
        stdio: "pipe",
      });
      const outputs = Object.fromEntries(
        readFileSync(outFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const idx = line.indexOf("=");
            return [line.slice(0, idx), line.slice(idx + 1)];
          }),
      ) as Record<string, string>;
      return { code: 0, stdout, stderr: "", outputs };
    } catch (error) {
      const failed = error as { status?: number; stdout?: string; stderr?: string };
      const raw = existsSync(outFile) ? readFileSync(outFile, "utf8") : "";
      return {
        code: failed.status ?? 1,
        stdout: failed.stdout ?? "",
        stderr: failed.stderr ?? "",
        outputs: Object.fromEntries(
          raw
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => {
              const idx = line.indexOf("=");
              return [line.slice(0, idx), line.slice(idx + 1)];
            }),
        ) as Record<string, string>,
      };
    }
  };

  const runMerge = (extraEnv: Record<string, string>): string[][] => {
    writeFileSync(dockerLog, "");
    execFileSync("bash", ["-c", mergeScript], {
      cwd: work,
      env: {
        ...baseEnv,
        PATH: `${bin}:${process.env.PATH}`,
        DOCKER_LOG: dockerLog,
        IMAGE,
        TAGS: `${IMAGE}:4.2.2\n${IMAGE}:4.2\n${IMAGE}:4\n${IMAGE}:latest\n`,
        TREE: treeHash,
        SOURCE: "",
        PROMOTE_ONLY: "",
        AMD64_DIGEST: "sha256:amd",
        ARM64_DIGEST: "sha256:arm",
        ARM64: "true",
        ...extraEnv,
      },
      encoding: "utf8",
      stdio: "pipe",
    });
    return readFileSync(dockerLog, "utf8")
      .split("--\n")
      .filter(Boolean)
      .map((call) => call.trimEnd().split("\n"));
  };

  it("promotes an existing amd64-only version image by its index digest when vX.Y.Z matches", () => {
    const reuse = runReuse({ STUB_VER_MODE: "amd64-only", SHA: SHA_MATCH, RELEASE_TAG_SHA: SHA_MATCH });
    expect(reuse.code, reuse.stderr).toBe(0);
    expect(reuse.outputs.source).toBe(`${IMAGE}@${INDEX_DIGEST_AMD64_ONLY}`);
    expect(reuse.outputs.source).not.toContain(CHILD_DIGEST_AMD64);
    expect(reuse.outputs.promote_only).toBe("true");

    const calls = runMerge({ SOURCE: reuse.outputs.source ?? "", PROMOTE_ONLY: reuse.outputs.promote_only ?? "" });
    expect(calls).toEqual([
      ["buildx", "imagetools", "create", "-t", `${IMAGE}:latest`, `${IMAGE}@${INDEX_DIGEST_AMD64_ONLY}`],
      ["buildx", "imagetools", "inspect", `${IMAGE}:latest`],
    ]);
  });

  it("promotes an existing multi-arch (amd64 + arm64) version image by its index digest when vX.Y.Z matches", () => {
    const reuse = runReuse({ STUB_VER_MODE: "both", SHA: SHA_MATCH, RELEASE_TAG_SHA: SHA_MATCH });
    expect(reuse.code, reuse.stderr).toBe(0);
    expect(reuse.outputs.source).toBe(`${IMAGE}@${INDEX_DIGEST_MULTI}`);
    expect(reuse.outputs.promote_only).toBe("true");

    const calls = runMerge({ SOURCE: reuse.outputs.source ?? "", PROMOTE_ONLY: reuse.outputs.promote_only ?? "" });
    expect(calls).toEqual([
      ["buildx", "imagetools", "create", "-t", `${IMAGE}:latest`, `${IMAGE}@${INDEX_DIGEST_MULTI}`],
      ["buildx", "imagetools", "inspect", `${IMAGE}:latest`],
    ]);
  });

  it("stops with a clear error when vX.Y.Z points to a different commit", () => {
    const reuse = runReuse({ STUB_VER_MODE: "amd64-only", SHA: SHA_MATCH, RELEASE_TAG_SHA: SHA_OTHER });
    expect(reuse.code).not.toBe(0);
    expect(reuse.stderr).toContain("v4.2.2");
    expect(reuse.stderr).toContain(SHA_OTHER);
    expect(reuse.stderr).toContain(SHA_MATCH);
    expect(reuse.outputs.source).toBeUndefined();
    expect(reuse.outputs.promote_only).toBeUndefined();
  });

  it("stops with a clear error when vX.Y.Z exists and matches, but the version image is not found (no rebuild on registry hiccup)", () => {
    const reuse = runReuse({
      STUB_VER_MODE: "missing",
      STUB_TREE_MODE: "both",
      SHA: SHA_MATCH,
      RELEASE_TAG_SHA: SHA_MATCH,
    });
    expect(reuse.code).not.toBe(0);
    expect(reuse.stderr).toContain("v4.2.2");
    expect(reuse.stderr).toContain("was not found");
    expect(reuse.outputs.source).toBeUndefined();
    expect(reuse.outputs.promote_only).toBeUndefined();
  });

  it("stops with a clear error when the matching vX.Y.Z tag is missing but the version image exists", () => {
    const reuse = runReuse({ STUB_VER_MODE: "both", SHA: SHA_MATCH, RELEASE_TAG_SHA: "" });
    expect(reuse.code).not.toBe(0);
    expect(reuse.stderr).toContain("v4.2.2");
    expect(reuse.stderr).toContain("does not exist");
    expect(reuse.outputs.source).toBeUndefined();
    expect(reuse.outputs.promote_only).toBeUndefined();
  });

  it("falls through to normal build or tree-* reuse when neither vX.Y.Z nor the version image exists (search-only release)", () => {
    const buildFresh = runReuse({ STUB_VER_MODE: "missing", STUB_TREE_MODE: "missing", RELEASE_TAG_SHA: "" });
    expect(buildFresh.code, buildFresh.stderr).toBe(0);
    expect(buildFresh.outputs.source).toBeUndefined();
    expect(buildFresh.outputs.promote_only).toBeUndefined();

    const treeReuse = runReuse({ STUB_VER_MODE: "missing", STUB_TREE_MODE: "both", RELEASE_TAG_SHA: "" });
    expect(treeReuse.code, treeReuse.stderr).toBe(0);
    expect(treeReuse.outputs.source).toBe(`${IMAGE}:tree-${treeHash}`);
    expect(treeReuse.outputs.promote_only).toBeUndefined();

    const calls = runMerge({
      SOURCE: treeReuse.outputs.source ?? "",
      PROMOTE_ONLY: "",
      STUB_VER_MODE: "both",
    });
    expect(calls[0]).toEqual([
      "buildx",
      "imagetools",
      "create",
      "-t",
      `${IMAGE}:4.2.2`,
      "-t",
      `${IMAGE}:4.2`,
      "-t",
      `${IMAGE}:4`,
      "-t",
      `${IMAGE}:latest`,
      `${IMAGE}:tree-${treeHash}`,
    ]);
  });

  it("never enters promote-only mode on plain v* or pre-release tags (move_latest=false)", () => {
    const plain = runReuse({
      MOVE_LATEST: "false",
      STUB_VER_MODE: "amd64-only",
      STUB_TREE_MODE: "missing",
      RELEASE_TAG_SHA: "",
    });
    expect(plain.code, plain.stderr).toBe(0);
    expect(plain.outputs.source).toBeUndefined();
    expect(plain.outputs.promote_only).toBeUndefined();
    expect(readFileSync(dockerLog, "utf8")).not.toContain(`${IMAGE}:4.2.2`);
  });
});
