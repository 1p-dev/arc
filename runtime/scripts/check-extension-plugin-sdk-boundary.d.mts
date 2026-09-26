export type ExtensionPluginSdkBoundaryMode =
  | "src-outside-plugin-sdk"
  | "plugin-sdk-internal"
  | "relative-outside-package";

export type ExtensionPluginSdkBoundaryEntry = {
  file: string;
  line: number;
  kind: "import" | "export" | "dynamic-import";
  specifier: string;
  resolvedPath: string;
  reason: string;
};

export type ExtensionPluginSdkBoundaryIo = {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
};

export function collectExtensionPluginSdkBoundaryInventory(
  mode: ExtensionPluginSdkBoundaryMode,
): Promise<ExtensionPluginSdkBoundaryEntry[]>;
export function main(argv?: string[], io?: ExtensionPluginSdkBoundaryIo): Promise<number>;
