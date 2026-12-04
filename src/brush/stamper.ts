import { clamp01 } from "../core/math";
import { Rng } from "../core/rng";
import { pickTipMip, type TipPyramid } from "./tip";
import { fillLinearRibbon, fillQuadraticRibbon } from "./ribbon-raster";

/**
 * Estampado ráster incremental, en vivo.
 *
 * Un trazo de pincel ráster se construye estampa a estampa MIENTRAS el lápiz se
 * mueve, no al soltar: por eso el estado (acumulador de separación, última
 * huella, RNG de las dinámicas) vive en un objeto `RasterStroke` que el editor
 * alimenta con cada tramo nuevo.
 *
 * Interpolación por curva Bézier cuadrática de puntos medios (`mid0 → p1 → mid1`):
 * - Propiedad de envolvente convexa: NUNCA produce sobreimpulsos, bultos ni
 *   ondulaciones en picos cerrados (zig-zags rápidos) ni en diagonales con
 *   espaciado desigual de muestras (a diferencia de Catmull-Rom uniforme).
 * - Continua C¹ en todas las curvas suaves.
 */

export interface RasterDab {
  /** Centro en px del lienzo de la capa. */
  x: number;
  y: number;
  /** Radio en px del lienzo de la capa. */
  r: number;
  /** Presión 0..1 de esta estampa (para modular flow/opacity si hay pressure control). */
  p?: number;
}

export interface RasterStrokeOptions {
  /** Punta ya teñida al color del pincel (su alfa es la cobertura). */
  tintedTip: HTMLCanvasElement;
  /** Pirámide mipmap opcional de la punta teñida (más nitidez y velocidad). */
  tipPyramid?: TipPyramid;
  /** Color CSS del pincel (para estampado analítico antialias en punta redonda dura). */
  color?: string;
  /** True si la punta es redonda procedural dura (usa `arc()` analítico subpíxel). */
  proceduralHardRound?: boolean;
  /** Buffer externo reciclable del tamaño del lienzo (evita asignar canvas nuevos). */
  reuseBuffer?: HTMLCanvasElement;
  /** Flujo por estampa (0..1). */
  flow: number;
  /** Separación entre estampas, fracción del diámetro (>0; 0.1 = 10%). */
  spacing: number;
  /** Ángulo base de la punta (radianes). */
  angle: number;
  /** Redondez de la punta (0..1; 1 = redonda, <1 = achatada → caligráfica). */
  roundness: number;
  /** El ángulo sigue a la dirección del trazo (se suma al ángulo base). */
  angleFollow: boolean;
  /** Jitter de tamaño (0..1): reduce el radio al azar hasta ese tanto. */
  sizeJitter: number;
  /** Jitter de ángulo (0..1): ±ese tanto de media vuelta al azar por huella. */
  angleJitter: number;
  /** Jitter de redondez (0..1). */
  roundnessJitter: number;
  /** Jitter de flujo (0..1). */
  flowJitter: number;
  /** Jitter de opacidad por estampa (0..1). */
  opacityJitter: number;
  /** Cuánto la presión modula la opacidad por estampa (0..1). */
  pressureOpacity: number;
  /** Cuánto la presión modula el flujo por estampa (0..1). */
  pressureFlow: number;
  /** Dispersión: radio de desplazamiento al azar, en diámetros. */
  scatter: number;
  /** Huellas por punto de muestreo (1..). */
  scatterCount: number;
  /** Semilla del RNG de las dinámicas. */
  seed: number;
}

/** Búfer temporal reutilizable para evaluar curvas Bézier sin asignaciones GC. */
const SCRATCH_X = new Float64Array(64);
const SCRATCH_Y = new Float64Array(64);

export class RasterStroke {
  /** Buffer propio del trazo: el editor lo compone sobre la capa a `opacity`. */
  readonly buffer: HTMLCanvasElement;
  private bg: CanvasRenderingContext2D;
  private o: RasterStrokeOptions;
  private rng: Rng;
  private spacing: number;
  private useRibbon: boolean;
  private acc = 0;

  // Estado de la curva Bézier cuadrática de puntos medios:
  // `lastMid` es el punto final ya estampado; `ctrl` es el vértice de control pendiente.
  private lastMid: RasterDab | null = null;
  private ctrl: RasterDab | null = null;

  // Caja acumulada de todo el trazo (en px del buffer).
  minX = Infinity;
  minY = Infinity;
  maxX = -Infinity;
  maxY = -Infinity;

