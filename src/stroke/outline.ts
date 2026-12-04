import { TAU } from "../core/math";
import type { Vec2 } from "../core/vec2";
import type { OutlineOptions, Polygon, StrokePoint } from "./types";

const DEFAULT_OPTS: OutlineOptions = { splat: false, arcQuality: 4, caps: true };

/**
 * Reconstruye una curva suave que PASA por los puntos del trazo e inserta
 * puntos intermedios a lo largo de ella (Catmull-Rom centripeto).
 *
 * Es la pieza que falta para que un trazo rapido no se vea como "rectas unidas":
 * cuando mueves rapido, el digitalizador entrega pocos puntos muy separados y el
 * contorno los une con segmentos. Aqui se rellena ese hueco con una curva real,
 * asi la linea queda redonda a cualquier velocidad. Interpola tambien el radio y
 * el resto de atributos, de modo que el ancho sigue variando con suavidad.
 */
export function resampleStroke(points: readonly StrokePoint[]): StrokePoint[] {
  const n = points.length;
  if (n < 3) return points.slice();

  // Espaciado objetivo en unidades de mundo, ligado al grosor local: trazos
  // finos se subdividen mas fino, los gruesos no necesitan tanto detalle.
  const out: StrokePoint[] = [points[0]];
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i === 0 ? 0 : i - 1];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2 < n ? i + 2 : n - 1];

    const segLen = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const r = Math.min(p1.r, p2.r);
    // Solo subdivide saltos reales (mouse o trazos rápidos); a 120–240 Hz los
    // puntos ya vienen cerca y subdividir cada 0.5 px multiplicaba los vértices 4x.
    const spacing = Math.max(1.6, r * 0.45);
    const steps = segLen <= spacing * 1.25 ? 1 : Math.max(1, Math.min(48, Math.ceil(segLen / spacing)));
    if (steps <= 1) {
      out.push(p2);
      continue;
    }
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      out.push(catmull(p0, p1, p2, p3, t));
    }
  }
  return out;
}

/** Catmull-Rom (tension 0.5) para posicion + atributos de un StrokePoint. */
function catmull(
  p0: StrokePoint,
  p1: StrokePoint,
  p2: StrokePoint,
  p3: StrokePoint,
  t: number,
): StrokePoint {
  const t2 = t * t;
  const t3 = t2 * t;
  const h = (a: number, b: number, c: number, d: number): number =>
    0.5 *
    (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
  return {
    x: h(p0.x, p1.x, p2.x, p3.x),
    y: h(p0.y, p1.y, p2.y, p3.y),
    r: Math.max(0.03, h(p0.r, p1.r, p2.r, p3.r)),
    p: p1.p + (p2.p - p1.p) * t,
    v: p1.v + (p2.v - p1.v) * t,
    a: p1.a + (p2.a - p1.a) * t,
    t: p1.t + (p2.t - p1.t) * t,
  };
}


/** Inserta puntos de arco con barrido explícito `sweep` (sin envolver ±π por redondeo). */
const sweepArc = (
  out: Polygon,
  cx: number,
  cy: number,
  r: number,
  a0: number,
  sweep: number,
  quality: number,
): void => {
  const steps = Math.max(1, Math.ceil((Math.abs(sweep) / (Math.PI / 2)) * quality));
  for (let i = 1; i < steps; i++) {
    const a = a0 + (sweep * i) / steps;
    out.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
  }
};

const arcPoints = (
  out: Polygon,
  cx: number,
  cy: number,
  r: number,
  a0: number,
  a1: number,
  quality: number,
): void => {
  let sweep = a1 - a0;
  while (sweep > Math.PI) sweep -= TAU;
  while (sweep < -Math.PI) sweep += TAU;
  sweepArc(out, cx, cy, r, a0, sweep, quality);
};

const circlePolygon = (p: StrokePoint, quality: number): Polygon => {
  const steps = Math.max(8, quality * 4);
  const out: Polygon = [];
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * TAU;
    out.push({ x: p.x + Math.cos(a) * p.r, y: p.y + Math.sin(a) * p.r });
  }
  return out;
};

