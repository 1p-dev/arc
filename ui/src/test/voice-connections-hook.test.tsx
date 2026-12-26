/** @vitest-environment jsdom */

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: {},
  listVoiceConnections: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/voiceGatewayApi", () => ({
  listProviderVoices: vi.fn(),
  listVoiceConnections: state.listVoiceConnections,
}));

import { useVoiceConnections } from "@/hooks/useVoiceConnections";

type Answer = Array<{ provider: string; connected: boolean }>;
type Request = { projectId?: string; resolve: (answer: Answer) => void; reject: (reason: Error) => void };

let requests: Request[];

const forProject = (projectId: string) => requests.find((request) => request.projectId === projectId)!;
const openai: Answer = [{ provider: "openai", connected: true }];
const elevenlabs: Answer = [{ provider: "elevenlabs", connected: true }];

function renderForProject(projectId: string) {
  return renderHook((props: { projectId: string }) => useVoiceConnections({ agentId: "main", ...props }), {
    initialProps: { projectId },
  });
}

describe("useVoiceConnections when the chat it asks about changes", () => {
  beforeEach(() => {
    requests = [];
    state.listVoiceConnections.mockReset().mockImplementation(
      (_gateway: unknown, { projectId }: { projectId?: string }) =>
        new Promise<Answer>((resolve, reject) => requests.push({ projectId, resolve, reject })),
    );
  });

  afterEach(cleanup);

  it("keeps the newest chat's answer when the older one comes back last", async () => {
    const { result, rerender } = renderForProject("old");
    rerender({ projectId: "new" });

    await act(async () => forProject("new").resolve(openai));
    expect(result.current.connected).toEqual(["openai"]);
    expect(result.current.loading).toBe(false);

    await act(async () => forProject("old").resolve(elevenlabs));
    expect(result.current.connected).toEqual(["openai"]);
  });

  it("stays loading while only the older answer is back", async () => {
    const { result, rerender } = renderForProject("old");
    rerender({ projectId: "new" });

    await act(async () => forProject("old").resolve(elevenlabs));
    expect(result.current.connected).toEqual([]);
    expect(result.current.loading).toBe(true);
  });

  it("clears the list when the chat changes, and shows no other chat's when the new read fails", async () => {
    const { result, rerender } = renderForProject("old");
    await act(async () => forProject("old").resolve(elevenlabs));
    expect(result.current.connected).toEqual(["elevenlabs"]);

    rerender({ projectId: "new" });
    expect(result.current.connected).toEqual([]);

    await act(async () => forProject("new").reject(new Error("no answer")));
    await waitFor(() => expect(result.current.error).toBe("no answer"));
    expect(result.current.connected).toEqual([]);
  });

  it("gives a caller the answer to its own request, though a newer one has been made", async () => {
    const { result, rerender } = renderForProject("old");
    let own: Promise<unknown> | undefined;
    act(() => {
      own = result.current.refresh();
    });
    rerender({ projectId: "new" });

    await act(async () => {
      for (const request of requests.filter((entry) => entry.projectId === "old")) request.resolve(elevenlabs);
    });
    await expect(own).resolves.toEqual(elevenlabs);
    expect(result.current.connected).toEqual([]);
  });
});
