/**
 * Every release tag or publishing dispatch must target a commit on main.
 *
 * Pushing a `v*` (or `gateway-v*`, `ui-v*`, `voice-v*`, `search-v*`,
 * `web-sdk-v*`) tag builds and publishes container images or an npm package.
 * Each tag-triggered workflow carries a `release_on_main` gate job first
 * (either inline for the four public multi-arch image workflows, or by calling
 * `.github/workflows/release-on-main.yml` for `web-sdk-publish.yml`), and every
 * other job waits on that gate.
 *
 * Inline gates fetch only `+refs/heads/*:refs/heads/*` and
 * `+refs/tags/*:refs/tags/*` (never `refs/pull/*`), disable lazy fetches,
 * never execute scripts from the commit under test, and fall back to
 * `GITHUB_SHA` when `workflow_dispatch` supplies only a new `tag` that does
 * not exist in git yet — while still enforcing main ancestry before publishing.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repoRoot = [process.cwd(), dirname(fileURLToPath(import.meta.url))]
  .flatMap((location) => [location, resolve(location, ".."), resolve(location, "../..")])
  .find((location) => existsSync(resolve(location, ".github/workflows")));
if (!repoRoot) throw new Error("could not resolve the repository root");

const WORKFLOWS = resolve(repoRoot, ".github/workflows");
const GATE_JOB = "release_on_main";
const INLINE_IMAGE_WORKFLOWS = [
  "gateway-build.yml",
  "ui-build.yml",
  "voice-bot-build.yml",
  "search-indexer-build.yml",
] as const;

/** The workflows a tag push starts: an `on: push: tags:` block. */
function tagTriggered(): string[] {
  return readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith(".yml"))
    .filter((name) =>
      /^on:\n(?:[ \t].*\n|\n)*?  push:\n(?:    .*\n)*?    tags:/m.test(readFileSync(join(WORKFLOWS, name), "utf8")),
    );
}

/** Top-level jobs and the `needs` each one names. */
function jobs(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const body = text.slice(text.search(/^jobs:\n/m));
  let current: string | undefined;
  for (const line of body.split("\n").slice(1)) {
    const job = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (job) {
      current = job[1];
      out.set(current, []);
      continue;
    }
    const needs = /^    needs:\s*\[?([^\]]*)\]?\s*$/.exec(line);
    if (current && needs) out.set(current, needs[1].split(",").map((n) => n.trim()).filter(Boolean));
  }
  return out;
}

/** Raw text of one top-level job block inside a workflow YAML file. */
function jobBlock(text: string, jobName: string): string {
  const start = text.indexOf(`\n  ${jobName}:\n`);
  if (start < 0) throw new Error(`could not find job ${jobName}`);
  const afterHeader = start + `\n  ${jobName}:\n`.length;
  const nextOffset = text.slice(afterHeader).search(/\n  [A-Za-z0-9_-]+:\s*\n/);
  return nextOffset >= 0 ? text.slice(start + 1, afterHeader + nextOffset) : text.slice(start + 1);
}

