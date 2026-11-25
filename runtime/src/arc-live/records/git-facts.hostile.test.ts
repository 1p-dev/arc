import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { remoteOwnerRepo } from "./git-facts.js";
import { ARC_ARC, makeCheckout, scpOrigin, tempDir, timed, withRoot, write } from "./records.test-helpers.js";
import { findCheckout, readCheckoutFacts } from "./walk.js";

/**
 * Every file the checkout search reads is one an agent can write, in every
 * folder of the workspace, on every call. So a hostile `.git/config` or HEAD
 * must cost a bounded, small amount of work, whatever it holds.
 */

let root: string;
let checkout: string;

beforeEach(() => {
  root = tempDir("arc-records-git-");
  checkout = makeCheckout(path.join(root, "x"), { files: {} });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const originConfig = (url: string) => `[remote "origin"]\n\turl = ${url}\n`;

describe("a hostile .git/config cannot stall the checkout search", () => {
  it("a 200,000-slash origin in the config is refused, and the search answers in under 100 ms", async () => {
    write(path.join(checkout, ".git", "config"), originConfig(`https://github.com/a${"/".repeat(200_000)}b`));
    const { value, ms } = await timed(() => withRoot(root, (folder) => findCheckout(folder, [ARC_ARC], root)));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(100);
  });

  it("a 60,000-slash origin that fits the config cap is refused by the URL cap, in under 100 ms", async () => {
    const config = originConfig(`https://github.com/a${"/".repeat(60_000)}b`);
    expect(config.length).toBeLessThan(64 * 1024);
    write(path.join(checkout, ".git", "config"), config);
    const { value, ms } = await timed(() => withRoot(root, (folder) => findCheckout(folder, [ARC_ARC], root)));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(100);
  });

  it("remoteOwnerRepo refuses a URL past 2,048 characters, and trims slashes in linear time", async () => {
    const hostile = `https://github.com/1p-dev${"/".repeat(50_000)}arc-arc`;
    const { value, ms } = await timed(() => remoteOwnerRepo(hostile));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(100);
    // A URL of ordinary length still reads, trailing and leading slashes trimmed.
    expect(remoteOwnerRepo("https://github.com//example-org/private-repo///")).toEqual({ owner: "1p-dev", repo: "arc-arc" });
  });

  it("a config past 64 KiB is not read, so its checkout is not a checkout", async () => {
    const padding = "# pad\n".repeat(12_000);
    write(path.join(checkout, ".git", "config"), `${originConfig(scpOrigin("example-org/private-repo.git"))}${padding}`);
    expect(fs.statSync(path.join(checkout, ".git", "config")).size).toBeGreaterThan(64 * 1024);
    expect(await withRoot(checkout, (folder) => readCheckoutFacts(folder))).toBeNull();
  });

  it("a HEAD past 1 KiB gives no sha", async () => {
    fs.writeFileSync(path.join(checkout, ".git", "HEAD"), `ref: refs/heads/main\n${" ".repeat(2_000)}`);
    const facts = await withRoot(checkout, (folder) => readCheckoutFacts(folder));
    expect(facts?.origin).toEqual({ owner: "1p-dev", repo: "arc-arc" });
    expect(facts?.head).toBeNull();
  });
});

describe("a hostile HEAD cannot fail the read", () => {
  it("a HEAD that names a ref with a NUL byte gives no sha, and the read still answers", async () => {
    fs.writeFileSync(path.join(checkout, ".git", "HEAD"), `ref: refs/heads/a${String.fromCharCode(0)}b\n`);
    const facts = await withRoot(checkout, (folder) => readCheckoutFacts(folder));
    expect(facts?.origin).toEqual({ owner: "1p-dev", repo: "arc-arc" });
    expect(facts?.head).toBeNull();
  });
});

describe("only a GitHub remote names the repository an item links to", () => {
  it.each([
    ["gitlab.com", "https://gitlab.com/example-org/private-repo.git"],
    ["another host over ssh", scpOrigin("example-org/private-repo.git", "git", "bitbucket.org")],
    ["a look-alike host", "https://github.com.evil.example/example-org/private-repo"],
    ["a host named in the user part", "https://github.com@evil.example/example-org/private-repo"], // pii-ok -- a git remote URL in a fixture, not an address
  ])("a checkout whose origin is on %s is not the record repository", async (_host, url) => {
    write(path.join(checkout, ".git", "config"), originConfig(url));
    expect(await withRoot(root, (folder) => findCheckout(folder, [ARC_ARC], root))).toBeNull();
  });

  it.each([
    ["https://GitHub.com/example-org/private-repo.git"],
    ["ssh://git@ssh.github.com:443/example-org/private-repo.git"], // pii-ok -- a git remote URL in a fixture, not an address
    [scpOrigin("example-org/private-repo.git")],
  ])("a checkout whose origin is %s is found", async (url) => {
    write(path.join(checkout, ".git", "config"), originConfig(url));
    const found = await withRoot(root, async (folder) => {
      const hit = await findCheckout(folder, [ARC_ARC], root);
      await hit?.folder.close();
      return hit?.path;
    });
    expect(found).toBe(checkout);
  });
});
