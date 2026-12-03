/// <reference types="node" />
import type { ChildProcess } from "node:child_process";

export const DEFAULT_CONCURRENCY: number;
export const SERIAL_ENV_VAR: string;
export const OWNED_BY_ANOTHER_LANE: Map<string, string>;

export type StepOutputChunk = {
  stream: "stdout" | "stderr";
  chunk: Buffer | string;
};

export type StepRunResult = {
  ok: boolean;
  status: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  chunks?: StepOutputChunk[];
};

export type RunBoundaryStepsOptions = {
  concurrency?: number;
  cwd?: string;
  stdout?: { write(chunk: Buffer | string): unknown };
  stderr?: { write(chunk: Buffer | string): unknown };
  activeChildren?: Set<ChildProcess>;
  runStep?: (name: string, options: { inheritStdio: boolean }) => Promise<StepRunResult>;
};

export function checkChainSteps(packageJsonText: string): string[];
export function boundarySteps(packageJsonText: string): string[];
export function resolveConcurrency(argv?: string[], env?: Record<string, string | undefined>): number;
export function runStepProcess(
  name: string,
  options?: { cwd?: string; inheritStdio?: boolean; activeChildren?: Set<ChildProcess> },
): Promise<StepRunResult>;
export function runBoundarySteps(
  steps: string[],
  options?: RunBoundaryStepsOptions,
): Promise<{ exitCode: number; failures: string[] }>;
