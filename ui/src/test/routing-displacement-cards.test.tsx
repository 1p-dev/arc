/** @vitest-environment jsdom */

/**
 * The routing-displacement card family, against the operator's spec:
 *
 *   "it should simply say 'fallen back to the model' and the explain should be
 *    a combination of the errors."
 *   "1 it shuold say want went wrong, and the model fallback chain"
 *
 * Two of these are regression guards on specific commits rather than general
 * assertions, and say which: e2999abaf took the reason off the card face while
 * fixing a raw string that had reached the title, and #496 (028bdea9a) ruled
 * that an operator's OWN displacement must never be framed as an outage. The
 * new spec could quietly undo either.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ models: [] as unknown[] }));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useConnectedModels: () => ({ models: mocks.models, providers: [] }),
  useAgentList: () => [],
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { fixtureModel } from "@/test/helpers/models";

const ref = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Fixture models (runtime/test/fixtures/models), each in the part it plays.
const FAILED = fixtureModel("api-flagship"); // the model the run left
const SERVED = fixtureModel("plan-default"); // where it landed; its name is not its id
const CHOSEN = fixtureModel("api-mini"); // where an operator's own displacement lands
const CATALOGUE = [SERVED, CHOSEN];

function fallback(data: Record<string, unknown>, text: string) {
  return <SystemNoticeCard system={{ type: "model-fallback", severity: "warn", data }} text={text} />;
}

const FAILURE = {
  fromProvider: FAILED.provider,
  fromModel: FAILED.id,
  toProvider: SERVED.provider,
  toModel: SERVED.id,
  reason: "Context window too small for this thread",
};
const FAILURE_TEXT = `Attempting model fallback from ${ref(FAILED)} to ${ref(SERVED)}.`;

beforeEach(() => {
  mocks.models = CATALOGUE;
});
afterEach(cleanup);

describe("a displacement names the model it landed on", () => {
  it("says 'Fallen back to' and the catalogue's name for the served model", () => {
    render(fallback(FAILURE, FAILURE_TEXT));

    // The catalogue's name, through the same shared formatter the provider
    // rows use (displayModelName), so the card matches the picker.
    expect(screen.getByText(`Fallen back to ${SERVED.name}`)).toBeInTheDocument();
    // Not the wire id, on the card the operator was looking at when they asked
    // for the friendly name everywhere else in the product.
    expect(screen.queryByText(new RegExp(`${escapeRegExp(SERVED.id)}$`))).not.toBeInTheDocument();
  });

  it("falls back to the plain id when the catalogue does not carry the model", () => {
    mocks.models = [];

    render(fallback(FAILURE, FAILURE_TEXT));

    expect(screen.getByText(`Fallen back to ${SERVED.id}`)).toBeInTheDocument();
  });

  // REGRESSION GUARD on e2999abaf. That commit set `reason: ""` on this path to
  // stop a fault code reading as the card's title, which took "what went wrong"
  // off the card entirely. The title is a constant now, so the reason can be
  // where it is read. If this fails, the card has gone quiet again.
  it("says what went wrong, on the face, not only behind a disclosure", () => {
    render(fallback(FAILURE, FAILURE_TEXT));

    expect(screen.getByText("Context window too small for this thread")).toBeInTheDocument();
  });

  // REGRESSION GUARD on #496 (028bdea9a). The operator's "fallen back" wording
  // was given while looking at a FAILURE card. An operator's own displacement
  // is not a failure, and calling it one presents their choice as an outage --
  // exactly what #496 fixed. Different words for a different event.
  it("does not call an operator's own displacement a fallback", () => {
    render(
      fallback(
        {
          fromProvider: SERVED.provider,
          fromModel: SERVED.id,
          toProvider: CHOSEN.provider,
          toModel: CHOSEN.id,
          reason: "Ignored by you",
          cause: "operator_intent",
          detail: `Ignored by you: ${ref(SERVED)}`,
        },
        `Serving from ${ref(CHOSEN)}.`,
      ),
    );

    expect(screen.getByText(`Serving from ${CHOSEN.name}`)).toBeInTheDocument();
    expect(screen.queryByText(/Fallen back/)).not.toBeInTheDocument();
  });
});

/**
 * The live case that started this, in the shape of {9a2}'s table test, on
 * fixture models. The bug the operator saw: the card blamed an incidental skip
 * (a model not in the catalogue) and never mentioned the model that actually
 * failed (context_too_small).
 */
