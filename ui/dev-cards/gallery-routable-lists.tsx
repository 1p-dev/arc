/**
 * The routing list alone, on fixtures: no gateway, no page around it. `ui/e2e/routable-lists.spec.ts` drives it and
 * `gallery-routable-lists.shoot.mjs` shoots it. Nothing here ships; it sits outside the app's entry graph and is
 * served by `vite` from `ui/` at `/dev-cards/gallery-routable-lists.html`.
 *
 * Sections (`data-gallery-section`), each a state the lane's "done when" names:
 * - `kind`: a kind's page, with the line (the lists of "Image Models, Generation"), and a drag can be made on it.
 * - `empty-lower`: nothing in the lower list yet, with its clear drop zone.
 * - `fix`: a greyed row with its fix, a Test control with each result, beside rows that can bill.
 * - `chain`: Agent Models' default order, a list with no line, and the effort button on each row.
 * - `dialog`: the one dialog for anything that can bill, opened by its button.
 * `?theme=dark` applies the app's theme class; `?only=<section>` shows one.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { BillingConfirmDialog } from "../src/components/routing-list/BillingConfirmDialog";
import { EffortButton } from "../src/components/routing-list/EffortButton";
import { RoutingList } from "../src/components/routing-list/RoutingList";
import { TestButton, TestResult } from "../src/components/routing-list/TestControl";
import { testAnswered } from "../src/components/routing-list/test-state";
import type { RoutingRow, TestState } from "../src/components/routing-list/types";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { ModelEffortSpec } from "../src/monitors/hooks";

const params = new URLSearchParams(window.location.search);
const only = params.get("only");

const KIND: RoutingRow[] = [
  { id: "gpt-image-2", name: "gpt-image-2", provider: "openai", account: "ChatGPT", accountKind: "subscription", billing: "in_your_plan", place: "routable" },
  {
    id: "gemini-image",
    name: "Gemini image",
    provider: "google",
    account: "Google AI",
    accountKind: "subscription",
    billing: "plan_can_cost_extra",
    note: "Images are charged apart from the plan.",
    place: "routable",
  },
  {
    id: "gpt-image-1",
    name: "gpt-image-1",
    provider: "openai",
    account: "OpenAI API key",
    accountKind: "api",
    billing: "pay_per_use",
    note: "Off for images on this key: ChatGPT covers images.",
    place: "notRoutable",
  },
];

const EFFORT: ModelEffortSpec = { levels: ["low", "medium", "high", "xhigh"], native: "medium", default: "medium" };
const CHAIN: RoutingRow[] = [
  { id: "sonnet", name: "Claude Sonnet 5.5", provider: "anthropic", account: "Claude", accountKind: "subscription", billing: "in_your_plan", place: "routable" },
  { id: "gpt", name: "GPT 5.5", provider: "openai-codex", account: "ChatGPT", accountKind: "subscription", billing: "in_your_plan", place: "routable" },
  { id: "mini", name: "GPT 5.5 mini", provider: "openai", account: "OpenAI API key", accountKind: "api", billing: "pay_per_use", place: "routable" },
];

const FIX: RoutingRow[] = [
  { id: "claude", name: "Claude", provider: "anthropic", account: "Max", accountKind: "subscription", billing: "in_your_plan", place: "routable" },
  {
    id: "signed-out",
    name: "ChatGPT",
    provider: "openai-codex",
    account: "Plus",
    accountKind: "subscription",
    billing: "in_your_plan",
    place: "routable",
    fix: { reason: "Signed out.", action: <a className="underline underline-offset-2" href="#sign-in">Sign in again</a> },
  },
  { id: "key", name: "OpenAI API key", provider: "openai", account: "Studio", accountKind: "api", billing: "pay_per_use", place: "routable" },
];

const TESTS: Array<[string, TestState | undefined]> = [
  ["idle", undefined],
  ["testing", { status: "testing" }],
  ["ok", { status: "ok", model: "gpt-image-2", latencyMs: 1840 }],
  ["fail", { status: "fail", title: "Key rejected", message: "The provider answered 401. Check the key on the Accounts page." }],
];

function Section({ name, title, children }: { name: string; title: string; children: ReactNode }) {
  if (only && only !== name) return null;
  return (
    <section data-gallery-section={name} style={{ marginBottom: 48 }}>
      <p style={{ margin: "0 0 12px", fontSize: 12, fontWeight: 600, letterSpacing: "0.04em", textTransform: "uppercase", opacity: 0.55 }}>{title}</p>
      {children}
    </section>
  );
}

function useRows(start: RoutingRow[]) {
  const [rows, setRows] = useState(start);
  return { rows, onChange: (next: RoutingRow[]) => setRows(next) };
}

function Kind() {
  const state = useRows(KIND);
  return (
    <RoutingList
      {...state}
      automaticAction={<span className="text-xs text-muted-foreground underline underline-offset-2">Reset the order</span>}
      footer={
        <p className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
          More models come with providers you have not connected.
          <span className="rounded-full bg-muted px-3 py-1.5 font-medium text-foreground">Add an account</span>
        </p>
      }
    />
  );
}

function EmptyLower() {
  const state = useRows(KIND.slice(0, 2));
  return <RoutingList {...state} />;
}

function Fix() {
  const state = useRows(FIX);
  const [tests, setTests] = useState<Record<string, TestState | undefined>>({});
  return (
    <>
      <RoutingList
        {...state}
        // A row that cannot be tested (signed out) shows no Test: its fix already says why.
        renderControls={(row) =>
          row.fix ? null : (
            <TestButton
              label={`Test ${row.name}`}
              state={tests[row.id]}
              onTest={() => setTests((t) => ({ ...t, [row.id]: { status: "ok", model: row.name, latencyMs: 640 } }))}
            />
          )
        }
        renderStatus={(row) => {
          const state = tests[row.id];
          return testAnswered(state) ? <TestResult state={state} /> : null;
        }}
      />
      <div style={{ marginTop: 20, display: "grid", gap: 10 }} data-test-states>
        {TESTS.map(([name, state]) => (
          <div key={name} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <TestButton label={`Test ${name}`} state={state} onTest={() => undefined} />
            {testAnswered(state) ? <TestResult state={state} /> : null}
          </div>
        ))}
      </div>
    </>
  );
}

function Chain() {
  const state = useRows(CHAIN);
  const [levels, setLevels] = useState<Record<string, string | null>>({ sonnet: "medium", gpt: null, mini: "high" });
  return (
    <RoutingList
      {...state}
      line={false}
      label="Default order"
      automaticHeading="Default order"
      automaticHint="The first that can serve answers. The rest are for when it cannot."
      onRemove={() => undefined}
      removeLabel="Remove model"
      renderControls={(row) => (
        <EffortButton
          modelName={row.name}
          spec={EFFORT}
          level={levels[row.id] ?? null}
          onChange={(level) => setLevels((l) => ({ ...l, [row.id]: level }))}
        />
      )}
    />
  );
}

function Dialog() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (params.get("dialog") === "open") setOpen(true);
  }, []);
  return (
    <>
      <button type="button" data-open-dialog className="rounded-full bg-muted px-4 py-2 text-sm font-medium" onClick={() => setOpen(true)}>
        Use automatically
      </button>
      <BillingConfirmDialog
        open={open}
        onOpenChange={setOpen}
        biller="OpenAI"
        phrase="pay_per_use"
        uses={[{ label: "Spoken replies" }, { label: "Memory search" }, { label: "models", count: 31 }]}
        onConfirm={() => setOpen(false)}
      />
    </>
  );
}

function Page() {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);
  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Inline styles for the frame: dev-cards is outside tailwind's content globs. The width is the settings page's
          column on a desktop and the whole screen, less the page gutter, on a phone. */}
      <div style={{ maxWidth: 688, margin: "0 auto", padding: "24px 16px" }}>
        <Section name="kind" title="A kind's page: with the line">
          <Kind />
        </Section>
        <Section name="empty-lower" title="Nothing in the lower list yet">
          <EmptyLower />
        </Section>
        <Section name="fix" title="A greyed row with its fix, and the Test control">
          <Fix />
        </Section>
        <Section name="chain" title="Agent Models: the default order, no line, with effort">
          <Chain />
        </Section>
        <Section name="dialog" title="The dialog for anything that can bill">
          <Dialog />
        </Section>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <TooltipProvider>
      <MemoryRouter>
        <Page />
      </MemoryRouter>
    </TooltipProvider>
  </StrictMode>,
);