/**
 * Genera el contorno cerrado de un trazo de ancho variable.
 *
 * Se recorre el lado izquierdo hacia delante, se cierra con el casquete final,
 * se vuelve por el lado derecho y se cierra con el casquete inicial. En los
 * vertices exteriores se insertan arcos (union redonda real); los solapes del
 * lado interior los resuelve el relleno nonzero, que es mas rapido y robusto
 * que calcular las autointersecciones.
 */
/**
 * Suavizado espacial sin latencia (Laplaciano preservando esquinas y extremos).
 *
 * A diferencia de un filtro temporal (EMA/cuerda), NO retrasa la punta del lápiz:
 * los extremos `0` y `n-1` quedan intactos en la posición exacta del cursor, y
 * solo se limpian las micro-ondulaciones de los vértices interiores detrás de la
 * punta. Si hay una esquina marcada (`dot < 0.2`), el peso cae a 0 para no
 * redondear ángulos intencionales.
 */
function smoothCenterline(points: readonly StrokePoint[], passes = 2): StrokePoint[] {
  const n = points.length;
  if (n < 3) return points.slice();
  let cur: StrokePoint[] = points.slice();
  for (let pass = 0; pass < passes; pass++) {
    const next: StrokePoint[] = new Array(n);
    next[0] = cur[0];
    next[n - 1] = cur[n - 1];
    for (let i = 1; i < n - 1; i++) {
      const a = cur[i - 1];
      const b = cur[i];
      const c = cur[i + 1];
      const dx1 = b.x - a.x;
      const dy1 = b.y - a.y;
      const dx2 = c.x - b.x;
      const dy2 = c.y - b.y;
      const l1 = Math.hypot(dx1, dy1);
      const l2 = Math.hypot(dx2, dy2);
      // Preserva esquinas agudas: cuando el giro es muy cerrado, no suaviza ese vértice.
      let w = 0.5;
      if (l1 > 1e-4 && l2 > 1e-4) {
        const dot = (dx1 * dx2 + dy1 * dy2) / (l1 * l2);
        if (dot < 0.25) w = Math.max(0, ((dot + 0.35) / 0.6) * 0.35);
      }
      const mx = (a.x + c.x) * 0.5;
      const my = (a.y + c.y) * 0.5;
      const mr = (a.r + c.r) * 0.5;
      next[i] = {
        x: b.x + (mx - b.x) * w,
        y: b.y + (my - b.y) * w,
        r: Math.max(0.03, b.r + (mr - b.r) * (w * 0.6)),
        p: b.p,
        v: b.v,
        a: b.a,
        t: b.t,
      };
    }
    cur = next;
  }
  return cur;
}

