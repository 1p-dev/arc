/**
 * `scripts/secret-scan.mjs` staged-diff rules for `generic-secret` and
 * `allowedEmailDomains`.
 *
 * Bare TypeScript types and constant identifiers (e.g.
 * `credential: AuthProfileCredential):`, `token: MANAGEMENT_KEY,`) and RFC 2606
 * `example.test` addresses must pass, while real quoted secrets, unquoted
 * high-entropy values, and real email domains must still fail.
 *
 * Secret-like fixtures are assembled at run time so this test file never trips
 * the pre-commit hook itself.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(__dirname, "..", "..", "scripts", "secret-scan.mjs");

let repo: string;
let fileSeq = 0;

function git(...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Secret Scan Test",
      "-c",
      "user.email=scan@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd: repo, encoding: "utf8" },
  ).trim();
}

function scanStaged(content: string, ext = "ts") {
  const file = `case-${++fileSeq}.${ext}`;
  fs.writeFileSync(path.join(repo, file), content);
  git("add", file);
  try {
    const result = spawnSync(process.execPath, [SCRIPT], { cwd: repo, encoding: "utf8" });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  } finally {
    git("reset", "-q", "HEAD", "--", file);
    fs.rmSync(path.join(repo, file), { force: true });
  }
}

beforeAll(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "secret-scan-rules-"));
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "init.txt"), "base\n");
  git("add", "init.txt");
  git("commit", "-q", "-m", "base");
});

afterAll(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe("secret-scan generic-secret and allowedEmailDomains", () => {
  it("allows bare TypeScript types, constant identifiers, and trailing code punctuation", () => {
    const lines = [
      "export function inspect(credential: AuthProfileCredential): void {}",
      "export function wrap(credential: AuthProfileCredential) {}",
      "type Config = { credential: AuthProfileCredential; token: MANAGEMENT_KEY };",
      "const opts = { token: MANAGEMENT_KEY, credential: AuthProfileCredential };",
      "const ref: AuthProfileCredential = existing;",
      "const bareType = { credential: AuthProfileCredential };",
      "const bareConst = { token: MANAGEMENT_KEY };",
      "const fnCall = { token: getAccessToken(), secret: params.clientSecret, };",
    ].join("\n");
    const { status, out } = scanStaged(`${lines}\n`);
    expect(status, out).toBe(0);
  });

  it("allows RFC 2606 example.test emails and subdomains, while still blocking real domains", () => {
    const allowed = [
      `const a = "${["person", "example.test"].join("@")}";`,
      `const b = "${["ops", "mail.example.test"].join("@")}";`,
    ].join("\n");
    const pass = scanStaged(`${allowed}\n`);
    expect(pass.status, pass.out).toBe(0);

    const blockedDomain = `${["person", "1p.dev"].join("@")}`;
    const fail = scanStaged(`const c = "${blockedDomain}";\n`);
    expect(fail.status).toBe(1);
    expect(fail.out).toContain("email address (PII)");
  });

  it("still blocks quoted secret assignments", () => {
    const skValue = ["sk", "7a9c2e4f6b8d0a1c"].join("-");
    const skResult = scanStaged(`const token = "${skValue}";\n`);
    expect(skResult.status).toBe(1);
    expect(skResult.out).toContain("hardcoded secret assignment");

    const pwValue = ["hunter2", "xyz9876"].join("");
    const pwResult = scanStaged(`const cfg = { password: '${pwValue}' };\n`);
    expect(pwResult.status).toBe(1);
    expect(pwResult.out).toContain("hardcoded secret assignment");
  });

  it("still blocks unquoted 40-character high-entropy values", () => {
    const lowerStart = ["aB3dE6gH9j", "K2mN5pQ8sT", "1vW4yZ7cF0", "iL3oR6uX9a"].join("");
    expect(lowerStart).toHaveLength(40);
    const r1 = scanStaged(["token = ", lowerStart, "\n"].join(""), "env");
    expect(r1.status).toBe(1);
    expect(r1.out).toContain("hardcoded secret assignment");

    const upperStart = ["A9fK2mP7qR", "4vW1xZ8cB5", "nM0jL3hG6t", "Y2uI9oP4eR"].join("");
    expect(upperStart).toHaveLength(40);
    const r2 = scanStaged(["api_key=", upperStart, "\n"].join(""), "env");
    expect(r2.status).toBe(1);
    expect(r2.out).toContain("hardcoded secret assignment");
  });
});
