/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentPicker } from "@/components/AgentPicker";

afterEach(cleanup);

describe("AgentPicker", () => {
  it("renders without a value or special option", () => {
    render(
      <AgentPicker
        agents={[]}
        onChange={vi.fn()}
        includeAllTrusted
        trigger={<button type="button">Add agent</button>}
      />,
    );

    expect(screen.getByRole("button", { name: "Add agent" })).toBeVisible();
  });
});
