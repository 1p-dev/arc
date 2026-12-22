> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Exec runs the command as the agent wrote it; the parse only decides (2026-09-28)

Lane `{approvals}` for `{a80}`, branch `lane/heredoc-approved-intact` from `1bda51176`.

## What dev-host hit

- Chat agent:main:aa:{chat-id} (0.3.268 candidate 40fc92d98), 01:25:45Z: `cd .../example-project && python3 - <<'EOF'` + a splice script + `EOF`, then `rm -f ... && weasyprint ... 2>&1 | tail -5; pdfinfo ... | grep -E "Pages"; pdftoppm ... && ls page-*.png`. It ran with no card (every program everyday, `cd` skipped) and exit 2, and the splice never happened.
- Cause: whenever the allowlist was satisfied, `processGatewayAllowlist` ran `buildEnforcedShellCommand`, a line rebuilt from the parsed words with each word single-quoted and the program pinned to its path. That line never carries a heredoc body (the pipeline splitter consumes it), quotes `<<EOF` into a literal argument, quotes globs and `$VAR` into literals (`ls page-*.png` exits 2), and the chain splitter did not know heredocs, so the line after `EOF` became more words of `python3` (`rm` never ran and was never judged). The same rebuilt line also ran after an approval whenever the list was satisfied and a gate asked (Conservative's heredoc gate), so an approved heredoc lost its body too.
- The rebuild predates 0.3.266; the compound-line change (cd skipped, document tools everyday, `2>&1` readable) put many more lines on that path.

## The fix

- The gateway host no longer builds or runs a rebuilt line: `ProcessGatewayAllowlistResult` has no `execCommandOverride`, and the auto-allowed, allow-once, allow-always, chat-button and web-card runs all run `params.command`. Vault import prepares from `params.command`. The node host already ran `/bin/sh -lc <command>` whole (test added); the sandbox always did.
- Running the text as written means the parse must find every command the shell runs. `splitCommandChainWithOperators` now keeps a heredoc body with its command and treats the line after the last terminator as a new command. The terminator is read as the whole word with quotes removed (`readHeredocDelimiter`), so `'EO'F` ends at `EOF` as in the shell. A comment ends at its line break instead of ending the reading. The pipeline splitter refuses text after a heredoc that the chain split did not separate.
- Safe bins lost the literal quoting the rebuild gave them, so a word the shell would expand (`$`, a backquote, a brace list) no longer counts as a safe literal.

## Current retrieval

- an internal note
