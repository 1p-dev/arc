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
  // Restored 2026-08-20 by operator ruling. Briefly removed in 444a727e3 to
  // give src/agents an owning lane; that also changed what CI collects, because
  // CI runs vitest.unit.config.ts, which reads this file. CI's test load must not change, so this list is back to what it was and CI's
  // collected set is unchanged.
  //
  // src/agents is NOT uncovered: scripts/test-all.sh runs it as an explicit
  // lane, added automatically whenever this exclusion is present. See #506.
  //
  // Keep the billing-guard unit test in the unit config while leaving the rest
  // of src/agents in runtime-agents (Vitest's exclude list does not un-exclude
  // via a leading `!`, so exclude sibling paths explicitly).
  "src/agents/!(providers)",
  "src/agents/!(providers)/**",
  "src/agents/providers/!(model-declined-by-accounts.test.ts)",
  "src/agents/providers/*/**",
  "src/auto-reply/**",
  "src/commands/**",
];

const sharedBaseExcludePatterns = [
  "dist/**",
  "apps/macos/**",
  "apps/macos/.build/**",
  "**/node_modules/**",
  "**/vendor/**",
  "dist/PlayerOne.app/**",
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
