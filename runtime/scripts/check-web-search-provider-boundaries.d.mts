export type WebSearchProviderBoundaryEntry = {
  provider: string;
  file: string;
  line: number;
  reason: string;
};

export type WebSearchProviderBoundaryIo = {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
};

export function collectWebSearchProviderBoundaryInventory(): Promise<WebSearchProviderBoundaryEntry[]>;
export function main(argv?: string[], io?: WebSearchProviderBoundaryIo): Promise<number>;
