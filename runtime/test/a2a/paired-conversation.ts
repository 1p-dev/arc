/**
 * Two instances, paired, with a conversation already open and a host that can
 * answer. The state every section 02 scenario starts from.
 *
 * Extracted because the setup is the expensive and delicate part -- two full
 * boots, two skills-sync blocks, a pairing, a derived chat key and a model
 * patched onto it -- and a second copy of it in another file would drift from
 * this one silently. The scenarios are what differ; the setup is not.
 *
 * WHAT IT DOES NOT DO. It asserts nothing. A helper that failed as an `expect`
 * would put an assertion nobody wrote in a file that is not its own, about a
 * setup step; it throws with the step named instead, which is the same rule
 * `pairing-steps.ts` follows and for the same reason.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { requireNodeSqlite } from "../../src/infra/node-sqlite.js";
import {
  HARNESS_RESPONSES_MODEL,
  putHarnessScenario,
  readHarnessRequests,
  reserveHarnessProvider,
  routeDefaultToHarness,
  waitForAssistantText,
  waitForResponsiveInstance,
  type HarnessProvider,
} from "./harness-provider.js";
import { newestBootSummary, recordRunLine } from "./instance-process.js";
import { pairInstances, PROVISIONED_AGENT_ID, stopPeople, type PairedAgents } from "./pairing-steps.js";
import {
  startPlayerOneInstance,
  waitForProvisionedAgent,
  type PlayerOneInstance,
  type PlayerOneInstanceOptions,
} from "./player-one-instance.js";
import { startRecordingProxy, type RecordingProxy } from "./recording-proxy.js";

export type PairedConversation = {
  owner: PlayerOneInstance;
  requester: PlayerOneInstance;
  ownerHarness: HarnessProvider;
  requesterHarness: HarnessProvider;
  /** In front of the OWNER, so a test can assert on what actually crossed. */
  proxy: RecordingProxy;
  /**
   * In front of the REQUESTER, when `requesterBehindProxy` asked for it: every
   * request the owner makes to the requester crosses it, file GETs included.
   * Started either way, and idle when not asked for.
   */
  requesterProxy: RecordingProxy;
  paired: PairedAgents;
  /** The chat on the importer where a person talks to the imported agent. */
  directChatKey: string;
  /** The chat the conversation landed in on the host. Derived, so discovered. */
  hostedChatKey: string;
  /**
   * People's clients first, then both instances and the proxy.
   *
   * `keepHome` leaves both temp homes on disk and prints their gateway logs'
   * paths. A FAILING SCENARIO MUST PASS IT. The reason a message was refused
   * lives in the receiving instance's log and nowhere else -- the delivery
   * queue records that it gave up, not what threw -- and an ordinary teardown
   * deletes that log a few milliseconds after the assertion fails. That cost
   * this lane's predecessor a whole paired run: it could say the queue had
   * dead-lettered three messages and not what the error was.
   */
  stop: (options?: { keepHome?: boolean }) => Promise<void>;
};

/**
 * Script what the HOST's agent answers, so its reply is not an echo of the ask.
 *
 * WHY THIS EXISTS, AND WHAT IT UNLOCKS. The harness's default behaviour is to
 * echo the text its model was handed, which is what makes a sentinel proof that
 * a message crossed and reached a model on the other instance. It is also why
 * the REPLY direction's privacy could not be asserted at all: an echo repeats
 * whatever was in that model's input, including the host's own typed system
 * entries with their `[system]` prefix, so a forbidden word in the reply says
 * the host's model quoted its own context rather than that the projection let
 * something through. `{02q}` recorded the gap and the way out -- "a future
 * fixture could close this honestly by scripting the host's reply with a second
 * nonce, so the sentinel proves the crossing and the nonce proves the reply,
 * with neither echoing the input".
 *
 * This is that fixture. The reply's bytes are the caller's and nothing of the
 * request is in them: a word from the host's own context appearing on the
 * importer's side is then the projection, and nothing else.
 *
 * A SHARED CHAT IS A TEAM CHAT, SO THE REPLY IS A `teammate` SEND. The host's
 * agent reaches the other side only by `teammate(action="send")` to the hosted
 * chat's own key, which is the route the platform hands it on every turn; its
 * prose stays in the chat. So the script is a `tool_call` step, and then a
 * `text` step that ends the turn, whose words must NOT cross: `closing` is
 * there so a journey can assert exactly that.
 *
 * ONE STEP CONSUMES ONE PROVIDER REQUEST, and a tool call and the request that
 * follows its result are two. A scenario has to be posted per turn the host is
 * expected to take, and the key is the hosted chat's session key, which the
 * embedded runner puts on every harness request.
 *
 * ANY HOSTED CHAT, not only the fixture's: `hostedChatKey` is whichever chat the
 * send is to be made in, so a journey that opens a second conversation passes
 * that one's key. `delayMs` is how long the host's model takes before it sends,
 * for a journey whose point is WHEN the answer arrives.
 */
