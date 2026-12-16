import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { createOperatorAskTool } from "../agents/tools/operator/ask.js";
import {
  markInboxWritingSkillConfirmedForTests,
  resetInboxWritingGateForTests,
} from "../agents/tools/operator/inbox-writing-gate.js";
import { createQuestionsTool } from "../agents/tools/operator/questions.js";
import { createUiTools } from "../agents/tools/ui-show.js";
import { LIMITS } from "../canon/a2ui-chat-catalogue.mjs";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { createUiInstancesStore } from "../ui-cards/store.js";
import type { CardSpec, ValidateCardStructure } from "../ui-cards/types.js";
import {
  checkCardWorkspaceLinksAccess,
  checkOperatorTextWorkspaceLinksAccess,
  collectCardWorkspaceLinks,
  extractWorkspaceLinksFromText,
  parseCardWorkspaceLink,
  type WorkspaceLinkAccessChecker,
} from "./card-workspace-links.js";

describe("card-workspace-links", () => {
  it("parses valid workspace:// hrefs and refuses malformed or traversal links", () => {
    expect(parseCardWorkspaceLink("workspace://ws-1/arc/coding-setup.md")).toEqual({
      href: "workspace://ws-1/arc/coding-setup.md",
      workspaceId: "ws-1",
      relativePath: "arc/coding-setup.md",
    });
    expect(parseCardWorkspaceLink("workspace://ws-1/docs/My%20File%20%281%29.pdf?preview=wide")).toEqual({
      href: "workspace://ws-1/docs/My%20File%20%281%29.pdf?preview=wide",
      workspaceId: "ws-1",
      relativePath: "docs/My File (1).pdf",
    });
    expect(parseCardWorkspaceLink("workspace://ws-1/skills/")).toEqual({
      href: "workspace://ws-1/skills/",
      workspaceId: "ws-1",
      relativePath: "skills",
    });
    expect(parseCardWorkspaceLink("workspace://ws-1")).toEqual({
      href: "workspace://ws-1",
      workspaceId: "ws-1",
    });
    expect(parseCardWorkspaceLink("workspace://ws-1/../secret.md")).toBeNull();
    expect(parseCardWorkspaceLink("workspace://ws-1/%2e%2e/secret.md")).toBeNull();
    expect(parseCardWorkspaceLink("workspace:///etc/passwd")).toBeNull();
    expect(parseCardWorkspaceLink("https://example.com")).toBeNull();
  });

  it("extracts markdown and bare workspace:// links from question prose, deduplicated", () => {
    const links = extractWorkspaceLinksFromText(
      "Review [skill](workspace://ws-a/skills/router/SKILL.md) and workspace://ws-b/docs/plan.md. Repeat: workspace://ws-a/skills/router/SKILL.md.",
    );
    expect(links).toEqual([
      {
        href: "workspace://ws-a/skills/router/SKILL.md",
        workspaceId: "ws-a",
        relativePath: "skills/router/SKILL.md",
      },
      {
        href: "workspace://ws-b/docs/plan.md",
        workspaceId: "ws-b",
        relativePath: "docs/plan.md",
      },
    ]);
  });

  it("collects literal, bound, repeated-list and markdown workspace:// links from a card", () => {
    const spec: CardSpec = {
      root: "root",
      components: [
        { id: "root", component: "Column", children: ["literal", "card", "text", "list"] },
        { id: "literal", component: "Link", href: "workspace://ws-1/a.md", label: "A" },
        { id: "card", component: "Card", href: { path: "/docHref" }, child: "body" },
        { id: "body", component: "Text", text: "Body" },
        { id: "text", component: "Text", text: "See [note](workspace://ws-2/notes/b.md)." },
        { id: "list", component: "List", children: { componentId: "row", path: "/items" } },
        { id: "row", component: "Link", href: { path: "href" }, label: { path: "name" } },
      ],
    };
    const data = {
      docHref: "workspace://ws-3/doc.pdf",
      items: [
        { name: "PR", href: "https://github.com/1p-dev/arc/pull/1" },
        { name: "Plan", href: "workspace://ws-4/plan.md" },
      ],
    };
    expect(collectCardWorkspaceLinks(spec, data)).toEqual([
      { path: "/components/1/href", href: "workspace://ws-1/a.md", workspaceId: "ws-1", relativePath: "a.md" },
      { path: "/data/docHref", href: "workspace://ws-3/doc.pdf", workspaceId: "ws-3", relativePath: "doc.pdf" },
      {
        path: "/components/4/text",
        href: "workspace://ws-2/notes/b.md",
        workspaceId: "ws-2",
        relativePath: "notes/b.md",
      },
      { path: "/data/items/1/href", href: "workspace://ws-4/plan.md", workspaceId: "ws-4", relativePath: "plan.md" },
    ]);
  });

  it("refuses cards and questions linking a workspace the caller cannot access", async () => {
    const checker = vi.fn<WorkspaceLinkAccessChecker>(async (link) =>
      link.workspaceId === "ws-allowed"
        ? { ok: true }
        : {
            ok: false,
            code: "workspace_in_another_project",
            message: `'${link.workspaceId}' belongs to another project`,
          },
    );

    const spec: CardSpec = {
      root: "root",
      components: [
        { id: "root", component: "Column", children: ["ok", "bad"] },
        { id: "ok", component: "Link", href: "workspace://ws-allowed/doc.md", label: "Doc" },
        { id: "bad", component: "Link", href: "workspace://ws-other/secret.md", label: "Secret" },
      ],
    };
    const errors = await checkCardWorkspaceLinksAccess(
      { spec, data: {} },
      { agentId: "main", projectId: "p1" },
      checker,
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ path: "/components/2/href" });
    expect(errors[0].message).toContain("ws-other");

    const okText = await checkOperatorTextWorkspaceLinksAccess(
      ["Ship?", "Read [doc](workspace://ws-allowed/doc.md)"],
      { agentId: "main", projectId: "p1" },
      checker,
    );
    expect(okText).toEqual({ ok: true });

    const deniedText = await checkOperatorTextWorkspaceLinksAccess(
      ["Ship?", "Read [secret](workspace://ws-other/secret.md)"],
      { agentId: "main", projectId: "p1" },
      checker,
    );
    expect(deniedText).toEqual({
      ok: false,
      code: "workspace_in_another_project",
      message: "'ws-other' belongs to another project",
    });
  });

  it("refuses ui_show and ui_update when a workspace:// link targets an inaccessible workspace", async () => {
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    migration.run({ db, log: { info() {}, warn() {} } });
    const store = createUiInstancesStore({ db, now: () => 1_700_000_000_000 });
    const passThrough: ValidateCardStructure = (input) => ({
      ok: true,
      card: { ...(input as CardSpec), version: "v0.9.1" },
    });
    const checker: WorkspaceLinkAccessChecker = async (link) =>
      link.workspaceId === "ws-allowed"
        ? { ok: true }
        : {
            ok: false,
            code: "workspace_in_another_project",
            message: `'${link.workspaceId}' belongs to another project`,
          };

    const tools = createUiTools({
      validate: passThrough,
      store,
      now: () => 1_700_000_000_000,
      limits: LIMITS,
      catalogue: "player-one-chat@1",
      locateTranscript: () => null,
      resolveProjectId: () => "proj-1",
      newId: () => "ui_ws_gate_test_1",
      checkWorkspaceLinks: (card, ctx) =>
        checkCardWorkspaceLinksAccess(card, { agentId: ctx.agentId, sessionKey: ctx.sessionKey }, checker),
    });

    const ctx = { sessionKey: "agent:main:main", agentId: "main", messageChannel: "webchat" };
    const deniedShow = JSON.parse(
      (
        await tools.uiShow(ctx).execute("c1", {
          title: "Secret link",
          components: [
            { id: "root", component: "Column", children: ["l"] },
            { id: "l", component: "Link", href: "workspace://ws-other/secret.md", label: "Secret" },
          ],
          data: {},
        })
      ).content[0].text,
    ) as { error?: string; errors?: Array<{ path: string }> };
    expect(deniedShow.error).toBe("ui_invalid");
    expect(deniedShow.errors?.[0]?.path).toBe("/components/1/href");
    expect(store.get("ui_ws_gate_test_1")).toBeNull();

    const allowedShow = JSON.parse(
      (
        await tools.uiShow(ctx).execute("c2", {
          title: "Allowed link",
          components: [
            { id: "root", component: "Column", children: ["l"] },
            { id: "l", component: "Link", href: { path: "/doc" }, label: "Doc" },
          ],
          data: { doc: "workspace://ws-allowed/doc.md" },
        })
      ).content[0].text,
    ) as { uiId?: string };
    expect(allowedShow.uiId).toBe("ui_ws_gate_test_1");

    const deniedUpdate = JSON.parse(
      (
        await tools.uiUpdate(ctx).execute("c3", {
          uiId: "ui_ws_gate_test_1",
          patches: [{ op: "set", path: "/doc", value: "workspace://ws-other/secret.md" }],
        })
      ).content[0].text,
    ) as { error?: string; errors?: Array<{ path: string }> };
    expect(deniedUpdate.error).toBe("ui_invalid");
    expect(deniedUpdate.errors?.[0]?.path).toBe("/data/doc");
    expect(store.get("ui_ws_gate_test_1")?.data).toEqual({ doc: "workspace://ws-allowed/doc.md" });
  });

  it("refuses questions and operator_ask when linking an inaccessible workspace", async () => {
    const deny: WorkspaceLinkAccessChecker = async () => ({
      ok: false,
      code: "workspace_in_another_project",
      message: "'ws-other' belongs to another project",
    });

    markInboxWritingSkillConfirmedForTests("agent:main:main");
    try {
      const questions = createQuestionsTool(
        "main",
        "agent:main:main",
        { agentId: "main", sessionKey: "agent:main:main" },
        deny,
      );
      const asked = JSON.parse(
        (
          await questions.execute("q1", {
            action: "ask",
            question: "Approve?",
            context: "See [secret](workspace://ws-other/secret.md)",
          })
        ).content[0].text,
      ) as { ok?: boolean; error?: string };
      expect(asked).toMatchObject({ ok: false, error: "workspace_access_denied" });

      const updated = JSON.parse(
        (
          await questions.execute("q2", {
            action: "update",
            requestId: "req-1",
            context: "See workspace://ws-other/secret.md",
          })
        ).content[0].text,
      ) as { ok?: boolean; error?: string };
      expect(updated).toMatchObject({ ok: false, error: "workspace_access_denied" });
    } finally {
      resetInboxWritingGateForTests();
    }

    const askTool = createOperatorAskTool(
      "main",
      "agent:main:main",
      { agentId: "main", sessionKey: "agent:main:main" },
      deny,
    );
    const askRes = JSON.parse(
      (
        await askTool.execute("a1", {
          question: "Approve?",
          context: "See [secret](workspace://ws-other/secret.md)",
        })
      ).content[0].text,
    ) as { ok?: boolean; error?: string };
    expect(askRes).toMatchObject({ ok: false, error: "workspace_access_denied" });
  });
});
