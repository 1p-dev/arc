import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GOOGLE_ANTIGRAVITY_PROVIDER,
  machineSignInProfileId,
  nodeIdOfMachineSignInProfile,
  registerMachineSignInProvider,
  unregisterMachineSignInProvider,
} from "../../canon/machine-sign-in.js";
import { parseMachineSignInCredential, resolveMachineSignInRef } from "./machine-sign-in-credential.js";
import { checkOnboardStatus } from "./onboard-status.js";
import { loadAuthProfileStoreForAgent, saveAuthProfileStore } from "./store.js";
import type { MachineSignInCredential } from "./types.js";

/**
 * A sign-in held on a computer (credential type `machine`, plan A-1126-42) is an account the store keeps, not drops as
 * an invalid type: one per computer, at the id its computer gives, holding only its own fields.
 */

const NODE = "node-7f3a";
const ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER);
const MACHINE: MachineSignInCredential = {
  type: "machine",
  provider: GOOGLE_ANTIGRAVITY_PROVIDER,
  nodeId: NODE,
  email: "sam@example.com",
  status: "signed-in",
  statusAt: 1_764_190_000_000,
  metadata: { plan: "Pro or Ultra", computerName: "Studio", emailTold: "1" },
};

let agentDir: string;
let authPath: string;
let previousSingleStore: string | undefined;

function writeDisk(profiles: Record<string, unknown>): void {
  fs.writeFileSync(authPath, JSON.stringify({ version: 1, profiles }), "utf8");
}

function load() {
  return loadAuthProfileStoreForAgent(agentDir, { mode: "canonical-no-external-sync" });
}

beforeEach(() => {
  previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "machine-sign-in-"));
  authPath = path.join(agentDir, "auth-profiles.json");
});

afterEach(() => {
  if (previousSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
  }
  fs.rmSync(agentDir, { recursive: true, force: true });
});

describe("a sign-in held on a computer in the account store", () => {
  it("names its account by its computer, and reads the computer back", () => {
    expect(ID).toBe("google-antigravity:node-7f3a");
    expect(nodeIdOfMachineSignInProfile(ID)).toBe(NODE);
    expect(nodeIdOfMachineSignInProfile("google:default")).toBeUndefined();
    expect(nodeIdOfMachineSignInProfile("google-antigravity:")).toBeUndefined();
  });

  it("round-trips through a save and a load unchanged", () => {
    writeDisk({ [ID]: MACHINE });
    const store = load();
    expect(store.profiles[ID]).toEqual(MACHINE);
    saveAuthProfileStore(store, agentDir);
    expect(load().profiles[ID]).toEqual(MACHINE);
  });

  it("keeps only its own fields, so nothing written beside them is saved again", () => {
    writeDisk({
      [ID]: {
        ...MACHINE,
        access: "stray-value-not-a-real-credential", // secret-scan-ok: a fake value, asserted dropped
      },
    });
    const store = load();
    expect(store.profiles[ID]).toEqual(MACHINE);
    saveAuthProfileStore(store, agentDir);
    expect(fs.readFileSync(authPath, "utf8")).not.toContain("stray-value");
  });

  it("drops one at an id its computer does not give, or with a provider that routes, or with no status", () => {
    writeDisk({
      "google-antigravity:other-node": MACHINE,
      "google:default": { ...MACHINE, provider: "google" },
      [machineSignInProfileId("node-2", GOOGLE_ANTIGRAVITY_PROVIDER)]: {
        ...MACHINE,
        nodeId: "node-2",
        status: "unknown",
      },
    });
    expect(load().profiles).toEqual({});
  });

  it("normalises provider casing and whitespace when parsing a machine sign-in credential", () => {
    expect(
      parseMachineSignInCredential({
        ...MACHINE,
        provider: "  GOOGLE-ANTIGRAVITY  ",
      }),
    ).toEqual(MACHINE);
  });

  it("still loads a store an older build wrote, and its other accounts beside one", () => {
    const apiKey = {
      type: "api_key",
      provider: "openai",
      keyRef: { source: "vault", provider: "player-one", id: "item-a" },
    };
    writeDisk({ "openai:default": apiKey });
    expect(load().profiles).toEqual({ "openai:default": apiKey });
    writeDisk({ "openai:default": apiKey, [ID]: MACHINE });
    expect(load().profiles).toEqual({ "openai:default": apiKey, [ID]: MACHINE });
  });

  it("surfaces metadata.displayName as customName on the onboard provider row and machineSignIn row", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "machine-sign-in-onboard-"));
    try {
      const defaultAgentDir = path.join(stateDir, "agents", "default", "agent");
      fs.mkdirSync(defaultAgentDir, { recursive: true });
      const named: MachineSignInCredential = {
        ...MACHINE,
        metadata: { ...MACHINE.metadata, displayName: "Antigravity d1" },
      };
      fs.writeFileSync(
        path.join(defaultAgentDir, "auth-profiles.json"),
        JSON.stringify({ version: 1, profiles: { [ID]: named } }),
        "utf8",
      );
      const status = checkOnboardStatus(stateDir, { activePlugins: [] });
      const row = status.providers.find((entry) => entry.id === ID);
      expect(row?.customName).toBe("Antigravity d1");
      expect(row?.machineSignIn?.customName).toBe("Antigravity d1");
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("resolveMachineSignInRef resolves only live machine credentials for active machine sign-in providers and treats routed ids as unavailable", () => {
    const routedSameId = "google-antigravity:node-routed";
    const routedViaId = "google-antigravity:via:cliproxy:a1";
    const store = {
      profiles: {
        [ID]: MACHINE,
        [routedSameId]: {
          type: "api_key" as const,
          provider: GOOGLE_ANTIGRAVITY_PROVIDER,
          key: "inert-key", // secret-scan-ok -- inert test fixture
        },
        [routedViaId]: {
          type: "api_key" as const,
          provider: GOOGLE_ANTIGRAVITY_PROVIDER,
          key: "inert-via", // secret-scan-ok -- inert test fixture
        },
        "anthropic:work": {
          type: "oauth" as const,
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: Date.now() + 60_000,
        },
      },
    };

    expect(resolveMachineSignInRef(ID, store)).toEqual(MACHINE);
    expect(resolveMachineSignInRef(routedSameId, store)).toBeUndefined();
    expect(resolveMachineSignInRef(routedViaId, store)).toBeUndefined();
    expect(resolveMachineSignInRef("anthropic:work", store)).toBeUndefined();
    expect(resolveMachineSignInRef("google-antigravity:missing-node", store)).toBeUndefined();
    expect(resolveMachineSignInRef(ID, null)).toBeUndefined();

    // Dynamic provider resolves while registered and reads as unavailable once unregistered.
    const extProvider = "custom-cli-signin";
    const extId = machineSignInProfileId("node-ext", extProvider);
    const extStore = {
      profiles: {
        [extId]: {
          type: "machine" as const,
          provider: extProvider,
          nodeId: "node-ext",
          status: "signed-in" as const,
          statusAt: MACHINE.statusAt,
        },
      },
    };
    registerMachineSignInProvider(extProvider);
    try {
      expect(resolveMachineSignInRef(extId, extStore)).toMatchObject({ type: "machine", provider: extProvider });
    } finally {
      unregisterMachineSignInProvider(extProvider);
    }
    expect(resolveMachineSignInRef(extId, extStore)).toBeUndefined();
  });
});
