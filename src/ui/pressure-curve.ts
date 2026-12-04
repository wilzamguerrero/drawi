import { clamp, shapeCurve } from "../core/math";
import { el, setClass } from "./dom";

/**
 * Editor visual e interactivo de la curva de presión del lápiz (estilo Magma).
 *
 * Muestra la función exacta `shapeCurve(x, pressureCurve)` que usa el motor:
 * - Valores negativos (-1..0): curva convexa ("Suave"), responde antes con poca presión.
 * - 0: respuesta lineal ("Media").
 * - Valores positivos (0..1): curva cóncava ("Fuerte"), exige más presión.
 *
 * Incluye presets rápidos (Suave / Media / Fuerte / Restablecer) y un punto
 * central arrastrable directamente sobre la gráfica.
 */
export class PressureCurveWidget {
  readonly el: HTMLElement;
  private value: number;
  private pathEl: SVGPathElement;
  private handleEl: SVGCircleElement;
  private readEl: HTMLElement;
  private presetBtns: Array<{ key: string; val: number; btn: HTMLButtonElement }> = [];

  private readonly W = 236;
  private readonly H = 128;
  private readonly PAD_L = 24;
  private readonly PAD_R = 10;
  private readonly PAD_T = 10;
  private readonly PAD_B = 20;

  constructor(initial: number, private onChange: (curve: number) => void) {
    this.value = clamp(initial, -1, 1);

    const presets: Array<[string, string, number]> = [
      ["soft", "Suave", -0.55],
      ["medium", "Media", 0],
      ["hard", "Fuerte", 0.55],
    ];
    const presetRow = el("div", { class: "pcurve-presets" });
    for (const [key, label, val] of presets) {
      const btn = el("button", { class: "pcurve-preset", type: "button", text: label });
      btn.addEventListener("click", () => {
        this.apply(val);
      });
      this.presetBtns.push({ key, val, btn });
      presetRow.appendChild(btn);
    }
    const resetBtn = el("button", { class: "pcurve-reset", type: "button", text: "Restablecer" });
    resetBtn.addEventListener("click", () => this.apply(0));
    presetRow.appendChild(resetBtn);

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("class", "pcurve-svg");
    svg.setAttribute("viewBox", `0 0 ${this.W} ${this.H}`);

    const gx0 = this.PAD_L;
    const gy0 = this.PAD_T;
    const gw = this.W - this.PAD_L - this.PAD_R;
    const gh = this.H - this.PAD_T - this.PAD_B;

    // Rejilla 4x4
    for (let i = 0; i <= 4; i++) {
      const x = gx0 + (gw * i) / 4;
      const y = gy0 + (gh * i) / 4;
      const vl = document.createElementNS(svgNS, "line");
      vl.setAttribute("x1", String(x));
      vl.setAttribute("y1", String(gy0));
      vl.setAttribute("x2", String(x));
      vl.setAttribute("y2", String(gy0 + gh));
      vl.setAttribute("class", "pcurve-grid");
      svg.appendChild(vl);

      const hl = document.createElementNS(svgNS, "line");
      hl.setAttribute("x1", String(gx0));
      hl.setAttribute("y1", String(y));
      hl.setAttribute("x2", String(gx0 + gw));
      hl.setAttribute("y2", String(y));
      hl.setAttribute("class", "pcurve-grid");
      svg.appendChild(hl);
    }

    // Diagonal de referencia (lineal)
    const diag = document.createElementNS(svgNS, "line");
    diag.setAttribute("x1", String(gx0));
    diag.setAttribute("y1", String(gy0 + gh));
    diag.setAttribute("x2", String(gx0 + gw));
    diag.setAttribute("y2", String(gy0));
    diag.setAttribute("class", "pcurve-ref");
    svg.appendChild(diag);

    // Etiquetas de ejes
    const mkText = (x: number, y: number, txt: string, anchor = "middle"): SVGTextElement => {
      const t = document.createElementNS(svgNS, "text");
      t.setAttribute("x", String(x));
      t.setAttribute("y", String(y));
      t.setAttribute("text-anchor", anchor);
      t.setAttribute("class", "pcurve-axis");
      t.textContent = txt;
      return t;
    };
    svg.appendChild(mkText(gx0 - 4, gy0 + 4, "100", "end"));
    svg.appendChild(mkText(gx0 - 4, gy0 + gh + 3, "0", "end"));
    svg.appendChild(mkText(gx0 + gw / 2, this.H - 4, "Presión del lápiz →", "middle"));
    svg.appendChild(mkText(gx0 + gw, this.H - 4, "100", "end"));

    this.pathEl = document.createElementNS(svgNS, "path");
    this.pathEl.setAttribute("class", "pcurve-line");
    svg.appendChild(this.pathEl);

    this.handleEl = document.createElementNS(svgNS, "circle");
    this.handleEl.setAttribute("r", "5.5");
    this.handleEl.setAttribute("class", "pcurve-handle");
    svg.appendChild(this.handleEl);

    // Interacción de arrastre directo sobre la gráfica (vertical controla `pressureCurve`)
    let dragging = false;
    const updateFromPointer = (ev: PointerEvent): void => {
      const rect = svg.getBoundingClientRect();
      const sy = ((ev.clientY - rect.top) / Math.max(1, rect.height)) * this.H;
      const outMid = clamp(1 - (sy - gy0) / gh, 0.06, 0.94);
      // shapeCurve(0.5, c) = 0.5^(2^c) => log2(log(outMid)/log(0.5)) = c
      const exp = Math.log(outMid) / Math.log(0.5);
      const curve = clamp(Math.log2(Math.max(0.15, exp)), -1, 1);
      this.apply(Math.round(curve * 20) / 20);
    };

    svg.addEventListener("pointerdown", (ev: PointerEvent) => {
      dragging = true;
      try {
        svg.setPointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }
      updateFromPointer(ev);
      ev.preventDefault();
    });
    svg.addEventListener("pointermove", (ev: PointerEvent) => {
      if (!dragging) return;
      updateFromPointer(ev);
    });
    const end = (ev: PointerEvent): void => {
      if (!dragging) return;
      dragging = false;
      try {
        svg.releasePointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }
    };
    svg.addEventListener("pointerup", end);
    svg.addEventListener("pointercancel", end);

    this.readEl = el("div", { class: "pcurve-read" });
    this.el = el("div", { class: "pcurve-box" }, [presetRow, svg, this.readEl]);
    this.redraw();
  }

