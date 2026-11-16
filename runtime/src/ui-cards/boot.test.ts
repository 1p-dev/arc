/**
 * The boot call, over a real `:memory:` 1p.db: the installed runtime is the
 * one the doors and the tool factories reach, and it runs the real catalogue
 * and vendored schemas (the `yes-or-no` recipe sent as components is accepted
 * and waits; a card the catalogue refuses is a located error).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildUiCardsSection } from "../agents/prompt/ui-cards-section.js";
import { SANDBOX_BUILTINS } from "../agents/tools/policy/agent-groups-access.js";
import { TOOLS_COMMUNICATION } from "../agents/tools/policy/agent-tool-groups.js";
import { createUiShowTool, createUiUpdateTool, readRecipeCard } from "../agents/tools/ui-show.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { installUiCardsAtBoot } from "./boot.js";
import { getUiCardsRuntime, uiCardsTools, type UiCardsRuntime } from "./index.js";
import { recipeShowArgs } from "./recipes/recipes.test-helpers.js";

let runtime: UiCardsRuntime | null = null;

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
});

afterEach(() => {
  runtime?.dispose();
  runtime = null;
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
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
    const before = JSON.parse(
      (await show.execute("c0", recipeShowArgs("yes-or-no"))).content[0]?.text ?? "{}",
    ) as Record<string, unknown>;
    expect(before).toMatchObject({ error: "ui_unavailable" });
    expect(
      JSON.parse(
        (await update.execute("c0", { uiId: "ui_abcdefghijklmnopqrst", close: true })).content[0]?.text ?? "{}",
      ),
    ).toMatchObject({ error: "ui_unavailable" });

    runtime = installUiCardsAtBoot();

    expect(getUiCardsRuntime()).toBe(runtime);
    // The same tool objects, made before the install, run the installed tools now.
    const shown = JSON.parse(
      (await show.execute("c1", recipeShowArgs("yes-or-no", { title: "Send?" }))).content[0]?.text ?? "{}",
    ) as { uiId?: string; status?: string; error?: string };
    expect(shown.error, JSON.stringify(shown)).toBeUndefined();
    expect(shown.status).toBe("waiting");
    const closed = JSON.parse(
      (await update.execute("c2", { uiId: shown.uiId, close: true })).content[0]?.text ?? "{}",
    ) as Record<string, unknown>;
    expect(closed).toMatchObject({ uiId: shown.uiId, state: "closed", revision: 2 });
  });

  it("hands out a recipe and shows the card adapted from it through the real catalogue and schemas", async () => {
    runtime = installUiCardsAtBoot();
    const uiShow = runtime.tools.uiShow({ sessionKey: "agent:main:main", agentId: "main", messageChannel: "webchat" });
    const recipe = readRecipeCard((await uiShow.execute("c0", { recipe: "yes-or-no" })).content[0]?.text ?? "") ?? {};
    expect(recipe).toMatchObject({ status: "recipe", recipe: "yes-or-no", finalActions: ["confirm", "cancel"] });
    const out = JSON.parse(
      (
        await uiShow.execute("c1", {
          title: "Send the report?",
          components: recipe.components,
          data: recipe.data,
          finalActions: recipe.finalActions,
        })
      ).content[0]?.text ?? "{}",
    ) as Record<string, unknown>;
    expect(out.error, JSON.stringify(out)).toBeUndefined();
    expect(out.status).toBe("waiting");
    expect(out.final).toEqual(["confirm", "cancel"]);
    const card = runtime.store.get(out.uiId as string);
    expect(card?.state).toBe("open");
    expect(card?.catalogue).toBe("player-one-chat@1");
  });

  it("refuses a card the catalogue refuses, with a located error", async () => {
    runtime = installUiCardsAtBoot();
    const uiShow = runtime.tools.uiShow({ sessionKey: "agent:main:main" });
    const out = JSON.parse(
      (await uiShow.execute("c1", { title: "x", components: [{ id: "root", component: "Marquee", text: "hi" }] }))
        .content[0]?.text ?? "{}",
    ) as { error?: string; errors?: Array<{ path: string }> };
    expect(out.error).toBe("ui_invalid");
    expect(out.errors?.[0]?.path).toMatch(/^\/components\/0/);
  });

  it("leaves the prompt's recipe names to the recipe set: the same before the install, after it and after it is gone", async () => {
    const tools = { forceLoaded: [{ name: "read" }], hinted: [{ name: "ui_show" }], discoverable: [] };
    const build = () =>
      buildUiCardsSection({
        agentId: "main",
        sessionKey: "agent:main:aa:cards",
        sandboxed: false,
        tools,
        surface: { promptSource: "webchat", gatewayChannel: "webchat", chatSource: "webchat" },
      });
    const before = await build();
    expect(before).toContain("Recipes: picture-tiles (");
    expect(before).not.toMatch(/template/i);
    runtime = installUiCardsAtBoot();
    expect(await build()).toBe(before);
    runtime.dispose();
    runtime = null;
    expect(await build()).toBe(before);
  });

  it("is in the communication group; the sandbox floor holds ui_show alone (DECISIONS 48)", () => {
    expect(TOOLS_COMMUNICATION).toEqual(expect.arrayContaining(["ui_show", "ui_update"]));
    expect(SANDBOX_BUILTINS).toContain("ui_show");
    expect(SANDBOX_BUILTINS).not.toContain("ui_update");
  });
});