export function strokeOutline(points: readonly StrokePoint[], options?: Partial<OutlineOptions>): Polygon {
  const opts = { ...DEFAULT_OPTS, ...options };
  // Splat es intencionadamente facetado; el resto aplica suavizado espacial sin
  // latencia detrás de la punta + Catmull-Rom centrípeto para curvas limpias.
  const base = opts.splat ? points : resampleStroke(smoothCenterline(points, 2));
  const pts = dedupe(base);
  if (pts.length === 0) return [];
  if (pts.length === 1) return circlePolygon(pts[0], opts.arcQuality);

  const n = pts.length;
  const dirs: Vec2[] = new Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1].x - pts[i].x;
    const dy = pts[i + 1].y - pts[i].y;
    const l = Math.hypot(dx, dy) || 1;
    dirs[i] = { x: dx / l, y: dy / l };
  }

  const left: Polygon = [];
  const right: Polygon = [];
  const q = opts.splat ? 1 : Math.max(3, opts.arcQuality);

  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const dIn = dirs[Math.max(0, i - 1)];
    const dOut = dirs[Math.min(n - 2, i)];
    const aIn = Math.atan2(dIn.x, -dIn.y); // angulo de la normal izquierda
    const aOut = Math.atan2(dOut.x, -dOut.y);
    const turn = dIn.x * dOut.y - dIn.y * dOut.x;
    const dot = dIn.x * dOut.x + dIn.y * dOut.y;
    // Solo es tramo recto si va hacia adelante (dot > 0.95); en giros de ~180°
    // sin(θ) también es ~0 pero dot ≈ -1 y sí necesita arco completo de unión.
    const straight = dot > 0.95 && Math.abs(turn) < 0.08 && i > 0 && i < n - 1;

    if (straight) {
      // Tramo casi recto: un solo vértice por lado (reduce ~50% de vértices en trazos largos).
      left.push({ x: p.x + Math.cos(aOut) * p.r, y: p.y + Math.sin(aOut) * p.r });
      const bOut = aOut + Math.PI;
      right.push({ x: p.x + Math.cos(bOut) * p.r, y: p.y + Math.sin(bOut) * p.r });
    } else {
      left.push({ x: p.x + Math.cos(aIn) * p.r, y: p.y + Math.sin(aIn) * p.r });
      if (!opts.splat && (turn < -0.08 || dot <= 0) && i > 0 && i < n - 1) {
        arcPoints(left, p.x, p.y, p.r, aIn, aOut, q);
      }
      left.push({ x: p.x + Math.cos(aOut) * p.r, y: p.y + Math.sin(aOut) * p.r });

      const bIn = aIn + Math.PI;
      const bOut = aOut + Math.PI;
      right.push({ x: p.x + Math.cos(bIn) * p.r, y: p.y + Math.sin(bIn) * p.r });
      if (!opts.splat && (turn > 0.08 || dot <= 0) && i > 0 && i < n - 1) {
        arcPoints(right, p.x, p.y, p.r, bIn, bOut, q);
      }
      right.push({ x: p.x + Math.cos(bOut) * p.r, y: p.y + Math.sin(bOut) * p.r });
    }
  }

  const poly: Polygon = left;
  const end = pts[n - 1];
  const dEnd = dirs[n - 2];
  const aEnd = Math.atan2(dEnd.x, -dEnd.y);
  // Barrido explícito `-Math.PI`: nunca se invierte hacia dentro por error de punto flotante.
  if (opts.caps && !opts.splat) sweepArc(poly, end.x, end.y, end.r, aEnd, -Math.PI, q);

  for (let i = right.length - 1; i >= 0; i--) poly.push(right[i]);

  const start = pts[0];
  const dStart = dirs[0];
  const aStart = Math.atan2(dStart.x, -dStart.y);
  if (opts.caps && !opts.splat) {
    sweepArc(poly, start.x, start.y, start.r, aStart + Math.PI, -Math.PI, q);
  }
  return poly;
}

/** Quita puntos coincidentes y micro-bucles (picos de 1-2px como los de la captura). */
function dedupe(points: readonly StrokePoint[]): StrokePoint[] {
  // 1. Colinealidad / coincidencia
  const tmp: StrokePoint[] = [];
  for (const p of points) {
    const last = tmp[tmp.length - 1];
    if (last && Math.hypot(p.x - last.x, p.y - last.y) < 1e-4) {
      if (p.r > last.r) tmp[tmp.length - 1] = p;
      continue;
    }
    tmp.push(p);
  }
  if (tmp.length < 4) return tmp;
  // 2. Suprime bucles de < ~2 diámetros: un cruce con una lazada mínima queda
  // como pico de 2 segmentos que entran y salen casi por el mismo sitio.
  // Si la cuerda del bucle es menor que 1.8× el radio local, lo aplana.
  const out: StrokePoint[] = [tmp[0], tmp[1]];
  for (let i = 2; i < tmp.length; i++) {
    const a = out[out.length - 2];
    const b = out[out.length - 1];
    const c = tmp[i];
    const chord = Math.hypot(c.x - a.x, c.y - a.y);
    const r = Math.min(a.r, b.r, c.r);
    if (chord < r * 1.8) {
      // Reemplaza b por el promedio de a..c (suaviza el gancho)
      out[out.length - 1] = {
        x: (a.x + b.x + c.x) / 3,
        y: (a.y + b.y + c.y) / 3,
        r: (a.r + b.r + c.r) / 3,
        p: (a.p + b.p + c.p) / 3,
        v: (a.v + b.v + c.v) / 3,
        a: (a.a + b.a + c.a) / 3,
        t: b.t,
      };
      continue;
    }
    out.push(c);
  }
  return out;
}

