/**
 * The boot call, over a real `:memory:` easy.db: the installed runtime is the
 * one the doors and the tool factories reach, and it runs the real catalogue,
 * expander and vendored schemas (a `confirm` template card is accepted and
 * waits; a card the catalogue refuses is a located error).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildUiCardsSection, resetQuickListTemplateSourceForTests } from "../agents/prompt/ui-cards-section.js";
import { TOOLS_COMMUNICATION } from "../agents/tools/policy/agent-tool-groups.js";
import { SANDBOX_BUILTINS } from "../agents/tools/policy/agent-groups-access.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { closeEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import { installUiCardsAtBoot } from "./boot.js";
import { createUiShowTool, createUiUpdateTool } from "../agents/tools/ui-show.js";
import { getUiCardsRuntime, uiCardsTools, type UiCardsRuntime } from "./index.js";

let runtime: UiCardsRuntime | null = null;

beforeEach(() => {
  setEasyDbPathForTests(":memory:");
});

afterEach(() => {
  runtime?.dispose();
  runtime = null;
  closeEasyDb();
  setEasyDbPathForTests(null);
});

describe("installUiCardsAtBoot", () => {
  it("binds tools that exist before the install, refuse by name until it, and run the installed tools after it", async () => {
    const ctx = { sessionKey: "agent:main:main", agentId: "main", messageChannel: "webchat" };
    expect(getUiCardsRuntime()).toBeNull();
    // The registrar probes each factory for its name before boot: both answer.
    // Bound exactly as core-tools-install.ts binds them.
    const show = createUiShowTool(ctx, uiCardsTools);
    const update = createUiUpdateTool(ctx, uiCardsTools);
    expect([show.name, update.name]).toEqual(["ui_show", "ui_update"]);
    const before = JSON.parse((await show.execute("c0", { template: "confirm", title: "Send?" })).content[0]?.text ?? "{}") as Record<string, unknown>;
    expect(before).toMatchObject({ error: "ui_unavailable" });
    expect(JSON.parse((await update.execute("c0", { uiId: "ui_abcdefghijklmnopqrst", close: true })).content[0]?.text ?? "{}")).toMatchObject({ error: "ui_unavailable" });

    runtime = installUiCardsAtBoot();

    expect(getUiCardsRuntime()).toBe(runtime);
    // The same tool objects, made before the install, run the installed tools now.
    const shown = JSON.parse((await show.execute("c1", { template: "confirm", title: "Send?", data: { body: "Now?" } })).content[0]?.text ?? "{}") as { uiId?: string; status?: string; error?: string };
    expect(shown.error, JSON.stringify(shown)).toBeUndefined();
    expect(shown.status).toBe("waiting");
    const closed = JSON.parse((await update.execute("c2", { uiId: shown.uiId, close: true })).content[0]?.text ?? "{}") as Record<string, unknown>;
    expect(closed).toMatchObject({ uiId: shown.uiId, state: "closed", revision: 2 });
  });

  it("shows a confirm template through the real catalogue, expander and schemas", async () => {
    runtime = installUiCardsAtBoot();
    const uiShow = runtime.tools.uiShow({ sessionKey: "agent:main:main", agentId: "main", messageChannel: "webchat" });
    const out = JSON.parse(
      (await uiShow.execute("c1", { template: "confirm", title: "Send the report?", data: { body: "Send it now?" } })).content[0]?.text ?? "{}",
    ) as Record<string, unknown>;
    expect(out.error, JSON.stringify(out)).toBeUndefined();
    expect(out.status).toBe("waiting");
    expect(Array.isArray(out.final) && (out.final as string[]).length).toBeTruthy();
    const card = runtime.store.get(out.uiId as string);
    expect(card?.state).toBe("open");
    expect(card?.catalogue).toBe("easy-chat@1");
    expect(card?.template?.name).toBe("confirm");
  });

  it("refuses a card the catalogue refuses, with a located error", async () => {
    runtime = installUiCardsAtBoot();
    const uiShow = runtime.tools.uiShow({ sessionKey: "agent:main:main" });
    const out = JSON.parse(
      (await uiShow.execute("c1", { title: "x", components: [{ id: "root", component: "Marquee", text: "hi" }] })).content[0]?.text ?? "{}",
    ) as { error?: string; errors?: Array<{ path: string }> };
    expect(out.error).toBe("ui_invalid");
    expect(out.errors?.[0]?.path).toMatch(/^\/components\/0/);
  });

  it("hands the prompt builder the template list, so an agent holding ui_show carries the quick list", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "easy-ui-cards-boot-"));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    try {
      const storePath = resolveStorePath(undefined, { agentId: "main" });
      const tools = { forceLoaded: [{ name: "read" }], hinted: [{ name: "ui_show" }], discoverable: [] };
      const build = async (sessionKey: string) => {
        await SessionStore.upsert(storePath, sessionKey, { sessionId: `${sessionKey}-id`, updatedAt: 1 } as SessionEntry);
        return buildUiCardsSection({ agentId: "main", sessionKey, sandboxed: false, tools });
      };
      // The control: with no source registered, the section carries no template.
      resetQuickListTemplateSourceForTests();
      const before = await build("agent:main:aa:before");
      expect(before).not.toContain("choice-cards");

      runtime = installUiCardsAtBoot();
      const after = await build("agent:main:aa:after");
      expect(after).toContain("confirm");
      expect(after).toContain("choice-cards");

      // Disposing detaches the source again, as a test's teardown needs.
      runtime.dispose();
      runtime = null;
      expect(await build("agent:main:aa:gone")).not.toContain("choice-cards");
    } finally {
      closeSessionsDb();
      setSessionsDbPathForTests(null);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("is in the communication group; the sandbox floor holds ui_show alone (DECISIONS 48)", () => {
    expect(TOOLS_COMMUNICATION).toEqual(expect.arrayContaining(["ui_show", "ui_update"]));
    expect(SANDBOX_BUILTINS).toContain("ui_show");
    expect(SANDBOX_BUILTINS).not.toContain("ui_update");
  });
});