  // Caja sucia INCREMENTAL: solo lo estampado desde la última recomposición.
  private incMinX = Infinity;
  private incMinY = Infinity;
  private incMaxX = -Infinity;
  private incMaxY = -Infinity;

  constructor(width: number, height: number, opts: RasterStrokeOptions) {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    let buf: HTMLCanvasElement;
    if (opts.reuseBuffer) {
      buf = opts.reuseBuffer;
      if (buf.width !== w || buf.height !== h) {
        buf.width = w;
        buf.height = h;
      }
    } else {
      buf = document.createElement("canvas");
      buf.width = w;
      buf.height = h;
    }
    const bg = buf.getContext("2d");
    if (!bg) throw new Error("Canvas 2D no disponible");
    bg.setTransform(1, 0, 0, 1, 0, 0);
    bg.globalAlpha = 1;
    bg.globalCompositeOperation = "source-over";
    bg.imageSmoothingEnabled = true;
    bg.imageSmoothingQuality = "high";
    if (opts.reuseBuffer) {
      bg.clearRect(0, 0, w, h);
    }
    this.buffer = buf;
    this.bg = bg;
    this.o = opts;
    this.rng = new Rng(opts.seed);
    this.spacing = Math.max(0.01, opts.spacing);
    this.useRibbon = Boolean(
      opts.proceduralHardRound &&
        opts.color &&
        opts.roundness >= 0.99 &&
        opts.scatter <= 0 &&
        opts.scatterCount <= 1 &&
        opts.sizeJitter <= 0 &&
        opts.roundnessJitter <= 0 &&
        opts.flowJitter <= 0 &&
        opts.opacityJitter <= 0 &&
        opts.pressureOpacity <= 0 &&
        opts.pressureFlow <= 0 &&
        opts.flow >= 0.8,
    );
  }

  private expandBounds(bx0: number, by0: number, bx1: number, by1: number): void {
    if (bx0 < this.minX) this.minX = bx0;
    if (by0 < this.minY) this.minY = by0;
    if (bx1 > this.maxX) this.maxX = bx1;
    if (by1 > this.maxY) this.maxY = by1;
    if (bx0 < this.incMinX) this.incMinX = bx0;
    if (by0 < this.incMinY) this.incMinY = by0;
    if (bx1 > this.incMaxX) this.incMaxX = bx1;
    if (by1 > this.incMaxY) this.incMaxY = by1;
  }

  /** ¿Se ha estampado algo en este trazo? */
  get dirty(): boolean {
    return this.maxX > this.minX && this.maxY > this.minY;
  }

  /** ¿Hay estampas nuevas pendientes de componer sobre la capa? */
  get hasPendingDirty(): boolean {
    return this.incMaxX > this.incMinX && this.incMaxY > this.incMinY;
  }

  /** Devuelve y limpia la caja sucia incremental (con 2 px de margen antialias). */
  consumeDirtyRect(): { x0: number; y0: number; x1: number; y1: number } | null {
    if (!this.hasPendingDirty) return null;
    const x0 = Math.max(0, Math.floor(this.incMinX) - 2);
    const y0 = Math.max(0, Math.floor(this.incMinY) - 2);
    const x1 = Math.min(this.buffer.width, Math.ceil(this.incMaxX) + 2);
    const y1 = Math.min(this.buffer.height, Math.ceil(this.incMaxY) + 2);
    this.incMinX = Infinity;
    this.incMinY = Infinity;
    this.incMaxX = -Infinity;
    this.incMaxY = -Infinity;
    if (x1 <= x0 || y1 <= y0) return null;
    return { x0, y0, x1, y1 };
  }