/** Path2D con suavizado por puntos medios (silueta continua, sin facetas). */
export function polygonToPath2D(poly: Polygon, smooth = true): Path2D {
  const path = new Path2D();
  const n = poly.length;
  if (n < 2) return path;
  if (!smooth || n < 4) {
    path.moveTo(poly[0].x, poly[0].y);
    for (let i = 1; i < n; i++) path.lineTo(poly[i].x, poly[i].y);
    path.closePath();
    return path;
  }
  const mid = (a: Vec2, b: Vec2): Vec2 => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  let prev = mid(poly[n - 1], poly[0]);
  path.moveTo(prev.x, prev.y);
  for (let i = 0; i < n; i++) {
    const cur = poly[i];
    const next = poly[(i + 1) % n];
    const m = mid(cur, next);
    path.quadraticCurveTo(cur.x, cur.y, m.x, m.y);
    prev = m;
  }
  path.closePath();
  return path;
}

/** Misma silueta, en sintaxis de path SVG. */
export function polygonToSvgPath(poly: Polygon, smooth = true, digits = 2): string {
  const n = poly.length;
  if (n < 2) return "";
  const f = (v: number): string => {
    const s = v.toFixed(digits);
    return s.replace(/\.?0+$/, "") || "0";
  };
  if (!smooth || n < 4) {
    let d = `M ${f(poly[0].x)} ${f(poly[0].y)}`;
    for (let i = 1; i < n; i++) d += ` L ${f(poly[i].x)} ${f(poly[i].y)}`;
    return d + " Z";
  }
  const mid = (a: Vec2, b: Vec2): Vec2 => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const first = mid(poly[n - 1], poly[0]);
  let d = `M ${f(first.x)} ${f(first.y)}`;
  for (let i = 0; i < n; i++) {
    const cur = poly[i];
    const next = poly[(i + 1) % n];
    const m = mid(cur, next);
    d += ` Q ${f(cur.x)} ${f(cur.y)} ${f(m.x)} ${f(m.y)}`;
  }
  return d + " Z";
}

/** Centro de linea como polilinea suave (modo relleno de Alchemy). */
export function centerlinePath2D(points: readonly StrokePoint[], close: boolean): Path2D {
  const path = new Path2D();
  if (points.length === 0) return path;
  path.moveTo(points[0].x, points[0].y);
  if (points.length < 3) {
    for (let i = 1; i < points.length; i++) path.lineTo(points[i].x, points[i].y);
  } else {
    for (let i = 1; i < points.length - 1; i++) {
      const mx = (points[i].x + points[i + 1].x) / 2;
      const my = (points[i].y + points[i + 1].y) / 2;
      path.quadraticCurveTo(points[i].x, points[i].y, mx, my);
    }
    const last = points[points.length - 1];
    path.lineTo(last.x, last.y);
  }
  if (close) path.closePath();
  return path;
}

export function centerlineSvgPath(points: readonly StrokePoint[], close: boolean, digits = 2): string {
  if (points.length === 0) return "";
  const f = (v: number): string => {
    const s = v.toFixed(digits);
    return s.replace(/\.?0+$/, "") || "0";
  };
  let d = `M ${f(points[0].x)} ${f(points[0].y)}`;
  if (points.length < 3) {
    for (let i = 1; i < points.length; i++) d += ` L ${f(points[i].x)} ${f(points[i].y)}`;
  } else {
    for (let i = 1; i < points.length - 1; i++) {
      const mx = (points[i].x + points[i + 1].x) / 2;
      const my = (points[i].y + points[i + 1].y) / 2;
      d += ` Q ${f(points[i].x)} ${f(points[i].y)} ${f(mx)} ${f(my)}`;
    }
    const last = points[points.length - 1];
    d += ` L ${f(last.x)} ${f(last.y)}`;
  }
  return close ? d + " Z" : d;
}

/** Caja envolvente de un contorno. */
export function polygonBounds(poly: Polygon): { x: number; y: number; w: number; h: number } {
  if (poly.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of poly) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}
