import { DurableObject } from "cloudflare:workers";
import type { Env } from "./util";

/**
 * A WebSocket transit relay: one instance per transit relay token. Speaks what warren's relay-v2
 * "websocket" hints expect, the protocol of transit.magic-wormhole.io carried in binary messages:
 * each side's first message is `please relay <token hex> for side <side hex>\n`; once two different
 * sides with the token are here, both get `ok\n`, and from then on every binary message from one
 * goes to the other unchanged. The bytes are already encrypted end to end; nothing here reads them.
 *
 * Each side is metered to its own signed-in person (the Worker admitted it and named the user):
 * bytes and Cloudflare request units for what that side SENDS (incoming messages are what Cloudflare
 * bills, twenty to one request; forwarding is free). The count goes to the directory every 64 MiB
 * and when the socket closes; when the directory answers "stop", both sockets close with the reason.
 */

type Att = { userId: string; side: string | null; bytes: number; msgs: number };

const FLUSH_BYTES = 8 * 1024 * 1024; // small against the day's pool, so a heavy person is stopped within one flush
const CLOSE_QUOTA = 4003;
const enc = new TextEncoder();

export class RelayDO extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const userId = request.headers.get("x-cfucli-user") ?? "";
    if (this.ctx.getWebSockets().length >= 2) return new Response("this relay token already has two sides", { status: 409 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    // The connect itself is one billed request: start the count at one twentieth's worth of messages.
    server.serializeAttachment({ userId, side: null, bytes: 0, msgs: 20 } satisfies Att);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as Att;
    const size = typeof message === "string" ? message.length : message.byteLength;
    att.bytes += size;
    att.msgs += 1;
    if (att.side === null) {
      const line = typeof message === "string" ? message : new TextDecoder().decode(message);
      const m = line.match(/^please relay ([0-9a-f]+) for side ([0-9a-f]+)\n/);
      if (!m) {
        ws.close(1002, "expected: please relay <token> for side <side>");
        return;
      }
      att.side = m[2];
      ws.serializeAttachment(att);
      const peer = this.peer(ws);
      const p = peer?.deserializeAttachment() as Att | undefined;
      // The other end may be connected and still not have said who it is; it pairs when it does.
      if (peer && p && p.side !== null) {
        if (p.side === att.side) {
          ws.close(1002, "both ends claim the same side");
          return;
        }
        for (const w of [ws, peer]) w.send(enc.encode("ok\n"));
      }
      return;
    }
    const peer = this.peer(ws);
    if (peer && (peer.deserializeAttachment() as Att).side !== null) peer.send(message);
    if (att.bytes >= FLUSH_BYTES) await this.flush(ws, att);
    else ws.serializeAttachment(att);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.flush(ws, ws.deserializeAttachment() as Att);
    const peer = this.peer(ws);
    try {
      ws.close(code === 1005 ? 1000 : code, reason);
    } catch {
      // already closed
    }
    // A relay with one end gone has nothing left to do: let the other end see the close too.
    try {
      peer?.close(1000, "the other side left");
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.flush(ws, ws.deserializeAttachment() as Att);
  }

  private peer(ws: WebSocket): WebSocket | undefined {
    return this.ctx.getWebSockets().find((w) => w !== ws);
  }

  private async flush(ws: WebSocket, att: Att): Promise<void> {
    if (att.bytes === 0 && att.msgs === 0) return;
    if (!att.userId) return; // admitted by an own relay's key: nobody's quota here
    const body = { userId: att.userId, bytes: att.bytes, units: att.msgs / 20 };
    att.bytes = 0;
    att.msgs = 0;
    try {
      ws.serializeAttachment(att);
    } catch {
      // closed already; the count still goes out below
    }
    const r = await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("singleton"))
      .fetch("https://directory/internal/relay/account", { method: "POST", body: JSON.stringify(body) });
    const { stop } = (await r.json()) as { stop: string | null };
    if (stop) {
      for (const w of this.ctx.getWebSockets()) {
        try {
          w.close(CLOSE_QUOTA, stop.slice(0, 120));
        } catch {
          // already closed
        }
      }
    }
  }
}
