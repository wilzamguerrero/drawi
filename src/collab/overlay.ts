/**
 * Capa visual colaborativa: cursores en vivo (interpolados) y trazos remotos
 * suavizados con curvas cuadráticas en coordenadas de mundo 2D.
 */

import type { Camera } from "../render/camera";
import type { CollabPeer, CursorIconId, RemoteStrokeBatch } from "./client";

interface SmoothCursor {
  id: string;
  name: string;
  color: string;
  cursorIcon: CursorIconId;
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
        cur.cursorIcon = p.cursorIcon;
      }
    }
  }

  updateCursor(peer: CollabPeer): void {
    const cur = this.cursors.get(peer.id);
    if (!cur) {
      this.cursors.set(peer.id, {
        id: peer.id,
        name: peer.name,
        color: peer.color,
        cursorIcon: peer.cursorIcon,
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
      cur.cursorIcon = peer.cursorIcon;
      cur.targetX = peer.x;
      cur.targetY = peer.y;
      cur.drawing = peer.drawing;
      cur.lastSeen = performance.now();
    }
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

      if (cur.drawing) {
        ctx.beginPath();
        ctx.arc(0, 0, 6, 0, Math.PI * 2);
        ctx.strokeStyle = cur.color;
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }

      // Icono de cursor personalizado según elección del participante
      ctx.fillStyle = cur.color;
      ctx.strokeStyle = "#0e1015";
      ctx.lineWidth = 1.3;
      if (cur.cursorIcon === "pen") {
        // Pluma / lápiz diagonal apuntando al (0,0)
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(3, 9);
        ctx.lineTo(13, 19);
        ctx.lineTo(17, 15);
        ctx.lineTo(7, 5);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (cur.cursorIcon === "dot") {
        // Anillo limpio de pincel
        ctx.beginPath();
        ctx.arc(0, 0, 5.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else if (cur.cursorIcon === "cross") {
        // Mira de precisión
        ctx.strokeStyle = "#0e1015";
        ctx.lineWidth = 3.2;
        ctx.beginPath();
        ctx.moveTo(-7, 0); ctx.lineTo(7, 0);
        ctx.moveTo(0, -7); ctx.lineTo(0, 7);
        ctx.stroke();
        ctx.strokeStyle = cur.color;
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(-6, 0); ctx.lineTo(6, 0);
        ctx.moveTo(0, -6); ctx.lineTo(0, 6);
        ctx.stroke();
      } else if (cur.cursorIcon === "spark") {
        // Estrella / destello 4 puntas
        ctx.beginPath();
        ctx.moveTo(0, -8);
        ctx.quadraticCurveTo(0, 0, 8, 0);
        ctx.quadraticCurveTo(0, 0, 0, 8);
        ctx.quadraticCurveTo(0, 0, -8, 0);
        ctx.quadraticCurveTo(0, 0, 0, -8);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else {
        // Flecha clásica
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, 14);
        ctx.lineTo(4.2, 10.6);
        ctx.lineTo(10.2, 10.2);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }

      // Etiqueta con el nombre del participante
      ctx.font = '600 10.5px system-ui, -apple-system, "Segoe UI", sans-serif';
      const tw = ctx.measureText(cur.name).width;
      const lx = 11;
      const ly = 13;
      const pw = tw + 10;
      const ph = 18;
      ctx.fillStyle = cur.color;
      ctx.beginPath();
      ctx.roundRect(lx, ly, pw, ph, 5);
      ctx.fill();
      ctx.fillStyle = "#0b0d12";
      ctx.fillText(cur.name, lx + 5, ly + 12.5);

      ctx.restore();
    }
  }

  dispose(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.ro?.disconnect();
    this.canvas.remove();
  }
}
