import {
  Camera,
  Coord3D,
  EdgeSettings,
  EnvironmentSettings,
  ProjectionMode,
  RGBColor,
  type Viewer,
} from "online-3d-viewer";
import { O3DV_ENVIRONMENTS, o3dvEnvironmentFaces, type O3dvEnvironmentId } from "./o3dv-assets";

/**
 * How the 3D viewer draws a model, as the person sets it on the band (ModelViewerControls), and the calls that apply
 * each setting to Online 3D Viewer's Viewer. The library has no API for lighting, so brightness reaches its two lights
 * (an ambient light and a headlight that follows the camera, `shadingModel`) directly.
 */
export interface ModelViewSettings {
  /** The environment map that lights physically based materials (glTF, FBX), or none. */
  environment: O3dvEnvironmentId | "none";
  /** The environment map stands behind the model instead of the page's background. */
  environmentBackground: boolean;
  /** A factor on every light: 1 is the library's own. */
  brightness: number;
  edges: boolean;
  projection: "perspective" | "orthographic";
}

export const DEFAULT_MODEL_VIEW_SETTINGS: ModelViewSettings = {
  // Without a map a glTF's materials have only the headlight and draw dark.
  environment: "fishermans_bastion",
  environmentBackground: false,
  brightness: 1,
  edges: false,
  projection: "perspective",
};

export const MIN_BRIGHTNESS = 0.25;
export const MAX_BRIGHTNESS = 2.5;

const STORAGE_KEY = "oc:model-viewer";

/** The person's last settings, kept for the next model; anything unreadable falls back to the default. */
export function loadModelViewSettings(): ModelViewSettings {
  let stored: Partial<Record<keyof ModelViewSettings, unknown>> = {};
  try {
    stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") ?? {};
  } catch {
    stored = {};
  }
  const d = DEFAULT_MODEL_VIEW_SETTINGS;
  const environment = stored.environment;
  const brightness = stored.brightness;
  return {
    environment:
      environment === "none" || O3DV_ENVIRONMENTS.some((e) => e.id === environment)
        ? (environment as ModelViewSettings["environment"])
        : d.environment,
    environmentBackground: typeof stored.environmentBackground === "boolean" ? stored.environmentBackground : d.environmentBackground,
    brightness:
      typeof brightness === "number" && Number.isFinite(brightness)
        ? Math.min(MAX_BRIGHTNESS, Math.max(MIN_BRIGHTNESS, brightness))
        : d.brightness,
    edges: typeof stored.edges === "boolean" ? stored.edges : d.edges,
    projection: stored.projection === "orthographic" ? "orthographic" : d.projection,
  };
}

export function saveModelViewSettings(settings: ModelViewSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Storage full or blocked: the settings hold for this page only.
  }
}

/** The Viewer's lights and environment, which the library keeps on its shading model without an API for them. */
interface ShadingInternals {
  shadingModel: {
    ambientLight: { intensity: number };
    directionalLight: { intensity: number };
    environment: unknown;
    environmentSettings: EnvironmentSettings;
    UpdateShading(): void;
  };
  scene: { environmentIntensity: number };
}

function internals(viewer: Viewer): ShadingInternals {
  return viewer as unknown as ShadingInternals;
}

export function applyEnvironment(viewer: Viewer, settings: ModelViewSettings, base: string): void {
  if (settings.environment === "none") {
    const shading = internals(viewer).shadingModel;
    shading.environment = null;
    shading.environmentSettings = new EnvironmentSettings(null, false);
    shading.UpdateShading();
    viewer.Render();
    return;
  }
  viewer.SetEnvironmentMapSettings(
    new EnvironmentSettings(o3dvEnvironmentFaces(base, settings.environment), settings.environmentBackground),
  );
}

/** The library's lights are both π: brightness scales them, and the environment map with them. */
export function applyBrightness(viewer: Viewer, brightness: number): void {
  const inner = internals(viewer);
  inner.shadingModel.ambientLight.intensity = Math.PI * brightness;
  inner.shadingModel.directionalLight.intensity = Math.PI * brightness;
  inner.scene.environmentIntensity = brightness;
  viewer.Render();
}

/** Edges between faces that meet at more than a degree, in a tone that reads on the page's background. */
export function applyEdges(viewer: Viewer, edges: boolean, dark: boolean): void {
  const color = dark ? new RGBColor(220, 220, 220) : new RGBColor(40, 40, 40);
  viewer.SetEdgeSettings(new EdgeSettings(edges, color, 1));
}

export function applyProjection(viewer: Viewer, projection: ModelViewSettings["projection"]): void {
  viewer.SetProjectionMode(projection === "orthographic" ? ProjectionMode.Orthographic : ProjectionMode.Perspective);
}

export function fitToView(viewer: Viewer, animate = true): void {
  viewer.FitSphereToWindow(viewer.GetBoundingSphere(() => true), animate);
}

export const STANDARD_VIEWS = [
  { id: "front", label: "Front", eye: [0, 0, 1], up: [0, 1, 0] },
  { id: "back", label: "Back", eye: [0, 0, -1], up: [0, 1, 0] },
  { id: "left", label: "Left", eye: [-1, 0, 0], up: [0, 1, 0] },
  { id: "right", label: "Right", eye: [1, 0, 0], up: [0, 1, 0] },
  // A hair off straight down: the viewer orbits about a fixed up axis (Y), along which it cannot look.
  { id: "top", label: "Top", eye: [0, 1, 1e-4], up: [0, 1, 0] },
  { id: "bottom", label: "Bottom", eye: [0, -1, 1e-4], up: [0, 1, 0] },
  { id: "iso", label: "Isometric", eye: [1, 1, 1], up: [0, 1, 0] },
] as const;

export type StandardViewId = (typeof STANDARD_VIEWS)[number]["id"];

/**
 * Look at the model from one side, framed whole. The model is turned so that Y is up when it loads (the loader reads
 * each format's own up axis), so front looks down -Z.
 */
export function showStandardView(viewer: Viewer, id: StandardViewId): void {
  const view = STANDARD_VIEWS.find((v) => v.id === id);
  const sphere = viewer.GetBoundingSphere(() => true);
  if (!view || !sphere) return;
  const { x, y, z } = sphere.center;
  const current = viewer.GetCamera();
  viewer.SetCamera(
    new Camera(
      new Coord3D(x + view.eye[0], y + view.eye[1], z + view.eye[2]),
      new Coord3D(x, y, z),
      new Coord3D(view.up[0], view.up[1], view.up[2]),
      current.fov,
    ),
  );
  viewer.FitSphereToWindow(sphere, false);
}
