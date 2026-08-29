import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { mutateConfigFile } from "easy/plugin-sdk/easy-config";
import { loadToolConfigCache } from "easy/plugin-sdk/easy-tool-registry";
import { ensureCoreAgents } from "../../plugin/src/agent-provision.js";

/**
 * CHUNK 13 PIN -- what a SECOND boot does to `openclaw.json`.
 *
 * verify-09 caught the hydration rewriting the live config twice in one boot on
 * mai (deploy #9: `sha256 908d299a -> fd12e02d` at 04:39:57 and `-> a93e904e` at
 * 04:39:58), each write immediately after
 * `[plugins] agent-provision: restored Engram's canonical system configuration`.
 * A reconciler that converges writes at most once, and only when the content
 * differs. Before that can be fixed the current behaviour has to be on record,
 * because "it stopped writing" is only a fix if it was writing before.
 *
 * So this file measures the boot sweep the way the box does: run it once on a
 * fresh state dir (the provisioning pass), then run it AGAIN over its own
 * output and compare bytes and mtime. `mutateConfigFile` has no diff check --
 * a mutator that returns anything but SKIP_WRITE writes -- so a `configChanged`
 * flag that cannot go false is a write on every boot for ever.
 *
 * Every assertion here is CHARACTERISATION, not a wish: the numbers are what
 * the code does today at the commit this pin lands on. The tighten commit that
 * follows changes them deliberately, in its own commit, with this file updated
 * in the same change so the difference is visible in one diff.
 */

let stateDir: string;
let configPath: string;
const savedEnv = new Map<string, string | undefined>();

interface Snapshot {
  bytes: string;
  mtimeMs: number;
}

/** Backdated so a rewrite of byte-identical content still moves the mtime. */
const FIXED_MTIME = new Date("2026-01-01T00:00:00.000Z");

function snapshot(): Snapshot {
  return {
    bytes: fs.readFileSync(configPath, "utf-8"),
    mtimeMs: fs.statSync(configPath).mtimeMs,
  };
}

function backdate(): Snapshot {
  fs.utimesSync(configPath, FIXED_MTIME, FIXED_MTIME);
  return snapshot();
}

