/**
 * Tag builds on the private repository, until it goes public.
 *
 * The four image workflows stay dormant on a private tag push unless the
 * private repository sets its own variables:
 *
 * - `PRIVATE_REPO_TAG_IMAGE_BUILDS` = `true` lets the tag push run the build;
 * - `PRIVATE_REPO_TAG_IMAGE_NAMESPACE` names the image namespace it publishes to;
 * - `PRIVATE_REPO_TAG_AMD64_RUNNER` is the runner label for the amd64 legs;
 * - `PRIVATE_REPO_TAG_SKIP_ARM64` = `true` skips the arm64 legs, so the
 *   manifest is amd64-only.
 *
 * Every one of them is read only on a tag push to a private repository.
 * Unset, or on the public repository, every expression and script here
 * behaves exactly as before they existed: these tests evaluate the old and
 * new conditions side by side and run the real gate and manifest scripts.
 * Where each variable is read is pinned in
 * runtime/src/scripts/ci-workflow-runners.test.ts.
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

const IMAGE_WORKFLOWS = [
  { file: "gateway-build.yml", image: "gateway", reuse: false },
  { file: "ui-build.yml", image: "ui", reuse: false },
  { file: "search-indexer-build.yml", image: "search-indexer", reuse: true },
  { file: "voice-bot-build.yml", image: "voice-bot", reuse: true },
] as const;

const read = (file: string) => readFileSync(join(WORKFLOWS, file), "utf8");

/** Raw text of one top-level job block. */
function jobBlock(text: string, jobName: string): string {
  const start = text.indexOf(`\n  ${jobName}:\n`);
  if (start < 0) throw new Error(`could not find job ${jobName}`);
  const afterHeader = start + `\n  ${jobName}:\n`.length;
  const nextOffset = text.slice(afterHeader).search(/\n  [A-Za-z0-9_-]+:\s*\n/);
  return nextOffset >= 0 ? text.slice(start + 1, afterHeader + nextOffset) : text.slice(start + 1);
}

/** A job-level key (`if`, `runs-on`) as written on its one line. */
function jobField(file: string, job: string, field: string): string {
  const match = new RegExp(`^    ${field}: (.+)$`, "m").exec(jobBlock(read(file), job));
  if (!match) throw new Error(`${file}:${job} has no ${field}`);
  return match[1];
}

/** The `run: |` scripts of a job, in order. */
function runScripts(file: string, job: string): string[] {
  const lines = jobBlock(read(file), job).split("\n");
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

type Context = Record<string, string | boolean>;

/**
 * Evaluates the small subset of GitHub expression syntax these conditions use:
 * context lookups, string literals, ==, !=, !, &&, ||, cancelled(), format()
 * and fromJSON(). An
 * unset context value reads as '' (as an unset repository variable does).
 */
function evaluate(expression: string, context: Context): unknown {
  const bare = expression
    .replace(/^\$\{\{\s*/, "")
    .replace(/\s*\}\}$/, "")
    .trim();
  const js = bare.replace(
    /'([^']*)'|\b(?:needs|github|vars)\.[A-Za-z0-9_.-]+|cancelled\(\)|==|!=|[^\s()!&|]+/g,
    (token, literal: string | undefined) => {
      if (literal !== undefined) return JSON.stringify(literal);
      if (token === "cancelled()") return "false";
      if (token === "==") return "===";
      if (token === "!=") return "!==";
      if (token === ",") return ",";
      if (token === "format" || token === "fromJSON") return `__${token}`;
      if (/^(needs|github|vars)\./.test(token)) return JSON.stringify(context[token] ?? "");
      throw new Error(`unsupported token ${token} in ${bare}`);
    },
  );
  const format = (template: string, ...args: unknown[]) =>
    template.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));
  return new Function("__format", "__fromJSON", `return (${js});`)(format, JSON.parse);
}

const truthy = (value: unknown) => Boolean(value);

const EVENTS = ["push", "workflow_dispatch"] as const;
const PRIVATE = [true, false] as const;
const RESULTS = ["success", "failure", "skipped", "cancelled"] as const;

