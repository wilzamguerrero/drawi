import type { Editor, EditorState } from "../app/editor";
import {
  DEFAULT_BRUSH,
  DYNAMICS_INFO,
  SMOOTH_MODE_INFO,
  SMOOTH_MODE_LABELS,
  type SmoothMode,
  type StrokeDynamics,
} from "../stroke/types";
import { StrokeBuilder } from "../stroke/builder";
import { polygonToPath2D, strokeOutline } from "../stroke/outline";
import { el, setClass } from "./dom";
import { icon } from "./icons";
import { segmented, select, slider, toggle, type Control } from "./controls";
import { PressureCurveWidget } from "./pressure-curve";

type AdvTabId = "tip" | "dynamics" | "stabilizer" | "scatter" | "profile" | "transfer";

interface TabDef {
  id: AdvTabId;
  label: string;
  icon: string;
  rasterOnly?: boolean;
}

const TABS: TabDef[] = [
  { id: "tip", label: "Punta del pincel", icon: "brush" },
  { id: "dynamics", label: "Presión y dinámica", icon: "tune" },
  { id: "stabilizer", label: "Estabilizador", icon: "spark" },
  { id: "scatter", label: "Dispersión y Jitter", icon: "droplet", rasterOnly: true },
  { id: "transfer", label: "Transferencia", icon: "droplet" },
  { id: "profile", label: "Perfil y modos", icon: "layers" },
];

/**
 * Panel flotante "Ajustes avanzados del pincel" organizado por categorías
 * (inspirado en Magma / Photoshop), construido sobre todos los controles reales
 * del motor de Drawi + editor visual interactivo de curva de presión.
 */
export class BrushAdvancedPanel {
  readonly el: HTMLElement;
  private visible = false;
  private positioned = false;
  private activeTab: AdvTabId = "tip";
  private previewCanvas: HTMLCanvasElement;
  private navBtns = new Map<AdvTabId, HTMLButtonElement>();
  private panes = new Map<AdvTabId, HTMLElement>();
  private syncers: Array<(s: EditorState) => void> = [];
  private offState: (() => void) | null = null;

  constructor(private editor: Editor) {
    const s0 = editor.state;

    // Cabecera arrastrable
    const titleEl = el("strong", { text: "Ajustes avanzados del pincel" });
    const closeBtn = el("button", {
      class: "badv-close",
      type: "button",
      title: "Cerrar",
      html: icon("close"),
    });
    closeBtn.addEventListener("click", () => this.hide());
    const header = el("div", { class: "badv-head" }, [titleEl, closeBtn]);

    // Barra lateral de categorías (estilo Magma)
    const nav = el("nav", { class: "badv-nav", role: "tablist" });
    for (const t of TABS) {
      const btn = el("button", { class: "badv-nav-btn", type: "button" }, [
        el("span", { class: "badv-nav-ico", html: icon(t.icon) }),
        el("span", { class: "badv-nav-lbl", text: t.label }),
        el("span", { class: "badv-nav-chev", text: "›" }),
      ]);
      btn.addEventListener("click", () => this.selectTab(t.id));
      this.navBtns.set(t.id, btn);
      nav.appendChild(btn);
    }

    // Botón inferior de la barra lateral (como "Save as New Brush" / Restablecer)
    const resetBtn = el("button", {
      class: "badv-foot-btn",
      type: "button",
      text: "Restablecer pincel",
    });
    resetBtn.addEventListener("click", () => {
      this.editor.setBrush({
        ...DEFAULT_BRUSH,
        asRaster: this.editor.brush.asRaster,
        asAqua: this.editor.brush.asAqua,
        asMatter: this.editor.brush.asMatter,
      });
      this.editor.status("Pincel restablecido");
    });

    const saveBtn = el("button", {
      class: "badv-foot-btn is-accent",
      type: "button",
      text: "+ Guardar pincel",
    });
    saveBtn.addEventListener("click", () => {
      if (this.editor.brush.asRaster) {
        this.editor.addCurrentAsPreset();
        this.editor.status("Pincel guardado en presets");
      } else {
        this.editor.status("Activa Pincel ráster para guardar presets");
      }
    });
    this.syncers.push((s) => setClass(saveBtn, "is-hidden", !s.brush.asRaster));

    const sidebar = el("div", { class: "badv-side" }, [
      nav,
      el("div", { class: "badv-foot" }, [saveBtn, resetBtn]),
    ]);

    // Vista previa viva del trazo arriba a la derecha
    this.previewCanvas = el("canvas", { class: "badv-preview" });
    this.previewCanvas.width = 480;
    this.previewCanvas.height = 96;

    // Construcción de cada página de categoría
    const contentHost = el("div", { class: "badv-panes" });
    this.buildTipPane(s0, contentHost);
    this.buildDynamicsPane(s0, contentHost);
    this.buildStabilizerPane(s0, contentHost);
    this.buildScatterPane(s0, contentHost);
    this.buildTransferPane(s0, contentHost);
    this.buildProfilePane(s0, contentHost);

    const rightCol = el("div", { class: "badv-main" }, [this.previewCanvas, contentHost]);
    const body = el("div", { class: "badv-body" }, [sidebar, rightCol]);

    this.el = el("div", { class: "badv-panel" }, [header, body]);
    this.bindDrag(header);
    this.selectTab("tip");
    this.sync(s0);

    this.offState = editor.events.on("state", (st) => {
      if (this.visible) this.sync(st);
    });
  }

