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

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ models: [] as unknown[] }));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useConnectedModels: () => ({ models: mocks.models, providers: [] }),
  useAgentList: () => [],
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const CATALOGUE = [
  { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", provider: "openai-codex", contextWindow: 200000 },
  { id: "grok-4.6", name: "Grok", provider: "xai", contextWindow: 128000 },
];

function fallback(data: Record<string, unknown>, text: string) {
  return <SystemNoticeCard system={{ type: "model-fallback", severity: "warn", data }} text={text} />;
}

const FAILURE = {
  fromProvider: "openai",
  fromModel: "gpt-5.6-luna",
  toProvider: "openai-codex",
  toModel: "gpt-5.6-terra",
  reason: "Context window too small for this thread",
};

beforeEach(() => {
  mocks.models = CATALOGUE;
});
afterEach(cleanup);

describe("a displacement names the model it landed on", () => {
  it("says 'Fallen back to' and the catalogue's name for the served model", () => {
    render(fallback(FAILURE, "Attempting model fallback from openai/gpt-5.6-luna to openai-codex/gpt-5.6-terra."));

    // "GPT 5.6 Terra", not the catalogue's "GPT-5.6 Terra": displayModelName
    // derives OpenAI/Codex titles from the id on purpose, because their
    // catalogue names are inconsistently cased and hyphenated. Using the shared
    // formatter is what "the same name the provider rows show" means, so the
    // card matches the picker rather than the raw catalogue string.
    expect(screen.getByText("Fallen back to GPT 5.6 Terra")).toBeInTheDocument();
    // Not the wire id, on the card the operator was looking at when they asked
    // for the friendly name everywhere else in the product.
    expect(screen.queryByText(/gpt-5\.6-terra$/)).not.toBeInTheDocument();
  });

  it("falls back to the plain id when the catalogue does not carry the model", () => {
    mocks.models = [];

    render(fallback(FAILURE, "Attempting model fallback from openai/gpt-5.6-luna to openai-codex/gpt-5.6-terra."));

    expect(screen.getByText("Fallen back to gpt-5.6-terra")).toBeInTheDocument();
  });

  // REGRESSION GUARD on e2999abaf. That commit set `reason: ""` on this path to
  // stop a fault code reading as the card's title, which took "what went wrong"
  // off the card entirely. The title is a constant now, so the reason can be
  // where it is read. If this fails, the card has gone quiet again.
  it("says what went wrong, on the face, not only behind a disclosure", () => {
    render(fallback(FAILURE, "Attempting model fallback from openai/gpt-5.6-luna to openai-codex/gpt-5.6-terra."));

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
          fromProvider: "openai-codex",
          fromModel: "gpt-5.6-terra",
          toProvider: "xai",
          toModel: "grok-4.6",
          reason: "Ignored by you",
          cause: "operator_intent",
          detail: "Ignored by you: openai-codex/gpt-5.6-terra",
        },
        "Serving from xai/grok-4.6.",
      ),
    );

    expect(screen.getByText("Serving from Grok")).toBeInTheDocument();
    expect(screen.queryByText(/Fallen back/)).not.toBeInTheDocument();
  });
});