const TOO_SMALL = fixtureModel("api-thinker"); // the model that actually failed
const LANDED = fixtureModel("api-flagship"); // the model that served
const UNLISTED = "player-one-fixture-api/api-unlisted"; // a ref the catalogue does not carry
const LIVE_CASE = {
  fromProvider: TOO_SMALL.provider,
  fromModel: TOO_SMALL.id,
  toProvider: LANDED.provider,
  toModel: LANDED.id,
  reason: "context_too_small",
  trace: [
    { ref: UNLISTED, outcome: "skipped", reason: "not_in_catalog" },
    {
      ref: ref(TOO_SMALL),
      outcome: "skipped",
      reason: "context_too_small",
      note: "context window 400k can't hold this thread (~620k tokens)",
    },
    { ref: ref(LANDED), outcome: "served" },
  ],
  errors: [
    {
      ref: ref(TOO_SMALL),
      reason: "context_too_small",
      text: `${ref(TOO_SMALL)}: too large for its context window (compaction) — context window 400k can't hold this thread (~620k tokens)`,
      cause: true,
    },
    { ref: UNLISTED, reason: "not_in_catalog", text: `${UNLISTED}: not in the model catalogue`, cause: false },
  ],
  why: `Why: ${ref(TOO_SMALL)}: too large for its context window (compaction) — context window 400k can't hold this thread (~620k tokens); ${UNLISTED}: not in the model catalogue. To: ${UNLISTED} → ${ref(TOO_SMALL)} → ${ref(LANDED)} (serving). What you can do: compact the conversation or start a new chat, or pick another model.`,
};

