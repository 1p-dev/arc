/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The 3D viewer's lifecycle and its band (ModelViewer.tsx, ModelViewerControls.tsx): a WebGL context freed with the
// file, the controls first on the band beside a tab and on the viewer's own corner elsewhere, and the person's
// lighting, edges and projection carried to the next model. Online 3D Viewer is stood in for: jsdom has no WebGL.

const o3dv = vi.hoisted(() => {
  const viewers: FakeViewer[] = [];
  class FakeViewer {
    shadingModel = { ambientLight: { intensity: 0 }, directionalLight: { intensity: 0 }, environment: null, environmentSettings: null, UpdateShading: vi.fn() };
    scene = { environmentIntensity: 1 };
    renderer = { forceContextLoss: vi.fn() };
    Init = vi.fn();
    Resize = vi.fn();
    Render = vi.fn();
    SetBackgroundColor = vi.fn();
    SetEnvironmentMapSettings = vi.fn();
    SetProjectionMode = vi.fn();
    SetEdgeSettings = vi.fn();
    SetMainObject = vi.fn();
    GetBoundingSphere = vi.fn(() => ({ center: { x: 0, y: 0, z: 0 }, radius: 1 }));
    AdjustClippingPlanesToSphere = vi.fn();
    SetUpVector = vi.fn();
    FitSphereToWindow = vi.fn();
    GetCamera = vi.fn(() => ({ fov: 45 }));
    SetCamera = vi.fn();
    Destroy = vi.fn();
    constructor() {
      viewers.push(this);
    }
  }
  const workers: { terminate: ReturnType<typeof vi.fn> }[] = [];
  class FakeLoader {
    worker = { terminate: vi.fn() };
    constructor() {
      workers.push(this.worker);
    }
    GetImporter = () => ({ importers: [{}, { worker: this.worker }, { worker: null }] });
    LoadModel = vi.fn((_files: unknown, _settings: unknown, callbacks: { onModelFinished: (r: unknown, o: unknown) => void }) =>
      callbacks.onModelFinished({ model: { name: "model" } }, { object: true }),
    );
    Destroy = vi.fn();
  }
  class Plain {
    constructor(...args: unknown[]) {
      Object.assign(this, { args });
    }
  }
  return {
    viewers,
    workers,
    module: {
      Viewer: FakeViewer,
      ThreeModelLoader: FakeLoader,
      ImportSettings: Plain,
      RGBAColor: Plain,
      RGBColor: Plain,
      EdgeSettings: class {
        constructor(public showEdges: boolean) {}
      },
      EnvironmentSettings: class {
        constructor(public textureNames: string[] | null, public backgroundIsEnvMap: boolean) {}
      },
      Camera: Plain,
      Coord3D: Plain,
      Exporter: Plain,
      ExporterSettings: Plain,
      InputFilesFromFileObjects: (files: File[]) => files,
      Direction: { X: 1, Y: 2, Z: 3 },
      ImportErrorCode: { NoImportableFile: 1, FailedToLoadFile: 2, ImportFailed: 3 },
      ProjectionMode: { Perspective: 1, Orthographic: 2 },
      FileFormat: { Text: 1, Binary: 2 },
    },
  };
});
vi.mock("online-3d-viewer", () => o3dv.module);
vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));

import ModelViewer from "@/components/workspace/viewers/model/ModelViewer";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";

const stl = btoa("solid cube\nendsolid cube\n");

beforeEach(() => {
  o3dv.viewers.length = 0;
  o3dv.workers.length = 0;
  localStorage.clear();
});
afterEach(() => cleanup());

