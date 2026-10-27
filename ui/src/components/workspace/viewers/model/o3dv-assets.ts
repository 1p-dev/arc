/**
 * Where the build serves Online 3D Viewer's files, under `assets/3d/<pkg>@<version>/`, and the environment maps the
 * page loads from there. The page imports this; the parser table and the code rewrite are the build's (o3dv-libs.ts).
 */

/** A package's files the build serves under `assets/3d/<pkg>@<version>/`, by their path in the package. */
export interface O3dvServedFiles {
  pkg: string;
  version: string;
  files: readonly string[];
}

/** Where the build serves a package file, relative to the UI's base. */
export function o3dvLibAssetPath(lib: O3dvServedFiles, file: string): string {
  return `assets/3d/${lib.pkg}@${lib.version}/${file}`;
}

/** Cube faces in the order EnvironmentSettings takes them. */
const CUBE_FACES = ["posx", "negx", "posy", "negy", "posz", "negz"] as const;

/**
 * The environment maps that ship with the viewer's package, which light glTF and other physically based materials
 * and can stand behind the model. By Emil Persson (Humus), CC BY 3.0: the viewer's menu credits him.
 */
export const O3DV_ENVIRONMENTS = [
  { id: "fishermans_bastion", label: "Fisherman's Bastion" },
  { id: "citadella", label: "Citadella" },
  { id: "ice_river", label: "Ice river" },
  { id: "maskonaive", label: "Maskonaive" },
  { id: "park", label: "Park" },
  { id: "teide", label: "Teide" },
] as const;

export type O3dvEnvironmentId = (typeof O3DV_ENVIRONMENTS)[number]["id"];

export const ENVIRONMENT_PACKAGE: O3dvServedFiles = {
  pkg: "online-3d-viewer",
  version: "0.18.0",
  files: O3DV_ENVIRONMENTS.flatMap(({ id }) => [
    ...CUBE_FACES.map((face) => `website/assets/envmaps/${id}/${face}.jpg`),
    `website/assets/envmaps/${id}/readme.txt`,
  ]),
};

/** The six face images of an environment map, as the page loads them. */
export function o3dvEnvironmentFaces(base: string, id: O3dvEnvironmentId): string[] {
  return CUBE_FACES.map((face) => `${base}${o3dvLibAssetPath(ENVIRONMENT_PACKAGE, `website/assets/envmaps/${id}/${face}.jpg`)}`);
}