export async function scriptHostReply(
  paired: Pick<PairedConversation, "ownerHarness" | "hostedChatKey">,
  params: { text: string; closing?: string; delayMs?: number },
): Promise<void> {
  await putHarnessScenario({
    origin: paired.ownerHarness.origin,
    key: paired.hostedChatKey,
    steps: [
      {
        type: "tool_call",
        name: "teammate",
        arguments: { action: "send", sessionKey: paired.hostedChatKey, message: params.text },
        ...(params.delayMs === undefined ? {} : { delayMs: params.delayMs }),
      },
      { type: "text", text: params.closing ?? "Sent." },
    ],
  });
}

/**
 * Script the host's agent to answer in PROSE and send nothing.
 *
 * The negative control of the above: the words stay in the hosted chat, the
 * other side's task still ends, and it receives no message.
 */
export async function scriptHostProse(
  paired: Pick<PairedConversation, "ownerHarness" | "hostedChatKey">,
  params: { text: string },
): Promise<void> {
  await putHarnessScenario({
    origin: paired.ownerHarness.origin,
    key: paired.hostedChatKey,
    steps: [{ type: "text", text: params.text }],
  });
}

/**
 * How many of the importer's own exchanges are still open, read off its file.
 *
 * Raw and read-only: the question is what the RUNNING instance put there, and
 * WAL lets a reader in while the gateway holds it. Opening the shared handle
 * would migrate a file this process is only meant to observe.
 */
