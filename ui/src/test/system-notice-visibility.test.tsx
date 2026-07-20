import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard explicit notice visibility", () => {
  it("renders the durable running compaction status", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "compaction",
          severity: "info",
          data: { source: "compaction", event: "status", state: "running" },
        }}
        text="Conversation compaction is in progress."
      />,
    );

    expect(screen.getByText("Compacting the conversation")).toBeInTheDocument();
  });

  it.each([
    {
      type: "gateway-restart",
      severity: "warn" as const,
      text: "The gateway restarted while this conversation was mid-response.",
    },
    {
      type: "resource-pressure",
      severity: "warn" as const,
      text: "Memory pressure is high; reduce concurrent work.",
    },
  ])("renders the explicit $type notice widget", ({ type, severity, text }) => {
    render(<SystemNoticeCard system={{ type, severity }} text={text} />);

    expect(screen.getByText(text).closest("div.my-2")).not.toBeNull();
  });

  it.each([
    {
      name: "project assignment",
      data: { source: "project-assignment" },
      text: "This conversation moved to Project Atlas.",
    },
    {
      name: "surface attachment",
      data: { source: "surface", event: "attached" },
      text: "Surface attached: easy-rider browser extension.",
    },
    {
      name: "surface detachment",
      data: { source: "surface", event: "detached" },
      text: "Surface detached: easy-rider browser extension.",
    },
    {
      name: "voice error",
      data: { source: "voice", event: "error" },
      text: "Voice call error.",
    },
    {
      name: "voice no-response",
      data: { source: "voice", event: "no-response" },
      text: "Voice call: the model produced no spoken response.",
    },
    {
      name: "voice reconnection",
      data: { source: "voice", event: "reconnected" },
      text: "Voice call connection dropped and reconnected.",
    },
    {
      name: "historical voice start",
      data: { source: "voice", event: "call-started" },
      text: "Voice call started: replies are now spoken aloud.",
    },
    {
      name: "historical voice end",
      data: { source: "voice", event: "call-ended" },
      text: "Voice call ended: replies are written text again.",
    },
  ])("renders the explicit $name system-notice widget", ({ data, text }) => {
    render(
      <SystemNoticeCard
        system={{ type: "system-notice", severity: "info", data }}
        text={text}
      />,
    );

    expect(screen.getByText(text).closest("div.my-2")).not.toBeNull();
  });

  it.each([
    {
      name: "memory reminder",
      system: {
        type: "system-notice",
        severity: "info" as const,
        data: { source: "memory-reminder" },
      },
    },
    {
      name: "unknown system notice",
      system: {
        type: "system-notice",
        severity: "info" as const,
        data: { source: "future-internal-event" },
      },
    },
    {
      name: "unmapped typed entry",
      system: { type: "compaction", severity: "info" as const },
    },
  ])("does not render the $name without an explicit widget", ({ system }) => {
    const { container } = render(<SystemNoticeCard system={system} text="Internal context" />);

    expect(container).toBeEmptyDOMElement();
  });
});
