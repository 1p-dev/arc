import { zipSync } from "fflate";
import { Exporter, ExporterSettings, FileFormat, type Model } from "online-3d-viewer";

/** What the viewer's Export menu writes, through Online 3D Viewer's exporters. */
export const MODEL_EXPORT_FORMATS = [
  { id: "stl", label: "STL", extension: "stl", format: FileFormat.Binary },
  { id: "glb", label: "GLB (binary glTF)", extension: "glb", format: FileFormat.Binary },
  { id: "obj", label: "OBJ", extension: "obj", format: FileFormat.Text },
  { id: "ply", label: "PLY", extension: "ply", format: FileFormat.Binary },
] as const;

export type ModelExportId = (typeof MODEL_EXPORT_FORMATS)[number]["id"];

interface ExportedFile {
  GetName(): string;
  GetBufferContent(): ArrayBuffer | null;
  GetTextContent(): string | null;
}

function fileBytes(file: ExportedFile): Uint8Array<ArrayBuffer> {
  const buffer = file.GetBufferContent();
  return buffer ? new Uint8Array(buffer) : new TextEncoder().encode(file.GetTextContent() ?? "");
}

/** What an exported model's zip may hold: the model, its materials and pictures. Anything else is renamed `.bin`. */
const ZIP_ENTRY_EXTENSIONS = new Set(["obj", "mtl", "png", "jpg", "jpeg", "webp", "gif", "bmp", "tga"]);

/** Names Windows reserves for devices, whatever their extension. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

/**
 * A name inside the zip that stays inside it and says what it is. The exporter names textures after the model's own,
 * and names an embedded picture by its data URI's MIME, both of which a hostile file sets: `../../x`, an absolute
 * path, `Embedded_0.exe`, or a name a right-to-left mark dresses up as a picture. The last segment only, without
 * control, formatting or reserved characters, trailing dots or spaces or a device name, its extension one of the
 * model's own kinds, and a number added where two names meet.
 */
export function zipEntryName(name: string, taken: Set<string>): string {
  const last = name.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  let clean = last.replace(/[\u0000-\u001f\u007f<>:"|?*]|\p{Cf}/gu, "").replace(/^[.\s]+|[.\s]+$/g, "");
  if (!clean || WINDOWS_DEVICE.test(clean)) clean = `file${clean ? `-${clean}` : ""}`;
  const dot = clean.lastIndexOf(".");
  const extension = dot > 0 ? clean.slice(dot + 1).toLowerCase() : "";
  if (!ZIP_ENTRY_EXTENSIONS.has(extension)) clean = `${dot > 0 ? clean.slice(0, dot) : clean}.bin`;
  let candidate = clean;
  for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) candidate = `${n}-${clean}`;
  taken.add(candidate.toLowerCase());
  return candidate;
}

/** The model's name without its extension, for what is written from it. */
export function exportBaseName(fileName: string): string {
  const name = fileName.split("/").pop() || "model";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/**
 * The model in another format, as one file to download. A format that writes more than one file (an OBJ with its
 * .mtl and textures) comes back as a zip of them.
 */
export function exportModel(model: Model, id: ModelExportId, baseName: string): Promise<{ blob: Blob; name: string }> {
  const target = MODEL_EXPORT_FORMATS.find((f) => f.id === id);
  if (!target) return Promise.reject(new Error(`Unknown export format: ${id}`));
  return new Promise((resolve, reject) => {
    new Exporter().Export(model, new ExporterSettings({}), target.format, target.extension, {
      onError: () => reject(new Error(`The model could not be written as ${target.label}.`)),
      onSuccess: (files: ExportedFile[]) => {
        if (files.length === 1) {
          resolve({ blob: new Blob([fileBytes(files[0])]), name: `${baseName}.${target.extension}` });
          return;
        }
        const taken = new Set<string>();
        const entries = Object.fromEntries(files.map((file) => [zipEntryName(file.GetName(), taken), fileBytes(file)]));
        // A copy into a buffer of its own: a Blob takes only an ArrayBuffer-backed view.
        resolve({ blob: new Blob([new Uint8Array(zipSync(entries))]), name: `${baseName}-${target.extension}.zip` });
      },
    });
  });
}
