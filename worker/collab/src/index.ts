import { DurableObject } from "cloudflare:workers";

export interface Env {
  DRAWING_ROOM: DurableObjectNamespace<DrawingRoom>;
}

interface PeerMeta {
  id: string;
  name: string;
  color: string;
  icon: string;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Upgrade",
};

const MAX_ROOM_LEN = 64;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MB máx. para snapshots P2P

function sanitizeRoomId(raw: string | null): string {
  const clean = (raw ?? "lobby").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, MAX_ROOM_LEN);
  return clean || "lobby";
}

function sanitizeText(raw: string | null, fallback: string, maxLen: number): string {
  const clean = (raw ?? "").trim().slice(0, maxLen);
  return clean || fallback;
}

/**
 * Worker de entrada: enruta cada `?room=<id>` a su instancia aislada de
 * `DrawingRoom` usando `idFromName(roomId)`.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true, service: "drawi-collab" }), {
        headers: { "Content-Type": "application/json", ...CORS_HEADERS },
      });
    }

    if (url.pathname === "/ws" || url.pathname === "/") {
      const upgrade = request.headers.get("Upgrade");
      if (upgrade?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade on /ws?room=<id>", {
          status: 426,
          headers: CORS_HEADERS,
        });
      }

      const roomId = sanitizeRoomId(url.searchParams.get("room"));
      const stub = env.DRAWING_ROOM.get(env.DRAWING_ROOM.idFromName(roomId));
      return stub.fetch(request);
    }

    return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
  },
};

/**
 * Sala colaborativa en tiempo real (estilo Magma.com) sobre Cloudflare Workers Free.
 *
 * - Cero almacenamiento persistente (no escribe en SQLite, KV ni R2).
 * - WebSocket Hibernation API (`acceptWebSocket`, `webSocketMessage`, `webSocketClose`):
 *   hiberna automáticamente entre trazos para ahorrar GB-segundos de cuota gratuita.
 * - Auto-respuesta `ping` → `pong` sin despertar el Durable Object.
 * - Protocolo compacto basado en arrays cortos JSON (ratio 20 mensajes = 1 request).
 */
