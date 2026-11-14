/**
 * A `model-pin` request: an agent asks the operator to let it pin itself, or
 * what it starts, to a model the operator keeps out of automatic use (the
 * `models` tool's `ask_pin` raises it). Fixture names only.
 */
import { describe, expect, it } from "vitest";
import {
  MODEL_PIN_GRANT_MINUTES,
  PERMISSION_REQUEST_KINDS,
  PERMISSION_TOOL_REQUEST_KINDS,
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  permissionRequestKindFitsTarget,
  permissionRequestKindIsInstanceWide,
} from "./permission-requests.js";

const nova = { requester: "Nova", target: "Nova", self: true };
const pin = {
  kind: "model-pin",
  provider: "player-one-fixture-host",
  model: "fixture-flagship",
  label: "Fixture Flagship",
  accountKind: "api",
} as const;

describe("a model-pin request", () => {
  it("is a kind the registry knows, the models tool's own, and instance-wide", () => {
    expect(PERMISSION_REQUEST_KINDS).toContain("model-pin");
    expect(PERMISSION_TOOL_REQUEST_KINDS).not.toContain("model-pin");
    expect(permissionRequestKindIsInstanceWide("model-pin")).toBe(true);
    expect(permissionRequestKindFitsTarget("model-pin", false)).toBe(true);
    expect(permissionRequestKindFitsTarget("model-pin", true)).toBe(false);
  });

  it("takes a provider, a model id, a label and the account kind", () => {
    expect(normalizePermissionRequestChange(pin)).toEqual({ ok: true, change: pin });
    expect(normalizePermissionRequestChange({ ...pin, accountKind: "nonsense" })).toEqual({
      ok: true,
      change: { kind: "model-pin", provider: pin.provider, model: pin.model, label: pin.label },
    });
  });

  it("refuses a change with no model, a bad provider or a label that is not one short line", () => {
    expect(normalizePermissionRequestChange({ ...pin, model: "" }).ok).toBe(false);
    expect(normalizePermissionRequestChange({ ...pin, provider: "has space" }).ok).toBe(false);
    expect(normalizePermissionRequestChange({ ...pin, label: "two\nlines" }).ok).toBe(false);
  });

  it("asks in one line that names the model and says it is kept out of automatic use", () => {
    expect(describePermissionRequest(nova, pin)).toBe(
      "Nova asks to use Fixture Flagship, which is kept out of automatic use, for itself or for what it starts",
    );
  });

  it("tells the agent what the answer covers: one pin, within the window", () => {
    const approved = describePermissionRequestOutcome(nova, pin, "approved");
    expect(approved).toContain("once");
    expect(approved).toContain(`${MODEL_PIN_GRANT_MINUTES} minutes`);
    expect(describePermissionRequestOutcome(nova, pin, "denied")).toContain("Nothing changed");
    expect(describePermissionRequestOutcome(nova, pin, "expired")).toContain("Nobody answered");
  });
});
