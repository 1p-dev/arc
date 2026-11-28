import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The UI image serves only files nginx's workers can read.
 *
 * The workers run as user nginx, not root, so a served file without o+r, or a
 * folder without o+x, answers 403. COPY keeps the build context's modes and
 * Vite copies ui/public with them, so the 4.0.41 image, built from a checkout
 * made under umask 077, served all of ui/public at 0600 (sw.js, the favicon,
 * the manifest, the icons; 28 Nov 2026). Dockerfile.ui now opens the built
 * tree up, and ui-build.yml checks the built image before it can publish.
 */

const REPO = path.resolve(__dirname, "..", "..");
const DOCKERFILE = readFileSync(path.join(REPO, "Dockerfile.ui"), "utf8");
const WORKFLOW = readFileSync(path.join(REPO, ".github/workflows/ui-build.yml"), "utf8");
const SERVED = "/usr/share/nginx/html";
const STEP_NAME = "- name: Verify every served file is world-readable";

/** The check step's text, from its name to the next step. */
function checkStep(): string {
  const at = WORKFLOW.indexOf(STEP_NAME);
  expect(at, "ui-build.yml has the served-files check").toBeGreaterThan(-1);
  const next = WORKFLOW.indexOf("- name:", at + STEP_NAME.length);
  return WORKFLOW.slice(at, next === -1 ? undefined : next);
}

/** The shell the step runs inside the image, pointed at another root. */
function checkScript(root: string): string {
  const match = /--entrypoint sh player-one-ui:ci -c '([^']+)'/u.exec(checkStep());
  expect(match, "the step runs its find inside the built image").not.toBeNull();
  return (match?.[1] ?? "").replaceAll(SERVED, root);
}

describe("the UI image's served files are world-readable", () => {
  it("opens the built tree up in the builder stage, before nginx's COPY takes it", () => {
    const build = DOCKERFILE.indexOf("RUN npm run build && chmod -R a+rX dist");
    expect(build).toBeGreaterThan(-1);
    expect(DOCKERFILE.indexOf(`COPY --from=builder /build/ui/dist ${SERVED}`)).toBeGreaterThan(build);
  });

  it("checks the built image after the build and before any push, on every run", () => {
    const step = checkStep();
    const at = WORKFLOW.indexOf(STEP_NAME);
    expect(at).toBeGreaterThan(WORKFLOW.indexOf("tags: player-one-ui:ci"));
    for (const push of WORKFLOW.matchAll(/^\s*push: true$/gmu)) {
      expect(push.index ?? -1).toBeGreaterThan(at);
    }
    expect(step).not.toContain("if:");
    expect(step).toContain("exit 1");
  });

  describe("the step's find", () => {
    let root = "";
    afterEach(() => {
      if (root) {
        // Give back the modes the cases took away so the folder can go.
        chmodSync(path.join(root, "locked"), 0o755);
        rmSync(root, { recursive: true, force: true });
        root = "";
      }
    });

    function tree(): string {
      root = mkdtempSync(path.join(tmpdir(), "ui-served-"));
      mkdirSync(path.join(root, "assets"));
      mkdirSync(path.join(root, "locked"));
      writeFileSync(path.join(root, "index.html"), "<!doctype html>");
      writeFileSync(path.join(root, "assets", "app.js"), "");
      for (const file of ["index.html", "assets/app.js"]) {
        chmodSync(path.join(root, file), 0o644);
      }
      chmodSync(path.join(root, "assets"), 0o755);
      chmodSync(path.join(root, "locked"), 0o755);
      chmodSync(root, 0o755);
      return root;
    }

    function unreadable(dir: string): string[] {
      const out = execFileSync("sh", ["-c", checkScript(dir)], { encoding: "utf8" });
      return out.split("\n").filter(Boolean);
    }

    it("passes a tree of 0644 files and 0755 folders", () => {
      expect(unreadable(tree())).toEqual([]);
    });

    it("names a 0600 file, as 4.0.41 shipped sw.js", () => {
      const dir = tree();
      writeFileSync(path.join(dir, "sw.js"), "");
      chmodSync(path.join(dir, "sw.js"), 0o600);
      expect(unreadable(dir)).toEqual([path.join(dir, "sw.js")]);
    });

    it("names a folder others cannot enter, even when it can be listed", () => {
      const dir = tree();
      chmodSync(path.join(dir, "locked"), 0o744);
      expect(unreadable(dir)).toEqual([path.join(dir, "locked")]);
    });
  });
});
