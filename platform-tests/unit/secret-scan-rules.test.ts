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

    const blockedDomain = ["person", "1p.dev"].join("@");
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

  it("still blocks unquoted secrets followed by code delimiters or with uppercase-digit segments", () => {
    const alnum = ["aB3dE6gH9j", "K2mN5pQ8sT"].join("");
    const base64 = ["c2VjcmV0X2", "tleV92YWx1ZQ=="].join("");
    const hex = ["9f8e7d6c5b4a", "3210fedcba98"].join("");
    const capsDigits = ["ABCD1234", "EFGH5678", "IJKL9012"].join("_");

    const cases: Array<{ label: string; ext: string; line: string }> = [
      { label: "object alnum comma", ext: "ts", line: ["const o = { apiKey: ", alnum, ", };\n"].join("") },
      { label: "object alnum semi", ext: "ts", line: ["const o = { secret: ", alnum, "; };\n"].join("") },
      { label: "object base64 comma", ext: "ts", line: ["const o = { privateKey: ", base64, ", };\n"].join("") },
      { label: "object hex comma", ext: "ts", line: ["const o = { secret: ", hex, ", };\n"].join("") },
      { label: "call arg alnum paren", ext: "ts", line: ["login(password=", alnum, ")\n"].join("") },
      { label: "shell export alnum semi", ext: "sh", line: ["export SECRET_TOKEN=", alnum, ";\n"].join("") },
      { label: "caps+digits underscores", ext: "env", line: ["CLIENT_SECRET=", capsDigits, "\n"].join("") },
    ];

    for (const c of cases) {
      const res = scanStaged(c.line, c.ext);
      expect(res.status, `${c.label}: ${res.out}`).toBe(1);
      expect(res.out, c.label).toContain("hardcoded secret assignment");
    }
  });

  it("catches secrets on lines longer than 5,000 characters, including built bundles and window boundaries", () => {
    const pad = (len: number) => "a".repeat(len);
    const awsKey = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
    const ghToken = ["ghp_", "1234567890", "abcdefghij", "KLMNOPQRST", "uvwxyz"].join("");
    const email = ["person", "1p.dev"].join("@");

    // 1. Secret past 5,000 chars in a tracked bundle path (runtime/assets/apps/chat-thread.js).
    const bundleRel = "runtime/assets/apps/chat-thread.js";
    fs.mkdirSync(path.join(repo, path.dirname(bundleRel)), { recursive: true });
    const bundleLine = `${pad(6000)};var k="${awsKey}";${pad(1500)}\n`;
    fs.writeFileSync(path.join(repo, bundleRel), bundleLine);
    git("add", bundleRel);
    try {
      const res = spawnSync(process.execPath, [SCRIPT], { cwd: repo, encoding: "utf8" });
      const out = `${res.stdout}${res.stderr}`;
      expect(res.status, out).toBe(1);
      expect(out).toContain("AWS access key id");
      expect(out).toContain("1 finding(s)");
    } finally {
      git("reset", "-q", "HEAD", "--", bundleRel);
      fs.rmSync(path.join(repo, bundleRel), { force: true });
    }

    // 2. Secret straddling the 4,096-character window boundary is caught once (not missed or duplicated).
    const boundaryLine = `${pad(4080)};"${ghToken}";${pad(2000)}\n`;
    const boundaryRes = scanStaged(boundaryLine, "js");
    expect(boundaryRes.status, boundaryRes.out).toBe(1);
    expect(boundaryRes.out).toContain("GitHub token");
    expect(boundaryRes.out).toContain("1 finding(s)");

    // 3. Secret inside the 256-character overlap region is deduplicated to a single finding.
    const overlapLine = `${pad(3900)};"${awsKey}";${pad(2000)}\n`;
    const overlapRes = scanStaged(overlapLine, "js");
    expect(overlapRes.status, overlapRes.out).toBe(1);
    expect(overlapRes.out).toContain("AWS access key id");
    expect(overlapRes.out).toContain("1 finding(s)");

    // 4. Email past 5,000 chars is caught, while secret-scan-ok pragma on a long line still suppresses.
    const emailLine = `${pad(5500)};"${email}";${pad(500)}\n`;
    const emailRes = scanStaged(emailLine, "js");
    expect(emailRes.status, emailRes.out).toBe(1);
    expect(emailRes.out).toContain("email address (PII)");

    const pragmaLine = `${pad(5500)};"${awsKey}"; // secret-scan-ok\n`;
    const pragmaRes = scanStaged(pragmaLine, "js");
    expect(pragmaRes.status, pragmaRes.out).toBe(0);

    // 5. Minified JS code expressions and hyphenated identifiers on long lines do not false-positive,
    //    while a real OpenAI key on a long line is still caught.
    const minifiedClean = `${pad(5500)};var o={password:!0,range:!0,search:!0,accessKey:xt,action:null};var id="erilog-sk-prompt-state-selector";\n`;
    const minifiedRes = scanStaged(minifiedClean, "js");
    expect(minifiedRes.status, minifiedRes.out).toBe(0);

    const openaiKey = ["sk-", "proj-", "AbCdEfGhIjKlMnOpQrStUvWxYz123456"].join("");
    const openaiLongLine = `${pad(5500)};var k="${openaiKey}";\n`;
    const openaiRes = scanStaged(openaiLongLine, "js");
    expect(openaiRes.status, openaiRes.out).toBe(1);
    expect(openaiRes.out).toContain("OpenAI API key");

    // 6. Unquoted passwords/tokens with punctuation (`,`, `;`, `(`, `)`, `}`, `!`) in `.env` and `.yaml`
    //    must still fail (no regression vs base), even without `#` or extra symbols.
    const bangPw = ["Xk9!", "pQ4#mZ2", "@rT8vN"].join("");
    const semiPw = ["hT7;", "Lm9nK4", "xQ2pR8vW"].join("");
    const commaPw = ["Xk9mQ2,", "vL7pR4tZ8", "wN3sB6"].join("");
    const summerPw = ["Summer(", "9xQ2vL7pR4", "tZ8wN3s)"].join("");
    const bracePw = ["a8Kd}", "Zq9Lm4Pq8", "Rt6Vw2Zx"].join("");
    const parenTok = ["Qw8(", "eR3)vN6", "#tY5mK"].join("");
    for (const [label, ext, line] of [
      ["env bang password", "env", ["DB_PASSWORD=", bangPw, "\n"].join("")],
      ["yaml semicolon password", "yaml", ["password: ", semiPw, "\n"].join("")],
      ["env semicolon password", "env", ["DB_PASSWORD=", semiPw, "\n"].join("")],
      ["env comma password", "env", ["DB_PASSWORD=", commaPw, "\n"].join("")],
      ["yaml comma password", "yaml", ["password: ", commaPw, "\n"].join("")],
      ["env summer paren password", "env", ["DB_PASSWORD=", summerPw, "\n"].join("")],
      ["yaml summer paren password", "yaml", ["password: ", summerPw, "\n"].join("")],
      ["env brace password", "env", ["DB_PASSWORD=", bracePw, "\n"].join("")],
      ["yaml brace password", "yaml", ["password: ", bracePw, "\n"].join("")],
      ["env paren token", "env", ["API_TOKEN=", parenTok, "\n"].join("")],
    ] as const) {
      const res = scanStaged(line, ext);
      expect(res.status, `${label}: ${res.out}`).toBe(1);
      expect(res.out, label).toContain("hardcoded secret assignment");
    }

    // 7. A ~900-char JWT crossing the 4,096-char window boundary (starting at ~3,800) must still be caught.
    const jwtHeader = ["eyJ", "hbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9"].join("");
    const jwtPayload = ["eyJ", "sub_".repeat(190), "end"].join("");
    const jwtSig = "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c".repeat(3);
    const longJwt = `${jwtHeader}.${jwtPayload}.${jwtSig}`;
    expect(longJwt.length).toBeGreaterThan(850);
    const jwtLine = `${pad(3800)};var t="${longJwt}";${pad(500)}\n`;
    const jwtRes = scanStaged(jwtLine, "js");
    expect(jwtRes.status, jwtRes.out).toBe(1);
    expect(jwtRes.out).toContain("JSON web token");
    expect(jwtRes.out).toContain("1 finding(s)");
  });

  it("clears the three main false-positive lines via inline secret-scan-ok without weakening the scanner", () => {
    const repoRoot = path.resolve(__dirname, "..", "..");
    const targets: ReadonlyArray<{ rel: string; needle: string; original: string }> = [
      {
        rel: "runtime/src/backup/backup-restore-access.test.ts",
        needle: ["serveToken", ': "stored-token"'].join(""),
        original: ["      serveToken", ': "stored-token",'].join(""),
      },
      {
        rel: "runtime/src/gateway/player-one-http/handler.ts",
        needle: ["isPlatformToken", ": Boolean(d?.platformSignIn)"].join(""),
        original: ["map[id] = { isPlatformToken", ": Boolean(d?.platformSignIn) };"].join(""),
      },
      {
        rel: "runtime/src/gateway/player-one-http/handler.ts",
        needle: ["isPlatformToken", ": entry.isPlatformToken"].join(""),
        original: ["matched = { isPlatformToken", ": entry.isPlatformToken };"].join(""),
      },
    ];
    const emptyConfig = path.join(repo, ".empty-secret-scan.json");
    fs.writeFileSync(emptyConfig, "{}\n");
    try {
      const scanWithEmpty = (text: string) => {
        const stagedFile = `main-line-${++fileSeq}.ts`;
        fs.writeFileSync(path.join(repo, stagedFile), `${text}\n`);
        git("add", stagedFile);
        try {
          const result = spawnSync(process.execPath, [SCRIPT, "--staged", "--config", emptyConfig], {
            cwd: repo,
            encoding: "utf8",
          });
          return { status: result.status, out: `${result.stdout}${result.stderr}` };
        } finally {
          git("reset", "-q", "HEAD", "--", stagedFile);
          fs.rmSync(path.join(repo, stagedFile), { force: true });
        }
      };

      for (const { rel, needle, original } of targets) {
        const line = fs
          .readFileSync(path.join(repoRoot, rel), "utf8")
          .split("\n")
          .find((entry) => entry.includes(needle));
        expect(line, `missing line containing ${needle} in ${rel}`).toBeDefined();
        if (!line) {
          throw new Error(`missing line containing ${needle} in ${rel}`);
        }
        expect(line, `expected inline secret-scan-ok on ${rel}`).toMatch(/secret-scan-ok/i);

        const annotated = scanWithEmpty(line);
        expect(annotated.status, `${rel} (${needle}): ${annotated.out}`).toBe(0);

        const unannotated = scanWithEmpty(original);
        expect(unannotated.status, `scanner must still catch ${rel} without pragma`).toBe(1);
        expect(unannotated.out).toContain("hardcoded secret assignment");
      }
    } finally {
      fs.rmSync(emptyConfig, { force: true });
    }
  });
});
