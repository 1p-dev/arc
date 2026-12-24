/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { AgentModelsDefault } from "@/components/settings/AgentModelsDefault";
import {
  chatModelGroups,
  chatModelLevel,
  switchWrite,
  withSwitch,
  type ChatModelRow,
  type ChatModelSwitch,
  type ChatSwitches,
} from "@/lib/chatModelSwitches";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: null, loading: false, refetch: vi.fn() }),
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: vi.fn(async () => ({ ok: true, payload: {} })), on: () => () => {} }),
  useGatewayStatus: () => ({ status: "disconnected" }),
}));

const PROVIDER = "custom-router";
const FREE_X = {
  id: "free-x",
  name: "Free X",
  provider: PROVIDER,
  billing: "free",
  decidedBy: "allowed",
} as ChatModelRow;
const FREE_Y = {
  id: "free-y",
  name: "Free Y",
  provider: PROVIDER,
  billing: "free",
  decidedBy: "nothing",
} as ChatModelRow;
const PAID_Z = {
  id: "paid-z",
  name: "Paid Z",
  provider: PROVIDER,
  billing: "pay_per_use",
  decidedBy: "account",
} as ChatModelRow;

const ACCOUNTS: Array<ProviderMeta & { routable: boolean }> = [
  { id: `${PROVIDER}:default`, provider: PROVIDER, source: "profile", routable: false },
];

function StatefulDefault({ initialSwitches, onSetSwitch }: { initialSwitches: ChatSwitches; onSetSwitch: (key: string, value: ChatModelSwitch) => Promise<boolean> }) {
  const [switches, setSwitches] = useState(initialSwitches);
  return (
    <AgentModelsDefault
      autoPick={false}
      onAutoPick={vi.fn()}
      autoNote=""
      onAutoNote={vi.fn()}
      chain={[]}
      onChainChange={vi.fn()}
      connectedModels={[FREE_X, FREE_Y, PAID_Z] as ModelChoice[]}
      connectedProviders={ACCOUNTS}
      switches={switches}
      onSetSwitch={async (key, value) => {
        const ok = await onSetSwitch(key, value);
        if (ok) setSwitches((prev) => withSwitch(prev, key, value));
        return ok;
      }}
      onSetAccountChat={vi.fn(async () => true)}
    />
  );
}

afterEach(() => {
  cleanup();
});