/** Extracts the `run: |` script of the inline gate step inside a job block. */
function inlineGateScript(workflowFile: string, jobName: string): string {
  const block = jobBlock(readFileSync(join(WORKFLOWS, workflowFile), "utf8"), jobName);
  const lines = block.split("\n");
  const runIdx = lines.findIndex((line) => /^\s+run:\s*\|\s*$/.test(line));
  if (runIdx < 0) {
    throw new Error(`could not find inline gate run block in ${workflowFile}:${jobName}`);
  }
  const indent = lines[runIdx].search(/\S/) + 2;
  const body: string[] = [];
  for (const line of lines.slice(runIdx + 1)) {
    if (line.trim() !== "" && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

function waitsOnGate(job: string, graph: Map<string, string[]>, seen = new Set<string>()): boolean {
  if (job === GATE_JOB) return true;
  if (seen.has(job)) return false;
  seen.add(job);
  return (graph.get(job) ?? []).some((need) => waitsOnGate(need, graph, seen));
}

describe("every tag-triggered build waits on the release-on-main gate", () => {
  const triggered = tagTriggered();

  it("finds all five public release workflows", () => {
    expect(triggered.toSorted()).toEqual([
      "gateway-build.yml",
      "search-indexer-build.yml",
      "ui-build.yml",
      "voice-bot-build.yml",
      "web-sdk-publish.yml",
    ]);
  });

  it.each(triggered)("%s gates every job behind release_on_main", (name) => {
    const text = readFileSync(join(WORKFLOWS, name), "utf8");
    const gate = jobBlock(text, GATE_JOB);

    if (name === "web-sdk-publish.yml") {
      expect(gate).toMatch(/^  release_on_main:\n    uses: \.\/\.github\/workflows\/release-on-main\.yml$/m);
    } else {
      expect(gate).toContain("runs-on: ubuntu-24.04");
      expect(gate).not.toContain("actions/checkout@");
      const script = inlineGateScript(name, GATE_JOB);
      expect(script).not.toContain("scripts/ci/release-on-main.sh");
      expect(script).toContain("'+refs/heads/*:refs/heads/*'");
      expect(script).toContain("'+refs/tags/*:refs/tags/*'");
      expect(script).toContain("GIT_NO_LAZY_FETCH=1");
      expect(script).toContain("merge-base --is-ancestor");
    }

    const graph = jobs(text);
    const ungated = [...graph.keys()].filter((job) => !waitsOnGate(job, graph));
    expect(ungated).toEqual([]);
  });

  it("keeps release-on-main.yml hosted on ubuntu-24.04, inline, and without the legacy runner input", () => {
    const text = readFileSync(join(WORKFLOWS, "release-on-main.yml"), "utf8");
    expect(text).not.toMatch(/^\s+runner:/m);
    expect(text).toMatch(/^\s+outputs:\n\s+sha:/m);

    const gate = jobBlock(text, "on_main");
    expect(gate).toContain("runs-on: ubuntu-24.04");
    expect(gate).not.toContain("actions/checkout@");
    expect(text).not.toContain("scripts/ci/release-on-main.sh");
    expect(text).toContain("merge-base --is-ancestor");
  });

  it("uploads deploy/install.sh as install.sh on full gateway v* releases only", () => {
    const text = readFileSync(join(WORKFLOWS, "gateway-build.yml"), "utf8");
    const block = jobBlock(text, "publish-release-asset");
    expect(existsSync(join(repoRoot, "deploy/install.sh"))).toBe(true);
    expect(block).toContain("runs-on: ubuntu-24.04");
    expect(block).toContain("needs: [release_on_main, merge]");
    expect(block).toMatch(/permissions:\n\s+contents: write/);
    expect(block).toContain(
      "if: ${{ !github.event.repository.private && github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') && !startsWith(github.ref_name, 'v0.0.0-') && !contains(github.ref_name, '-') }}",
    );
    expect(block).toContain("ref: ${{ needs.release_on_main.outputs.sha }}");
    expect(block).toContain("persist-credentials: false");
    expect(block).toContain("cp deploy/install.sh install.sh");
    expect(block).toContain('gh release upload "${GITHUB_REF_NAME}" install.sh');
    expect(block).toContain("--clobber");
    expect(block).not.toContain("--draft");
    expect(block).not.toContain("--prerelease");
  });

  it("never logs in, pushes images, or pushes registry buildcache when tag is empty (no publish)", () => {
    const gateway = readFileSync(join(WORKFLOWS, "gateway-build.yml"), "utf8");
    for (const arch of ["amd64", "arm64"] as const) {
      const block = jobBlock(gateway, `build-${arch}`);
      expect(block, `gateway build-${arch} login gate`).toMatch(
        /- name: Log in to Container Registry\n\s+if: needs\.release_on_main\.outputs\.publish == 'true'\n/,
      );
      expect(block, `gateway build-${arch} push: false`).toContain("push: false");
      expect(block, `gateway build-${arch} cacheonly fallback`).toContain(
        `outputs: \${{ needs.release_on_main.outputs.publish == 'true' && format('type=image,name={0}/{1},push-by-digest=true,name-canonical=true,push=true', env.REGISTRY, needs.release_on_main.outputs.image_name) || 'type=cacheonly' }}`,
      );
      expect(block, `gateway build-${arch} empty cache-to fallback`).toContain(
        `cache-to: \${{ needs.release_on_main.outputs.publish == 'true' && format('type=registry,ref={0}/{1}:buildcache-${arch},mode=max,compression=zstd,ignore-error=true', env.REGISTRY, needs.release_on_main.outputs.image_name) || '' }}`,
      );
    }
    expect(jobBlock(gateway, "merge")).toContain(
      "if: ${{ !cancelled() && needs.release_on_main.result == 'success' && needs.release_on_main.outputs.publish == 'true' && needs.build-amd64.result == 'success' && (needs.build-arm64.result == 'success' || (needs.release_on_main.outputs.arm64 == 'false' && needs.build-arm64.result == 'skipped')) }}",
    );

    const ui = readFileSync(join(WORKFLOWS, "ui-build.yml"), "utf8");
    for (const arch of ["amd64", "arm64"] as const) {
      const block = jobBlock(ui, `build-${arch}`);
      expect(block, `ui build-${arch} verify build push: false`).toMatch(
        /- name: Build image for verification[\s\S]*?push: false/,
      );
      expect(block, `ui build-${arch} login gate`).toMatch(
        /- name: Log in to Container Registry\n\s+if: needs\.release_on_main\.outputs\.publish == 'true'\n/,
      );
      expect(block, `ui build-${arch} push step gate`).toMatch(
        new RegExp(
          `- name: Push linux/${arch} image by digest\\n\\s+id: push\\n\\s+if: needs\\.release_on_main\\.outputs\\.publish == 'true'\\n`,
        ),
      );
    }
    expect(jobBlock(ui, "merge")).toContain(
      "if: ${{ !cancelled() && needs.release_on_main.result == 'success' && needs.release_on_main.outputs.publish == 'true' && needs.build-amd64.result == 'success' && (needs.build-arm64.result == 'success' || (needs.release_on_main.outputs.arm64 == 'false' && needs.build-arm64.result == 'skipped')) }}",
    );
  });
});

describe("inline release_on_main gate (live git checks)", () => {
  const dir = mkdtempSync(join(tmpdir(), "inline-release-gate-"));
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
  const commit = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), `${file}\n`);
    git(cwd, "add", file);
    git(cwd, "commit", "-q", "-m", file);
    return git(cwd, "rev-parse", "HEAD");
  };

  const work = join(dir, "work");
  const bare = join(dir, "repo.git");
  git(dir, "init", "-q", "-b", "main", work);
  const mainOld = commit(work, "a");
  git(work, "tag", "v1.0.0", mainOld);
  const mainTip = commit(work, "b");
  git(work, "checkout", "-q", "-b", "side", mainOld);
  const offMain = commit(work, "c");
  git(work, "tag", "v1.0.0-off", offMain);
  git(work, "checkout", "-q", "--detach", mainOld);
  const prOnly = commit(work, "pr-only");
  git(work, "checkout", "-q", "main");
  git(dir, "clone", "--bare", "-q", work, bare);
  // Seed an unmerged PR ref in the bare remote (not reachable from refs/heads/* or refs/tags/*).
  git(work, "push", "-q", bare, `${prOnly}:refs/pull/99/head`);

  const runGate = (
    workflowFile: string,
    jobName: string,
    extraEnv: Record<string, string>,
  ): { code: number; stdout: string; stderr: string; rawOutput: string; outputs: Record<string, string> } => {
    const script = inlineGateScript(workflowFile, jobName);
    const outFile = join(dir, `gh-out-${Math.random().toString(36).slice(2)}`);
    writeFileSync(outFile, "");
    const env = {
      ...baseEnv,
      GH_TOKEN: "dummy-token",
      SERVER_URL: `file://${dir}`,
      REPO: "repo",
      GITHUB_OUTPUT: outFile,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REF_NAME: "main",
      GITHUB_SHA: mainTip,
      INPUT_TAG: "",
      INPUT_REF: "",
      ...extraEnv,
    };
    try {
      const stdout = execFileSync("bash", ["-c", script], { cwd: dir, env, encoding: "utf8", stdio: "pipe" });
      const rawOutput = readFileSync(outFile, "utf8");
      const outputs = Object.fromEntries(
        rawOutput
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const idx = line.indexOf("=");
            return [line.slice(0, idx), line.slice(idx + 1)];
          }),
      );
      return { code: 0, stdout, stderr: "", rawOutput, outputs };
    } catch (error) {
      const failed = error as { status?: number; stdout?: string; stderr?: string };
      const rawOutput = existsSync(outFile) ? readFileSync(outFile, "utf8") : "";
      return {
        code: failed.status ?? 1,
        stdout: failed.stdout ?? "",
        stderr: failed.stderr ?? "",
        rawOutput,
        outputs: {},
      };
    }
  };

  for (const workflowFile of ["gateway-build.yml", "ui-build.yml"] as const) {
    describe(workflowFile, () => {
      it("falls back to GITHUB_SHA when workflow_dispatch gives only a new tag not in git, on main", () => {
        const res = runGate(workflowFile, GATE_JOB, {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_SHA: mainTip,
          INPUT_TAG: "v0.0.0-arm64dry.1",
          INPUT_REF: "",
        });
        expect(res.code, res.stderr).toBe(0);
        expect(res.outputs.sha).toBe(mainTip);
        expect(res.outputs.publish).toBe("true");
        expect(res.outputs.version).toBe("0.0.0-arm64dry.1");
        expect(res.outputs.stable).toBe("false");
      });

      it("still enforces main ancestry when falling back to GITHUB_SHA on an off-main dispatch", () => {
        const res = runGate(workflowFile, GATE_JOB, {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REF: "refs/heads/side",
          GITHUB_REF_NAME: "side",
          GITHUB_SHA: offMain,
          INPUT_TAG: "v0.0.0-arm64dry.1",
          INPUT_REF: "",
        });
        expect(res.code).not.toBe(0);
        expect(res.stderr).toContain("not an ancestor of main");
      });

      it("resolves an existing git tag on main when workflow_dispatch supplies only tag", () => {
        const res = runGate(workflowFile, GATE_JOB, {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_SHA: mainTip,
          INPUT_TAG: "v1.0.0",
          INPUT_REF: "",
        });
        expect(res.code, res.stderr).toBe(0);
        expect(res.outputs.sha).toBe(mainOld);
        expect(res.outputs.publish).toBe("true");
        expect(res.outputs.stable).toBe("true");
      });

      it("refuses an existing git tag whose commit is off main", () => {
        const res = runGate(workflowFile, GATE_JOB, {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_SHA: mainTip,
          INPUT_TAG: "v1.0.0-off",
          INPUT_REF: "",
        });
        expect(res.code).not.toBe(0);
        expect(res.stderr).toContain("not an ancestor of main");
      });

      it("refuses an explicit ref that does not resolve (never falls back when ref is provided)", () => {
        const res = runGate(workflowFile, GATE_JOB, {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_SHA: mainTip,
          INPUT_TAG: "v0.0.0-arm64dry.1",
          INPUT_REF: "does-not-exist",
        });
        expect(res.code).not.toBe(0);
      });

      it("allows an off-main verify build when tag is empty", () => {
        const res = runGate(workflowFile, GATE_JOB, {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REF: "refs/heads/side",
          GITHUB_REF_NAME: "side",
          GITHUB_SHA: offMain,
          INPUT_TAG: "",
          INPUT_REF: "",
        });
        expect(res.code, res.stderr).toBe(0);
        expect(res.outputs.sha).toBe(offMain);
        expect(res.outputs.publish).toBe("false");
        expect(res.outputs.stable).toBe("false");
      });

      it("refuses a commit reachable only through refs/pull/*", () => {
        const res = runGate(workflowFile, GATE_JOB, {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_SHA: mainTip,
          INPUT_TAG: "v1.0.0-pr",
          INPUT_REF: prOnly,
        });
        expect(res.code).not.toBe(0);
      });
    });
  }

  for (const { workflowFile, validPrefix, wrongPrefix } of [
    { workflowFile: "gateway-build.yml", validPrefix: "gateway-", wrongPrefix: "ui-" },
    { workflowFile: "ui-build.yml", validPrefix: "ui-", wrongPrefix: "gateway-" },
    { workflowFile: "voice-bot-build.yml", validPrefix: "voice-", wrongPrefix: "search-" },
    { workflowFile: "search-indexer-build.yml", validPrefix: "search-", wrongPrefix: "voice-" },
  ] as const) {
    describe(`${workflowFile} tag validation`, () => {
      it("accepts its own component prefix and marks semver release tags stable", () => {
        const res = runGate(workflowFile, GATE_JOB, {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_SHA: mainTip,
          INPUT_TAG: `${validPrefix}v1.2.3`,
          INPUT_REF: "",
        });
        expect(res.code, res.stderr).toBe(0);
        expect(res.outputs.sha).toBe(mainTip);
        expect(res.outputs.publish).toBe("true");
        expect(res.outputs.version).toBe("1.2.3");
        expect(res.outputs.stable).toBe("true");
      });

      it("marks prerelease tags non-stable", () => {
        const res = runGate(workflowFile, GATE_JOB, {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_SHA: mainTip,
          INPUT_TAG: `${validPrefix}v1.2.3-rc.1`,
          INPUT_REF: "",
        });
        expect(res.code, res.stderr).toBe(0);
        expect(res.outputs.version).toBe("1.2.3-rc.1");
        expect(res.outputs.stable).toBe("false");
      });

      it("refuses a newline in tag without writing a second sha= to GITHUB_OUTPUT", () => {
        const res = runGate(workflowFile, GATE_JOB, {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_SHA: mainTip,
          INPUT_TAG: `v1.0.0\nsha=${offMain}`,
          INPUT_REF: "",
        });
        expect(res.code).not.toBe(0);
        expect(res.rawOutput).toBe("");
        expect(res.rawOutput).not.toContain("sha=");
      });

      it("refuses vfoo-style tags before GITHUB_OUTPUT and never marks them stable", () => {
        const res = runGate(workflowFile, GATE_JOB, {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_SHA: mainTip,
          INPUT_TAG: "vfoo",
          INPUT_REF: "",
        });
        expect(res.code).not.toBe(0);
        expect(res.rawOutput).toBe("");
        expect(res.rawOutput).not.toContain("stable=true");
      });

      it("refuses another component's tag prefix", () => {
        const res = runGate(workflowFile, GATE_JOB, {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_SHA: mainTip,
          INPUT_TAG: `${wrongPrefix}v1.2.3`,
          INPUT_REF: "",
        });
        expect(res.code).not.toBe(0);
        expect(res.rawOutput).toBe("");
      });
    });
  }

  describe("release-on-main.yml", () => {
    it("passes main's tip and an older main commit and outputs sha", () => {
      for (const sha of [mainTip, mainOld]) {
        const res = runGate("release-on-main.yml", "on_main", {
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF: "refs/tags/web-sdk-v1.0.0",
          GITHUB_REF_NAME: "web-sdk-v1.0.0",
          GITHUB_SHA: sha,
        });
        expect(res.code, res.stderr).toBe(0);
        expect(res.outputs.sha).toBe(sha);
      }
    });

    it("refuses an off-main commit and a refs/pull/* commit", () => {
      const side = runGate("release-on-main.yml", "on_main", {
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/tags/web-sdk-v1.0.0",
        GITHUB_REF_NAME: "web-sdk-v1.0.0",
        GITHUB_SHA: offMain,
      });
      expect(side.code).not.toBe(0);
      expect(side.stderr).toContain("not on main");

      const pr = runGate("release-on-main.yml", "on_main", {
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/tags/web-sdk-v1.0.0",
        GITHUB_REF_NAME: "web-sdk-v1.0.0",
        GITHUB_SHA: prOnly,
      });
      expect(pr.code).not.toBe(0);
    });
  });

  it("includes every inline image workflow in the gate check", () => {
    expect(INLINE_IMAGE_WORKFLOWS).toHaveLength(4);
  });
});

