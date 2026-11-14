/**
 * Agent Models' Default tab (the routing experience, section 05, frame 6 of the mockups): the default order on the
 * routing list with no line, each row's effort button and billing, and "Also used automatically" under it, every chat
 * model grouped by account with its own switch, the kept-out key last with the model allowed from it. Then a rule's
 * chain refusing a blocked fallback, the two pickers' marks in the new words, and the model-pin approval card. The
 * real components, with invented models and a gateway that answers everything. `?theme=dark`,
 * `?only=<section>,<section>`. Served by `vite` from `ui/` at `/dev-cards/gallery-routable-3.html`;
 * `gallery-routable-3.shoot.mjs` shoots it. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { SystemNoticeCard } from "../src/components/assistant-ui/thread/cards";
import { ModelPickerModal } from "../src/components/ModelPickerModal";
import { ModelRoutingEditor } from "../src/components/ModelRoutingEditor";
import { ModelRow } from "../src/components/chat/model-picker/ModelRow";
import { modelRowFacts } from "../src/components/chat/model-picker/pickerRows";
import { AgentModelsDefault } from "../src/components/settings/AgentModelsDefault";
import { DefaultEffortCard } from "../src/components/settings/DefaultEffortSection";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { GatewayContext } from "../src/gateway/store";
import { withProviderChat, withSwitch, type ChatSwitches } from "../src/lib/chatModelSwitches";
import type { ModelChoice, ProviderMeta } from "../src/monitors/hooks";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",");
document.documentElement.classList.toggle("dark", theme === "dark");

// The Effort tab's per-model defaults: one the model has, one it cannot think at.
const EFFORT_CONFIG = {
  hash: "gallery",
  config: {
    agents: {
      defaults: {
        models: {
          "anthropic/claude-opus-5": { params: { thinking: "high" } },
          "openai-codex/gpt-5-codex": { params: { thinking: "xhigh" } },
        },
      },
    },
  },
};
// A decision model is ready, so Auto's switch shows as it does on a real instance.
const PURPOSES = { revision: 1, purposes: { judgement: { providers: [{ provider: "openai-codex", rows: [], default: "gpt-5", usable: true }] } } };
const gateway = {
  status: "connected",
  features: new Set<string>(),
  on: () => () => {},
  onStatus: () => () => {},
  error: null,
  request: async (method: string) => ({
    ok: true,
    payload: method === "models.purposes" ? PURPOSES : method === "config.get" ? EFFORT_CONFIG : {},
  }),
};

const BAR = { levels: ["low", "medium", "high"], native: "medium", default: "medium" };
const model = (provider: string, id: string, name: string, billing: string, extra: Partial<ModelChoice> = {}): ModelChoice =>
  ({
    provider,
    id,
    name,
    contextWindow: 400_000,
    reasoning: true,
    capabilities: { agentic: "native" },
    effort: BAR,
    connected: true,
    billing,
    ...extra,
  }) as ModelChoice;

const SONNET = model("anthropic", "claude-sonnet-5", "Claude Sonnet", "in_your_plan");
const OPUS = model("anthropic", "claude-opus-5", "Claude Opus", "in_your_plan");
const HAIKU = model("anthropic", "claude-haiku-5", "Claude Haiku", "in_your_plan");
const GPT = model("openai-codex", "gpt-5", "GPT-5", "in_your_plan", { effort: { levels: ["low", "medium", "high", "xhigh"], native: "medium", default: "medium" } });
const CODEX = model("openai-codex", "gpt-5-codex", "GPT-5 Codex", "in_your_plan");
const CODEX_MINI = model("openai-codex", "gpt-5-codex-mini", "GPT-5 Codex mini", "in_your_plan");
const KEY_MINI = model("openai", "gpt-5-mini", "GPT-5 mini", "pay_per_use");
const KEY_NANO = model("openai", "gpt-5-nano", "GPT-5 nano", "pay_per_use");
const KEY_FULL = model("openai", "gpt-5-pro", "GPT-5 pro", "pay_per_use");
// A second key, kept out for chat with nothing allowed from it: one quiet row.
const ROUTER_KIMI = model("openrouter", "moonshotai/kimi-k3", "Kimi K3", "pay_per_use");
const ROUTER_QWEN = model("openrouter", "qwen/qwen-4", "Qwen 4", "pay_per_use");
const MODELS = [SONNET, OPUS, HAIKU, GPT, CODEX, CODEX_MINI, KEY_MINI, KEY_NANO, KEY_FULL, ROUTER_KIMI, ROUTER_QWEN];
const keyOf = (m: ModelChoice) => `${m.provider}/${m.id}`;

const PLAN_BILLING = { perToken: false, plan: true };
// onboard.status rows carry each account's verdict for chat.
const KEY_BILLING = { perToken: true, plan: false };
const ACCOUNTS: Array<ProviderMeta & { routable: boolean }> = [
  { id: "anthropic:claude", provider: "anthropic", source: "profile", type: "oauth", catalogueBilling: PLAN_BILLING, routable: true },
  { id: "openai-codex:chatgpt", provider: "openai-codex", source: "profile", type: "oauth", catalogueBilling: PLAN_BILLING, routable: true },
  { id: "openai:default", provider: "openai", source: "profile", type: "api_key", catalogueBilling: KEY_BILLING, routable: false },
  { id: "openrouter:default", provider: "openrouter", source: "profile", type: "api_key", catalogueBilling: KEY_BILLING, routable: false },
];

/** The tab as the page holds it: the chain and the switches in state, written by the callbacks. */
function DefaultTab() {
  const [chain, setChain] = useState([`${keyOf(SONNET)}[medium]`, keyOf(GPT)]);
  const [auto, setAuto] = useState(false);
  const [note, setNote] = useState("");
  const [switches, setSwitches] = useState<ChatSwitches>({ allowed: new Set([keyOf(KEY_MINI)]), blocked: new Set([keyOf(OPUS)]) });
  const [accounts, setAccounts] = useState<ProviderMeta[]>(ACCOUNTS);
  // `?agents=refuse` answers a turn-on as the runtime answers anyone but the operator.
  const [agentsMayAsk, setAgentsMayAsk] = useState(false);
  return (
    <AgentModelsDefault
      autoPick={auto}
      onAutoPick={setAuto}
      autoNote={note}
      onAutoNote={setNote}
      chain={chain}
      onChainChange={setChain}
      connectedModels={MODELS}
      connectedProviders={accounts}
      switches={switches}
      onSetSwitch={async (key, value) => {
        setSwitches((prev) => withSwitch(prev, key, value));
        return true;
      }}
      onSetAccountChat={async (provider, on) => {
        setAccounts((prev) => withProviderChat(prev, provider, on));
        return true;
      }}
      agentsMayAsk={agentsMayAsk}
      onAgentsMayAsk={async (on) => {
        if (on && new URLSearchParams(window.location.search).get("agents") === "refuse") {
          throw new Error("Only the operator can let agents ask to use models outside routing, from Agent Models.");
        }
        setAgentsMayAsk(on);
      }}
    />
  );
}