  get isOpen(): boolean {
    return this.visible;
  }

  toggle(tab?: AdvTabId): void {
    if (this.visible && (!tab || tab === this.activeTab)) this.hide();
    else this.show(tab);
  }

  show(tab?: AdvTabId): void {
    if (tab) this.selectTab(tab);
    if (!this.el.isConnected) document.body.appendChild(this.el);
    this.visible = true;
    this.el.classList.add("is-open");
    this.sync(this.editor.state);
    if (!this.positioned) this.centerOnScreen();
  }

  hide(): void {
    this.visible = false;
    this.el.classList.remove("is-open");
  }

  dispose(): void {
    this.offState?.();
    this.el.remove();
  }

  private selectTab(id: AdvTabId): void {
    this.activeTab = id;
    for (const [k, btn] of this.navBtns) setClass(btn, "is-active", k === id);
    for (const [k, pane] of this.panes) setClass(pane, "is-active", k === id);
  }

  private addPane(id: AdvTabId, host: HTMLElement, children: HTMLElement[]): void {
    const pane = el("div", { class: "badv-pane" }, children);
    this.panes.set(id, pane);
    host.appendChild(pane);
  }

  private addSlider(
    opts: Parameters<typeof slider>[0],
    get: (s: EditorState) => number,
    getDyn?: (s: EditorState) => boolean,
    visible?: (s: EditorState) => boolean,
  ): HTMLElement {
    const ctrl = slider(opts);
    this.syncers.push((s) => {
      ctrl.set(get(s));
      if (getDyn && ctrl.setDynamicActive) ctrl.setDynamicActive(getDyn(s));
      if (visible) setClass(ctrl.el, "is-hidden", !visible(s));
    });
    return ctrl.el;
  }

  private addToggle(
    label: string,
    get: (s: EditorState) => boolean,
    set: (v: boolean) => void,
    hint?: string,
    visible?: (s: EditorState) => boolean,
  ): HTMLElement {
    const ctrl = toggle({ label, value: get(this.editor.state), hint, onChange: set });
    this.syncers.push((s) => {
      ctrl.set(get(s));
      if (visible) setClass(ctrl.el, "is-hidden", !visible(s));
    });
    return ctrl.el;
  }

  private addSelect(
    label: string,
    options: Array<{ value: string; label: string }>,
    get: (s: EditorState) => string,
    set: (v: string) => void,
    hint?: string,
  ): HTMLElement {
    const ctrl: Control<string> = select({
      label,
      options,
      value: get(this.editor.state),
      hint,
      onChange: set,
    });
    this.syncers.push((s) => ctrl.set(get(s)));
    return ctrl.el;
  }

  // ------------------------------------------------------------------ páginas

