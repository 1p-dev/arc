import { afterEach, describe, expect, it } from "vitest";
import {
  beginRouterKeyRotation,
  currentRouterKeyFor,
  forgetRouterKeyRotation,
  recordRouterKeyRetired,
  recordRouterKeyRotation,
  resetRouterKeyRotationsForTests,
  resolveRouterKeyState,
  routerKeyFingerprint,
  RouterKeyRetiredError,
  swapRetiredRouterKey,
  unretireRouterKey,
} from "./router-key-rotation.js";

// T-1206: a rotated router key is known by its fingerprint; a run still holding it sends its connection's current key.

const OLD = "fake-old-router-client-key"; // secret-scan-ok: test fake
const NEW = "fake-new-router-client-key"; // secret-scan-ok: test fake
const NEWER = "fake-newer-router-client-key"; // secret-scan-ok: test fake
const CONN = "cliproxy:default";

function heldState(): unknown {
  return (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("player-one.routerKeyRotation")];
}

describe("router key rotation map", () => {
  afterEach(() => resetRouterKeyRotationsForTests());

  it("swaps a retired key for the current one, and leaves every other value alone", () => {
    expect(currentRouterKeyFor(OLD)).toBeUndefined();
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: OLD, currentKey: NEW });
    expect(currentRouterKeyFor(OLD)).toBe(NEW);
    expect(currentRouterKeyFor(` ${OLD} `)).toBe(NEW);
    expect(currentRouterKeyFor(NEW)).toBeUndefined();
    expect(currentRouterKeyFor("someone-elses-key-entirely")).toBeUndefined();
    expect(currentRouterKeyFor(undefined)).toBeUndefined();
  });

  it("only swaps for the connection that retired the key, when one is named", () => {
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: OLD, currentKey: NEW });
    expect(currentRouterKeyFor(OLD, CONN)).toBe(NEW);
    expect(currentRouterKeyFor(OLD, "cliproxy:other")).toBeUndefined();
  });

  it("holds a retired key by its fingerprint only, never its value", () => {
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: OLD, currentKey: NEW });
    const state = heldState() as {
      byRetired: Map<string, string>;
      byConnection: Map<string, { swapped: Set<string>; blocked: Set<string> }>;
    };
    expect([...state.byRetired.keys()]).toEqual([routerKeyFingerprint(OLD)]);
    expect([...(state.byConnection.get(CONN)?.swapped ?? [])]).toEqual([routerKeyFingerprint(OLD)]);
    const flattened = JSON.stringify(state, (_k, v: unknown) =>
      v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v] : v,
    );
    expect(flattened).not.toContain(OLD);
  });

  it("sends every earlier key to the latest one after a second rotation", () => {
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: OLD, currentKey: NEW });
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: NEW, currentKey: NEWER });
    expect(currentRouterKeyFor(OLD)).toBe(NEWER);
    expect(currentRouterKeyFor(NEW)).toBe(NEWER);
  });

  it("a rollback makes the old key current again and retires the new one", () => {
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: OLD, currentKey: NEW });
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: NEW, currentKey: OLD });
    expect(currentRouterKeyFor(OLD)).toBeUndefined();
    expect(currentRouterKeyFor(NEW)).toBe(OLD);
  });

  it("forgets a connection's rotations when it is removed", () => {
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: OLD, currentKey: NEW });
    forgetRouterKeyRotation(CONN);
    expect(currentRouterKeyFor(OLD)).toBeUndefined();
  });

  it("swaps a call's apiKey, and hands back the same options otherwise", () => {
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: OLD, currentKey: NEW });
    const retired = { apiKey: OLD, headers: { a: "1" } };
    expect(swapRetiredRouterKey(retired)).toEqual({ apiKey: NEW, headers: { a: "1" } });
    expect(retired.apiKey).toBe(OLD);
    const other = { apiKey: "a-key-nobody-retired" }; // secret-scan-ok: test fake
    expect(swapRetiredRouterKey(other)).toBe(other);
    expect(swapRetiredRouterKey(undefined)).toBeUndefined();
  });

  it("lets one rotation per connection run at a time, and frees the claim once released", () => {
    const release = beginRouterKeyRotation(CONN);
    expect(release).toBeTypeOf("function");
    expect(beginRouterKeyRotation(CONN)).toBeUndefined();
    const other = beginRouterKeyRotation("cliproxy:other");
    expect(other).toBeTypeOf("function");
    release?.();
    release?.();
    const again = beginRouterKeyRotation(CONN);
    expect(again).toBeTypeOf("function");
    again?.();
    other?.();
  });

  it("ignores a rotation with a missing or unchanged key", () => {
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: OLD, currentKey: OLD });
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: "", currentKey: NEW });
    expect(currentRouterKeyFor(OLD)).toBeUndefined();
  });

  it("retires a key with no successor after a router change and fails closed on swapRetiredRouterKey (T-1212)", () => {
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: OLD, currentKey: NEW });
    recordRouterKeyRetired({ connectionProfileId: CONN, retiredKey: NEW });
    expect(currentRouterKeyFor(OLD, CONN)).toBeUndefined();
    expect(currentRouterKeyFor(NEW, CONN)).toBeUndefined();
    expect(resolveRouterKeyState(OLD, CONN)).toEqual({ status: "retired_no_successor", connectionProfileId: CONN });
    expect(resolveRouterKeyState(NEW, CONN)).toEqual({ status: "retired_no_successor", connectionProfileId: CONN });
    expect(resolveRouterKeyState(NEWER, CONN)).toEqual({ status: "active" });
    expect(() => swapRetiredRouterKey({ apiKey: OLD })).toThrow(RouterKeyRetiredError);
    expect(() => swapRetiredRouterKey({ apiKey: NEW })).toThrow(RouterKeyRetiredError);
    // Forgetting the connection clears the retirement too.
    forgetRouterKeyRotation(CONN);
    expect(resolveRouterKeyState(NEW, CONN)).toEqual({ status: "active" });
  });

  it("keeps the key active on an address move with the same key, and un-retires a key moved back (P1)", () => {
    // Same key on a new hostname: never retired.
    recordRouterKeyRetired({ connectionProfileId: CONN, retiredKey: OLD, currentKey: OLD });
    expect(resolveRouterKeyState(OLD, CONN)).toEqual({ status: "active" });
    expect(swapRetiredRouterKey({ apiKey: OLD })).toEqual({ apiKey: OLD });

    // A(OLD) -> B(NEW) -> A(OLD): OLD is un-retired and active again, while NEW is now retired.
    recordRouterKeyRetired({ connectionProfileId: CONN, retiredKey: OLD, currentKey: NEW });
    expect(resolveRouterKeyState(OLD, CONN)).toEqual({ status: "retired_no_successor", connectionProfileId: CONN });
    expect(resolveRouterKeyState(NEW, CONN)).toEqual({ status: "active" });

    recordRouterKeyRetired({ connectionProfileId: CONN, retiredKey: NEW, currentKey: OLD });
    expect(resolveRouterKeyState(OLD, CONN)).toEqual({ status: "active" });
    expect(swapRetiredRouterKey({ apiKey: OLD })).toEqual({ apiKey: OLD });
    expect(resolveRouterKeyState(NEW, CONN)).toEqual({ status: "retired_no_successor", connectionProfileId: CONN });
    expect(() => swapRetiredRouterKey({ apiKey: NEW })).toThrow(RouterKeyRetiredError);
  });

  it("preserves blocked prints across same-router reconnects and subsequent rotations on the new router (P3-5 / T-1212)", () => {
    // Move A(OLD) -> B(NEW): OLD is blocked with no successor.
    recordRouterKeyRetired({ connectionProfileId: CONN, retiredKey: OLD, currentKey: NEW });
    expect(resolveRouterKeyState(OLD, CONN)).toEqual({ status: "retired_no_successor", connectionProfileId: CONN });

    // Same-router same-key reconnect on B calls unretireRouterKey(NEW): OLD must remain blocked.
    unretireRouterKey({ connectionProfileId: CONN, currentKey: NEW });
    expect(resolveRouterKeyState(OLD, CONN)).toEqual({ status: "retired_no_successor", connectionProfileId: CONN });
    expect(resolveRouterKeyState(NEW, CONN)).toEqual({ status: "active" });

    // Subsequent same-router rotation B(NEW) -> B(NEWER): NEW swaps to NEWER, while OLD from router A STILL fails closed.
    recordRouterKeyRotation({ connectionProfileId: CONN, retiredKey: NEW, currentKey: NEWER });
    expect(resolveRouterKeyState(NEW, CONN)).toEqual({ status: "swapped", currentKey: NEWER });
    expect(resolveRouterKeyState(OLD, CONN)).toEqual({ status: "retired_no_successor", connectionProfileId: CONN });
    expect(() => swapRetiredRouterKey({ apiKey: OLD })).toThrow(RouterKeyRetiredError);
  });
});
