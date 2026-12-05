export type ValidateProviderExtensionOptions = {
  pkgDir: string;
  strictRoot?: boolean;
  gatewayVersion?: string | null;
  sdkDistDir?: string | null;
  skipRuntime?: boolean;
};

export type ValidateProviderExtensionResult = {
  ok: boolean;
  pkgDir: string;
  id: string | null;
  version: string | null;
  gateway: string | null;
  files: string[];
  externalImports: string[];
  runtimeMode: string;
  errors: string[];
  warnings: string[];
};

export type ScriptIo = {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
};

export function validateProviderExtension(options: ValidateProviderExtensionOptions): ValidateProviderExtensionResult;
export function main(argv?: string[], io?: ScriptIo): number;