  private buildTipPane(s0: EditorState, host: HTMLElement): void {
    const isRaster = (s: EditorState) => s.brush.asRaster;
    this.addPane("tip", host, [
      this.addToggle(
        "Pincel ráster (píxeles)",
        (s) => s.brush.asRaster,
        (v) => this.editor.setBrush({ asRaster: v }),
        "Estampa sobre capa de píxeles en vez de tinta vectorial.",
      ),
      this.addSlider(
        {
          label: "Tamaño",
          min: 0.5,
          max: 400,
          step: 0.5,
          gamma: 2.2,
          unit: "px",
          decimals: 1,
          value: s0.brush.size,
          dynamicToggle: {
            active: s0.brush.dynamicSize !== false,
            title: "Modular Tamaño con la dinámica activa",
            onToggle: (v) => this.editor.setBrush({ dynamicSize: v }),
          },
          onInput: (v) => this.editor.setBrush({ size: v }),
        },
        (s) => s.brush.size,
        (s) => s.brush.dynamicSize !== false,
      ),
      this.addSlider(
        {
          label: "Opacidad",
          min: 0.02,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.opacity,
          dynamicToggle: {
            active: !!s0.brush.dynamicOpacity,
            title: "Modular Opacidad con la dinámica activa",
            onToggle: (v) => this.editor.setBrush({ dynamicOpacity: v }),
          },
          onInput: (v) => this.editor.setBrush({ opacity: v }),
        },
        (s) => s.brush.opacity,
        (s) => !!s.brush.dynamicOpacity,
      ),
      this.addSlider(
        {
          label: "Dureza",
          min: 0,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.rasterHardness,
          onInput: (v) => this.editor.setBrush({ rasterHardness: v }),
        },
        (s) => s.brush.rasterHardness,
        undefined,
        isRaster,
      ),
      this.addSlider(
        {
          label: "Espaciado",
          min: 0.01,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.rasterSpacing,
          onInput: (v) => this.editor.setBrush({ rasterSpacing: v }),
        },
        (s) => s.brush.rasterSpacing,
        undefined,
        isRaster,
      ),
      this.addSlider(
        {
          label: "Flujo",
          min: 0.02,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.rasterFlow,
          dynamicToggle: {
            active: !!s0.brush.dynamicFlow,
            title: "Modular Flujo con la dinámica activa",
            onToggle: (v) => this.editor.setBrush({ dynamicFlow: v }),
          },
          onInput: (v) => this.editor.setBrush({ rasterFlow: v }),
        },
        (s) => s.brush.rasterFlow,
        (s) => !!s.brush.dynamicFlow,
        isRaster,
      ),
      this.addSlider(
        {
          label: "Ángulo",
          min: 0,
          max: 360,
          step: 1,
          unit: "°",
          value: s0.brush.rasterAngle,
          onInput: (v) => this.editor.setBrush({ rasterAngle: v }),
        },
        (s) => s.brush.rasterAngle,
        undefined,
        isRaster,
      ),
      this.addSlider(
        {
          label: "Redondez",
          min: 0.05,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.rasterRoundness,
          onInput: (v) => this.editor.setBrush({ rasterRoundness: v }),
        },
        (s) => s.brush.rasterRoundness,
        undefined,
        isRaster,
      ),
      this.addToggle(
        "Ángulo sigue al trazo",
        (s) => s.brush.rasterAngleFollow,
        (v) => this.editor.setBrush({ rasterAngleFollow: v }),
        undefined,
        isRaster,
      ),
    ]);
  }

  private buildDynamicsPane(s0: EditorState, host: HTMLElement): void {
    const curve = new PressureCurveWidget(s0.brush.pressureCurve, (v) =>
      this.editor.setBrush({ pressureCurve: v }),
    );
    this.syncers.push((s) => curve.set(s.brush.pressureCurve));

    this.addPane("dynamics", host, [
      this.addSelect(
        "Dinámica activa",
        (Object.keys(DYNAMICS_INFO) as StrokeDynamics[]).map((k) => ({
          value: k,
          label: DYNAMICS_INFO[k].label,
        })),
        (s) => s.brush.dynamics,
        (v) => this.editor.setBrush({ dynamics: v as StrokeDynamics }),
      ),
      el("div", { class: "badv-subhead", text: "Curva de presión del lápiz" }),
      curve.el,
      this.addSlider(
        {
          label: "Ancho mínimo",
          min: 0,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.minRatio,
          hint: "Fracción mínima del diámetro al apoyar muy suave.",
          onInput: (v) => this.editor.setBrush({ minRatio: v }),
        },
        (s) => s.brush.minRatio,
      ),
      this.addSlider(
        {
          label: "Escala de velocidad",
          min: 0.2,
          max: 6,
          step: 0.05,
          decimals: 2,
          unit: "px/ms",
          value: s0.brush.velocityScale,
          onInput: (v) => this.editor.setBrush({ velocityScale: v }),
        },
        (s) => s.brush.velocityScale,
      ),
      this.addToggle(
        "Rápido = grueso",
        (s) => s.brush.velocityInvert,
        (v) => this.editor.setBrush({ velocityInvert: v }),
      ),
    ]);
  }

