import mime from "mime";

// Extensions the mime library maps to null or to application/* -- we want text/*.
export const CODE_EXT_OVERRIDES: Record<string, string> = {
  // Shell / batch
  bash: "text/x-shellscript", zsh: "text/x-shellscript", fish: "text/x-shellscript",
  csh: "text/x-shellscript", ksh: "text/x-shellscript",
  bat: "text/x-batch", cmd: "text/x-batch",
  ps1: "text/x-powershell", psm1: "text/x-powershell", psd1: "text/x-powershell",
  // Languages the lib returns null or application/*
  py: "text/x-python", pyw: "text/x-python", pyi: "text/x-python",
  cs: "text/x-csharp",
  hpp: "text/x-c++hdr", hxx: "text/x-c++hdr",
  cxx: "text/x-c++src", cc: "text/x-c++src",
  rb: "text/x-ruby",
  rs: "text/x-rustsrc",
  go: "text/x-go",
  swift: "text/x-swift",
  kt: "text/x-kotlin", kts: "text/x-kotlin",
  scala: "text/x-scala",
  groovy: "text/x-groovy", gradle: "text/x-gradle",
  zig: "text/x-zig", nim: "text/x-nim",
  r: "text/x-r",
  jl: "text/x-julia",
  ex: "text/x-elixir", exs: "text/x-elixir",
  erl: "text/x-erlang", hrl: "text/x-erlang",
  clj: "text/x-clojure", cljs: "text/x-clojure", cljc: "text/x-clojure",
  lisp: "text/x-lisp", el: "text/x-lisp", scm: "text/x-lisp", rkt: "text/x-lisp",
  hs: "text/x-haskell", lhs: "text/x-haskell",
  ml: "text/x-ocaml", mli: "text/x-ocaml",
  fs: "text/x-fsharp", fsi: "text/x-fsharp", fsx: "text/x-fsharp",
  vue: "text/x-vue", svelte: "text/x-svelte",
  ts: "text/x-typescript", mts: "text/x-typescript", cts: "text/x-typescript", tsx: "text/x-typescript",
  // Data / config
  jsonc: "text/x-jsonc", json5: "text/x-jsonc",
  toml: "text/x-toml",
  env: "text/x-dotenv",
  cfg: "text/x-ini", conf: "text/x-ini",
  proto: "text/x-protobuf",
  graphql: "text/x-graphql", gql: "text/x-graphql",
  // DevOps
  cmake: "text/x-cmake",
  tf: "text/x-terraform", hcl: "text/x-terraform",
  nix: "text/x-nix",
  // Docs
  rst: "text/x-rst",
  tex: "text/x-tex",
  adoc: "text/x-asciidoc",
};

/** Infer MIME type, preferring our code overrides then falling back to the mime library. */
export function inferMimeType(fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase();
  if (ext && CODE_EXT_OVERRIDES[ext]) return CODE_EXT_OVERRIDES[ext];
  // Also check bare filename (e.g. "Makefile", "Dockerfile")
  const base = (fileName.split("/").pop() ?? fileName).toLowerCase();
  if (CODE_EXT_OVERRIDES[base]) return CODE_EXT_OVERRIDES[base];
  return mime.getType(fileName) ?? "application/octet-stream";
}

export function isPowerPointMime(mimeType: string): boolean {
  const mimeTypeBase = mimeType.split(";")[0].trim().toLowerCase();
  return (
    mimeTypeBase === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    mimeTypeBase === "application/vnd.ms-powerpoint"
  );
}

/** True for text-like MIME types that should be decoded and shown as text. */
export function isTextMime(mimeType: string): boolean {
  const m = mimeType.split(";")[0].trim().toLowerCase();
  return (
    m.startsWith("text/") ||
    m === "application/json" ||
    m === "application/javascript" ||
    m === "application/typescript" ||
    m === "application/xml" ||
    m === "application/x-sh" ||
    m === "application/x-httpd-php" ||
    m === "application/sql" ||
    m === "application/x-perl" ||
    m === "application/toml" ||
    m === "application/x-tex"
  );
}
