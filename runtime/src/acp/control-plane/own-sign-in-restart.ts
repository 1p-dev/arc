/**
 * Whether a session on a harness's own sign-in may start its process again on its computer. A session kept between
 * turns has its process ended when it is idle, and a turn, a control or a read of its models starts it again: its
 * sign-in may have been turned off or taken out of the harness's list since, so it is checked as a resume is.
 */

import { loadConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { readAcpSessionEntry } from "../runtime/session-meta.js";
import type { AcpRuntimeComputer } from "../runtime/types.js";
import {
  checkOwnSignInAccount,
  checkOwnSignInPool,
  checkOwnSignInProvider,
  DEFAULT_HARNESS_ENDPOINT_DEPS,
} from "./harness-endpoint.js";

export type OwnSignInRestart = {
  sessionKey: string;
  harness: string;
  computer: AcpRuntimeComputer;
  /** It has been sent a prompt, so its row carries the pool it runs on; before that, each turn checks the pool itself. */
  prompted: boolean;
};

/** The email the session's target recorded at its start (`signIn.expectedEmail`); none when it recorded none. */
export function startedAsOf(sessionKey: string, entry: SessionEntry | undefined): string | undefined {
  const read = readSessionTarget({ sessionKey, entry });
  return read.status === "valid" && read.target.kind === "harness" ? read.target.signIn?.expectedEmail : undefined;
}

/** Throws the refusal a resume would be given; answers when the process may start. */
export async function checkOwnSignInRestart(restart: OwnSignInRestart): Promise<void> {
  const { sessionKey, harness, computer, prompted } = restart;
  const cfg = loadConfig();
  const startedAs = startedAsOf(sessionKey, readAcpSessionEntry({ sessionKey, cfg })?.entry);
  const params = {
    cfg,
    sessionKey,
    agent: harness,
    machine: computer.name,
    nodeId: computer.nodeId,
    ...(computer.home ? { signInHome: computer.home } : {}),
    ...(startedAs ? { startedAs } : {}),
    deps: DEFAULT_HARNESS_ENDPOINT_DEPS,
  };
  await checkOwnSignInProvider(params);
  if (prompted) {
    await checkOwnSignInPool(params);
  }
  await checkOwnSignInAccount(params);
}
