import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `panel_command` steers what an open tab shows (the flowdown visualiser, the
 * forge catalogue) and the operator's browser page: an allow-list, per-command
 * argument checks and a template-registry lookup. Opening and closing moved to
 * the `panels` tool (private-repo/1p/plans/panels/); `preview_url`'s embeddability probe
 * moved with it and is pinned in `panels/sources.test.ts`.
 */

const registry = vi.hoisted(() => ({
  // Deliberately not a real template id: a control, so an inert double would
  // fail the "known id is accepted" half rather than pass on the real registry.
  known: new Set<string>(["pin-control-template", "researcher"]),
  unavailable: false,
}));
const access = vi.hoisted(() => ({
  resolvedId: "ws-canonical",
  refuse: null as string | null,
}));

vi.mock("../template-registry.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getTemplate: async (id: string) => {
    if (registry.unavailable) {
      throw new Error("template registry unavailable");
    }
    return registry.known.has(id) ? { id, title: id } : undefined;
  },
}));

vi.mock("../../workspaces/access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceAccess: async () => {
    if (access.refuse) {
      throw new Error(access.refuse);
    }
    return { workspace: { id: access.resolvedId } };
  },
}));

import { createPanelCommandTool, PANEL_COMMANDS } from "./panel-command.js";
import { PanelCommandInput } from "./registry/tool-schemas.js";

type ToolResult = { content: Array<{ text: string }> };

function payload(result: unknown): Record<string, any> {
  return JSON.parse((result as ToolResult).content[0].text) as Record<string, any>;
}

async function panel(params: Record<string, unknown>): Promise<Record<string, any>> {
  return payload(await createPanelCommandTool().execute("p", params));
}

