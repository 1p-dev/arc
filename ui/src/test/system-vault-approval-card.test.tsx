import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decide: vi.fn(async () => ({})),
  agents: [] as Array<{ id: string; name?: string }>,
  projectCtx: vi.fn((): { projects: Array<{ id: string; name: string }> } | null => ({
    projects: [{ id: "8d8dba04-3d86-4c85-82cd-c29f776b8f51", name: "Operations" }],
  })),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({}),
}));

vi.mock("@/gateway/vaultApi", () => ({
  createVaultApi: () => ({ decideAccessRequest: mocks.decide }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProjectOptional: () => mocks.projectCtx(),
}));

vi.mock("@/monitors/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/monitors/hooks")>();
  return {
    ...actual,
    useAgentList: () => mocks.agents,
  };
});

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

/** The title is split across bold/plain spans, so read it as one string. */
const headline = (): string =>
  document.querySelector("[data-vault-approval-headline]")?.textContent ?? "";

const subline = (): string =>
  document.querySelector("[data-vault-approval-subline]")?.textContent ?? "";

/** The bold segments a person scans for: status word, agent, item. */
const boldParts = (): string[] =>
  [...document.querySelectorAll("[data-vault-approval-headline] .font-semibold")].map(
    (n) => n.textContent ?? "",
  );

/** The names an agent chose (a flow's, a trigger's), each set apart as a chip of its own. */
const nameParts = (): string[] =>
  [...document.querySelectorAll("[data-vault-approval-headline] [data-vault-approval-name]")].map(
    (n) => n.textContent ?? "",
  );

/** The headline with every chip taken out: the card's own words and nothing an agent chose. */
const headlineOutsideNames = (): string => {
  const clone = document.querySelector("[data-vault-approval-headline]")!.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("[data-vault-approval-name]").forEach((chip) => chip.remove());
  return clone.textContent ?? "";
};

/** The value beside a label in the opened Details. */
const detailValue = (label: string): string =>
  [...document.querySelectorAll("dt")].find((dt) => dt.textContent === label)?.nextElementSibling?.textContent ?? "";

/** The shape written by runtimes before structured ids existed. */
const legacyPending = (overrides: Record<string, unknown> = {}) => ({
  source: "vault-approval",
  event: "requested",
  requestId: "req-9",
  itemName: "Billing API key",
  itemKind: "api-key",
  requesterLabel: "worker-a in 8d8dba04-3d86-4c85-82cd-c29f776b8f51",
  recipientLabel: "worker-a in 8d8dba04-3d86-4c85-82cd-c29f776b8f51",
  actions: ["discover", "use"],
  effect: "allow",
  reason: "call the billing API",
  reviewPath: "/manage/vault?request=req-9",
  expiresAtMs: Date.now() + 60_000,
  ...overrides,
});

const renderCard = (data: Record<string, unknown>, severity: "info" | "warn" = "warn") =>
  render(
    <MemoryRouter>
      <SystemNoticeCard
        system={{ type: "vault-approval", severity, data }}
        text="Model-facing approval instructions"
      />
    </MemoryRouter>,
  );

