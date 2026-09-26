export type ArchitectureSmellEntry = {
  category: string;
  file: string;
  line: number;
  kind: string;
  specifier: string;
  resolvedPath: string;
  reason: string;
};

export type ArchitectureSmellsIo = {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
};

export function collectArchitectureSmells(): Promise<ArchitectureSmellEntry[]>;
export function main(argv?: string[], io?: ArchitectureSmellsIo): Promise<number>;
