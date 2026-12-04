import { hexToRgb } from "../core/color";

/**
 * Sistema de contraste adaptativo para la interfaz flotante (HUD superior y
 * modo Transparente global).
 *
 * A diferencia de `mix-blend-mode: difference` —que pierde contraste sobre
 * grises medios (~50% luminancia) y vira a tonos irreales sobre colores vivos—,
 * este módulo calcula la luminancia relativa WCAG del color real del lienzo y
 * publica tokens CSS (`--adapt-*`) con:
 * - Tinta de alto contraste (oscuro profundo sobre lienzo claro, blanco nítido
 *   sobre lienzo oscuro).
 * - Micro-halo opuesto (`--adapt-halo`) que recorta textos e iconos cuando
 *   cruzan encima de trazos de cualquier color (negro, gris 50%, rojo, blanco).
 * - Superficie ultraligera teñida del propio papel (`--adapt-surface`) para
 *   controles/sectores sin tapar el dibujo detrás.
 */

let lastBg = "";

function srgbToLinear(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** Luminancia relativa WCAG (0 = negro puro, 1 = blanco puro). */
export function relativeLuminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

/**
 * Actualiza los tokens `--adapt-*` y `data-canvas-tone` en `<html>` cuando
 * cambia el color del lienzo. No toca el DOM si el color no cambió.
 */
export function syncAdaptiveContrast(backgroundHex: string): void {
  const key = backgroundHex.toLowerCase();
  if (key === lastBg) return;
  lastBg = key;

  const { r, g, b } = hexToRgb(backgroundHex);
  const lum = relativeLuminance(backgroundHex);
  const isLight = lum >= 0.42;

  const root = document.documentElement;
  root.dataset.canvasTone = isLight ? "light" : "dark";

  if (isLight) {
    root.style.setProperty("--adapt-fg", "#111318");
    root.style.setProperty("--adapt-fg-muted", "rgba(17, 19, 24, 0.72)");
    root.style.setProperty("--adapt-border", "rgba(17, 19, 24, 0.24)");
    root.style.setProperty("--adapt-border-strong", "rgba(17, 19, 24, 0.56)");
    root.style.setProperty("--adapt-halo", `rgba(${r}, ${g}, ${b}, 0.92)`);
    root.style.setProperty("--adapt-halo-strong", "rgba(255, 255, 255, 0.95)");
    root.style.setProperty("--adapt-surface", `rgba(${r}, ${g}, ${b}, 0.48)`);
    root.style.setProperty("--adapt-surface-hover", `rgba(${r}, ${g}, ${b}, 0.72)`);
    root.style.setProperty("--adapt-surface-active", "rgba(29, 104, 184, 0.20)");
    root.style.setProperty("--adapt-accent", "#1b6ec2");
    root.style.setProperty("--adapt-track", "rgba(17, 19, 24, 0.22)");
    root.style.setProperty("--adapt-knob", "#111318");
  } else {
    root.style.setProperty("--adapt-fg", "#f4f6fa");
    root.style.setProperty("--adapt-fg-muted", "rgba(244, 246, 250, 0.74)");
    root.style.setProperty("--adapt-border", "rgba(244, 246, 250, 0.24)");
    root.style.setProperty("--adapt-border-strong", "rgba(244, 246, 250, 0.58)");
    root.style.setProperty("--adapt-halo", `rgba(${r}, ${g}, ${b}, 0.90)`);
    root.style.setProperty("--adapt-halo-strong", "rgba(8, 10, 14, 0.95)");
    root.style.setProperty("--adapt-surface", `rgba(${r}, ${g}, ${b}, 0.46)`);
    root.style.setProperty("--adapt-surface-hover", `rgba(${r}, ${g}, ${b}, 0.70)`);
    root.style.setProperty("--adapt-surface-active", "rgba(107, 184, 255, 0.24)");
    root.style.setProperty("--adapt-accent", "#6bb8ff");
    root.style.setProperty("--adapt-track", "rgba(244, 246, 250, 0.24)");
    root.style.setProperty("--adapt-knob", "#f4f6fa");
  }
}
