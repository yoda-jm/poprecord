/**
 * Minimal SMTP sender (no dependency): plain connection, STARTTLS when the server offers it (or
 * always, with `starttls: true`), optional AUTH LOGIN, one message with a text and an HTML part.
 * Meant for a relay on the local network; the settings come from <data>/config.json (`mail`).
 */
import { connect, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";

export interface MailConfig {
  host: string;
  port?: number;
  /** sender address (the relay may only accept its own domain) */
  from: string;
  fromName?: string;
  /** true: require STARTTLS; false: never; default: when offered */
  starttls?: boolean;
  /** check the relay's certificate (default false: a LAN relay often has none valid for its IP) */
  tlsVerify?: boolean;
  user?: string;
  pass?: string;
}

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const wrap = (s: string) => s.replace(/.{1,76}/g, "$&\r\n");
const word = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

/** The message as sent (headers + MIME body), CRLF line ends, dot-stuffed for DATA. */
export function buildMessage(cfg: MailConfig, m: Mail, date = new Date()): string {
  const domain = cfg.from.split("@")[1] ?? "localhost";
  const boundary = `b_${randomBytes(12).toString("hex")}`;
  const head = [
    `From: ${cfg.fromName ? `${word(cfg.fromName)} <${cfg.from}>` : cfg.from}`,
    `To: ${m.to}`,
    `Subject: ${word(m.subject)}`,
    `Date: ${date.toUTCString().replace(/GMT$/, "+0000")}`,
    `Message-ID: <${randomBytes(16).toString("hex")}@${domain}>`,
    "MIME-Version: 1.0",
  ];
  let body: string;
  if (m.html) {
    head.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    body =
      `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n` +
      wrap(b64(m.text)) +
      `--${boundary}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n` +
      wrap(b64(m.html)) +
      `--${boundary}--\r\n`;
  } else {
    head.push("Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64");
    body = wrap(b64(m.text));
  }
  return `${head.join("\r\n")}\r\n\r\n${body}`.replace(/^\./gm, "..");
}

class Conn {
  private buf = "";
  private waiters: ((line: string) => void)[] = [];
  private err: Error | null = null;
  sock: Socket | TLSSocket;
  constructor(sock: Socket | TLSSocket) {
    this.sock = sock;
    this.attach(sock);
  }
  attach(sock: Socket | TLSSocket): void {
    this.sock = sock;
    sock.setEncoding("utf8");
    sock.on("data", (d: string) => {
      this.buf += d;
      this.flush();
    });
    sock.on("error", (e) => {
      this.err = e;
      this.flush();
    });
  }
  private flush(): void {
    for (;;) {
      if (this.err && this.waiters.length) {
        this.waiters.shift()!(`ERR ${this.err.message}`);
        continue;
      }
      const i = this.buf.indexOf("\n");
      if (i < 0 || !this.waiters.length) return;
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      this.waiters.shift()!(line);
    }
  }
  private line(): Promise<string> {
    return new Promise((r) => {
      this.waiters.push(r);
      this.flush();
    });
  }
  /** One reply (multi-line "250-..." up to "250 ..."): its code and its lines. */
  async reply(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    for (;;) {
      const l = await this.line();
      if (l.startsWith("ERR ")) throw new Error(`SMTP: ${l.slice(4)}`);
      lines.push(l.slice(4));
      if (l[3] !== "-") return { code: Number(l.slice(0, 3)), lines };
    }
  }
  async cmd(c: string, want: number[]): Promise<string[]> {
    this.sock.write(`${c}\r\n`);
    const r = await this.reply();
    if (!want.includes(r.code))
      throw new Error(`SMTP ${c.split(" ")[0]}: ${r.code} ${r.lines.join(" ")}`);
    return r.lines;
  }
}

export async function sendMail(cfg: MailConfig, m: Mail, timeoutMs = 20_000): Promise<void> {
  const port = cfg.port ?? 25;
  const sock = connect(port, cfg.host);
  const timer = setTimeout(() => sock.destroy(new Error("délai dépassé")), timeoutMs);
  try {
    const c = new Conn(sock);
    const hello = await c.reply();
    if (hello.code !== 220) throw new Error(`SMTP: ${hello.code} ${hello.lines.join(" ")}`);
    const me = hostname() || "localhost";
    let ext = await c.cmd(`EHLO ${me}`, [250]);
    const offers = ext.some((l) => /^STARTTLS\b/i.test(l));
    if (cfg.starttls === true || (cfg.starttls !== false && offers)) {
      await c.cmd("STARTTLS", [220]);
      const tls = await new Promise<TLSSocket>((ok, ko) => {
        const t = tlsConnect(
          {
            socket: sock,
            servername: /^[\d.]+$/.test(cfg.host) ? undefined : cfg.host,
            rejectUnauthorized: !!cfg.tlsVerify,
          },
          () => ok(t),
        );
        t.once("error", ko);
      });
      sock.removeAllListeners("data");
      c.attach(tls);
      ext = await c.cmd(`EHLO ${me}`, [250]);
    }
    if (cfg.user && cfg.pass) {
      await c.cmd("AUTH LOGIN", [334]);
      await c.cmd(b64(cfg.user), [334]);
      await c.cmd(b64(cfg.pass), [235]);
    }
    await c.cmd(`MAIL FROM:<${cfg.from}>`, [250]);
    await c.cmd(`RCPT TO:<${m.to}>`, [250, 251]);
    await c.cmd("DATA", [354]);
    await c.cmd(`${buildMessage(cfg, m)}\r\n.`, [250]);
    await c.cmd("QUIT", [221]).catch(() => undefined);
    c.sock.end();
  } finally {
    clearTimeout(timer);
    sock.destroy();
  }
}
