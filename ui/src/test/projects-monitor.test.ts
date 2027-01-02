/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ProjectsMonitor,
  assignInitialSessionProject,
  createProject,
  createProjectSetup,
  deleteProject,
  getAgentChatProjectIds,
  getEntityProjectIds,
  getProject,
  linkEntity,
  listProjectMemberIds,
  listProjectLinks,
  setProjectPinned,
  stampSessionProject,
  unlinkEntity,
  updateProject,
  uploadProjectAvatar,
  type Project,
} from "@/monitors/projects";

const PROJECT: Project = {
  id: "project-1",
  name: "Project One",
  description: null,
  avatar: { kind: "default" },
  defaultWorkspaceId: null,
  parentId: null,
  createdAt: "2026-07-11T00:00:00.000Z",
  updatedAt: "2026-07-11T00:00:00.000Z",
  counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0, team: 0 },
};

class MockGateway {
  status = "connected";
  httpBaseUrl = "https://gateway.test";
  token = "device-token"; // secret-scan-ok (test fixture)
  requests: Array<[string, Record<string, unknown>]> = [];
  listPayload: Project[] = [PROJECT];
  pinnedProjectIds: string[] = [];
  failMessage: string | null = null;
  private statusHandlers = new Set<(status: string) => void>();
  private eventHandlers = new Map<string, Set<(event: unknown) => void>>();
  readonly eventUnsubscribe = vi.fn();

  async request(method: string, params: Record<string, unknown> = {}) {
    this.requests.push([method, params]);
    if (this.failMessage) return { ok: false, error: { message: this.failMessage } };
    if (method === "project.list") {
      return {
        ok: true,
        payload: { projects: this.listPayload, pinnedProjectIds: this.pinnedProjectIds },
      };
    }
    if (method === "project.get" || method === "project.create" || method === "project.update") {
      return { ok: true, payload: { project: PROJECT } };
    }
    if (method === "project.setup.create") {
      return {
        ok: true,
        payload: {
          project: PROJECT,
          defaultWorkspace: {
            id: "workspace-1",
            slug: "project-one",
            name: "Project One",
            localPath: "/workspaces/project-one",
          },
          created: true,
        },
      };
    }
    if (method === "project.links.list") return { ok: true, payload: { links: [{ projectId: PROJECT.id, entityType: "agent", entityId: "agent-1" }] } };
    if (method === "project.members.list") {
      return {
        ok: true,
        payload: { entityIds: ["agent-1"], linkedEntityIds: ["agent-1", "agent-2"] },
      };
    }
    if (method === "project.membership.get") return { ok: true, payload: { projectIds: [PROJECT.id] } };
    if (method === "project.chatProjects.get") return { ok: true, payload: { projectIds: [PROJECT.id, "project-2"] } };
    return { ok: true, payload: { ok: true } };
  }

