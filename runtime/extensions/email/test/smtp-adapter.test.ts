import { describe, expect, it, vi } from "vitest";
import { createNodemailerTransport, describeSmtpError } from "../src/outbound/smtp-adapter.js";
import type { ResolvedEmailAccount } from "../src/types.js";

// #130: a blocked 465 surfaced as a raw `connect ENETUNREACH <ip>:465` after
// OS-level timeouts. The transport now bounds its waits, retries the default
// wire settings once on 587/STARTTLS, and wraps failures in actionable,
// email-specific messages (#113).

function account(overrides: Partial<{ port: number; secure: boolean }> = {}): ResolvedEmailAccount {
  return {
    accountId: "default",
    address: "ops@example.com",
    outbound: {
      smtp: {
        host: "smtp.gmail.com",
        port: overrides.port ?? 465,
        secure: overrides.secure ?? true,
        user: "ops@example.com",
      },
    },
    inbound: undefined,
    resolvedSecrets: { outboundPass: "app-password" },
  } as unknown as ResolvedEmailAccount;
}

function connectError(code: string): Error {
  const err = new Error(`connect ${code} 64.233.184.109:465`);
  (err as { code?: string }).code = code;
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

describe("createNodemailerTransport fallback (#130)", () => {
  it("falls back to 587/STARTTLS when 465 is unreachable, and sticks with it", async () => {
    const primary = fakeTransporter({
      sendMail: vi.fn(async () => {
        throw connectError("ENETUNREACH");
      }),
    });
    const fallback = fakeTransporter({});
    const createTransport = vi.fn().mockReturnValueOnce(primary).mockReturnValueOnce(fallback);

    const transport = createNodemailerTransport(account(), { createTransport: createTransport as never });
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

  it("reports an actionable egress message when 587 is also unreachable", async () => {
    const failing = () =>
      fakeTransporter({
        sendMail: vi.fn(async () => {
          throw connectError("ENETUNREACH");
        }),
      });
    const createTransport = vi.fn(() => failing());

    const transport = createNodemailerTransport(account(), { createTransport: createTransport as never });
    await expect(transport.send(input)).rejects.toThrow(
      /Can't reach smtp\.gmail\.com:465 .* Port 587 \(STARTTLS\) was also unreachable/s,
    );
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
        throw connectError("ECONNREFUSED");
      }),
    });
    const createTransport = vi.fn().mockReturnValue(primary);

    const transport = createNodemailerTransport(account({ port: 2525, secure: false }), {
      createTransport: createTransport as never,
    });
    await expect(transport.send(input)).rejects.toThrow(/Can't reach smtp\.gmail\.com:2525/);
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
