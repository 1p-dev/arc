import { useCallback, useEffect, useRef, useState } from "react";
import { useTheme } from "next-themes";
import { toast } from "sonner";
import {
  Direction,
  ImportErrorCode,
  ImportSettings,
  InputFilesFromFileObjects,
  RGBAColor,
  ThreeModelLoader,
  Viewer,
  type Model,
} from "online-3d-viewer";
import { usePanelControlsSlot } from "@/components/panels/panel-controls-slot";
import { cn } from "@/lib/utils";
import { saveBlob } from "@/lib/workspace-pdf";
import { ViewerLoading } from "../ViewerLoading";
import { exportBaseName, exportModel, type ModelExportId } from "./model-export";
import { colourUnsetCadBlack } from "./cad-colours";
import { readModelFile, type ModelFileFault } from "./model-file";
import {
  applyBrightness,
  applyEdges,
  applyEnvironment,
  applyProjection,
  fitToView,
  loadModelViewSettings,
  saveModelViewSettings,
  showStandardView,
  type ModelViewSettings,
  type StandardViewId,
} from "./model-scene";
import { ModelViewerControls } from "./ModelViewerControls";

/**
 * A 3D model or CAD file, drawn with WebGL by Online 3D Viewer: drag to turn it, right-drag or two fingers to move it,
 * scroll or pinch to zoom. Lighting, edges, the view and export sit on the panel band (ModelViewerControls). Built on
 * the library's Viewer and loader rather than its EmbeddedViewer, which writes import errors into the page as HTML and
 * leaves a window listener behind for every file.
 */

interface ModelViewerProps {
  directUrl?: string;
  directUrlToken?: string;
  content: string;
  fileName: string;
  className?: string;
}

type Phase = { kind: "loading" } | { kind: "ready" } | { kind: "failed"; message: string };

const FAULT_MESSAGES: Record<ModelFileFault, string> = {
  "too-large": "This model is too large to preview here. Download it to open it in a 3D app.",
  "unpacks-too-large": "This model unpacks to more than the preview can hold. Download it to open it in a 3D app.",
  "unreadable-archive": "This model's archive could not be read.",
  "fetch-failed": "The model could not be loaded.",
};

function importErrorMessage(code: number, detail: string | null): string {
  const base =
    code === ImportErrorCode.NoImportableFile
      ? "This file is not a model the preview can read."
      : code === ImportErrorCode.FailedToLoadFile
        ? "The model could not be loaded."
        : "The model could not be read. It may be damaged, or refer to files beside it (an .obj's .mtl, a .gltf's .bin) that the preview does not load.";
  return detail ? `${base} (${detail})` : base;
}

/** The page's own background, read from the host's computed colour so the viewport follows the theme. */
function themeBackground(host: HTMLElement): RGBAColor {
  const [r, g, b, a = 1] = (getComputedStyle(host).backgroundColor.match(/\d+(\.\d+)?/g) ?? []).map(Number);
  if (r === undefined || a === 0) return new RGBAColor(255, 255, 255, 255);
  return new RGBAColor(Math.round(r), Math.round(g), Math.round(b), 255);
}

