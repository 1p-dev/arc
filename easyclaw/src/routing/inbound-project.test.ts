import { describe, expect, it } from "vitest";

import type { OpenClawConfig } from "../config/config.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { resolveInboundSessionProjectId } from "./bindings.js";

// An inbound channel message carries no Project of its own, so without a
// decision it lands on the default one -- which is rarely where a
// customer-facing agent belongs, leaving its conversations listed nowhere the
// operator looks (#435). The binding is the only object that is both
// per-channel-account and per-agent, so it is where the choice lives.

const TESTING = "cdb9f4d5-13ee-4c6d-8cd1-33676e4bf37f";
const OTHER = "f3b4c5b3-fd55-4e0c-804c-e7a1d3c3540f";

function cfg(bindings: unknown[]): OpenClawConfig {
  return { bindings } as unknown as OpenClawConfig;
}

describe("resolveInboundSessionProjectId", () => {
  it("uses the Project named by the account-scoped binding", () => {
    const config = cfg([
      { agentId: "bot", projectId: TESTING, match: { channel: "telegram", accountId: "bot-acct" } },
    ]);
    expect(resolveInboundSessionProjectId({
      cfg: config, agentId: "bot", channel: "telegram", accountId: "bot-acct",
    })).toBe(TESTING);
  });

  it("falls back to the default Project when the binding names none", () => {
    // Every binding written before the field existed behaves exactly as before.
    const config = cfg([
      { agentId: "bot", match: { channel: "telegram", accountId: "bot-acct" } },
    ]);
    expect(resolveInboundSessionProjectId({
      cfg: config, agentId: "bot", channel: "telegram", accountId: "bot-acct",
    })).toBe(DEFAULT_PROJECT_ID);
  });

  it("prefers the account-scoped binding over a channel-wide one", () => {
    // Two accounts pointing at one agent may legitimately file differently.
    const config = cfg([
      { agentId: "bot", projectId: OTHER, match: { channel: "telegram" } },
      { agentId: "bot", projectId: TESTING, match: { channel: "telegram", accountId: "bot-acct" } },
    ]);
    expect(resolveInboundSessionProjectId({
      cfg: config, agentId: "bot", channel: "telegram", accountId: "bot-acct",
    })).toBe(TESTING);
    // A different account on the same channel still gets the channel-wide one.
    expect(resolveInboundSessionProjectId({
      cfg: config, agentId: "bot", channel: "telegram", accountId: "other-acct",
    })).toBe(OTHER);
  });

  it("never borrows another agent's or another channel's binding", () => {
    const config = cfg([
      { agentId: "someone-else", projectId: TESTING, match: { channel: "telegram", accountId: "bot-acct" } },
      { agentId: "bot", projectId: TESTING, match: { channel: "whatsapp", accountId: "bot-acct" } },
    ]);
    expect(resolveInboundSessionProjectId({
      cfg: config, agentId: "bot", channel: "telegram", accountId: "bot-acct",
    })).toBe(DEFAULT_PROJECT_ID);
  });

  it("ignores acp bindings and matches case-insensitively", () => {
    const config = cfg([
      { type: "acp", agentId: "bot", projectId: OTHER, match: { channel: "telegram", accountId: "bot-acct" } },
      { agentId: "Bot", projectId: TESTING, match: { channel: "Telegram", accountId: "Bot-Acct" } },
    ]);
    expect(resolveInboundSessionProjectId({
      cfg: config, agentId: "bot", channel: "telegram", accountId: "bot-acct",
    })).toBe(TESTING);
  });

  it("returns the default when there is nothing to go on", () => {
    expect(resolveInboundSessionProjectId({
      cfg: cfg([]), agentId: "bot", channel: "telegram", accountId: "bot-acct",
    })).toBe(DEFAULT_PROJECT_ID);
    expect(resolveInboundSessionProjectId({
      cfg: cfg([{ agentId: "bot", projectId: TESTING, match: { channel: "telegram" } }]),
      agentId: "bot", channel: "", accountId: "",
    })).toBe(DEFAULT_PROJECT_ID);
  });
});
