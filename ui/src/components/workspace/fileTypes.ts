import {
  FileAudio,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  type LucideIcon,
} from "lucide-react";

// Shared file-kind detection for workspace UIs (entry rows, search results,
// previews). One place for the extension sets so icons stay consistent.

const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "ogg", "flac", "aac", "m4a", "opus", "weba"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "m4v", "mov", "avi", "mkv", "ogv", "webm"]);
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp", "avif", "tiff", "tif"]);
const SPREADSHEET_EXTENSIONS = new Set(["xlsx", "xls", "csv", "tsv", "ods"]);
const DOCUMENT_EXTENSIONS = new Set(["pdf", "doc", "docx", "odt", "pptx", "ppt", "odp"]);

function extOf(name: string): string {
  return name.split(".").pop()?.toLowerCase() ?? "";
}

export function isAudioFile(name: string): boolean {
  return AUDIO_EXTENSIONS.has(extOf(name));
}

export function isVideoFile(name: string): boolean {
  return VIDEO_EXTENSIONS.has(extOf(name));
}

export function isImageFile(name: string): boolean {
  return IMAGE_EXTENSIONS.has(extOf(name));
}

export function isSpreadsheetFile(name: string): boolean {
  return SPREADSHEET_EXTENSIONS.has(extOf(name));
}

export function isDocumentFile(name: string): boolean {
  return DOCUMENT_EXTENSIONS.has(extOf(name));
}

/** Icon component for a file name (folders are the caller's business). */
export function fileKindIcon(name: string): LucideIcon {
  if (isVideoFile(name)) return FileVideo;
  if (isAudioFile(name)) return FileAudio;
  if (isImageFile(name)) return FileImage;
  if (isSpreadsheetFile(name)) return FileSpreadsheet;
  if (isDocumentFile(name)) return FileText;
  return FileText;
}