export function unfinishedImporterExchanges(paired: Pick<PairedConversation, "requester">): number {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(path.join(paired.requester.stateDir, "1p.db"), { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM a2a_tasks t JOIN a2a_contexts c ON c.context_key = t.context_key
          WHERE c.role = 'client' AND t.state NOT IN ('completed', 'failed', 'canceled', 'rejected')`,
      )
      .get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

/** The hosted chat as the HOST holds it, serialised: the agent's prose lives here. */
export async function hostedChatText(paired: Pick<PairedConversation, "owner" | "hostedChatKey">): Promise<string> {
  const history = await paired.owner.rpc<{ messages?: unknown[] }>("chat.history", {
    sessionKey: paired.hostedChatKey,
    limit: 200,
  });
  return JSON.stringify(history.messages ?? []);
}

/**
 * Everything the fixture can read of the IMPORTER: its chat with the imported
 * agent, and what its own models were handed.
 *
 * The instrument of every "this never crossed" claim, so it is the wider of the
 * two readings on purpose: a word that reached the importer by any road is in
 * one of these.
 */
export async function importerSideText(
  paired: Pick<PairedConversation, "requester" | "requesterHarness" | "directChatKey">,
): Promise<string> {
  const history = await paired.requester.rpc<{ messages?: unknown[] }>("chat.history", {
    sessionKey: paired.directChatKey,
    limit: 200,
  });
  const captures = await readHarnessRequests({ origin: paired.requesterHarness.origin, key: "all" }).catch(() => []);
  return `${JSON.stringify(history.messages ?? [])}\n${JSON.stringify(captures.map((capture) => capture.body ?? {}))}`;
}

export type SentExchange = {
  /** The nonce in what the importer's person typed. It must reach the host's chat. */
  ask: string;
  /** What the host's agent SENT. It must reach the importer, as the agent's reply. */
  sent: string;
  /** The nonce in the prose the host's agent ended its turn with. It must NOT reach the importer. */
  closing: string;
};

/**
 * One exchange the way it happens since a shared chat became a team chat: the
 * importer's person asks, the host's agent SENDS its answer, then says a line
 * of prose to its own operator.
 *
 * WHY IT IS SHARED. Every journey that needs "a message crosses and is answered"
 * used to lean on the harness's echo, which is prose and no longer crosses. One
 * copy of the replacement, so the journeys cannot drift apart on what an
 * exchange is. Three nonces, none an echo of another: `ask` proves the crossing,
 * `sent` proves the reply, `closing` is what a negative control needs.
 *
 * IT RETURNS ONLY WHEN AN ABSENCE WOULD MEAN SOMETHING. After the send has
 * arrived it waits until the closing prose is in the HOST's chat, so "not on the
 * importer" is about words that exist, and until the importer holds no
 * unfinished exchange, so it is about an exchange that is over and not one whose
 * last frame has yet to land. It throws with the step named; the assertion that
 * the prose stayed is the journey's own.
 */
export async function exchangeBySend(
  paired: Pick<PairedConversation, "owner" | "requester" | "ownerHarness" | "directChatKey" | "hostedChatKey">,
  params: { label: string; deadlineMs?: number },
): Promise<SentExchange> {
  const nonce = (label: string): string => `${label}-${randomUUID().slice(0, 8)}`;
  const ask = nonce(`${params.label}-ask`);
  const sent = `The word is ${nonce(`${params.label}-sent`)}`;
  const closing = nonce(`${params.label}-host-only`);
  await scriptHostReply(paired, { text: sent, closing: `I have told them. ${closing}` });
  await waitForAssistantText({
    instance: paired.requester,
    sessionKey: paired.directChatKey,
    message: `please look this up: ${ask}`,
    idempotencyKey: `ask-${ask}`,
    contains: sent,
    deadlineMs: params.deadlineMs ?? 8 * 60 * 1000,
    describeFailure: async () => {
      const captures = await readHarnessRequests({ origin: paired.ownerHarness.origin, key: "all" }).catch(() => []);
      return `owner harness saw ${captures.length} provider requests`;
    },
  });

  const until = Date.now() + 3 * 60 * 1000;
  let hostHoldsClosing = false;
  let open = Number.NaN;
  while (Date.now() < until) {
    hostHoldsClosing ||= (await hostedChatText(paired).catch(() => "")).includes(closing);
    try {
      open = unfinishedImporterExchanges(paired);
    } catch {
      // A reader that met the gateway's write is a retry, not an answer.
      open = Number.NaN;
    }
    if (hostHoldsClosing && open === 0) {
      return { ask, sent, closing };
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(
    `a2a exchange "${params.label}" was answered and never came to rest within 180000ms: ` +
      `host's closing prose in its own chat: ${hostHoldsClosing}; importer's unfinished exchanges: ${open}`,
  );
}

type SessionRow = { key?: string; sessionKey?: string };
type SessionsList = { sessions?: SessionRow[]; items?: SessionRow[] };

export function sessionKeysOf(list: SessionsList): string[] {
  return [...(list.sessions ?? []), ...(list.items ?? [])]
    .map((row) => row.key ?? row.sessionKey)
    .filter((key): key is string => Boolean(key));
}

/** Today's lines: A2A, pairing, and anything logged as an error or a warning. */
const A2A_LOG_LINES = /a2a|pair|"logLevelName":"(ERROR|WARN)"/i;

/**
 * The last lines of an instance's own log that name A2A or say something went
 * wrong, for a setup failure's message. In CI the kept homes go with the
 * runner, so a path to a log is no evidence at all there: the lines are. The
 * paired setup's "hosted chat" step fails now and then in CI on main with
 * nothing else to go on (battery runs 36194571024 and 36197008203).
 *
 * `pattern` picks other lines, for a fixture whose story is told by another
 * subsystem (the share mesh prints its share and transfer lines this way).
 */
export function a2aLogTail(instance: PlayerOneInstance, lines = 30, pattern: RegExp = A2A_LOG_LINES): string {
  try {
    return fs
      .readFileSync(instance.logPath, "utf8")
      .split("\n")
      .filter((line) => pattern.test(line))
      .slice(-lines)
      .map((line) => line.slice(0, 400))
      .join("\n");
  } catch {
    return "(no log file)";
  }
}

/** Every chat on this instance that a hosted A2A conversation opened. */
export async function hostedChatKeys(instance: PlayerOneInstance): Promise<string[]> {
  const list = await instance.rpc<SessionsList>("sessions.list", { limit: 100 });
  return sessionKeysOf(list).filter((key) => key.startsWith(`agent:${PROVISIONED_AGENT_ID}:a2a:`));
}

/**
 * The hosted chat this conversation opened, once it exists.
 *
 * Polled rather than computed: the key is a digest of the conversation and the
 * conversation id is minted by the importer, so the honest way to find it is to
 * ask the hosting instance what chats it now has.
 */
async function waitForHostedChat(owner: PlayerOneInstance, deadlineMs: number): Promise<string> {
  const until = Date.now() + deadlineMs;
  let seen: string[] = [];
  let listed: string[] = [];
  while (Date.now() < until) {
    try {
      listed = sessionKeysOf(await owner.rpc<SessionsList>("sessions.list", { limit: 100 }));
      seen = listed.filter((key) => key.startsWith(`agent:${PROVISIONED_AGENT_ID}:a2a:`));
      if (seen[0]) {
        return seen[0];
      }
    } catch {
      // A full boot's skills-sync can take the socket out from under a call.
      // That is a retry, not an answer.
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(
    `a2a setup step "hosted chat" found none within ${deadlineMs}ms; saw ${JSON.stringify(seen)} ` +
      `among the ${listed.length} chats the host listed: ${JSON.stringify(listed.slice(0, 12))}`,
  );
}

/**
 * The opening message is in the hosted chat, its turn has answered, and the
 * importer holds no unfinished exchange: the conversation is open AND at rest.
 *
 * WHY THE CHAT BEING LISTED IS NOT ENOUGH. The host creates the chat at
 * admission (`a2a/conversation/admission.ts`), before the message is delivered,
 * and the session-input queue writes a message's row only when its turn starts.
 * So a listed chat says nothing about where the opening turn is, and this
 * fixture used to return on the listing alone. A scenario that snapshots the
 * hosted chat and then counts what arrived after its own send is only right if
 * the opening row is already in the snapshot and no opening run is left for its
 * message to be steered into. The file journey's first case, which snapshots
 * first thing, counted two peer rows where it sent one on CI (battery run
 * 35858590016, 2026-09-23); every road to that count found in the code needs
 * the opening exchange still in flight. On a quiet box it is at rest by the
 * time the chat is listed, so the wait costs nothing there. An opening turn
 * that starts late would also take the first step a scenario scripts for its
 * own message, since steps are consumed in arrival order per key.
 *
 * All three conditions, because each alone can hold early: the row exists
 * before its turn has answered, and the importer's task row may not exist yet
 * when the host already has the message.
 */
async function waitForOpeningAtRest(
  params: { owner: PlayerOneInstance; requester: PlayerOneInstance; hostedChatKey: string; opening: string },
  deadlineMs: number,
): Promise<void> {
  const until = Date.now() + deadlineMs;
  let rowAt = -1;
  let answered = false;
  let open = Number.NaN;
  let lastFailure = "nothing has been read yet";
  while (Date.now() < until) {
    try {
      const history = await params.owner.rpc<{ messages?: Array<{ role?: string }> }>("chat.history", {
        sessionKey: params.hostedChatKey,
        limit: 200,
      });
      const rows = history.messages ?? [];
      rowAt = rows.findIndex((row) => row.role === "user" && JSON.stringify(row).includes(params.opening));
      answered = rowAt >= 0 && rows.slice(rowAt + 1).some((row) => row.role === "assistant");
      open = unfinishedImporterExchanges(params);
      if (answered && open === 0) {
        return;
      }
      lastFailure = "the condition has not held yet";
    } catch (error) {
      // A dropped socket or a reader that met the gateway's write is a retry, not an answer.
      lastFailure = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(
    `a2a setup step "opening at rest" did not hold within ${deadlineMs}ms: ` +
      `opening row in the hosted chat: ${rowAt >= 0}; answered: ${answered}; ` +
      `importer's unfinished exchanges: ${open}; last: ${lastFailure}`,
  );
}

export async function startPairedConversation(options: {
  timeoutMs: number;
  names?: [string, string];
  /**
   * Put the recording proxy in front of the owner. OFF by default.
   *
   * A pairing does not survive it. The spoken code is derived from a transcript
   * both sides build independently and the signed profile binds the authority,
   * so terminating the connection at a third address is a thing this protocol
   * is built to notice: pairing through the proxy fails at `a2a.pair.approve`
   * with `invalid_code`, and pairing without it succeeds. That is measured,
   * with the control run both ways, and NOTHING here weakens anything to get
   * around it.
   *
   * So the wire is asserted where it is legitimate: on the RECEIVING instance,
   * which is where "what the peer actually received" lives anyway -- its hosted
   * chat's transcript, and its provider captures.
   */
  capture?: boolean;
  /**
   * Extra environment for the OWNER's process, beside what the fixture sets.
   *
   * For a scenario that needs the hosting instance started differently, which
   * cannot be done afterwards: the late-reply journey lowers the host's reply
   * watch deadline this way. The fixture's own variables win.
   */
  ownerEnv?: Record<string, string>;
  /**
   * The same for the REQUESTER's process.
   *
   * The file journey needs it: `isA2aTwoInstanceTestMode()` takes the test-only
   * variable as well as the harness provider, and an importer that offers or
   * accepts files on loopback has to be in that mode just as the host is.
   */
  requesterEnv?: Record<string, string>;
  /**
   * Put a recording proxy in front of the REQUESTER. OFF by default.
   *
   * The requester is told the proxy's URL is its public URL, so the origin it
   * gives the owner at pairing, and the one the owner then signs for and
   * fetches from, is the proxy's. That is how the restart journey counts the
   * file requests the owner makes. Unlike the owner's proxy above, this one is
   * not in the path of the share link: the requester is the side that pastes
   * it.
   */
  requesterBehindProxy?: boolean;
  /**
   * Make the pairing some other way than the Connections page's RPCs, for a
   * journey whose point is WHO pairs (`agent-tool-pairing.e2e.test.ts`). Handed
   * both instances and both harnesses once they are ready and responsive, and
   * returns what `pairInstances` does. The rest of the setup is unchanged.
   */
  pair?: (ready: {
    owner: PlayerOneInstance;
    requester: PlayerOneInstance;
    ownerHarness: HarnessProvider;
    requesterHarness: HarnessProvider;
  }) => Promise<PairedAgents>;
  /**
   * Extra config for the REQUESTER's first boot (`startPlayerOneInstance`'s `config`).
   * A fresh test home has no `main`: the agent every real install is seeded
   * with (`ops/deploy/1p.json`, `default: true`) exists here only through the
   * default-id fallback, and the default falls to whichever agent provisioning
   * lists first. A journey whose point is what the operator's own agent does
   * seeds it here.
   */
  requesterConfig?: PlayerOneInstanceOptions["config"];
}): Promise<PairedConversation> {
  const [ownerName, requesterName] = options.names ?? ["owner", "requester"];
  const capture = options.capture ?? false;
  // One provider per instance, never one per pair: two instances on the shared
  // default port share one scenario space and one capture store, and steps are
  // consumed in arrival order, so a suite reads as flaky rather than as wrong.
  const [ownerHarness, requesterHarness] = await Promise.all([reserveHarnessProvider(), reserveHarnessProvider()]);
  const [proxy, requesterProxy] = await Promise.all([startRecordingProxy(), startRecordingProxy()]);

  const [owner, requester] = await Promise.all([
    startPlayerOneInstance({
      name: ownerName,
      boot: "full",
      startTimeoutMs: options.timeoutMs,
      // The owner answers for the PROXY's origin, because that is the address
      // the share link carries and therefore the authority every signature
      // covers.
      env: ({ httpUrl }) => ({
        ...options.ownerEnv,
        PLAYER_ONE_GATEWAY_PUBLIC_URL: capture ? proxy.url : httpUrl,
        ...ownerHarness.env,
      }),
    }),
    startPlayerOneInstance({
      name: requesterName,
      boot: "full",
      startTimeoutMs: options.timeoutMs,
      ...(options.requesterConfig ? { config: options.requesterConfig } : {}),
      env: ({ httpUrl }) => ({
        ...options.requesterEnv,
        PLAYER_ONE_GATEWAY_PUBLIC_URL: options.requesterBehindProxy ? requesterProxy.url : httpUrl,
        ...requesterHarness.env,
      }),
    }),
  ]);
  proxy.setTarget(owner.httpUrl);
  requesterProxy.setTarget(requester.httpUrl);

  const describeHomes = (): string =>
    [owner, requester].map((instance) => `  ${instance.name}: ${instance.logPath}`).join("\n");

  const stop = async (options?: { keepHome?: boolean }): Promise<void> => {
    const keepHome = options?.keepHome ?? false;
    if (keepHome) {
      // Printed BEFORE the teardown, because a teardown that itself throws
      // still leaves the logs on disk and the path is the whole point.
      console.error(`a2a paired instances kept for diagnosis; gateway logs:\n${describeHomes()}`);
    }
    // The people's clients first: a socket still open when the gateway dies
    // takes the RST on a `ws` instance that has dropped its error handler,
    // which ends the whole test process.
    await stopPeople(owner, requester);
    await Promise.allSettled([
      owner.stop({ keepHome }),
      requester.stop({ keepHome }),
      proxy.stop(),
      requesterProxy.stop(),
    ]);
  };

  try {
    await Promise.all([
      waitForProvisionedAgent(owner, { agentId: PROVISIONED_AGENT_ID }),
      waitForProvisionedAgent(requester, { agentId: PROVISIONED_AGENT_ID }),
    ]);
    // READY IS NOT IDLE on a full boot, and the gap is minutes: skills-sync
    // blocks the event loop long after `/healthz` answers, and a turn sent into
    // that window queues behind it while the websocket dies of its own ping
    // timeout. Every long-lived client is taken after this.
    await Promise.all([waitForResponsiveInstance(owner), waitForResponsiveInstance(requester)]);
    // The hosted chat's opening turn runs before a model can be set on it, so it answers from the default route.
    await Promise.all([routeDefaultToHarness(owner), routeDefaultToHarness(requester)]);
    // The boot each instance just had, in the run's own log: how long a full boot takes between
    // two instances on one machine is a question this fixture is the only one placed to answer.
    for (const instance of [owner, requester]) {
      recordRunLine(`[instance ${instance.name}] boot summary:\n${newestBootSummary(instance) || "(none written)"}`);
    }

    const paired = options.pair
      ? await options.pair({ owner, requester, ownerHarness, requesterHarness })
      : await pairInstances({
          owner,
          requester,
          agentId: PROVISIONED_AGENT_ID,
          displayName: "Owner general",
        });
    const directChatKey = `agent:${paired.importedAgentId}:main`;

    // The first message a peer ever sends opens the hosted chat, which is what
    // lets a model be set on it: the key is derived from the conversation, so
    // it cannot be known before there is one.
    const opening = `opening-${randomUUID().slice(0, 8)}`;
    const ack = await requester.rpc<{ status?: string }>("chat.send", {
      sessionKey: directChatKey,
      message: `hello ${opening}`,
      idempotencyKey: `open-${opening}`,
    });
    if (ack.status !== "started") {
      throw new Error(`a2a setup step "opening message" answered ${String(ack.status)}`);
    }
    const hostedChatKey = await waitForHostedChat(owner, 5 * 60 * 1000);

    // Set on the SESSION, not the agent: `agents.update` writes the config and
    // the watcher answers a `plugins` change with a restart, which costs a full
    // boot in the middle of a suite (`dev-skills/testing-fixtures`).
    // `key`, not `sessionKey`: `sessions.patch` is one of the few methods that
    // spells it that way, and the schema refuses the other outright.
    const patched = await owner.rpc<Record<string, unknown>>("sessions.patch", {
      key: hostedChatKey,
      model: HARNESS_RESPONSES_MODEL,
    });
    // The reply carries the provider and the model as SEPARATE fields, so the
    // joined reference never appears in it as one string. Both halves, because
    // either one alone is a session pointed at something that cannot answer.
    const [harnessProvider, harnessModel] = HARNESS_RESPONSES_MODEL.split("/");
    const confirmed = JSON.stringify(patched);
    if (
      !harnessProvider ||
      !harnessModel ||
      !confirmed.includes(harnessProvider) ||
      !confirmed.includes(harnessModel)
    ) {
      throw new Error(`a2a setup step "host model" did not resolve ${HARNESS_RESPONSES_MODEL}: ${confirmed}`);
    }

    await waitForOpeningAtRest({ owner, requester, hostedChatKey, opening }, 5 * 60 * 1000);

    return {
      owner,
      requester,
      ownerHarness,
      requesterHarness,
      proxy,
      requesterProxy,
      paired,
      directChatKey,
      hostedChatKey,
      stop,
    };
  } catch (error) {
    // Say what crossed before tearing it down. A setup failure behind the proxy
    // is otherwise a bare refusal with no way to tell a mangled request from a
    // refused one, and the instances that could answer are about to be gone.
    const seen = proxy.requests
      .map((request) => `${request.method} ${request.path} (${request.body.length}B)`)
      .join("\n  ");
    // A setup that half-succeeded still leaves two full-boot gateways holding
    // ports and most of a gigabyte each. The homes stay: a setup step that
    // failed is exactly the case whose cause is only in an instance's log.
    const homes = describeHomes();
    await stop({ keepHome: true });
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n` +
        `proxy saw ${proxy.requests.length} requests${capture ? "" : " (capture off, so none is expected)"}:\n  ${seen}\n` +
        `gateway logs (homes kept):\n${homes}\n` +
        [owner, requester]
          .map((instance) => `--- ${instance.name}: its log's last A2A lines ---\n${a2aLogTail(instance)}`)
          .join("\n"),
      { cause: error },
    );
  }
}
