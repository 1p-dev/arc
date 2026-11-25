/** @vitest-environment jsdom */
// Esc pressed the moment the picture viewer appears closes it (the 25 Nov 2026 rehearsal battery: the ui lane's
// `markdown-picture-zoom.test.tsx` "Esc closes it" failed 1 run in about 50 with the dialog still open). The viewer
// listened for Esc from an effect that runs after the commit, and its first open is a lazily loaded chunk committed
// outside any `act`: a press between the dialog's appearing and that effect was lost, in a browser as much as in a test.
//
// Its own file on purpose: only the first open in a module loads the chunk, so it must be the first open here.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";

const gateway = vi.hoisted(() => ({
  httpBaseUrl: "https://gateway.example.test",
  token: "test-token",
  signedUrl: vi.fn(async (url: string) => `${url}&sig=signed`),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
}));

const OPEN = { timeout: 10_000 };
const WS = "82b15f74-0491-4c60-b2b7-d8593d3bc6f9";
const PICTURE = `![Daedalus](workspace://${WS}/media/generated/daedalus.png)`;

afterEach(() => {
  cleanup();
});

describe("the picture viewer's first frame", () => {
  it("closes on an Esc pressed as the dialog appears, before anything after the commit has run", async () => {
    render(<MarkdownText text={`Here he is:\n\n${PICTURE}`} />);
    const opener = await screen.findByRole("button", { name: "Open Daedalus" }, OPEN);

    // Pressed in the microtask right after the dialog's node is inserted: before React's passive effects run.
    let pressed = false;
    const watch = new MutationObserver(() => {
      const dialog = document.querySelector('[role="dialog"]');
      if (dialog && !pressed) {
        pressed = true;
        dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      }
    });
    watch.observe(document.body, { childList: true, subtree: true });
    try {
      fireEvent.click(opener);
      await waitFor(() => expect(pressed).toBe(true), OPEN);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 3_000 });
    } finally {
      watch.disconnect();
    }
  });
});
