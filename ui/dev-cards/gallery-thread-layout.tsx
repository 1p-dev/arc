/**
 * Thread layout gallery: an agent's turn split by messages between agents, in the real `Thread`, over the shell
 * gallery's stand-in gateway, in the mode `?mode=show|compact|hide` (the operator card's teamChatDisplay) and the
 * theme `?theme=dark`. `?thread=steps` (default) is the turn of the report: replies with only a `tools_load` between
 * the messages, then the answer; `?thread=reply` has the agent say a line first; `?thread=solo` is the operator and the
 * agent and nobody else, where no name is needed. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ThreadMessageLike } from "@assistant-ui/react";
import "../src/index.css";
import Thread from "../src/components/assistant-ui/thread";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { GatewayContext } from "../src/gateway/store";
import { agentsMonitor } from "../src/monitors/instances";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { SidebarCollapseProvider } from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";
import { GalleryChat } from "./gallery-shell-thread";
import type { GatewayClient } from "../src/gateway/client";

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") ?? "show";
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const base = createShellGateway();
const baseRequest = base.request.bind(base);
// The stand-in gateway, with the operator's card carrying the mode for every chat and the reviewer among the agents.
(base as unknown as { request: (m: string, p?: Record<string, unknown>) => Promise<unknown> }).request = async (method, p = {}) => {
  const res = (await baseRequest(method, p)) as { payload: Record<string, unknown> };
  if (method === "contacts.operator.get") {
    return { ...res, payload: { identity: { contactId: "contact-sam", handle: "sam", displayName: "Sam", name: "Sam" }, teamChatDisplay: mode } };
  }
  if (method === "agents.list") {
    const agents = (res.payload.agents as unknown[]) ?? [];
    return { ...res, payload: { ...res.payload, agents: [...agents, { id: "reviewer", name: "Reviewer", identity: { name: "Reviewer" } }] } };
  }
  return res;
};
const gateway = base as GatewayClient;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

const MODEL = "anthropic/claude-opus-4-6";
const ACCOUNTING = { version: 1 as const, epoch: 1, sinceCompaction: { input: 9_400, output: 3_120, cacheRead: 402_000, cacheWrite: 6_100 } };
const t0 = Date.now() - 5 * 60_000;
let seq = 0;
/** The reply's usage: what one model call of it cost, so a turn's sum is the sum of its replies'. */
const usage = (input: number, output: number, cacheRead: number) => ({ input, output, cacheRead, cacheWrite: 120, calls: 1, last: { input, cacheRead } });
/**
 * The transcript's own coordinates. The reply to a message that came back from a teammate is a turn of its own, as the
 * runtime may number it: a reply before the message is in the turn of what the agent sent.
 */
const meta = (id: string, turnNo: number, extra: Record<string, unknown> = {}) => {
  seq += 1;
  return { custom: { transcriptSeqs: [seq], entryLocators: [{ entryId: `entry-${id}`, turnNo }], ...extra } };
};
const at = (i: number) => new Date(t0 + i * 4000);
// The agent that wrote it: the gallery's composer has no agent of its own, so a reply names it, as a transcript row does.
const reply = (cost: ReturnType<typeof usage>) => ({ model: MODEL, provider: "anthropic", usage: cost, usageAccounting: ACCOUNTING, agentId: "main" });
const loadStep = (id: string) => [
  { type: "reasoning" as const, text: "Load the teammate tool first." },
  { type: "tool-call" as const, toolCallId: `${id}-tl`, toolName: "tools_load", args: { name: "teammate" }, argsText: "{}", result: "ok" },
];
const assistant = (i: number, turnNo: number, id: string, content: ThreadMessageLike["content"], cost: ReturnType<typeof usage>, extra: Record<string, unknown> = {}): ThreadMessageLike => ({
  id, role: "assistant", content, createdAt: at(i), status: { type: "complete", reason: "stop" }, metadata: meta(id, turnNo, { ...reply(cost), ...extra }),
});
const SK_MAIN = "agent:main:chat-2";
const SK_REV = "agent:reviewer:team-main";
const record = (outgoing: boolean) => ({
  threadId: "tc-1",
  fromAgentId: outgoing ? "main" : "reviewer",
  fromSessionKey: outgoing ? SK_MAIN : SK_REV,
  toAgentId: outgoing ? "reviewer" : "main",
  toSessionKey: outgoing ? SK_REV : SK_MAIN,
  deliveryMode: "wake" as const,
  direction: outgoing ? ("outgoing" as const) : ("incoming" as const),
});
/** What the agent sends a teammate is stored as its own message; what the teammate answers comes in as a user row. */
const sent = (i: number, turnNo: number, id: string, text: string): ThreadMessageLike =>
  assistant(i, turnNo, id, [{ type: "text", text }], usage(0, 0, 0), { teamChat: record(true), usage: undefined, model: undefined, provider: undefined, usageAccounting: undefined });
