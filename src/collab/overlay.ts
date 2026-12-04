/**
 * Capa visual colaborativa: cursores en vivo (interpolados) y trazos remotos
 * suavizados con curvas cuadráticas en coordenadas de mundo 2D.
 */

import type { Camera } from "../render/camera";
import type { CollabPeer, RemoteStrokeBatch } from "./client";

interface SmoothCursor {
  id: string;
  name: string;
  color: string;
  avatar: string;
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  drawing: boolean;
  lastSeen: number;
}

interface ActiveRemoteStroke {
  color: string;
  size: number;
  opacity: number;
  points: Array<{ x: number; y: number; p: number }>;
}

export class CollabOverlay {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly cursors = new Map<string, SmoothCursor>();
  private readonly strokes = new Map<string, ActiveRemoteStroke>();
  private readonly avatarCache = new Map<string, HTMLImageElement>();
  private raf = 0;
  private width = 1;
  private height = 1;
  private dpr = 1;
  private ro: ResizeObserver | null = null;

  constructor(private readonly camera: Camera) {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "collab-overlay";
    this.ctx = this.canvas.getContext("2d")!;
  }

  mount(stage: HTMLElement): void {
    stage.appendChild(this.canvas);
    this.syncSize(stage);
    if (typeof ResizeObserver !== "undefined") {
      this.ro = new ResizeObserver(() => this.syncSize(stage));
      this.ro.observe(stage);
    }
    this.startLoop();
  }

  private syncSize(stage: HTMLElement): void {
    const r = stage.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(1, Math.round(r.width));
    this.height = Math.max(1, Math.round(r.height));
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
  }

  syncPeers(peers: CollabPeer[]): void {
    const alive = new Set(peers.map((p) => p.id));
    for (const id of [...this.cursors.keys()]) {
      if (!alive.has(id)) this.cursors.delete(id);
    }
    for (const p of peers) {
      const cur = this.cursors.get(p.id);
      if (cur) {
        cur.name = p.name;
        cur.color = p.color;
        cur.avatar = p.avatar;
      }
      if (p.avatar) this.ensureAvatarImage(p.avatar);
    }
  }

  updateCursor(peer: CollabPeer): void {
    if (peer.avatar) this.ensureAvatarImage(peer.avatar);
    const cur = this.cursors.get(peer.id);
    if (!cur) {
      this.cursors.set(peer.id, {
        id: peer.id,
        name: peer.name,
        color: peer.color,
        avatar: peer.avatar,
        x: peer.x,
        y: peer.y,
        targetX: peer.x,
        targetY: peer.y,
        drawing: peer.drawing,
        lastSeen: performance.now(),
      });
    } else {
      cur.name = peer.name;
      cur.color = peer.color;
      if (peer.avatar) cur.avatar = peer.avatar;
      cur.targetX = peer.x;
      cur.targetY = peer.y;
      cur.drawing = peer.drawing;
      cur.lastSeen = performance.now();
    }
  }

  private ensureAvatarImage(src: string): HTMLImageElement | null {
    let img = this.avatarCache.get(src);
    if (!img) {
      img = new Image();
      img.src = src;
      this.avatarCache.set(src, img);
    }
    return img.complete && img.naturalWidth > 0 ? img : null;
  }

  appendStrokeBatch(batch: RemoteStrokeBatch): void {
    let st = this.strokes.get(batch.peerId);
    if (!st) {
      st = { color: batch.color, size: batch.size, opacity: batch.opacity, points: [] };
      this.strokes.set(batch.peerId, st);
    }
    st.color = batch.color;
    st.size = batch.size;
    st.opacity = batch.opacity;
    const pts = batch.points;
    for (let i = 0; i + 2 < pts.length; i += 3) {
      st.points.push({ x: pts[i]!, y: pts[i + 1]!, p: pts[i + 2]! });
    }
  }

  endStroke(peerId: string): void {
    this.strokes.delete(peerId);
  }

