import { DurableObject } from "cloudflare:workers";

export class LiveHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Answers keep-alive pings without waking the hub
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(sender, message) {
    // Only short text notices are passed on
    if (typeof message !== "string" || message.length > 200) return;
    for (const client of this.ctx.getWebSockets()) {
      if (client === sender) continue; // don't echo back to the sender
      try { client.send(message); } catch {}
    }
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(code, reason); } catch {}
  }
}

// No public entry: crate-mb reaches the hub through its binding
export default {
  fetch() {
    return new Response("Not found", { status: 404 });
  },
};
