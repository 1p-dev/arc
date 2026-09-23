/** @vitest-environment jsdom */

/**
 * The line under the new-chat greeting: sandboxed or imported.
 *
 * An imported agent gets its own line (operator, 2026-09-23), with a link icon
 * rather than the sandbox's lock, naming the installation the way the
 * Connections page does: the label somebody gave it, else the host it answers
 * at, never an id. A local agent gets nothing, a row the roster left
 * undescribed is not called remote, and the sandboxed line is as it was.
 *
 * Only the imported list is replaced; the naming is the real helper.
 */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { A2aImportedListResult } from "@/lib/a2a-connections";

const state = vi.hoisted(() => ({
  listed: { imported: [], peers: [], publications: [] } as unknown as A2aImportedListResult,
  calls: 0,
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({}) }));
vi.mock("@/gateway/a2aApi", () => ({
  a2aImportedList: () => {
    state.calls += 1;
    return Promise.resolve(state.listed);
  },
}));

import { NewChatAgentNote } from "@/components/chat/NewChatAgentNote";
import { newChatRemoteAgentNote } from "@/lib/a2a-connections";

const SANDBOXED = "This is a sandboxed agent: it can only do tasks you have allowed.";

function listedWith(label: string | undefined): A2aImportedListResult {
  return {
    imported: [
      {
        localAgentId: "mai",
        grantId: "grant-1",
        peerId: "peer-1",
        publicationId: "pub-1",
        dispatchable: true,
        createdAtMs: 1,
      },
    ],
    peers: [{ peerId: "peer-1", keyId: "key-1", label, isSelf: false, createdAtMs: 1 }],
    publications: [
      {
        publicationId: "pub-1",
        hostPeerId: "peer-1",
        isLocal: false,
        cardUrl: "https://agents.example.com/a2a/owner-private-id",
      },
    ],
  } as unknown as A2aImportedListResult;
}

const remoteNote = () => document.querySelector("[data-new-chat-remote-agent-note]");

beforeEach(() => {
  state.listed = { imported: [], peers: [], publications: [] } as unknown as A2aImportedListResult;
  state.calls = 0;
});

afterEach(() => {
  cleanup();
});

describe("the new-chat line for an imported agent", () => {
  it("names the installation by the label the Connections page shows, with the link icon", async () => {
    state.listed = listedWith("Acme");

    render(<NewChatAgentNote agent={{ id: "mai", executionKind: "a2a" }} visible />);

    expect(await screen.findByText(newChatRemoteAgentNote("Acme"))).toBeInTheDocument();
    expect(screen.getByText("Shared with you from Acme: it runs on their instance.")).toBeInTheDocument();
    const line = remoteNote();
    expect(line?.className).toContain("opacity-100");
    const icon = line?.querySelector("svg");
    expect(icon?.getAttribute("data-icon")).toBe("link-2");
    expect(icon?.getAttribute("class")).toContain("lucide-link");
    expect(screen.queryByText(SANDBOXED)).toBeNull();
  });

  it("falls back to the host it answers at, and never to an id", async () => {
    state.listed = listedWith(undefined);

    render(<NewChatAgentNote agent={{ id: "mai", executionKind: "a2a" }} visible />);

    expect(await screen.findByText(newChatRemoteAgentNote("agents.example.com"))).toBeInTheDocument();
    expect(remoteNote()?.textContent).not.toMatch(/peer-1|key-1|owner-private-id/);
  });

  it("holds its space, invisible, until the name is known", async () => {
    state.listed = listedWith("Acme");

    render(<NewChatAgentNote agent={{ id: "mai", executionKind: "a2a" }} visible />);

    expect(remoteNote()?.className).toContain("opacity-0");
    await waitFor(() => expect(remoteNote()?.className).toContain("opacity-100"));
  });

  it("says nothing for a local agent, and does not ask", () => {
    render(<NewChatAgentNote agent={{ id: "main", executionKind: "embedded" }} visible />);

    expect(remoteNote()).toBeNull();
    expect(document.body.textContent).toBe("");
    expect(state.calls).toBe(0);
  });

  it("says nothing for a row the roster left undescribed", () => {
    render(<NewChatAgentNote agent={{ id: "mai" }} visible />);

    expect(remoteNote()).toBeNull();
    expect(document.body.textContent).toBe("");
    expect(state.calls).toBe(0);
  });
});

describe("the new-chat line for a sandboxed agent", () => {
  it("is unchanged: the lock and the same sentence, and no remote line", () => {
    render(<NewChatAgentNote agent={{ id: "testy", sandbox: true, executionKind: "embedded" }} visible />);

    expect(screen.getByText(SANDBOXED)).toBeInTheDocument();
    expect(remoteNote()).toBeNull();
    expect(document.querySelector("svg")?.getAttribute("class")).toContain("lucide-lock");
    expect(state.calls).toBe(0);
  });

  it("stays behind the greeting's font gate", () => {
    render(<NewChatAgentNote agent={{ id: "testy", sandbox: true, executionKind: "embedded" }} visible={false} />);

    expect(screen.getByText(SANDBOXED).parentElement?.className).toContain("opacity-0");
  });
});