const received = (i: number, turnNo: number, id: string, text: string): ThreadMessageLike => ({
  id, role: "user", content: [{ type: "text", text }], createdAt: at(i), metadata: meta(id, turnNo, { teamChat: record(false) }),
});

const ASK = { id: "u1", role: "user" as const, content: [{ type: "text" as const, text: "Ask the reviewer to check the branch, then summarise." }], createdAt: at(0), metadata: meta("u1", 1) };
const TEAMMATE = assistant(2, 1, "a2", [{ type: "tool-call", toolCallId: "a2-tm", toolName: "teammate", args: { to: "reviewer", message: "Please review branch X" }, argsText: "{}", result: "sent" }], usage(300, 40, 9_000));
const ANSWER = assistant(8, 2, "a5", [{ type: "text", text: "Reviewer approved with two nits; summary: the branch is sound, the two nits are a missing null check in the loader and a stale comment, and it merges once they are fixed." }], usage(500, 130, 21_000));
const thread = params.get("thread") ?? "steps";
const MESSAGES: ThreadMessageLike[] =
  thread === "solo"
    ? [
        ASK,
        assistant(1, 1, "a1", loadStep("a1"), usage(380, 45, 11_000)),
        assistant(2, 1, "a2", [{ type: "text", text: "Nobody else is in this chat, so no name sits over this reply or over the message above it." }], usage(450, 90, 15_000)),
      ]
    : thread === "reply"
    ? [
        ASK,
        assistant(1, 1, "a1", [{ type: "text", text: "On it: I'll ask the reviewer to look at the branch, and come back with a summary." }], usage(400, 60, 12_000)),
        TEAMMATE,
        sent(3, 1, "c1", "Please review branch X"),
        received(5, 2, "c2", "Looks good, two nits."),
        ANSWER,
      ]
    : [
        ASK,
        assistant(1, 1, "a1", loadStep("a1"), usage(380, 45, 11_000)),
        TEAMMATE,
        sent(3, 1, "c1", "Please review branch X"),
        assistant(4, 1, "a3", loadStep("a3"), usage(350, 40, 14_000)),
        received(5, 2, "c2", "Looks good, two nits."),
        assistant(6, 2, "a4", loadStep("a4"), usage(360, 42, 17_000)),
        sent(7, 2, "c3", "Thanks, merging after nits."),
        ANSWER,
      ];

function Providers({ children }: { children: ReactNode }) {
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/chat/agent/main/chat-2"]}>
              <SiteSettingsProvider>
                <OperatorIdentityProvider>
                  <ProjectProvider>
                    <SessionProvider>
                      <TrashActionProvider>
                        <HeaderSearchProvider>
                          <SidebarCollapseProvider>{children}</SidebarCollapseProvider>
                        </HeaderSearchProvider>
                      </TrashActionProvider>
                    </SessionProvider>
                  </ProjectProvider>
                </OperatorIdentityProvider>
              </SiteSettingsProvider>
            </MemoryRouter>
          </TooltipProvider>
        </SiteAssistProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  );
}

agentsMonitor.start(gateway);
const noop = () => {};
createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Providers>
      <div className="bg-background text-foreground" style={{ height: "100dvh" }}>
        <VoiceSettingsProvider>
          <ChatModelProvider agentId="main">
            <GalleryChat messages={MESSAGES}>
              <div className="relative h-full min-h-0 w-full overflow-hidden">
                <div className="flex h-full min-h-0 flex-col">
                  <Thread placeholder="Write to Mai..." agentName="main" onForkAtMessage={noop} onDeleteMessage={noop} onRewindToMessage={noop} />
                </div>
              </div>
            </GalleryChat>
          </ChatModelProvider>
        </VoiceSettingsProvider>
      </div>
    </Providers>
  </StrictMode>,
);
