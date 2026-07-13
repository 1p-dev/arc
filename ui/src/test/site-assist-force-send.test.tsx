import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  SiteAssistProvider,
  useSiteAssist,
} from "@/site-assist/SiteAssistContext";

function PromptProbe() {
  const { openWithPrompt, pendingPrompt } = useSiteAssist();
  const prompt = "Fix this repeated routing failure.";

  return (
    <>
      <button type="button" onClick={() => openWithPrompt(prompt)}>
        Normal send
      </button>
      <button
        type="button"
        onClick={() => openWithPrompt(prompt, { forceSend: true })}
      >
        Forced send
      </button>
      <output data-testid="prompt-sequence">{pendingPrompt?.seq ?? "none"}</output>
    </>
  );
}

describe("Site Assist forced opening prompts", () => {
  it("keeps ordinary prompt deduplication but permits a returned alert to send again", () => {
    render(
      <SiteAssistProvider>
        <PromptProbe />
      </SiteAssistProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Normal send" }));
    const firstSequence = screen.getByTestId("prompt-sequence").textContent;
    expect(firstSequence).not.toBe("none");

    fireEvent.click(screen.getByRole("button", { name: "Normal send" }));
    expect(screen.getByTestId("prompt-sequence")).toHaveTextContent(firstSequence!);

    fireEvent.click(screen.getByRole("button", { name: "Forced send" }));
    expect(screen.getByTestId("prompt-sequence").textContent).not.toBe(firstSequence);
  });
});