/** A rule's chain, with the shooter adding a blocked model as a fallback. */
function RuleChain() {
  const [list, setList] = useState([keyOf(SONNET)]);
  const blocked: ChatSwitches = { allowed: new Set(), blocked: new Set([keyOf(OPUS)]) };
  return (
    <ModelRoutingEditor
      compact
      label="Models"
      subtitle="Primary first, then fallbacks in order."
      modelList={list}
      onChange={setList}
      connectedModels={MODELS}
      connectedProviders={ACCOUNTS}
      switches={blocked}
      onSetSwitch={async () => true}
    />
  );
}

function Rows() {
  const rows: ModelChoice[] = [
    SONNET,
    // In no chain, and still used automatically: no mark.
    { ...HAIKU, routed: false },
    { ...OPUS, notRoutable: { level: "model", reason: "model_placed_not_routable" } },
    { ...KEY_NANO, notRoutable: { level: "account", reason: "placed_not_routable" } },
  ];
  return (
    <div className="w-[360px] max-w-full space-y-1 rounded-xl bg-popover p-2 shadow-floating">
      {rows.map((row) => (
        <ModelRow
          key={keyOf(row)}
          model={row}
          facts={modelRowFacts(row, { effectiveModel: null, activeModel: null, routingModel: null, currentRow: null, now: Date.now() })}
          accountKind={row.provider === "openai" ? "api" : "subscription"}
          expanded={false}
          onToggleExpanded={() => {}}
          highlighted={false}
          onPick={() => {}}
          onApply={() => {}}
          onMoreDetails={() => {}}
          tabStop
          onFocusItem={() => {}}
        />
      ))}
    </div>
  );
}

