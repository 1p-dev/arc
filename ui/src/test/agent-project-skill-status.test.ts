/** @vitest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { listAgentSkills, useScopedAgentSkillList } from "@/monitors/hooks";

describe("listAgentSkills", () => {
  it("sends the selected project when resolving an agent's effective skills", async () => {
    const gateway = {
      request: vi.fn().mockResolvedValue({
        ok: true,
        payload: { skills: [{ name: "project-guide", projectId: "project-a" }] },
      }),
    };

    const skills = await listAgentSkills(
      gateway as never,
      "writer",
      "project-a",
    );

    expect(gateway.request).toHaveBeenCalledWith("skills.status", {
      agentId: "writer",
      projectId: "project-a",
    });
    expect(skills[0]).toMatchObject({
      name: "project-guide",
      projectId: "project-a",
    });
  });

  it("omits projectId when projects are unavailable", async () => {
    const gateway = {
      request: vi.fn().mockResolvedValue({ ok: true, payload: { skills: [] } }),
    };

    await listAgentSkills(gateway as never, "writer");

    expect(gateway.request).toHaveBeenCalledWith("skills.status", {
      agentId: "writer",
    });
  });

  it("hides stale rows while project scope changes and ignores unresolved scope", async () => {
    const resolvers = new Map<
      string,
      (response: { ok: true; payload: { skills: Array<{ name: string }> } }) => void
    >();
    const gateway = {
      request: vi.fn((_method: string, params: { projectId?: string }) =>
        new Promise((resolve) => {
          resolvers.set(params.projectId ?? "global", resolve as never);
        })),
    };
    const { result, rerender } = renderHook(
      ({ enabled, projectId }: { enabled: boolean; projectId?: string }) =>
        useScopedAgentSkillList(
          gateway as never,
          "writer",
          projectId,
          enabled,
          "select",
        ),
      { initialProps: { enabled: true, projectId: "project-a" as string | undefined } },
    );

    expect(result.current.skills).toBeNull();
    await waitFor(() => expect(resolvers.has("project-a")).toBe(true));
    await act(async () => {
      resolvers.get("project-a")?.({
        ok: true,
        payload: { skills: [{ name: "Project A skill" }] },
      });
    });
    expect(result.current.skills).toEqual([expect.objectContaining({ name: "Project A skill" })]);

    rerender({ enabled: false, projectId: undefined });
    expect(result.current.skills).toBeNull();
    expect(gateway.request).toHaveBeenCalledTimes(1);

    rerender({ enabled: true, projectId: undefined });
    expect(result.current.skills).toBeNull();
    await waitFor(() => expect(resolvers.has("global")).toBe(true));
    expect(gateway.request).toHaveBeenLastCalledWith("skills.status", {
      agentId: "writer",
    });
    await act(async () => {
      resolvers.get("global")?.({
        ok: true,
        payload: { skills: [{ name: "Global skill" }] },
      });
    });
    expect(result.current.skills).toEqual([expect.objectContaining({ name: "Global skill" })]);

    rerender({ enabled: true, projectId: "project-b" });
    expect(result.current.skills).toBeNull();
    await waitFor(() => expect(resolvers.has("project-b")).toBe(true));
    expect(gateway.request).toHaveBeenLastCalledWith("skills.status", {
      agentId: "writer",
      projectId: "project-b",
    });
    await act(async () => {
      resolvers.get("project-b")?.({
        ok: true,
        payload: { skills: [{ name: "Project B skill" }] },
      });
    });
    expect(result.current.skills).toEqual([expect.objectContaining({ name: "Project B skill" })]);
  });

  it("loads the unscoped skill list in Projects-disabled legacy mode", async () => {
    const gateway = {
      request: vi.fn().mockResolvedValue({
        ok: true,
        payload: { skills: [{ name: "Legacy global skill" }] },
      }),
    };
    const { result } = renderHook(() =>
      useScopedAgentSkillList(
        gateway as never,
        "writer",
        undefined,
        true,
        "select",
      ));

    await waitFor(() =>
      expect(result.current.skills).toEqual([
        expect.objectContaining({ name: "Legacy global skill" }),
      ]),
    );
    expect(result.current.failed).toBe(false);
    expect(gateway.request).toHaveBeenCalledWith("skills.status", {
      agentId: "writer",
    });
  });

  // The runtime names the declared skills that exist nowhere (#899); the hook
  // carries its answer through untouched, and none until the scope answers.
  it("passes on the declared skills the runtime could not resolve", async () => {
    const gateway = {
      request: vi.fn().mockResolvedValue({
        ok: true,
        payload: {
          skills: [{ name: "job-worker" }],
          unresolved: [{ name: "job-worker-analytics", declaredIn: ["skills", "preloadSkills"] }],
        },
      }),
    };
    const { result } = renderHook(() =>
      useScopedAgentSkillList(gateway as never, "analyst", undefined, true, "select"));

    expect(result.current.unresolved).toEqual([]);
    await waitFor(() =>
      expect(result.current.unresolved).toEqual([
        { name: "job-worker-analytics", declaredIn: ["skills", "preloadSkills"] },
      ]),
    );
  });

  // A broken lookup must stay distinguishable from an agent that genuinely has
  // no skills, or the Skills tab renders an empty roster over an error.
  it("reports a failed lookup instead of an empty roster", async () => {
    const gateway = {
      request: vi.fn().mockRejectedValue(new Error("runtime exploded")),
    };
    const { result } = renderHook(() =>
      useScopedAgentSkillList(
        gateway as never,
        "writer",
        "project-a",
        true,
        "select",
      ));

    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.skills).toBeNull();
  });
});