  /** Estampa UNA huella base en (x,y) con radio r, orientada según `dir` (rumbo). */
  private stamp(x: number, y: number, r: number, dir: number, pressure = 1): void {
    if (r <= 0) return;
    const o = this.o;
    const bg = this.bg;
    const count = Math.max(1, Math.round(o.scatterCount));
    const pyr = o.tipPyramid;
    const fallbackTip = o.tintedTip;
    const press = clamp01(pressure);

    for (let i = 0; i < count; i++) {
      let px = x;
      let py = y;
      if (o.scatter > 0) {
        const a = this.rng.next() * Math.PI * 2;
        const d = this.rng.next() * o.scatter * r * 2;
        px += Math.cos(a) * d;
        py += Math.sin(a) * d;
      }
      const rr = o.sizeJitter > 0 ? r * (1 - this.rng.next() * o.sizeJitter) : r;
      if (rr <= 0.2) continue;
      let ang = o.angle + (o.angleFollow ? dir : 0);
      if (o.angleJitter > 0) ang += (this.rng.next() * 2 - 1) * o.angleJitter * Math.PI;
      const round =
        o.roundnessJitter > 0
          ? Math.max(0.05, o.roundness * (1 - this.rng.next() * o.roundnessJitter))
          : o.roundness;

      let flow = o.flow;
      if (o.pressureFlow > 0) flow *= 1 - o.pressureFlow * (1 - press);
      if (o.flowJitter > 0) flow *= 1 - this.rng.next() * o.flowJitter;
      let dabAlpha = flow;
      if (o.pressureOpacity > 0) dabAlpha *= 1 - o.pressureOpacity * (1 - press);
      if (o.opacityJitter > 0) dabAlpha *= 1 - this.rng.next() * o.opacityJitter;

      const diam = rr * 2;
      const tip = pyr ? pickTipMip(pyr, diam) : fallbackTip;
      bg.globalAlpha = clamp01(dabAlpha);

      // Camino rápido: punta redonda sin rotación -> sin save/restore ni transformaciones.
      if (ang === 0 && round >= 0.999) {
        bg.drawImage(tip, px - rr, py - rr, diam, diam);
      } else {
        const c = Math.cos(ang);
        const s = Math.sin(ang);
        const sy = Math.max(0.05, round);
        bg.setTransform(c, s, -s * sy, c * sy, px, py);
        bg.drawImage(tip, -rr, -rr, diam, diam);
        bg.setTransform(1, 0, 0, 1, 0, 0);
      }

      this.expandBounds(px - rr, py - rr, px + rr, py + rr);
    }
  }

  /** Estampa a lo largo de un segmento lineal a → b. */
  private stampLine(a: RasterDab, b: RasterDab): void {
    if (this.useRibbon && this.o.color) {
      // En modo cinta se pinta a alfa=1 en `st.buffer` para que los casquetes
      // entre segmentos jamás se oscurezcan ni formen cuentas/cortes; la opacidad
      // real se aplica una sola vez al componer `st.buffer` sobre la capa.
      const box = fillLinearRibbon(this.bg, a, b, this.o.color, 1);
      if (box) this.expandBounds(box.minX, box.minY, box.maxX, box.maxY);
      return;
    }
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const segLen = Math.hypot(dx, dy);
    if (segLen < 1e-4) return;
    const dir = Math.atan2(dy, dx);
    const pa = a.p ?? 1;
    const pb = b.p ?? 1;
    let traveled = 0;
    let count = 0;
    for (;;) {
      const t0 = traveled / segLen;
      const r0 = a.r + (b.r - a.r) * t0;
      const step = Math.max(0.5, this.spacing * r0 * 2);
      const need = step - this.acc;
      if (traveled + need > segLen) {
        this.acc += segLen - traveled;
        break;
      }
      traveled += need;
      this.acc = 0;
      const t = traveled / segLen;
      this.stamp(a.x + dx * t, a.y + dy * t, a.r + (b.r - a.r) * t, dir, pa + (pb - pa) * t);
      count++;
      if (count > 500) break;
    }
  }

  /** Estampa a lo largo de una curva Bézier cuadrática (p0 → ctrl → p2), sin sobreimpulsos. */
  private stampQuad(p0: RasterDab, ctrl: RasterDab, p2: RasterDab): void {
    if (this.useRibbon && this.o.color) {
      const box = fillQuadraticRibbon(this.bg, p0, ctrl, p2, this.o.color, 1);
      if (box) this.expandBounds(box.minX, box.minY, box.maxX, box.maxY);
      return;
    }
    const chord = Math.hypot(p2.x - p0.x, p2.y - p0.y);
    const polyLen = Math.hypot(ctrl.x - p0.x, ctrl.y - p0.y) + Math.hypot(p2.x - ctrl.x, p2.y - ctrl.y);
    if (polyLen < 1.5 || polyLen - chord < 0.08) {
      // Casi recto o muy corto: tramo recto exacto, sin subdivisiones innecesarias.
      this.stampLine(p0, p2);
      return;
    }

    const avgR = (p0.r + ctrl.r + p2.r) / 3;
    const idealStep = Math.max(0.5, this.spacing * avgR * 2);
    const steps = Math.max(4, Math.min(64, Math.ceil(polyLen / Math.max(idealStep, 1.5))));
    let totalLen = 0;
    let px = p0.x;
    let py = p0.y;
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      const it = 1 - t;
      const x = it * it * p0.x + 2 * it * t * ctrl.x + t * t * p2.x;
      const y = it * it * p0.y + 2 * it * t * ctrl.y + t * t * p2.y;
      totalLen += Math.hypot(x - px, y - py);
      SCRATCH_X[k - 1] = x;
      SCRATCH_Y[k - 1] = y;
      px = x;
      py = y;
    }
    if (totalLen < 1e-4) return;

