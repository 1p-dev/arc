export type PluginExtensionImportBoundaryEntry = {
  file: string;
  line: number;
  kind: "import" | "export" | "dynamic-import" | "registry-smell";
  specifier: string;
  resolvedPath: string;
  reason: string;
};

export type PluginExtensionImportBoundaryIo = {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
};

export function collectPluginExtensionImportBoundaryInventory(): Promise<PluginExtensionImportBoundaryEntry[]>;
export function diffInventory(
  expected: PluginExtensionImportBoundaryEntry[],
  actual: PluginExtensionImportBoundaryEntry[],
): {
  missing: PluginExtensionImportBoundaryEntry[];
  unexpected: PluginExtensionImportBoundaryEntry[];
};
export function main(argv?: string[], io?: PluginExtensionImportBoundaryIo): Promise<number>;
