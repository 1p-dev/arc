export type ExtensionTestPlan = {
  config: "vitest.channels.config.ts" | "vitest.extensions.config.ts";
  extensionDir: string;
  extensionId: string;
  roots: string[];
  testFiles: string[];
};

export function listAvailableExtensionIds(): string[];
export function detectChangedExtensionIds(changedPaths: string[]): string[];
export function listChangedExtensionIds(params?: {
  base?: string;
  head?: string;
  fallbackBaseRef?: string;
  unavailableBaseBehavior?: "error" | "all" | "empty";
}): string[];
export function resolveExtensionTestPlan(params?: { cwd?: string; targetArg?: string }): ExtensionTestPlan;