export default function ModelViewer({ directUrl, directUrlToken, content, fileName, className }: ModelViewerProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<Viewer | null>(null);
  const modelRef = useRef<Model | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [settings, setSettings] = useState<ModelViewSettings>(loadModelViewSettings);
  const [exporting, setExporting] = useState(false);
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === "dark";
  const bandSlot = usePanelControlsSlot();
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let live = true;
    const abort = new AbortController();
    setPhase({ kind: "loading" });
    modelRef.current = null;

    const canvas = document.createElement("canvas");
    canvas.className = "block h-full w-full touch-none outline-none";
    canvas.style.visibility = "hidden";
    host.appendChild(canvas);
    const viewer = new Viewer();
    viewer.Init(canvas);
    viewer.Resize(host.clientWidth, host.clientHeight);
    viewer.SetBackgroundColor(themeBackground(host));
    const initial = settingsRef.current;
    applyEnvironment(viewer, initial, import.meta.env.BASE_URL);
    applyBrightness(viewer, initial.brightness);
    applyProjection(viewer, initial.projection);
    viewerRef.current = viewer;
    const loader = new ThreeModelLoader();
    const resize = new ResizeObserver(() => viewer.Resize(host.clientWidth, host.clientHeight));
    resize.observe(host);

    const fail = (message: string) => live && setPhase({ kind: "failed", message });
    readModelFile({ directUrl, directUrlToken, content, fileName }, { fetch, signal: abort.signal })
      .then((result) => {
        if (!live) return;
        if (result.ok === false) return fail(FAULT_MESSAGES[result.fault]);
        loader.LoadModel(InputFilesFromFileObjects([result.file]), new ImportSettings(), {
          onLoadStart: () => undefined,
          onFileListProgress: () => undefined,
          onFileLoadProgress: () => undefined,
          onImportStart: () => undefined,
          onVisualizationStart: () => undefined,
          onTextureLoaded: () => live && viewer.Render(),
          onModelFinished: (importResult: { model: Model }, threeObject: unknown) => {
            if (!live) return;
            modelRef.current = importResult.model;
            colourUnsetCadBlack(threeObject, fileName);
            viewer.SetMainObject(threeObject);
            const sphere = viewer.GetBoundingSphere(() => true);
            viewer.AdjustClippingPlanesToSphere(sphere);
            viewer.SetUpVector(Direction.Y, false);
            viewer.FitSphereToWindow(sphere, false);
            // Edges are drawn from the model's own meshes, so they wait for it.
            applyEdges(viewer, settingsRef.current.edges, document.documentElement.classList.contains("dark"));
            canvas.style.visibility = "visible";
            setPhase({ kind: "ready" });
          },
          onLoadError: (error: { code: number; message: string | null }) => fail(importErrorMessage(error.code, error.message)),
        });
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) fail(error instanceof Error ? error.message : FAULT_MESSAGES["fetch-failed"]);
      });

    return () => {
      live = false;
      abort.abort();
      resize.disconnect();
      viewerRef.current = null;
      modelRef.current = null;
      // The CAD importers keep their OpenCascade worker, and its WebAssembly heap, until their next import, and every
      // file has a loader of its own: stop them with the file, or a hostile STEP keeps a core busy after it closed.
      for (const importer of loader.GetImporter().importers) (importer as { worker?: Worker | null }).worker?.terminate();
      loader.Destroy();
      viewer.Destroy();
      // Free the WebGL context now: a browser keeps only about sixteen, and a Files tab steps through many files.
      viewer.renderer.forceContextLoss();
      canvas.remove();
    };
  }, [directUrl, directUrlToken, content, fileName]);

  useEffect(() => {
    const host = hostRef.current;
    const viewer = viewerRef.current;
    if (!host || !viewer) return;
    viewer.SetBackgroundColor(themeBackground(host));
    if (phase.kind === "ready") applyEdges(viewer, settings.edges, dark);
  }, [dark, phase.kind, settings.edges]);

  const changeSettings = useCallback((next: ModelViewSettings) => {
    const viewer = viewerRef.current;
    const before = settingsRef.current;
    setSettings(next);
    saveModelViewSettings(next);
    if (!viewer) return;
    if (next.environment !== before.environment || next.environmentBackground !== before.environmentBackground) {
      applyEnvironment(viewer, next, import.meta.env.BASE_URL);
    }
    if (next.brightness !== before.brightness) applyBrightness(viewer, next.brightness);
    if (next.projection !== before.projection) applyProjection(viewer, next.projection);
  }, []);

  const onFit = useCallback(() => viewerRef.current && fitToView(viewerRef.current), []);
  const onView = useCallback((id: StandardViewId) => viewerRef.current && showStandardView(viewerRef.current, id), []);
  const onExport = useCallback(
    (id: ModelExportId) => {
      const model = modelRef.current;
      if (!model) return;
      setExporting(true);
      exportModel(model, id, exportBaseName(fileName))
        .then(({ blob, name }) => saveBlob(blob, name))
        .catch((error: unknown) => toast.error(error instanceof Error ? error.message : "The model could not be exported."))
        .finally(() => setExporting(false));
    },
    [fileName],
  );

  return (
    <div className={cn("relative h-full min-h-[320px] w-full overflow-hidden bg-background", className)}>
      <div ref={hostRef} className="absolute inset-0 bg-background" aria-label={`3D view of ${fileName}`} role="img" />
      {phase.kind === "ready" && (
        <ModelViewerControls
          slot={bandSlot}
          settings={settings}
          onChange={changeSettings}
          onFit={onFit}
          onView={onView}
          onExport={onExport}
          exporting={exporting}
        />
      )}
      {phase.kind === "loading" && (
        <div className="absolute inset-0">
          <ViewerLoading label="Loading model" />
        </div>
      )}
      {phase.kind === "failed" && (
        <div className="absolute inset-0 flex items-center justify-center p-6">
          <p className="max-w-md text-center text-sm text-muted-foreground">{phase.message}</p>
        </div>
      )}
    </div>
  );
}