describe("unset, every condition is today's", () => {
  // The conditions as they stood before the private-repository variables.
  const TODAY_GATE_IF = "github.event_name == 'workflow_dispatch' || !github.event.repository.private";
  const TODAY_REUSE_MERGE_IF =
    "${{ !cancelled() && needs.release_on_main.result == 'success' && needs.check-reuse.result == 'success' && (needs.check-reuse.outputs.source != '' || (needs.build-amd64.result == 'success' && needs.build-arm64.result == 'success')) }}";

  it.each(IMAGE_WORKFLOWS)("$file: the gate runs exactly when it did", ({ file }) => {
    const gateIf = jobField(file, "release_on_main", "if");
    for (const isPrivate of PRIVATE) {
      for (const event of EVENTS) {
        const context = { "github.event.repository.private": isPrivate, "github.event_name": event };
        expect(truthy(evaluate(gateIf, context)), `${isPrivate} ${event}`).toBe(
          truthy(evaluate(TODAY_GATE_IF, context)),
        );
        // Armed: the private tag push runs too, and nothing else changes.
        const armed = truthy(evaluate(gateIf, { ...context, "vars.PRIVATE_REPO_TAG_IMAGE_BUILDS": "true" }));
        expect(armed, `armed ${isPrivate} ${event}`).toBe(true);
        expect(
          truthy(evaluate(gateIf, { ...context, "vars.PRIVATE_REPO_TAG_IMAGE_BUILDS": "yes" })),
          `only 'true' arms it`,
        ).toBe(truthy(evaluate(TODAY_GATE_IF, context)));
      }
    }
  });

  it.each(IMAGE_WORKFLOWS)(
    "$file: amd64 runs on ubuntu-24.04 unless a private tag push names a self-hosted label",
    ({ file }) => {
      const runsOn = jobField(file, "build-amd64", "runs-on");
      for (const isPrivate of PRIVATE) {
        for (const event of EVENTS) {
          for (const runner of ["", "example-runner"]) {
            const got = evaluate(runsOn, {
              "github.event.repository.private": isPrivate,
              "github.event_name": event,
              "vars.PRIVATE_REPO_TAG_AMD64_RUNNER": runner,
            });
            // A self-hosted runner serves a job only when it holds every label, so a
            // set variable renders the label pair, never the bare label.
            const want = isPrivate && event === "push" && runner ? ["self-hosted", runner] : "ubuntu-24.04";
            expect(got, `${isPrivate} ${event} ${runner}`).toEqual(want);
          }
        }
      }
      expect(jobField(file, "build-arm64", "runs-on")).toBe("ubuntu-24.04-arm");
    },
  );

  it.each(IMAGE_WORKFLOWS)("$file: with arm64 on, the arm64 leg and the manifest wait as before", ({ file, reuse }) => {
    const armIf = jobField(file, "build-arm64", "if");
    const mergeIf = jobField(file, "merge", "if");
    for (const source of ["", "ghcr.io/x/y:tree-1"]) {
      expect(
        truthy(
          evaluate(armIf, {
            "needs.check-reuse.outputs.source": source,
            "needs.release_on_main.outputs.arm64": "true",
          }),
        ),
      ).toBe(reuse ? source === "" : true);
      for (const amd64 of RESULTS) {
        for (const arm64 of RESULTS) {
          for (const publish of ["true", "false"]) {
            for (const reuseResult of ["success", "failure"]) {
              const context = {
                "needs.release_on_main.result": "success",
                "needs.release_on_main.outputs.publish": publish,
                "needs.release_on_main.outputs.arm64": "true",
                "needs.check-reuse.result": reuseResult,
                "needs.check-reuse.outputs.source": source,
                "needs.build-amd64.result": amd64,
                "needs.build-arm64.result": arm64,
              };
              // Gateway and UI merged on the implicit success() of every need, plus publish.
              const today = reuse
                ? truthy(evaluate(TODAY_REUSE_MERGE_IF, context))
                : amd64 === "success" && arm64 === "success" && publish === "true";
              expect(truthy(evaluate(mergeIf, context)), JSON.stringify(context)).toBe(today);
            }
          }
        }
      }
    }
  });

  it("keeps the install.sh release asset off the private repository", () => {
    const assetIf = jobField("gateway-build.yml", "publish-release-asset", "if");
    const today =
      "${{ github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') && !startsWith(github.ref_name, 'v0.0.0-') && !contains(github.ref_name, '-') }}";
    expect(assetIf).toBe(today.replace("${{ ", "${{ !github.event.repository.private && "));
  });
});

