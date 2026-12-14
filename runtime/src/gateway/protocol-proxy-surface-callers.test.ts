import { describe, expect, it } from "vitest";
import { HARNESS_IDS, HARNESSES } from "../canon/harnesses/index.js";
import { harnessSessionSeatRowFor } from "../seat-keys/harness-session-seat.js";
import type { SeatKeyRow } from "../seat-keys/types.js";
import {
  PROTOCOL_PROXY_ENDPOINTS,
  protocolProxyEndpointById,
  type ProtocolProxyEndpoint,
} from "./protocol-proxy-endpoints.js";
import { keyMayCallSurface } from "./protocol-proxy-surface-callers.js";

// An endpoint marked `callers: "own-harness"` takes only a live harness session's key whose harness speaks that
// surface, read from the key's seat. Every other surface takes any key with the scope.

const OWN_HARNESS_ANTHROPIC: Pick<ProtocolProxyEndpoint, "id" | "callers"> = {
  id: "anthropic",
  callers: "own-harness",
};
const OPENAI = protocolProxyEndpointById("openai");

function seat(harness: string, over: Partial<SeatKeyRow> = {}): SeatKeyRow {
  return {
    ...harnessSessionSeatRowFor({
      keyId: "key-1",
      sessionKey: `agent:${harness}:acp:1`,
      harness,
      agentId: harness,
      now: 0,
    }),
    ...over,
  };
}

const reading = (row: SeatKeyRow | undefined) => () => row;

describe("who may call an own-harness surface", () => {
  it("is a live session's key for a harness that speaks that surface", () => {
    expect(keyMayCallSurface(OWN_HARNESS_ANTHROPIC, "key-1", reading(seat("claude")))).toBe(true);
  });

  it("is never an ordinary API key, which has no seat", () => {
    expect(keyMayCallSurface(OWN_HARNESS_ANTHROPIC, "key-1", reading(undefined))).toBe(false);
  });

  it("is never a key minted for a harness that speaks another surface", () => {
    for (const harness of ["codex", "kimi", "opencode", "copilot"]) {
      expect(keyMayCallSurface(OWN_HARNESS_ANTHROPIC, "key-1", reading(seat(harness))), harness).toBe(false);
    }
  });

  it("is never a key whose seat ended, or an older build's machine seat key", () => {
    expect(
      keyMayCallSurface(OWN_HARNESS_ANTHROPIC, "key-1", reading(seat("claude", { endedAt: 5, endReason: "released" }))),
    ).toBe(false);
    expect(keyMayCallSurface(OWN_HARNESS_ANTHROPIC, "key-1", reading(seat("claude", { resource: "machine:box" })))).toBe(
      false,
    );
  });

  it("refuses when the seat store cannot be read", () => {
    const failing = () => {
      throw new Error("database is locked");
    };
    expect(keyMayCallSurface(OWN_HARNESS_ANTHROPIC, "key-1", failing)).toBe(false);
  });

  it("leaves every surface that names no callers open to any key with the scope", () => {
    expect(keyMayCallSurface(OPENAI, "key-1", reading(undefined))).toBe(true);
    expect(keyMayCallSurface(OPENAI, "key-1", reading(seat("codex")))).toBe(true);
  });
});

describe("the surfaces harnesses speak", () => {
  it("are each one of the endpoint's own, so a routed harness is never handed a base URL that does not exist", () => {
    const ids = PROTOCOL_PROXY_ENDPOINTS.map((endpoint) => endpoint.id);
    for (const id of HARNESS_IDS) {
      const surface = HARNESSES[id].endpoint?.surface;
      if (surface) {
        expect(ids, id).toContain(surface);
      }
    }
    expect(ids).toEqual(["openai", "anthropic", "anthropic-any"]);
  });
});
