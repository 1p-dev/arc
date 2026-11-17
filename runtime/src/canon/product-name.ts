/**
 * Canon fact: what the product calls itself when it prints its own name.
 *
 * The product is **Arc** (Frank, 17 Nov 2026: "we need to start the rename to
 * Arc now (Player One is the platform/team name)"). **Player One** is the
 * company, the platform and the team, and it stays wherever one of those is
 * meant: billing, legal, company emails, the platform account and its admin.
 * "Arc" stands alone in the product; "Arc by Player One" is only for the few
 * places where the company must show (store listings, About). No other
 * spelling of the product survives where a person reads it. Before this module the name
 * was a literal in four places that all print the same line -- the root
 * `--version` fast path in `entry.ts`, the Commander `--version` handler in
 * `cli/program/help.ts`, the interactive banner in `cli/banner.ts`, and the
 * `/status` version line in `auto-reply/status.ts` -- plus their pins. Four
 * copies of one fact is how three of them get renamed and the fourth ships.
 *
 * The name is not decoration. Three things read the printed line back:
 *
 *   - `scripts/install.sh` (`resolve_player_one_version`) runs the installed CLI's
 *     `--version` and extracts a semver from whatever it prints. It parses by
 *     regex rather than by position, so the leading word is free -- but the
 *     fixture that proves it lives in `install-sh-version.test.ts` and must
 *     spell what the CLI actually says, or it proves the parse for a line the
 *     product no longer emits.
 *   - The Parallels smoke scripts match `<name> <version> (<sha>)` to assert a
 *     guest installed the build under test.
 *   - `infra/clawhub.ts`'s `satisfiesGatewayMinimum` accepts the same shape.
 *
 * So this is a name with readers, and the readers are pinned beside their own
 * sources. What it is NOT is an identity: the npm package, the CLI command
 * word (`1p`), the config directory, the systemd unit and the Windows
 * scheduled task each own their own spelling and none of them is this
 * constant. Nor is it the operator's default name, which stays "Player One"
 * until Frank rules (`default-names.ts`). The readers above each parse the
 * version by regex, not by position, so the leading word is free.
 */

/** The product's name, as printed to a person. */
export const PRODUCT_NAME = "Arc";

/** The banner's mark, kept beside the name it always precedes (ruling 4: a game controller). */
export const PRODUCT_EMOJI = "🎮";

/**
 * The version line every `--version` surface prints: the product, the version,
 * and the commit when one is resolvable.
 *
 * One function rather than four template literals, because the difference
 * between them was never intentional -- the fast path, the Commander handler
 * and the `/status` line had drifted only in whether they carried the emoji.
 */
export function formatProductVersionLine(version: string, commit?: string | null): string {
  return commit ? `${PRODUCT_NAME} ${version} (${commit})` : `${PRODUCT_NAME} ${version}`;
}
