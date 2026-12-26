import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The seam died with the flip; the spy targets the module the subject imports.
import * as configModule from "../../runtime/src/config/mutate.js";
import { SKIP_WRITE, mutateConfigFile } from "../../runtime/src/config/mutate.js";
import { loadToolConfigCache, TOOL_CONFIG_VERSION } from "../../runtime/src/agents/tools/registry/agent-tool-config.js";
// Through the canon, never a literal: the fixture's workspaces live wherever
// `resolvePlayerOneConfigHome` puts them, and hardcoding `<state>/workspaces` here
// would pass on one layout and silently skip on another.
import { playerOneWorkspaceDir } from "../../runtime/src/canon/paths.js";
import { agentFilePath, writeAgentEntryFileIfChanged } from "../../runtime/src/config/agent-files.js";
import { ensureCoreAgents } from "../../runtime/src/agents/registry/provision.js";
import { findA2aSharedAvatar } from "../../runtime/src/a2a/profile/avatar-store.js";
import { resolveAvatarAssetsDir } from "../../runtime/src/canon/avatar-assets.js";
import {
  agentCardPictureDigestOf,
  readAgentCardName,
} from "../../runtime/src/flowdown/runtime/agent-card-names.js";
import { readHarnessPictureSource } from "../../runtime/src/agents/agent-harness/picture.js";
import { SEEDED_HARNESS_AGENTS } from "../../runtime/src/agents/agent-harness/seeded.js";
import { setContactAvatarByOperator } from "../../runtime/src/flowdown/runtime/contact-avatar.js";
import { contactAvatarKey } from "../../runtime/src/flowdown/runtime/contact-avatar-key.js";
import { clearAgentCardAvatarRef, getContact, updateContact } from "../../runtime/src/flowdown/runtime/contacts.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { getGroupTemplate } from "../../runtime/src/agents/tools/policy/agent-groups.js";
import { DEPRECATED_FORCE_LOADED_SKILLS } from "../../runtime/src/agents/prompt-config/config.js";



/** The real implementation, captured before any spy replaces the export. */
const actualMutateConfigFile = mutateConfigFile;

