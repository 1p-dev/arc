import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { originUrlOfConfig, readHead, remoteOwnerRepo, shaInPackedRefs } from "./git-facts.js";
import { makeCheckout, scpOrigin, tempDir, timed, withRoot, write } from "./records.test-helpers.js";

const EXAMPLE_REPO = { owner: "example-org", repo: "arc-records", branch: "main" };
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
  checkout = makeCheckout(path.join(root, "x"), { url: scpOrigin("example-org/arc-records.git"), files: {} });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const originConfig = (url: string) => `[remote "origin"]\n\turl = ${url}\n`;

describe("a hostile .git/config cannot stall the checkout search", () => {
  it("a 200,000-slash origin in the config is refused, and the search answers in under 100 ms", async () => {
    write(path.join(checkout, ".git", "config"), originConfig(`https://github.com/a${"/".repeat(200_000)}b`));
    const { value, ms } = await timed(() => withRoot(root, (folder) => findCheckout(folder, [EXAMPLE_REPO], root)));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(100);
  });

  it("a 60,000-slash origin that fits the config cap is refused by the URL cap, in under 100 ms", async () => {
    const config = originConfig(`https://github.com/a${"/".repeat(60_000)}b`);
    expect(config.length).toBeLessThan(64 * 1024);
    write(path.join(checkout, ".git", "config"), config);
    const { value, ms } = await timed(() => withRoot(root, (folder) => findCheckout(folder, [EXAMPLE_REPO], root)));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(100);
  });

  it("remoteOwnerRepo refuses a URL past 2,048 characters, and trims slashes in linear time", async () => {
    const hostile = `https://github.com/1p-dev${"/".repeat(50_000)}example-plan-repo`;
    const { value, ms } = await timed(() => remoteOwnerRepo(hostile));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(100);
    // A URL of ordinary length still reads, trailing and leading slashes trimmed.
    expect(remoteOwnerRepo("https://github.com//example-org/arc-records///")).toEqual({
      owner: "example-org",
      repo: "arc-records",
    });
  });

  it("a config past 64 KiB is not read, so its checkout is not a checkout", async () => {
    const padding = "# pad\n".repeat(12_000);
    write(path.join(checkout, ".git", "config"), `${originConfig(scpOrigin("example-org/arc-records.git"))}${padding}`);
    expect(fs.statSync(path.join(checkout, ".git", "config")).size).toBeGreaterThan(64 * 1024);
    expect(await withRoot(checkout, (folder) => readCheckoutFacts(folder))).toBeNull();
  });

  it("a HEAD past 1 KiB gives no sha", async () => {
    fs.writeFileSync(path.join(checkout, ".git", "HEAD"), `ref: refs/heads/main\n${" ".repeat(2_000)}`);
    const facts = await withRoot(checkout, (folder) => readCheckoutFacts(folder));
    expect(facts?.origin).toEqual({ owner: "example-org", repo: "arc-records" });
    expect(facts?.head).toBeNull();
  });
});

describe("a hostile HEAD cannot fail the read", () => {
  it("a HEAD that names a ref with a NUL byte gives no sha, and the read still answers", async () => {
    fs.writeFileSync(path.join(checkout, ".git", "HEAD"), `ref: refs/heads/a${String.fromCharCode(0)}b\n`);
    const facts = await withRoot(checkout, (folder) => readCheckoutFacts(folder));
    expect(facts?.origin).toEqual({ owner: "example-org", repo: "arc-records" });
    expect(facts?.head).toBeNull();
  });
});

describe("only a GitHub remote names the repository an item links to", () => {
  it.each([
    ["gitlab.com", "https://gitlab.com/example-org/arc-records.git"],
    ["another host over ssh", scpOrigin("example-org/arc-records.git", "git", "bitbucket.org")],
    ["a look-alike host", "https://github.com.evil.example/example-org/arc-records"],
    ["a host named in the user part", "https://github.com@evil.example/example-org/arc-records"], // pii-ok -- a git remote URL in a fixture, not an address
  ])("a checkout whose origin is on %s is not the record repository", async (_host, url) => {
    write(path.join(checkout, ".git", "config"), originConfig(url));
    expect(await withRoot(root, (folder) => findCheckout(folder, [EXAMPLE_REPO], root))).toBeNull();
  });

  it.each([
    ["https://GitHub.com/example-org/arc-records.git"],
    ["ssh://git@ssh.github.com:443/example-org/arc-records.git"], // pii-ok -- a git remote URL in a fixture, not an address
    [scpOrigin("example-org/arc-records.git")],
  ])("a checkout whose origin is %s is found", async (url) => {
    write(path.join(checkout, ".git", "config"), originConfig(url));
    const found = await withRoot(root, async (folder) => {
      const hit = await findCheckout(folder, [EXAMPLE_REPO], root);
      await hit?.folder.close();
      return hit?.path;
    });
    expect(found).toBe(checkout);
  });
});

