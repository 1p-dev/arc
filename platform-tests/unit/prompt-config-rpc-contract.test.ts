import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { recordChosenAgentProfile, recordGuessedAgentProfile } from "../../runtime/src/agents/agent-profiles/store.js";
import {
  DEFAULT_CONFIGS,
  getDefaultConfig,
  getDefaultForceLoadedSkills,
  getDefaultHintedSkills,
  getEffectiveSkillsConfig,
} from "../../runtime/src/agents/prompt-config/config.js";
import {
  captureCacheKey,
  getLlmInputCache,
  setLlmInputCapture,
} from "../../runtime/src/agents/prompt-config/capture.js";
import { promptConfigHandlers } from "../../runtime/src/agents/prompt-config/rpc.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../runtime/src/config/io.js";
import { closePlayerOneDb } from "../../runtime/src/player-one-db/database.js";

/**
 * CHUNK 13 PIN -- the nine `prompt-config.*` runtime methods, the surface the
 * UI's PromptTab is built on. RPC names are frozen by the migration, and so is
 * the shape of what each one answers, because the UI reads these fields by
 * name.
 *
 * The two refusals are the load-bearing cases. Engram's prompt is fixed: every
 * write path -- `set`, `update-skills` and `copy` INTO it -- must refuse before
 * touching disk, and `copy` is the one that is easy to get wrong, since the
 * guard belongs on the destination and a guard on the source would read as
 * correct while letting the write through.
 *
 * `get` and `preview` both filter to files that EXIST: the UI renders a toggle
 * per returned name, so a phantom file is a control that cannot work.
 *
 * Since 2026-09-14 the two capture-backed answers sit behind
 * `diagnostics.promptCapture`, off by default. `system-prompt` is capture and
 * nothing else, so it refuses outright; `inspect` keeps serving the prompt
 * CONFIG half (the bootstrap files and the plugin toggles the Prompt tab edits)
 * and reports the switch so the UI can hide the capture panels rather than show
 * them empty. These tests turn the switch on, and one block pins each answer
 * with it off.
 */

type Handler = (ctx: { params: unknown; respond: (ok: boolean, body: unknown) => void }) => unknown;

let stateDir: string;
let handlers: Map<string, Handler>;
const AGENT = "ada";
const savedEnv = new Map<string, string | undefined>();

function workspaceOf(agentId: string): string {
  return path.join(stateDir, "workspaces", agentId);
}

async function call(method: string, params: unknown): Promise<{ ok: boolean; body: any }> {
  const handler = handlers.get(method);
  if (!handler) throw new Error(`no handler registered for ${method}`);
  let captured: { ok: boolean; body: any } | undefined;
  await handler({ params, respond: (ok, body) => { captured = { ok, body: body as any }; } });
  if (!captured) throw new Error(`${method} did not respond`);
  return captured;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lane13-pcrpc-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.HOME = stateDir;
  process.env.USERPROFILE = stateDir;
  setRuntimeConfigSnapshot({ diagnostics: { promptCapture: true } } as never);
  for (const id of [AGENT, "bob", "engram"]) fs.mkdirSync(workspaceOf(id), { recursive: true });
  fs.writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH,
    `${JSON.stringify({
      agents: {
        list: [AGENT, "bob", "engram"].map((id) => ({ id, name: id, workspace: workspaceOf(id) })),
      },
    })}\n`,
    "utf-8",
  );

  // Core handlers since chunk 23's cutover: the map is the registration.
  handlers = new Map(Object.entries(promptConfigHandlers)) as Map<string, Handler>;
  getLlmInputCache().clear();
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  getLlmInputCache().clear();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the registered surface", () => {
  it("registers exactly the ten prompt-config methods", () => {
    // Frozen by the migration: the UI calls these by name. `assemble` came
    // after it, for the Prompt tab's dry-run card.
    expect([...handlers.keys()].sort()).toEqual([
      "prompt-config.assemble",
      "prompt-config.copy",
      "prompt-config.defaults",
      "prompt-config.get",
      "prompt-config.inspect",
      "prompt-config.preview",
      "prompt-config.set",
      "prompt-config.skill-defaults",
      "prompt-config.system-prompt",
      "prompt-config.update-skills",
    ]);
  });

  it("refuses every agent-scoped method without an agent id", async () => {
    for (const method of [
      "prompt-config.get",
      "prompt-config.set",
      "prompt-config.skill-defaults",
      "prompt-config.update-skills",
      "prompt-config.preview",
      "prompt-config.inspect",
      "prompt-config.system-prompt",
      "prompt-config.assemble",
    ]) {
      expect(await call(method, {}), method).toMatchObject({
        ok: false,
        body: { error: "missing_agent_id" },
      });
    }
    expect(await call("prompt-config.copy", { fromAgentId: "a" })).toMatchObject({
      ok: false,
      body: { error: "missing_agent_ids" },
    });
  });
});