describe("PRIVATE_REPO_TAG_SKIP_ARM64 set: amd64 only", () => {
  it.each(IMAGE_WORKFLOWS)("$file: skips the arm64 leg and merges without waiting on it", ({ file, reuse }) => {
    const armIf = jobField(file, "build-arm64", "if");
    const mergeIf = jobField(file, "merge", "if");
    expect(truthy(evaluate(armIf, { "needs.release_on_main.outputs.arm64": "false" }))).toBe(false);
    for (const amd64 of RESULTS) {
      const context = {
        "needs.release_on_main.result": "success",
        "needs.release_on_main.outputs.publish": "true",
        "needs.release_on_main.outputs.arm64": "false",
        "needs.check-reuse.result": "success",
        "needs.check-reuse.outputs.source": "",
        "needs.build-amd64.result": amd64,
        "needs.build-arm64.result": "skipped",
      };
      expect(truthy(evaluate(mergeIf, context)), amd64).toBe(amd64 === "success");
      // A failed or cancelled gate still stops it.
      expect(truthy(evaluate(mergeIf, { ...context, "needs.release_on_main.result": "failure" }))).toBe(false);
      if (reuse) {
        expect(truthy(evaluate(mergeIf, { ...context, "needs.check-reuse.result": "failure" }))).toBe(false);
      }
    }
    // A skipped arm64 leg with arm64 still on is a failure to build, not a skip.
    expect(
      truthy(
        evaluate(mergeIf, {
          "needs.release_on_main.result": "success",
          "needs.release_on_main.outputs.publish": "true",
          "needs.release_on_main.outputs.arm64": "true",
          "needs.check-reuse.result": "success",
          "needs.check-reuse.outputs.source": "",
          "needs.build-amd64.result": "success",
          "needs.build-arm64.result": "skipped",
        }),
      ),
    ).toBe(false);
  });
});

describe("the manifest step", () => {
  const dir = mkdtempSync(join(tmpdir(), "private-tag-manifest-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "docker.log");
  // A stand-in docker that records each call, one argument per line.
  writeFileSync(
    join(bin, "docker"),
    `#!/usr/bin/env bash\nprintf '%s\\n' "$@" '--' >> "$DOCKER_LOG"\nif [[ "$*" == *--format* ]]; then echo '"sha256:list"'; fi\n`,
  );
  chmodSync(join(bin, "docker"), 0o755);

  const IMAGE = "ghcr.io/example-org/images/component";
  const run = (file: string, arm64: string): string[][] => {
    const script = runScripts(file, "merge").find((text) => text.includes("imagetools create"));
    if (!script) throw new Error(`${file}: no manifest script`);
    writeFileSync(log, "");
    execFileSync("bash", ["-c", script], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        DOCKER_LOG: log,
        GITHUB_OUTPUT: join(dir, "out"),
        IMAGE,
        TAGS: `${IMAGE}:1.2.3\n${IMAGE}:1.2\n`,
        TREE: "abc",
        SOURCE: "",
        AMD64_DIGEST: "sha256:amd",
        ARM64_DIGEST: arm64 === "false" ? "" : "sha256:arm",
        ARM64: arm64,
      },
      encoding: "utf8",
    });
    return readFileSync(log, "utf8")
      .split("--\n")
      .filter(Boolean)
      .map((call) => call.trimEnd().split("\n"));
  };

  it.each(IMAGE_WORKFLOWS)("$file: arm64 on lists both digests, as today", ({ file, reuse }) => {
    const [create] = run(file, "true");
    const tree = reuse ? ["-t", `${IMAGE}:tree-abc`] : [];
    expect(create).toEqual([
      "buildx",
      "imagetools",
      "create",
      "-t",
      `${IMAGE}:1.2.3`,
      "-t",
      `${IMAGE}:1.2`,
      ...tree,
      `${IMAGE}@sha256:amd`,
      `${IMAGE}@sha256:arm`,
    ]);
  });

  it.each(IMAGE_WORKFLOWS)("$file: arm64 skipped lists the amd64 digest only", ({ file, reuse }) => {
    const [create] = run(file, "false");
    const tree = reuse ? ["-t", `${IMAGE}:tree-abc`] : [];
    expect(create).toEqual([
      "buildx",
      "imagetools",
      "create",
      "-t",
      `${IMAGE}:1.2.3`,
      "-t",
      `${IMAGE}:1.2`,
      ...tree,
      `${IMAGE}@sha256:amd`,
    ]);
  });
});