beforeEach(() => {
  registry.known = new Set(["pin-control-template", "researcher"]);
  registry.unavailable = false;
  access.resolvedId = "ws-canonical";
  access.refuse = null;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("panel_command dispatch", () => {
  it("refuses a command that is not on the allow-list", async () => {
    expect(await panel({})).toMatchObject({ error: "missing_command" });
    expect(await panel({ command: "flowdown.delete_step" })).toMatchObject({
      error: "unknown_command",
      message: "Unknown panel command: flowdown.delete_step",
    });
  });

  // Two hand-kept lists that must agree. The schema enum is the AJV gate and
  // runs first, so a command in the handler's Set alone is unreachable and one
  // in the enum alone is rejected as unknown after passing validation -- both
  // silent, and neither visible from either file on its own.
  it("accepts exactly the commands the schema enum advertises", async () => {
    const advertised: readonly string[] = PanelCommandInput.properties.command.enum;
    expect(advertised.length).toBeGreaterThan(10);
    // Both directions. A Set entry the enum never advertises is unreachable:
    // AJV rejects the parameter before the handler is asked.
    expect([...PANEL_COMMANDS].toSorted()).toEqual([...advertised].toSorted());
    for (const command of advertised) {
      const result = await panel({
        command,
        stepName: "step",
        workspaceId: "ws-1",
        path: "flows/a/FLOW.md",
        templateId: "pin-control-template",
        templateIds: ["pin-control-template"],
      });
      expect(result.error, `${command} is not accepted by the handler`).not.toBe("unknown_command");
    }
  });

  it("requires the arguments each command cannot act without", async () => {
    expect(await panel({ command: "flowdown.focus_step" })).toMatchObject({
      error: "missing_step_name",
    });
    expect(await panel({ command: "flowdown.push_subflow", workspaceId: "ws-1" })).toMatchObject({
      error: "missing_target",
    });
    expect(await panel({ command: "page.navigate" })).toMatchObject({ error: "missing_path" });
    expect(await panel({ command: "forge.select_template" })).toMatchObject({
      error: "missing_template_id",
    });
  });

  it("stacks a sub-flow only from a FLOW.md path, and answers with the canonical workspace id", async () => {
    expect(
      await panel({ command: "flowdown.push_subflow", workspaceId: "ws-1", path: "flows/a/notes.md" }),
    ).toMatchObject({
      error: "bad_path",
    });

    const opened = await panel({
      command: "flowdown.push_subflow",
      workspaceId: "ws-1",
      path: "flows/a/FLOW.md",
    });
    expect(opened.action).toBe("panel_command");
    // The id the UI receives is the one access resolution returned, not the one
    // the caller passed: an alias must not reach the pane as itself.
    expect(opened.workspaceId).toBe("ws-canonical");
  });

  it("reports a refused workspace rather than dispatching the open", async () => {
    access.refuse = "workspace ws-9 is not accessible";
    expect(
      await panel({ command: "flowdown.push_subflow", workspaceId: "ws-9", path: "flows/a/FLOW.md" }),
    ).toMatchObject({
      error: "workspace_access_failed",
      // Prose with no code in front of it is reported under the generic one.
      code: "workspace_access_failed",
      message: "workspace ws-9 is not accessible",
    });
  });

  /**
   * The workspaces layer answers a refusal as `<code>: <sentence>`, and this
   * tool used to hand the whole string to the operator as its message -- the
   * machine code printed in front of the prose. The code travels in its own
   * field now and `message` is the sentence alone.
   */
  it.each([
    [
      "another agent's private workspace",
      "workspace_owned_by_another_agent: 'Wanda' is agent wanda's private workspace",
      "workspace_owned_by_another_agent",
      "'Wanda' is agent wanda's private workspace",
    ],
    [
      "a workspace in another project",
      "workspace_in_another_project: 'Bay' belongs to project Acme; this chat is in project Zeta",
      "workspace_in_another_project",
      "'Bay' belongs to project Acme; this chat is in project Zeta",
    ],
    [
      "a path inside no workspace",
      "workspace_not_found_or_inaccessible: '/tmp/x/FLOW.md' is not inside any Workspace",
      "workspace_not_found_or_inaccessible",
      "'/tmp/x/FLOW.md' is not inside any Workspace",
    ],
  ])("splits the code off the sentence for %s", async (_label, thrown, code, sentence) => {
    access.refuse = thrown;
    const refused = await panel({
      command: "flowdown.push_subflow",
      workspaceId: "ws-9",
      path: "flows/a/FLOW.md",
    });
    // `error` is the control: callers branch on it and it does not move.
    expect(refused.error).toBe("workspace_access_failed");
    expect(refused.code).toBe(code);
    expect(refused.message).toBe(sentence);
    expect(refused.message.startsWith(code)).toBe(false);
  });

  /**
   * A bare code still reaching this tool keeps it as the message. Three throws
   * in the workspaces layer still produce one, and inventing prose for them
   * here is the defect, not the fix.
   */
  it("keeps a bare bubbled code as its own message", async () => {
    access.refuse = "workspace_not_found_or_inaccessible";
    expect(
      await panel({ command: "flowdown.push_subflow", workspaceId: "ws-9", path: "flows/a/FLOW.md" }),
    ).toMatchObject({
      error: "workspace_access_failed",
      code: "workspace_not_found_or_inaccessible",
      message: "workspace_not_found_or_inaccessible",
    });
  });

  it("navigates only to a root-relative UI route", async () => {
    expect(await panel({ command: "page.navigate", path: "/admin/models" })).toMatchObject({
      action: "panel_command",
      path: "/admin/models",
    });
    for (const path of [
      "admin/models",
      "https://evil.test/admin",
      "//evil.test/admin",
      "/admin\nmodels",
      "/admin/x://y",
    ]) {
      expect(await panel({ command: "page.navigate", path }), path).toMatchObject({
        error: "bad_path",
      });
    }
  });
});

describe("panel_command forge catalogue steering", () => {
  it("refuses a template id the registry does not know", async () => {
    expect(await panel({ command: "forge.select_template", templateId: "website-builder" })).toMatchObject({
      error: "unknown_template",
    });
    expect(await panel({ command: "forge.select_template", templateId: "pin-control-template" })).toMatchObject({
      action: "panel_command",
      templateId: "pin-control-template",
    });
  });

  it("lets the command through when the registry itself is unavailable", async () => {
    // Fail-open on purpose: the UI handles a 404 gracefully, and a registry
    // outage should not make the pane unusable.
    registry.unavailable = true;
    expect(await panel({ command: "forge.select_template", templateId: "website-builder" })).toMatchObject({
      action: "panel_command",
    });
  });

  it("rejects a raw query filter and an empty one, for different reasons", async () => {
    expect(await panel({ command: "forge.gallery.filter", query: "blog" })).toMatchObject({
      error: "catalogue_required",
    });
    expect(await panel({ command: "forge.gallery.filter" })).toMatchObject({
      error: "empty_filter",
    });
    // A query alongside real ids is not the rejected shape.
    expect(
      await panel({
        command: "forge.gallery.filter",
        query: "blog",
        templateIds: ["pin-control-template"],
      }),
    ).toMatchObject({ action: "panel_command" });
  });

  it("strips unknown ids from a filter but fails when none survive", async () => {
    const partial = await panel({
      command: "forge.gallery.filter",
      templateIds: ["pin-control-template", "no-such-pack"],
    });
    expect(partial.action).toBe("panel_command");
    expect(partial.templateIds).toEqual(["pin-control-template"]);

    expect(await panel({ command: "forge.gallery.filter", templateIds: ["no-such-pack", "nor-this"] })).toMatchObject({
      error: "all_templates_unknown",
    });
  });

  it("carries every field the pane reads", async () => {
    const result = await panel({
      command: "forge.gallery.filter",
      domains: ["content"],
      templateIds: ["pin-control-template"],
    });
    expect(result).toMatchObject({
      action: "panel_command",
      command: "forge.gallery.filter",
      domains: ["content"],
      templateIds: ["pin-control-template"],
      message: "Dispatched panel command: forge.gallery.filter.",
    });
  });
});
