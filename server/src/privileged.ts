// Privileged (host-capable) handlers: SMTP email delivery for trading-plan
// price alerts. Raw TCP/TLS sockets are host capabilities, so the protocol
// lives here behind a typed contract; actions.ts passes the owner's own
// mailbox config + authorization code per call (read from the server-side
// settings table, never returned to the client or logged).

import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";

export const privileged = definePrivilegedContracts({
  sendSmtpEmail: {
    request: z.object({
      host: z.string().min(1).max(255),
      port: z.number().int().min(1).max(65535),
      secure: z.boolean(), // true = implicit TLS (465); false = plain + STARTTLS when offered (587/25)
      user: z.string().min(1).max(255),
      password: z.string().min(1).max(512),
      from: z.string().min(3).max(255),
      to: z.string().min(3).max(255),
      subject: z.string().min(1).max(200),
      text: z.string().min(1).max(8000),
    }),
    response: z.object({
      ok: z.boolean(),
      detail: z.string(),
    }),
    timeoutMs: 45000,
  },
});

// ---------------------------------------------------------------------------
// SMTP sender (alert email channel)
// ---------------------------------------------------------------------------

type SmtpRequest = z.infer<typeof privileged.sendSmtpEmail.request>;

/** Reject loopback / private / link-local literals so a saved config
 *  can never turn the sender into an internal-network probe. Hostnames
 *  are the owner's own mail server (smtp.qq.com etc.) and pass. */
function smtpHostBlocked(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a = 0, b = 0] = v4.slice(1).map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (h.includes(":")) return true; // IPv6 literals not accepted for SMTP config
  return false;
}

class SmtpSession {
  private buf = "";
  private waiters: { resolve: (line: string) => void; reject: (e: Error) => void }[] = [];
  private lines: string[] = [];
  private failure: Error | null = null;

  constructor(private socket: Socket) {
    this.attach(socket);
  }

  attach(socket: Socket): void {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).replace(/\r$/, "");
        this.buf = this.buf.slice(idx + 1);
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve(line);
        else this.lines.push(line);
      }
    });
    socket.on("error", (e: Error) => this.fail(e));
    socket.on("close", () => this.fail(new Error("SMTP 连接被服务器关闭")));
  }

  private fail(e: Error): void {
    if (!this.failure) this.failure = e;
    for (const w of this.waiters.splice(0)) w.reject(this.failure);
  }

  private nextLine(): Promise<string> {
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  /** Read one (possibly multiline) SMTP reply; returns code + text. */
  async reply(): Promise<{ code: number; text: string }> {
    const texts: string[] = [];
    for (;;) {
      const line = await this.nextLine();
      const m = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!m) throw new Error(`SMTP 响应无法解析：${line.slice(0, 120)}`);
      texts.push(m[3] ?? "");
      if (m[2] === " ") return { code: Number(m[1]), text: texts.join(" ") };
    }
  }

  async command(cmd: string, expect: number[], label: string): Promise<{ code: number; text: string }> {
    this.socket.write(`${cmd}\r\n`);
    const r = await this.reply();
    if (!expect.includes(r.code)) {
      throw new Error(`${label} 被服务器拒绝（${r.code} ${r.text.slice(0, 160)}）`);
    }
    return r;
  }

  writeRaw(data: string): void {
    this.socket.write(data);
  }

  destroy(): void {
    this.socket.destroy();
  }
}

function b64Utf8(s: string): string {
  return Buffer.from(s, "utf8").toString("base64");
}

async function sendSmtpEmailImpl(req: SmtpRequest): Promise<{ ok: boolean; detail: string }> {
  if (smtpHostBlocked(req.host)) {
    return { ok: false, detail: `SMTP 服务器地址 ${req.host} 指向内网/本机，已拒绝` };
  }
  let socket: Socket;
  try {
    socket = await new Promise<Socket>((resolve, reject) => {
      const s = req.secure
        ? tlsConnect({ host: req.host, port: req.port, servername: req.host, timeout: 15000 })
        : netConnect({ host: req.host, port: req.port, timeout: 15000 });
      const onError = (e: Error) => reject(e);
      s.once("error", onError);
      s.once(req.secure ? "secureConnect" : "connect", () => {
        s.removeListener("error", onError);
        resolve(s as Socket);
      });
      s.once("timeout", () => {
        s.destroy();
        reject(new Error(`连接 ${req.host}:${req.port} 超时`));
      });
    });
  } catch (e) {
    return {
      ok: false,
      detail: `无法连接 SMTP 服务器 ${req.host}:${req.port}：${e instanceof Error ? e.message : String(e)}（SMTP 直连默认被平台出口拦截，需在 Muse 设置 → 权限 → Direct network protocols 开启 email_smtp）`,
    };
  }
  socket.setTimeout(20000, () => socket.destroy(new Error("SMTP 读写超时")));
  const session = new SmtpSession(socket);
  try {
    const greeting = await session.reply();
    if (greeting.code !== 220) throw new Error(`服务器问候异常（${greeting.code} ${greeting.text.slice(0, 120)}）`);
    const ehlo = await session.command("EHLO stock-trading-workbench", [250], "EHLO");
    if (!req.secure && !/STARTTLS/i.test(ehlo.text)) {
      // Fail closed: never send the mailbox credential over plaintext
      // (a STARTTLS-stripping attacker would capture it). Port 465
      // SSL or a STARTTLS-capable 587 server are the supported paths.
      throw new Error(
        `服务器 ${req.host}:${req.port} 未提供 STARTTLS，已拒绝明文发送邮箱密码；请改用 465 端口 SSL，或支持 STARTTLS 的 587 端口`,
      );
    }
    if (!req.secure) {
      await session.command("STARTTLS", [220], "STARTTLS");
      const upgraded = await new Promise<Socket>((resolve, reject) => {
        const t = tlsConnect({ socket, servername: req.host, timeout: 15000 });
        t.once("secureConnect", () => resolve(t as Socket));
        t.once("error", reject);
      });
      session.attach(upgraded);
      await session.command("EHLO stock-trading-workbench", [250], "EHLO（TLS 后）");
    }
    await session.command("AUTH LOGIN", [334], "AUTH LOGIN");
    await session.command(b64Utf8(req.user), [334], "SMTP 账号");
    await session.command(b64Utf8(req.password), [235], "SMTP 密码/授权码校验");
    await session.command(`MAIL FROM:<${req.from}>`, [250], "MAIL FROM");
    await session.command(`RCPT TO:<${req.to}>`, [250, 251], "RCPT TO");
    await session.command("DATA", [354], "DATA");
    const subject = `=?UTF-8?B?${b64Utf8(req.subject)}?=`;
    const body = b64Utf8(req.text).replace(/(.{76})/g, "$1\r\n");
    session.writeRaw(
      `From: ${req.from}\r\nTo: ${req.to}\r\nSubject: ${subject}\r\n` +
        `Date: ${new Date().toUTCString()}\r\nMIME-Version: 1.0\r\n` +
        `Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${body}\r\n.\r\n`,
    );
    const sent = await session.reply();
    if (sent.code !== 250) throw new Error(`邮件投递被拒绝（${sent.code} ${sent.text.slice(0, 160)}）`);
    try {
      await session.command("QUIT", [221], "QUIT");
    } catch {
      // already accepted; a rude QUIT does not unsend the mail
    }
    return { ok: true, detail: `已通过 ${req.host}:${req.port} 投递到 ${req.to}（服务器 250 ${sent.text.slice(0, 80)}）` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  } finally {
    session.destroy();
  }
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async sendSmtpEmail(req) {
    return sendSmtpEmailImpl(req);
  },
});
