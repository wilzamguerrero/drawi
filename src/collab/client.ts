/**
 * Cliente colaborativo en tiempo real para Drawi (estilo Magma.com).
 *
 * - Compatible con Cloudflare Workers + Durable Objects Free (WebSocket Hibernation).
 * - Fallback automático a `BroadcastChannel` local cuando no se ha configurado un
 *   servidor Worker, permitiendo probar multijugador entre pestañas al instante.
 * - Batching de trazos cada 20ms (arrays compactos `[x, y, pressure, ...]`) y
 *   throttling de cursores cada 32ms para minimizar mensajes y maximizar el ratio
 *   20 mensajes = 1 request del plan gratuito de Cloudflare.
 * - Reconexión automática con backoff exponencial + heartbeat `ping`.
 * - Sincronización P2P de snapshots vía relay para participantes recién llegados.
 */

export interface CollabPeer {
  id: string;
  name: string;
  color: string;
  /** Miniatura JPEG/PNG en dataURL (~40x40) elegida por el participante. */
  avatar: string;
  x: number;
  y: number;
  drawing: boolean;
  lastSeen: number;
}

export interface RemoteStrokeBatch {
  peerId: string;
  color: string;
  size: number;
  opacity: number;
  /** Lista plana `[x0, y0, p0, x1, y1, p1, ...]` en coordenadas de mundo 2D. */
  points: number[];
}

export type CollabStatus = "disconnected" | "connecting" | "connected" | "local";

export interface LayerPermissionRequest {
  fromId: string;
  fromName: string;
  fromColor: string;
  layerId: string;
  layerName: string;
}

export interface LayerPermissionResponse {
  ownerId: string;
  ownerName: string;
  layerId: string;
  granted: boolean;
}

export interface CollabCallbacks {
  onStatus?(status: CollabStatus, detail?: string): void;
  onPeersChange?(peers: CollabPeer[]): void;
  onPeerLeft?(peerId: string): void;
  onCursor?(peer: CollabPeer): void;
  onStrokeBatch?(batch: RemoteStrokeBatch): void;
  onStrokeEnd?(peerId: string): void;
  onDocCommit?(peerId: string, snapshotJson: string): void;
  onRequestSnapshot?(): string | null;
  onReceiveSnapshot?(snapshotJson: string): void;
  onPermissionRequest?(req: LayerPermissionRequest): void;
  onPermissionResponse?(res: LayerPermissionResponse): void;
}

const STROKE_BATCH_MS = 20;
const CURSOR_THROTTLE_MS = 32;
const PING_INTERVAL_MS = 25_000;

const SERVER_URL_KEY = "drawi.collab.serverUrl";
const PROFILE_KEY = "drawi.collab.profile";

const CURSOR_COLORS = [
  "#60a5fa",
  "#f472b6",
  "#34d399",
  "#fbbf24",
  "#a78bfa",
  "#fb7185",
  "#2dd4bf",
  "#fb923c",
];

export interface CollabProfile {
  id: string;
  name: string;
  color: string;
  /** Avatar cuadrado 40x40 en dataURL (PNG/JPG redimensionado). */
  avatar: string;
}

/** Recorta y redimensiona un PNG/JPG/WebP a un avatar cuadrado ligero de 40×40 (~1 KB). */
export function processAvatarFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const size = 64;
        const c = document.createElement("canvas");
        c.width = size;
        c.height = size;
        const ctx = c.getContext("2d");
        if (!ctx) {
          resolve("");
          return;
        }
        const side = Math.min(img.width, img.height);
        const sx = (img.width - side) * 0.5;
        const sy = (img.height - side) * 0.5;
        ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
        resolve(c.toDataURL("image/jpeg", 0.78));
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("No se pudo leer la imagen"));
    };
    img.src = url;
  });
}

export function loadCollabProfile(): CollabProfile {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<CollabProfile>;
      if (p.id && p.name && p.color) {
        return {
          id: p.id,
          name: p.name,
          color: p.color,
          avatar: typeof p.avatar === "string" ? p.avatar : "",
        };
      }
    }
  } catch {}
  const profile: CollabProfile = {
    id: Math.random().toString(36).slice(2, 10),
    name: `Artista ${Math.floor(100 + Math.random() * 900)}`,
    color: CURSOR_COLORS[Math.floor(Math.random() * CURSOR_COLORS.length)]!,
    avatar: "",
  };
  saveCollabProfile(profile);
  return profile;
}

