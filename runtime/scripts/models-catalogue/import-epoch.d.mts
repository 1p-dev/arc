// Types for import-epoch.mjs, for the tests that import its pieces.

export type GlobalGradeName = "overall" | "reasoning" | "coding" | "agent";
export type GradeEvidence = "independent" | "maker-reported";
/** A family's grades by name (overall, reasoning, coding, agent). */
export type FamilyGrades = Readonly<Record<string, number>>;
/** One evidence value for every grade, or one per grade name. */
export type FamilyEvidence = string | Readonly<Record<string, string | undefined>>;

export const CATEGORY_BENCHMARKS: Readonly<Record<"reasoning" | "coding" | "agent", readonly string[]>>;
export const FAMILY_EPOCH_NAMES: Readonly<Record<string, string>>;

export function readCsv(path: string): Array<Record<string, string>>;
export function gradeOfCapability(capability: number): number;
export function epochFamilyGrades(
  dir: string,
  names?: Readonly<Record<string, string>>,
): Map<string, { grades: FamilyGrades; results: FamilyGrades }>;
export const MAKER_BENCHMARKS: Readonly<Record<string, { epoch: string; categories: readonly string[] }>>;
export function makerFamilyGrades(
  dir: string,
  figures: ReadonlyArray<{ family: string; benchmark: string; percent: number }>,
): Map<string, { grades: FamilyGrades; results: FamilyGrades }>;
export function mergeFamily(
  entry: { name?: string; grades?: FamilyGrades; evidence?: FamilyEvidence } | undefined,
  epoch: { grades: FamilyGrades } | undefined,
): { grades: FamilyGrades; evidence: FamilyEvidence; switched: GlobalGradeName[] };
export function writeFamilies(
  text: string,
  families: ReadonlyMap<string, { grades: FamilyGrades; evidence: FamilyEvidence }>,
  readAt: string | undefined,
): string;