describe("the gate script picks the namespace and arm64 (live git)", () => {
  const dir = mkdtempSync(join(tmpdir(), "private-tag-gate-"));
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
  git(work, "commit", "-q", "-m", "a");
  const tagged = git(work, "rev-parse", "HEAD");
  git(work, "tag", "v1.0.0", tagged);
  git(dir, "clone", "--bare", "-q", work, join(dir, "Org", "Repo.git"));

  const runGate = (file: string, env: Record<string, string>) => {
    const [script] = runScripts(file, "release_on_main");
    const outFile = join(dir, `out-${Math.random().toString(36).slice(2)}`);
    writeFileSync(outFile, "");
    try {
      execFileSync("bash", ["-c", script], {
        cwd: dir,
        env: {
          ...baseEnv,
          GH_TOKEN: "dummy-token",
          SERVER_URL: `file://${dir}`,
          REPO: "Org/Repo",
          GITHUB_OUTPUT: outFile,
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF: "refs/tags/v1.0.0",
          GITHUB_REF_NAME: "v1.0.0",
          GITHUB_SHA: tagged,
          INPUT_TAG: "",
          INPUT_REF: "",
          REPO_IS_PRIVATE: "false",
          PRIVATE_TAG_IMAGE_NAMESPACE: "",
          PRIVATE_TAG_SKIP_ARM64: "",
          ...env,
        },
        encoding: "utf8",
        stdio: "pipe",
      });
    } catch (error) {
      const failed = error as { status?: number; stderr?: string };
      return { code: failed.status ?? 1, stderr: failed.stderr ?? "", raw: readFileSync(outFile, "utf8"), outputs: {} };
    }
    const raw = readFileSync(outFile, "utf8");
    const outputs = Object.fromEntries(
      raw
        .trim()
        .split("\n")
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    ) as Record<string, string>;
    return { code: 0, stderr: "", raw, outputs };
  };

  const SET = { PRIVATE_TAG_IMAGE_NAMESPACE: "Example-Org/Images", PRIVATE_TAG_SKIP_ARM64: "true" };

  for (const { file, image } of IMAGE_WORKFLOWS) {
    describe(file, () => {
      it("unset, a public tag push publishes to the repository's own namespace with arm64 on", () => {
        const res = runGate(file, {});
        expect(res.code, res.stderr).toBe(0);
        expect(res.outputs.image_name).toBe(`org/repo/${image}`);
        expect(res.outputs.arm64).toBe("true");
        expect(res.outputs.sha).toBe(tagged);
      });

      it("ignores the variables on the public repository and on a private dispatch", () => {
        for (const env of [
          { ...SET, REPO_IS_PRIVATE: "false" },
          { ...SET, REPO_IS_PRIVATE: "true", GITHUB_EVENT_NAME: "workflow_dispatch", INPUT_TAG: "v1.0.0" },
        ]) {
          const res = runGate(file, env);
          expect(res.code, res.stderr).toBe(0);
          expect(res.outputs.image_name).toBe(`org/repo/${image}`);
          expect(res.outputs.arm64).toBe("true");
        }
      });

      it("a private tag push publishes to the named namespace and skips arm64 when told", () => {
        const res = runGate(file, { ...SET, REPO_IS_PRIVATE: "true" });
        expect(res.code, res.stderr).toBe(0);
        expect(res.outputs.image_name).toBe(`example-org/images/${image}`);
        expect(res.outputs.arm64).toBe("false");
        expect(res.outputs.publish).toBe("true");
      });

      it("accepts a ghcr.io/ prefix on the namespace, and keeps arm64 on unless it is exactly true", () => {
        for (const skip of ["", "false", "TRUE", "1"]) {
          const res = runGate(file, {
            REPO_IS_PRIVATE: "true",
            PRIVATE_TAG_IMAGE_NAMESPACE: "ghcr.io/example-org/images",
            PRIVATE_TAG_SKIP_ARM64: skip,
          });
          expect(res.code, res.stderr).toBe(0);
          expect(res.outputs.image_name).toBe(`example-org/images/${image}`);
          expect(res.outputs.arm64, skip).toBe("true");
        }
      });

      it("fails closed on a private tag push with no namespace or a malformed one", () => {
        for (const namespace of [
          "",
          "images",
          "example-org/../x",
          "/abs",
          "a/b c",
          "a/b\nc/d",
          "example-org/images/",
          "-x/y",
        ]) {
          const res = runGate(file, { REPO_IS_PRIVATE: "true", PRIVATE_TAG_IMAGE_NAMESPACE: namespace });
          expect(res.code, JSON.stringify(namespace)).not.toBe(0);
          expect(res.stderr).toContain("PRIVATE_REPO_TAG_IMAGE_NAMESPACE");
          expect(res.raw).toBe("");
        }
      });
    });
  }
});
