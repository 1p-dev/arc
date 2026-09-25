export type VitestProfileMode = "main" | "runner";

export function parseArgs(argv: string[]): { mode: VitestProfileMode; outputDir: string };
export function resolveVitestProfileDir(params: { mode: VitestProfileMode; outputDir: string }): string;
export function buildVitestProfileCommand(params: { mode: VitestProfileMode; outputDir: string }): {
  command: string;
  args: string[];
};