describe("per-model switch state on a kept-out connection with free models", () => {
  it("writes never and shows X off when an allowed free model is switched off", async () => {
    const onSetSwitch = vi.fn(async () => true);
    render(
      <StatefulDefault
        initialSwitches={{ allowed: new Set([`${PROVIDER}/free-x`]), blocked: new Set() }}
        onSetSwitch={onSetSwitch}
      />,
    );

    const groupEl = document.querySelector(`[data-chat-group="${PROVIDER}"]`) as HTMLElement;
    fireEvent.click(within(groupEl).getAllByRole("button")[0]);

    const switchX = screen.getByRole("switch", { name: /^Free X/ });
    expect(switchX).toHaveAttribute("aria-checked", "true");

    fireEvent.click(switchX);

    await waitFor(() => expect(onSetSwitch).toHaveBeenCalledWith(`${PROVIDER}/free-x`, "never"));
    await waitFor(() => expect(document.querySelector(`[data-chat-model="${PROVIDER}/free-x"]`)).toBeNull());
    expect(
      chatModelLevel(FREE_X, {
        keptOut: true,
        switches: { allowed: new Set(), blocked: new Set([`${PROVIDER}/free-x`]) },
      }),
    ).toBe("blocked");
  });

  it("shows another free model on the connection as on and writes never when switched off", async () => {
    const onSetSwitch = vi.fn(async () => true);
    render(
      <StatefulDefault
        initialSwitches={{ allowed: new Set([`${PROVIDER}/free-x`]), blocked: new Set() }}
        onSetSwitch={onSetSwitch}
      />,
    );

    const groupEl = document.querySelector(`[data-chat-group="${PROVIDER}"]`) as HTMLElement;
    fireEvent.click(within(groupEl).getAllByRole("button")[0]);

    const switchY = screen.getByRole("switch", { name: /^Free Y/ });
    expect(switchY).toHaveAttribute("aria-checked", "true");

    fireEvent.click(switchY);

    await waitFor(() => expect(onSetSwitch).toHaveBeenCalledWith(`${PROVIDER}/free-y`, "never"));
    await waitFor(() => expect(document.querySelector(`[data-chat-model="${PROVIDER}/free-y"]`)).toBeNull());
    expect(switchWrite("nothing", false, true, "free")).toBe("never");
  });

  it("keeps a billable model on the same connection off", () => {
    const [group] = chatModelGroups([FREE_X, FREE_Y, PAID_Z], {
      accounts: ACCOUNTS,
      switches: { allowed: new Set([`${PROVIDER}/free-x`]), blocked: new Set() },
    });
    const byId = new Map(group.entries.map((entry) => [entry.model.id, entry]));

    expect(byId.get("free-x")).toMatchObject({ level: "allowed", on: true });
    expect(byId.get("free-y")).toMatchObject({ level: "nothing", on: true });
    expect(byId.get("paid-z")).toMatchObject({ level: "account", on: false });
  });

  it("uses 'Only when picked, except:' when a non-allowed free model is listed, and keeps 'but allowed by you:' when only allowed models are", () => {
    const { rerender } = render(
      <AgentModelsDefault
        autoPick={false}
        onAutoPick={vi.fn()}
        autoNote=""
        onAutoNote={vi.fn()}
        chain={[]}
        onChainChange={vi.fn()}
        connectedModels={[FREE_X, FREE_Y, PAID_Z] as ModelChoice[]}
        connectedProviders={ACCOUNTS}
        switches={{ allowed: new Set([`${PROVIDER}/free-x`]), blocked: new Set() }}
        onSetSwitch={vi.fn(async () => true)}
        onSetAccountChat={vi.fn(async () => true)}
      />,
    );

    const groupEl = document.querySelector(`[data-chat-group="${PROVIDER}"]`) as HTMLElement;
    expect(groupEl.querySelector("[data-group-count]")).toHaveTextContent(
      "Only when picked, except: Free X, Free Y.",
    );

    // With Free Y blocked, only the operator-allowed Free X remains: keep today's sentence.
    rerender(
      <AgentModelsDefault
        autoPick={false}
        onAutoPick={vi.fn()}
        autoNote=""
        onAutoNote={vi.fn()}
        chain={[]}
        onChainChange={vi.fn()}
        connectedModels={[FREE_X, FREE_Y, PAID_Z] as ModelChoice[]}
        connectedProviders={ACCOUNTS}
        switches={{ allowed: new Set([`${PROVIDER}/free-x`]), blocked: new Set([`${PROVIDER}/free-y`]) }}
        onSetSwitch={vi.fn(async () => true)}
        onSetAccountChat={vi.fn(async () => true)}
      />,
    );
    expect(groupEl.querySelector("[data-group-count]")).toHaveTextContent(
      "Only when picked, but allowed by you: Free X.",
    );
  });

  it("asks and writes always when pressing Use it automatically on a blocked paid model of a held account in ModelRoutingEditor", async () => {
    const onSetSwitch = vi.fn(async () => true);
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        label="Default order"
        modelList={[`${PROVIDER}/paid-z`]}
        onChange={onChange}
        connectedModels={[FREE_X, PAID_Z] as ModelChoice[]}
        connectedProviders={ACCOUNTS}
        chainKind="default"
        switches={{ allowed: new Set(), blocked: new Set([`${PROVIDER}/paid-z`]) }}
        onSetSwitch={onSetSwitch}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Use it automatically" }));
    expect(onSetSwitch).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow for chat" }));

    await waitFor(() => expect(onSetSwitch).toHaveBeenCalledWith(`${PROVIDER}/paid-z`, "always"));
  });

  it("asks and writes always when adding a blocked paid model of a held account to the default order in AgentModelsDefault", async () => {
    const onSetSwitch = vi.fn(async () => true);
    const onChainChange = vi.fn();
    render(
      <AgentModelsDefault
        autoPick={false}
        onAutoPick={vi.fn()}
        autoNote=""
        onAutoNote={vi.fn()}
        chain={[]}
        onChainChange={onChainChange}
        connectedModels={[FREE_X, PAID_Z] as ModelChoice[]}
        connectedProviders={ACCOUNTS}
        switches={{ allowed: new Set(), blocked: new Set([`${PROVIDER}/paid-z`]) }}
        onSetSwitch={onSetSwitch}
        onSetAccountChat={vi.fn(async () => true)}
      />,
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Add a model" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Use Paid Z" }));

    expect(onSetSwitch).not.toHaveBeenCalled();
    expect(onChainChange).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow for chat" }));

    await waitFor(() => expect(onSetSwitch).toHaveBeenCalledWith(`${PROVIDER}/paid-z`, "always"));
    await waitFor(() => expect(onChainChange).toHaveBeenCalledWith([`${PROVIDER}/paid-z`]));
  });

  it("writes always without asking for a blocked free model on a held account", async () => {
    const onSetSwitch = vi.fn(async () => true);
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        label="Default order"
        modelList={[`${PROVIDER}/free-x`]}
        onChange={onChange}
        connectedModels={[FREE_X, PAID_Z] as ModelChoice[]}
        connectedProviders={ACCOUNTS}
        chainKind="default"
        switches={{ allowed: new Set(), blocked: new Set([`${PROVIDER}/free-x`]) }}
        onSetSwitch={onSetSwitch}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Use it automatically" }));

    await waitFor(() => expect(onSetSwitch).toHaveBeenCalledWith(`${PROVIDER}/free-x`, "always"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});
