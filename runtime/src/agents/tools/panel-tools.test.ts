import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `panel_command` and `preview_url` are the operator's right-panel dispatch:
 * one steers the flowdown visualiser, the forge catalogue and the browser page,
 * the other opens a URL in the preview pane. Between them they carry about 310
 * lines of validation -- an allow-list, six per-command argument checks, a
 * template-registry lookup and an iframe-embeddability probe -- and their only
 * coverage was one field-shape case each in
 * `platform-tests/unit/plugin-tool-result-contracts.test.ts`.
 *
 * These are the pins for that logic, written before the extraction that gave
 * the two tools their own modules.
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
    if (registry.unavailable) throw new Error("template registry unavailable");
    return registry.known.has(id) ? { id, title: id } : undefined;
  },
}));

vi.mock("../../workspaces/access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceAccess: async () => {
    if (access.refuse) throw new Error(access.refuse);
    return { workspace: { id: access.resolvedId } };
  },
}));

import { createPanelCommandTool, PANEL_COMMANDS } from "./panel-command.js";
import { createPreviewUrlTool } from "./preview-url.js";
import { PanelCommandInput } from "./registry/tool-schemas.js";

type ToolResult = { content: Array<{ text: string }> };

function payload(result: unknown): Record<string, any> {
  return JSON.parse((result as ToolResult).content[0]!.text) as Record<string, any>;
}

async function panel(params: Record<string, unknown>): Promise<Record<string, any>> {
  return payload(await createPanelCommandTool().execute("p", params));
}

async function preview(params: Record<string, unknown>): Promise<Record<string, any>> {
  return payload(await createPreviewUrlTool().execute("v", params));
}

/** A HEAD/GET response carrying exactly the headers a case is about. */
function headers(values: Record<string, string>): Response {
  return new Response("", { status: 200, headers: values });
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
        providerId: "prov-1",
        templateId: "pin-control-template",
        templateIds: ["pin-control-template"],
        tool: "forge",
      });
      expect(result.error, `${command} is not accepted by the handler`).not.toBe(
        "unknown_command",
      );
    }
  });

  it("requires the arguments each command cannot act without", async () => {
    expect(await panel({ command: "flowdown.focus_step" })).toMatchObject({
      error: "missing_step_name",
    });
    expect(await panel({ command: "flowdown.open", workspaceId: "ws-1" })).toMatchObject({
      error: "missing_target",
    });
    expect(await panel({ command: "provider.approval" })).toMatchObject({
      error: "missing_provider_id",
    });
    expect(await panel({ command: "page.navigate" })).toMatchObject({ error: "missing_path" });
    expect(await panel({ command: "forge.select_template" })).toMatchObject({
      error: "missing_template_id",
    });
  });

  it("opens a flow only from a FLOW.md path, and answers with the canonical workspace id", async () => {
    expect(
      await panel({ command: "flowdown.open", workspaceId: "ws-1", path: "flows/a/notes.md" }),
    ).toMatchObject({ error: "bad_path" });

    const opened = await panel({
      command: "flowdown.open",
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
      await panel({ command: "flowdown.open", workspaceId: "ws-9", path: "flows/a/FLOW.md" }),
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
    expect(
      await panel({ command: "forge.select_template", templateId: "website-builder" }),
    ).toMatchObject({ error: "unknown_template" });
    expect(
      await panel({ command: "forge.select_template", templateId: "pin-control-template" }),
    ).toMatchObject({ action: "panel_command", templateId: "pin-control-template" });
  });

  it("lets the command through when the registry itself is unavailable", async () => {
    // Fail-open on purpose: the UI handles a 404 gracefully, and a registry
    // outage should not make the pane unusable.
    registry.unavailable = true;
    expect(
      await panel({ command: "forge.select_template", templateId: "website-builder" }),
    ).toMatchObject({ action: "panel_command" });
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

    expect(
      await panel({ command: "forge.gallery.filter", templateIds: ["no-such-pack", "nor-this"] }),
    ).toMatchObject({ error: "all_templates_unknown" });
  });

  it("carries every field the pane reads", async () => {
    const result = await panel({
      command: "panel.open",
      tool: "forge",
      domains: ["content"],
      templateIds: ["pin-control-template"],
    });
    expect(result).toMatchObject({
      action: "panel_command",
      command: "panel.open",
      tool: "forge",
      domains: ["content"],
      templateIds: ["pin-control-template"],
      message: "Dispatched panel command: panel.open.",
    });
  });
});

describe("preview_url embeddability probe", () => {
  it("requires a url", async () => {
    expect(await preview({})).toMatchObject({ error: "missing_url" });
  });

  it("defaults to wide and passes the pane's fields through", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(headers({})));

    expect(await preview({ url: "https://example.test/app" })).toMatchObject({
      action: "preview_url",
      url: "https://example.test/app",
      mode: "wide",
      cacheBust: false,
      embeddable: true,
    });
    expect(
      await preview({
        url: "https://example.test/app",
        mode: "standard",
        workspaceId: "ws-1",
        cacheBust: true,
      }),
    ).toMatchObject({ mode: "standard", workspaceId: "ws-1", cacheBust: true });
  });

  it("names the header that blocks the embed", async () => {
    for (const value of ["DENY", "SAMEORIGIN", "ALLOW-FROM https://other.test"]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(headers({ "x-frame-options": value })));
      const result = await preview({ url: "https://example.test/app" });
      expect(result, value).toMatchObject({
        embeddable: false,
        blockReason: "x-frame-options",
      });
      expect(result.blockHeader).toContain(value.toLowerCase());
      // A blocked embed is still a successful call: the operator gets a
      // fallback card, and the agent is told to offer a new tab.
      expect(result.action).toBe("preview_url");
      expect(result.message).toMatch(/blocks iframe embedding/);
    }
  });

  it("reads frame-ancestors, and treats a wildcard as permission", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        headers({ "content-security-policy": "default-src *; frame-ancestors 'self'" }),
      ),
    );
    expect(await preview({ url: "https://example.test/app" })).toMatchObject({
      embeddable: false,
      blockReason: "csp-frame-ancestors",
      blockHeader: "Content-Security-Policy: frame-ancestors 'self'",
    });

    for (const permissive of ["*", "https:", "http:"]) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          headers({ "content-security-policy": `frame-ancestors ${permissive}` }),
        ),
      );
      expect(await preview({ url: "https://example.test/app" }), permissive).toMatchObject({
        embeddable: true,
      });
    }
  });

  it("retries with GET when the origin refuses HEAD", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("HEAD not supported"))
      .mockResolvedValueOnce(headers({ "x-frame-options": "deny" }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await preview({ url: "https://example.test/app" })).toMatchObject({
      embeddable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: "HEAD" });
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: "GET" });
  });

  it("retries with GET on a 405 or 501 rather than reading those headers", async () => {
    for (const status of [405, 501]) {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response("", { status, headers: { "x-frame-options": "deny" } }))
        .mockResolvedValueOnce(headers({}));
      vi.stubGlobal("fetch", fetchMock);

      expect(await preview({ url: "https://example.test/app" }), String(status)).toMatchObject({
        embeddable: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }
  });

  it("fails open when the probe itself cannot run", async () => {
    // DNS, network or timeout: the iframe is allowed to try, because the worst
    // case is the silent failure that existed before the probe.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("getaddrinfo ENOTFOUND")));
    expect(await preview({ url: "https://example.test/app" })).toMatchObject({
      embeddable: true,
    });
  });
});