  private buildStabilizerPane(s0: EditorState, host: HTMLElement): void {
    const styleSeg = segmented({
      options: [
        { value: "tensa", label: "Tensa" },
        { value: "clasica", label: "Clásica" },
        { value: "colgante", label: "Colgante" },
      ],
      value: s0.brush.stringStyle ?? "clasica",
      onChange: (v) => {
        const m = v as "tensa" | "clasica" | "colgante";
        const p =
          m === "tensa"
            ? { stringStyle: m, stringCurve: 0.2, stringDrop: 0.06, stringSwing: 0 }
            : m === "colgante"
              ? { stringStyle: m, stringCurve: 1.15, stringDrop: 0.3, stringSwing: 0.55 }
              : { stringStyle: m, stringCurve: 0.65, stringDrop: 0.14, stringSwing: 0 };
        this.editor.setBrush(p);
      },
    });
    this.syncers.push((s) => styleSeg.set(s.brush.stringStyle ?? "clasica"));

    this.addPane("stabilizer", host, [
      this.addSelect(
        "Modo",
        (Object.keys(SMOOTH_MODE_LABELS) as SmoothMode[]).map((k) => ({
          value: k,
          label: SMOOTH_MODE_LABELS[k],
        })),
        (s) => s.brush.smoothMode,
        (v) => this.editor.setBrush({ smoothMode: v as SmoothMode }),
        SMOOTH_MODE_INFO[s0.brush.smoothMode],
      ),
      this.addSlider(
        {
          label: "Cantidad",
          min: 0,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.smoothAmount,
          onInput: (v) => this.editor.setBrush({ smoothAmount: v, smoothing: v }),
        },
        (s) => s.brush.smoothAmount,
      ),
      this.addSlider(
        {
          label: "Longitud cuerda",
          min: 0,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.stringLength,
          onInput: (v) => this.editor.setBrush({ stringLength: v }),
        },
        (s) => s.brush.stringLength,
      ),
      el("div", { class: "badv-subhead", text: "Estilo de cuerda" }),
      styleSeg.el,
      this.addSlider(
        {
          label: "Gravedad pliegue",
          min: 0,
          max: 1.5,
          step: 0.05,
          decimals: 2,
          value: s0.brush.stringCurve,
          onInput: (v) => this.editor.setBrush({ stringCurve: v }),
        },
        (s) => s.brush.stringCurve,
      ),
      this.addSlider(
        {
          label: "Balanceo",
          min: 0,
          max: 1,
          step: 0.05,
          decimals: 2,
          value: s0.brush.stringSwing,
          onInput: (v) => this.editor.setBrush({ stringSwing: v }),
        },
        (s) => s.brush.stringSwing,
      ),
      this.addToggle(
        "Catch Up (Media / EMA)",
        (s) => s.brush.smoothCatchUp,
        (v) => this.editor.setBrush({ smoothCatchUp: v }),
      ),
    ]);
  }

