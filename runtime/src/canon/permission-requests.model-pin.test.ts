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

  it("asks in one line that names the model and says it is used only when picked", () => {
    expect(describePermissionRequest(nova, pin)).toBe(
      "Nova asks to use Fixture Flagship, which is used only when picked, for itself or for what it starts",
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

// Frank, 2026-11-16: a one-off call naming a model outside the routing asks first. The same card, for one call of a
// kind (agents/one-call-model.ts), with the kind's page so the agent and the operator see how to make it easy next time.
describe("a model-pin request for one call of a kind", () => {
  const once = {
    ...pin,
    routingKind: "image-generation",
    rowKey: "player-one-fixture-host/fixture-flagship",
    page: "Image Models > Generation",
  } as const;

  it("keeps the kind, the row and the page, and refuses chat or a kind that is not one", () => {
    expect(normalizePermissionRequestChange(once)).toEqual({ ok: true, change: once });
    expect(normalizePermissionRequestChange({ ...once, routingKind: "chat" })).toMatchObject({ ok: false });
    expect(normalizePermissionRequestChange({ ...once, routingKind: "Images!" })).toMatchObject({ ok: false });
    expect(normalizePermissionRequestChange({ ...once, rowKey: "" })).toMatchObject({ ok: false });
    expect(normalizePermissionRequestChange({ ...once, page: "a\nb" })).toMatchObject({ ok: false });
  });

  it("asks for one call of the kind, and tells the agent to make it and how to skip the card next time", () => {
    expect(describePermissionRequest(nova, once)).toBe(
      "Nova asks to use Fixture Flagship once for making images, although it is used only when picked and may bill per use",
    );
    const approved = describePermissionRequestOutcome(nova, once, "approved");
    expect(approved).toContain("you may use Fixture Flagship once for making images");
    expect(approved).toContain(`${MODEL_PIN_GRANT_MINUTES} minutes`);
    expect(approved).toContain("add it to the list on Image Models > Generation");
    expect(describePermissionRequestOutcome(nova, once, "denied")).toContain("Nothing changed");
  });
});
