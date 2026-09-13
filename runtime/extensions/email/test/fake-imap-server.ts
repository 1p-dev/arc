// A tiny IMAP server, just real enough to drive imapflow.
//
// The monitor's other suites stub the whole client, which is right for the
// fetch/cursor/backoff logic but cannot reproduce anything that lives in
// imapflow itself: IDLE, the DONE round trip, and the socket timer that
// breaks IDLE when nothing has crossed the wire for a while. #673 lived
// entirely in that gap, so it needs a server on a real socket.
//
// It speaks the subset imapflow asks for on connect (CAPABILITY, LOGIN,
// LIST for the namespace fallback, SELECT, IDLE, UID FETCH, NOOP, LOGOUT)
// and answers anything else with a bare OK. Plaintext only; the monitor
// connects with secure:false.
//
// `idleCloseAfterMs` is the point of the fixture: a connection that sends
// the server nothing for that long is dropped, exactly the way a provider
// (or a middlebox) reaps a stale IDLE. Any byte from the client resets it,
// so a client that re-issues IDLE inside the window keeps its connection.

import net from "node:net";

export type FakeImapServerOptions = {
  /**
   * Drop a connection that has sent nothing for this long. 0 (the default)
   * never drops. The timer is armed once the mailbox is selected, so the
   * login handshake cannot trip it, and any byte from the client resets it.
   */
  idleCloseAfterMs?: number;
  user?: string;
  pass?: string;
  /** UIDVALIDITY reported by SELECT. */
  uidValidity?: number;
  /**
   * Advertise AUTH=XOAUTH2 and accept exactly one bearer token for one user,
   * the way Exchange Online does for a modern-auth mailbox. The SASL initial
   * response is decoded and compared byte for byte with the RFC form
   * `user=<u>\x01auth=Bearer <token>\x01\x01`; anything else is refused with
   * AUTHENTICATIONFAILED. LOGIN stays available unless `loginDisabled`.
   */
  xoauth2?: { user: string; accessToken: string };
  /** Refuse LOGIN outright (a tenant with basic authentication switched off). */
  loginDisabled?: boolean;
  /**
   * Receive this command and never answer it, leaving the client parked
   * mid-handshake. A real server does this whenever it is slow, wedged or
   * behind a stalled middlebox, and it is the only way to say "the handshake
   * is in flight NOW" without racing the client. The command is still logged.
   */
  stallOnCommand?: string;
};

type StoredMessage = { uid: number; raw: string; internalDate: Date };

type Conn = {
  socket: net.Socket;
  buffer: string;
  selected: boolean;
  idling: boolean;
  idleTag: string | null;
  reaper: NodeJS.Timeout | null;
};

const CRLF = "\r\n";

export class FakeImapServer {
  private server: net.Server | null = null;
  private conns = new Set<Conn>();
  private messages: StoredMessage[] = [];
  private uidNext = 1;

  /** Every connection this server has accepted, oldest first. */
  connectionsAccepted = 0;
  /** Connections the idle reaper dropped. */
  idleClosures = 0;
  /** Sessions ended by `endSelectedSessions`. */
  sessionClosures = 0;
  /** Commands received, in order, uppercased verb only. Handy in assertions. */
  commandLog: string[] = [];
  /** Every decoded XOAUTH2 initial response, accepted or not. */
  xoauth2Attempts: string[] = [];

  constructor(private readonly options: FakeImapServerOptions = {}) {}