export function saveCollabProfile(profile: CollabProfile): void {
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(profile));
  } catch {}
}

export function getSavedServerUrl(): string {
  try {
    // Lectura estática literal para que Vite sustituya `import.meta.env.VITE_COLLAB_URL`
    // en dev, producción e incógnito.
    const envUrl = (import.meta.env.VITE_COLLAB_URL ?? "").trim();
    if (envUrl) return envUrl;
    return (localStorage.getItem(SERVER_URL_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

export function setSavedServerUrl(url: string): void {
  try {
    const clean = url.trim();
    if (clean) localStorage.setItem(SERVER_URL_KEY, clean);
    else localStorage.removeItem(SERVER_URL_KEY);
  } catch {}
}

export function randomRoomCode(): string {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  let out = "";
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)]!;
  return out;
}

export class CollaborationClient {
  private ws: WebSocket | null = null;
  private bc: BroadcastChannel | null = null;
  private roomId = "";
  private serverUrl = "";
  private profile: CollabProfile;
  private status: CollabStatus = "disconnected";
  private peers = new Map<string, CollabPeer>();

  private reconnectTimer = 0;
  private reconnectAttempt = 0;
  private pingTimer = 0;
  private intentionalClose = false;

  // Batching de trazos (cada 20ms)
  private strokeQueue: number[] = [];
  private strokeMeta: { color: string; size: number; opacity: number } | null = null;
  private strokeFlushTimer = 0;

  // Throttling de cursor (cada 32ms)
  private lastCursorSentAt = 0;
  private pendingCursor: { x: number; y: number; drawing: boolean } | null = null;
  private cursorTimer = 0;

  constructor(private readonly cb: CollabCallbacks) {
    this.profile = loadCollabProfile();
  }

  get currentRoom(): string {
    return this.roomId;
  }

  get currentStatus(): CollabStatus {
    return this.status;
  }

  get currentProfile(): CollabProfile {
    return this.profile;
  }

  get peerList(): CollabPeer[] {
    return [...this.peers.values()];
  }

  get isActive(): boolean {
    return this.status === "connected" || this.status === "local";
  }

  /** Difunde el perfil completo (incluyendo avatar) usando el canal relay compatible con cualquier versión del Worker. */
  private broadcastProfilePacket(): void {
    if (!this.isActive) return;
    this.sendRaw(JSON.stringify(["u", this.profile.name, this.profile.color, this.profile.avatar]));
    const packet =
      "__profile__:" +
      JSON.stringify({
        id: this.profile.id,
        name: this.profile.name,
        color: this.profile.color,
        avatar: this.profile.avatar,
      });
    this.sendRaw(JSON.stringify(["d", packet]));
  }

  updateProfile(patch: Partial<Pick<CollabProfile, "name" | "color" | "avatar">>): void {
    this.profile = {
      ...this.profile,
      name: (patch.name ?? this.profile.name).trim().slice(0, 28) || "Artista",
      color: patch.color ?? this.profile.color,
      avatar: patch.avatar !== undefined ? patch.avatar : this.profile.avatar,
    };
    saveCollabProfile(this.profile);
    this.broadcastProfilePacket();
  }

  connect(roomId: string, serverUrl = getSavedServerUrl()): void {
    this.disconnect();
    const cleanRoom = roomId.trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
    if (!cleanRoom) return;

    this.roomId = cleanRoom;
    this.serverUrl = serverUrl.trim();
    this.intentionalClose = false;
    this.reconnectAttempt = 0;

    if (!this.serverUrl) {
      this.connectLocalBroadcast();
    } else {
      this.connectWebSocket();
    }
  }

  disconnect(): void {
    this.intentionalClose = true;
    window.clearTimeout(this.reconnectTimer);
    window.clearInterval(this.pingTimer);
    window.clearTimeout(this.strokeFlushTimer);
    window.clearTimeout(this.cursorTimer);
    this.strokeFlushTimer = 0;
    this.cursorTimer = 0;
    this.strokeQueue = [];
    this.pendingCursor = null;

    if (this.bc) {
      try {
        this.bc.postMessage(JSON.stringify(["l", this.profile.id]));
      } catch {}
      this.bc.close();
      this.bc = null;
    }

    if (this.ws) {
      try {
        this.ws.close(1000, "User left");
      } catch {}
      this.ws = null;
    }

    this.roomId = "";
    this.peers.clear();
    this.cb.onPeersChange?.([]);
    this.setStatus("disconnected");
  }

  // ------------------------------------------------ envío con batching/throttling

  /** Encola un punto del trazo activo; se envía agrupado cada 20ms. */
  pushStrokePoint(
    x: number,
    y: number,
    pressure: number,
    color: string,
    size: number,
    opacity: number,
  ): void {
    if (!this.isActive) return;
    const rx = Math.round(x * 10) / 10;
    const ry = Math.round(y * 10) / 10;
    const rp = Math.round(pressure * 100) / 100;

    if (
      this.strokeMeta &&
      (this.strokeMeta.color !== color ||
        this.strokeMeta.size !== size ||
        this.strokeMeta.opacity !== opacity)
    ) {
      this.flushStrokeBatch();
    }
    this.strokeMeta = { color, size: Math.round(size * 10) / 10, opacity: Math.round(opacity * 100) / 100 };
    this.strokeQueue.push(rx, ry, rp);

    if (!this.strokeFlushTimer) {
      this.strokeFlushTimer = window.setTimeout(() => this.flushStrokeBatch(), STROKE_BATCH_MS);
    }
  }

  /** Vacía los puntos pendientes y notifica el fin del trazo en curso. */
  endStroke(): void {
    if (!this.isActive) return;
    this.flushStrokeBatch();
    this.sendRaw(JSON.stringify(["e"]));
  }

  /** Envía posición del cursor con throttling (~30 Hz). */
  sendCursor(x: number, y: number, drawing: boolean): void {
    if (!this.isActive) return;
    const now = performance.now();
    const rx = Math.round(x * 10) / 10;
    const ry = Math.round(y * 10) / 10;

    if (now - this.lastCursorSentAt >= CURSOR_THROTTLE_MS) {
      this.lastCursorSentAt = now;
      this.pendingCursor = null;
      this.sendRaw(JSON.stringify(["c", rx, ry, drawing ? 1 : 0]));
    } else {
      this.pendingCursor = { x: rx, y: ry, drawing };
      if (!this.cursorTimer) {
        this.cursorTimer = window.setTimeout(() => {
          this.cursorTimer = 0;
          if (!this.pendingCursor || !this.isActive) return;
          const p = this.pendingCursor;
          this.pendingCursor = null;
          this.lastCursorSentAt = performance.now();
          this.sendRaw(JSON.stringify(["c", p.x, p.y, p.drawing ? 1 : 0]));
        }, CURSOR_THROTTLE_MS);
      }
    }
  }

  /** Difunde el estado confirmado del documento tras completar un trazo o edición. */
  broadcastDocCommit(snapshotJson: string): void {
    if (!this.isActive) return;
    this.sendRaw(JSON.stringify(["d", snapshotJson]));
  }

  /** Solicita permiso al dueño de una capa para poder editar su contenido. */
  requestLayerPermission(ownerId: string, layerId: string, layerName: string): void {
    if (!this.isActive || !ownerId || !layerId) return;
    const packet =
      "__perm_req__:" +
      JSON.stringify({
        targetId: ownerId,
        fromId: this.profile.id,
        fromName: this.profile.name,
        fromColor: this.profile.color,
        layerId,
        layerName,
      });
    this.sendRaw(JSON.stringify(["d", packet]));
  }

  /** Concede o rechaza el permiso de edición de una capa propia a otro participante. */
  respondLayerPermission(requesterId: string, layerId: string, granted: boolean): void {
    if (!this.isActive || !requesterId || !layerId) return;
    const packet =
      "__perm_res__:" +
      JSON.stringify({
        targetId: requesterId,
        ownerId: this.profile.id,
        ownerName: this.profile.name,
        layerId,
        granted,
      });
    this.sendRaw(JSON.stringify(["d", packet]));
  }

  private flushStrokeBatch(): void {
    window.clearTimeout(this.strokeFlushTimer);
    this.strokeFlushTimer = 0;
    if (this.strokeQueue.length === 0 || !this.strokeMeta || !this.isActive) {
      this.strokeQueue = [];
      return;
    }
    const { color, size, opacity } = this.strokeMeta;
    const pts = this.strokeQueue;
    this.strokeQueue = [];
    this.sendRaw(JSON.stringify(["s", color, size, opacity, pts]));
  }

  // ------------------------------------------------ transporte WebSocket (Cloudflare DO)

  private buildWsUrl(): string {
    let base = this.serverUrl.replace(/\/+$/, "");
    if (base.startsWith("https://")) base = "wss://" + base.slice(8);
    else if (base.startsWith("http://")) base = "ws://" + base.slice(7);
    else if (!base.startsWith("ws://") && !base.startsWith("wss://")) base = "wss://" + base;
    if (!base.endsWith("/ws")) base += "/ws";

    const params = new URLSearchParams({
      room: this.roomId,
      id: this.profile.id,
      name: this.profile.name,
      color: this.profile.color,
    });
    return `${base}?${params.toString()}`;
  }

  private connectWebSocket(): void {
    this.setStatus("connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.buildWsUrl());
    } catch (err) {
      this.setStatus("disconnected", err instanceof Error ? err.message : "URL inválida");
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.setStatus("connected");
      this.broadcastProfilePacket();
      window.clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send("ping");
        }
      }, PING_INTERVAL_MS);
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        if (ev.data === "pong") return;
        this.handleMessage(ev.data, false);
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      window.clearInterval(this.pingTimer);
      if (this.intentionalClose) return;
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      // `onclose` gestionará la reconexión automática
    };
  }

  private scheduleReconnect(): void {
    const delay = Math.min(15_000, 1000 * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt++;
    this.setStatus("connecting", `Reconectando en ${Math.round(delay / 1000)}s…`);
    this.reconnectTimer = window.setTimeout(() => {
      if (!this.intentionalClose && this.roomId) this.connectWebSocket();
    }, delay);
  }

  // ------------------------------------------------ transporte local BroadcastChannel

  private connectLocalBroadcast(): void {
    if (typeof BroadcastChannel === "undefined") {
      this.setStatus("disconnected", "Configura la URL de tu Cloudflare Worker");
      return;
    }
    const bc = new BroadcastChannel(`drawi-collab:${this.roomId}`);
    this.bc = bc;
    this.setStatus("local", "Modo local multi-pestaña");

    bc.onmessage = (ev) => {
      if (typeof ev.data === "string") this.handleMessage(ev.data, true);
    };

    // Anunciar llegada a otras pestañas abiertas en la misma sala
    bc.postMessage(
      JSON.stringify(["j", this.profile.id, this.profile.name, this.profile.color, 1, this.profile.avatar]),
    );
  }

  private sendRaw(payload: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(payload);
      return;
    }
    if (this.bc) {
      // En modo local inyectamos nuestro peerId en los mensajes salientes
      try {
        const arr = JSON.parse(payload) as unknown[];
        const type = arr[0];
        if (type === "c" || type === "s" || type === "e" || type === "d" || type === "u") {
          this.bc.postMessage(JSON.stringify([type, this.profile.id, ...arr.slice(1)]));
        } else if (type === "ss") {
          this.bc.postMessage(JSON.stringify(["ss", this.profile.id, arr[1], arr[2]]));
        } else if (type === "pr") {
          this.bc.postMessage(
            JSON.stringify(["pr", arr[1], this.profile.id, this.profile.name, this.profile.color, arr[2], arr[3]]),
          );
        } else if (type === "pg") {
          this.bc.postMessage(
            JSON.stringify(["pg", arr[1], this.profile.id, this.profile.name, arr[2], arr[3]]),
          );
        } else {
          this.bc.postMessage(payload);
        }
      } catch {}
    }
  }

  // ------------------------------------------------ despacho de mensajes entrantes

  private handleMessage(raw: string, isLocalBc: boolean): void {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(msg) || typeof msg[0] !== "string") return;

    const type = msg[0];
    const now = performance.now();

    switch (type) {
      case "w": {
        // Welcome del Worker: ["w", selfId, [[id, name, color, avatar?], ...]]
        const list = Array.isArray(msg[2]) ? (msg[2] as Array<[string, string, string, string?]>) : [];
        this.peers.clear();
        for (const [id, name, color, avatarRaw] of list) {
          if (id === this.profile.id) continue;
          const avatar = typeof avatarRaw === "string" && avatarRaw.startsWith("data:image/") ? avatarRaw : "";
          this.peers.set(id, { id, name, color, avatar, x: 0, y: 0, drawing: false, lastSeen: now });
        }
        this.cb.onPeersChange?.(this.peerList);
        break;
      }
      case "j": {
        const id = String(msg[1] ?? "");
        if (!id || id === this.profile.id) return;
        const name = String(msg[2] ?? "Artista");
        const color = String(msg[3] ?? "#60a5fa");
        const avatarRaw = isLocalBc ? msg[5] : msg[4];
        const avatar = typeof avatarRaw === "string" && avatarRaw.startsWith("data:image/") ? avatarRaw : "";
        const isFirst = !this.peers.has(id);
        this.peers.set(id, { id, name, color, avatar, x: 0, y: 0, drawing: false, lastSeen: now });
        this.cb.onPeersChange?.(this.peerList);

        // Anunciamos nuestro perfil completo (incluyendo avatar) al recién llegado
        if (!isLocalBc) {
          this.broadcastProfilePacket();
        }

        // En BroadcastChannel local, devolvemos nuestra presencia + snapshot si nos lo pide
        if (isLocalBc && msg[4] === 1 && this.bc) {
          this.bc.postMessage(
            JSON.stringify(["j", this.profile.id, this.profile.name, this.profile.color, 0, this.profile.avatar]),
          );
          if (isFirst) {
            const snap = this.cb.onRequestSnapshot?.();
            if (snap) {
              this.bc.postMessage(JSON.stringify(["ss", this.profile.id, id, snap]));
            }
          }
        }
        break;
      }
      case "l": {
        const id = String(msg[1] ?? "");
        if (this.peers.delete(id)) {
          this.cb.onStrokeEnd?.(id);
          this.cb.onPeerLeft?.(id);
          this.cb.onPeersChange?.(this.peerList);
        }
        break;
      }
      case "u": {
        const id = String(msg[1] ?? "");
        const peer = this.peers.get(id);
        if (peer) {
          peer.name = String(msg[2] ?? peer.name);
          peer.color = String(msg[3] ?? peer.color);
          if (typeof msg[4] === "string") {
            peer.avatar = msg[4].startsWith("data:image/") ? msg[4] : "";
          }
          this.cb.onPeersChange?.(this.peerList);
        }
        break;
      }
      case "c": {
        const id = String(msg[1] ?? "");
        if (!id || id === this.profile.id) return;
        const peer = this.peers.get(id) ?? {
          id,
          name: "Artista",
          color: "#60a5fa",
          avatar: "",
          x: 0,
          y: 0,
          drawing: false,
          lastSeen: now,
        };
        peer.x = Number(msg[2]) || 0;
        peer.y = Number(msg[3]) || 0;
        peer.drawing = Boolean(msg[4]);
        peer.lastSeen = now;
        this.peers.set(id, peer);
        this.cb.onCursor?.(peer);
        break;
      }
      case "s": {
        const id = String(msg[1] ?? "");
        if (!id || id === this.profile.id) return;
        const pts = Array.isArray(msg[5]) ? (msg[5] as number[]) : [];
        if (pts.length >= 3) {
          this.cb.onStrokeBatch?.({
            peerId: id,
            color: String(msg[2] ?? "#000000"),
            size: Number(msg[3]) || 6,
            opacity: Number(msg[4]) || 1,
            points: pts,
          });
        }
        break;
      }
      case "e": {
        const id = String(msg[1] ?? "");
        if (id && id !== this.profile.id) this.cb.onStrokeEnd?.(id);
        break;
      }
      case "d": {
        const id = String(msg[1] ?? "");
        if (!id || id === this.profile.id || typeof msg[2] !== "string") return;
        const payload = msg[2];
        if (payload.startsWith("__profile__:")) {
          try {
            const p = JSON.parse(payload.slice(12)) as {
              id?: string;
              name?: string;
              color?: string;
              avatar?: string;
            };
            const pid = p.id || id;
            const peer = this.peers.get(pid) ?? {
              id: pid,
              name: "Artista",
              color: "#60a5fa",
              avatar: "",
              x: 0,
              y: 0,
              drawing: false,
              lastSeen: now,
            };
            if (typeof p.name === "string" && p.name) peer.name = p.name;
            if (typeof p.color === "string" && p.color) peer.color = p.color;
            if (typeof p.avatar === "string") {
              peer.avatar = p.avatar.startsWith("data:image/") ? p.avatar : "";
            }
            this.peers.set(pid, peer);
            this.cb.onPeersChange?.(this.peerList);
          } catch {}
          return;
        }
        if (payload.startsWith("__perm_req__:")) {
          try {
            const r = JSON.parse(payload.slice(13)) as {
              targetId?: string;
              fromId?: string;
              fromName?: string;
              fromColor?: string;
              layerId?: string;
              layerName?: string;
            };
            if (r.targetId === this.profile.id && r.fromId && r.layerId) {
              this.cb.onPermissionRequest?.({
                fromId: r.fromId,
                fromName: r.fromName || "Artista",
                fromColor: r.fromColor || "#60a5fa",
                layerId: r.layerId,
                layerName: r.layerName || "Capa",
              });
            }
          } catch {}
          return;
        }
        if (payload.startsWith("__perm_res__:")) {
          try {
            const r = JSON.parse(payload.slice(13)) as {
              targetId?: string;
              ownerId?: string;
              ownerName?: string;
              layerId?: string;
              granted?: boolean;
            };
            if (r.targetId === this.profile.id && r.ownerId && r.layerId) {
              this.cb.onPermissionResponse?.({
                ownerId: r.ownerId,
                ownerName: r.ownerName || "Artista",
                layerId: r.layerId,
                granted: Boolean(r.granted),
              });
            }
          } catch {}
          return;
        }
        this.cb.onDocCommit?.(id, payload);
        break;
      }
      case "sr": {
        // El Durable Object solicita que enviemos el snapshot actual al recién llegado
        const requesterId = String(msg[1] ?? "");
        if (!requesterId) return;
        const snap = this.cb.onRequestSnapshot?.();
        if (snap) {
          this.sendRaw(JSON.stringify(["ss", requesterId, snap]));
        }
        break;
      }
      case "ss": {
        // Snapshot P2P recibido vía relay
        if (isLocalBc) {
          const targetId = String(msg[2] ?? "");
          if (targetId !== this.profile.id) return;
          if (typeof msg[3] === "string") this.cb.onReceiveSnapshot?.(msg[3]);
        } else if (typeof msg[2] === "string") {
          this.cb.onReceiveSnapshot?.(msg[2]);
        }
        break;
      }
      case "pr": {
        if (isLocalBc) {
          if (String(msg[1] ?? "") !== this.profile.id) return;
          this.cb.onPermissionRequest?.({
            fromId: String(msg[2] ?? ""),
            fromName: String(msg[3] ?? "Artista"),
            fromColor: String(msg[4] ?? "#60a5fa"),
            layerId: String(msg[5] ?? ""),
            layerName: String(msg[6] ?? "Capa"),
          });
        } else {
          this.cb.onPermissionRequest?.({
            fromId: String(msg[1] ?? ""),
            fromName: String(msg[2] ?? "Artista"),
            fromColor: String(msg[3] ?? "#60a5fa"),
            layerId: String(msg[4] ?? ""),
            layerName: String(msg[5] ?? "Capa"),
          });
        }
        break;
      }
      case "pg": {
        if (isLocalBc) {
          if (String(msg[1] ?? "") !== this.profile.id) return;
          this.cb.onPermissionResponse?.({
            ownerId: String(msg[2] ?? ""),
            ownerName: String(msg[3] ?? "Artista"),
            layerId: String(msg[4] ?? ""),
            granted: Boolean(msg[5]),
          });
        } else {
          this.cb.onPermissionResponse?.({
            ownerId: String(msg[1] ?? ""),
            ownerName: String(msg[2] ?? "Artista"),
            layerId: String(msg[3] ?? ""),
            granted: Boolean(msg[4]),
          });
        }
        break;
      }
    }
  }

  private setStatus(next: CollabStatus, detail?: string): void {
    this.status = next;
    this.cb.onStatus?.(next, detail);
  }
}
