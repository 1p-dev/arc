import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The plugin-sdk stub, against the operations Jiti's compiled output performs
 * on it.
 *
 * The matrix Jiti row of the 2026-09-03 batteries failed with
 * `TypeError: 'ownKeys' on proxy: trap result did not include 'prototype'`,
 * raised by the `Object.keys(_module).forEach(...)` that Jiti compiles
 * `export * from "..."` into. The stub is a Proxy over a FUNCTION, and a
 * function's `prototype` is non-configurable, so an `ownKeys` trap returning
 * `[]` breaks the invariant on every version of node.
 *
 * It looked like a node-version difference because the dev box passed and the
 * runner did not. It is not: `runtime/dist` is what differs. The Jiti helper
 * prefers a built `dist/plugin-sdk/<name>.js` over the source and only the
 * source branch walks onward, so a dev box and a fresh CI checkout stub a
 * different set of modules, and only CI reached a star re-export of a stubbed
 * one. Hiding dist reproduced it here at the same sha.
 *
 * This suite is the guard that does not need either environment: it drives the
 * stub directly with the operations that broke it.
 */
const require_ = createRequire(import.meta.url);
const STUB_PATH = path.join(import.meta.dirname, "plugin-sdk-stub.cjs");
const stub = require_(STUB_PATH) as Record<string, unknown> & ((...args: unknown[]) => unknown);

describe("the plugin-sdk Jiti stub", () => {
  it("survives Object.keys, which is what a star re-export compiles to", () => {
    // The exact call from the compiled barrel:
    //   Object.keys(_module).forEach(function (key) { ... })
    expect(() => Object.keys(stub)).not.toThrow();
    // Empty, because a stub contributes no exports. Every own property of a
    // function is non-enumerable, so reporting them honestly costs nothing.
    expect(Object.keys(stub)).toEqual([]);
    const copied: string[] = [];
    Object.keys(stub).forEach((key) => copied.push(key));
    expect(copied).toEqual([]);
  });

  it("survives the rest of the enumeration surface", () => {
    expect(() => ({ ...stub })).not.toThrow();
    expect({ ...stub }).toEqual({});
    expect(() => Object.getOwnPropertyNames(stub)).not.toThrow();
    expect(Object.getOwnPropertyNames(stub)).toContain("prototype");
    expect(() => Object.entries(stub)).not.toThrow();
    const seen: string[] = [];
    for (const key in stub) {
      seen.push(key);
    }
    expect(seen).toEqual([]);
    expect(() => JSON.stringify({ value: stub })).not.toThrow();
  });

  it("still answers every interop probe with itself", () => {
    // The reason it is a Proxy at all: a barrel may name any export from it.
    expect(stub.__esModule).toBe(true);
    expect(stub.default).toBe(stub);
    expect(stub.anythingAtAll).toBe(stub);
    expect(stub.then).toBeUndefined();
    expect(stub()).toBe(stub);
    expect(new (stub as unknown as new () => unknown)()).toBe(stub);
    expect(String(stub)).toBe("");
    expect(Object.getOwnPropertyDescriptor(stub, "__esModule")?.value).toBe(true);
    expect(Object.getOwnPropertyDescriptor(stub, "default")?.value).toBe(stub);
  });
});
