/**
 * What one coding harness may cost this instance through `/mcp`, in one place
 * (private-repo/1p/plans/easy-mcp/PLAN.md, "Load and overhead").
 *
 * Every number the endpoint and its tools enforce is here and nowhere else,
 * pinned by `budget.test.ts`, so a change to any of them is a change to this
 * file that a reviewer sees as one.
 *
 * Two counters, two subjects. A FAILED authentication is counted per address,
 * because an unknown key costs a stranger nothing to mint. A CALL is counted
 * per key (`{ identity: keyId }`), because the key is who is spending. Neither
 * exempts loopback: an instance behind a reverse proxy sees every caller as
 * loopback, the same reason `a2a/http/peer-rate-limit.ts` turns it off.
 */
export const MCP_BUDGET = {
  /** The largest request body the endpoint reads; above it the answer is 413. */
  maxBodyBytes: 1024 * 1024,

  /** Failed authentications one address may make in a window, then it waits out the lockout. */
  failedAuthPerAddress: 10,
  failedAuthWindowMs: 60_000,
  failedAuthLockoutMs: 60_000,

  /** Requests one key may make in a window: every POST, tool call or not. */
  requestsPerKey: 120,
  requestWindowMs: 60_000,

  /**
   * Tighter caps per key for the tools that spend something shared: a chat
   * message starts a model turn, a notification takes the operator's
   * attention, and a memory search spends the Fold embedding quota. Keyed by
   * tool name, counted in the same window. A harness session Player One
   * started is counted by its session key (`manager_respond`, which starts a
   * turn in its starter's chat, and `teammate`, or `teammate_send` in its
   * place, which starts one in another session's).
   */
  toolCallsPerKey: {
    chat_start: 20,
    chat_send: 20,
    notify_operator: 10,
    memory_search: 30,
    manager_respond: 10,
    teammate_send: 20,
    // A harness searches before each step; each ranked search spends the embedding quota and a ranker call.
    context_search: 30,
    // The agent tools a harness session is served by policy (`tools/session-agent-tools.ts`)
    // that spend something shared: `teammate` starts and messages sessions (a turn each),
    // `operator_notify` takes the operator's attention, `oc_vault` writes key files and asks for approvals.
    teammate: 20,
    operator_notify: 10,
    oc_vault: 20,
    // A harness agent's own MCP servers: an add may raise a card for the operator.
    mcp_servers: 10,
  } as Readonly<Record<string, number>>,

  /**
   * `manager_respond` calls one starter may receive in a window, from every
   * harness session it started together: each starts a turn in its chat.
   */
  managerRespondPerStarter: 20,

  /** Chats one `chats_list` page returns. */
  chatsListRows: 50,
  /** Transcript rows one `chat_read` page asks for, and the bytes it may carry. */
  chatReadRows: 100,
  chatReadMaxBytes: 64 * 1024,
  /** Decisions one `decisions_list` page returns. */
  decisionsListRows: 50,
  /** Messages one `inbox` read returns, and the bytes of text it may carry. */
  inboxRows: 50,
  inboxMaxBytes: 64 * 1024,
  /** Characters of any one text a harness reads (a message, a question, a description) before it is cut, and says so. */
  textChars: 4_000,
} as const;