  clear(): void {
    this.cursors.clear();
    this.strokes.clear();
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  private startLoop(): void {
    if (this.raf) return;
    const tick = (): void => {
      this.raf = requestAnimationFrame(tick);
      this.render();
    };
    this.raf = requestAnimationFrame(tick);
  }

  private render(): void {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    if (this.cursors.size === 0 && this.strokes.size === 0) return;

    // 1. Trazos remotos en curso (suavizados con curvas cuadráticas en espacio de pantalla)
    const ptA = { x: 0, y: 0 };
    const ptB = { x: 0, y: 0 };
    for (const st of this.strokes.values()) {
      const pts = st.points;
      if (pts.length === 0) continue;
      ctx.save();
      ctx.strokeStyle = st.color;
      ctx.fillStyle = st.color;
      ctx.globalAlpha = Math.max(0.05, Math.min(1, st.opacity));
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      if (pts.length === 1) {
        this.camera.worldToScreen(pts[0]!, ptA);
        const rad = Math.max(1, st.size * (0.4 + 0.6 * pts[0]!.p) * this.camera.zoom * 0.5);
        ctx.beginPath();
        ctx.arc(ptA.x, ptA.y, rad, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Suavizado cuadrático midpoint-to-midpoint
        ctx.beginPath();
        this.camera.worldToScreen(pts[0]!, ptA);
        ctx.moveTo(ptA.x, ptA.y);
        for (let i = 1; i < pts.length; i++) {
          this.camera.worldToScreen(pts[i - 1]!, ptA);
          this.camera.worldToScreen(pts[i]!, ptB);
          const mx = (ptA.x + ptB.x) * 0.5;
          const my = (ptA.y + ptB.y) * 0.5;
          ctx.quadraticCurveTo(ptA.x, ptA.y, mx, my);
        }
        this.camera.worldToScreen(pts[pts.length - 1]!, ptB);
        ctx.lineTo(ptB.x, ptB.y);
        const avgP = pts[pts.length - 1]!.p || 0.7;
        ctx.lineWidth = Math.max(1, st.size * (0.35 + 0.65 * avgP) * this.camera.zoom);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 2. Cursores remotos en vivo con interpolación exponencial suave
    const now = performance.now();
    const scr = { x: 0, y: 0 };
    for (const cur of this.cursors.values()) {
      // Atenuar si lleva > 12s inactivo
      const idle = now - cur.lastSeen;
      if (idle > 30_000) continue;
      cur.x += (cur.targetX - cur.x) * 0.34;
      cur.y += (cur.targetY - cur.y) * 0.34;
      this.camera.worldToScreen({ x: cur.x, y: cur.y }, scr);

      ctx.save();
      ctx.globalAlpha = idle > 12_000 ? 0.35 : 0.96;
      ctx.translate(scr.x, scr.y);

      // Estilo Magma.com: anillo fino de pincel en (0, 0) + tarjeta [Avatar | Nombre] abajo a la derecha
      const ringR = cur.drawing ? 9 : 7;
      ctx.beginPath();
      ctx.arc(0, 0, ringR, 0, Math.PI * 2);
      ctx.strokeStyle = cur.color;
      ctx.lineWidth = cur.drawing ? 2 : 1.4;
      ctx.stroke();

      // Punto central diminuto
      ctx.beginPath();
      ctx.arc(0, 0, 1.5, 0, Math.PI * 2);
      ctx.fillStyle = cur.color;
      ctx.fill();

      // Etiqueta Magma: [Avatar 28x28 opcional] + [Nombre sobre fondo del color del artista]
      ctx.font = '600 12px system-ui, -apple-system, "Segoe UI", sans-serif';
      const labelText = cur.name.length > 18 ? cur.name.slice(0, 17) + "…" : cur.name;
      const tw = ctx.measureText(labelText).width;
      const ph = 28;
      const img = cur.avatar ? this.ensureAvatarImage(cur.avatar) : null;
      const avW = img ? ph : 0;
      const pw = avW + tw + 16;
      const lx = ringR + 3;
      const ly = ringR + 3;

      // Sombra ligera de tarjeta
      ctx.save();
      ctx.shadowColor = "rgba(0, 0, 0, 0.32)";
      ctx.shadowBlur = 8;
      ctx.shadowOffsetY = 2;
      ctx.fillStyle = cur.color;
      ctx.beginPath();
      ctx.roundRect(lx, ly, pw, ph, 5);
      ctx.fill();
      ctx.restore();

      // Avatar cuadrado grande pegado al borde izquierdo de la etiqueta (igual que Magma)
      if (img) {
        ctx.save();
        ctx.beginPath();
        ctx.roundRect(lx, ly, ph, ph, [5, 0, 0, 5]);
        ctx.clip();
        ctx.drawImage(img, lx, ly, ph, ph);
        ctx.restore();
      }

      // Contraste automático (negro sobre colores claros, blanco sobre oscuros)
      let textColor = "#0b0d12";
      if (/^#[0-9a-fA-F]{6}$/.test(cur.color)) {
        const r = parseInt(cur.color.slice(1, 3), 16);
        const g = parseInt(cur.color.slice(3, 5), 16);
        const b = parseInt(cur.color.slice(5, 7), 16);
        const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        textColor = lum < 0.52 ? "#ffffff" : "#0b0d12";
      }
      ctx.fillStyle = textColor;
      ctx.fillText(labelText, lx + avW + 8, ly + 18.5);

      ctx.restore();
    }
  }

  dispose(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.ro?.disconnect();
    this.canvas.remove();
  }
}
