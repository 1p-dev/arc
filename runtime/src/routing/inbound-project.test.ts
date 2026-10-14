import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { resolveInboundSessionProjectId } from "./bindings.js";

// An inbound channel message carries no Project of its own, so without a
// decision it lands on the default one -- which is rarely where a
// customer-facing agent belongs, leaving its conversations listed nowhere the
// operator looks (#435). The binding is the only object that is both
// per-channel-account and per-agent, so it is where the choice lives.

const TESTING = "cdb9f4d5-13ee-4c6d-8cd1-33676e4bf37f";
const OTHER = "f3b4c5b3-fd55-4e0c-804c-e7a1d3c3540f";

function cfg(bindings: unknown[]): PlayerOneConfig {
  return { bindings } as unknown as PlayerOneConfig;
}

describe("resolveInboundSessionProjectId", () => {
  it("uses the Project named by the account-scoped binding", () => {
    const config = cfg([{ agentId: "bot", projectId: TESTING, match: { channel: "telegram", accountId: "bot-acct" } }]);
    expect(
      resolveInboundSessionProjectId({
        cfg: config,
        agentId: "bot",
        channel: "telegram",
        accountId: "bot-acct",
      }),
    ).toBe(TESTING);
  });

  it("falls back to the default Project when the binding names none", () => {
    // Every binding written before the field existed behaves exactly as before.
    const config = cfg([{ agentId: "bot", match: { channel: "telegram", accountId: "bot-acct" } }]);
    expect(
      resolveInboundSessionProjectId({
        cfg: config,
        agentId: "bot",
        channel: "telegram",
        accountId: "bot-acct",
      }),
    ).toBe(DEFAULT_PROJECT_ID);
  });

  it("prefers the account-scoped binding over a channel-wide one", () => {
    // Two accounts pointing at one agent may legitimately file differently.
    const config = cfg([
      { agentId: "bot", projectId: OTHER, match: { channel: "telegram" } },
      { agentId: "bot", projectId: TESTING, match: { channel: "telegram", accountId: "bot-acct" } },
    ]);
    expect(
      resolveInboundSessionProjectId({
        cfg: config,
        agentId: "bot",
        channel: "telegram",
        accountId: "bot-acct",
      }),
    ).toBe(TESTING);
    // A different account on the same channel still gets the channel-wide one.
    expect(
      resolveInboundSessionProjectId({
        cfg: config,
        agentId: "bot",
        channel: "telegram",
        accountId: "other-acct",
      }),
    ).toBe(OTHER);
  });

  it("never borrows another agent's or another channel's binding", () => {
    const config = cfg([
      { agentId: "someone-else", projectId: TESTING, match: { channel: "telegram", accountId: "bot-acct" } },
      { agentId: "bot", projectId: TESTING, match: { channel: "whatsapp", accountId: "bot-acct" } },
    ]);
    expect(
      resolveInboundSessionProjectId({
        cfg: config,
        agentId: "bot",
        channel: "telegram",
        accountId: "bot-acct",
      }),
    ).toBe(DEFAULT_PROJECT_ID);
  });

  it("ignores acp bindings and matches case-insensitively", () => {
    const config = cfg([
      { type: "acp", agentId: "bot", projectId: OTHER, match: { channel: "telegram", accountId: "bot-acct" } },
      { agentId: "Bot", projectId: TESTING, match: { channel: "Telegram", accountId: "Bot-Acct" } },
    ]);
    expect(
      resolveInboundSessionProjectId({
        cfg: config,
        agentId: "bot",
        channel: "telegram",
        accountId: "bot-acct",
      }),
    ).toBe(TESTING);
  });

  it("returns the default when there is nothing to go on", () => {
    expect(
      resolveInboundSessionProjectId({
        cfg: cfg([]),
        agentId: "bot",
        channel: "telegram",
        accountId: "bot-acct",
      }),
    ).toBe(DEFAULT_PROJECT_ID);
    expect(
      resolveInboundSessionProjectId({
        cfg: cfg([{ agentId: "bot", projectId: TESTING, match: { channel: "telegram" } }]),
        agentId: "bot",
        channel: "",
        accountId: "",
      }),
    ).toBe(DEFAULT_PROJECT_ID);
  });
});

describe("CLI-authored bindings", () => {
  // The CLI is a second door onto the same config: `1p agents bind`
  // builds bindings directly, bypassing the tool that agents use. It writes the
  // Project explicitly -- defaulting to the default Project rather than leaving
  // the field absent -- so an operator reading the config back can see the
  // field exists and change it without first knowing to look for it.
  it("stamps the default Project when none is given, and honours one that is", async () => {
    const { parseBindingSpecs } = await import("../commands/agents.bindings.js");
    const config = { agents: { list: [{ id: "bot" }] } } as unknown as PlayerOneConfig;

    const fallback = parseBindingSpecs({ agentId: "bot", specs: ["telegram"], config });
    expect(fallback.errors).toEqual([]);
    expect(fallback.bindings[0]?.projectId).toBe(DEFAULT_PROJECT_ID);

    const explicit = parseBindingSpecs({
      agentId: "bot",
      specs: ["telegram"],
      config,
      projectId: TESTING,
    });
    expect(explicit.bindings[0]?.projectId).toBe(TESTING);

    // ...and the value round-trips through the resolver that reads it back.
    expect(
      resolveInboundSessionProjectId({
        cfg: { bindings: explicit.bindings } as unknown as PlayerOneConfig,
        agentId: "bot",
        channel: "telegram",
        accountId: explicit.bindings[0]?.match.accountId,
      }),
    ).toBe(TESTING);
  });
});
