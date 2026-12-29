import { describe, expect, it } from "vitest";
import { mergeOperatorRouting, readOperatorRoutingForLevel } from "./contract.js";
import {
  ALL_CHANNELS_REF,
  buildCurrentModeRouting,
  buildStartingModesSeed,
  DEFAULT_ONE_AFTER_ANOTHER_WAIT_MS,
  evaluateModeWarnings,
  isPreRingStockSleepRouting,
  isValidModeChannelRef,
  MODE_ROW_REF_MAX_LENGTH,
  normalizeModeChannelRef,
  parseModeChannelRef,
  resolveModeChannelRefs,
  STOCK_AWAY_ROUTING,
  STOCK_SLEEP_ROUTING,
  validateModeRoutingTable,
  type ModeResolvableCardRow,
} from "./modes-contract.js";

/**
 * Masked fixture captured read-only from a real operator.json (30 Nov 2026).
 * All addresses, chat ids, and accounts are replaced with synthetic placeholders;
 * the channel keys, target structure, and `routing` table are verbatim.
 */
const OPERATOR_JSON_FIXTURE = {
  channels: {
    telegram: [{ chat_id: "masked-telegram-chat-1" }],
    email: [
      {
        to: "masked-operator@example.test", // pii-ok: synthetic masked test fixture
        label: "primary",
        account: "masked-email-account",
      },
    ],
  },
  routing: {
    fyi: ["telegram"],
    critical: ["telegram", "in-app"],
    normal: ["telegram", "in-app"],
    default: [],
  },
} as const;

describe("mode channel reference grammar", () => {
  it("accepts wildcard, channel slugs, and row:<id> refs", () => {
    expect(normalizeModeChannelRef("*")).toBe(ALL_CHANNELS_REF);
    expect(normalizeModeChannelRef("  *  ")).toBe(ALL_CHANNELS_REF);
    expect(normalizeModeChannelRef("telegram")).toBe("telegram");
    expect(normalizeModeChannelRef(" In-App ")).toBe("in-app");
    expect(normalizeModeChannelRef("custom_ch-01")).toBe("custom_ch-01");
    expect(normalizeModeChannelRef("row:cch_abc123")).toBe("row:cch_abc123");
    expect(normalizeModeChannelRef("row:self:in-app")).toBe("row:self:in-app");
    expect(normalizeModeChannelRef(" row:RowCasePreserved ")).toBe("row:RowCasePreserved");
    expect(isValidModeChannelRef("row:abc")).toBe(true);
  });

  it("rejects malformed refs at write boundaries", () => {
    const invalid = [
      "",
      "   ",
      "row:",
      "row:has space",
      "ROW:abc",
      `row:${"a".repeat(MODE_ROW_REF_MAX_LENGTH)}`,
      "-leading-dash",
      "_leading_underscore",
      "bad:slug",
      "a".repeat(65),
      "space inside",
      null,
      undefined,
      42,
    ];
    for (const candidate of invalid) {
      expect(normalizeModeChannelRef(candidate), String(candidate)).toBeNull();
      expect(isValidModeChannelRef(candidate), String(candidate)).toBe(false);
    }
  });

  it("parses refs into typed discriminants", () => {
    expect(parseModeChannelRef("*")).toEqual({ kind: "all" });
    expect(parseModeChannelRef("Telegram")).toEqual({ kind: "channel", channelId: "telegram" });
    expect(parseModeChannelRef("row:cch_1")).toEqual({ kind: "row", rowId: "cch_1" });
    expect(parseModeChannelRef("row:")).toBeNull();
  });
});