export class DrawingRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Responde heartbeats "ping" sin despertar el DO de la hibernación (0 coste de CPU).
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const id = sanitizeText(url.searchParams.get("id"), crypto.randomUUID().slice(0, 8), 24);
    const name = sanitizeText(url.searchParams.get("name"), "Artista", 28);
    const color = sanitizeText(url.searchParams.get("color"), "#60a5fa", 16);
    const icon = sanitizeText(url.searchParams.get("icon"), "arrow", 12);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    const meta: PeerMeta = { id, name, color, icon };

    // Acepta el WebSocket en modo Hibernation y adjunta metadatos ligeros del peer
    // (sobreviven a la hibernación sin usar SQLite ni RAM persistente).
    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment(meta);

    // Recoge los peers ya conectados en esta sala
    const existingPeers: Array<[string, string, string, string]> = [];
    let snapshotHost: WebSocket | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === server) continue;
      const peer = this.metaOf(ws);
      if (!peer) continue;
      existingPeers.push([peer.id, peer.name, peer.color, peer.icon]);
      if (!snapshotHost) snapshotHost = ws;
    }

    // 1. Bienvenida al recién llegado con la lista de participantes
    this.safeSend(server, JSON.stringify(["w", id, existingPeers]));

    // 2. Avisa a los demás de la llegada del nuevo participante
    this.broadcast(JSON.stringify(["j", id, name, color, icon]), server);

    // 3. Sincronización P2P vía Relay: pide el snapshot actual a un cliente ya conectado
    if (snapshotHost) {
      this.safeSend(snapshotHost, JSON.stringify(["sr", id]));
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") {
      // Relay binario directo si en el futuro se envían paquetes binarios/MessagePack
      if (message.byteLength <= MAX_PAYLOAD_BYTES) {
        this.broadcastRaw(message, ws);
      }
      return;
    }

    if (message.length === 0 || message.length > MAX_PAYLOAD_BYTES) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (!Array.isArray(parsed) || typeof parsed[0] !== "string") return;

    const sender = this.metaOf(ws);
    if (!sender) return;

    const type = parsed[0];

    switch (type) {
      case "c": {
        // Cursor en vivo: ["c", x, y, drawing] → retransmite con sender.id
        const out = JSON.stringify(["c", sender.id, parsed[1], parsed[2], parsed[3] ? 1 : 0]);
        this.broadcast(out, ws);
        break;
      }
      case "s": {
        // Batch de trazo en curso: ["s", color, size, opacity, ptsFlat]
        const out = JSON.stringify(["s", sender.id, parsed[1], parsed[2], parsed[3], parsed[4]]);
        this.broadcast(out, ws);
        break;
      }
      case "e": {
        // Fin de trazo en curso: ["e"]
        this.broadcast(JSON.stringify(["e", sender.id]), ws);
        break;
      }
      case "d": {
        // Delta / commit de documento tras terminar un trazo o cambio de capa
        const out = JSON.stringify(["d", sender.id, parsed[1]]);
        this.broadcast(out, ws);
        break;
      }
      case "ss": {
        // Respuesta P2P de snapshot dirigida SOLO al participante recién llegado
        const targetId = typeof parsed[1] === "string" ? parsed[1] : "";
        if (!targetId) return;
        const targets = this.ctx.getWebSockets(targetId);
        const out = JSON.stringify(["ss", sender.id, parsed[2]]);
        for (const t of targets) {
          this.safeSend(t, out);
        }
        break;
      }
      case "u": {
        // Actualización de perfil (nombre / color / avatar ligero dataURL)
        const nextName = sanitizeText(typeof parsed[1] === "string" ? parsed[1] : null, sender.name, 28);
        const nextColor = sanitizeText(typeof parsed[2] === "string" ? parsed[2] : null, sender.color, 16);
        const rawAvatar = typeof parsed[3] === "string" && parsed[3].startsWith("data:image/") && parsed[3].length <= 12_000
          ? parsed[3]
          : "";
        // Attachment tiene límite de ~2KB en hibernación; guardamos solo name+color ahí y retransmitimos el avatar en vivo
        const updated: PeerMeta = { id: sender.id, name: nextName, color: nextColor, icon: "" };
        ws.serializeAttachment(updated);
        this.broadcast(JSON.stringify(["u", sender.id, nextName, nextColor, rawAvatar]), ws);
        break;
      }
      case "pr": {
        // Solicitud de permiso para editar una capa ajena: ["pr", targetOwnerId, layerId, layerName]
        const targetId = typeof parsed[1] === "string" ? parsed[1] : "";
        if (!targetId) return;
        const layerId = typeof parsed[2] === "string" ? parsed[2] : "";
        const layerName = sanitizeText(typeof parsed[3] === "string" ? parsed[3] : null, "Capa", 48);
        const out = JSON.stringify(["pr", sender.id, sender.name, sender.color, layerId, layerName]);
        for (const t of this.ctx.getWebSockets(targetId)) {
          this.safeSend(t, out);
        }
        break;
      }
      case "pg": {
        // Respuesta de permiso de capa: ["pg", requesterId, layerId, granted]
        const targetId = typeof parsed[1] === "string" ? parsed[1] : "";
        if (!targetId) return;
        const layerId = typeof parsed[2] === "string" ? parsed[2] : "";
        const granted = parsed[3] ? 1 : 0;
        const out = JSON.stringify(["pg", sender.id, sender.name, layerId, granted]);
        for (const t of this.ctx.getWebSockets(targetId)) {
          this.safeSend(t, out);
        }
        break;
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const sender = this.metaOf(ws);
    try {
      ws.close(code, reason);
    } catch {
      // Ya cerrado
    }
    if (sender) {
      this.broadcast(JSON.stringify(["l", sender.id]), ws);
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const sender = this.metaOf(ws);
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Ya cerrado
    }
    if (sender) {
      this.broadcast(JSON.stringify(["l", sender.id]), ws);
    }
  }

  private metaOf(ws: WebSocket): PeerMeta | null {
    try {
      const raw = ws.deserializeAttachment() as Partial<PeerMeta> | null;
      if (raw && typeof raw.id === "string") {
        return {
          id: raw.id,
          name: typeof raw.name === "string" ? raw.name : "Artista",
          color: typeof raw.color === "string" ? raw.color : "#60a5fa",
          icon: typeof raw.icon === "string" ? raw.icon : "arrow",
        };
      }
    } catch {
      // Ignorar
    }
    return null;
  }

  private safeSend(ws: WebSocket, data: string | ArrayBuffer): void {
    try {
      ws.send(data);
    } catch {
      // Conexión muerta; se limpiará en close/error
    }
  }

  private broadcast(data: string, exclude: WebSocket): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws !== exclude) this.safeSend(ws, data);
    }
  }

  private broadcastRaw(data: ArrayBuffer, exclude: WebSocket): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws !== exclude) this.safeSend(ws, data);
    }
  }
}
