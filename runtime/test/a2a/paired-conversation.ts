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
import { startEasyInstance, waitForProvisionedAgent, type EasyInstance } from "./easy-instance.js";
import {
  HARNESS_RESPONSES_MODEL,
  putHarnessScenario,
  reserveHarnessProvider,
  waitForResponsiveInstance,
  type HarnessProvider,
} from "./harness-provider.js";
import { pairInstances, PROVISIONED_AGENT_ID, stopPeople, type PairedAgents } from "./pairing-steps.js";
import { startRecordingProxy, type RecordingProxy } from "./recording-proxy.js";

export type PairedConversation = {
  owner: EasyInstance;
  requester: EasyInstance;
  ownerHarness: HarnessProvider;
  requesterHarness: HarnessProvider;
  /** In front of the OWNER, so a test can assert on what actually crossed. */
  proxy: RecordingProxy;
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
 */
export async function scriptHostReply(
  paired: Pick<PairedConversation, "ownerHarness" | "hostedChatKey">,
  params: { text: string; closing?: string },
): Promise<void> {
  await putHarnessScenario({
    origin: paired.ownerHarness.origin,
    key: paired.hostedChatKey,
    steps: [
      {
        type: "tool_call",
        name: "teammate",
        arguments: { action: "send", sessionKey: paired.hostedChatKey, message: params.text },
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

type SessionRow = { key?: string; sessionKey?: string };
type SessionsList = { sessions?: SessionRow[]; items?: SessionRow[] };

export function sessionKeysOf(list: SessionsList): string[] {
  return [...(list.sessions ?? []), ...(list.items ?? [])]
    .map((row) => row.key ?? row.sessionKey)
    .filter((key): key is string => Boolean(key));
}

/** Every chat on this instance that a hosted A2A conversation opened. */
export async function hostedChatKeys(instance: EasyInstance): Promise<string[]> {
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
async function waitForHostedChat(owner: EasyInstance, deadlineMs: number): Promise<string> {
  const until = Date.now() + deadlineMs;
  let seen: string[] = [];
  while (Date.now() < until) {
    try {
      seen = await hostedChatKeys(owner);
      if (seen[0]) {
        return seen[0];
      }
    } catch {
      // A full boot's skills-sync can take the socket out from under a call.
      // That is a retry, not an answer.
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`a2a setup step "hosted chat" found none within ${deadlineMs}ms; saw ${JSON.stringify(seen)}`);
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
}): Promise<PairedConversation> {
  const [ownerName, requesterName] = options.names ?? ["owner", "requester"];
  const capture = options.capture ?? false;
  // One provider per instance, never one per pair: two instances on the shared
  // default port share one scenario space and one capture store, and steps are
  // consumed in arrival order, so a suite reads as flaky rather than as wrong.
  const [ownerHarness, requesterHarness] = await Promise.all([reserveHarnessProvider(), reserveHarnessProvider()]);
  const proxy = await startRecordingProxy();

  const [owner, requester] = await Promise.all([
    startEasyInstance({
      name: ownerName,
      boot: "full",
      startTimeoutMs: options.timeoutMs,
      // The owner answers for the PROXY's origin, because that is the address
      // the share link carries and therefore the authority every signature
      // covers.
      env: ({ httpUrl }) => ({
        ...options.ownerEnv,
        EASY_GATEWAY_PUBLIC_URL: capture ? proxy.url : httpUrl,
        ...ownerHarness.env,
      }),
    }),
    startEasyInstance({
      name: requesterName,
      boot: "full",
      startTimeoutMs: options.timeoutMs,
      env: ({ httpUrl }) => ({ ...options.requesterEnv, EASY_GATEWAY_PUBLIC_URL: httpUrl, ...requesterHarness.env }),
    }),
  ]);
  proxy.setTarget(owner.httpUrl);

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
    await Promise.allSettled([owner.stop({ keepHome }), requester.stop({ keepHome }), proxy.stop()]);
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

    const paired = await pairInstances({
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
    if (!harnessProvider || !harnessModel || !confirmed.includes(harnessProvider) || !confirmed.includes(harnessModel)) {
      throw new Error(`a2a setup step "host model" did not resolve ${HARNESS_RESPONSES_MODEL}: ${confirmed}`);
    }

    return {
      owner,
      requester,
      ownerHarness,
      requesterHarness,
      proxy,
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
        `gateway logs (homes kept):\n${homes}`,
      { cause: error },
    );
  }
}
