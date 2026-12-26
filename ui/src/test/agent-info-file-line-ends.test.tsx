/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { base64ToBytes } from "@/lib/file-mime";
import { InfoTab } from "@/pages/agents/InfoTab";

/**
 * The agent page's files through the real rich editor, which agent-detail-info-files.test.tsx replaces with a text box.
 * Given a text with carriage returns the editor rewrote the Markdown of every block on save: `*` lists became `-`,
 * `__bold__` became `**bold**`, tables were laid out again.
 */

afterEach(cleanup);

const ROLE = "# Role\n\n* star one\n* star two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n__bold__ text\n\nLast\n";

function bytesToBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
}

/** Opens ROLE.md holding `text`, adds a rule in the rich editor, saves, and gives back what was written. */
async function addRuleAndSave(text: string): Promise<string> {
  const request = vi.fn((method: string, params?: { path?: string; contentBase64?: string }) => {
    if (method === "workspace.files.download") {
      return Promise.resolve({ ok: true, payload: { contentBase64: bytesToBase64(new TextEncoder().encode(text)) } });
    }
    return Promise.resolve({ ok: true, payload: { path: params?.path } });
  });
  render(
    <MemoryRouter>
      <GatewayContext.Provider value={{ status: "connected", request } as never}>
        <InfoTab workspaceId="ws-agent" agentName="Robin" activeFile="ROLE.md" />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  await screen.findByRole("heading", { name: "Role" });
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  fireEvent.mouseDown(await screen.findByTitle("Horizontal rule"));
  await waitFor(() => expect(document.querySelector("[data-slate-editor] hr")).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: /save/i }));
  const upload = await waitFor(() => {
    const call = request.mock.calls.find(([method]) => method === "workspace.files.upload");
    expect(call).toBeDefined();
    return call;
  });
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(base64ToBytes(upload?.[1]?.contentBase64 ?? ""));
}

describe("one edit in the rich editor leaves the rest of the file as it was", () => {
  it.each([
    ["LF", ROLE],
    ["CR LF", ROLE.replace(/\n/g, "\r\n")],
    ["mixed line ends", ROLE.replace("# Role\n", "# Role\r\n").replace("star one\n", "star one\r\n")],
    ["a byte-order mark and CR LF", `\uFEFF${ROLE.replace(/\n/g, "\r\n")}`],
  ])("%s", async (_label, text) => {
    const saved = await addRuleAndSave(text);
    // The rule goes in after the last block; everything up to there is the file's own.
    const kept = text.trimEnd();
    expect(saved.slice(0, kept.length)).toBe(kept);
    expect(saved.length).toBeGreaterThan(text.length);
  });
});