  async listen(): Promise<{ host: string; port: number }> {
    const server = net.createServer((socket) => this.onConnection(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("fake imap server: no address");
    return { host: "127.0.0.1", port: addr.port };
  }

  /**
   * Add a message and push an EXISTS to every connection watching the
   * mailbox, the way a server announces an arrival during IDLE.
   */
  append(raw: string, internalDate: Date = new Date()): number {
    const uid = this.uidNext++;
    this.messages.push({ uid, raw, internalDate });
    for (const conn of this.conns) {
      if (!conn.selected) continue;
      this.write(conn, `* ${this.messages.length} EXISTS`);
    }
    return uid;
  }

  /**
   * End every watched session the way a provider does when a connection has
   * simply reached its age: destroy it, no BYE, whatever the client has been
   * sending. Gmail does this at around thirty minutes and no keep-alive
   * pre-empts it. Driven from the test rather than a timer, so a test can say
   * exactly when a session ends and never depend on the box being quick.
   */
  endSelectedSessions(): number {
    let ended = 0;
    for (const conn of [...this.conns]) {
      if (!conn.selected) continue;
      this.sessionClosures += 1;
      ended += 1;
      this.clearTimers(conn);
      this.conns.delete(conn);
      conn.socket.destroy();
    }
    return ended;
  }

  /** IDLE commands seen across all connections, i.e. keep-alive round trips. */
  get idleCommands(): number {
    return this.commandLog.filter((command) => command === "IDLE").length;
  }

  /** How many client connections are open right now. */
  get openConnections(): number {
    return this.conns.size;
  }

  async close(): Promise<void> {
    for (const conn of this.conns) {
      this.clearTimers(conn);
      conn.socket.destroy();
    }
    this.conns.clear();
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // ------------------------------------------------------------- internals

  private onConnection(socket: net.Socket): void {
    this.connectionsAccepted += 1;
    const conn: Conn = {
      socket,
      buffer: "",
      selected: false,
      idling: false,
      idleTag: null,
      reaper: null,
    };
    this.conns.add(conn);
    socket.setNoDelay(true);
    socket.on("data", (chunk) => {
      this.armReaper(conn);
      conn.buffer += chunk.toString("binary");
      this.drain(conn);
    });
    const drop = () => {
      this.clearTimers(conn);
      this.conns.delete(conn);
    };
    socket.on("close", drop);
    socket.on("error", drop);
    this.write(conn, `* OK [CAPABILITY ${this.capabilities()}] fake-imap ready`);
  }

  private capabilities(): string {
    const caps = ["IMAP4rev1", "IDLE"];
    if (this.options.xoauth2) caps.push("AUTH=XOAUTH2", "SASL-IR");
    if (this.options.loginDisabled) caps.push("LOGINDISABLED");
    return caps.join(" ");
  }

  /**
   * (Re)start the inactivity timer. Called on every byte from the client,
   * so a NOOP or a re-issued IDLE keeps the connection alive; silence for
   * the whole window destroys the socket without a BYE, which is what a
   * reaped connection looks like to the client.
   */
  private armReaper(conn: Conn): void {
    const after = this.options.idleCloseAfterMs ?? 0;
    if (conn.reaper) clearTimeout(conn.reaper);
    if (after <= 0 || !conn.selected) return;
    conn.reaper = setTimeout(() => {
      this.idleClosures += 1;
      this.conns.delete(conn);
      conn.socket.destroy();
    }, after);
    conn.reaper.unref?.();
  }

  private clearTimers(conn: Conn): void {
    if (conn.reaper) clearTimeout(conn.reaper);
    conn.reaper = null;
  }

  private write(conn: Conn, line: string): void {
    if (conn.socket.destroyed) return;
    conn.socket.write(line + CRLF, "binary");
  }

  private drain(conn: Conn): void {
    for (;;) {
      const idx = conn.buffer.indexOf(CRLF);
      if (idx < 0) return;
      const line = conn.buffer.slice(0, idx);
      conn.buffer = conn.buffer.slice(idx + CRLF.length);
      this.handleLine(conn, line);
    }
  }

  private handleLine(conn: Conn, line: string): void {
    if (conn.idling) {
      if (/^DONE\s*$/i.test(line)) {
        const tag = conn.idleTag ?? "*";
        conn.idling = false;
        conn.idleTag = null;
        this.write(conn, `${tag} OK IDLE terminated`);
      }
      return;
    }

    const match = line.match(/^(\S+)\s+([A-Za-z.]+)(?:\s+([\s\S]*))?$/);
    if (!match) return;
    const [, tag, rawVerb, rest = ""] = match;
    const verb = rawVerb.toUpperCase();
    this.commandLog.push(verb);

    if (this.options.stallOnCommand && verb === this.options.stallOnCommand.toUpperCase()) {
      return;
    }

    switch (verb) {
      case "CAPABILITY":
        this.write(conn, `* CAPABILITY ${this.capabilities()}`);
        this.write(conn, `${tag} OK CAPABILITY completed`);
        return;
      case "LOGIN": {
        if (this.options.loginDisabled) {
          this.write(conn, `${tag} NO [AUTHENTICATIONFAILED] LOGIN is disabled for this mailbox`);
          return;
        }
        const args = rest.match(/"?([^"\s]+)"?\s+"?([^"\s]+)"?/);
        const user = this.options.user;
        const pass = this.options.pass;
        const ok = !user || !pass || (args?.[1] === user && args?.[2] === pass);
        this.write(conn, ok ? `${tag} OK LOGIN completed` : `${tag} NO [AUTHENTICATIONFAILED] bad credentials`);
        return;
      }
      case "AUTHENTICATE": {
        const args = rest.match(/^(\S+)(?:\s+(\S+))?/);
        const expected = this.options.xoauth2;
        if (!expected || args?.[1]?.toUpperCase() !== "XOAUTH2" || !args[2]) {
          this.write(conn, `${tag} NO [AUTHENTICATIONFAILED] unsupported mechanism`);
          return;
        }
        const initialResponse = Buffer.from(args[2], "base64").toString("utf8");
        this.xoauth2Attempts.push(initialResponse);
        const wanted = `user=${expected.user}\x01auth=Bearer ${expected.accessToken}\x01\x01`;
        this.write(
          conn,
          initialResponse === wanted
            ? `${tag} OK AUTHENTICATE completed`
            : `${tag} NO [AUTHENTICATIONFAILED] AUTHENTICATE failed`,
        );
        return;
      }
      case "LIST":
        // NAMESPACE fallback: imapflow asks for LIST "" "" to learn the delimiter.
        this.write(conn, '* LIST (\\Noselect) "/" ""');
        this.write(conn, `${tag} OK LIST completed`);
        return;
      case "SELECT":
      case "EXAMINE": {
        conn.selected = true;
        this.write(conn, `* ${this.messages.length} EXISTS`);
        this.write(conn, "* 0 RECENT");
        this.write(conn, "* FLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft)");
        this.write(conn, "* OK [PERMANENTFLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft)] Limited");
        this.write(conn, `* OK [UIDVALIDITY ${this.options.uidValidity ?? 1_000_001}] UIDs valid`);
        this.write(conn, `* OK [UIDNEXT ${this.uidNext}] Predicted next UID`);
        this.write(conn, `${tag} OK [READ-WRITE] SELECT completed`);
        this.armReaper(conn);
        return;
      }
      case "IDLE":
        conn.idling = true;
        conn.idleTag = tag;
        this.write(conn, "+ idling");
        return;
      case "NOOP":
        this.write(conn, `${tag} OK NOOP completed`);
        return;
      case "UID":
        this.handleUid(conn, tag, rest);
        return;
      case "LOGOUT":
        this.write(conn, "* BYE logging out");
        this.write(conn, `${tag} OK LOGOUT completed`);
        conn.socket.end();
        return;
      default:
        this.write(conn, `${tag} OK ${verb} completed`);
    }
  }

  private handleUid(conn: Conn, tag: string, rest: string): void {
    const fetch = rest.match(/^FETCH\s+(\S+)/i);
    if (!fetch) {
      this.write(conn, `${tag} OK UID completed`);
      return;
    }
    const range = fetch[1];
    const bounds = range.match(/^(\d+):(\*|\d+)$/);
    const from = bounds ? Number(bounds[1]) : 1;
    const to = bounds && bounds[2] !== "*" ? Number(bounds[2]) : Number.MAX_SAFE_INTEGER;
    this.messages.forEach((msg, index) => {
      if (msg.uid < from || msg.uid > to) return;
      const body = msg.raw.replace(/\r?\n/g, CRLF);
      const literal = `{${Buffer.byteLength(body, "binary")}}`;
      this.write(
        conn,
        `* ${index + 1} FETCH (UID ${msg.uid} INTERNALDATE "${imapDate(msg.internalDate)}" ` +
          `ENVELOPE (NIL "fixture" NIL NIL NIL NIL NIL NIL NIL NIL) BODY[] ${literal}`,
      );
      conn.socket.write(body, "binary");
      this.write(conn, ")");
    });
    this.write(conn, `${tag} OK UID FETCH completed`);
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function imapDate(date: Date): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return (
    `${pad(date.getUTCDate())}-${MONTHS[date.getUTCMonth()]}-${date.getUTCFullYear()} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`
  );
}
