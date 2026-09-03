"use strict";

// A stand-in for a plugin-sdk subpath an extension's Jiti load reaches but does
// not care about: callable, constructable, and answering itself for every
// property, so a barrel can re-export from it without the real module existing.
//
// IT MUST SURVIVE `Object.keys` (agency-agent, the matrix Jiti row of the
// 2026-09-03 batteries). Jiti compiles `export * from "..."` to
// `Object.keys(_module).forEach(...)`, and `Object.keys` on a Proxy runs the
// `ownKeys` trap under the invariant that the result contains every
// non-configurable own key of the TARGET. The target here is a function, and a
// function declaration's `prototype` is non-configurable, so an `ownKeys` that
// returned `[]` threw
//
//   TypeError: 'ownKeys' on proxy: trap result did not include 'prototype'
//
// on every version of node, this box's v22.19.0 included (measured directly, so
// the node-version theory is disconfirmed). What hid it was `runtime/dist`:
// jiti-runtime-api.ts prefers a built `dist/plugin-sdk/<name>.js` over the
// source, and only the source branch walks onward and stubs the modules that
// branch reaches. A dev box has dist, a fresh CI checkout does not, so the two
// stub a different set and only CI reached a star re-export of a stubbed
// module. Reproduced on this box by hiding dist, at the same sha, same file,
// same line.
//
// So the traps report the target's own keys and let its descriptors through.
// `Object.keys` then answers `[]`, because every own property of a function is
// non-enumerable, and a star re-export of a stub copies nothing, which is what
// a stub means.
let stub;

stub = new Proxy(
  function pluginSdkStub() {
    return stub;
  },
  {
    apply() {
      return stub;
    },
    construct() {
      return stub;
    },
    get(_target, prop) {
      if (prop === "__esModule") {
        return true;
      }
      if (prop === "default") {
        return stub;
      }
      if (prop === "then") {
        return undefined;
      }
      if (prop === Symbol.toPrimitive) {
        return () => "";
      }
      if (prop === "toJSON") {
        return () => undefined;
      }
      if (prop === "toString") {
        return () => "";
      }
      if (prop === "valueOf") {
        return () => 0;
      }
      return stub;
    },
    ownKeys(target) {
      // The target's own keys, never a shorter list: `prototype` and the rest
      // are non-configurable on a function, and omitting one makes every
      // `Object.keys` on this stub throw.
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === "__esModule") {
        return {
          configurable: true,
          enumerable: false,
          value: true,
          writable: false,
        };
      }
      if (prop === "default") {
        return {
          configurable: true,
          enumerable: false,
          value: stub,
          writable: false,
        };
      }
      // Anything the target really owns is described honestly. Answering
      // `undefined` for a non-configurable key is the same invariant breach as
      // dropping it from ownKeys, in the other direction.
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  },
);

module.exports = stub;