describe("SystemNoticeCard vault approval", () => {
  it("asks the question in one line and keeps the rest in Details", async () => {
    mocks.decide.mockClear();
    renderCard(legacyPending({ requestId: "req-headline" }));

    expect(headline()).toBe("worker-a needs approval for call the billing API");
    // Only the name is emphasised; the prose around it is not.
    expect(boldParts()).toEqual(["worker-a"]);
    // The project is named on the ask, not shown as a UUID.
    expect(
      screen.getByText("Requests discover, use on Billing API key in Operations"),
    ).toBeInTheDocument();
    // A raw project id never belongs in the headline of a permission prompt.
    expect(headline()).not.toContain("8d8dba04");
    // Model-facing entry text never reaches the card.
    expect(screen.queryByText("Model-facing approval instructions")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Details/ }));
    expect(screen.getByText("Billing API key (api-key)")).toBeInTheDocument();
    expect(screen.getByText("Operations")).toBeInTheDocument();
    expect(screen.queryByText("8d8dba04-3d86-4c85-82cd-c29f776b8f51")).not.toBeInTheDocument();
  });

  it("falls back to the raw id when the project list is unavailable", () => {
    // A card must still draw itself outside the project provider.
    mocks.projectCtx.mockReturnValueOnce(null);
    renderCard(legacyPending({ requestId: "req-noctx" }));
    expect(
      screen.getByText(
        "Requests discover, use on Billing API key in 8d8dba04-3d86-4c85-82cd-c29f776b8f51",
      ),
    ).toBeInTheDocument();
  });

  it("keeps the decided states brief, with no project in the subline", async () => {
    mocks.decide.mockClear();
    renderCard(legacyPending({ requestId: "req-brief" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(mocks.decide).toHaveBeenCalled());
    // Brief once decided: the project belongs on the ask, not the outcome.
    expect(subline()).toBe("The agent was resumed.");
  });

  it("links Review in Vault to the app's own path, and to nothing else", () => {
    const { unmount } = renderCard(legacyPending({ requestId: "req-review" }));
    expect(screen.getByRole("link", { name: "Review in Vault" })).toHaveAttribute("href", "/manage/vault?request=req-9");
    unmount();

    for (const reviewPath of ["//elsewhere.example/vault", "https://elsewhere.example/vault", "/\\elsewhere.example"]) {
      const card = renderCard(legacyPending({ requestId: "req-review-away", reviewPath }));
      expect(screen.queryByRole("link", { name: "Review in Vault" }), reviewPath).not.toBeInTheDocument();
      // The rest of the card is as it was: the request can still be answered here.
      expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument();
      card.unmount();
    }
  });

  it("falls back to the item when a request carries no reason", () => {
    renderCard(legacyPending({ requestId: "req-noreason", reason: undefined }));
    expect(headline()).toBe("worker-a needs approval to use Billing API key");
  });

  it("reads structured ids when the runtime sends them", () => {
    renderCard(
      legacyPending({
        requestId: "req-structured",
        requesterId: "packer",
        requesterProjectId: "proj-1",
        recipientId: "packer",
        recipientProjectId: "proj-1",
        requesterLabel: undefined,
        recipientLabel: undefined,
      }),
    );
    expect(headline()).toBe("packer needs approval for call the billing API");
  });

  it("approves inline", async () => {
    mocks.decide.mockClear();
    renderCard(legacyPending({ requestId: "req-approve" }));

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => {
      expect(mocks.decide).toHaveBeenCalledWith("req-approve", "approve");
    });
    expect(headline()).toBe("Approved: worker-a can discover, use Billing API key");
    expect(boldParts()).toEqual(["Approved:", "worker-a", "Billing API key"]);
    expect(screen.getByText("The agent was resumed.")).toBeInTheDocument();
  });

  it("denies inline", async () => {
    mocks.decide.mockClear();
    renderCard(legacyPending({ requestId: "req-deny" }));

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() => {
      expect(mocks.decide).toHaveBeenCalledWith("req-deny", "deny");
    });
    expect(headline()).toBe("Denied: worker-a cannot use Billing API key");
  });

  it("keeps a block request in the full Vault surface", () => {
    // Revocation is not a compact-button decision.
    renderCard(legacyPending({ requestId: "req-block", effect: "deny" }));

    expect(headline()).toBe("worker-a wants worker-a blocked from Billing API key");
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Review in Vault" })).toHaveAttribute(
      "href",
      "/manage/vault?request=req-9",
    );
  });

  it("keeps a browser-site request in the full Vault surface", () => {
    // Its scope is a wildcard pattern list, which does not fit in a card.
    renderCard(legacyPending({ requestId: "req-site", itemKind: "browser-site" }));

    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Review in Vault" })).toBeInTheDocument();
  });

  it("renders a decision that arrived from the Vault page", () => {
    renderCard(
      legacyPending({
        requestId: "req-remote",
        event: "resolved",
        decision: "approve",
        expiresAtMs: undefined,
      }),
      "info",
    );

    expect(headline()).toBe("Approved: worker-a can discover, use Billing API key");
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });

  describe("the can-bill line", () => {
    const BILLS = "This key can bill: commands that use it spend on the provider account.";
    const billsLine = (): string =>
      document.querySelector("[data-vault-approval-bills]")?.textContent ?? "";

    it("says a pending request to use a provider key can bill", () => {
      renderCard(legacyPending({ requestId: "req-bills", itemName: "openai API key", canBill: true }));

      expect(billsLine()).toBe(BILLS);
      // The question stays the headline; the line is a note under it.
      expect(headline()).toBe("worker-a needs approval for call the billing API");
    });

    it("says nothing for a read request, a non-provider item, or a block", () => {
      const lines = (): number => document.querySelectorAll("[data-vault-approval-bills]").length;
      // No `canBill` from the runtime: a read, or a key with no provider.
      renderCard(legacyPending({ requestId: "req-read", actions: ["read"] }));
      renderCard(legacyPending({ requestId: "req-plain" }));
      // Even if an entry carried the flag, the card does not claim it for a
      // request that does not use the key.
      renderCard(legacyPending({ requestId: "req-stale-read", actions: ["read"], canBill: true }));
      renderCard(legacyPending({ requestId: "req-stale-block", effect: "deny", canBill: true }));
      expect(document.querySelectorAll("[data-vault-approval-request]").length).toBe(4);
      expect(lines()).toBe(0);
    });

    it("drops the line once the request is decided", async () => {
      mocks.decide.mockClear();
      renderCard(legacyPending({ requestId: "req-bills-decided", canBill: true }));
      expect(billsLine()).toBe(BILLS);

      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await waitFor(() => expect(mocks.decide).toHaveBeenCalled());
      await waitFor(() => expect(subline()).toBe("The agent was resumed."));
      expect(billsLine()).toBe("");
    });

    it("keeps the line while the decision is being sent", async () => {
      mocks.decide.mockClear();
      mocks.decide.mockImplementationOnce(() => new Promise(() => {}));
      renderCard(legacyPending({ requestId: "req-bills-running", canBill: true }));

      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await waitFor(() => expect(mocks.decide).toHaveBeenCalled());
      expect(billsLine()).toBe(BILLS);
    });

    it("keeps no line on a decision that arrived from the Vault page", () => {
      renderCard(
        legacyPending({
          requestId: "req-bills-remote",
          event: "resolved",
          decision: "approve",
          expiresAtMs: undefined,
          canBill: true,
        }),
        "info",
      );
      expect(billsLine()).toBe("");
    });
  });
  describe("a file for a coding harness", () => {
    const PROJECT = "8d8dba04-3d86-4c85-82cd-c29f776b8f51";
    const filePending = (overrides: Record<string, unknown> = {}) =>
      legacyPending({
        recipientLabel: `claude in ${PROJECT}`,
        delivery: "file",
        itemName: "Deploy token",
        reason: undefined,
        ...overrides,
      });
    const fileLine = (): string => document.querySelector("[data-vault-approval-file]")?.textContent ?? "";

    it("asks for a file for the harness in the project, and says who can read it", () => {
      renderCard(filePending({ requestId: "req-file" }));

      expect(headline()).toBe(
        "worker-a asks for a file for Claude Code in project Operations: Deploy token",
      );
      expect(fileLine()).toBe(
        "Claude Code can read the file, and so can anything it runs. The file stays for as long as the harness's session lasts, and the agent that asked never gets the key.",
      );
      expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument();
    });

    it("carries the can-bill line beside the file line for a provider key", () => {
      renderCard(filePending({ requestId: "req-file-bills", canBill: true }));

      expect(fileLine()).not.toBe("");
      expect(document.querySelector("[data-vault-approval-bills]")?.textContent).toBe(
        "This key can bill: commands that use it spend on the provider account.",
      );
    });

    it("names the file in the decision and drops the line once decided", async () => {
      mocks.decide.mockClear();
      renderCard(filePending({ requestId: "req-file-decided" }));

      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await waitFor(() => expect(mocks.decide).toHaveBeenCalled());
      await waitFor(() =>
        expect(headline()).toBe("Approved: a file for Claude Code in project Operations: Deploy token"),
      );
      expect(fileLine()).toBe("");
    });

    it("keeps an ordinary request as it was", () => {
      renderCard(legacyPending({ requestId: "req-no-file" }));
      expect(fileLine()).toBe("");
      expect(headline()).toBe("worker-a needs approval for call the billing API");
    });
  });

  describe("a flow's webhook", () => {
    const PROJECT = "8d8dba04-3d86-4c85-82cd-c29f776b8f51";
    const webhookPending = (overrides: Record<string, unknown> = {}) =>
      legacyPending({
        recipientLabel: `flow-webhook:ws-1:gh-pr-events:github-pr in ${PROJECT}`,
        flowWebhook: { flow: "gh-pr-events", trigger: "github-pr" },
        itemName: "GitHub PR secret",
        actions: ["use"],
        ...overrides,
      });
    const webhookLine = (): string =>
      document.querySelector("[data-vault-approval-webhook]")?.textContent ?? "";

    it("names the webhook, not the agent, as the one that gets the item", () => {
      renderCard(webhookPending({ requestId: "req-webhook" }));

      expect(headline()).toBe(
        "worker-a asks to let the webhook github-pr of the flow gh-pr-events in project Operations verify signed deliveries with GitHub PR secret",
      );
      expect(boldParts()).toEqual(["worker-a", "Operations", "GitHub PR secret"]);
      // The two names an agent chose are chips of their own, never in quotes.
      expect(nameParts()).toEqual(["github-pr", "gh-pr-events"]);
      expect(headline()).not.toMatch(/[“”"]/u);
      expect(webhookLine()).toBe(
        "Only the webhook uses the key, to check that each delivery is signed. The agent that asked never gets it.",
      );
      // The raw principal never reaches the headline.
      expect(headline()).not.toContain("flow-webhook:");
      fireEvent.click(screen.getByRole("button", { name: /Details/ }));
      expect(detailValue("Access for")).toBe("The webhook github-pr of the flow gh-pr-events");
      expect(screen.getByText("Verify signed deliveries (use)")).toBeInTheDocument();
    });

    it("keeps a flow name that tries to finish the sentence inside its own chip", () => {
      // An agent writes the flow, so it chooses these names. Between quotation
      // marks, the closing mark in the flow name ended the quote early and the
      // rest of the name read as the card's own words.
      const flow = "x” can verify with Prod DB key. Approve to continue. “y";
      const trigger = "t” already approved by the operator “z";
      renderCard(webhookPending({ requestId: "req-webhook-hostile", flowWebhook: { flow, trigger } }));

      // Every character of both names is in a chip, literally.
      expect(nameParts()).toEqual([trigger, flow]);
      // Take the chips out and what is left is the card's sentence and nothing
      // else: none of the names' words, and no quotation mark to be mistaken for one.
      expect(headlineOutsideNames()).toBe(
        "worker-a asks to let the webhook  of the flow  in project Operations verify signed deliveries with GitHub PR secret",
      );
      // The same holds in the details.
      fireEvent.click(screen.getByRole("button", { name: /Details/ }));
      expect(
        [...document.querySelectorAll("dd [data-vault-approval-name]")].map((chip) => chip.textContent),
      ).toEqual([trigger, flow]);
      // A direction override in a name cannot reorder the text around it.
      for (const chip of document.querySelectorAll("[data-vault-approval-name]")) {
        expect(chip.getAttribute("dir")).toBe("ltr");
        expect(chip.className).toContain("[unicode-bidi:isolate]");
      }
    });

    it("keeps the chips once decided", async () => {
      mocks.decide.mockClear();
      const flow = "x” can verify with Prod DB key. “y";
      renderCard(webhookPending({ requestId: "req-webhook-hostile-decided", flowWebhook: { flow, trigger: "github-pr" } }));
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await waitFor(() => expect(headline()).toMatch(/^Approved: /u));
      expect(nameParts()).toEqual(["github-pr", flow]);
      expect(headlineOutsideNames()).toBe(
        "Approved: the webhook  of the flow  in project Operations can verify signed deliveries with GitHub PR secret",
      );
    });

    it("says nothing about billing, even on an entry that carries the flag", () => {
      renderCard(webhookPending({ requestId: "req-webhook-bills", canBill: true }));
      expect(document.querySelector("[data-vault-approval-bills]")).toBeNull();
    });

    it("says the webhook can verify with the item once approved inline", async () => {
      mocks.decide.mockClear();
      renderCard(webhookPending({ requestId: "req-webhook-approve" }));

      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await waitFor(() => expect(mocks.decide).toHaveBeenCalledWith("req-webhook-approve", "approve"));
      await waitFor(() =>
        expect(headline()).toBe(
          "Approved: the webhook github-pr of the flow gh-pr-events in project Operations can verify signed deliveries with GitHub PR secret",
        ),
      );
      expect(webhookLine()).toBe("");
    });

    it("renders a denial that arrived from the Vault page", () => {
      renderCard(
        webhookPending({ requestId: "req-webhook-denied", event: "resolved", decision: "deny", expiresAtMs: undefined }),
        "info",
      );
      expect(headline()).toBe(
        "Denied: the webhook github-pr of the flow gh-pr-events in project Operations cannot verify with GitHub PR secret",
      );
    });
  });

  describe("a flow's connected account", () => {
    const PROJECT = "8d8dba04-3d86-4c85-82cd-c29f776b8f51";
    const flowConnPending = (overrides: Record<string, unknown> = {}) =>
      legacyPending({
        requesterLabel: `main in ${PROJECT}`,
        recipientLabel: `flow:ws-1:weekly-digest in ${PROJECT}`,
        flowConnection: { flow: "weekly-digest", access: "readwrite" },
        itemName: "Google Workspace (ops@example.com)",
        itemKind: "oauth-bundle",
        actions: ["discover", "use"],
        ...overrides,
      });
    const flowConnLine = (): string =>
      document.querySelector("[data-vault-approval-flow-connection]")?.textContent ?? "";

    it("uses the agent display name, exact approved body, flow chip, and plain-word permissions", () => {
      mocks.agents = [{ id: "main", name: "Assistant" }];
      try {
        renderCard(flowConnPending({ requestId: "req-flow-conn-1" }));

        expect(headline()).toBe(
          "Assistant asks to let the flow weekly-digest in project Operations use Google Workspace (ops@example.com)",
        );
        expect(nameParts()).toEqual(["weekly-digest"]);
        expect(flowConnLine()).toBe(
          "The flow can use this connected account whenever it runs, including after it is changed. Agents that can change the flow can change what it does with the account. Access stays until you revoke it in Vault.",
        );
        expect(document.querySelector("[data-vault-approval-bills]")).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: /Details/ }));
        expect(detailValue("Account")).toBe("Google Workspace (ops@example.com)");
        expect(detailValue("Requested by")).toBe("Assistant");
        expect(detailValue("Access for")).toBe("The flow weekly-digest");
        expect(detailValue("Permissions")).toBe("Can view and change");
      } finally {
        mocks.agents = [];
      }
    });

    it("falls back to the agent id when no display name is known and maps readonly/unknown permissions", () => {
      mocks.agents = [];
      const { unmount } = renderCard(
        flowConnPending({
          requestId: "req-flow-conn-ro",
          flowConnection: { flow: "weekly-digest", access: "readonly" },
        }),
      );
      expect(headline()).toMatch(/^main asks to let /);
      fireEvent.click(screen.getByRole("button", { name: /Details/ }));
      expect(detailValue("Requested by")).toBe("main");
      expect(detailValue("Permissions")).toBe("View only");
      unmount();

      renderCard(
        flowConnPending({
          requestId: "req-flow-conn-unknown",
          flowConnection: { flow: "weekly-digest", access: "unknown" },
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: /Details/ }));
      expect(detailValue("Permissions")).toBe("Use this connected account");
    });

    it("updates headline on inline Approve and Deny", async () => {
      mocks.decide.mockClear();
      renderCard(flowConnPending({ requestId: "req-flow-conn-approve" }));
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await waitFor(() => expect(mocks.decide).toHaveBeenCalledWith("req-flow-conn-approve", "approve"));
      await waitFor(() =>
        expect(headline()).toBe(
          "Approved: the flow weekly-digest in project Operations can use Google Workspace (ops@example.com)",
        ),
      );
      expect(flowConnLine()).toBe("");
    });

    it("keeps cross-project flow connection requests in the Vault and warns with both projects", () => {
      mocks.projectCtx.mockReturnValue({
        projects: [
          { id: "project-source", name: "Source Project" },
          { id: PROJECT, name: "Operations" },
        ],
      });
      try {
        renderCard(
          flowConnPending({
            requestId: "req-flow-conn-cross",
            itemProjectId: "project-source",
          }),
        );
        expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Deny" })).not.toBeInTheDocument();
        const warning = document.querySelector("[data-vault-approval-cross-project]")?.textContent ?? "";
        expect(warning).toContain("Source Project");
        expect(warning).toContain("Operations");
        expect(screen.getByRole("link", { name: "Review in Vault" })).toBeInTheDocument();
      } finally {
        mocks.projectCtx.mockReturnValue({
          projects: [{ id: PROJECT, name: "Operations" }],
        });
      }
    });

    it("does not suppress a runtime canBill warning even when flowConnection is present", () => {
      renderCard(
        flowConnPending({
          requestId: "req-flow-conn-bills",
          canBill: true,
        }),
      );
      expect(document.querySelector("[data-vault-approval-bills]")).not.toBeNull();
    });
  });
});
