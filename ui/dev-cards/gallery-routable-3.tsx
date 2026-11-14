/**
 * The routable-models gallery (routable model lists plan, phase 3): the lower Not routable list under the default
 * chain on Agent Models, the chain editor refusing a not-routable model (the shoot script clicks Add model and picks
 * it), the two pickers' "Not routable" marks, and the model-pin approval card. The real components, with invented
 * models and a gateway that answers everything. `?theme=dark`, `?only=<section>,<section>`. Served by `vite` from
 * `ui/` at `/dev-cards/gallery-routable-3.html`; `gallery-routable-3.shoot.mjs` shoots it. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { SystemNoticeCard } from "../src/components/assistant-ui/thread/cards";
import { ModelRoutingEditor } from "../src/components/ModelRoutingEditor";
import { ModelRow } from "../src/components/chat/model-picker/ModelRow";
import { modelRowFacts } from "../src/components/chat/model-picker/pickerRows";
import { GatewayContext } from "../src/gateway/store";
import type { ModelChoice } from "../src/monitors/hooks";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",");
document.documentElement.classList.toggle("dark", theme === "dark");

const gateway = {
  status: "connected",
  features: new Set<string>(),
  on: () => () => {},
  onStatus: () => () => {},
  request: async () => ({ ok: true, payload: {} }),
};

const model = (provider: string, id: string, name: string, extra: Partial<ModelChoice> = {}): ModelChoice => ({
  provider,
  id,
  name,
  contextWindow: 400_000,
  reasoning: true,
  capabilities: { agentic: "native" },
  ...extra,
});

const FABLE = model("anthropic", "claude-fable-5", "Claude Fable 5");
const SONNET = model("anthropic", "claude-sonnet-5", "Claude Sonnet 5");
const TERRA = model("openai-codex", "gpt-terra", "GPT Terra");
const MINI = model("openai", "gpt-mini", "GPT Mini");
const LUNA = model("openai", "gpt-luna", "GPT Luna");
const MODELS = [FABLE, SONNET, TERRA, MINI, LUNA];
const keyOf = (m: ModelChoice) => `${m.provider}/${m.id}`;

/** The editor with its two lists kept as a page keeps them: in state, written by the callbacks. */
function Lists({ chain, kept }: { chain: string[]; kept: string[] }) {
  const [list, setList] = useState(chain);
  const [notRoutable, setNotRoutable] = useState(kept);
  return (
    <ModelRoutingEditor
      label=""
      subtitle=""
      modelList={list}
      onChange={setList}
      connectedModels={MODELS}
      chainKind="default"
      notRoutableModels={notRoutable}
      onSetNotRoutable={async (key, value) => {
        setNotRoutable((prev) => (value ? [...prev.filter((k) => k !== key), key] : prev.filter((k) => k !== key)));
        return true;
      }}
    />
  );
}

function Rows() {
  const rows: ModelChoice[] = [
    SONNET,
    { ...FABLE, notRoutable: { level: "model", reason: "model_placed_not_routable" } },
    { ...MINI, notRoutable: { level: "account", reason: "placed_not_routable" } },
  ];
  return (
    <div className="w-[360px] max-w-full space-y-1 rounded-xl border border-border bg-popover p-2">
      {rows.map((row) => (
        <ModelRow
          key={keyOf(row)}
          model={row}
          facts={modelRowFacts(row, {
            effectiveModel: null,
            activeModel: null,
            routingModel: null,
            currentRow: null,
            now: Date.now(),
          })}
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

const SECTIONS: { id: string; note: string; body: JSX.Element }[] = [
  {
    id: "default-tab",
    note: "Agent Models, Default: the chain above, the Not routable list below",
    body: <Lists chain={[keyOf(FABLE), keyOf(TERRA)]} kept={[keyOf(MINI), keyOf(LUNA)]} />,
  },
  {
    id: "refusal",
    note: "Add model, then pick a model kept out: the chain refuses it",
    body: <Lists chain={[keyOf(SONNET), keyOf(TERRA)]} kept={[keyOf(MINI)]} />,
  },
  { id: "chat-picker", note: "The chat input's model picker: a plain row, then the two marks", body: <Rows /> },
  {
    id: "pin-card",
    note: "An agent asks to pin itself to a model kept out of automatic use",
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
              question: "Helper asks to use GPT Mini, which is kept out of automatic use",
              asked: "use GPT Mini",
              change: { kind: "model-pin", provider: "openai", model: "gpt-mini", label: "GPT Mini", accountKind: "api" },
              reason: "A bulk renaming job does not need a stronger model",
              expiresAtMs: Date.now() + 30 * 60 * 1000,
            },
          }}
          text="Helper asks to use GPT Mini."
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
      <div className="mx-auto min-h-screen max-w-3xl space-y-8 bg-background p-4 text-foreground">
        {SECTIONS.filter((s) => !only || only.includes(s.id)).map((section) => (
          <section key={section.id} data-section={section.id} className="space-y-2">
            <p className="text-xs text-muted-foreground">{section.note}</p>
            {section.body}
          </section>
        ))}
      </div>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
