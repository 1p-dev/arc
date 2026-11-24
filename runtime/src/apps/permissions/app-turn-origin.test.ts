/**
 * An Arc app's turn is outside on every door it can reach (Frank, 24 Nov 2026; T-inside-rule, trust point 4). The
 * runtime stamps it from the connection's server-side mark (`client.internal.app`), never from anything the app sends:
 * the turn it starts now (`agent`, `chat.send`) and the row it queues (`chat.appendMessage`) carry the app's outside
 * origin, and the gate refuses any provenance the app states.
 */

import { describe, expect, it } from "vitest";
import { isInsideOrigin, resolveTurnOrigin } from "../../sessions/message-origin.js";
import { ARC_APP_INPUT_PROVENANCE, ARC_APP_TURN_ORIGIN, appParamsRefusal, appSenderFields } from "./index.js";

const APP_CLIENT = { internal: { app: { source: "arc" as const, name: "arc-live", credential: `appcred_${"0".repeat(32)}` } } };
const OPERATOR_CLIENT = { internal: undefined };

describe("an Arc app's turn origin", () => {
  it("is the app's outside origin, on the turn it starts now and on the row it queues", () => {
    const fields = appSenderFields(APP_CLIENT);
    expect(fields.turnProvenance).toEqual({ kind: "external_user", sourceChannel: "arc-app", origin: "api" });
    expect(fields.queuedInput.inputProvenance).toEqual(ARC_APP_INPUT_PROVENANCE);
    expect(ARC_APP_INPUT_PROVENANCE.origin).toBe(ARC_APP_TURN_ORIGIN);
    expect(isInsideOrigin(ARC_APP_TURN_ORIGIN)).toBe(false);
  });

  it("control: anybody else's connection gets no app provenance", () => {
    const fields = appSenderFields(OPERATOR_CLIENT);
    expect(fields.turnProvenance).toBeUndefined();
    expect(fields.queuedInput).toEqual({});
  });

  it("stays outside as the turn resolves: the stamp is the turn's, and never inside", () => {
    for (const systemEntry of [false, true]) {
      const turn = resolveTurnOrigin({
        messageOrigin: ARC_APP_TURN_ORIGIN,
        fromAnotherSession: false,
        systemEntry,
        lastTurnOrigin: "operator",
        entry: { senderIsOwner: true, ownerAuthoritySource: "connection" },
      });
      expect(turn.origin, `systemEntry=${systemEntry}`).toBe("api");
      expect(isInsideOrigin(turn.origin)).toBe(false);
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
      expect(appParamsRefusal("agent", { message: "x", inputProvenance }, APP_CLIENT), inputProvenance.kind).not.toBeNull();
      expect(
        appParamsRefusal("chat.send", { message: "x", systemInputProvenance: inputProvenance }, APP_CLIENT),
        inputProvenance.kind,
      ).not.toBeNull();
    }
    expect(appParamsRefusal("chat.send", { message: "x", systemProvenanceReceipt: "[Source Receipt]" }, APP_CLIENT)).not.toBeNull();
  });

  it("control: the same parameters pass the gate from the person's own connection, and an app's plain message passes", () => {
    const inputProvenance = { kind: "external_user" };
    expect(appParamsRefusal("agent", { message: "x", inputProvenance }, OPERATOR_CLIENT)).toBeNull();
    expect(appParamsRefusal("chat.send", { message: "x", systemInputProvenance: inputProvenance }, OPERATOR_CLIENT)).toBeNull();
    expect(appParamsRefusal("agent", { message: "x" }, APP_CLIENT)).toBeNull();
    expect(appParamsRefusal("chat.send", { message: "x" }, APP_CLIENT)).toBeNull();
  });
});