  set(curve: number): void {
    const next = clamp(curve, -1, 1);
    if (Math.abs(next - this.value) < 0.001) return;
    this.value = next;
    this.redraw();
  }

  private apply(curve: number): void {
    this.value = clamp(curve, -1, 1);
    this.redraw();
    this.onChange(this.value);
  }

  private redraw(): void {
    const gx0 = this.PAD_L;
    const gy0 = this.PAD_T;
    const gw = this.W - this.PAD_L - this.PAD_R;
    const gh = this.H - this.PAD_T - this.PAD_B;

    const samples = 24;
    let d = "";
    for (let i = 0; i <= samples; i++) {
      const u = i / samples;
      const yVal = shapeCurve(u, this.value);
      const x = gx0 + u * gw;
      const y = gy0 + (1 - yVal) * gh;
      d += (i === 0 ? "M " : " L ") + `${x.toFixed(1)} ${y.toFixed(1)}`;
    }
    this.pathEl.setAttribute("d", d);

    const midY = shapeCurve(0.5, this.value);
    this.handleEl.setAttribute("cx", (gx0 + gw * 0.5).toFixed(1));
    this.handleEl.setAttribute("cy", (gy0 + (1 - midY) * gh).toFixed(1));

    for (const p of this.presetBtns) {
      setClass(p.btn, "is-active", Math.abs(this.value - p.val) < 0.12);
    }

    const modeLabel =
      this.value < -0.15
        ? "Suave (responde antes con poca presión)"
        : this.value > 0.15
          ? "Fuerte (exige apretar más)"
          : "Media (lineal)";
    this.readEl.textContent = `Curva: ${this.value.toFixed(2)} · ${modeLabel}`;
  }
}
