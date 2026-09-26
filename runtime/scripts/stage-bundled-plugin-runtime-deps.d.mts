export type BundledRuntimeInstallResult = {
  ok: boolean;
  output?: string;
};

export type BundledRuntimeInstall = (params: { cwd: string; pluginId: string }) => Promise<BundledRuntimeInstallResult>;

export function sanitizeBundledManifestForRuntimeInstall(pluginDir: string): void;
export function bundledRuntimeInstallArgs(): string[];
export function stageBundledPluginRuntimeDeps(params?: {
  cwd?: string;
  repoRoot?: string;
  runInstall?: BundledRuntimeInstall;
  concurrency?: number;
}): Promise<void>;