describe("the 3D viewer", () => {
  it("frees its WebGL context when the file changes and when it goes", async () => {
    const view = render(<ModelViewer content={stl} fileName="a.stl" />);
    await screen.findByRole("button", { name: "Edges" });
    const first = o3dv.viewers[0];
    view.rerender(<ModelViewer content={stl} fileName="b.stl" />);
    expect(first.Destroy).toHaveBeenCalledOnce();
    expect(first.renderer.forceContextLoss).toHaveBeenCalledOnce();
    await waitFor(() => expect(o3dv.viewers).toHaveLength(2));
    // The CAD importer's worker goes with its file, not at its next import.
    expect(o3dv.workers[0].terminate).toHaveBeenCalledOnce();
    view.unmount();
    expect(o3dv.viewers[1].renderer.forceContextLoss).toHaveBeenCalledOnce();
    expect(o3dv.workers[1].terminate).toHaveBeenCalledOnce();
    expect(document.querySelectorAll("canvas")).toHaveLength(0);
  });

  it("puts its controls first on the band beside a tab, and draws nothing while the tab is hidden", async () => {
    const band = document.createElement("div");
    const fileControls = document.createElement("div");
    band.append(fileControls);
    document.body.append(band);
    const view = render(
      <PanelControlsSlotProvider slot={band}>
        <ModelViewer content={stl} fileName="a.stl" />
      </PanelControlsSlotProvider>,
    );
    await screen.findByRole("button", { name: "Edges" });
    const group = band.querySelector("[data-model-viewer-controls]");
    expect(group).not.toBeNull();
    expect(group?.className).toContain("order-first");
    for (const name of ["Lighting", "Edges", "View", "Export"]) {
      expect(group?.querySelector(`[aria-label="${name}"]`), name).not.toBeNull();
    }

    view.rerender(
      <PanelControlsSlotProvider slot={null}>
        <ModelViewer content={stl} fileName="a.stl" />
      </PanelControlsSlotProvider>,
    );
    expect(band.querySelector("[data-model-viewer-controls]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Edges" })).toBeNull();
    band.remove();
  });

  it("keeps its controls on its own corner outside the panels (the Sidekick viewer window)", async () => {
    render(<ModelViewer content={stl} fileName="a.stl" />);
    const edges = await screen.findByRole("button", { name: "Edges" });
    expect(edges.closest("[data-model-viewer-controls]")).toBeNull();
  });

  it("turns edges on and keeps the choice for the next model", async () => {
    const view = render(<ModelViewer content={stl} fileName="a.stl" />);
    const edges = await screen.findByRole("button", { name: "Edges" });
    expect(edges).toHaveAttribute("aria-pressed", "false");
    act(() => fireEvent.click(edges));
    expect(screen.getByRole("button", { name: "Edges" })).toHaveAttribute("aria-pressed", "true");
    expect(o3dv.viewers[0].SetEdgeSettings).toHaveBeenLastCalledWith(expect.objectContaining({ showEdges: true }));
    expect(JSON.parse(localStorage.getItem("oc:model-viewer") ?? "{}")).toMatchObject({ edges: true });

    view.rerender(<ModelViewer content={stl} fileName="b.stl" />);
    await waitFor(() => expect(o3dv.viewers).toHaveLength(2));
    await waitFor(() => expect(o3dv.viewers[1].SetEdgeSettings).toHaveBeenLastCalledWith(expect.objectContaining({ showEdges: true })));
  });

  it("lights the model with an environment map from its own origin by default", async () => {
    render(<ModelViewer content={stl} fileName="a.stl" />);
    await screen.findByRole("button", { name: "Edges" });
    const settings = o3dv.viewers[0].SetEnvironmentMapSettings.mock.calls[0]?.[0] as { textureNames: string[] };
    expect(settings.textureNames).toHaveLength(6);
    for (const face of settings.textureNames) expect(face).toMatch(/^\/assets\/3d\/online-3d-viewer@0\.18\.0\/website\/assets\/envmaps\/fishermans_bastion\//);
  });

  it("says why when the model cannot be shown, as text", async () => {
    const huge = { content: "", fileName: "a.stl", directUrl: "https://gateway.test/f" };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<b>no</b>", { status: 500 }));
    render(<ModelViewer {...huge} />);
    expect(await screen.findByText("The model could not be loaded.")).toBeTruthy();
    expect(document.querySelector("b")).toBeNull();
    vi.restoreAllMocks();
  });
});
