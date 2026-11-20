/**
 * Every file in `.github/workflows/` must parse as YAML.
 *
 * GitHub reads every workflow file on every push to learn its triggers. A file
 * it cannot parse gets a failed run on each push (no jobs, "a workflow file
 * issue"), and, worse, every workflow that calls it fails too. On 2026-11-19
 * `release-on-main.yml` landed with `run: echo "release-on-main: ..."`, whose
 * unquoted `: ` is a nested mapping; every push to main then showed a failed
 * run, and the next release tag would have failed every image build, since each
 * one calls that file first. The tests that read the workflows match their text
 * on purpose, so none of them noticed.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";

const WORKFLOWS = [resolve(process.cwd(), ".github/workflows"), resolve(process.cwd(), "../.github/workflows")].find(
  (dir) => existsSync(dir),
);

describe("every GitHub workflow file parses", () => {
  it("finds the workflows", () => {
    expect(WORKFLOWS, "could not find .github/workflows").toBeDefined();
    expect(readdirSync(WORKFLOWS!).filter((name) => /\.ya?ml$/.test(name)).length).toBeGreaterThan(0);
  });

  it("has no YAML error in any of them", () => {
    const broken = readdirSync(WORKFLOWS!)
      .filter((name) => /\.ya?ml$/.test(name))
      .flatMap((name) => {
        const doc = parseDocument(readFileSync(join(WORKFLOWS!, name), "utf8"));
        return doc.errors.map((error) => `${name}: ${error.message.split("\n")[0]}`);
      });
    expect(broken).toEqual([]);
  });

  it("gives each one a trigger GitHub can read", () => {
    const untriggered = readdirSync(WORKFLOWS!)
      .filter((name) => /\.ya?ml$/.test(name))
      .filter((name) => {
        const parsed = parseDocument(readFileSync(join(WORKFLOWS!, name), "utf8")).toJS() as Record<
          string,
          unknown
        > | null;
        return !parsed || parsed.on === undefined;
      });
    expect(untriggered).toEqual([]);
  });
});
