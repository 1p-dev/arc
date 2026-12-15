import { describe, expect, it } from "vitest";
import {
  GOOGLE_ANTIGRAVITY_PROVIDER,
  isMachineSignInHome,
  machineSignInProfileId,
  machineSignInTargetKey,
  machineSignInTargetOfProfile,
  nodeIdOfMachineSignInProfile,
} from "./machine-sign-in.js";

/**
 * A sign-in home (T-1215): one folder name under the Sidekick account's home, carried in the account id after `~` so
 * one computer can hold several sign-ins. The id of a sign-in in the account's own home is unchanged.
 */

const P = GOOGLE_ANTIGRAVITY_PROVIDER;

describe("sign-in homes in machine sign-in account ids", () => {
  it("keeps the default id unchanged when no home is given", () => {
    expect(machineSignInProfileId("node-1", P)).toBe("google-antigravity:node-1");
    expect(machineSignInProfileId("node-1", P, null)).toBe("google-antigravity:node-1");
    expect(machineSignInProfileId("node-1", P, "")).toBe("google-antigravity:node-1");
    expect(machineSignInTargetOfProfile("google-antigravity:node-1")).toEqual({ nodeId: "node-1" });
    expect(machineSignInTargetKey({ nodeId: "node-1" })).toBe("node-1");
  });

  it("round-trips a set home through the id and back to its target", () => {
    const id = machineSignInProfileId("node-1", P, "agy2-home");
    expect(id).toBe("google-antigravity:node-1~agy2-home");
    expect(machineSignInTargetOfProfile(id)).toEqual({ nodeId: "node-1", home: "agy2-home" });
    expect(machineSignInTargetOfProfile(id, P)).toEqual({ nodeId: "node-1", home: "agy2-home" });
    expect(machineSignInTargetKey({ nodeId: "node-1", home: "agy2-home" })).toBe("node-1~agy2-home");
  });

  it("parses a node id that holds a colon back, with and without a home", () => {
    const plain = machineSignInProfileId("host:abc:123", P);
    const homed = machineSignInProfileId("host:abc:123", P, "agy2-home");
    expect(machineSignInTargetOfProfile(plain)).toEqual({ nodeId: "host:abc:123" });
    expect(machineSignInTargetOfProfile(plain, P)).toEqual({ nodeId: "host:abc:123" });
    expect(machineSignInTargetOfProfile(homed)).toEqual({ nodeId: "host:abc:123", home: "agy2-home" });
    expect(machineSignInTargetOfProfile(homed, P)).toEqual({ nodeId: "host:abc:123", home: "agy2-home" });
  });

  it("gives only the node id for an id with a home", () => {
    const id = machineSignInProfileId("node-1", P, "agy2-home");
    expect(nodeIdOfMachineSignInProfile(id)).toBe("node-1");
    expect(nodeIdOfMachineSignInProfile(id, P)).toBe("node-1");
  });

  it("still rejects routed via ids, with and without the provider argument", () => {
    for (const id of ["google-antigravity:via:cliproxy:abc", "google-antigravity:via:cliproxy:abc~agy2-home"]) {
      expect(machineSignInTargetOfProfile(id)).toBeUndefined();
      expect(machineSignInTargetOfProfile(id, P)).toBeUndefined();
      expect(nodeIdOfMachineSignInProfile(id)).toBeUndefined();
      expect(nodeIdOfMachineSignInProfile(id, P)).toBeUndefined();
    }
  });

  it("rejects an id of another provider when the provider argument is given", () => {
    expect(machineSignInTargetOfProfile("google-antigravity:node-1~agy2-home", "other-provider")).toBeUndefined();
    expect(machineSignInTargetOfProfile("google:node-1~agy2-home")).toBeUndefined();
  });

  it("refuses names that are not one plain folder", () => {
    for (const bad of [".gemini", ".", "..", "a/b", "a~b", "", "a".repeat(65), "a..b", " agy", 7, null, undefined]) {
      expect(isMachineSignInHome(bad)).toBe(false);
    }
  });

  it("accepts plain lower-case folder names up to 64 characters", () => {
    expect(isMachineSignInHome("agy2-home")).toBe(true);
    expect(isMachineSignInHome("home_2.b")).toBe(true);
    expect(isMachineSignInHome("a".repeat(64))).toBe(true);
  });

  it("refuses upper case, so one folder on a case-insensitive disk is never two accounts", () => {
    for (const bad of ["Agy2", "AGY2-HOME", "home_2.B"]) {
      expect(isMachineSignInHome(bad)).toBe(false);
      expect(machineSignInTargetOfProfile(`google-antigravity:node-1~${bad}`)).toBeUndefined();
    }
  });

  it("parses an id whose tail after the separator is not a valid home as no target", () => {
    for (const tail of ["..", ".gemini", "", "a~b", "a".repeat(65)]) {
      const id = `google-antigravity:node-1~${tail}`;
      expect(machineSignInTargetOfProfile(id)).toBeUndefined();
      expect(machineSignInTargetOfProfile(id, P)).toBeUndefined();
      expect(nodeIdOfMachineSignInProfile(id)).toBeUndefined();
    }
    expect(machineSignInTargetOfProfile("google-antigravity:~agy2-home")).toBeUndefined();
  });
});
