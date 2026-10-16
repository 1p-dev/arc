/**
 * What the file editors share (the workspace file pop-up and the file tabs
 * beside the chat): which files open in the code editor. Turning the edited
 * text back into the file's bytes is `encodeTextFile` in file-mime.ts, which
 * keeps the file's encoding and line ends.
 */

const CODE_EDITOR_EXTS = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "tsx",
  "json", "jsonc", "yml", "yaml",
  "html", "htm", "xml", "svg",
  "css", "scss", "less",
  "sh", "bash", "zsh",
  "py",
]);

export function isCodeFile(fileName: string, mimeType: string): boolean {
  const ext = fileName.split(".").pop()?.toLowerCase();
  if (ext && CODE_EDITOR_EXTS.has(ext)) return true;
  const m = mimeType.split(";")[0].trim().toLowerCase();
  return (
    m === "application/javascript" || m === "text/javascript" ||
    m === "application/typescript" || m === "text/x-typescript" ||
    m === "application/json" ||
    m === "application/yaml" || m === "application/x-yaml" || m === "text/x-yaml" ||
    m === "application/xml" || m === "text/xml" ||
    m === "text/css" ||
    m === "text/x-python" ||
    m === "text/x-shellscript" || m === "application/x-sh"
  );
}

export function isMarkdownFile(fileName: string, mimeType: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(fileName) || mimeType.split(";")[0].trim().toLowerCase() === "text/markdown";
}