describe("no line of an agent-written git file is matched by a pattern that backtracks", () => {
  // `url =`, a long run of the character a pattern would backtrack over, then a character that stops `.` (a lone
  // CR, or U+2028 / U+2029) so that the line never matches: the shape that made `/^url\s*=\s*(.+)$/` quadratic.
  const stops = [
    ["a lone carriage return", "\r"],
    ["a line separator", "\u2028"],
    ["a paragraph separator", "\u2029"],
  ] as const;

  it.each(stops)("a url line padded with 60,000 spaces and %s is read in under 100 ms", async (_what, stop) => {
    const text = `[remote "origin"]\n\turl =${" ".repeat(60_000)}x${stop}y\n`;
    expect(text.length).toBeLessThan(64 * 1024);
    const { value, ms } = await timed(() => originUrlOfConfig(text));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(100);
  });

  it.each(stops)("the same line reaches the search as %s and costs it under 100 ms", async (_what, stop) => {
    write(path.join(checkout, ".git", "config"), `[remote "origin"]\n\turl =${" ".repeat(60_000)}x${stop}y\n`);
    const { value, ms } = await timed(() => withRoot(root, (folder) => findCheckout(folder, [EXAMPLE_REPO], root)));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(100);
  });

  it("a section header padded with 60,000 spaces is read in under 100 ms and is not the origin", async () => {
    const text = `[${" ".repeat(60_000)}remote "origin"${" ".repeat(1_000)}x]\n\turl = https://github.com/a/b\n`;
    const { value, ms } = await timed(() => originUrlOfConfig(text));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(100);
  });

  it("a url value of 60,000 equals signs and quotes is read in under 100 ms", async () => {
    const text = `[remote "origin"]\n\turl = "${'="'.repeat(30_000)}\r\n`;
    const { ms } = await timed(() => originUrlOfConfig(text));
    expect(ms).toBeLessThan(100);
  });

  it("a packed-refs line of 900,000 spaces is read in under 100 ms", async () => {
    const text = `${"b".repeat(40)}${" ".repeat(900_000)}x\n${"c".repeat(40)} refs/heads/main\n`;
    const { value, ms } = await timed(() => shaInPackedRefs(text, "refs/heads/main"));
    expect(value).toBe("c".repeat(40));
    expect(ms).toBeLessThan(100);
  });

  it("a HEAD line of 1,000 spaces after ref: is read in under 100 ms", async () => {
    const { value, ms } = await timed(() => readHead(`ref:${" ".repeat(1_000)}x\r`));
    expect(value).toBeNull();
    expect(ms).toBeLessThan(100);
  });
});

describe("the config reader answers what it did before, for every ordinary config", () => {
  const origin = "https://github.com/example-org/arc-records.git";
  it.each([
    ["no spaces around the equals sign", `[remote "origin"]\nurl=${origin}\n`, origin],
    ["tabs", `[remote "origin"]\n\turl\t=\t${origin}\n`, origin],
    ["a quoted value", `[remote "origin"]\n\turl = "${origin}"\n`, origin],
    ["windows line ends", `[remote "origin"]\r\n\turl = ${origin}\r\n`, origin],
    ["a spaced section header", `[ remote  "origin" ]\n\turl = ${origin}\n`, origin],
    [
      "a later section",
      `[core]\n\tbare = false\n[remote "origin"]\n\tfetch = +refs/*:refs/*\n\turl = ${origin}\n`,
      origin,
    ],
    ["a url equal sign in the value", `[remote "origin"]\n\turl = ${origin}?a=b\n`, `${origin}?a=b`],
    ["an empty url", `[remote "origin"]\n\turl =\n`, null],
    ["a key that only starts with url", `[remote "origin"]\n\turls = ${origin}\n`, null],
    ["a url in another section", `[remote "upstream"]\n\turl = ${origin}\n`, null],
    ["a url before the section", `url = ${origin}\n[remote "origin"]\n`, null],
    ["a comment after the header", `[remote "origin"] ; note\n\turl = ${origin}\n`, null],
    ["a url line that is a comment", `[remote "origin"]\n\t# url = ${origin}\n`, null],
  ])("%s", (_what, text, expected) => {
    expect(originUrlOfConfig(text)).toBe(expected);
  });

  it("skips a url line of more than 2,100 characters and reads the next", () => {
    const text = `[remote "origin"]\n\turl = https://github.com/${"a".repeat(3_000)}/x\n\turl = ${origin}\n`;
    expect(originUrlOfConfig(text)).toBe(origin);
  });

  it("a long header line ends the origin section", () => {
    const text = `[remote "origin"]\n[remote "${"x".repeat(3_000)}"]\n\turl = ${origin}\n`;
    expect(originUrlOfConfig(text)).toBeNull();
  });
});

describe("a ref's folder names are bounded before the walk opens them", () => {
  it("refuses a ref segment of more than 255 bytes, and takes one of 255", () => {
    expect(readHead(`ref: refs/heads/${"a".repeat(256)}\n`)).toBeNull();
    expect(readHead(`ref: refs/heads/${"a".repeat(255)}\n`)).toEqual({ ref: `refs/heads/${"a".repeat(255)}` });
    // 128 two-byte characters are 256 bytes.
    expect(readHead(`ref: refs/heads/${"\u00e9".repeat(128)}\n`)).toBeNull();
  });

  it("a HEAD naming a 300-character ref gives no sha, and the read still answers", async () => {
    fs.writeFileSync(path.join(checkout, ".git", "HEAD"), `ref: refs/heads/${"a".repeat(300)}\n`);
    const facts = await withRoot(checkout, (folder) => readCheckoutFacts(folder));
    expect(facts?.origin).toEqual({ owner: "example-org", repo: "arc-records" });
    expect(facts?.head).toBeNull();
  });
});
