export type BuildProviderExtensionOptions = {
  extDir: string;
  outDir: string;
  gateway?: string;
  version?: string;
  minify?: boolean;
};

export type BuildProviderExtensionResult = {
  id: string;
  version: string;
  gateway: string;
  outDir: string;
  files: string[];
  externalImports: string[];
  bundleBytes: number;
};

export type ScriptIo = {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
};

export function buildProviderExtension(options: BuildProviderExtensionOptions): Promise<BuildProviderExtensionResult>;
export function main(argv?: string[], io?: ScriptIo): Promise<number>;
