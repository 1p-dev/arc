import { redactSensitiveText } from "../logging/redact.js";

/**
 * Why a SecretRef resolution failed, in a form a caller may print.
 *
 * Callers used to have one sentence for every failure -- "<path> SecretRef is
 * unresolved (<ref>)." -- so a resolver timeout, a non-zero exit and a command
 * path the provider refused before spawning anything all read identically. Two
 * lanes on 2026-09-04 guessed at the cause from that sentence (battery-187
 * row 1, fix-reload-flake).
 *
 * A reason is attached at the throw site and only where the sentence is built
 * from facts the runtime itself holds: a config key, a filesystem path, a mode,
 * a uid, a budget, an exit code. It is never attached to a failure whose text
 * came from the resolver, because that text can carry the value the resolver
 * failed to deliver -- `parseExecValues` embeds the child's own
 * `errors[<id>].message`, and a vault resolver's message is whatever the caller
 * threw. Those failures keep the generic sentence.
 *
 * The one field that is not the runtime's own words is `stderrLine`, which the
 * operator asked for by name: the last line a failing resolver wrote to stderr.
 * It is bounded, stripped of control characters and passed through the house
 * redactor before it is stored, so a credential in a resolver's own diagnostics
 * is masked rather than quoted into a boot warning. stdout -- the channel the
 * exec protocol carries values on -- never contributes.
 */
export type SecretResolutionReasonKind = "refused-path" | "timeout" | "no-output-timeout" | "nonzero-exit";

/** The `assertSecurePath` check that refused a provider's file or command. */
export type SecurePathRefusal =
  | "not-absolute"
  | "unreadable"
  | "not-a-file"
  | "symlink"
  | "symlink-target-unreadable"
  | "symlink-target-not-absolute"
  | "symlink-target-is-symlink"
  | "outside-trusted-dirs"
  | "permissions-unverifiable"
  | "permissions-too-open"
  | "acl-unverifiable"
  | "not-owned-by-current-user";

export type SecretResolutionReason = {
  kind: SecretResolutionReasonKind;
  /**
   * The sentence the runtime composed for this failure, in the runtime's own
   * words. Safe to print by construction: see the module comment.
   */
  detail: string;
  /** Set for `refused-path`, so a caller can key on the check rather than read it. */
  refusal?: SecurePathRefusal;
  /** Set for `nonzero-exit`: bounded, redacted, last non-empty line of the child's stderr. */
  stderrLine?: string;
};

/** Enough to carry a resolver's own error line, short enough not to flood a boot log. */
export const SECRET_RESOLUTION_STDERR_LINE_MAX = 200;

/**
 * The last thing a failing resolver said, made safe to print.
 *
 * The LAST non-empty line, because a chatty resolver otherwise buries its
 * failure behind its progress. Control characters are collapsed so a resolver
 * cannot rewrite the log line around it, and the house redactor masks the
 * credential shapes it knows -- with an explicit mode, so the reason stays
 * redacted even where an operator has turned tool-detail redaction off.
 */
export function describeResolverStderrLine(stderr: string): string | undefined {
  if (!stderr) {
    return undefined;
  }
  const lines = stderr.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const collapsed = lines[index].replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    if (!collapsed) {
      continue;
    }
    const redacted = redactSensitiveText(collapsed, { mode: "tools" });
    return redacted.length > SECRET_RESOLUTION_STDERR_LINE_MAX
      ? `${redacted.slice(0, SECRET_RESOLUTION_STDERR_LINE_MAX)}...`
      : redacted;
  }
  return undefined;
}

/** The one place a reason becomes text. */
export function describeSecretResolutionReason(reason: SecretResolutionReason): string {
  const detail = reason.detail.trim().replace(/\.$/, "");
  if (reason.kind === "nonzero-exit" && reason.stderrLine) {
    return `${detail}; last stderr line: ${reason.stderrLine}`;
  }
  return detail;
}
