import { fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
import {
  HarnessManagerSourceProvider,
  type HarnessManagerDataSource,
  type MachineSignInRecord,
  type MachinesViewData,
} from "@/gateway/harnessManager";
import { GatewayContext } from "@/gateway/store";
import { MachinesTab } from "@/pages/admin/harnesses/MachinesTab";

/**
 * A healthy sign-in keeps Sign in again, but quietly (a ghost button in muted text), so a person does not read it as
 * "this sign-in is broken". A signed-out sign-in (the runtime reports expired and needs-verifying as signed out too)
 * shows the plain outline button. Both keep the same action.
 */

const NOW = 1_800_000_000_000;

function signIn(id: string, machine: string, nodeId: string, signedIn: boolean): MachineSignInRecord {
  return {
    id,
    storeId: "default",
    harness: "antigravity",
    machine,
    nodeId,
    storeKind: "default",
    isolated: true,
    label: "Isolated store",
    signedIn,
    email: signedIn ? "first@example.com" : null,
    probeStatus: "ok",
    agentIds: [],
    limitHitsToday: 0,
  };
}

function machine(name: string, nodeId: string) {
  return { name, kind: "sidekick" as const, nodeId, online: true, setup: [], notes: "", runningCount: 0, seatLimit: null };
}

// `unlistedComputers` is read by a newer Machines tab; extra here so the test holds on either.
const DATA = {
  now: NOW,
  machinesSupported: true,
  signInsSupported: true,
  quotaSupported: false,
  machines: [machine("box-healthy", "node-a"), machine("box-signed-out", "node-b")],
  signIns: [signIn("box-healthy:default", "box-healthy", "node-a", true), signIn("box-signed-out:default", "box-signed-out", "node-b", false)],
  quotaByKey: {},
  coderNames: {},
  endpointCodersByMachine: {},
  antigravityPoolView: null,
  unlistedComputers: [],
} as MachinesViewData;

function renderTab(reauthSignIn: HarnessManagerDataSource["reauthSignIn"]) {
  const gateway = { request: vi.fn(), on: vi.fn(() => () => {}), onStatus: vi.fn(() => () => {}) } as never;
  const source = { reauthSignIn } as unknown as HarnessManagerDataSource;
  return render(
    <MemoryRouter>
      <GatewayContext.Provider value={gateway}>
        <HarnessManagerSourceProvider value={source}>
          <MachinesTab data={DATA} loading={false} error={null} reload={async () => {}} />
        </HarnessManagerSourceProvider>
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
}

function reauthButton(id: string): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>(`[data-signin-reauth="${id}"]`);
  expect(button).toBeTruthy();
  return button as HTMLButtonElement;
}

describe("Machines tab Sign in again", () => {
  it("is quiet on a healthy sign-in and plain on a signed-out one", () => {
    renderTab(vi.fn());
    const healthy = reauthButton("box-healthy:default");
    const signedOut = reauthButton("box-signed-out:default");

    expect(healthy.textContent).toBe("Sign in again");
    expect(healthy.className).toContain("text-muted-foreground");
    expect(healthy.className).not.toContain("border-[hsl(var(--button-border))]");

    expect(signedOut.textContent).toBe("Sign in again");
    expect(signedOut.className).toContain("border-[hsl(var(--button-border))]");
    expect(signedOut.className).not.toContain("text-muted-foreground");
  });

  it("keeps the action on both", async () => {
    const reauthSignIn = vi.fn(async () => ({
      ok: true as const,
      status: "started" as const,
      machine: "box-healthy",
      nodeId: "node-a",
      storeId: "default",
    }));
    renderTab(reauthSignIn);

    fireEvent.click(reauthButton("box-healthy:default"));
    await waitFor(() => expect(reauthSignIn).toHaveBeenCalledTimes(1));
    expect(reauthSignIn).toHaveBeenLastCalledWith({ harness: "antigravity", machine: "box-healthy", storeId: "default" });

    await waitFor(() => expect(reauthButton("box-healthy:default").disabled).toBe(false));
    fireEvent.click(reauthButton("box-signed-out:default"));
    await waitFor(() => expect(reauthSignIn).toHaveBeenCalledTimes(2));
    expect(reauthSignIn).toHaveBeenLastCalledWith({ harness: "antigravity", machine: "box-signed-out", storeId: "default" });
  });
});