/**
 * CHUNK 13 PIN -- what a SECOND boot does to `1p.json`.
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
  configPath = path.join(stateDir, "1p.json");
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.HOME = stateDir;
  process.env.USERPROFILE = stateDir;
  fs.writeFileSync(configPath, `${JSON.stringify({ agents: { list: [] } }, null, 2)}\n`, "utf-8");
  loadToolConfigCache();
  // Each agent's name, emoji and picture are on its contact card: a fresh
  // store per case, so no card outlives the state dir its picture is in.
  setOrchestrationDbPathForTests(":memory:");
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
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
    expect(ids).toContain("coordinator");
    expect(ids).toContain("passthrough");
    expect(ids).toContain("engram");
    expect(log.lines.join("\n")).toContain("agent-provision: updated 1p.json with core agents");
  });

  it("registers `main` as the default when nothing was registered, so it does not stop existing", async () => {
    await ensureCoreAgents(makeLogger());
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    const defaults = config.agents.list.filter((a: { default?: boolean }) => a.default);
    expect(defaults.map((a: { id: string }) => a.id)).toEqual(["main"]);
  });

  const listed = () => JSON.parse(fs.readFileSync(configPath, "utf-8")).agents.list as Array<Record<string, any>>;
  const defaultIds = () => listed().filter((a) => a.default).map((a) => a.id);
  const ownAgent = (id: string) => ({ id, default: true, workspace: path.join(stateDir, `ws-${id}`), tools: { deny: ["exec"] } });

  /** Another writer gets in after the pass has read the config and before it takes the lock. */
  async function provisionWhile(otherWriter: () => void) {
    const spy = vi.spyOn(configModule, "mutateConfigFile");
    spy.mockImplementation((async (
      mutator: Parameters<typeof mutateConfigFile>[0],
      opts: Parameters<typeof mutateConfigFile>[1],
    ) => {
      if (opts?.label === "core-agents-provision") {
        otherWriter();
      }
      return await actualMutateConfigFile(mutator, opts);
    }) as typeof mutateConfigFile);
    const log = makeLogger();
    try {
      await ensureCoreAgents(log);
    } finally {
      spy.mockRestore();
    }
    return log.lines.join("\n");
  }

  it("leaves an installation with an agent of its own its default and that agent's workspace", async () => {
    fs.writeFileSync(configPath, `${JSON.stringify({ agents: { list: [ownAgent("own")] } })}\n`, "utf-8");
    await ensureCoreAgents(makeLogger());
    expect(listed().map((a) => a.id)).not.toContain("main");
    expect(defaultIds()).toEqual(["own"]);
    expect(listed().find((a) => a.id === "own")?.workspace).toBe(ownAgent("own").workspace);
  });

  it("gives the `main` it registers its contact card", async () => {
    await ensureCoreAgents(makeLogger());
    expect(readAgentCardName("main")?.name).toBe("Ready");
  });

  it("adds no `main` over an agent registered while the pass was working", async () => {
    await provisionWhile(() => {
      fs.writeFileSync(configPath, `${JSON.stringify({ agents: { list: [ownAgent("own")] } })}\n`, "utf-8");
    });
    expect(listed().map((a) => a.id)).not.toContain("main");
    expect(listed().map((a) => a.id)).toContain("coordinator");
    expect(defaultIds()).toEqual(["own"]);
    expect(readAgentCardName("main")).toBeFalsy();
  });

  it("keeps the tools of a `main` registered while the pass was working", async () => {
    await provisionWhile(() => {
      fs.writeFileSync(configPath, `${JSON.stringify({ agents: { list: [ownAgent("main")] } })}\n`, "utf-8");
    });
    expect(listed().filter((a) => a.id === "main")).toHaveLength(1);
    expect(listed().find((a) => a.id === "main")?.tools).toEqual({ deny: ["exec"] });
  });

  describe("with agents kept in their own files", () => {
    beforeEach(() => vi.stubEnv("PLAYER_ONE_AGENT_FILES", "only"));
    afterEach(() => vi.unstubAllEnvs());

    it("writes `main`'s registration file on a first pass", async () => {
      await ensureCoreAgents(makeLogger());
      expect(JSON.parse(fs.readFileSync(agentFilePath("main"), "utf-8")).agent.default).toBe(true);
    });

    it("still registers the core agents when another agent arrived while the pass was working", async () => {
      const lines = await provisionWhile(() => {
        writeAgentEntryFileIfChanged(ownAgent("own"));
      });
      expect(lines).not.toContain("failed to write");
      expect(fs.existsSync(agentFilePath("coordinator"))).toBe(true);
      expect(fs.existsSync(agentFilePath("main"))).toBe(false);
    });

    it.each(["main", "own"])("adds no `main` while the only registration file, %s's, cannot be read", async (id) => {
      fs.mkdirSync(path.dirname(agentFilePath(id)), { recursive: true });
      fs.writeFileSync(agentFilePath(id), "{ not json", "utf-8");
      await ensureCoreAgents(makeLogger());
      expect(fs.readFileSync(agentFilePath(id), "utf-8")).toBe("{ not json");
      expect(fs.existsSync(agentFilePath("main"))).toBe(id === "main");
    });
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
    // No identity: its emoji and picture are its contact card's (2026-10-27).
    expect(Object.keys(engram).sort()).toEqual(["agentDir", "id", "skills", "tools", "workspace"]);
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

  it("canonicalises an Engram entry carrying an extra ALLOWED key ONCE, then converges", async () => {
    // The shape verify-09's mai config is most likely in. `emoji` is a valid
    // agent key (it survives the ALLOWED_AGENT_KEYS strip) but is NOT one of
    // the seven keys `canonicaliseEngramAgentEntry` keeps. Until 2026-08-29 the
    // canonicalisation ran on the pre-lock snapshot only and the write-back
    // copied nothing but `tools` and `identity`, so the key survived on disk
    // and every boot logged the line and rewrote the file, for ever. The
    // transaction now canonicalises the FRESH entry as well, so the repair
    // lands and the second boot has nothing to do.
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
      secondRelogged: false,
      secondRewrote: false,
      emojiStillOnDisk: false,
    });
  });

  it("strips an unknown key from an ordinary agent, and the write is ACCEPTED", async () => {
    // The same shape one level up, and the more serious half. `notAKey` is not
    // in the agent schema; the strip exists to remove exactly this, arriving
    // through site_admin update_agent or another unguarded writer. Until
    // 2026-08-29 the strip ran on the pre-lock snapshot while `.strict()`
    // validated the fresh config, so the write was REFUSED on every boot and
    // the whole sweep -- resolved tool policies, identity fixes, new core-agent
    // registrations -- was dropped with it. The strip now runs on the fresh
    // config too, inside the lock, which is the copy that gets validated.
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
      // The first pass must WRITE, not merely try: "the key is gone" is only
      // a fix if the transaction that removes it was accepted.
      firstWroteSuccessfully: first.lines.some((l) =>
        l.includes("agent-provision: updated 1p.json with core agents"),
      ),
      anyWriteFailed: [...first.lines, ...second.lines].some((l) =>
        l.includes("agent-provision: failed to write 1p.json"),
      ),
    }).toEqual({
      firstStripped: true,
      secondStripped: false,
      secondRewrote: false,
      keyStillOnDisk: false,
      firstWroteSuccessfully: true,
      anyWriteFailed: false,
    });
  });

  it("a sweep that finds nothing to change does not CALL the writer at all", async () => {
    // Stronger than "the bytes match", and the difference is the whole point of
    // this case. Deploy 26 wrote a content-identical config: every byte the
    // same except `meta.lastTouchedAt`, which the writer stamps on any write.
    // A bytes-equal assertion cannot see that, because the stamp is applied
    // below the level this test compares. Counting transactions can.
    //
    // Root cause it guards: the transaction assigned freshly built `tools` and
    // `identity` objects onto EVERY matching entry, then decided whether to
    // write by comparing raw `JSON.stringify`. Same content, different key and
    // array order, so the decision came out "changed" for a config that needed
    // nothing.
    await ensureCoreAgents(makeLogger());

    const outcomes: unknown[] = [];
    const spy = vi.spyOn(configModule, "mutateConfigFile");
    spy.mockImplementation((async (mutator: Parameters<typeof mutateConfigFile>[0], opts: Parameters<typeof mutateConfigFile>[1]) => {
      const outcome = await actualMutateConfigFile(mutator, opts);
      outcomes.push(outcome);
      return outcome;
    }) as typeof mutateConfigFile);
    try {
      await ensureCoreAgents(makeLogger());
    } finally {
      spy.mockRestore();
    }

    // Either it never opened a transaction, or every transaction it opened
    // declined to write. Both are "no write"; neither is "wrote the same bytes".
    expect(outcomes.every((outcome) => outcome === SKIP_WRITE)).toBe(true);
  });

  it("its one prompt-config pass coerces the mode and strips a deprecated skill in one go, and says so", async () => {
    // `prompt-mode:enforce` was a boot step of its own until provisioning's
    // pass took it over: one read per agent instead of four, and no boot-task
    // slot for provisioning to queue behind (3.6 s, then 12.1 s of
    // provisioning, on tenant-1a2b3c4e at 0.3.269).
    await ensureCoreAgents(makeLogger());
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    const coordinator = config.agents.list.find((a: { id: string }) => a.id === "coordinator");
    const promptConfigPath = path.join(coordinator.workspace as string, "prompt-config.json");
    const deprecated = DEPRECATED_FORCE_LOADED_SKILLS[0]!;
    const stored = JSON.parse(fs.readFileSync(promptConfigPath, "utf-8"));
    stored.basePrompt = { mode: "full" };
    stored.skills.forceLoaded = [deprecated, ...stored.skills.forceLoaded];
    fs.writeFileSync(promptConfigPath, JSON.stringify(stored, null, 2), "utf-8");

    const log = makeLogger();
    await ensureCoreAgents(log);

    const after = JSON.parse(fs.readFileSync(promptConfigPath, "utf-8"));
    expect(after.basePrompt.mode).toBe("custom");
    expect(after.skills.forceLoaded).not.toContain(deprecated);
    expect(log.lines).toContain("[prompt-mode] coerced 1 agent config(s) to custom: coordinator");
    expect(log.lines).toContain(
      `agent-provision: stripped deprecated force-loaded skill(s) [${deprecated}] from 'coordinator'`,
    );

    // Converged: the next boot changes nothing and says every config is custom.
    const bytes = fs.readFileSync(promptConfigPath, "utf-8");
    const again = makeLogger();
    await ensureCoreAgents(again);
    expect(fs.readFileSync(promptConfigPath, "utf-8")).toBe(bytes);
    expect(
      again.lines.some((line) => /^\[prompt-mode\] all \d+ agent configs already use custom mode$/.test(line)),
    ).toBe(true);
  });

  it("a stored tool list in a different ORDER is not a change", async () => {
    // The shape behind deploy 26. `sameResolvedConfig` sorts before comparing,
    // so the pre-lock pass has always got this right; it was the transaction
    // that reordered and then noticed its own reordering.
    await ensureCoreAgents(makeLogger());
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    let permuted = false;
    for (const agent of config.agents.list) {
      const list = agent.tools?.alsoAllow ?? agent.tools?.allow;
      if (Array.isArray(list) && list.length > 1) {
        list.reverse();
        permuted = true;
        break;
      }
    }
    expect(permuted, "fixture has no multi-entry tool list to permute").toBe(true);
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");

    const before = backdate();
    await ensureCoreAgents(makeLogger());
    const after = snapshot();
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  const ONE_PIXEL_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  /** The file behind an agent's card picture, if any. */
  function cardPicture(agentId: string) {
    const contactId = readAgentCardName(agentId)?.contactId;
    return contactId ? findA2aSharedAvatar(contactAvatarKey(contactId)) : null;
  }

  /** A copy of the shipped assets with Engram's swapped for another picture. */
  async function assetsWithNewEngram(): Promise<string> {
    const dir = path.join(stateDir, "assets");
    fs.cpSync(resolveAvatarAssetsDir(), dir, { recursive: true });
    // A real one-pixel PNG: a picture the re-encode takes, and not Engram's.
    fs.writeFileSync(path.join(dir, "engram.png"), Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));
    return dir;
  }

  it("puts each core agent's built-in picture on its card once, then leaves an unchanged asset alone", async () => {
    // `engram` and `flowdown-compiler` used to rewrite their workspace avatar
    // on every boot; every core agent's picture is its card's now, and follows
    // its asset by digest, so a converged boot re-encodes and writes nothing.
    const first = makeLogger();
    await ensureCoreAgents(first);
    expect(first.lines.some((l) => l.includes("'engram' picture set from its built-in asset"))).toBe(true);
    const picture = cardPicture("engram");
    expect(picture, "engram has no card picture").toBeTruthy();
    expect(getContact(readAgentCardName("engram")?.contactId ?? "")?.avatarSource).toBe("platform");
    // Nothing in the workspace: the picture is not a file there any more.
    expect(fs.existsSync(path.join(playerOneWorkspaceDir("engram"), "avatar.webp"))).toBe(false);

    const second = makeLogger();
    await ensureCoreAgents(second);
    expect(second.lines.filter((l) => l.includes("picture set"))).toEqual([]);
    expect(cardPicture("engram")?.modifiedMs).toBe(picture?.modifiedMs);
  });

  it("DOES replace a built-in picture whose asset changed, and never one the operator chose", async () => {
    await ensureCoreAgents(makeLogger());
    const before = cardPicture("engram");
    const avatarAssetsDir = await assetsWithNewEngram();
    await new Promise((resolve) => setTimeout(resolve, 5));

    const log = makeLogger();
    await ensureCoreAgents(log, { avatarAssetsDir });
    expect(log.lines.some((l) => l.includes("'engram' picture set from its built-in asset"))).toBe(true);
    expect(cardPicture("engram")?.modifiedMs).not.toBe(before?.modifiedMs);

    // The operator chooses their own; the next asset change leaves it.
    const contactId = readAgentCardName("coordinator")?.contactId ?? "";
    const chosen = await setContactAvatarByOperator({
      contactId,
      image: `data:image/png;base64,${fs.readFileSync(path.join(avatarAssetsDir, "engram.png")).toString("base64")}`,
    });
    expect(chosen.ok).toBe(true);
    const operators = cardPicture("coordinator");
    fs.writeFileSync(path.join(avatarAssetsDir, "coordinator.webp"), fs.readFileSync(path.join(avatarAssetsDir, "engram.png")));
    const again = makeLogger();
    await ensureCoreAgents(again, { avatarAssetsDir });
    expect(again.lines.some((l) => l.includes("'coordinator' picture set"))).toBe(false);
    expect(cardPicture("coordinator")?.modifiedMs).toBe(operators?.modifiedMs);
    expect(getContact(contactId)?.avatarSource).toBe("operator");
  });

  // Frank, 21 Nov 2026: a harness agent's picture is "a regular avatar", made from its harness's logo.
  it("gives the seeded harness agents their harness's logo, keeps it the way a core agent's is, and never over the operator's", async () => {
    await ensureCoreAgents(makeLogger());
    for (const seed of SEEDED_HARNESS_AGENTS) {
      const source = await readHarnessPictureSource(seed.harness);
      const held = getContact(readAgentCardName(seed.agentId)?.contactId ?? "");
      expect(cardPicture(seed.agentId), `${seed.agentId} has no card picture`).toBeTruthy();
      expect(held?.avatarSource).toBe("platform");
      expect(agentCardPictureDigestOf(held?.metadata)).toBe(source.ok ? source.digest : "");
    }

    // A seeded agent from before this build, with no picture, gets one on the next boot.
    const codexCard = readAgentCardName("codex")?.contactId ?? "";
    expect(clearAgentCardAvatarRef(codexCard, "platform")).toBe(true);
    updateContact(codexCard, { metadata: {} });
    const claude = cardPicture("claude");
    const again = makeLogger();
    await ensureCoreAgents(again);
    expect(cardPicture("codex"), "codex was not given its picture back").toBeTruthy();
    expect(again.lines.some((l) => l.includes("'codex' picture set from its harness's logo"))).toBe(true);
    expect(cardPicture("claude")?.modifiedMs).toBe(claude?.modifiedMs);

    // The operator chooses another for Claude Code; the boot keeps it.
    const claudeCard = readAgentCardName("claude")?.contactId ?? "";
    const chosen = await setContactAvatarByOperator({
      contactId: claudeCard,
      image: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`,
    });
    expect(chosen.ok).toBe(true);
    const operators = cardPicture("claude");
    await ensureCoreAgents(makeLogger());
    expect(cardPicture("claude")?.modifiedMs).toBe(operators?.modifiedMs);
    expect(getContact(claudeCard)?.avatarSource).toBe("operator");
  });

  it("converges on an override the version migration KEPT that names a tool the template already grants", async () => {
    // The other half of the 2026-09-14 ruling. Keeping the operator's
    // `alsoAllow` across a TOOL_CONFIG_VERSION bump only helps if the sweep
    // then settles: a name that is in the stored override AND in the current
    // group template must resolve to one entry, not two, and the second boot
    // must have nothing to write. `resolveTools` unions both sides into a Set
    // and sorts, and `sameResolvedConfig` compares order-insensitively, so the
    // fixed point holds -- this pins it against a future resolver that
    // concatenates.
    const template = getGroupTemplate("coordinator");
    const alreadyGranted = (template.alsoAllow ?? [])[0];
    expect(alreadyGranted, "coordinator template grants nothing to overlap with").toBeTruthy();

    // A store one version behind, carrying exactly the shape mai lost: an
    // alsoAllow the template also grants, and a deny that lives nowhere else.
    fs.writeFileSync(
      path.join(stateDir, "plugin-state.json"),
      `${JSON.stringify({
        toolConfigVersion: TOOL_CONFIG_VERSION - 1,
        toolConfig: {
          coordinator: { group: "coordinator", alsoAllow: [alreadyGranted], deny: ["web_search"] },
        },
      })}\n`,
      "utf-8",
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    loadToolConfigCache();
    log.mockRestore();

    await ensureCoreAgents(makeLogger());
    const first = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    const coordinator = first.agents.list.find((a: { id: string }) => a.id === "coordinator");
    const granted = (coordinator?.tools?.alsoAllow ?? []) as string[];
    expect(granted.filter((t) => t === alreadyGranted)).toEqual([alreadyGranted]);
    expect(coordinator?.tools?.deny).toContain("web_search");
    expect(granted).not.toContain("web_search");

    const before = backdate();
    await ensureCoreAgents(makeLogger());
    const after = snapshot();
    expect({ rewrote: after.mtimeMs !== before.mtimeMs, contentChanged: after.bytes !== before.bytes })
      .toEqual({ rewrote: false, contentChanged: false });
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