  private buildScatterPane(s0: EditorState, host: HTMLElement): void {
    const note = el("div", {
      class: "badv-note",
      text: "Activa «Pincel ráster» en Punta del pincel para usar Dispersión y Jitter.",
    });
    this.syncers.push((s) => setClass(note, "is-hidden", s.brush.asRaster));

    this.addPane("scatter", host, [
      note,
      this.addSlider(
        {
          label: "Dispersión",
          min: 0,
          max: 3,
          step: 0.05,
          decimals: 2,
          unit: "diam",
          value: s0.brush.rasterScatter,
          onInput: (v) => this.editor.setBrush({ rasterScatter: v }),
        },
        (s) => s.brush.rasterScatter,
      ),
      this.addSlider(
        {
          label: "Huellas por paso",
          min: 1,
          max: 8,
          step: 1,
          decimals: 0,
          value: s0.brush.rasterScatterCount,
          onInput: (v) => this.editor.setBrush({ rasterScatterCount: Math.round(v) }),
        },
        (s) => s.brush.rasterScatterCount,
      ),
      this.addSlider(
        {
          label: "Jitter de tamaño",
          min: 0,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.rasterSizeJitter,
          onInput: (v) => this.editor.setBrush({ rasterSizeJitter: v }),
        },
        (s) => s.brush.rasterSizeJitter,
      ),
      this.addSlider(
        {
          label: "Jitter de ángulo",
          min: 0,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.rasterAngleJitter,
          onInput: (v) => this.editor.setBrush({ rasterAngleJitter: v }),
        },
        (s) => s.brush.rasterAngleJitter,
      ),
      this.addSlider(
        {
          label: "Jitter de redondez",
          min: 0,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.rasterRoundnessJitter,
          onInput: (v) => this.editor.setBrush({ rasterRoundnessJitter: v }),
        },
        (s) => s.brush.rasterRoundnessJitter,
      ),
      this.addSlider(
        {
          label: "Jitter de flujo",
          min: 0,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.rasterFlowJitter,
          onInput: (v) => this.editor.setBrush({ rasterFlowJitter: v }),
        },
        (s) => s.brush.rasterFlowJitter,
      ),
      this.addSlider(
        {
          label: "Jitter de opacidad",
          min: 0,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.rasterOpacityJitter,
          onInput: (v) => this.editor.setBrush({ rasterOpacityJitter: v }),
        },
        (s) => s.brush.rasterOpacityJitter,
      ),
    ]);
  }

  private buildTransferPane(s0: EditorState, host: HTMLElement): void {
    this.addPane("transfer", host, [
      this.addToggle(
        "Dinámica → Tamaño",
        (s) => s.brush.dynamicSize !== false,
        (v) => this.editor.setBrush({ dynamicSize: v }),
        "La dinámica activa (presión/velocidad/inclinación) controla el grosor.",
      ),
      this.addToggle(
        "Dinámica → Opacidad",
        (s) => !!s.brush.dynamicOpacity,
        (v) => this.editor.setBrush({ dynamicOpacity: v }),
        "La dinámica activa controla la opacidad en vectorial y ráster.",
      ),
      this.addToggle(
        "Dinámica → Flujo (ráster)",
        (s) => !!s.brush.dynamicFlow,
        (v) => this.editor.setBrush({ dynamicFlow: v }),
        "La dinámica activa controla la descarga de pintura por estampa.",
      ),
      this.addSlider(
        {
          label: "Intensidad presión → opacidad",
          min: 0,
          max: 1,
          step: 0.05,
          decimals: 2,
          value: s0.brush.rasterPressureOpacity,
          onInput: (v) => this.editor.setBrush({ rasterPressureOpacity: v }),
        },
        (s) => s.brush.rasterPressureOpacity,
      ),
      this.addSlider(
        {
          label: "Intensidad presión → flujo",
          min: 0,
          max: 1,
          step: 0.05,
          decimals: 2,
          value: s0.brush.rasterPressureFlow,
          onInput: (v) => this.editor.setBrush({ rasterPressureFlow: v }),
        },
        (s) => s.brush.rasterPressureFlow,
      ),
    ]);
  }

