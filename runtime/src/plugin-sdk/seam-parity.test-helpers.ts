/**
 * Shared parser for the seam-parity tests.
 *
 * Every `<seam>.seam-parity.test.ts` checks the plugin's hand-written ambient
 * copy against the seam it mirrors, and each one has to answer two questions
 * about a name: is it DECLARED in the ambient block, and is it absent from it.
 *
 * The second question is the one that went wrong. Asking it with
 * `expect(block).not.toContain(name)` matches the block's raw text, so a doc
 * comment that merely MENTIONS a forbidden name fails the assertion -- and,
 * far worse, the same idiom passes on prose that re-exports nothing at all, so
 * a seam could quietly grow the export the test believes it forbids. Both
 * directions are wrong for the same reason: a substring is not a declaration.
 *
 * `ambientDeclaredNames` answers from the block's `export` declarations, which
 * is what the tests actually mean. It lives here, tested once, rather than as
 * six copies nobody would fix together.
 */

/**
 * The names an ambient `declare module` block EXPORTS, ignoring comments,
 * prose and any other mention.
 */
export function ambientDeclaredNames(block: string): string[] {
  return [
    ...block.matchAll(/^\s*export\s+(?:type|interface|const|function|class|enum)\s+(\w+)/gm),
  ].map((m) => m[1]!);
}
