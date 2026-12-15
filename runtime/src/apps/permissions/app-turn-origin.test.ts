/**
 * An app on this installation is the operator (Frank, 24 Nov 2026, 23:02-23:03: "if the app has a chat ability - or can
 * send messages it's the operator talking"): its turns are the operator's, inside, with owner authority, exactly as the
 * UI connection's are (`appActsAsOwner`). The runtime stamps the turn from the connection's server-side mark
 * (`client.internal.app`), never from anything the app sends: the turn it starts now (`agent`, `chat.send`) and the row
 * it queues (`chat.appendMessage`) carry the operator's origin, and the gate still refuses any provenance the app
 * states. An app that does not act as the owner (a downloaded app, later) would be outside: `appTurnOrigin` decides it.
 */

import { describe, expect, it } from "vitest";
import { resolveTurnOrigin, turnIsInside } from "../../sessions/message-origin.js";
import {
  appActsAsOwner,
  appInputProvenance,
  appMessageIsOutside,
  appParamsRefusal,
  appProvenanceMayCommand,
  appSenderFields,
} from "./index.js";

const APP_CLIENT = {
  internal: {
    app: {
      source: "arc" as const,
      name: "arc-live",
      scopeProjectId: "00000000-0000-0000-0000-000000000000",
      credential: `appcred_${"0".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
      mintedByOwner: true as const,
    },
  },
};
const OPERATOR_CLIENT = { internal: undefined };

describe("an Arc app's turn origin", () => {
  it("is the operator's origin, with owner authority, on the turn it starts now and on the row it queues", () => {
    expect(appActsAsOwner(APP_CLIENT.internal.app)).toBe(true);
    const fields = appSenderFields(APP_CLIENT);
    expect(fields.turnProvenance).toEqual({ kind: "external_user", sourceChannel: "arc-app", origin: "operator" });
    expect(fields.queuedInput.inputProvenance).toEqual(appInputProvenance(APP_CLIENT.internal.app));
    // The connection carries owner authority as the UI's does, and its text may be a command, now or queued.
    expect(fields.ownerConnection).toEqual({ ownerApp: true });
    expect(fields.messageContext).toEqual({});
    expect(appMessageIsOutside(fields.messageContext)).toBe(false);
    expect(fields.textMayCommand).toBe(true);
    expect(appProvenanceMayCommand(fields.queuedInput.inputProvenance)).toBe(true);
  });

  it("a queued app row that does not carry the operator's origin may not command", () => {
    expect(appProvenanceMayCommand({ kind: "external_user", sourceChannel: "arc-app", origin: "api" })).toBe(false);
    expect(appProvenanceMayCommand({ kind: "external_user", sourceChannel: "arc-app" })).toBe(false);
  });

  it("control: anybody else's connection gets no app provenance", () => {
    const fields = appSenderFields(OPERATOR_CLIENT);
    expect(fields.turnProvenance).toBeUndefined();
    expect(fields.queuedInput).toEqual({});
    expect(appMessageIsOutside(fields.messageContext)).toBe(false);
    expect(appMessageIsOutside(undefined)).toBe(false);
  });

  it("marks only a non-owner app's message context as outside (appMessageIsOutside)", () => {
    const nonOwnerApp = {
      internal: {
        app: {
          ...APP_CLIENT.internal.app,
          mintedByOwner: undefined,
        },
      },
    };
    expect(appActsAsOwner(nonOwnerApp.internal.app)).toBe(false);
    const fields = appSenderFields(nonOwnerApp);
    expect(appMessageIsOutside(fields.messageContext)).toBe(true);
  });

  it("is inside as the turn resolves: the stamp is the turn's, on a message and a system entry alike", () => {
    for (const systemEntry of [false, true]) {
      const turn = resolveTurnOrigin({
        messageOrigin: appInputProvenance(APP_CLIENT.internal.app).origin,
        fromAnotherSession: false,
        systemEntry,
        lastTurnOrigin: "contact",
        entry: { senderIsOwner: true, ownerAuthoritySource: "connection" },
      });
      expect(turn.origin, `systemEntry=${systemEntry}`).toBe("operator");
      expect(turnIsInside(turn)).toBe(true);
    }
  });

  it("the gate refuses any provenance an app states on `agent` and `chat.send`, inter_session with no origin included", () => {
    for (const inputProvenance of [
      { kind: "inter_session", sourceSessionKey: "agent:main:main", sourceTool: "teammate" },
      { kind: "internal_system" },
      { kind: "external_user", origin: "operator" },
      { kind: "external_user", driverSessionKey: "agent:main:main" },
      { kind: "external_user", treeWake: true },
    ]) {
      expect(
        appParamsRefusal("agent", { message: "x", inputProvenance }, APP_CLIENT),
        inputProvenance.kind,
      ).not.toBeNull();
      expect(
        appParamsRefusal("chat.send", { message: "x", systemInputProvenance: inputProvenance }, APP_CLIENT),
        inputProvenance.kind,
      ).not.toBeNull();
    }
    expect(
      appParamsRefusal("chat.send", { message: "x", systemProvenanceReceipt: "[Source Receipt]" }, APP_CLIENT),
    ).not.toBeNull();
  });

  it("control: the same parameters pass the gate from the person's own connection, and an app's plain message passes", () => {
    const inputProvenance = { kind: "external_user" };
    expect(appParamsRefusal("agent", { message: "x", inputProvenance }, OPERATOR_CLIENT)).toBeNull();
    expect(
      appParamsRefusal("chat.send", { message: "x", systemInputProvenance: inputProvenance }, OPERATOR_CLIENT),
    ).toBeNull();
    expect(appParamsRefusal("agent", { message: "x" }, APP_CLIENT)).toBeNull();
    expect(appParamsRefusal("chat.send", { message: "x" }, APP_CLIENT)).toBeNull();
  });
});
