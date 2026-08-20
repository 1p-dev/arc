import path from "node:path";

export const unitTestIncludePatterns = [
  "src/**/*.test.ts",
  "test/**/*.test.ts",
  "ui/src/ui/app-chat.test.ts",
  "ui/src/ui/views/agents-utils.test.ts",
  "ui/src/ui/views/chat.test.ts",
  "ui/src/ui/views/usage-render-details.test.ts",
  "ui/src/ui/controllers/agents.test.ts",
  "ui/src/ui/controllers/chat.test.ts",
];

export const unitTestAdditionalExcludePatterns = [
  "src/gateway/**",
  "extensions/**",
  "src/browser/**",
  "src/line/**",
  // `src/agents/**` was excluded here until 2026-08-20. It was never a local
  // decision: the line arrived with the upstream fork in 1a54da81f and was
  // inherited unreviewed, which left ~669 test files with no owning lane and
  // no package script -- reachable only by an ad-hoc path argument that
  // nothing in the repo named. Per-file runtime measured within 2% of this
  // lane's own (0.836s vs 0.817s), so there is no cost argument for keeping
  // them out. See agency-agent#506.
  "src/auto-reply/**",
  "src/commands/**",
];

const sharedBaseExcludePatterns = [
  "dist/**",
  "apps/macos/**",
  "apps/macos/.build/**",
  "**/node_modules/**",
  "**/vendor/**",
  "dist/OpenClaw.app/**",
  "**/*.live.test.ts",
  "**/*.e2e.test.ts",
];

const normalizeRepoPath = (value) => value.split(path.sep).join("/");

const matchesAny = (file, patterns) => patterns.some((pattern) => path.matchesGlob(file, pattern));

export function isUnitConfigTestFile(file) {
  const normalizedFile = normalizeRepoPath(file);
  return (
    matchesAny(normalizedFile, unitTestIncludePatterns) &&
    !matchesAny(normalizedFile, sharedBaseExcludePatterns) &&
    !matchesAny(normalizedFile, unitTestAdditionalExcludePatterns)
  );
}
