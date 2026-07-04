/**
 * Strip ANSI colour/style escape codes. rclone error text arrives with
 * terminal colours baked in ("\u001b[31mprior lock file found..."), which
 * renders as noise like "[31m" in the UI. The ESC byte is optional so
 * sequences whose ESC was lost in transit are cleaned too.
 */
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b?\[[0-9;]{1,9}m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}