describe("prompt-config.get", () => {
  it("answers the role default and says so when nothing is on disk", async () => {
    const res = await call("prompt-config.get", { agentId: AGENT });
    expect(res.ok).toBe(true);
    expect(res.body.isDefault).toBe(true);
    expect(res.body.config).toEqual(getDefaultConfig("worker"));
  });

  it("lists only the toggleable files that exist on disk", async () => {
    // A returned name becomes a toggle in the UI, so a phantom file is a
    // control the operator can flip that does nothing.
    fs.writeFileSync(path.join(workspaceOf(AGENT), "AGENTS.md"), "a", "utf-8");
    fs.writeFileSync(path.join(workspaceOf(AGENT), "ROLE.md"), "r", "utf-8");
    const res = await call("prompt-config.get", { agentId: AGENT });
    expect(res.body.availableFiles).toEqual(["AGENTS.md", "ROLE.md"]);
  });

  it("returns the stored config, and isDefault false, once one is written", async () => {
    const config = { ...getDefaultConfig("worker"), skills: { forceLoaded: ["mine"], hinted: [] } };
    await call("prompt-config.set", { agentId: AGENT, config });
    const res = await call("prompt-config.get", { agentId: AGENT });
    expect(res.body.isDefault).toBe(false);
    expect(res.body.config.skills.forceLoaded).toEqual(["mine"]);
  });
});

describe("prompt-config.set", () => {
  it("refuses a config without a known version, before writing", async () => {
    for (const config of [undefined, {}, { version: 3 }]) {
      expect(await call("prompt-config.set", { agentId: AGENT, config })).toMatchObject({
        ok: false,
        body: { error: "invalid_config" },
      });
    }
    expect(fs.existsSync(path.join(workspaceOf(AGENT), "prompt-config.json"))).toBe(false);
  });

  it("refuses Engram and writes nothing", async () => {
    const res = await call("prompt-config.set", {
      agentId: "engram",
      config: getDefaultConfig("worker"),
    });
    expect(res).toMatchObject({ ok: false, body: { error: "protected_system_agent" } });
    expect(fs.existsSync(path.join(workspaceOf("engram"), "prompt-config.json"))).toBe(false);
  });

  it("writes and reports saved", async () => {
    const res = await call("prompt-config.set", {
      agentId: AGENT,
      config: getDefaultConfig("worker"),
    });
    expect(res).toMatchObject({ ok: true, body: { agentId: AGENT, saved: true } });
    expect(fs.existsSync(path.join(workspaceOf(AGENT), "prompt-config.json"))).toBe(true);
  });
});