function AdminPicker() {
  const [open, setOpen] = useState(params.get("picker") === "open");
  return open ? (
    <ModelPickerModal
      models={MODELS.map((m) =>
        m.provider === "openai" && m.id !== KEY_MINI.id ? { ...m, notRoutable: { level: "account" as const, reason: "placed_not_routable" } } : m,
      )}
      connectedProviders={ACCOUNTS}
      onSelect={() => setOpen(false)}
      onClose={() => setOpen(false)}
    />
  ) : (
    <button type="button" className="text-sm underline" onClick={() => setOpen(true)}>
      Open the admin picker
    </button>
  );
}

const SECTIONS: { id: string; note: string; body: JSX.Element }[] = [
  { id: "default-tab", note: "Agent Models, Default: the default order, then what may also be used automatically", body: <DefaultTab /> },
  { id: "rule", note: "A rule's chain: add Claude Opus, which is switched off, as a fallback", body: <RuleChain /> },
  { id: "chat-picker", note: "The chat input's model picker: two plain rows (the second in no chain), then the two marks", body: <Rows /> },
  {
    id: "effort-tab",
    note: "Agent Models, Effort: each model's own default on the chat picker's effort control",
    body: <DefaultEffortCard connectedModels={MODELS} connectedProviders={ACCOUNTS} />,
  },
  { id: "admin-picker", note: "The admin picker, for Add a model", body: <AdminPicker /> },
  {
    id: "pin-card",
    note: "An agent asks to pin itself to a model it may not use by itself",
    body: (
      <MemoryRouter>
        <SystemNoticeCard
          system={{
            type: "permission-request",
            severity: "info",
            data: {
              source: "permission-request",
              event: "requested",
              requestId: "req-1",
              requesterId: "helper",
              requesterName: "Helper",
              targetId: "helper",
              targetName: "Helper",
              question: "Helper asks to use GPT-5 nano, which is only used when picked",
              asked: "use GPT-5 nano",
              change: { kind: "model-pin", provider: "openai", model: "gpt-5-nano", label: "GPT-5 nano", accountKind: "api" },
              reason: "A bulk renaming job does not need a stronger model",
              expiresAtMs: Date.now() + 30 * 60 * 1000,
            },
          }}
          text="Helper asks to use GPT-5 nano."
        />
      </MemoryRouter>
    ),
  },
];

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, []);
  return (
    <GatewayContext.Provider value={gateway as never}>
      <TooltipProvider>
        <div className="mx-auto min-h-screen max-w-3xl space-y-10 bg-background px-4 py-6 text-foreground">
          {SECTIONS.filter((s) => !only || only.includes(s.id)).map((section) => (
            <section key={section.id} data-section={section.id} className="space-y-3">
              <p className="text-xs uppercase tracking-wide text-muted-foreground">{section.note}</p>
              {section.body}
            </section>
          ))}
        </div>
      </TooltipProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