  private buildProfilePane(s0: EditorState, host: HTMLElement): void {
    this.addPane("profile", host, [
      this.addSlider(
        {
          label: "Afilado inicial",
          min: 0,
          max: 0.5,
          step: 0.01,
          decimals: 2,
          value: s0.brush.taperIn,
          onInput: (v) => this.editor.setBrush({ taperIn: v }),
        },
        (s) => s.brush.taperIn,
      ),
      this.addSlider(
        {
          label: "Afilado final",
          min: 0,
          max: 0.5,
          step: 0.01,
          decimals: 2,
          value: s0.brush.taperOut,
          onInput: (v) => this.editor.setBrush({ taperOut: v }),
        },
        (s) => s.brush.taperOut,
      ),
      this.addSlider(
        {
          label: "Temblor (textura)",
          min: 0,
          max: 1,
          step: 0.01,
          decimals: 2,
          value: s0.brush.jitter,
          onInput: (v) => this.editor.setBrush({ jitter: v }),
        },
        (s) => s.brush.jitter,
      ),
      this.addToggle(
        "Degradado (G)",
        (s) => s.brush.gradient,
        (v) => this.editor.setBrush({ gradient: v }),
      ),
      this.addToggle(
        "Splat anguloso (P)",
        (s) => s.brush.splat,
        (v) => this.editor.setBrush({ splat: v }),
      ),
      this.addToggle(
        "Hacer materia (5)",
        (s) => s.brush.asMatter,
        (v) => this.editor.setBrush({ asMatter: v }),
      ),
    ]);
  }

  private sync(state: EditorState): void {
    for (const fn of this.syncers) fn(state);
    this.drawPreview(state);
  }

  private drawPreview(state: EditorState): void {
    const c = this.previewCanvas;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, c.width, c.height);

    const st = { ...state.brush, size: Math.min(34, Math.max(4, state.brush.size)), stringLength: 0, smoothAmount: 0 };
    const b = new StrokeBuilder(st);
    const n = 40;
    for (let i = 0; i <= n; i++) {
      const u = i / n;
      const x = 36 + u * (c.width - 72);
      const y = c.height * 0.52 - Math.sin(u * Math.PI * 2) * (c.height * 0.24);
      const pressure = Math.sin(u * Math.PI);
      const sample = { x, y, pressure, tilt: 0.25, azimuth: 0, t: i * 10, predicted: false };
      if (i === 0) b.begin(sample, 42);
      else b.push([sample], i === n);
    }
    const pts = b.finalize();
    const poly = strokeOutline(pts, { splat: st.splat, caps: true });
    if (poly.length < 3) return;
    ctx.save();
    ctx.fillStyle = "#d9dde6";
    ctx.globalAlpha = Math.max(0.18, state.brush.opacity);
    ctx.fill(polygonToPath2D(poly, !st.splat), "nonzero");
    ctx.restore();
  }

  // ----------------------------------------------------------------- arrastre

  private centerOnScreen(): void {
    const w = this.el.offsetWidth || 560;
    const h = this.el.offsetHeight || 480;
    this.el.style.left = `${Math.max(16, Math.round((window.innerWidth - w) / 2))}px`;
    this.el.style.top = `${Math.max(16, Math.round((window.innerHeight - h) / 2))}px`;
    this.positioned = true;
  }

  private bindDrag(handle: HTMLElement): void {
    let dragging = false;
    let pid = -1;
    let ox = 0;
    let oy = 0;
    handle.addEventListener("pointerdown", (e: PointerEvent) => {
      if ((e.target as HTMLElement | null)?.closest("button")) return;
      dragging = true;
      pid = e.pointerId;
      const r = this.el.getBoundingClientRect();
      ox = e.clientX - r.left;
      oy = e.clientY - r.top;
      this.el.style.left = `${r.left}px`;
      this.el.style.top = `${r.top}px`;
      this.positioned = true;
      try {
        handle.setPointerCapture(pid);
      } catch {
        /* ignore */
      }
      e.preventDefault();
    });
    handle.addEventListener("pointermove", (e: PointerEvent) => {
      if (!dragging || e.pointerId !== pid) return;
      const maxX = Math.max(8, window.innerWidth - (this.el.offsetWidth || 560) - 8);
      const maxY = Math.max(8, window.innerHeight - (this.el.offsetHeight || 460) - 8);
      this.el.style.left = `${Math.round(Math.max(8, Math.min(maxX, e.clientX - ox)))}px`;
      this.el.style.top = `${Math.round(Math.max(8, Math.min(maxY, e.clientY - oy)))}px`;
    });
    const end = (e: PointerEvent): void => {
      if (!dragging || e.pointerId !== pid) return;
      dragging = false;
      try {
        handle.releasePointerCapture(pid);
      } catch {
        /* ignore */
      }
      pid = -1;
    };
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }
}
