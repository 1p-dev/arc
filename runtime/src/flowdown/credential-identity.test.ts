/**
 * #604: the seal must carry a credential IDENTITY, not just confirm authority.
 *
 * Established by three live runs on mai. The one that got furthest wrote the
 * artifact, passed reference, unit, scenario and syntax checks, then had
 * `flow_build` refuse this manifest:
 *
 *   "bindings": { "credentials": [
 *     { "name": "gmail_readonly", "capability": "gmail.readonly", "access": "readonly" } ] }
 *
 * A capability with nothing to bind it to. The compiler cannot look the
 * identifier up -- `connections` is owner-facing-main-only -- so the build chat
 * has to resolve it and seal it. These pin the refusal at the point where that
 * is still cheap, and prove the completed identity survives into the seal.
 */
import { describe, expect, it } from "vitest";
import { checkFlowdownCredentialIdentities } from "./credential-identity.js";

/** Verbatim from the failing compile, minus the identifier it never had. */
const WHAT_THE_COMPILER_WROTE = {
  name: "gmail_readonly",
  capability: "gmail.readonly",
  access: "readonly",
};

describe("#604 credential identity in the sealed workflow", () => {
  it("refuses the declaration that cost a whole compile, naming what is absent", () => {
    const result = checkFlowdownCredentialIdentities([WHAT_THE_COMPILER_WROTE]);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error).toBe("flowdown_credential_identity_incomplete");
    // Names the catalogue shape first: this credential is a google-workspace
    // connection whose vault item id is its connectionRef id, and the opaque
    // shape a chat can mint is unusable by a flow run.
    expect(result.message).toContain("connectionRef (catalogue connection)");
    expect(result.message).toContain("bindingId (long-tail service)");
    // The refusal has to say where to fix it, or it just moves the confusion.
    expect(result.message).toContain("before sealing");
  });

  it("accepts a catalogue connection and hands the identity back for sealing", () => {
    const identity = {
      name: "gmail_readonly",
      connectionRef: {
        source: "connection" as const,
        provider: "player-one",
        adapter: "google-workspace",
        id: "e0ebb2ad",
      },
      capability: "gmail.readonly",
      access: "readonly",
    };

    const result = checkFlowdownCredentialIdentities([identity]);

    expect(result).toEqual({ ok: true, credentials: [identity] });
  });

  it("accepts an opaque vault binding", () => {
    const identity = {
      name: "gmail_readonly",
      bindingId: "binding_123",
      consumer: "flowdown:inbox-day-count",
      purpose: "count messages received on one day",
    };

    expect(checkFlowdownCredentialIdentities([identity])).toEqual({
      ok: true,
      credentials: [identity],
    });
  });

  it("names the exact missing subfield of a half-built connection reference", () => {
    const result = checkFlowdownCredentialIdentities([
      {
        name: "gmail_readonly",
        connectionRef: { source: "connection", provider: "player-one" },
        capability: "gmail.readonly",
      },
    ]);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    // Judged against the shape it reached for, so the caller is not told to
    // supply a bindingId it never wanted.
    expect(result.message).toContain("connectionRef.adapter");
    expect(result.message).toContain("connectionRef.id");
    expect(result.message).not.toContain("bindingId");
  });

  it("names a vault binding's missing fields without mentioning connections", () => {
    const result = checkFlowdownCredentialIdentities([{ name: "zendesk", bindingId: "binding_9" }]);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.message).toContain("consumer");
    expect(result.message).toContain("purpose");
    expect(result.message).not.toContain("connectionRef");
  });

  describe("#606 structurally complete is not the same as openable", () => {
    /** Verbatim from both accepted-then-denied builds on mai, 2026-08-23. */
    const WHAT_GOT_ACCEPTED_AND_DENIED = {
      name: "gmail_readonly",
      bindingId: "8eb56b09-90ec-45d2-b7fc-77ff355597f8",
      consumer: "google-workspace",
      purpose: "Compile and run Inbox Day Count Proof using read-only Gmail message listing for a single date count.",
    };

    it("refuses a catalogue-backed credential sealed as a bindingId, and says why", () => {
      const result = checkFlowdownCredentialIdentities([WHAT_GOT_ACCEPTED_AND_DENIED], {
        catalogueAdapters: ["google-workspace", "player-one-test-service"],
      });

      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error).toBe("flowdown_credential_identity_unopenable");
      expect(result.message).toContain("'gmail_readonly' (consumer 'google-workspace')");
      // The reason, not just the refusal -- the #608 lesson applied to our own gate.
      expect(result.message).toContain("minted for an agent and a flow run can never open it");
      expect(result.message).toContain("binding_mismatch");
      // And the shape that does open.
      expect(result.message).toContain("connectionRef");
    });

    it("lets a long-tail bindingId through: no adapter owns it", () => {
      const zendesk = {
        name: "zendesk",
        bindingId: "binding_9",
        consumer: "zendesk",
        purpose: "create notes",
      };
      expect(checkFlowdownCredentialIdentities([zendesk], { catalogueAdapters: ["google-workspace"] })).toEqual({
        ok: true,
        credentials: [zendesk],
      });
    });

    it("fails open when the catalogue cannot be read", () => {
      // An empty catalogue means "cannot tell", not "none are catalogue-backed".
      // Refusing here would block every build whenever the runtime facade is
      // absent. The acceptance dry-open (part 2) is the guard for that case.
      expect(checkFlowdownCredentialIdentities([WHAT_GOT_ACCEPTED_AND_DENIED], { catalogueAdapters: [] }).ok).toBe(
        true,
      );
      expect(checkFlowdownCredentialIdentities([WHAT_GOT_ACCEPTED_AND_DENIED]).ok).toBe(true);
    });

    it("matches the adapter case-insensitively, as the runtime does", () => {
      const shouty = { ...WHAT_GOT_ACCEPTED_AND_DENIED, consumer: "Google-Workspace" };
      expect(checkFlowdownCredentialIdentities([shouty], { catalogueAdapters: ["google-workspace"] }).ok).toBe(false);
    });
  });

  describe("the capability is the adapter's published id, and the access level is a separate field", () => {
    /** Verbatim: what the build chat sealed on 2026-08-23 after re-sealing as connectionRef. */
    const GUESSED_ID = {
      name: "gmail_readonly",
      connectionRef: {
        source: "connection",
        provider: "player-one",
        adapter: "google-workspace",
        id: "e0ebb2ad-2ab5-4f61-99f9-0dba7f67aef1",
      },
      capability: "gmail.readonly",
    };
    const GWS = {
      "google-workspace": ["calendar", "docs", "drive", "gmail", "sheets", "slides", "tasks"],
    };

    it("refuses a capability the adapter does not offer, naming the offered ids and the folded access level", () => {
      const result = checkFlowdownCredentialIdentities([GUESSED_ID], {
        catalogueAdapters: Object.keys(GWS),
        catalogueCapabilities: GWS,
      });
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error).toBe("flowdown_credential_capability_unoffered");
      expect(result.message).toContain("'google-workspace' does not offer capability 'gmail.readonly'");
      expect(result.message).toContain("'gmail'");
      expect(result.message).toContain("'calendar'");
      // The guess is named for what it is: an id with the access level folded in.
      expect(result.message).toContain("folded in");
      expect(result.message).toContain("belongs in 'access'");
    });

    it("accepts the published id with the level in access: the inversion", () => {
      const right = { ...GUESSED_ID, capability: "gmail", access: "readonly" };
      expect(
        checkFlowdownCredentialIdentities([right], {
          catalogueAdapters: Object.keys(GWS),
          catalogueCapabilities: GWS,
        }),
      ).toEqual({ ok: true, credentials: [right] });
    });

    it("fails open when the adapter's capabilities are unknown", () => {
      // An unknown adapter means "cannot tell", not "offers nothing".
      expect(
        checkFlowdownCredentialIdentities([GUESSED_ID], {
          catalogueAdapters: ["google-workspace"],
          catalogueCapabilities: {},
        }).ok,
      ).toBe(true);
    });
  });

  it("passes a flow that declares no credentials at all", () => {
    expect(checkFlowdownCredentialIdentities(undefined)).toEqual({ ok: true, credentials: [] });
  });
});