describe("prompt-config.defaults and .skill-defaults", () => {
  it("hands back the shipped default config for every role", async () => {
    const res = await call("prompt-config.defaults", {});
    expect(res.ok).toBe(true);
    expect(res.body.defaults).toEqual(DEFAULT_CONFIGS);
  });

  it("resolves the skill defaults through the agent's skills role, not its prompt role", async () => {
    // A coder resolving as "worker" would hand the UI the fallback list and the
    // operator's "reset to defaults" would set the wrong skills.
    const res = await call("prompt-config.skill-defaults", { agentId: "coder" });
    expect(res.ok).toBe(true);
    expect(res.body.forceLoaded).toContain("job-worker-code");
    expect(res.body.hinted).toEqual([]);
  });

  it("resets an agent the coding profile was chosen for to that profile's own skills, not the shared layer", async () => {
    // Agent profiles phase 3. The agent's id still says coder, so without the
    // row's answer the Prompt tab's reset would save the coder's whole stack
    // onto an agent made to carry seven nano skills and the craft rules.
    closePlayerOneDb();
    try {
      await recordChosenAgentProfile({ agentId: "coder", profile: "coding" });
      expect(await call("prompt-config.skill-defaults", { agentId: "coder" })).toEqual({
        ok: true,
        body: {
          forceLoaded: [
            "nano-skill-loading",
            "nano-tool-list",
            "nano-guard",
            "nano-boundaries",
            "nano-pins",
            "nano-context-notices",
            "nano-agent-security",
            "coding-best-practices",
          ],
          hinted: [],
        },
      });
      // Control: a chosen worker row moves nothing, the id's role still answers.
      await recordChosenAgentProfile({ agentId: "bob", profile: "worker" });
      const worker = await call("prompt-config.skill-defaults", { agentId: "bob" });
      expect(worker.body.forceLoaded).toEqual(expect.arrayContaining(["nano-loop", "nano-delegate"]));
    } finally {
      closePlayerOneDb();
    }
  });

  it("resets a worker to the kind its profile row records, and one with no row to a general worker", async () => {
    // Words on an agent's card once chose its kind; a row written then keeps
    // it, and the reset reads the row (operator, 2026-11-12).
    closePlayerOneDb();
    try {
      await recordGuessedAgentProfile({ agentId: "stella", profile: "worker", workerKind: "designer" });
      expect(await call("prompt-config.skill-defaults", { agentId: "stella" })).toEqual({
        ok: true,
        body: { forceLoaded: getDefaultForceLoadedSkills("designer"), hinted: getDefaultHintedSkills("designer") },
      });
      expect(getDefaultForceLoadedSkills("designer")).toContain("job-worker-creative");

      expect(await call("prompt-config.skill-defaults", { agentId: "bob" })).toEqual({
        ok: true,
        body: { forceLoaded: getDefaultForceLoadedSkills("general"), hinted: getDefaultHintedSkills("general") },
      });
    } finally {
      closePlayerOneDb();
    }
  });
});

