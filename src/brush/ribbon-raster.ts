import type { RasterDab } from "./stamper";

/**
 * Rasterizador continuo de cinta analítica (`stampQuadraticRibbon`).
 *
 * Problema del estampado clásico por círculos (`drawImage` / `arc` repetidos):
 * - En curvas finas y rápidas, apilar 10–30 círculos superpuestos endurece el
 *   borde antialias en escalones (dientes de sierra) y cuesta 20–50 llamadas
 *   de dibujo por segmento.
 *
 * Solución:
 * - Evalúa la Bézier cuadrática (`p0 → ctrl → p2`) en pocos vértices suaves,
 *   construye la envolvente continua de ancho variable (lado izquierdo + casquete
 *   final + lado derecho + casquete inicial) y ejecuta UNA sola llamada `fill()`
 *   con el antialiasing analítico subpíxel del motor 2D.
 * - Resultado: curvas tan continuas y limpias como el trazo vectorial o Photoshop,
 *   pintadas directamente sobre el bitmap ráster y varias veces más rápido.
 */

const MAX_STEPS = 16;
const PX = new Float64Array(MAX_STEPS + 1);
const PY = new Float64Array(MAX_STEPS + 1);
const PR = new Float64Array(MAX_STEPS + 1);
const NX = new Float64Array(MAX_STEPS + 1);
const NY = new Float64Array(MAX_STEPS + 1);

export interface RibbonBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * Pinta un segmento de cinta continuo con ancho variable a lo largo de la
 * Bézier cuadrática `p0 → ctrl → p2` en UNA sola llamada `fill()`.
 */
export function fillQuadraticRibbon(
  ctx: CanvasRenderingContext2D,
  p0: RasterDab,
  ctrl: RasterDab,
  p2: RasterDab,
  color: string,
  alpha: number,
): RibbonBounds | null {
  const polyLen =
    Math.hypot(ctrl.x - p0.x, ctrl.y - p0.y) + Math.hypot(p2.x - ctrl.x, p2.y - ctrl.y);
  if (polyLen < 0.05) {
    const r = Math.max(0.35, Math.max(p0.r, p2.r));
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(p2.x, p2.y, r, 0, Math.PI * 2);
    ctx.fill();
    return { minX: p2.x - r, minY: p2.y - r, maxX: p2.x + r, maxY: p2.y + r };
  }

  // Número adaptativo de subdivisiones: suave en curvas largas, mínimo en tramos cortos.
  const chord = Math.hypot(p2.x - p0.x, p2.y - p0.y);
  const bend = polyLen - chord;
  const steps =
    bend < 0.01
      ? 1
      : Math.max(2, Math.min(MAX_STEPS, Math.ceil(Math.sqrt(bend * 6) + polyLen / 18)));

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const it = 1 - t;
    const x = it * it * p0.x + 2 * it * t * ctrl.x + t * t * p2.x;
    const y = it * it * p0.y + 2 * it * t * ctrl.y + t * t * p2.y;
    const r = Math.max(0.35, p0.r + (p2.r - p0.r) * t);
    PX[i] = x;
    PY[i] = y;
    PR[i] = r;
    if (x - r < minX) minX = x - r;
    if (y - r < minY) minY = y - r;
    if (x + r > maxX) maxX = x + r;
    if (y + r > maxY) maxY = y + r;
  }

  // Normales unitarias suaves en cada muestra (derivada exacta de la Bézier cuadrática).
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    let tx = 2 * (1 - t) * (ctrl.x - p0.x) + 2 * t * (p2.x - ctrl.x);
    let ty = 2 * (1 - t) * (ctrl.y - p0.y) + 2 * t * (p2.y - ctrl.y);
    let len = Math.hypot(tx, ty);
    if (len < 1e-5) {
      tx = p2.x - p0.x;
      ty = p2.y - p0.y;
      len = Math.hypot(tx, ty) || 1;
    }
    NX[i] = -ty / len;
    NY[i] = tx / len;
  }

  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.beginPath();

  // Lado izquierdo: 0 → steps
  ctx.moveTo(PX[0] + NX[0] * PR[0], PY[0] + NY[0] * PR[0]);
  for (let i = 1; i <= steps; i++) {
    ctx.lineTo(PX[i] + NX[i] * PR[i], PY[i] + NY[i] * PR[i]);
  }

  // Casquete final semicircular en `steps`
  const aEnd = Math.atan2(NY[steps], NX[steps]);
  ctx.arc(PX[steps], PY[steps], PR[steps], aEnd, aEnd - Math.PI, true);

  // Lado derecho: steps → 0
  for (let i = steps - 1; i >= 0; i--) {
    ctx.lineTo(PX[i] - NX[i] * PR[i], PY[i] - NY[i] * PR[i]);
  }

  // Casquete inicial semicircular en `0`
  const aStart = Math.atan2(-NY[0], -NX[0]);
  ctx.arc(PX[0], PY[0], PR[0], aStart, aStart - Math.PI, true);

  ctx.closePath();
  ctx.fill();

  return { minX, minY, maxX, maxY };
}

/**
 * Pinta un segmento recto de cinta continua `a → b` con ancho variable en 1 `fill()`.
 */
export function fillLinearRibbon(
  ctx: CanvasRenderingContext2D,
  a: RasterDab,
  b: RasterDab,
  color: string,
  alpha: number,
): RibbonBounds | null {
  const mid: RasterDab = {
    x: (a.x + b.x) * 0.5,
    y: (a.y + b.y) * 0.5,
    r: (a.r + b.r) * 0.5,
    p: ((a.p ?? 1) + (b.p ?? 1)) * 0.5,
  };
  return fillQuadraticRibbon(ctx, a, mid, b, color, alpha);
}
