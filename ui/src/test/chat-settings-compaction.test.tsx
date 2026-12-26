/** @vitest-environment jsdom */

// The compaction tab's settings (private-repo/1p/plans/session-compaction-strategies/sections/
// 08-the-session-modal.md): the three settings with their defaults, what they come to in tokens on the
// chat's model, why a value was moved or does not apply, and saving through `sessions.patch`. The
// runtime's read is faked at the adapter (`compaction-read.ts`, whose mapping has its own test); the
// writer is a fake that applies a patch the way the runtime does.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompactionSettings } from "@/components/chat-settings/compaction/CompactionSettings";
import { applyCompactionPatch } from "@/components/chat-settings/compaction/compaction-patch";
import type {
  CompactionDefaults,
  CompactionEffective,
  CompactionPatch,
  CompactionRead,
  IdleInfo,
  StoredCompaction,
} from "@/components/chat-settings/compaction/compaction-types";

const KEY = "agent:main:thread-1";

const fake = vi.hoisted(() => {
  const gateway = { status: "connected", request: vi.fn() };
  return { gateway, read: vi.fn() };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => fake.gateway }));
vi.mock("@/components/chat-settings/compaction/compaction-read", () => ({
  readCompaction: (...args: unknown[]) => fake.read(...args),
}));

const DEFAULTS: CompactionDefaults = {
  trigger: { percent: 95 },
  summary: { tokens: 10_000 },
  idle: { enabled: true, percent: 60 },
};

const EFFECTIVE: CompactionEffective = {
  model: "claude-sonnet-5-5",
  windowTokens: 200_000,
  baseTokens: 20_000,
  baseMeasured: true,
  trigger: { tokens: 191_000, clamp: null, impossible: false },
  summary: { tokens: 10_000, clamp: null },
  idleThresholdTokens: 92_000,
};

const IDLE_ON: IdleInfo = {
  applies: true,
  why: null,
  cacheLifetime: { kind: "ms", ms: 3_600_000 },
  route: { provider: "anthropic", model: "claude-sonnet-5-5" },
  minimumCacheLifetimeMs: 1_800_000,
  hasLastRequest: true,
  lastRequestStartedAt: 1_795_000_000_000,
  lastRequestPromptTokens: 60_000,
  nextCheckAt: null,
  lastCheck: null,
};

let stored: StoredCompaction;
let overrides: Partial<CompactionRead>;
let patches: CompactionPatch[];

