import nodemailer, { type Transporter } from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";
import type { ResolvedEmailAccount } from "../types.js";

export type SmtpSendInput = {
  from: string;
  to: Array<{ address: string; name?: string }>;
  cc?: Array<{ address: string; name?: string }>;
  bcc?: Array<{ address: string; name?: string }>;
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
  attachments?: Array<{
    filename: string;
    contentType: string;
    content: Buffer | string;
  }>;
};

export type SmtpSendResult = {
  messageId: string;
  accepted: string[];
  rejected: string[];
  response: string;
};

export interface SmtpTransport {
  send(input: SmtpSendInput): Promise<SmtpSendResult>;
  probe(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Build a nodemailer-backed transport for a resolved account.
 * Kept as a plain factory so tests can substitute a mock via sendEmail().
 */
export function createNodemailerTransport(account: ResolvedEmailAccount): SmtpTransport {
  const transporter: Transporter<SMTPTransport.SentMessageInfo> = nodemailer.createTransport({
    host: account.outbound.smtp.host,
    port: account.outbound.smtp.port,
    secure: account.outbound.smtp.secure,
    auth: {
      user: account.outbound.smtp.user,
      pass: account.resolvedSecrets.outboundPass,
    },
  });

  return {
    async send(input) {
      const info = await transporter.sendMail({
        from: input.from,
        to: addressList(input.to),
        cc: input.cc ? addressList(input.cc) : undefined,
        bcc: input.bcc ? addressList(input.bcc) : undefined,
        subject: input.subject,
        text: input.text,
        html: input.html,
        headers: input.headers,
        attachments: input.attachments?.map((a) => ({
          filename: a.filename,
          contentType: a.contentType,
          content: a.content,
        })),
      });
      return {
        messageId: info.messageId ?? "",
        accepted: info.accepted.map(addrToString),
        rejected: info.rejected.map(addrToString),
        response: info.response ?? "",
      };
    },
    async probe() {
      await transporter.verify();
    },
    async close() {
      transporter.close();
    },
  };
}

function addressList(entries: Array<{ address: string; name?: string }>): string[] {
  return entries.map((e) => (e.name ? `${escapeName(e.name)} <${e.address}>` : e.address));
}

function escapeName(name: string): string {
  const needsQuotes = /[",.<>@;:\\()[\]]/.test(name);
  if (!needsQuotes) return name;
  return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function addrToString(addr: string | { address?: string }): string {
  if (typeof addr === "string") return addr;
  return addr.address ?? "";
}
