import { clamp01 } from "../core/math";

/**
 * Punta de pincel ráster: un mapa de ALFA (cobertura) que se estampa a lo largo
 * del trazo. El color del mapa es irrelevante —solo cuenta su canal alfa—,
 * porque `tintTip` lo recolorea con `source-in` al color del pincel.
 *
 * Pirámide de 2 niveles (`full = 256 px` y `mid = 64 px`): evita el aliasing al
 * reducir puntas grandes sin caer nunca a un mip pequeño borroso (16 px) ni
 * provocar saltos de nitidez en pinceles finos/medianos (4–48 px).
 */

/** Resolución del mapa de punta procedural (px). */
export const TIP_RES = 256;

/** Pirámide de niveles pre-reducidos de una punta ya teñida. */
export interface TipPyramid {
  /** Nivel completo (resolución original de la punta, ej. 256 px o ABR). */
  full: HTMLCanvasElement;
  /** Nivel medio (≤ 64 px) para pinceles finos y medianos (≤ 48 px de diámetro). */
  mid: HTMLCanvasElement;
}

const roundTipCache = new Map<number, HTMLCanvasElement>();

/**
 * Punta redonda procedural tipo Photoshop: núcleo limpio hasta `hardness` y
 * borde antialias ceñido (sin halo tenue ancho que se endurece en escalones al
 * solapar varias estampas).
 */
export function makeRoundTip(hardness: number): HTMLCanvasElement {
  const h = clamp01(hardness);
  const key = Math.round(h * 100);
  const cached = roundTipCache.get(key);
  if (cached) return cached;

  const d = TIP_RES;
  const c = document.createElement("canvas");
  c.width = d;
  c.height = d;
  const g = c.getContext("2d");
  if (!g) throw new Error("Canvas 2D no disponible");

  const r = d / 2;
  const maxR = r - 1.5;
  // Mapeo tipo Photoshop: dureza alta (0.8..1.0) mantiene un borde AA limpio y ceñido.
  const inner = Math.min(0.975, Math.max(0.0001, h * 0.975));
  const grad = g.createRadialGradient(r, r, 0, r, r, maxR);
  grad.addColorStop(0, "rgba(0,0,0,1)");
  grad.addColorStop(inner, "rgba(0,0,0,1)");
  const span = 1 - inner;
  if (span > 0.03) {
    // Caída cosenoidal suave para pinceles blandos (sin bandas).
    for (let i = 1; i <= 4; i++) {
      const u = i / 5;
      const a = 0.5 * (1 + Math.cos(Math.PI * u));
      grad.addColorStop(inner + span * u, `rgba(0,0,0,${a.toFixed(4)})`);
    }
  }
  grad.addColorStop(1, "rgba(0,0,0,0)");

  g.fillStyle = grad;
  g.beginPath();
  g.arc(r, r, maxR, 0, Math.PI * 2);
  g.fill();

  if (roundTipCache.size > 32) roundTipCache.clear();
  roundTipCache.set(key, c);
  return c;
}

const tintedCache = new WeakMap<HTMLCanvasElement, Map<string, TipPyramid>>();

function downsample(src: HTMLCanvasElement, targetSize: number): HTMLCanvasElement {
  if (src.width <= targetSize && src.height <= targetSize) return src;
  const scale = targetSize / Math.max(src.width, src.height);
  const w = Math.max(1, Math.round(src.width * scale));
  const h = Math.max(1, Math.round(src.height * scale));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d");
  if (!g) return src;
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.drawImage(src, 0, 0, w, h);
  return c;
}

/**
 * Recolorea un mapa de punta (alfa) al color dado y devuelve su pirámide mipmap
 * cacheada por `(tip, color)` para evitar recrear lienzos en cada trazo.
 */
export function tintTipPyramid(tip: HTMLCanvasElement, color: string): TipPyramid {
  let byColor = tintedCache.get(tip);
  if (!byColor) {
    byColor = new Map();
    tintedCache.set(tip, byColor);
  }
  const hit = byColor.get(color);
  if (hit) return hit;

  const full = document.createElement("canvas");
  full.width = tip.width;
  full.height = tip.height;
  const g = full.getContext("2d");
  if (!g) throw new Error("Canvas 2D no disponible");
  g.drawImage(tip, 0, 0);
  g.globalCompositeOperation = "source-in";
  g.fillStyle = color;
  g.fillRect(0, 0, full.width, full.height);

  // Reducción progresiva en 2 pasos (256 → 128 → 64) para antialiasing óptimo.
  const m128 = full.width > 128 || full.height > 128 ? downsample(full, 128) : full;
  const mid = downsample(m128, 64);
  const pyr: TipPyramid = { full, mid };

  if (byColor.size > 16) byColor.clear();
  byColor.set(color, pyr);
  return pyr;
}

/** Recolorea un mapa de punta (alfa) al color dado, conservando su alfa. */
export function tintTip(tip: HTMLCanvasElement, color: string): HTMLCanvasElement {
  return tintTipPyramid(tip, color).full;
}

/** Elige el nivel de mipmap óptimo para un diámetro dado en píxeles. */
export function pickTipMip(pyr: TipPyramid, diameterPx: number): HTMLCanvasElement {
  return diameterPx <= 48 ? pyr.mid : pyr.full;
}
