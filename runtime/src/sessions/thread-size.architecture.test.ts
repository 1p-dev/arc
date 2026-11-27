// The guard that keeps this plan from unravelling.
//
// The 2026-08-04 incidents were not caused by a bad formula. They were caused
// by several places each computing thread size their own way, so a decision
// landed on whichever answer happened to be stale or model-inappropriate. A
// convention cannot hold that line -- the next person to need a token count
// will reach for the nearest function. So this is a test.
//
// The rule: reading the raw projection is fine for DISPLAY and for ORDERING,
// where being wrong costs a retry. It is not fine for ADMISSION, which must go
// through resolveThreadSize so a measurement cannot be used against a model
// that counts tokens differently.
//
// Adding a file here is a decision, not a formality. Before you do, check that
// the new caller really is display or ordering. If it can refuse anything, it
// belongs on resolveThreadSize instead.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * Files permitted to read the raw projection, each for a stated reason.
 * Anything not listed must consume resolveThreadSize.
 */
const RAW_PROJECTION_ALLOWLIST = new Map<string, string>([
  ["config/sessions/types.ts", "defines the projection and the resolveThreadSize bridge"],
  [
    "agents/model-fallback-compaction.ts",
    "fallback ORDERING and compaction budgeting; ordering may estimate, and it cannot refuse",
  ],
  ["auto-reply/reply/session.ts", "display and logging of the current occupancy"],
  [
    "gateway/server-methods/chat-mutations.ts",
    "derives the conservative post-mutation bound, which is not an admission decision",
  ],
  ["gateway/server-methods/sessions.ts", "reports occupancy on the session surface"],
  [
    "agents/tools/sessions/session-recovery.ts",
    "writes display-only lastTurnPromptTokens into the chat catalogue on adopt (same occupancy display write as gateway/server-methods/sessions.ts; never used for admission)",
  ],
]);

/** The admission entry point, which must be the only refusal path. */
const ADMISSION_MODULE = "sessions/model-fit-check.ts";

function listSourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules" || name === "test-helpers") {
        continue;
      }
      listSourceFiles(full, out);
      continue;
    }
    if (!name.endsWith(".ts") || name.includes(".test.")) {
      continue;
    }
    out.push(full);
  }
  return out;
}

function repoRelative(file: string): string {
  return relative(SRC_ROOT, file).split(sep).join("/");
}

describe("thread-size accounting stays centralized", () => {
  const files = listSourceFiles(SRC_ROOT);

  it("finds the source tree", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it("keeps raw projection reads inside the allowlist", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const rel = repoRelative(file);
      if (RAW_PROJECTION_ALLOWLIST.has(rel)) {
        continue;
      }
      if (readFileSync(file, "utf8").includes("resolveSessionProjectedInputTokens")) {
        offenders.push(rel);
      }
    }
    expect(
      offenders,
      "These files compute thread size directly. If the caller can REFUSE anything it must " +
        "use resolveThreadSize (src/sessions/thread-size.ts) instead; if it is display or " +
        "ordering only, add it to RAW_PROJECTION_ALLOWLIST with the reason.",
    ).toEqual([]);
  });

  it("keeps the allowlist honest", () => {
    // A stale allowlist is worse than none: it reads as sanctioned when the
    // caller has actually moved on.
    const stale: string[] = [];
    for (const [rel, reason] of RAW_PROJECTION_ALLOWLIST) {
      const full = join(SRC_ROOT, rel);
      let body: string;
      try {
        body = readFileSync(full, "utf8");
      } catch {
        stale.push(`${rel} (missing)`);
        continue;
      }
      if (!body.includes("resolveSessionProjectedInputTokens")) {
        stale.push(`${rel} (no longer reads it: ${reason})`);
      }
    }
    expect(stale, "Remove these from RAW_PROJECTION_ALLOWLIST.").toEqual([]);
  });

  it("routes admission through resolveThreadSize, not the raw projection", () => {
    const body = readFileSync(join(SRC_ROOT, ADMISSION_MODULE), "utf8");
    expect(body).toContain("resolveThreadSize");
    expect(body).toContain("admissionTokens");
    // A refusal must never be computed from the unvalidated number.
    expect(body).not.toContain("resolveSessionProjectedInputTokens");
  });
});
