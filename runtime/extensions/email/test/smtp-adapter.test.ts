import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createNodemailerTransport, describeSmtpError } from "../src/outbound/smtp-adapter.js";
import type { ResolvedEmailAccount } from "../src/types.js";

// #130: a blocked 465 surfaced as a raw `connect ENETUNREACH <ip>:465` after
// OS-level timeouts. The transport bounds its waits, retries the default
// wire settings once on 587/STARTTLS, records every address-family connect
// attempt, and wraps failures in plain, email-specific messages (#113, T-1209).

function account(overrides: Partial<{ host: string; port: number; secure: boolean }> = {}): ResolvedEmailAccount {
  return {
    accountId: "default",
    address: "ops@example.com",
    outbound: {
      smtp: {
        host: overrides.host ?? "smtp.gmail.com",
        port: overrides.port ?? 465,
        secure: overrides.secure ?? true,
        user: "ops@example.com",
      },
    },
    inbound: undefined,
    resolvedSecrets: { outboundPass: "app-password" },
  } as unknown as ResolvedEmailAccount;
}

function connectError(code: string, address = "64.233.184.109", port = 465): Error {
  const err = new Error(`connect ${code} ${address}:${port}`);
  (err as { code?: string; address?: string; port?: number }).code = code;
  (err as { address?: string }).address = address;
  (err as { port?: number }).port = port;
  return err;
}

const sentInfo = {
  messageId: "<m1>",
  accepted: ["to@example.com"],
  rejected: [],
  response: "250 OK",
};

const input = {
  from: "ops@example.com",
  to: [{ address: "to@example.com" }],
  subject: "s",
  text: "t",
  html: "<p>t</p>",
  headers: {},
};

function fakeTransporter(behaviour: { sendMail?: ReturnType<typeof vi.fn>; verify?: ReturnType<typeof vi.fn> }) {
  return {
    sendMail: behaviour.sendMail ?? vi.fn(async () => sentInfo),
    verify: behaviour.verify ?? vi.fn(async () => true),
    close: vi.fn(),
  };
}

