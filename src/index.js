import { DurableObject } from "cloudflare:workers";

export class LiveHub extends DurableObject {
  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Accept the socket with hibernation enabled
    this.ctx.acceptWebSocket(server);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    // Broadcast incoming message to every connected client
    for (const client of this.ctx.getWebSockets()) {
      try {
        client.send(message);
      } catch {
        // Ignore sockets that are already closing
      }
    }
  }

  async webSocketClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
      // Socket already closed
    }
  }
}

export default {
  async fetch(request, env) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    const stub = env.LIVE_HUB.getByName("main");
    return stub.fetch(request);
  }
};
