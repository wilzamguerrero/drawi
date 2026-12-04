import { clamp, lerp } from "../core/math";

/**
 * Predictor cinemático propio de baja latencia (independiente de `getPredictedEvents`).
 *
 * Alimentado por las muestras reales de `pointerrawupdate` / `pointermove`,
 * estima velocidad y curvatura para proyectar un arco corto (por defecto ~12 ms)
 * que compensa la espera hasta el siguiente `rAF` + escaneo de pantalla.
 *
 * Reglas anti-temblor y anti-sobreimpulso:
 * - Si el lápiz va lento (< 0.10 px/ms), no predice nada (cero ruido en detalles).
 * - Si detecta un giro brusco o pico de zig-zag (`dot < 0.65`), reduce o anula
 *   la proyección para no pasarse jamás de una esquina.
 * - El tramo predicho NUNCA se consolida: vive solo en la capa temporal húmeda.
 */

export interface PredictedTipPoint {
  x: number;
  y: number;
  r: number;
}

interface KinematicSample {
  x: number;
  y: number;
  r: number;
  t: number;
}

export class KinematicPredictor {
  /** Horizonte de predicción en milisegundos (cubre espera rAF + compositor). */
  horizonMs = 12;
  /** Tope máximo de proyección en píxeles de pantalla. */
  maxReachScreenPx = 28;

  private history: KinematicSample[] = [];
  private vx = 0;
  private vy = 0;
  private prevDirX = 0;
  private prevDirY = 0;
  private hasDir = false;

  reset(): void {
    this.history.length = 0;
    this.vx = 0;
    this.vy = 0;
    this.prevDirX = 0;
    this.prevDirY = 0;
    this.hasDir = false;
  }

  /** Registra una muestra real (en coordenadas de mundo) y actualiza la cinemática. */
  push(x: number, y: number, r: number, t: number): void {
    const prev = this.history.length > 0 ? this.history[this.history.length - 1] : null;
    if (prev) {
      const dt = clamp(t - prev.t, 1, 40);
      const dx = x - prev.x;
      const dy = y - prev.y;
      const dist = Math.hypot(dx, dy);
      const ivx = dx / dt;
      const ivy = dy / dt;
      // Mezcla rápida para responder al instante sin copiar ruido de un solo dt.
      const k = 1 - Math.exp(-dt / 10);
      this.vx = lerp(this.vx, ivx, k);
      this.vy = lerp(this.vy, ivy, k);
      if (dist > 1e-3) {
        this.prevDirX = dx / dist;
        this.prevDirY = dy / dist;
        this.hasDir = true;
      }
    }
    this.history.push({ x, y, r, t });
    if (this.history.length > 4) this.history.shift();
  }

  /**
   * Genera de 0 a `steps` puntos predichos en coordenadas de mundo desde el
   * último punto registrado. Devuelve arreglo vacío en reposo o picos cerrados.
   */
  predict(zoom: number, steps = 4): PredictedTipPoint[] {
    const n = this.history.length;
    if (n < 2 || !this.hasDir) return [];
    const last = this.history[n - 1];
    const speedWorld = Math.hypot(this.vx, this.vy);
    const speedScreen = speedWorld * zoom;
    // En trazos lentos/detalle no predecir para no meter temblor.
    if (speedScreen < 0.12) return [];

    // Detector de esquina / pico de zig-zag: compara dirección de los últimos 2 segmentos.
    let turnFactor = 1;
    if (n >= 3) {
      const a = this.history[n - 3];
      const b = this.history[n - 2];
      const c = last;
      const d1x = b.x - a.x;
      const d1y = b.y - a.y;
      const d2x = c.x - b.x;
      const d2y = c.y - b.y;
      const l1 = Math.hypot(d1x, d1y);
      const l2 = Math.hypot(d2x, d2y);
      if (l1 > 1e-3 && l2 > 1e-3) {
        const dot = (d1x * d2x + d1y * d2y) / (l1 * l2);
        // Si gira > ~50° (zig-zag), corta la predicción para no sobrepasar el pico.
        if (dot < 0.65) return [];
        turnFactor = clamp((dot - 0.65) / 0.35, 0, 1);
      }
    }

    const dirX = this.vx / speedWorld;
    const dirY = this.vy / speedWorld;
    const align = dirX * this.prevDirX + dirY * this.prevDirY;
    if (align < 0.5) return [];

    const maxReachWorld = this.maxReachScreenPx / Math.max(zoom, 1e-4);
    const reach = Math.min(maxReachWorld, speedWorld * this.horizonMs * turnFactor);
    if (reach * zoom < 1.2) return [];

    const out: PredictedTipPoint[] = [];
    for (let i = 1; i <= steps; i++) {
      const u = i / steps;
      out.push({
        x: last.x + dirX * reach * u,
        y: last.y + dirY * reach * u,
        r: Math.max(0.2, last.r * lerp(1, 0.72, u)),
      });
    }
    return out;
  }
}