/** Minimal in-process IPv4 SMTP server (plain TCP, no real mail accounts) for real-nodemailer socket tests. */
async function startFakeSmtpServer(): Promise<{ port: number; received: string[]; close: () => Promise<void> }> {
  const received: string[] = [];
  const server = net.createServer((socket) => {
    socket.write("220 fake.smtp.local ESMTP ready\r\n");
    let inData = false;
    let buffer = "";
    let dataBuffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        if (inData) {
          const endIdx = buffer.indexOf("\r\n.\r\n");
          if (endIdx === -1) {
            dataBuffer += buffer;
            buffer = "";
            break;
          }
          dataBuffer += buffer.slice(0, endIdx);
          received.push(dataBuffer);
          dataBuffer = "";
          inData = false;
          buffer = buffer.slice(endIdx + 5);
          socket.write("250 2.0.0 OK queued\r\n");
          continue;
        }
        const lineEnd = buffer.indexOf("\r\n");
        if (lineEnd === -1) break;
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
          socket.write("250-fake.smtp.local\r\n250 AUTH PLAIN LOGIN\r\n");
        } else if (upper.startsWith("AUTH PLAIN")) {
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper.startsWith("MAIL FROM:") || upper.startsWith("RCPT TO:") || upper.startsWith("RSET")) {
          socket.write("250 OK\r\n");
        } else if (upper === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 Bye\r\n");
          socket.end();
        } else {
          socket.write("250 OK\r\n");
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as net.AddressInfo;
  return {
    port: addr.port,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("createNodemailerTransport fallback (#130)", () => {
  it("falls back to 587/STARTTLS when 465 is unreachable, and sticks with it", async () => {
    const primary = fakeTransporter({
      sendMail: vi.fn(async () => {
        throw connectError("ENETUNREACH");
      }),
    });
    const fallback = fakeTransporter({});
    const createTransport = vi.fn().mockReturnValueOnce(primary).mockReturnValueOnce(fallback);

    const transport = createNodemailerTransport(account(), {
      createTransport: createTransport as never,
      hosted: false,
    });
    const result = await transport.send(input);

    expect(result.messageId).toBe("<m1>");
    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(createTransport.mock.calls[1]![0]).toMatchObject({ port: 587, secure: false, requireTLS: true });
    // Primary transport is closed once the fallback wins.
    expect(primary.close).toHaveBeenCalled();

    // A second send goes straight to the fallback transport -- no new transports.
    await transport.send(input);
    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(fallback.sendMail).toHaveBeenCalledTimes(2);
  });

  it("reports per-family and per-port detail when 465 and 587 are both unreachable on self-hosted", async () => {
    const primary = fakeTransporter({
      sendMail: vi.fn(async () => {
        throw connectError("ENETUNREACH", "64.233.184.109", 465);
      }),
    });
    const fallback = fakeTransporter({
      sendMail: vi.fn(async () => {
        throw connectError("ENETUNREACH", "64.233.184.109", 587);
      }),
    });
    const createTransport = vi.fn().mockReturnValueOnce(primary).mockReturnValueOnce(fallback);

    const transport = createNodemailerTransport(account(), {
      createTransport: createTransport as never,
      hosted: false,
    });
    let thrown: unknown;
    try {
      await transport.send(input);
    } catch (err) {
      thrown = err;
    }
    const msg = (thrown as Error).message;
    expect(msg).toContain("IPv4: network unreachable (smtp.gmail.com:465, 587).");
    expect(msg).toContain("Attempts: IPv4 smtp.gmail.com:465 (64.233.184.109) network unreachable (ENETUNREACH)");
    expect(msg).toContain("IPv4 smtp.gmail.com:587 (64.233.184.109) network unreachable (ENETUNREACH)");
    expect(msg).not.toMatch(/blocked/i);
    expect(createTransport).toHaveBeenCalledTimes(2);
  });

  it("does not fall back on authentication failures", async () => {
    const authErr = new Error("Invalid login: 535-5.7.8 Username and Password not accepted");
    (authErr as { code?: string }).code = "EAUTH";
    const primary = fakeTransporter({
      sendMail: vi.fn(async () => {
        throw authErr;
      }),
    });
    const createTransport = vi.fn().mockReturnValue(primary);

    const transport = createNodemailerTransport(account(), { createTransport: createTransport as never });
    await expect(transport.send(input)).rejects.toThrow(/SMTP authentication failed .* app password/s);
    expect(createTransport).toHaveBeenCalledTimes(1);
  });

  it("does not fall back when the operator configured a non-default port", async () => {
    const primary = fakeTransporter({
      sendMail: vi.fn(async () => {
        throw connectError("ECONNREFUSED", "64.233.184.109", 2525);
      }),
    });
    const createTransport = vi.fn().mockReturnValue(primary);

    const transport = createNodemailerTransport(account({ port: 2525, secure: false }), {
      createTransport: createTransport as never,
      hosted: false,
    });
    await expect(transport.send(input)).rejects.toThrow(/IPv4: connection to smtp\.gmail\.com:2525 refused\./);
    expect(createTransport).toHaveBeenCalledTimes(1);
  });

  it("bounds connection waits on the transport options", () => {
    const createTransport = vi.fn().mockReturnValue(fakeTransporter({}));
    createNodemailerTransport(account(), { createTransport: createTransport as never });
    expect(createTransport.mock.calls[0]![0]).toMatchObject({
      connectionTimeout: expect.any(Number),
      greetingTimeout: expect.any(Number),
      socketTimeout: expect.any(Number),
    });
  });
});

describe("per-family connect attempts and plain errors (T-1209)", () => {
  it("sends over IPv4 via real nodemailer when the resolver returns an unreachable IPv6 first", async () => {
    const server = await startFakeSmtpServer();
    try {
      const attemptedFamilies: number[] = [];
      const transport = createNodemailerTransport(
        account({ host: "smtp.test.invalid", port: server.port, secure: false }),
        {
          lookup: async () => [
            { address: "2001:db8::1", family: 6 },
            { address: "127.0.0.1", family: 4 },
          ],
          connectSocket: async ({ host, port, family }) => {
            attemptedFamilies.push(family);
            if (family === 6) {
              throw connectError("ENETUNREACH", host, port);
            }
            return await new Promise<net.Socket>((resolve, reject) => {
              const socket = net.createConnection({ host, port, family: 4 });
              socket.once("connect", () => resolve(socket));
              socket.once("error", reject);
            });
          },
          hosted: false,
        },
      );

      const result = await transport.send(input);
      expect(attemptedFamilies).toEqual([6, 4]);
      expect(result.accepted).toContain("to@example.com");
      expect(server.received).toHaveLength(1);
      await transport.close();
    } finally {
      await server.close();
    }
  });

  it("on self-hosted, distinguishes IPv6 unreachable from IPv4 timeout per port and keeps raw attempts beneath", async () => {
    let clock = 1_000;
    const transport = createNodemailerTransport(account({ host: "smtp.gmail.com", port: 465, secure: true }), {
      lookup: async () => [
        { address: "2607:f8b0:4004:c23::6c", family: 6 },
        { address: "142.250.27.108", family: 4 },
      ],
      connectSocket: async ({ host, port, family }) => {
        if (family === 6) {
          clock += 5;
          throw connectError("ENETUNREACH", host, port);
        }
        clock += 20_000;
        throw connectError("ETIMEDOUT", host, port);
      },
      now: () => clock,
      hosted: false,
    });

    let thrown: unknown;
    try {
      await transport.send(input);
    } catch (err) {
      thrown = err;
    }

    const msg = (thrown as Error).message;
    const [headline, details] = msg.split("\n");
    expect(headline).toBe(
      "Email (SMTP) send failed: IPv6: network unreachable (smtp.gmail.com:465, 587); IPv4: connection to smtp.gmail.com:465, 587 timed out after 20s (outbound SMTP may be blocked by your network).",
    );
    expect(headline).not.toContain("The mail ports are blocked on this hosting");
    expect(details).toContain("Attempts:");
    expect(details).toContain("IPv6 smtp.gmail.com:465 (2607:f8b0:4004:c23::6c) network unreachable (ENETUNREACH)");
    expect(details).toContain("IPv4 smtp.gmail.com:465 (142.250.27.108) timed out after 20s (ETIMEDOUT)");
    expect(details).toContain("IPv6 smtp.gmail.com:587 (2607:f8b0:4004:c23::6c) network unreachable (ENETUNREACH)");
    expect(details).toContain("IPv4 smtp.gmail.com:587 (142.250.27.108) timed out after 20s (ETIMEDOUT)");
    await transport.close();
  });

  it("on hosted installs, states plainly that mail ports are blocked and keeps raw per-attempt detail beneath", async () => {
    let clock = 5_000;
    const transport = createNodemailerTransport(account({ host: "smtp.gmail.com", port: 465, secure: true }), {
      lookup: async () => [
        { address: "2607:f8b0:4004:c23::6c", family: 6 },
        { address: "142.250.27.108", family: 4 },
      ],
      connectSocket: async ({ host, port, family }) => {
        if (family === 6) {
          clock += 2;
          throw connectError("ENETUNREACH", host, port);
        }
        clock += 20_000;
        throw connectError("ETIMEDOUT", host, port);
      },
      now: () => clock,
      hosted: true,
    });

    let thrown: unknown;
    try {
      await transport.send(input);
    } catch (err) {
      thrown = err;
    }

    const msg = (thrown as Error).message;
    const [headline, details] = msg.split("\n");
    expect(headline).toBe(
      "Email (SMTP) send failed: The mail ports are blocked on this hosting; use Google sign-in instead.",
    );
    expect(details).toContain("Attempts:");
    expect(details).toContain("IPv6 smtp.gmail.com:465 (2607:f8b0:4004:c23::6c) network unreachable (ENETUNREACH)");
    expect(details).toContain("IPv4 smtp.gmail.com:465 (142.250.27.108) timed out after 20s (ETIMEDOUT)");
    expect(details).toContain("IPv6 smtp.gmail.com:587 (2607:f8b0:4004:c23::6c) network unreachable (ENETUNREACH)");
    expect(details).toContain("IPv4 smtp.gmail.com:587 (142.250.27.108) timed out after 20s (ETIMEDOUT)");
    await transport.close();
  });

  it("detects hosted installs from the control-plane env vars and omits the hosted line when unset", () => {
    const prevUrl = process.env.PLAYER_ONE_ADMIN_API_URL;
    const prevToken = process.env.PLAYER_ONE_ADMIN_INSTANCE_TOKEN;
    const prevLegacyUrl = process.env.Sidecar__AdminApiUrl;
    const prevLegacyToken = process.env.Sidecar__InstanceToken;
    const err = connectError("ETIMEDOUT", "142.250.27.108", 587);
    const ctx = { host: "smtp.gmail.com", port: 587, user: "ops@example.com" };
    try {
      process.env.PLAYER_ONE_ADMIN_API_URL = "https://admin.example.test";
      process.env.PLAYER_ONE_ADMIN_INSTANCE_TOKEN = "inst-token-fixture"; // secret-scan-ok: test fixture
      delete process.env.Sidecar__AdminApiUrl;
      delete process.env.Sidecar__InstanceToken;

      const hostedMsg = describeSmtpError(err, ctx).message;
      expect(hostedMsg).toContain("The mail ports are blocked on this hosting; use Google sign-in instead.");
      expect(hostedMsg).toContain("Attempts: IPv4 smtp.gmail.com:587 (142.250.27.108) timed out (ETIMEDOUT)");

      delete process.env.PLAYER_ONE_ADMIN_API_URL;
      delete process.env.PLAYER_ONE_ADMIN_INSTANCE_TOKEN;

      const selfHostedMsg = describeSmtpError(err, ctx).message;
      expect(selfHostedMsg).not.toContain("The mail ports are blocked on this hosting");
      expect(selfHostedMsg).toContain(
        "IPv4: connection to smtp.gmail.com:587 timed out (outbound SMTP may be blocked by your network).",
      );
    } finally {
      if (prevUrl === undefined) delete process.env.PLAYER_ONE_ADMIN_API_URL;
      else process.env.PLAYER_ONE_ADMIN_API_URL = prevUrl;
      if (prevToken === undefined) delete process.env.PLAYER_ONE_ADMIN_INSTANCE_TOKEN;
      else process.env.PLAYER_ONE_ADMIN_INSTANCE_TOKEN = prevToken;
      if (prevLegacyUrl === undefined) delete process.env.Sidecar__AdminApiUrl;
      else process.env.Sidecar__AdminApiUrl = prevLegacyUrl;
      if (prevLegacyToken === undefined) delete process.env.Sidecar__InstanceToken;
      else process.env.Sidecar__InstanceToken = prevLegacyToken;
    }
  });

  it("does not blame blocked hosting ports on ECONNREFUSED or post-connect greeting timeouts", () => {
    const refused = connectError("ECONNREFUSED", "142.250.27.108", 2525);
    const refusedMsg = describeSmtpError(refused, {
      host: "smtp.gmail.com",
      port: 2525,
      user: "ops@example.com",
      hosted: true,
    }).message;
    expect(refusedMsg).toContain("IPv4: connection to smtp.gmail.com:2525 refused.");
    expect(refusedMsg).not.toMatch(/blocked/i);

    const greetingTimeout = Object.assign(new Error("Greeting never received"), { code: "ETIMEDOUT" });
    const greetingMsg = describeSmtpError(greetingTimeout, {
      host: "smtp.gmail.com",
      port: 587,
      user: "ops@example.com",
      hosted: true,
    }).message;
    expect(greetingMsg).toContain("SMTP greeting from smtp.gmail.com:587 timed out.");
    expect(greetingMsg).not.toMatch(/blocked/i);
  });

  it("distinguishes unreachable routes from timeouts on self-hosted without saying ports are blocked", () => {
    const ipv6Unreach = connectError("ENETUNREACH", "2607:f8b0:4004:c23::6c", 465);
    const msg = describeSmtpError(ipv6Unreach, {
      host: "smtp.gmail.com",
      port: 465,
      user: "ops@example.com",
      hosted: false,
    }).message;
    expect(msg).toContain("IPv6: network unreachable (smtp.gmail.com:465).");
    expect(msg).not.toMatch(/blocked/i);
  });

  it("classifies DNS ENOTFOUND from the resolver without retrying port 587", async () => {
    const lookup = vi.fn(async () => {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND no-such-smtp.invalid"), { code: "ENOTFOUND" });
    });
    const transport = createNodemailerTransport(account({ host: "no-such-smtp.invalid", port: 465, secure: true }), {
      lookup,
      hosted: false,
    });

    await expect(transport.send(input)).rejects.toThrow(/DNS lookup failed for no-such-smtp\.invalid/);
    expect(lookup).toHaveBeenCalledTimes(1);
    await transport.close();
  });
});

describe("describeSmtpError classification (#113)", () => {
  const ctx = { host: "mail.example.com", port: 465, user: "ops@example.com" };

  it("classifies DNS failures", () => {
    const err = new Error("getaddrinfo ENOTFOUND mail.example.com");
    (err as { code?: string }).code = "ENOTFOUND";
    expect(describeSmtpError(err, ctx).message).toMatch(/DNS lookup failed for mail\.example\.com/);
  });

  it("classifies TLS certificate failures", () => {
    const err = new Error("self signed certificate in certificate chain");
    (err as { code?: string }).code = "ESOCKET";
    expect(describeSmtpError(err, ctx).message).toMatch(/TLS negotiation .* failed/);
  });

  it("always prefixes with the email subsystem so it cannot be confused with browser errors", () => {
    expect(describeSmtpError(new Error("boom"), ctx).message).toMatch(/^Email \(SMTP\) send failed:/);
  });
});

describe("createNodemailerTransport with an oauth2 account (#723)", () => {
  function oauthAccount(): ResolvedEmailAccount {
    return {
      ...account({ port: 587, secure: false }),
      address: "ian@example.com",
      auth: {
        mode: "oauth2",
        provider: "microsoft-365",
        connectionRef: { source: "connection", provider: "player-one", adapter: "microsoft-365", id: "itm_m365" },
      },
      resolvedSecrets: { inboundPass: "", outboundPass: "" },
    };
  }

  type OAuth2Auth = {
    type: string;
    user: string;
    pass?: string;
    provisionCallback: (
      user: string,
      renew: boolean,
      cb: (err: Error | null, token: string, expires: number) => void,
    ) => void;
  };

  function provision(auth: OAuth2Auth, renew: boolean): Promise<{ token: string; expires: number }> {
    return new Promise((resolve, reject) => {
      auth.provisionCallback("ops@example.com", renew, (err, token, expires) => {
        if (err) reject(err);
        else resolve({ token, expires });
      });
    });
  }

  it("hands nodemailer XOAUTH2 with a provision callback instead of a password", async () => {
    const createTransport = vi.fn().mockReturnValue(fakeTransporter({}));
    const accessToken = vi.fn(async () => ({ accessToken: "tok-1", expiresAt: Date.now() + 3_600_000 })); // secret-scan-ok: fixture
    createNodemailerTransport(oauthAccount(), { createTransport: createTransport as never, accessToken });

    const auth = createTransport.mock.calls[0]![0].auth as OAuth2Auth;
    expect(auth).toMatchObject({ type: "OAuth2", user: "ops@example.com" });
    expect(auth).not.toHaveProperty("pass");

    const first = await provision(auth, false);
    expect(first.token).toBe("tok-1");
    expect(first.expires).toBeGreaterThan(3_500);
    expect(first.expires).toBeLessThanOrEqual(3_600);
    expect(accessToken).toHaveBeenLastCalledWith({ renew: false });

    // nodemailer renews after the server refuses the token it had.
    await provision(auth, true);
    expect(accessToken).toHaveBeenLastCalledWith({ renew: true });
  });

  it("surfaces a token failure to nodemailer as an error, and no provider as a clear error", async () => {
    const createTransport = vi.fn().mockReturnValue(fakeTransporter({}));
    createNodemailerTransport(oauthAccount(), {
      createTransport: createTransport as never,
      accessToken: async () => {
        throw new Error("connection needs to be reconnected");
      },
    });
    await expect(provision(createTransport.mock.calls[0]![0].auth as OAuth2Auth, false)).rejects.toThrow(
      "needs to be reconnected",
    );

    createNodemailerTransport(oauthAccount(), { createTransport: createTransport as never });
    await expect(provision(createTransport.mock.calls[1]![0].auth as OAuth2Auth, false)).rejects.toThrow(
      "no sign-in token source",
    );
  });

  it("describes an SMTP AUTH refusal in terms of the mailbox connection, not an app password", async () => {
    const authErr = Object.assign(new Error("535 5.7.3 Authentication unsuccessful"), { code: "EAUTH" });
    const primary = fakeTransporter({
      sendMail: vi.fn(async () => {
        throw authErr;
      }),
    });
    const createTransport = vi.fn().mockReturnValue(primary);
    const transport = createNodemailerTransport(oauthAccount(), {
      createTransport: createTransport as never,
      accessToken: async () => ({ accessToken: "tok", expiresAt: Date.now() + 1_000 }), // secret-scan-ok: fixture
    });
    await expect(transport.send(input)).rejects.toThrow(
      /SMTP sign-in with the mailbox connection was refused .* Authenticated SMTP \(SMTP AUTH\)/s,
    );
    await expect(transport.send(input)).rejects.toThrow(expect.not.stringContaining("app password"));
    expect(createTransport).toHaveBeenCalledTimes(1);
  });
});