describe("prompt-config.update-skills", () => {
  it("refuses Engram and a missing skills block", async () => {
    expect(await call("prompt-config.update-skills", { agentId: "engram", skills: { forceLoaded: [], hinted: [] } }))
      .toMatchObject({ ok: false, body: { error: "protected_system_agent" } });
    expect(await call("prompt-config.update-skills", { agentId: AGENT }))
      .toMatchObject({ ok: false, body: { error: "missing_skills" } });
  });

  it("replaces only the skills block, leaving the rest of the config alone", async () => {
    const config = {
      ...getDefaultConfig("worker"),
      plugin: { jobContext: false, skillPreload: true, prependText: "keep me" },
    };
    await call("prompt-config.set", { agentId: AGENT, config });
    await call("prompt-config.update-skills", {
      agentId: AGENT,
      skills: { forceLoaded: ["a"], hinted: ["b"] },
    });
    const res = await call("prompt-config.get", { agentId: AGENT });
    expect(res.body.config.skills).toEqual({ forceLoaded: ["a"], hinted: ["b"] });
    expect(res.body.config.plugin.prependText).toBe("keep me");
  });

  // Frank, 2026-11-13: "can agents turn it off if users want their own ones?"
  // The agent page's Skills > Select reads the defaults, and saves the list
  // less a removed skill; the turn then carries that list.
  it("takes the craft rules off a coding agent, or puts the operator's own in their place, and keeps its nano skills", async () => {
    closePlayerOneDb();
    try {
      await recordChosenAgentProfile({ agentId: AGENT, profile: "coding" });
      const defaults = (await call("prompt-config.skill-defaults", { agentId: AGENT })).body as {
        forceLoaded: string[];
      };
      expect(defaults.forceLoaded).toContain("coding-best-practices");
      const nano = defaults.forceLoaded.filter((name) => name !== "coding-best-practices");
      const carried = async () =>
        getEffectiveSkillsConfig((await call("prompt-config.get", { agentId: AGENT })).body.config, AGENT, false)
          .forceLoaded;

      await call("prompt-config.update-skills", { agentId: AGENT, skills: { forceLoaded: nano, hinted: [] } });
      expect(await carried()).toEqual(nano);

      await call("prompt-config.update-skills", {
        agentId: AGENT,
        skills: { forceLoaded: [...nano, "house-coding-rules"], hinted: [] },
      });
      expect(await carried()).toEqual([...nano, "house-coding-rules"]);

      // A list that leaves out a nano skill does not take it off.
      await call("prompt-config.update-skills", {
        agentId: AGENT,
        skills: { forceLoaded: ["house-coding-rules"], hinted: [] },
      });
      expect(await carried()).toEqual([...nano, "house-coding-rules"]);
    } finally {
      closePlayerOneDb();
    }
  });

  it("defaults a half-supplied skills block to empty lists rather than undefined", async () => {
    await call("prompt-config.update-skills", { agentId: AGENT, skills: { forceLoaded: ["a"] } });
    const res = await call("prompt-config.get", { agentId: AGENT });
    expect(res.body.config.skills).toEqual({ forceLoaded: ["a"], hinted: [] });
  });
});

describe("prompt-config.copy", () => {
  it("refuses Engram as the DESTINATION", async () => {
    // The guard belongs on the target. On the source it would read as correct
    // and still let the write through.
    await call("prompt-config.set", { agentId: AGENT, config: getDefaultConfig("worker") });
    const res = await call("prompt-config.copy", { fromAgentId: AGENT, toAgentId: "engram" });
    expect(res).toMatchObject({ ok: false, body: { error: "protected_system_agent" } });
    expect(fs.existsSync(path.join(workspaceOf("engram"), "prompt-config.json"))).toBe(false);
  });

  it("refuses when the source has no config, and writes nothing", async () => {
    const res = await call("prompt-config.copy", { fromAgentId: AGENT, toAgentId: "bob" });
    expect(res).toMatchObject({ ok: false, body: { error: "source_not_found" } });
    expect(fs.existsSync(path.join(workspaceOf("bob"), "prompt-config.json"))).toBe(false);
  });

  it("copies the source config onto the destination", async () => {
    const config = { ...getDefaultConfig("worker"), skills: { forceLoaded: ["shared"], hinted: [] } };
    await call("prompt-config.set", { agentId: AGENT, config });
    const res = await call("prompt-config.copy", { fromAgentId: AGENT, toAgentId: "bob" });
    expect(res).toMatchObject({ ok: true, body: { copied: true } });
    expect((await call("prompt-config.get", { agentId: "bob" })).body.config.skills.forceLoaded)
      .toEqual(["shared"]);
  });
});

describe("prompt-config.preview", () => {
  it("reports the base prompt, the files that exist and the plugin flags", async () => {
    fs.writeFileSync(path.join(workspaceOf(AGENT), "AGENTS.md"), "hello", "utf-8");
    const res = await call("prompt-config.preview", { agentId: AGENT });
    expect(res.ok).toBe(true);
    const names = res.body.sections.map((s: { name: string }) => s.name);
    expect(names).toContain("Base System Prompt");
    expect(names).toContain("AGENTS.md");
    expect(names).toContain("Job Context");
    expect(names).toContain("Skill Preload");
    // ROLE.md is toggleable but absent from disk, so it must not be offered.
    expect(names).not.toContain("ROLE.md");
    const agents = res.body.sections.find((s: { name: string }) => s.name === "AGENTS.md");
    expect(agents).toMatchObject({ chars: 5, enabled: true });
  });
});