  onStatus(handler: (status: string) => void) {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  on(name: string, handler: (event: unknown) => void) {
    const handlers = this.eventHandlers.get(name) ?? new Set();
    handlers.add(handler);
    this.eventHandlers.set(name, handlers);
    return () => {
      handlers.delete(handler);
      this.eventUnsubscribe(name);
    };
  }

  emit(name: string, event: unknown = {}) {
    for (const handler of this.eventHandlers.get(name) ?? []) handler(event);
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ProjectsMonitor", () => {
  it("loads project.list and exposes the payload", async () => {
    const gateway = new MockGateway();
    const monitor = new ProjectsMonitor();
    monitor.start(gateway as never);

    await vi.waitFor(() => expect(monitor.data?.projects).toEqual([PROJECT]));
    expect(monitor.data?.pinnedProjectIds).toEqual([]);
    expect(gateway.requests[0]).toEqual(["project.list", {}]);
    monitor.stop();
    expect(gateway.eventUnsubscribe).toHaveBeenCalledWith("projects.updated");
  });

  it("coalesces projects.updated events into one delayed refresh and ignores other events", async () => {
    vi.useFakeTimers();
    const gateway = new MockGateway();
    const monitor = new ProjectsMonitor();
    monitor.start(gateway as never);
    await vi.runAllTicks();
    await Promise.resolve();
    expect(gateway.requests.filter(([method]) => method === "project.list")).toHaveLength(1);

    gateway.emit("job.updated");
    gateway.emit("projects.updated");
    gateway.emit("projects.updated");
    await vi.advanceTimersByTimeAsync(299);
    expect(gateway.requests.filter(([method]) => method === "project.list")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(gateway.requests.filter(([method]) => method === "project.list")).toHaveLength(2);
    monitor.stop();
  });

  it("applies pin events directly without another project.list request", async () => {
    const gateway = new MockGateway();
    const monitor = new ProjectsMonitor();
    monitor.start(gateway as never);
    await vi.waitFor(() => expect(monitor.data?.projects).toEqual([PROJECT]));

    gateway.emit("projects.updated", {
      action: "pin_set",
      projectId: PROJECT.id,
      pinned: true,
    });
    expect(monitor.data?.pinnedProjectIds).toEqual([PROJECT.id]);
    gateway.emit("projects.updated", {
      action: "pin_set",
      projectId: PROJECT.id,
      pinned: false,
    });
    expect(monitor.data?.pinnedProjectIds).toEqual([]);
    expect(gateway.requests.filter(([method]) => method === "project.list")).toHaveLength(1);
    monitor.stop();
  });

  it("surfaces runtime errors", async () => {
    const gateway = new MockGateway();
    gateway.failMessage = "projects unavailable";
    const monitor = new ProjectsMonitor();
    monitor.start(gateway as never);
    await vi.waitFor(() => expect(monitor.error).toBe("projects unavailable"));
    expect(monitor.data).toBeNull();
    monitor.stop();
  });

  // Until the first list lands the project scope is unresolved, and the route
  // guard renders nothing: one failed `project.list` on a fresh page left the
  // whole app blank until the socket happened to reconnect.
  it("retries a failed first load until the list arrives, with no reconnect", async () => {
    vi.useFakeTimers();
    const gateway = new MockGateway();
    gateway.failMessage = "database is locked";
    const monitor = new ProjectsMonitor();
    monitor.start(gateway as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.error).toBe("database is locked");
    expect(monitor.data).toBeNull();

    gateway.failMessage = null;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(gateway.requests.filter(([method]) => method === "project.list")).toHaveLength(2);
    expect(monitor.data?.projects).toEqual([PROJECT]);
    expect(monitor.error).toBeNull();
    monitor.stop();
  });

  it("backs off between first-load retries and stops retrying when stopped", async () => {
    vi.useFakeTimers();
    const gateway = new MockGateway();
    gateway.failMessage = "projects unavailable";
    const monitor = new ProjectsMonitor();
    const listCalls = () =>
      gateway.requests.filter(([method]) => method === "project.list").length;
    monitor.start(gateway as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(listCalls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(listCalls()).toBe(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(listCalls()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(listCalls()).toBe(3);

    monitor.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(listCalls()).toBe(3);
  });

  it("keeps the list it has when a later refresh fails, without retrying", async () => {
    vi.useFakeTimers();
    const gateway = new MockGateway();
    const monitor = new ProjectsMonitor();
    monitor.start(gateway as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.data?.projects).toEqual([PROJECT]);

    gateway.failMessage = "projects unavailable";
    gateway.emit("projects.updated");
    await vi.advanceTimersByTimeAsync(300);
    expect(monitor.error).toBe("projects unavailable");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(gateway.requests.filter(([method]) => method === "project.list")).toHaveLength(2);
    expect(monitor.data?.projects).toEqual([PROJECT]);
    monitor.stop();
  });
});

describe("project RPC helpers", () => {
  it("sends exact method names and wire parameters", async () => {
    const gateway = new MockGateway();
    expect(await getProject(gateway as never, PROJECT.id)).toEqual(PROJECT);
    expect(await createProject(gateway as never, { name: "One", description: "Scope" })).toEqual(PROJECT);
    await expect(createProjectSetup(gateway as never, {
      name: "Set Up",
      avatar: { kind: "icon", value: "mdi:rocket-launch" },
    })).resolves.toEqual({
      project: PROJECT,
      defaultWorkspace: {
        id: "workspace-1",
        slug: "project-one",
        name: "Project One",
        localPath: "/workspaces/project-one",
      },
      created: true,
    });
    expect(await updateProject(gateway as never, PROJECT.id, {
      name: "Renamed",
      avatar: { kind: "icon", value: "lucide:brain" },
    })).toEqual(PROJECT);
    await setProjectPinned(gateway as never, PROJECT.id, true);
    await deleteProject(gateway as never, PROJECT.id);
    await linkEntity(gateway as never, PROJECT.id, "agent", "agent-1");
    await unlinkEntity(gateway as never, PROJECT.id, "agent", "agent-1");
    expect(await listProjectLinks(gateway as never, PROJECT.id, "agent")).toHaveLength(1);
    expect(await listProjectMemberIds(gateway as never, PROJECT.id, "agent")).toEqual({
      entityIds: ["agent-1"],
      linkedEntityIds: ["agent-1", "agent-2"],
    });
    expect(await getEntityProjectIds(gateway as never, "agent", "agent-1")).toEqual([PROJECT.id]);
    expect(await getAgentChatProjectIds(gateway as never, "agent-1")).toEqual([PROJECT.id, "project-2"]);
    await stampSessionProject(gateway as never, "agent:main:aa:one", PROJECT.id);
    await assignInitialSessionProject(gateway as never, "agent:main:aa:setup", PROJECT.id);

    expect(gateway.requests).toEqual([
      ["project.get", { projectId: PROJECT.id }],
      ["project.create", { name: "One", description: "Scope" }],
      ["project.setup.create", {
        name: "Set Up",
        avatar: { kind: "icon", value: "mdi:rocket-launch" },
      }],
      ["project.update", {
        projectId: PROJECT.id,
        name: "Renamed",
        avatar: { kind: "icon", value: "lucide:brain" },
      }],
      ["project.pin.set", { projectId: PROJECT.id, pinned: true }],
      ["project.delete", { projectId: PROJECT.id }],
      ["project.link", { projectId: PROJECT.id, entityType: "agent", entityId: "agent-1" }],
      ["project.unlink", { projectId: PROJECT.id, entityType: "agent", entityId: "agent-1" }],
      ["project.links.list", { projectId: PROJECT.id, entityType: "agent" }],
      ["project.members.list", { projectId: PROJECT.id, entityType: "agent" }],
      ["project.membership.get", { entityType: "agent", entityId: "agent-1" }],
      ["project.chatProjects.get", { agentId: "agent-1" }],
      ["session_index.setProject", { sessionKey: "agent:main:aa:one", projectId: PROJECT.id }],
      ["session_index.assignInitial", {
        sessionKey: "agent:main:aa:setup",
        projectId: PROJECT.id,
      }],
    ]);
  });

  it("throws the server message for failed helper requests", async () => {
    const gateway = new MockGateway();
    gateway.failMessage = "not allowed";
    await expect(getProject(gateway as never, PROJECT.id)).rejects.toThrow("not allowed");
  });

  it.each(["image/webp", "image/png", "image/jpeg"])(
    "uploads %s project images as binary HTTP without a WebSocket RPC",
    async (type) => {
      const gateway = new MockGateway();
      const imageProject = {
        ...PROJECT,
        avatar: { kind: "image" as const, value: "revision-1" },
      };
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ project: imageProject }),
      });
      vi.stubGlobal("fetch", fetchMock);
      const image = new Blob(["image-bytes"], { type });

      await expect(uploadProjectAvatar(gateway as never, PROJECT.id, image))
        .resolves.toEqual(imageProject);
      expect(gateway.requests).toEqual([]);
      expect(fetchMock).toHaveBeenCalledWith(
        new URL(`https://gateway.test/__avatars__/projects/${PROJECT.id}.webp`),
        expect.objectContaining({
          method: "PUT",
          body: image,
          headers: {
            Authorization: "Bearer device-token",
            "Content-Type": type,
          },
        }),
      );
    },
  );

  it("redraws an oversized PNG smaller before uploading it as a project image", async () => {
    const gateway = new MockGateway();
    const imageProject = {
      ...PROJECT,
      avatar: { kind: "image" as const, value: "revision-2" },
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ project: imageProject }),
    });
    const close = vi.fn();
    const sizes: number[][] = [];
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("createImageBitmap", async () => ({ close }));
    vi.stubGlobal("OffscreenCanvas", class {
      constructor(width: number, height: number) { sizes.push([width, height]); }
      getContext() { return { drawImage: vi.fn() }; }
      async convertToBlob({ type }: { type: string }) { return new Blob(["small"], { type }); }
    });
    const largePng = new Blob([new Uint8Array(2 * 1024 * 1024 + 1)], { type: "image/png" });

    await expect(uploadProjectAvatar(gateway as never, PROJECT.id, largePng))
      .resolves.toEqual(imageProject);
    expect(sizes).toEqual([[512, 512]]);
    expect(close).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0] as [URL, { body: Blob; headers: Record<string, string> }];
    expect(init.headers["Content-Type"]).toBe("image/png");
    expect(init.body.size).toBe(5);
  });

  it("refuses an unsupported blob type or server error with a sentence rather than a code", async () => {
    const gateway = new MockGateway();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(uploadProjectAvatar(gateway as never, PROJECT.id, new Blob(["x"], { type: "image/gif" })))
      .rejects.toThrow("Pick an icon");
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: "project_avatar_must_be_webp" }),
    });
    await expect(uploadProjectAvatar(gateway as never, PROJECT.id, new Blob(["png"], { type: "image/png" })))
      .rejects.toThrow("The picture must be a PNG, JPEG or WebP image of at most 2 MB.");

    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: "The picture must be a PNG, JPEG or WebP image of at most 2 MB." }),
    });
    await expect(uploadProjectAvatar(gateway as never, PROJECT.id, new Blob(["png"], { type: "image/png" })))
      .rejects.toThrow("The picture must be a PNG, JPEG or WebP image of at most 2 MB.");

    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: "unexpected_code" }),
    });
    await expect(uploadProjectAvatar(gateway as never, PROJECT.id, new Blob(["png"], { type: "image/png" })))
      .rejects.toThrow("The project image could not be saved.");
  });
});

