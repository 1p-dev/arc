/** @vitest-environment jsdom */

// A router's model served through another service than its maker's own (the
// router plan v2, Part A): both pickers tag it "via <service>", so two rows of
// one model on different services never look the same. Fixture models only.

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: null, loading: false, refetch: vi.fn() }),
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const gateway = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true, payload: {} }) as { ok: boolean; payload?: unknown }),
  on: () => () => {},
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useGatewayStatus: () => ({ status: "disconnected" }) }));

import { ModelPickerModal } from "@/components/ModelPickerModal";
import { ModelRow } from "@/components/chat/model-picker/ModelRow";
import { capabilityChips, modelRowFacts } from "@/components/chat/model-picker/pickerRows";
import { modelUpstreamTag } from "@/lib/modelUpstream";
import type { ModelChoice } from "@/monitors/hooks";
import { fixtureModel } from "@/test/helpers/models";

const BASE = fixtureModel("api-flagship");
// The same model twice on one router: once from the maker's own pool, once through another service.
const DIRECT: ModelChoice = { ...BASE, id: `${BASE.id}-direct` };
const VIA: ModelChoice = { ...BASE, id: `${BASE.id}-via`, upstream: { kind: "antigravity", label: "Antigravity" } };
const TITLE = "Served through Antigravity on this router, not the maker's own service";

describe("the via tag on a router row", () => {
  it("says which service serves the row, and nothing for a row its maker serves", () => {
    expect(modelUpstreamTag(VIA)).toEqual({ label: "via Antigravity", title: TITLE });
    expect(modelUpstreamTag(DIRECT)).toBeUndefined();
    expect(modelUpstreamTag({ upstream: { kind: "x", label: "  " } })).toBeUndefined();
    expect(capabilityChips(VIA, undefined)[0]).toMatchObject({ key: "upstream", label: "via Antigravity", tone: "neutral" });
    expect(capabilityChips(DIRECT, undefined).some((chip) => chip.key === "upstream")).toBe(false);
  });

  it("the full-screen picker tags only the row served through another service", () => {
    render(<ModelPickerModal models={[DIRECT, VIA]} onSelect={vi.fn()} onClose={vi.fn()} />);
    const tags = screen.getAllByText("via Antigravity");
    expect(tags).toHaveLength(1);
    expect(tags[0].getAttribute("title")).toBe(TITLE);
    expect(screen.getAllByText(BASE.name).length).toBeGreaterThanOrEqual(2);
  });

  it("the chat picker's row wears the tag, and the maker's own row does not", () => {
    const row = (model: ModelChoice) =>
      render(
        <ModelRow
          model={model}
          facts={modelRowFacts(model, {
            effectiveModel: null,
            activeModel: null,
            routingModel: null,
            currentRow: null,
            now: Date.now(),
          })}
          accountKind={undefined}
          expanded={false}
          onToggleExpanded={vi.fn()}
          highlighted={false}
          onPick={vi.fn()}
          onApply={vi.fn()}
          onMoreDetails={vi.fn()}
          tabStop
          onFocusItem={vi.fn()}
        />,
      );
    const { unmount } = row(VIA);
    expect(screen.getByText("via Antigravity").getAttribute("title")).toBe(TITLE);
    unmount();
    row(DIRECT);
    expect(screen.queryByText("via Antigravity")).toBeNull();
  });
});