describe("the explainer answers why, and to what", () => {
  function openExplainer(data: Record<string, unknown>) {
    render(fallback(data, `Fallen back to ${ref(LANDED)}.`));
    fireEvent.click(screen.getByRole("button", { name: /Why am I seeing this/ }));
  }

  // The defect itself: the model that actually failed must lead, and must be
  // present at all. Asserting ORDER, not just presence -- presence alone passed
  // on the broken card too, since the incidental skip was there.
  it("leads with the model that failed, not with an incidental skip", () => {
    openExplainer(LIVE_CASE);

    const clauses = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    const causeAt = clauses.findIndex((c) => c.includes("too large for its context window"));
    const skipAt = clauses.findIndex((c) => c.includes("not in the model catalogue"));

    expect(causeAt).toBeGreaterThanOrEqual(0);
    expect(skipAt).toBeGreaterThanOrEqual(0);
    expect(causeAt).toBeLessThan(skipAt);
  });

  it("renders one line per error, in the order canon ranked them", () => {
    openExplainer(LIVE_CASE);

    // The UI does not re-rank. If it ever sorts, this catches it.
    const texts = LIVE_CASE.errors.map((e) => e.text);
    const rendered = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    const positions = texts.map((t) => rendered.findIndex((r) => r.includes(t.slice(0, 40))));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("subordinates an incidental skip without hiding it", () => {
    openExplainer(LIVE_CASE);

    const skip = screen.getByText(/not in the model catalogue/);
    expect(skip.className).toContain("text-muted-foreground");
    // Readable, not dimmed away: opacity would wash out the whole subtree.
    expect(skip.className).not.toContain("opacity-");
  });

  it("shows the walk in order, ending in the model that served", () => {
    openExplainer(LIVE_CASE);

    const rows = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    const walk = rows.filter((r) => /skipped|served/.test(r));
    expect(walk).toHaveLength(3);
    expect(walk[0]).toContain(UNLISTED);
    expect(walk[2]).toContain(ref(LANDED));
    expect(walk[2]).toContain("served");
  });

  // The operator's screenshot: "<provider>/<model> failed (unknown)". With the
  // newer reasons that line reads "(no_usable_account)" -- code-speak on a line
  // a person reads.
  it("says the walk's reasons in words, never as a reason code", () => {
    openExplainer(LIVE_CASE);

    // No codes on the WALK rows. Scoped deliberately: the card's own raw
    // `reason` still renders as the mono technical line inside the disclosure,
    // which is where raw strings are supposed to live -- asserting "nowhere on
    // the card" would have failed for the right behaviour.
    const walk = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(walk.join(" ")).not.toContain("context_too_small");
    expect(walk.join(" ")).not.toContain("not_in_catalog");

    // ...and not replaced by canon's phrase either, which would only move the
    // problem from code-speak to saying the same words twice. The walk answers
    // what was tried and in what order; WHY answers why, once. Each phrase
    // appears exactly once on the card.
    const body = document.body.textContent ?? "";
    expect(body.match(/not in the model catalogue/g) ?? []).toHaveLength(1);
    expect(body.match(/too large for its context window/g) ?? []).toHaveLength(1);
  });

  // A row canon wrote no clause for must not fall back to printing the code:
  // that is the exact thing being removed. It shows outcome only, and the code
  // stays reachable on hover.
  it("drops the parenthetical entirely when there is no phrase for that row", () => {
    openExplainer({
      ...LIVE_CASE,
      trace: [
        { ref: ref(CHOSEN), outcome: "failed", reason: "no_usable_account" },
        { ref: ref(LANDED), outcome: "served" },
      ],
      errors: [],
      why: "Why: something went wrong. What you can do: try again.",
    });

    expect(screen.queryByText(/no_usable_account/)).not.toBeInTheDocument();
    const row = screen.getByText(ref(CHOSEN)).closest("li");
    expect(row?.textContent).toContain("failed");
    // Reachable, not printed: nothing is lost, it is just not shouted at
    // someone reading the walk.
    expect(row?.getAttribute("title")).toBe("no_usable_account");
  });

  // The measurement is inside canon's clause when there are errors rows, so the
  // walk does not repeat it -- but a row written before those rows exist has no
  // other plain-words account, and there it must still show.
  it("keeps the measured note for a row that has no WHY clause", () => {
    const { errors, remedy, ...older } = { ...LIVE_CASE, remedy: undefined };
    void errors;
    void remedy;
    openExplainer(older);

    const body = document.body.textContent ?? "";
    expect(body).toContain("context window 400k can't hold this thread (~620k tokens)");
  });

  it("says the measurement once when WHY is carrying it", () => {
    openExplainer(LIVE_CASE);

    const body = document.body.textContent ?? "";
    expect(body.match(/context window 400k can't hold this thread/g) ?? []).toHaveLength(1);
  });

  // Structured rows replace the prose, so the remedy the prose carried has to
  // survive on its own or the panel explains a failure and never says how to
  // leave it.
  it("keeps the remedy when the rows replace the prose", () => {
    openExplainer(LIVE_CASE);

    expect(screen.getByText(/compact the conversation or start a new chat/)).toBeInTheDocument();
    // Said once: the whole `why` paragraph must not render beside the rows.
    expect(screen.queryByText(new RegExp(`^Why: ${escapeRegExp(ref(TOO_SMALL))}`))).not.toBeInTheDocument();
  });

  // The field is documented as the complete sentence; whether it carries the
  // "What you can do:" lead-in is not something the UI should be betting on,
  // since it draws that label itself.
  it("does not say 'What you can do' twice when the field carries the lead-in", () => {
    openExplainer({ ...LIVE_CASE, remedy: "What you can do: compact the conversation." });

    expect(screen.getByText(/compact the conversation/)).toBeInTheDocument();
    expect(document.body.textContent?.match(/What you can do/g) ?? []).toHaveLength(1);
  });

  it("prefers the remedy field over splitting the prose", () => {
    openExplainer({ ...LIVE_CASE, remedy: "Reconnect the account under Settings." });

    expect(screen.getByText(/Reconnect the account under Settings/)).toBeInTheDocument();
    expect(screen.queryByText(/compact the conversation/)).not.toBeInTheDocument();
  });

  // Older rows have `why` and no `errors`. They must still explain themselves.
  it("falls back to the prose for a row written before the rows existed", () => {
    const { errors, remedy, ...older } = { ...LIVE_CASE, remedy: undefined };
    void errors;
    void remedy;
    openExplainer(older);

    expect(screen.getByText(new RegExp(`Why: ${escapeRegExp(ref(TOO_SMALL))}`))).toBeInTheDocument();
  });
});