describe("validateModeRoutingTable", () => {
  it("validates and normalizes a complete routing table and deduplicates repeated refs", () => {
    const result = validateModeRoutingTable({
      urgent: { channels: ["*", "  *  "], strategy: "all-at-once" },
      normal: {
        channels: ["In-App", "push", "telegram", "in-app"],
        strategy: "one-after-another",
        stepWaitMs: 300_000,
      },
      low: { channels: [], strategy: "best-one" },
    });
    expect(result).toEqual({
      ok: true,
      routing: {
        urgent: { channels: ["*"], strategy: "all-at-once" },
        normal: {
          channels: ["in-app", "push", "telegram"],
          strategy: "one-after-another",
          stepWaitMs: 300_000,
        },
        low: { channels: [], strategy: "best-one" },
      },
    });
  });

  it("rejects invalid channel refs with invalid_mode_channel_ref", () => {
    const result = validateModeRoutingTable({
      urgent: { channels: ["row:bad space"], strategy: "all-at-once" },
      normal: { channels: [], strategy: "best-one" },
      low: { channels: [], strategy: "all-at-once" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("invalid_mode_channel_ref");
    }
  });

  it("rejects unknown strategies with invalid_mode_strategy", () => {
    const result = validateModeRoutingTable({
      urgent: { channels: ["*"], strategy: "round-robin" },
      normal: { channels: [], strategy: "best-one" },
      low: { channels: [], strategy: "all-at-once" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("invalid_mode_strategy");
    }
  });
});

describe("resolveModeChannelRefs", () => {
  const cardRows: ModeResolvableCardRow[] = [
    { id: "cch_tg_1", channel: "telegram" },
    { id: "cch_em_1", channel: "email" },
    { id: "cch_tg_2", channel: "telegram" },
    { id: "self:in-app", channel: "in-app" },
    { id: "self:push", channel: "push" },
  ];

  it("expands '*' into one step per distinct channel in card row order, grouping channel rows together", () => {
    const steps = resolveModeChannelRefs(["*"], cardRows);
    expect(steps).toEqual([
      {
        ref: "*",
        channel: "telegram",
        rows: [
          { id: "cch_tg_1", channel: "telegram" },
          { id: "cch_tg_2", channel: "telegram" },
        ],
      },
      { ref: "*", channel: "email", rows: [{ id: "cch_em_1", channel: "email" }] },
      { ref: "*", channel: "in-app", rows: [{ id: "self:in-app", channel: "in-app" }] },
      { ref: "*", channel: "push", rows: [{ id: "self:push", channel: "push" }] },
    ]);
  });

  it("skips absent channels and missing row ids cleanly without error", () => {
    const steps = resolveModeChannelRefs(["slack", "row:missing_row", "push", "signal"], cardRows);
    expect(steps).toEqual([{ ref: "push", channel: "push", rows: [{ id: "self:push", channel: "push" }] }]);
  });

  it("deduplicates rows selected by earlier row:<id> or channel refs", () => {
    const steps = resolveModeChannelRefs(["row:cch_tg_2", "telegram", "row:cch_tg_1", "row:self:in-app"], cardRows);
    expect(steps).toEqual([
      { ref: "row:cch_tg_2", channel: "telegram", rows: [{ id: "cch_tg_2", channel: "telegram" }] },
      { ref: "telegram", channel: "telegram", rows: [{ id: "cch_tg_1", channel: "telegram" }] },
      {
        ref: "row:self:in-app",
        channel: "in-app",
        rows: [{ id: "self:in-app", channel: "in-app" }],
      },
    ]);
  });

  it("works identically for arbitrary made-up channel slugs with zero hardcoded names", () => {
    const customRows: ModeResolvableCardRow[] = [
      { id: "row_pigeon_1", channel: "carrier-pigeon" },
      { id: "row_smoke_1", channel: "smoke-signal" },
    ];
    expect(resolveModeChannelRefs(["smoke-signal", "*"], customRows)).toEqual([
      {
        ref: "smoke-signal",
        channel: "smoke-signal",
        rows: [{ id: "row_smoke_1", channel: "smoke-signal" }],
      },
      {
        ref: "*",
        channel: "carrier-pigeon",
        rows: [{ id: "row_pigeon_1", channel: "carrier-pigeon" }],
      },
    ]);
  });
});

describe("evaluateModeWarnings", () => {
  const cardRows: ModeResolvableCardRow[] = [
    { id: "cch_tg_1", channel: "telegram" },
    { id: "self:in-app", channel: "in-app" },
  ];

  it("warns urgent_goes_nowhere when Urgent resolves to zero channels", () => {
    const emptyUrgent = evaluateModeWarnings(
      {
        urgent: { channels: [], strategy: "all-at-once" },
        normal: { channels: ["in-app"], strategy: "best-one" },
        low: { channels: [], strategy: "all-at-once" },
      },
      cardRows,
    );
    expect(emptyUrgent).toHaveLength(1);
    expect(emptyUrgent[0]?.code).toBe("urgent_goes_nowhere");

    const absentOnly = evaluateModeWarnings(
      {
        urgent: { channels: ["push", "slack"], strategy: "all-at-once" },
        normal: { channels: [], strategy: "all-at-once" },
        low: { channels: [], strategy: "all-at-once" },
      },
      cardRows,
    );
    expect(absentOnly).toHaveLength(1);
    expect(absentOnly[0]?.code).toBe("urgent_goes_nowhere");
  });

  it("returns no warnings when at least one Urgent channel resolves on the card", () => {
    const ok = evaluateModeWarnings(
      {
        urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
        normal: { channels: [], strategy: "all-at-once" },
        low: { channels: [], strategy: "all-at-once" },
      },
      cardRows,
    );
    expect(ok).toEqual([]);
  });

  it("treats disabled or unconfigured channels (availability.ok === false) as unreachable", () => {
    const disabledOnly: ModeResolvableCardRow[] = [
      { id: "cch_slack_1", channel: "slack", capabilities: { availability: { ok: false } } },
      { id: "cch_tg_1", channel: "telegram", capabilities: { availability: { ok: true } } },
    ];
    const warned = evaluateModeWarnings(
      {
        urgent: { channels: ["slack"], strategy: "all-at-once" },
        normal: { channels: [], strategy: "all-at-once" },
        low: { channels: [], strategy: "all-at-once" },
      },
      disabledOnly,
    );
    expect(warned).toHaveLength(1);
    expect(warned[0]?.code).toBe("urgent_goes_nowhere");

    const reachable = evaluateModeWarnings(
      {
        urgent: { channels: ["slack", "telegram"], strategy: "all-at-once" },
        normal: { channels: [], strategy: "all-at-once" },
        low: { channels: [], strategy: "all-at-once" },
      },
      disabledOnly,
    );
    expect(reachable).toEqual([]);
  });
});

describe("starting set and real operator.json day-one parity", () => {
  it("builds the six starting modes matching A5 and contract section 4.3", () => {
    const freshSeed = buildStartingModesSeed({});
    expect(freshSeed.map((m) => [m.id, m.name])).toEqual([
      ["current", "Current"],
      ["work", "Work"],
      ["home", "Home"],
      ["travelling", "Travelling"],
      ["away", "Away"],
      ["sleep", "Sleep"],
    ]);

    expect(freshSeed[0]?.routing).toEqual({
      urgent: { channels: ["push", "in-app"], strategy: "all-at-once" },
      normal: { channels: ["push", "in-app"], strategy: "all-at-once" },
      low: { channels: ["in-app"], strategy: "all-at-once" },
    });
    expect(freshSeed[1]?.routing).toEqual({
      urgent: { channels: ["*"], strategy: "all-at-once" },
      normal: {
        channels: ["in-app", "push", "telegram"],
        strategy: "one-after-another",
        stepWaitMs: DEFAULT_ONE_AFTER_ANOTHER_WAIT_MS,
      },
      low: { channels: [], strategy: "all-at-once" },
    });
    expect(freshSeed[2]?.routing).toEqual({
      urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
      normal: { channels: ["push"], strategy: "best-one" },
      low: { channels: [], strategy: "all-at-once" },
    });
    expect(freshSeed[3]?.routing).toEqual({
      urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
      normal: { channels: ["push"], strategy: "best-one" },
      low: { channels: [], strategy: "all-at-once" },
    });
    expect(freshSeed[4]?.routing).toEqual({
      urgent: { channels: ["push", "telegram", "in-app"], strategy: "all-at-once" },
      normal: { channels: ["push", "in-app"], strategy: "all-at-once" },
      low: { channels: ["in-app"], strategy: "all-at-once" },
    });
    expect(freshSeed[4]?.routing).toEqual(STOCK_AWAY_ROUTING);
    expect(freshSeed[5]?.routing).toEqual({
      urgent: { channels: ["push", "telegram"], strategy: "all-at-once", ring: false },
      normal: { channels: [], strategy: "all-at-once" },
      low: { channels: [], strategy: "all-at-once" },
    });
    expect(freshSeed[5]?.routing).toEqual(STOCK_SLEEP_ROUTING);
  });

  it("validates optional ring boolean on level rules and matches only untouched pre-ring stock Sleep", () => {
    const valid = validateModeRoutingTable({
      urgent: { channels: ["push", "telegram"], strategy: "all-at-once", ring: false },
      normal: { channels: [], strategy: "all-at-once" },
      low: { channels: [], strategy: "all-at-once" },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.routing.urgent.ring).toBe(false);
    }

    const invalid = validateModeRoutingTable({
      urgent: { channels: ["push"], strategy: "all-at-once", ring: "no" },
      normal: { channels: [], strategy: "all-at-once" },
      low: { channels: [], strategy: "all-at-once" },
    });
    expect(invalid.ok).toBe(false);

    expect(
      isPreRingStockSleepRouting({
        urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
        normal: { channels: [], strategy: "all-at-once" },
        low: { channels: [], strategy: "all-at-once" },
      }),
    ).toBe(true);
    expect(isPreRingStockSleepRouting(STOCK_SLEEP_ROUTING)).toBe(false);
    expect(
      isPreRingStockSleepRouting({
        urgent: { channels: ["push", "telegram"], strategy: "all-at-once", ring: true },
        normal: { channels: [], strategy: "all-at-once" },
        low: { channels: [], strategy: "all-at-once" },
      }),
    ).toBe(false);
    expect(
      isPreRingStockSleepRouting({
        urgent: { channels: ["telegram"], strategy: "all-at-once" },
        normal: { channels: [], strategy: "all-at-once" },
        low: { channels: [], strategy: "all-at-once" },
      }),
    ).toBe(false);
  });

  it("reproduces the real operator.json routing exactly in Current mode (with and without phone push)", () => {
    const currentRouting = buildCurrentModeRouting(OPERATOR_JSON_FIXTURE.routing);
    expect(currentRouting).toEqual({
      urgent: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      normal: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      low: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
    });

    // Contact card mirrors the configured channels (telegram + email) plus self-registered in-app & push.
    const rowsWithPhone: ModeResolvableCardRow[] = [
      { id: "cch_tg_op", channel: "telegram" },
      { id: "cch_email_op", channel: "email" },
      { id: "self:in-app", channel: "in-app" },
      { id: "self:push", channel: "push" },
    ];
    const rowsWithoutPhone: ModeResolvableCardRow[] = [
      { id: "cch_tg_op", channel: "telegram" },
      { id: "cch_email_op", channel: "email" },
      { id: "self:in-app", channel: "in-app" },
    ];

    // With a registered phone: critical & normal reach telegram + in-app + push; fyi reaches telegram + in-app only;
    // email (configured in channels, omitted from routing) is NOT routed to in Current mode.
    expect(resolveModeChannelRefs(currentRouting.urgent.channels, rowsWithPhone).map((s) => s.channel)).toEqual([
      "telegram",
      "in-app",
      "push",
    ]);
    expect(resolveModeChannelRefs(currentRouting.normal.channels, rowsWithPhone).map((s) => s.channel)).toEqual([
      "telegram",
      "in-app",
      "push",
    ]);
    expect(resolveModeChannelRefs(currentRouting.low.channels, rowsWithPhone).map((s) => s.channel)).toEqual([
      "telegram",
      "in-app",
    ]);

    // Without a registered phone: push is skipped cleanly, leaving telegram + in-app on every level.
    expect(resolveModeChannelRefs(currentRouting.urgent.channels, rowsWithoutPhone).map((s) => s.channel)).toEqual([
      "telegram",
      "in-app",
    ]);
    expect(resolveModeChannelRefs(currentRouting.normal.channels, rowsWithoutPhone).map((s) => s.channel)).toEqual([
      "telegram",
      "in-app",
    ]);
    expect(resolveModeChannelRefs(currentRouting.low.channels, rowsWithoutPhone).map((s) => s.channel)).toEqual([
      "telegram",
      "in-app",
    ]);
  });

  it("honors routing.default fallback and explicit low/fyi push when present", () => {
    const routing = buildCurrentModeRouting({
      default: ["telegram"],
      fyi: ["push", "telegram"],
    });
    expect(routing.urgent.channels).toEqual(["telegram", "push", "in-app"]);
    expect(routing.normal.channels).toEqual(["telegram", "push", "in-app"]);
    expect(routing.low.channels).toEqual(["push", "telegram", "in-app"]);
  });

  it("produces identical Current routing for canonical-only, legacy-only, and both-keys operator configs (#681)", () => {
    const expectedCurrent = {
      urgent: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      normal: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      low: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
    };

    const canonicalOnly = buildCurrentModeRouting({
      urgent: ["telegram", "in-app"],
      normal: ["telegram", "in-app"],
      low: ["telegram"],
      default: [],
    });
    const legacyOnly = buildCurrentModeRouting({
      critical: ["telegram", "in-app"],
      normal: ["telegram", "in-app"],
      fyi: ["telegram"],
      default: [],
    });
    const bothPresentCanonicalWins = buildCurrentModeRouting({
      urgent: ["telegram", "in-app"],
      critical: ["email"],
      normal: ["telegram", "in-app"],
      low: ["telegram"],
      fyi: ["email"],
      default: [],
    });

    expect(canonicalOnly).toEqual(expectedCurrent);
    expect(legacyOnly).toEqual(expectedCurrent);
    expect(bothPresentCanonicalWins).toEqual(expectedCurrent);

    // An explicit empty canonical key does not fall back to the legacy alias; it falls back to default.
    const explicitEmptyCanonical = buildCurrentModeRouting({
      urgent: [],
      critical: ["email"],
      normal: ["telegram"],
      low: [],
      fyi: ["email"],
      default: ["telegram"],
    });
    expect(explicitEmptyCanonical).toEqual({
      urgent: { channels: ["telegram", "push", "in-app"], strategy: "all-at-once" },
      normal: { channels: ["telegram", "push", "in-app"], strategy: "all-at-once" },
      low: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
    });
  });

  it("seeds Current via shared readOperatorRoutingForLevel after a canonical routing write (N-08 P3-10)", () => {
    const afterToggle = mergeOperatorRouting(OPERATOR_JSON_FIXTURE.routing, {
      urgent: ["telegram", "in-app", "slack"],
    });
    expect(afterToggle).not.toHaveProperty("critical");
    expect(afterToggle).not.toHaveProperty("fyi");
    expect(readOperatorRoutingForLevel(afterToggle, "urgent")).toEqual(["telegram", "in-app", "slack"]);
    expect(readOperatorRoutingForLevel(afterToggle, "normal")).toEqual(["telegram", "in-app"]);
    expect(readOperatorRoutingForLevel(afterToggle, "low")).toEqual(["telegram"]);

    expect(buildCurrentModeRouting(afterToggle)).toEqual({
      urgent: { channels: ["telegram", "in-app", "slack", "push"], strategy: "all-at-once" },
      normal: { channels: ["telegram", "in-app", "push"], strategy: "all-at-once" },
      low: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
    });
  });
});