describe("prompt-config.inspect", () => {
  it("returns file bodies as well as sizes", async () => {
    fs.writeFileSync(path.join(workspaceOf(AGENT), "AGENTS.md"), "body text", "utf-8");
    const res = await call("prompt-config.inspect", { agentId: AGENT });
    const agents = res.body.sections.find((s: { name: string }) => s.name === "AGENTS.md");
    expect(agents).toMatchObject({ kind: "bootstrap", chars: 9, content: "body text" });
    expect(agents.tokens).toBe(Math.ceil(9 / 4));
  });

  it("carries no last-turn capture: the Prompt tab assembles the real prompt instead", async () => {
    // A last turn's prompt is not the agent's prompt (operator, 2026-11-08);
    // prompt-config.assemble builds the real one, so a cached capture stays out.
    setLlmInputCapture(captureCacheKey(AGENT, "new"), {
      systemPrompt: "newer", userPrompt: "", historyCount: 0, provider: "p", model: "m",
      imagesCount: 0, tools: [], capturedAt: 200, sessionKey: "new",
      inputTokens: 11, outputTokens: 22,
    });

    const res = await call("prompt-config.inspect", { agentId: AGENT });
    expect(res.ok).toBe(true);
    expect(res.body).not.toHaveProperty("baseSystemPrompt");
    expect(res.body).not.toHaveProperty("promptCapture");
  });

  it("answers the prompt-config half whether or not capture is on", async () => {
    // The Prompt tab edits bootstrap files and plugin toggles whether or not
    // anything is being captured, so this answer must not become a refusal.
    fs.writeFileSync(path.join(workspaceOf(AGENT), "AGENTS.md"), "body text", "utf-8");
    setRuntimeConfigSnapshot({ diagnostics: { promptCapture: false } } as never);

    const res = await call("prompt-config.inspect", { agentId: AGENT });
    expect(res.ok).toBe(true);
    expect(res.body.sections.find((s: { name: string }) => s.name === "AGENTS.md")).toMatchObject({
      content: "body text",
    });
  });
});

describe("prompt-config.system-prompt", () => {
  it("serves the agent-level capture from the cache", async () => {
    setLlmInputCapture(captureCacheKey(AGENT, "s1"), {
      systemPrompt: "cached prompt", userPrompt: "u", historyCount: 2, provider: "p", model: "m",
      imagesCount: 0, tools: [], capturedAt: 5, sessionKey: "s1",
      inputTokens: null, outputTokens: null,
    });
    const res = await call("prompt-config.system-prompt", { agentId: AGENT });
    expect(res.ok).toBe(true);
    expect(JSON.stringify(res.body)).toContain("cached prompt");
  });

  it("refuses while the switch is off, with the one spelling every reader uses", async () => {
    setLlmInputCapture(captureCacheKey(AGENT, "s1"), {
      systemPrompt: "cached prompt", userPrompt: "u", historyCount: 2, provider: "p", model: "m",
      imagesCount: 0, tools: [], capturedAt: 5, sessionKey: "s1",
      inputTokens: null, outputTokens: null,
    });
    setRuntimeConfigSnapshot({ diagnostics: { promptCapture: false } } as never);

    const res = await call("prompt-config.system-prompt", { agentId: AGENT });
    expect(res.ok).toBe(false);
    expect(res.body).toEqual({
      error: "prompt_capture_disabled",
      message: "prompt capture is off (diagnostics.promptCapture)",
    });
    // CONTROL: switched back on, the same fixture answers -- so the refusal is
    // the switch and not an empty cache.
    setRuntimeConfigSnapshot({ diagnostics: { promptCapture: true } } as never);
    expect((await call("prompt-config.system-prompt", { agentId: AGENT })).ok).toBe(true);
  });
});