function makeLogger() {
  const lines: string[] = [];
  return {
    lines,
    info: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(m),
  };
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lane13-boot-idem-"));
  configPath = path.join(stateDir, "openclaw.json");
  for (const key of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.HOME = stateDir;
  process.env.USERPROFILE = stateDir;
  fs.writeFileSync(configPath, `${JSON.stringify({ agents: { list: [] } }, null, 2)}\n`, "utf-8");
  loadToolConfigCache();
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("ensureCoreAgents over a state dir it has already provisioned", () => {
  it("provisions the core agents on the first pass", async () => {
    const log = makeLogger();
    await ensureCoreAgents(log);
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    const ids = (config.agents?.list ?? []).map((a: { id: string }) => a.id).sort();
    // The provisioning view is `BUILTIN_PROFILES` filtered to rows carrying an
    // avatarAsset; `main` is EasyClaw's own default slot and is absent by design.
    expect(ids).toContain("coordinator");
    expect(ids).toContain("passthrough");
    expect(ids).toContain("engram");
    expect(ids).not.toContain("main");
    expect(log.lines.join("\n")).toContain("agent-provision: updated openclaw.json with core agents");
  });

  it("gives the passthrough agent a deny-all policy and no ordinary bootstrap files", async () => {
    await ensureCoreAgents(makeLogger());
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    const passthrough = (config.agents?.list ?? []).find(
      (a: { id: string }) => a.id === "passthrough",
    );
    expect(passthrough?.tools?.deny).toEqual(["*"]);
  });

  it("keeps Engram on the minimal canonical entry shape", async () => {
    await ensureCoreAgents(makeLogger());
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    const engram = (config.agents?.list ?? []).find((a: { id: string }) => a.id === "engram");
    expect(engram).toBeDefined();
    expect(Object.keys(engram).sort()).toEqual(
      ["agentDir", "id", "identity", "name", "skills", "tools", "workspace"],
    );
    expect(engram.skills).toEqual([]);
  });

  it("RECORDS whether a second pass rewrites the config, and whether it re-logs the Engram line", async () => {
    await ensureCoreAgents(makeLogger());
    const before = backdate();

    const second = makeLogger();
    await ensureCoreAgents(second);
    const after = snapshot();

    // The two facts verify-09 measured on mai, measured here instead of read
    // off a journal. Both are recorded as they are TODAY; the tighten commit
    // flips them and says so.
    const rewrote = after.mtimeMs !== before.mtimeMs;
    const relogged = second.lines.some((line) =>
      line.includes("restored Engram's canonical system configuration"),
    );
    expect({ rewrote, relogged, contentChanged: after.bytes !== before.bytes }).toEqual({
      rewrote: false,
      relogged: false,
      contentChanged: false,
    });
  });

  it("RECORDS the same for a THIRD pass, so a two-pass fixed point is not mistaken for convergence", async () => {
    await ensureCoreAgents(makeLogger());
    await ensureCoreAgents(makeLogger());
    const before = backdate();
    await ensureCoreAgents(makeLogger());
    const after = snapshot();
    expect({
      rewrote: after.mtimeMs !== before.mtimeMs,
      contentChanged: after.bytes !== before.bytes,
    }).toEqual({ rewrote: false, contentChanged: false });
  });

  it("RECORDS what an Engram entry carrying an extra ALLOWED key does to every later boot", async () => {
    // The shape verify-09's mai config is most likely in. `emoji` is a valid
    // agent key (it survives the ALLOWED_AGENT_KEYS strip) but is NOT one of
    // the seven keys `canonicaliseEngramAgentEntry` keeps, so canonicalisation
    // deletes it from the in-memory copy and reports a change -- while the
    // write-back copies only `tools` and `identity` onto the fresh config, so
    // the key survives on disk. If that is the loop, every boot from here logs
    // the Engram line and rewrites the file, for ever.
    await ensureCoreAgents(makeLogger());
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    const engram = config.agents.list.find((a: { id: string }) => a.id === "engram");
    expect(engram).toBeDefined();
    engram.emoji = "\u{1F9E0}";
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");

    const first = makeLogger();
    await ensureCoreAgents(first);
    const before = backdate();
    const second = makeLogger();
    await ensureCoreAgents(second);
    const after = snapshot();

    expect({
      firstRelogged: first.lines.some((l) => l.includes("restored Engram's canonical")),
      secondRelogged: second.lines.some((l) => l.includes("restored Engram's canonical")),
      secondRewrote: after.mtimeMs !== before.mtimeMs,
      emojiStillOnDisk: JSON.parse(after.bytes).agents.list.some(
        (a: { id: string; emoji?: string }) => a.id === "engram" && a.emoji !== undefined,
      ),
    }).toEqual({
      firstRelogged: true,
      secondRelogged: true,
      secondRewrote: true,
      emojiStillOnDisk: true,
    });
  });

  it("RECORDS what an ORDINARY agent carrying an unknown key does to every later boot", async () => {
    // The same shape one level up. The sweep strips keys outside
    // ALLOWED_AGENT_KEYS "to prevent .strict() validation failures", sets
    // configChanged, and logs the strip -- but the write-back copies only
    // `tools` and `identity`, so the key survives on disk exactly as Engram's
    // does. `notAKey` is not in the agent schema, which is the whole point:
    // this is the leak the strip exists to clean, arriving through
    // site_admin update_agent or another unguarded writer.
    await ensureCoreAgents(makeLogger());
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    config.agents.list.push({
      id: "ada",
      name: "Ada",
      workspace: path.join(stateDir, "workspaces", "ada"),
      notAKey: "left behind by an unguarded writer",
    });
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");

    const first = makeLogger();
    await ensureCoreAgents(first);
    const before = backdate();
    const second = makeLogger();
    await ensureCoreAgents(second);
    const after = snapshot();

    expect({
      firstStripped: first.lines.some((l) => l.includes("stripped unknown key 'notAKey'")),
      secondStripped: second.lines.some((l) => l.includes("stripped unknown key 'notAKey'")),
      secondRewrote: after.mtimeMs !== before.mtimeMs,
      keyStillOnDisk: JSON.parse(after.bytes).agents.list.some(
        (a: { id: string; notAKey?: string }) => a.id === "ada" && a.notAKey !== undefined,
      ),
      // The write is attempted -- `configChanged` is set by the strip -- and
      // then REFUSED, because the key the strip removed from the stale
      // snapshot is still on the fresh config the schema validates.
      writeFailed: second.lines.some((l) =>
        l.includes("agent-provision: failed to write openclaw.json"),
      ),
      wroteSuccessfully: second.lines.some((l) =>
        l.includes("agent-provision: updated openclaw.json with core agents"),
      ),
    }).toEqual({
      firstStripped: true,
      secondStripped: true,
      secondRewrote: false,
      keyStillOnDisk: true,
      writeFailed: true,
      wroteSuccessfully: false,
    });
  });

  it("CONTROL: the same comparison notices a real write to this fixture", async () => {
    // Without this, every assertion above could pass on a fixture the config
    // schema refuses, where no writer could have written anything and the
    // absence of a write says nothing. (R2, 57b8ece13.)
    await ensureCoreAgents(makeLogger());
    const before = backdate();
    await mutateConfigFile((config: Record<string, unknown>) => {
      const agents = config.agents as { list: Array<Record<string, unknown>> };
      agents.list.push({ id: "lane13-control", name: "Control" });
      return true;
    });
    const after = snapshot();
    expect(after.mtimeMs).not.toBe(before.mtimeMs);
    expect(after.bytes).not.toBe(before.bytes);
    expect(JSON.parse(after.bytes).agents.list.some((a: { id: string }) => a.id === "lane13-control"))
      .toBe(true);
  });
});
