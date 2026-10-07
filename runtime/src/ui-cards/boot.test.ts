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
import { getUiCardsRuntime, uiShowToolFactory, uiUpdateToolFactory, type UiCardsRuntime } from "./index.js";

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
  it("installs the runtime the factories and the doors reach, and nothing is reachable before it", () => {
    expect(getUiCardsRuntime()).toBeNull();
    expect(uiShowToolFactory({ sessionKey: "agent:main:main" })).toBeNull();
    expect(uiUpdateToolFactory({ sessionKey: "agent:main:main" })).toBeNull();

    runtime = installUiCardsAtBoot();

    expect(getUiCardsRuntime()).toBe(runtime);
    expect(uiShowToolFactory({ sessionKey: "agent:main:main" })?.name).toBe("ui_show");
    expect(uiUpdateToolFactory({ sessionKey: "agent:main:main" })?.name).toBe("ui_update");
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
      expect(before).not.toContain("confirm");

      runtime = installUiCardsAtBoot();
      const after = await build("agent:main:aa:after");
      expect(after).toContain("confirm");
      expect(after).toContain("choice-cards");

      // Disposing detaches the source again, as a test's teardown needs.
      runtime.dispose();
      runtime = null;
      expect(await build("agent:main:aa:gone")).not.toContain("confirm");
    } finally {
      closeSessionsDb();
      setSessionsDbPathForTests(null);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("is in the communication group and never in the sandbox floor", () => {
    expect(TOOLS_COMMUNICATION).toEqual(expect.arrayContaining(["ui_show", "ui_update"]));
    expect(SANDBOX_BUILTINS).not.toContain("ui_show");
    expect(SANDBOX_BUILTINS).not.toContain("ui_update");
  });
});