beforeEach(() => {
  stored = {};
  overrides = {};
  patches = [];
  fake.read.mockReset();
  fake.read.mockImplementation(
    async (): Promise<CompactionRead> => ({
      stored,
      defaults: DEFAULTS,
      applies: true,
      whyNotApplicable: null,
      effective: EFFECTIVE,
      idle: IDLE_ON,
      ...overrides,
    }),
  );
  fake.gateway.request.mockReset();
  fake.gateway.request.mockImplementation(async (method: string, params: { compaction: CompactionPatch }) => {
    if (method !== "sessions.patch") return { ok: true, payload: {} };
    patches.push(params.compaction);
    stored = applyCompactionPatch(stored, params.compaction);
    return { ok: true, payload: { entry: { compaction: stored } } };
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function renderTab(readOnly = false) {
  const view = render(<CompactionSettings sessionKey={KEY} readOnly={readOnly} />);
  await screen.findByRole("heading", { name: "When to compact" });
  return view;
}

const sent = () => fake.gateway.request.mock.calls.filter(([method]) => method === "sessions.patch");
const region = (name: string) => screen.getByRole("region", { name });

describe("the compaction tab's settings", () => {
  it("shows each setting with its default and what it comes to in tokens on the chat's model", async () => {
    await renderTab();

    expect(screen.getByRole("heading", { name: "Summary size" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "While idle" })).toBeInTheDocument();

    const trigger = region("When to compact");
    expect(trigger).toHaveTextContent("Default: 95%. This chat uses it.");
    expect(trigger).toHaveTextContent("Compacts at about 191,000 of 200,000 tokens on claude-sonnet-5-5.");
    expect(trigger).toHaveTextContent("The base prompt is about 20,000 tokens, as the provider counted it.");
    expect(within(trigger).getByRole("textbox", { name: "Compact at this percentage" })).toHaveValue("95");

    const summary = region("Summary size");
    expect(summary).toHaveTextContent("Default: 10,000 tokens. This chat uses it.");
    expect(summary).toHaveTextContent("Asks for about 10,000 tokens on claude-sonnet-5-5.");
    expect(within(summary).getByRole("textbox", { name: "Summary size in tokens" })).toHaveValue("10,000");

    const idle = region("While idle");
    expect(idle).toHaveTextContent("Default: On, past 60%. This chat uses it.");
    expect(idle).toHaveTextContent("Compacts a conversation that has passed about 92,000 tokens.");
    expect(idle).toHaveTextContent("This model's cache lasts about 1 hour.");
    expect(within(idle).getByRole("switch", { name: "Compact while idle" })).toBeChecked();
    expect(within(idle).queryByRole("note")).not.toBeInTheDocument();
    expect(sent()).toHaveLength(0);
  });

  it("says in plain words that a percentage counts the conversation above the base prompt", async () => {
    await renderTab();
    expect(
      screen.getByText(/A percentage of the conversation counts what is above the base prompt \(the system prompt and the tools\), not the whole window\./),
    ).toBeInTheDocument();
  });

  it("says where a default is this instance's own setting", async () => {
    overrides = {
      defaults: {
        ...DEFAULTS,
        trigger: { percent: 80 },
        sources: { trigger: "config", summary: "default", idleEnabled: "default", idlePercent: "config" },
      },
    };
    await renderTab();

    expect(region("When to compact")).toHaveTextContent("Default: 80%, set for this instance");
    expect(region("Summary size")).toHaveTextContent("Default: 10,000 tokens. This chat uses it.");
    expect(region("While idle")).toHaveTextContent("Default: On, past 60%, set for this instance");
  });

  it("shows the built-in defaults: idle at 30% for an operator or Admin chat, and 65% with idle at 30% for an arc operator chat", async () => {
    overrides = {
      defaults: {
        ...DEFAULTS,
        idle: { enabled: true, percent: 30 },
        sources: { trigger: "default", summary: "default", idleEnabled: "default", idlePercent: "default" },
      },
    };
    const { unmount } = await renderTab();
    const operatorIdle = region("While idle");
    expect(operatorIdle).toHaveTextContent("Default: On, past 30%. This chat uses it.");
    expect(operatorIdle).not.toHaveTextContent("set for this instance");
    expect(within(operatorIdle).getByRole("switch", { name: "Compact while idle" })).toBeChecked();
    expect(within(operatorIdle).queryByRole("button", { name: "Use default" })).not.toBeInTheDocument();
    unmount();

    overrides = {
      defaults: {
        ...DEFAULTS,
        trigger: { percent: 65 },
        idle: { enabled: true, percent: 30 },
        sources: { trigger: "default", summary: "default", idleEnabled: "default", idlePercent: "default" },
      },
    };
    await renderTab();
    const arcIdle = region("While idle");
    expect(region("When to compact")).toHaveTextContent("Default: 65%. This chat uses it.");
    expect(arcIdle).toHaveTextContent("Default: On, past 30%. This chat uses it.");
    expect(arcIdle).not.toHaveTextContent("set for this instance");
    expect(within(arcIdle).getByRole("switch", { name: "Compact while idle" })).toBeChecked();
    expect(within(arcIdle).queryByRole("button", { name: "Use default" })).not.toBeInTheDocument();
  });

  it("shows the chat's own values over the defaults, with a way back to each default", async () => {
    stored = { trigger: { percent: 50 }, summary: { percent: 5 }, idle: { enabled: false } };
    await renderTab();

    const trigger = region("When to compact");
    expect(within(trigger).getByRole("radio", { name: "50%" })).toBeChecked();
    expect(within(trigger).queryByRole("textbox")).not.toBeInTheDocument();
    expect(trigger).toHaveTextContent("Default: 95%");
    expect(trigger).not.toHaveTextContent("This chat uses it");
    expect(within(trigger).getByRole("button", { name: "Use default" })).toBeInTheDocument();

    expect(within(region("Summary size")).getByRole("radio", { name: "5%" })).toBeChecked();
    expect(within(region("While idle")).getByRole("switch")).not.toBeChecked();
  });

  it("shows a value that is not a quick pick as Other, with its box", async () => {
    stored = { trigger: { percent: 63 }, summary: { percent: 45 } };
    await renderTab();

    const trigger = region("When to compact");
    expect(within(trigger).getByRole("radio", { name: "Other" })).toBeChecked();
    expect(within(trigger).getByRole("textbox", { name: "Compact at this percentage" })).toHaveValue("63");
    const summary = region("Summary size");
    expect(within(summary).getByRole("radio", { name: "Other %" })).toBeChecked();
    expect(within(summary).getByRole("textbox", { name: "Summary size as a percentage of the window" })).toHaveValue("45");
  });

  it("leaves the token lines out when the read resolves no model, and still shows the defaults and idle's reason", async () => {
    overrides = {
      effective: null,
      idle: { ...IDLE_ON, applies: false, why: "cache_unknown", cacheLifetime: { kind: "unknown" } },
    };
    await renderTab();

    const trigger = region("When to compact");
    expect(trigger).toHaveTextContent("Default: 95%");
    expect(trigger).not.toHaveTextContent("Compacts at about");
    expect(trigger).not.toHaveTextContent("base prompt is");
    expect(region("While idle")).toHaveTextContent("Idle compaction isn't available: this model doesn't support it.");
  });

  describe("saving", () => {
    it("saves the switch from a percentage to when full, and a way back clears it", async () => {
      await renderTab();

      fireEvent.click(screen.getByRole("radio", { name: "When full" }));

      await waitFor(() => expect(patches).toEqual([{ trigger: "full" }]));
      expect(fake.gateway.request).toHaveBeenCalledWith("sessions.patch", { key: KEY, compaction: { trigger: "full" } });
      const trigger = region("When to compact");
      expect(within(trigger).getByRole("radio", { name: "When full" })).toBeChecked();
      expect(within(trigger).queryByRole("textbox")).not.toBeInTheDocument();

      fireEvent.click(await within(trigger).findByRole("button", { name: "Use default" }));

      await waitFor(() => expect(patches).toEqual([{ trigger: "full" }, { trigger: null }]));
      await waitFor(() => expect(within(trigger).queryByRole("button", { name: "Use default" })).not.toBeInTheDocument());
      expect(within(trigger).getByRole("textbox", { name: "Compact at this percentage" })).toHaveValue("95");
    });

    it("saves a percentage typed into the box when the person leaves it, and on Enter", async () => {
      await renderTab();
      const box = screen.getByRole("textbox", { name: "Compact at this percentage" });

      fireEvent.change(box, { target: { value: "50" } });
      expect(patches).toEqual([]);
      fireEvent.blur(box);
      await waitFor(() => expect(patches).toEqual([{ trigger: { percent: 50 } }]));

      fireEvent.change(box, { target: { value: "80" } });
      fireEvent.keyDown(box, { key: "Enter" });
      await waitFor(() => expect(patches).toEqual([{ trigger: { percent: 50 } }, { trigger: { percent: 80 } }]));
    });

    it("does not send a number out of range, and says what the box takes", async () => {
      await renderTab();
      const box = screen.getByRole("textbox", { name: "Compact at this percentage" });

      fireEvent.change(box, { target: { value: "150" } });
      fireEvent.blur(box);

      expect(await screen.findByRole("alert")).toHaveTextContent("Enter a whole number from 1 to 100.");
      expect(box).toHaveAttribute("aria-invalid", "true");
      expect(box).toHaveAccessibleDescription("Enter a whole number from 1 to 100.");
      expect(patches).toEqual([]);

      fireEvent.change(box, { target: { value: "ninety" } });
      fireEvent.blur(box);
      expect(patches).toEqual([]);
    });

    it("does not send a value the chat already has", async () => {
      await renderTab();
      const box = screen.getByRole("textbox", { name: "Compact at this percentage" });

      fireEvent.change(box, { target: { value: "95" } });
      fireEvent.blur(box);

      expect(patches).toEqual([]);
    });

    it("saves the summary size as tokens or as a share of the window", async () => {
      await renderTab();
      const summary = region("Summary size");

      const sizeBox = within(summary).getByRole("textbox", { name: "Summary size in tokens" });
      fireEvent.change(sizeBox, { target: { value: "20,000" } });
      fireEvent.blur(sizeBox);
      await waitFor(() => expect(patches).toEqual([{ summary: { tokens: 20_000 } }]));

      // Another share than the picks: Other opens its box on the share the chat has.
      fireEvent.click(within(summary).getByRole("radio", { name: "Other %" }));
      await waitFor(() => expect(patches.at(-1)).toEqual({ summary: { percent: 5 } }));
      const share = await within(summary).findByRole("textbox", { name: "Summary size as a percentage of the window" });
      expect(share).toHaveValue("5");
      fireEvent.change(share, { target: { value: "35" } });
      fireEvent.blur(share);
      await waitFor(() => expect(patches.at(-1)).toEqual({ summary: { percent: 35 } }));

      // A share past the 50% the writer takes is not sent.
      fireEvent.change(share, { target: { value: "60" } });
      fireEvent.blur(share);
      expect(patches).toHaveLength(3);
      expect(await within(summary).findByRole("alert")).toHaveTextContent("Enter a whole number from 1 to 50.");
    });

    it("saves idle on or off and its percentage, each on its own", async () => {
      await renderTab();
      const idle = region("While idle");

      fireEvent.click(within(idle).getByRole("switch", { name: "Compact while idle" }));
      await waitFor(() => expect(patches).toEqual([{ idle: { enabled: false } }]));
      await waitFor(() => expect(within(idle).getByRole("textbox", { name: "Idle compaction percentage" })).toBeDisabled());

      fireEvent.click(within(idle).getByRole("switch", { name: "Compact while idle" }));
      await waitFor(() => expect(patches.at(-1)).toEqual({ idle: { enabled: true } }));

      const box = await waitFor(() => {
        const field = within(idle).getByRole("textbox", { name: "Idle compaction percentage" });
        expect(field).toBeEnabled();
        return field;
      });
      fireEvent.change(box, { target: { value: "70" } });
      fireEvent.blur(box);
      await waitFor(() => expect(patches.at(-1)).toEqual({ idle: { percent: 70 } }));

      fireEvent.click(await within(idle).findByRole("button", { name: "Use default" }));
      await waitFor(() => expect(patches.at(-1)).toEqual({ idle: null }));
    });

    it("applies two quick changes in the order they were made", async () => {
      await renderTab();

      fireEvent.click(screen.getByRole("radio", { name: "When full" }));
      fireEvent.click(within(region("While idle")).getByRole("switch"));

      await waitFor(() => expect(patches).toEqual([{ trigger: "full" }, { idle: { enabled: false } }]));
    });

    it("drops a change the runtime did not take, and says so", async () => {
      fake.gateway.request.mockImplementation(async () => ({
        ok: false,
        error: { code: "x", message: "invalid compaction.trigger (use ...)" },
      }));
      await renderTab();

      fireEvent.click(screen.getByRole("radio", { name: "When full" }));

      expect(await screen.findByRole("alert")).toHaveTextContent("That change could not be saved. Try again.");
      // The runtime's own wording is for engineers and is not shown.
      expect(screen.queryByText(/invalid compaction/)).not.toBeInTheDocument();
      await waitFor(() =>
        expect(within(region("When to compact")).getByRole("radio", { name: "Other" })).toBeChecked(),
      );
    });

    it("re-reads the figures after a change, so they follow the new setting", async () => {
      await renderTab();
      fake.read.mockImplementation(async (): Promise<CompactionRead> => ({
        stored,
        defaults: DEFAULTS,
        applies: true,
        whyNotApplicable: null,
        effective: { ...EFFECTIVE, trigger: { tokens: 110_000, clamp: null, impossible: false } },
        idle: IDLE_ON,
      }));

      const box = screen.getByRole("textbox", { name: "Compact at this percentage" });
      fireEvent.change(box, { target: { value: "50" } });
      fireEvent.blur(box);

      await waitFor(() =>
        expect(region("When to compact")).toHaveTextContent("Compacts at about 110,000 of 200,000 tokens"),
      );
    });
  });

  describe("the quick picks", () => {
    it("offers when full, 20, 50 and 80%, and Other for when to compact, every choice the same size", async () => {
      await renderTab();
      const trigger = region("When to compact");

      const choices = within(trigger).getAllByRole("radio");
      expect(choices.map((choice) => choice.textContent)).toEqual(["When full", "20%", "50%", "80%", "Other"]);
      expect(new Set(choices.map((choice) => choice.className)).size).toBe(1);
      // The default, 95%, is not a pick, so it reads as Other with its box.
      expect(within(trigger).getByRole("radio", { name: "Other" })).toBeChecked();
      expect(within(trigger).getByRole("textbox", { name: "Compact at this percentage" })).toHaveValue("95");
      // Nothing else in the row is a button: only the choices, and a box.
      expect(within(trigger).queryAllByRole("button")).toEqual([]);
    });

    it("offers tokens, 2, 5 and 10%, and Other % for the summary size, every choice the same size", async () => {
      await renderTab();
      const summary = region("Summary size");

      const choices = within(summary).getAllByRole("radio");
      expect(choices.map((choice) => choice.textContent)).toEqual(["Tokens", "2%", "5%", "10%", "Other %"]);
      expect(new Set(choices.map((choice) => choice.className)).size).toBe(1);
      expect(within(summary).getByRole("radio", { name: "Tokens" })).toBeChecked();
      expect(within(summary).queryAllByRole("button")).toEqual([]);
    });

    it.each([20, 50, 80])("saves %i%% for when to compact in one press, with no box", async (percent) => {
      await renderTab();
      const trigger = region("When to compact");

      fireEvent.click(within(trigger).getByRole("radio", { name: `${percent}%` }));

      await waitFor(() => expect(patches).toEqual([{ trigger: { percent } }]));
      await waitFor(() => expect(within(trigger).getByRole("radio", { name: `${percent}%` })).toBeChecked());
      expect(within(trigger).queryByRole("textbox")).not.toBeInTheDocument();
    });

    it.each([2, 5, 10])("saves %i%% of the window for the summary size in one press, with no box", async (percent) => {
      await renderTab();
      const summary = region("Summary size");

      fireEvent.click(within(summary).getByRole("radio", { name: `${percent}%` }));

      await waitFor(() => expect(patches).toEqual([{ summary: { percent } }]));
      await waitFor(() => expect(within(summary).getByRole("radio", { name: `${percent}%` })).toBeChecked());
      expect(within(summary).queryByRole("textbox")).not.toBeInTheDocument();
    });

    it("goes back to tokens from a share, starting from the default size", async () => {
      stored = { summary: { percent: 5 } };
      await renderTab();
      const summary = region("Summary size");

      fireEvent.click(within(summary).getByRole("radio", { name: "Tokens" }));

      await waitFor(() => expect(patches).toEqual([{ summary: { tokens: 10_000 } }]));
      expect(await within(summary).findByRole("textbox", { name: "Summary size in tokens" })).toHaveValue("10,000");
    });

    it("opens the box on the value the chat has when Other is pressed, saving nothing, and keeps it open while the person types a value that is itself a pick", async () => {
      stored = { trigger: { percent: 50 } };
      await renderTab();
      const trigger = region("When to compact");

      fireEvent.click(within(trigger).getByRole("radio", { name: "Other" }));

      const box = await within(trigger).findByRole("textbox", { name: "Compact at this percentage" });
      expect(box).toHaveValue("50");
      expect(patches).toEqual([]);
      fireEvent.change(box, { target: { value: "80" } });
      fireEvent.blur(box);
      await waitFor(() => expect(patches).toEqual([{ trigger: { percent: 80 } }]));
      // Still in Other, with its box, although 80 is a pick: the person is working there.
      expect(within(trigger).getByRole("radio", { name: "Other" })).toBeChecked();
      expect(within(trigger).getByRole("textbox", { name: "Compact at this percentage" })).toBeInTheDocument();

      fireEvent.click(within(trigger).getByRole("radio", { name: "20%" }));
      await waitFor(() => expect(patches.at(-1)).toEqual({ trigger: { percent: 20 } }));
      await waitFor(() => expect(within(trigger).queryByRole("textbox")).not.toBeInTheDocument());
    });

    it("starts from the default share when Other is pressed on a chat that compacts when full", async () => {
      stored = { trigger: "full" };
      await renderTab();
      const trigger = region("When to compact");

      fireEvent.click(within(trigger).getByRole("radio", { name: "Other" }));

      await waitFor(() => expect(patches).toEqual([{ trigger: { percent: 95 } }]));
      expect(await within(trigger).findByRole("textbox", { name: "Compact at this percentage" })).toHaveValue("95");
    });

    it("shows nothing as pressed again on the pick the chat already has", async () => {
      stored = { trigger: { percent: 50 } };
      await renderTab();

      fireEvent.click(within(region("When to compact")).getByRole("radio", { name: "50%" }));

      await act(async () => {});
      expect(patches).toEqual([]);
    });

    it("fixes every choice of both rows in a chat nobody can write in", async () => {
      await renderTab(true);
      for (const name of ["When to compact", "Summary size"]) {
        for (const choice of within(region(name)).getAllByRole("radio")) expect(choice).toBeDisabled();
      }
    });
  });

  describe("a value that was moved", () => {
    it("shows the effective figure and why a trigger was raised", async () => {
      stored = { trigger: { percent: 20 }, summary: { percent: 30 } };
      overrides = {
        effective: {
          ...EFFECTIVE,
          trigger: { tokens: 62_000, clamp: { reason: "no_room_to_free", requestedTokens: 56_000 }, impossible: false },
          summary: { tokens: 60_000, clamp: null },
        },
      };
      await renderTab();

      const trigger = region("When to compact");
      expect(trigger).toHaveTextContent("Compacts at about 62,000 of 200,000 tokens on claude-sonnet-5-5.");
      const note = within(trigger).getByRole("note");
      expect(note).toHaveTextContent("Raised from about 56,000 to about 62,000 tokens.");
      expect(note).toHaveTextContent("A compaction has to free something");
      expect(note).toHaveAttribute("data-setting-note", "warning");
    });

    it("shows why a trigger past the window was lowered, and why a summary size was", async () => {
      stored = { summary: { percent: 30 } };
      overrides = {
        effective: {
          ...EFFECTIVE,
          trigger: { tokens: 200_000, clamp: { reason: "past_window", requestedTokens: 250_000 }, impossible: false },
          summary: {
            tokens: 64_000,
            clamp: { reason: "model_output_limit", requestedTokens: 300_000, outputLimitTokens: 128_000 },
          },
        },
      };
      await renderTab();

      expect(within(region("When to compact")).getByRole("note")).toHaveTextContent(
        "Lowered from about 250,000 to about 200,000 tokens, the most this model's window holds.",
      );
      const summary = region("Summary size");
      expect(summary).toHaveTextContent("Asks for about 64,000 tokens on claude-sonnet-5-5.");
      expect(within(summary).getByRole("note")).toHaveTextContent(
        "Lowered from about 300,000 to about 64,000 tokens. This model can write about 128,000 tokens in one reply, and the reply also needs room to think before it writes the summary.",
      );
    });

    it("says when the base prompt alone does not fit the model's window", async () => {
      overrides = {
        effective: {
          ...EFFECTIVE,
          windowTokens: 8_000,
          baseTokens: 20_000,
          trigger: { tokens: 8_000, clamp: null, impossible: true },
        },
      };
      await renderTab();

      expect(within(region("When to compact")).getByRole("note")).toHaveTextContent(
        "The base prompt alone is larger than this model's window",
      );
    });
  });

  describe("idle compaction", () => {
    const blocked = (why: IdleInfo["why"], extra: Partial<IdleInfo> = {}): Partial<CompactionRead> => ({
      idle: { ...IDLE_ON, applies: false, why, ...extra },
    });

    it("shows idle off with the reason and the cache's lifetime when the route's cache is too short, and it cannot be turned on", async () => {
      stored = { idle: { enabled: true } };
      overrides = blocked("cache_too_short", { cacheLifetime: { kind: "ms", ms: 300_000 } });
      await renderTab();

      const idle = region("While idle");
      const toggle = within(idle).getByRole("switch", { name: "Compact while idle" });
      expect(toggle).not.toBeChecked();
      expect(toggle).toBeDisabled();
      expect(within(idle).getByRole("textbox", { name: "Idle compaction percentage" })).toBeDisabled();
      expect(within(idle).getByRole("note")).toHaveTextContent(
        "Its cache lasts about 5 minutes, but idle compaction needs at least 30 minutes",
      );
      expect(within(idle).getByRole("note")).toHaveAttribute("data-setting-note", "info");
      // The chat's own value is left as it is.
      expect(sent()).toHaveLength(0);
    });

    it.each([
      ["cache_unknown", "Idle compaction isn't available: this model doesn't support it."],
      ["cache_none", "Not available for this model. It has no cache"],
      ["server_compaction", "Not needed here. The provider compacts this conversation on its own server."],
      ["memory_session", "Not used here. This chat belongs to Arc's memory system"],
      ["native_mode", "Not used here. This chat runs in a mode that looks after its own context."],
      ["history_limited", "Not used here. This chat's channel shows only part of the conversation"],
      ["other", "Idle compaction is not available for this chat right now."],
    ] as const)("gives the reason %s in words, with the switch off and fixed", async (why, text) => {
      overrides = blocked(why, { cacheLifetime: { kind: "unknown" } });
      await renderTab();

      const idle = region("While idle");
      expect(within(idle).getByRole("note")).toHaveTextContent(text);
      expect(within(idle).getByRole("switch")).toBeDisabled();
      expect(within(idle).getByRole("switch")).not.toBeChecked();
    });

    it("says a helper chat has idle off by default, and lets it be turned on", async () => {
      overrides = {
        defaults: { ...DEFAULTS, idle: { enabled: false, percent: 60 } },
        ...blocked("chat_kind", { cacheLifetime: { kind: "ms", ms: 3_600_000 } }),
      };
      await renderTab();

      const idle = region("While idle");
      expect(within(idle).getByRole("note")).toHaveTextContent("Idle compaction is off by default for chats you don't type in yourself");
      expect(idle).toHaveTextContent("Default: Off");
      const toggle = within(idle).getByRole("switch", { name: "Compact while idle" });
      expect(toggle).not.toBeChecked();
      expect(toggle).toBeEnabled();

      fireEvent.click(toggle);

      await waitFor(() => expect(patches).toEqual([{ idle: { enabled: true } }]));
      // Once it is on, the note about it being off is stale and goes.
      await waitFor(() => expect(within(idle).queryByRole("note")).not.toBeInTheDocument());
    });

    it("says a chat with no request yet gets idle after its first message, and still lets it be turned on", async () => {
      overrides = {
        defaults: { ...DEFAULTS, idle: { enabled: false, percent: 60 } },
        ...blocked("chat_kind", { hasLastRequest: false, cacheLifetime: { kind: "unknown" } }),
      };
      await renderTab();

      const idle = region("While idle");
      expect(within(idle).getByRole("note")).toHaveTextContent(
        "Idle compaction is off until this chat's first message. After that it is on for chats you use directly",
      );
      expect(within(idle).getByRole("note")).not.toHaveTextContent("off by default for chats you don't type in yourself");
      expect(within(idle).getByRole("switch", { name: "Compact while idle" })).toBeEnabled();
    });

    it("shows nothing about why when the setting itself is off", async () => {
      stored = { idle: { enabled: false } };
      overrides = blocked("off");
      await renderTab();

      const idle = region("While idle");
      expect(within(idle).queryByRole("note")).not.toBeInTheDocument();
      expect(within(idle).getByRole("switch")).toBeEnabled();
      expect(within(idle).getByRole("switch")).not.toBeChecked();
    });

    // The clock is pinned (the Date only, so waitFor still runs): the lines show a bare time for today and a
    // date with the time for another day, so a run just before midnight put "next check" on tomorrow.
    it.each([
      ["midday", new Date(2026, 10, 16, 12, 0, 0)],
      ["ten minutes before midnight", new Date(2026, 10, 16, 23, 50, 0)],
    ] as const)("shows the next and the last check, and leaves them out when there are none, at %s", async (_name, now) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      const time = (at: number) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(at);
      const dayAndTime = (at: number) =>
        new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(at);
      const next = now.getTime() + 40 * 60_000;
      const last = now.getTime() - 3_600_000;
      overrides = { idle: { ...IDLE_ON, nextCheckAt: next, lastCheck: { at: last, outcome: "skipped" } } };
      await renderTab();

      const sameDay = (at: number) => new Date(at).toDateString() === now.toDateString();
      const idle = region("While idle");
      expect(idle).toHaveTextContent(`Next check at ${sameDay(next) ? time(next) : dayAndTime(next)}.`);
      expect(idle).toHaveTextContent(`Last check ${sameDay(last) ? time(last) : dayAndTime(last)}: left the chat alone.`);
      cleanup();

      overrides = {};
      await renderTab();
      expect(region("While idle")).not.toHaveTextContent(/Next check|Last check/);
    });
  });

  describe("settings that do not decide compaction here", () => {
    it("shows them fixed, says why once, and gives no figures", async () => {
      stored = { trigger: { percent: 63 } };
      overrides = {
        applies: false,
        whyNotApplicable: "server_compaction",
        idle: { ...IDLE_ON, applies: false, why: "server_compaction" },
      };
      await renderTab();

      expect(screen.getAllByText(/The provider compacts this conversation on its own server/).length).toBeGreaterThan(0);
      expect(screen.getByText(/so these settings do not apply/)).toBeInTheDocument();
      const trigger = region("When to compact");
      expect(within(trigger).getByRole("textbox", { name: "Compact at this percentage" })).toBeDisabled();
      for (const radio of within(trigger).getAllByRole("radio")) expect(radio).toBeDisabled();
      expect(trigger).not.toHaveTextContent("Compacts at about");
      expect(within(trigger).queryByRole("button", { name: "Use default" })).not.toBeInTheDocument();
      expect(within(region("Summary size")).getByRole("textbox")).toBeDisabled();
      expect(within(region("While idle")).getByRole("switch")).toBeDisabled();
    });

    it.each([
      ["memory_session", "belongs to Arc's memory system"],
      ["native_mode", "runs in a mode that manages its own context"],
      [null, "These settings do not decide when this chat is compacted."],
    ] as const)("gives the reason %s in words", async (why, text) => {
      overrides = { applies: false, whyNotApplicable: why };
      await renderTab();
      expect(screen.getByText(new RegExp(text.replace(/[.'()]/g, "\\$&")))).toBeInTheDocument();
    });
  });

  describe("a chat nobody can write in", () => {
    it("shows the settings and changes none of them", async () => {
      stored = { trigger: { percent: 63 } };
      await renderTab(true);

      expect(screen.getByText(/This chat is read-only/)).toBeInTheDocument();
      const trigger = region("When to compact");
      expect(within(trigger).getByRole("textbox", { name: "Compact at this percentage" })).toBeDisabled();
      for (const radio of within(trigger).getAllByRole("radio")) expect(radio).toBeDisabled();
      expect(within(region("While idle")).getByRole("switch")).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Use default" })).not.toBeInTheDocument();
    });
  });

  describe("loading", () => {
    it("says so while the read is on its way, once it is 300 ms late and not before", async () => {
      fake.read.mockImplementation(() => new Promise(() => {}));
      render(<CompactionSettings sessionKey={KEY} readOnly={false} />);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(await screen.findByRole("status")).toHaveTextContent("Loading settings…");
    });

    it("says it could not load them, and tries again on request", async () => {
      fake.read.mockRejectedValueOnce(new Error("offline"));
      render(<CompactionSettings sessionKey={KEY} readOnly={false} />);

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("The settings could not be loaded");
      expect(screen.queryByRole("heading", { name: "When to compact" })).not.toBeInTheDocument();

      fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));

      expect(await screen.findByRole("heading", { name: "When to compact" })).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });
});