    const pa = p0.p ?? 1;
    const pb = p2.p ?? 1;
    const fallbackDir = Math.atan2(p2.y - p0.y, p2.x - p0.x);
    let dist = 0;
    let idx = 0;
    let curLen = 0;
    px = p0.x;
    py = p0.y;
    let segStart = 0;
    for (let k = 0; k < steps; k++) {
      const qx = SCRATCH_X[k];
      const qy = SCRATCH_Y[k];
      const seg = Math.hypot(qx - px, qy - py);
      curLen += seg;
      while (true) {
        const tCur = curLen / totalLen;
        const rAtT = p0.r + (p2.r - p0.r) * tCur;
        const step = Math.max(0.5, this.spacing * rAtT * 2);
        const need = step - this.acc;
        if (dist + need > curLen) break;
        dist += need;
        this.acc = 0;
        const f = Math.max(0, Math.min(1, (dist - segStart) / Math.max(seg, 1e-6)));
        const sx = px + (qx - px) * f;
        const sy = py + (qy - py) * f;
        const tAlong = dist / totalLen;
        const pr = pa + (pb - pa) * tAlong;
        const rr = p0.r + (p2.r - p0.r) * tAlong;
        const dir = seg > 1e-4 ? Math.atan2(qy - py, qx - px) : fallbackDir;
        this.stamp(sx, sy, rr, dir, pr);
        idx++;
        if (idx > 500) break;
      }
      segStart = curLen;
      px = qx;
      py = qy;
    }
    this.acc += totalLen - dist;
  }

  /**
   * Prolonga el trazo hasta `p` usando Bézier cuadrática de puntos medios
   * (`lastMid → ctrl → mid(ctrl, p)`): suave en curvas y nítida sin bultos en picos.
   */
  add(p: RasterDab): void {
    if (!this.lastMid) {
      if (this.useRibbon && this.o.color) {
        const r = Math.max(0.35, p.r);
        this.bg.globalAlpha = 1;
        this.bg.fillStyle = this.o.color;
        this.bg.beginPath();
        this.bg.arc(p.x, p.y, r, 0, Math.PI * 2);
        this.bg.fill();
        this.expandBounds(p.x - r, p.y - r, p.x + r, p.y + r);
      } else {
        this.stamp(p.x, p.y, p.r, 0, p.p ?? 1);
      }
      this.lastMid = p;
      this.ctrl = null;
      this.acc = 0;
      return;
    }
    if (!this.ctrl) {
      const mid: RasterDab = {
        x: (this.lastMid.x + p.x) * 0.5,
        y: (this.lastMid.y + p.y) * 0.5,
        r: (this.lastMid.r + p.r) * 0.5,
        p: ((this.lastMid.p ?? 1) + (p.p ?? 1)) * 0.5,
      };
      this.stampLine(this.lastMid, mid);
      this.lastMid = mid;
      this.ctrl = p;
      return;
    }
    const mid: RasterDab = {
      x: (this.ctrl.x + p.x) * 0.5,
      y: (this.ctrl.y + p.y) * 0.5,
      r: (this.ctrl.r + p.r) * 0.5,
      p: ((this.ctrl.p ?? 1) + (p.p ?? 1)) * 0.5,
    };
    this.stampQuad(this.lastMid, this.ctrl, mid);
    this.lastMid = mid;
    this.ctrl = p;
  }

  /** Cierra el último medio tramo hasta el punto final exacto al levantar el lápiz. */
  finish(): void {
    if (this.lastMid && this.ctrl) {
      this.stampLine(this.lastMid, this.ctrl);
      this.lastMid = this.ctrl;
      this.ctrl = null;
    }
  }
}