describe("project parents on the wire (private-repo/1p/plans/projects/sections/07-project-parents.md C7, C10)", () => {
  it("reads each project's parent and the tree's depth from project.list", async () => {
    const gateway = new MockGateway();
    gateway.listPayload = [
      PROJECT,
      { ...PROJECT, id: "project-2", parentId: "project-1" },
      // A malformed parent from the wire is the top level, never a crash.
      { ...PROJECT, id: "project-3", parentId: 42 as unknown as string },
    ];
    const request = gateway.request.bind(gateway);
    gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
      const response = await request(method, params);
      if (method !== "project.list") return response;
      return { ...response, payload: { ...(response.payload as object), maxProjectDepth: 3 } };
    };
    const monitor = new ProjectsMonitor();
    monitor.start(gateway as never);

    await vi.waitFor(() => expect(monitor.data?.projects).toHaveLength(3));
    expect(monitor.data?.projects.map((project) => project.parentId)).toEqual([null, "project-1", null]);
    expect(monitor.data?.maxProjectDepth).toBe(3);
    monitor.stop();
  });

  it("assumes one level, so no parent is offered, when project.list names no depth", async () => {
    const gateway = new MockGateway();
    const monitor = new ProjectsMonitor();
    monitor.start(gateway as never);

    await vi.waitFor(() => expect(monitor.data?.projects).toEqual([PROJECT]));
    expect(monitor.data?.maxProjectDepth).toBe(1);
    monitor.stop();
  });

  it("sends parentId on create and update, null making a project top level", async () => {
    const gateway = new MockGateway();
    await createProjectSetup(gateway as never, { name: "Acme Ltd", parentId: "project-europe" });
    await updateProject(gateway as never, PROJECT.id, { parentId: null });

    expect(gateway.requests).toEqual([
      ["project.setup.create", { name: "Acme Ltd", parentId: "project-europe" }],
      ["project.update", { projectId: PROJECT.id, parentId: null }],
    ]);
  });

  it("surfaces a tree refusal's sentence, which rides the payload", async () => {
    const gateway = new MockGateway();
    gateway.request = async () => ({
      ok: false,
      payload: {
        error: "project_parent_too_deep",
        message: "That would make the tree 4 levels deep; the most is 3.",
      },
    }) as never;

    await expect(updateProject(gateway as never, PROJECT.id, { parentId: "project-deep" }))
      .rejects.toThrow("That would make the tree 4 levels deep; the most is 3.");
  });
});