const legacyScript = resolve(repoRoot, "scripts/ci/release-on-main.sh");

describe.skipIf(!existsSync(legacyScript))("scripts/ci/release-on-main.sh", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-on-main-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const commit = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), file);
    git(cwd, "add", file);
    git(cwd, "commit", "-q", "-m", file);
    return git(cwd, "rev-parse", "HEAD");
  };

  const origin = join(dir, "origin");
  const work = join(dir, "work");
  git(dir, "init", "-q", "-b", "main", origin);
  const merged = commit(origin, "a");
  const tip = commit(origin, "b");
  git(origin, "checkout", "-q", "-b", "side", merged);
  const offMain = commit(origin, "c");
  git(origin, "checkout", "-q", "main");
  git(dir, "clone", "-q", origin, work);
  git(work, "fetch", "-q", "origin", "side");

  const run = (sha: string) => {
    try {
      return {
        code: 0,
        out: execFileSync("bash", [legacyScript, sha, "v9.9.9"], { cwd: work, env, encoding: "utf8", stdio: "pipe" }),
      };
    } catch (error) {
      const failed = error as { status: number; stderr: string };
      return { code: failed.status, out: failed.stderr };
    }
  };

  it("passes main's tip and an older main commit", () => {
    expect(run(tip).code).toBe(0);
    expect(run(merged).code).toBe(0);
  });

  it("refuses a commit beside main, naming the tag and the sha", () => {
    const result = run(offMain);
    expect(result.code).toBe(1);
    expect(result.out).toContain("::error::v9.9.9 points at");
    expect(result.out).toContain(offMain);
    expect(result.out).toContain("not on main");
  });

  it("refuses, rather than passes, a sha it cannot read", () => {
    expect(run("0123456789abcdef0123456789abcdef01234567").code).toBe(2);
  });
});
