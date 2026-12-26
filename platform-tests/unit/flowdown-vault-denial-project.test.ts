/**
 * #614, closed by-design: a manual start runs in the CALLER's Project, because
 * flow membership is visibility and access, not execution authority
 * (2026-07-30, dc44819b9). That stays. What it cost was diagnosis: the run's
 * Project is also the vault authorisation Project, so a start from a chat in
 * another Project denies a binding that is perfectly good, and the denial read
 * as a credential fault with nothing pointing at the Project. That is what this
 * line fixes -- and only that. Nothing is refused that was not already denied.
 */
import { describe, expect, it } from "vitest";
import { formatFlowVaultSetupFailure } from "../../runtime/src/flowdown/runtime/artifact-runner.js";

const FLOW_PRINCIPAL = "flow:ws:inbox-day-count";
const HOME = "f3b4c5b3-fd55-4e0c-804c-e7a1d3c3540f";
const TESTING = "8d8dba04-3d86-4c85-82cd-c29f776b8f51";

function denial(reason: string, detail?: string): Error {
  const error = new Error("Vault access denied") as Error & { reason: string; detail?: string };
  error.name = "VaultAccessDeniedError";
  error.reason = reason;
  if (detail) error.detail = detail;
  return error;
}

describe("#614 a denial names the Project when the run is outside the flow's", () => {
  it("says the run's Project is not the flow's, and that a manual start uses the caller's", () => {
    const message = formatFlowVaultSetupFailure(FLOW_PRINCIPAL, denial("binding_mismatch", "principal differs"), {
      projectId: HOME,
      flowProjectIds: [TESTING],
    });

    expect(message).toContain("binding_mismatch");
    expect(message).toContain(`This run is in Project ${HOME}`);
    expect(message).toContain(TESTING);
    expect(message).toContain("a manual start runs in the caller's Project");
  });

  it("stays quiet when the run is inside the flow's projects", () => {
    const message = formatFlowVaultSetupFailure(FLOW_PRINCIPAL, denial("binding_mismatch"), {
      projectId: TESTING,
      flowProjectIds: [TESTING, HOME],
    });

    expect(message).toContain("binding_mismatch");
    expect(message).not.toContain("not one of the flow's");
  });

  it("stays quiet for a flow with no memberships: Default-linked is global", () => {
    // The operator's confirmation: a Default-linked flow is bindable from any
    // project (#605), startable from anywhere, and runs in the caller's.
    const message = formatFlowVaultSetupFailure(FLOW_PRINCIPAL, denial("policy_denied"), {
      projectId: HOME,
      flowProjectIds: [],
    });

    expect(message).not.toContain("not one of the flow's");
  });

  it("adds nothing when no project context is supplied", () => {
    expect(formatFlowVaultSetupFailure(FLOW_PRINCIPAL, denial("binding_expired")))
      .not.toContain("This run is in Project");
  });

  it("names the credential alias, item id, and Vault project-share steps when a connected account is denied", () => {
    const message = formatFlowVaultSetupFailure(
      FLOW_PRINCIPAL,
      denial("not_visible"),
      { projectId: TESTING, flowProjectIds: [TESTING] },
      {
        name: "work_mail",
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: "google-workspace",
          id: "item-gmail-1",
        },
      },
    );

    expect(message).toContain("credential 'work_mail'");
    expect(message).toContain("item item-gmail-1");
    expect(message).toContain("Vault → the item → Share → Projects → add this flow's project");
    expect(message).toContain("all agents in that project will also get access to it");
  });

  it("names a revoked bindingId truthfully without inventing a recovery screen", () => {
    const message = formatFlowVaultSetupFailure(
      FLOW_PRINCIPAL,
      denial("binding_unavailable"),
      { projectId: TESTING, flowProjectIds: [TESTING] },
      { name: "billing_api", bindingId: "bind-revoked-1" },
    );

    expect(message).toContain("credential 'billing_api'");
    expect(message).toContain("binding bind-revoked-1");
    expect(message).toContain("no Vault screen or tool to restore or re-mint a revoked flow binding");
  });

  it("names an active bindingId and Vault project-share steps when only the grant is missing", () => {
    const message = formatFlowVaultSetupFailure(
      FLOW_PRINCIPAL,
      denial("policy_denied"),
      { projectId: TESTING, flowProjectIds: [TESTING] },
      { name: "billing_api", bindingId: "bind-active-1" },
    );

    expect(message).toContain("credential 'billing_api'");
    expect(message).toContain("binding bind-active-1");
    expect(message).toContain("Vault → the item → Share → Projects → add this flow's project");
    expect(message).toContain("all agents in that project will also get access to it");
  });

  it("suppresses the project-share recovery note on a cross-project manual start", () => {
    const message = formatFlowVaultSetupFailure(
      FLOW_PRINCIPAL,
      denial("not_visible"),
      { projectId: HOME, flowProjectIds: [TESTING] },
      {
        name: "work_mail",
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: "google-workspace",
          id: "item-gmail-1",
        },
      },
    );

    expect(message).toContain("credential 'work_mail'");
    expect(message).toContain(`This run is in Project ${HOME}`);
    expect(message).not.toContain("Vault → the item → Share → Projects");
  });

  it("does not suggest sharing when a direct binding fails with not_visible", () => {
    const message = formatFlowVaultSetupFailure(
      FLOW_PRINCIPAL,
      denial("not_visible"),
      { projectId: TESTING, flowProjectIds: [TESTING] },
      { name: "billing_api", bindingId: "bind-disabled-1" },
    );

    expect(message).toContain("credential 'billing_api'");
    expect(message).toContain("binding bind-disabled-1");
    expect(message).not.toContain("Vault → the item → Share → Projects");
  });
});
