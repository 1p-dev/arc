/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routing = vi.hoisted(() => ({
  getRouting: vi.fn(),
  setModelIgnored: vi.fn(),
}));

vi.mock("@/gateway/routing", () => ({
  useRoutingApi: () => routing,
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

import { ModelInfoModal } from "@/components/ModelInfoModal";
import type { ModelChoice } from "@/monitors/hooks";

const MODEL: ModelChoice = {
  id: "gpt-5.6-terra",
  name: "GPT-5.6 Terra",
  provider: "openai-codex",
};

beforeEach(() => {
  vi.clearAllMocks();
  routing.setModelIgnored.mockResolvedValue(undefined);
});

describe("ModelInfoModal routing control", () => {
  it("unignores an automatically quarantined model", async () => {
    routing.getRouting.mockResolvedValue({
      table: {},
      unavailable: [
        {
          modelKey: "openai-codex/gpt-5.6-terra",
          reason: "model_not_found",
        },
      ],
    });

    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);

    const button = await screen.findByRole("button", { name: "Unignore model" });
    expect(screen.getByText(/automatic routing currently skips this model/i)).toBeInTheDocument();
    fireEvent.click(button);

    await waitFor(() =>
      expect(routing.setModelIgnored).toHaveBeenCalledWith(
        "openai-codex/gpt-5.6-terra",
        false,
      ),
    );
    expect(await screen.findByRole("button", { name: "Ignore model" })).toBeInTheDocument();
  });

  it("manually ignores a model without removing it from manual selection", async () => {
    routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });

    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);

    expect(
      await screen.findByText(/it will remain available for manual selection/i),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ignore model" }));

    await waitFor(() =>
      expect(routing.setModelIgnored).toHaveBeenCalledWith(
        "openai-codex/gpt-5.6-terra",
        true,
      ),
    );
    expect(await screen.findByRole("button", { name: "Unignore model" })).toBeInTheDocument();
  });
});
