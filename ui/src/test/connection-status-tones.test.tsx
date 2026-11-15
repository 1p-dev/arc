import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ConnectionStatus } from "@/components/setup/ConnectionStatus";
import type { ConnectionStatus as Status } from "@/gateway/types";

/**
 * The connection dot (the Runtime page's Status and the setup form) takes the
 * status tones from the tokens, so it follows the theme like every other
 * status mark, and never a raw palette colour (dev-skills/ui-tokens).
 */

const STATUSES: Status[] = ["connected", "connecting", "challenge", "authenticating", "reconnecting", "pairing-required", "error", "disconnected"];

describe("ConnectionStatus", () => {
  it.each(STATUSES)("draws the %s dot in a status token", (status) => {
    const { container } = render(<ConnectionStatus status={status} />);
    const dot = container.querySelector("span.rounded-full")!;
    expect(dot.className).toMatch(/\bbg-(success|warning|info|destructive|muted-foreground)\b/);
    expect(dot.className).not.toMatch(/\bbg-[a-z]+-\d{2,3}\b/);
  });

  it("says done, on its way and failed in the success, warning and destructive tones", () => {
    const tone = (status: Status) => render(<ConnectionStatus status={status} compact />).container.firstElementChild!.className;
    expect(tone("connected")).toContain("bg-success");
    expect(tone("reconnecting")).toContain("bg-warning");
    expect(tone("error")).toContain("bg-destructive");
  });
});
