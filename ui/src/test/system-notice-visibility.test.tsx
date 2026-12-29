import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { VoiceSendProvider } from "@/contexts/VoiceSendContext";
import { drawsNothingForOperator, ENTRY_TYPES_WITH_NO_CARD, isHiddenFromOperator } from "@/lib/system-entry-visibility";

describe("SystemNoticeCard explicit notice visibility", () => {
  it("announces an interrupted response as a polite, atomic status", () => {
    render(
      <SystemNoticeCard
        system={{ type: "abort", severity: "warn", data: { reason: "user_stop" } }}
        text="[Response interrupted by user]"
      />,
    );

    const notice = screen.getByRole("status");
    expect(notice).toHaveAttribute("aria-live", "polite");
    expect(notice).toHaveAttribute("aria-atomic", "true");
    expect(notice).toHaveTextContent("Response interrupted: you stopped it");
    expect(notice.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  it("renders the browser hand-back widget", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "browser-handback",
          severity: "info",
          data: { source: "browser-login", event: "hand-back", profile: "client-one" },
        }}
        text='The user handed browser control back for profile "client-one".'
      />,
    );

    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Operator finished the browser step");
    expect(card).toHaveTextContent("client-one");
  });

  it("renders the browser control request widget", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "browser-control-request",
          severity: "info",
          data: { source: "browser-login", event: "control-request", profile: "client-one" },
        }}
        text='The operator requested browser control for profile "client-one".'
      />,
    );

    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Operator requested browser control");
    expect(card).not.toHaveTextContent("oc_browser");
  });

  it("renders the compaction episode, not a status pill", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "compaction",
          severity: "info",
          data: { source: "compaction", event: "status", state: "running", operationId: "op-1" },
        }}
        text="Conversation compaction is in progress."
        episode={{ id: "entry-1", operationId: "op-1", state: "running", phase: "compacting" }}
      />,
    );

    const card = document.querySelector("[data-compaction-episode]");
    expect(card).toHaveAttribute("data-compaction-episode", "entry-1");
    expect(card).toHaveAttribute("data-phase", "compacting");
    expect(screen.getByRole("status")).toHaveTextContent("Compacting");
  });

  it("renders concise operator copy for a runtime restart", () => {
    const modelFacingText =
      "Resume the interrupted task after checking any work that the restart may have interrupted.";

    render(
      <SystemNoticeCard
        system={{ type: "gateway-restart", severity: "warn" }}
        text={modelFacingText}
      />,
    );

    expect(
      screen
        .getByText("The runtime restarted mid-response, the agent is aware of the situation")
        .closest("[data-notice]"),
    ).not.toBeNull();
    expect(screen.queryByText(modelFacingText)).not.toBeInTheDocument();
  });

  it("renders the one line a harness's /model message gets, as a status strip", () => {
    const text = "Model set to anthropic/claude-sonnet-5-5 for this chat.";

    render(<SystemNoticeCard system={{ type: "harness-model", severity: "info" }} text={text} />);

    expect(screen.getByText(text).closest("[data-notice]")).not.toBeNull();
  });

  it("draws the line about a routing rule's model that isn't used", () => {
    const text =
      "Claude Code is answering with Model A, this agent's own model. A routing rule names Model B, but it isn't used because the agent already runs on Claude Code. To use it, set it as the agent's model.";
    const system = { type: "harness-model", severity: "info", data: { source: "ignored-rule-model" } } as const;

    render(<SystemNoticeCard system={system} text={text} />);

    expect(screen.getByText(text).closest("[data-notice]")).not.toBeNull();
    expect(drawsNothingForOperator(system)).toBe(false);
  });

  // Lane W's live check, 23 Nov 2026: a harness chat that could not resume its session carried on fresh, unsaid.
  it("renders a Player One AI plan's running-low notice as a status strip", () => {
    const text = "Player One AI: 82% of this plan's weekly allowance is used. It resets 2026-12-04 12:00 UTC.";

    render(<SystemNoticeCard system={{ type: "usage-notice", severity: "warn" }} text={text} />);

    expect(screen.getByText(text).closest("[data-notice]")).not.toBeNull();
  });

  it("renders a harness chat's fresh-session notice as a status strip", () => {
    const text = "Claude Code could not resume this chat's earlier session, so it started a new one, which has none of the earlier turns.";

    render(<SystemNoticeCard system={{ type: "harness-session-fresh", severity: "warn" }} text={text} />);

    expect(screen.getByText(text).closest("[data-notice]")).not.toBeNull();
  });

  it("renders the explicit resource-pressure notice widget", () => {
    const text = "Memory pressure is high; reduce concurrent work.";

    render(
      <SystemNoticeCard system={{ type: "resource-pressure", severity: "warn" }} text={text} />,
    );

    expect(screen.getByText(text).closest("[data-notice]")).not.toBeNull();
  });

  it.each([
    {
      name: "project assignment",
      data: { source: "project-assignment" },
      text: "This conversation moved to Project Atlas.",
    },
    {
      name: "agent type change",
      data: { source: "agent-type", from: "worker", to: "coding" },
      text: "This agent's type was changed from Worker to Coding. Its tools and skills are different from here on.",
    },
    {
      name: "harness start warning",
      data: { source: "harness-start", event: "gateway-unfenced" },
      text: "Arc's delete and protected-path checks don't apply here.",
    },
    {
      name: "tool-result unmask",
      data: { source: "tool-result-unmask", tool: "exec", names: ["OpenAI key"] },
      text: "Unmasked OpenAI key for exec",
    },
    {
      name: "older chat keeps its inherited pool",
      data: { source: "account-pools", event: "kept" },
      text: "This chat keeps paying from pool Client B, which isn't among project Studio Work's pools.",
    },
    {
      name: "older chat moved off its inherited pool",
      data: { source: "account-pools", event: "moved" },
      text: "This chat now pays from pool Studio, not Client B.",
    },
    {
      name: "new chat on a later sign-in of its pool",
      data: { source: "account-pools", event: "sign-in-passed-over" },
      text: "Antigravity CLI runs on the sign-in on box-beta in account pool \"Studio\".",
    },
    {
      name: "new chat whose routing entry's harness was passed over",
      data: { source: "account-pools", event: "harness-passed-over" },
      text: "This chat runs on Arc: Account pool \"Studio\" does not allow Claude Code.",
    },
    {
      name: "a card refused an answer that had waited",
      data: { source: "card-answer", event: "refused" },
      text: "Your answer “Send the report?: yes” did not reach the agent. This card is closed.",
    },
    {
      name: "harness memory nudge",
      data: { source: "harness-nudge", rule: "R1" },
      text: "Arc reminded this coder to search memory: 40 tool calls without a memory search.",
    },
    {
      name: "pre-compaction check started",
      data: { source: "pre-compaction-check", event: "started", episodeId: "cmp-1" },
      text: "Running pre-compaction pinned saves first (up to 1 minute), then compacting.",
    },
    {
      name: "pre-compaction check skipped",
      data: { source: "pre-compaction-check", event: "skipped", episodeId: "cmp-2", reason: "acp" },
      text: "Compacting now, without the pinned saves first: this is a coding-harness chat.",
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
      <SystemNoticeCard system={{ type: "system-notice", severity: "info", data }} text={text} />,
    );

    expect(screen.getByText(text).closest("[data-notice]")).not.toBeNull();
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
    {
      name: "team-chat guidance",
      system: { type: "team-chat-guidance", severity: "info" as const },
    },
  ])("does not render the $name without an explicit widget", ({ system }) => {
    const { container } = render(<SystemNoticeCard system={system} text="Internal context" />);

    expect(container).toBeEmptyDOMElement();
  });

  // The operator is not told which window a chat is open in (ruling,
  // 2026-09-11). Every surface the runtime's presence registry announces is
  // covered by the one predicate, so a surface added later is silent by
  // default. The entry itself is untouched: the model still reads it.
  it.each([
    {
      name: "a native Sidekick window attaching",
      data: { source: "surface", surface: "sidekick-desktop", event: "attached", instanceId: "w1" },
      text: "Surface attached: sidekick-desktop (native chat window on STUDIO-01).",
    },
    {
      name: "the Sidekick extension detaching",
      data: { source: "surface", surface: "sidekick-browser", event: "detached", instanceId: "b1" },
      text: "Surface detached: sidekick-browser (Sidekick extension, attached to example.com). Its formatting rules no longer apply.",
    },
    {
      name: "the Site Assist panel attaching",
      data: { source: "surface", surface: "site-assist", event: "attached", instanceId: "p1" },
      text: "Surface attached: site-assist panel.",
    },
    {
      name: "a surface this UI has never heard of",
      data: { source: "surface", surface: "hologram", event: "attached", instanceId: "h1" },
      text: "Surface attached: hologram.",
    },
  ])("says nothing to the operator about $name", ({ data, text }) => {
    const { container } = render(
      <SystemNoticeCard system={{ type: "system-notice", severity: "info", data }} text={text} />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  // The wake that starts a turn for a member an agent was shared with is the
  // agent's prompt, not news for the operator.
  it("says nothing to the operator about the share wake", () => {
    const { container } = render(
      <SystemNoticeCard system={{ type: "share-wake", severity: "info" }} text="Wake now." />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  // Roll 52: a harness's turn after a lock grant had no visible cause, because
  // the lock entry drew nothing. It draws the runtime's short line, not the
  // instruction written for the agent.
  it.each([
    ["granted", "Lock granted: lc-wait"],
    ["expired", "Lock timed out: lc-ttl"],
  ])("draws a lock entry (%s) as its short line", (event, uiMessage) => {
    render(
      <SystemNoticeCard
        system={{ type: "lock", severity: "info", data: { source: "lock", event, uiMessage } }}
        text="You now hold the exclusive lock. Carry on with the work."
      />,
    );

    const line = screen.getByRole("status");
    expect(line).toHaveTextContent(uiMessage);
    expect(line).not.toHaveTextContent("Carry on with the work");
  });

  // The converter does not let these entries part two notices because the card
  // has no branch for them (lib/system-entry-visibility.ts). The card does not
  // read that list, so this is the pin: an entry that later gets a card fails
  // here, instead of a drawn card being treated as invisible.
  it.each([...ENTRY_TYPES_WITH_NO_CARD])("draws nothing for %s, as the converter assumes", (type) => {
    const { container } = render(
      <SystemNoticeCard system={{ type, severity: "info", data: {} }} text="For the agent." />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("classifies agent-set timers, non-explicit system-notice entries, and newer no-card types as drawing nothing", () => {
    expect(drawsNothingForOperator({ type: "timer-callback", data: { setBy: "agent", uiMessage: "Coder check" } })).toBe(true);
    expect(drawsNothingForOperator({ type: "timer-callback", data: { uiMessage: "Coder check" } })).toBe(true);
    expect(drawsNothingForOperator({ type: "timer-callback", data: { setBy: "person", uiMessage: "Remind me" } })).toBe(false);
    expect(drawsNothingForOperator({ type: "system-notice", data: { source: "memory-reminder" } })).toBe(true);
    expect(drawsNothingForOperator({ type: "system-notice", data: { source: "project-assignment" } })).toBe(false);
    for (const type of ["session-end", "wait-ended", "run-result", "open-wait", "worker-overload", "arc-moved"]) {
      expect(drawsNothingForOperator({ type, data: {} }), type).toBe(true);
    }
  });
});

// 2026-11-16: a call that a provider's terminal error ended sent "Fix voice calling" by itself, shown as the
// operator's turn, and the agent acted on it. The notice offers it instead, and only a click sends it.
describe("SystemNoticeCard: a voice call a provider's terminal error ended", () => {
  const text =
    "Voice call ended: xAI refused the call: its key may be out of credit or not allowed to use voice. Check the xAI account's credits.";

  it("sends the repair request only when the operator clicks Fix voice calling", () => {
    const send = vi.fn();
    render(
      <VoiceSendProvider value={{ current: send }}>
        <SystemNoticeCard
          system={{
            type: "system-notice",
            severity: "error",
            data: { source: "voice", event: "error", terminal: true, provider: "xai", agentId: "general" },
          }}
          text={text}
        />
      </VoiceSendProvider>,
    );

    expect(screen.getByText(text)).toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Fix voice calling" }));
    expect(send).toHaveBeenCalledTimes(1);
    const [sent, prompt, shown] = send.mock.calls[0] as [string, string, string];
    expect(sent).toBe("Fix voice calling");
    expect(shown).toBe("Fix voice calling");
    expect(prompt).toContain('voice(action: "explain", agent: "general")');
    expect(prompt).toContain('"xAI refused the call: its key may be out of credit');
    expect(prompt).not.toContain('"Voice call ended:');
    expect(prompt).toContain("The user asked you to fix voice calling.");
  });

  it("draws nothing for the typed input of the turn that resumes a reply a drop cut off", () => {
    const system = {
      type: "system-notice",
      severity: "info" as const,
      data: { source: "voice", event: "resume", callId: "call-1", instanceId: "attempt-1", attempt: 1 },
    };
    expect(isHiddenFromOperator(system)).toBe(true);
    const { container } = render(
      <SystemNoticeCard
        system={system}
        text="The live voice call dropped while you were speaking, and has reconnected."
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the person what they had answered when their card refused it", () => {
    const data = { source: "card-answer", event: "refused", answer: "You pressed: Confirm\nYour name: Grace" };
    render(<SystemNoticeCard system={{ type: "system-notice", severity: "warn", data }} text="The agent didn't get your answer." />);
    expect(screen.getByText(/Your name: Grace/)).toBeInTheDocument();
  });

  it("shows the line for a question a restart left open", () => {
    const system = { type: "system-notice", severity: "info" as const, data: { source: "operator-question-open" } };
    const text = "Arc restarted while your last message was being handled, and this question is still open: “Send it today?”.";
    render(<SystemNoticeCard system={system} text={text} />);

    expect(screen.getByText(text)).toBeInTheDocument();
    expect(drawsNothingForOperator(system)).toBe(false);
  });

  it("offers no button for a voice error that did not end the call", () => {
    render(
      <VoiceSendProvider value={{ current: vi.fn() }}>
        <SystemNoticeCard
          system={{ type: "system-notice", severity: "warn", data: { source: "voice", event: "error" } }}
          text="Voice call error."
        />
      </VoiceSendProvider>,
    );

    expect(screen.getByText("Voice call error.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Fix voice calling" })).toBeNull();
  });
});
