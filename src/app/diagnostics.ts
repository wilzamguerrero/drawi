import { clear, el } from "../ui/dom";
import { rectIntersects, type Rect } from "../scene/types";
import type { Camera } from "../render/camera";
import type { SceneDocument } from "../scene/document";
import {
  buildSyntheticStroke,
  type AbRunSnapshot,
  type AbSettingsSnapshot,
  type RecordedStroke,
  type StageStats,
  type StrokeDiagnostics,
  type StrokeDiagSummary,
} from "./stroke-diagnostics";
import { SMOOTH_MODE_LABELS, type SmoothMode } from "../stroke/types";

/** Referencia a un lienzo del pipeline para poder sondearlo. */
export interface DiagCanvasRef {
  name: string;
  role: "ink" | "field" | "wet" | "overlay";
  canvas: HTMLCanvasElement;
  dirty: boolean;
}

/** Fotografía cruda del pipeline que expone el editor (sin procesar). */
export interface DiagSnapshot {
  host: HTMLElement;
  dpr: number;
  camera: Camera;
  doc: SceneDocument;
  canvases: DiagCanvasRef[];
  fieldAvailable: boolean;
  soloId: string | null;
  maskMode: boolean;
}

/** Resultado de sondear un lienzo: cuántos píxeles no transparentes tiene. */
interface Probe {
  painted: number;
  total: number;
  note?: string;
}

/** Lienzo reutilizable donde se reduce cada capa para contar sus píxeles. */
const probeCanvas = document.createElement("canvas");
probeCanvas.width = 96;
probeCanvas.height = 96;

/**
 * Sondea un lienzo: lo dibuja reducido en `probeCanvas` y cuenta los píxeles
 * con alfa apreciable. Solo se usa en la pestaña "Pipeline y visibilidad",
 * nunca durante el diagnóstico de rendimiento del trazo.
 */
function probe(canvas: HTMLCanvasElement, webgl: boolean): Probe {
  const pw = probeCanvas.width;
  const ph = probeCanvas.height;
  const ctx = probeCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return { painted: 0, total: 0, note: "sin contexto 2D" };
  ctx.clearRect(0, 0, pw, ph);
  if (canvas.width === 0 || canvas.height === 0) {
    return { painted: 0, total: 0, note: "lienzo 0×0" };
  }
  try {
    ctx.drawImage(canvas, 0, 0, pw, ph);
  } catch (err) {
    return { painted: 0, total: 0, note: `no se pudo leer (${String(err)})` };
  }
  const data = ctx.getImageData(0, 0, pw, ph).data;
  let painted = 0;
  const total = pw * ph;
  for (let i = 3; i < data.length; i += 4) if (data[i] > 8) painted++;
  const p: Probe = { painted, total };
  if (painted === 0 && webgl) p.note = "WebGL: 0 puede ser falso (búfer no conservado)";
  return p;
}

/** Describe el elemento más alto en un punto de pantalla (para ver qué tapa). */
function topAt(x: number, y: number): string {
  const node = document.elementFromPoint(x, y) as HTMLElement | null;
  if (!node) return "nada";
  const cls =
    node.className && typeof node.className === "string"
      ? `.${node.className.trim().split(/\s+/)[0]}`
      : "";
  const layer = node.classList?.contains("layer") ? " ✓lienzo" : "";
  return `${node.tagName.toLowerCase()}${cls}${layer}`;
}

/** Lo que el panel necesita del editor (evita el acoplamiento con su clase). */
export interface DiagHost {
  readonly strokeDiag: StrokeDiagnostics;
  debugState(): DiagSnapshot;
  resetView(): void;
  fitView(): void;
  invalidateAll(): void;
  status(message: string): void;
  setStrokeDiagEnabled(on: boolean): void;
  setStrokeDiagRefDot(on: boolean): void;
  setTiltTestEnabled(on: boolean): void;
  getAbSettings(): AbSettingsSnapshot;
  captureAbOriginals(): AbSettingsSnapshot;
  applyAbSettings(patch: Partial<AbSettingsSnapshot>): void;
  restoreAbOriginals(): void;
  getStrokeDiagSummary(): StrokeDiagSummary;
  replayStroke(
    stroke?: RecordedStroke,
    opts?: { resetMetrics?: boolean; undoPrevious?: boolean; fast?: boolean },
  ): Promise<StrokeDiagSummary>;
  cancelReplay(): void;
}

type DiagTab = "perf" | "tilt" | "pipeline";

const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(2));
const fmtMs = (v: number | null): string => (v === null ? "—" : `${v.toFixed(2)} ms`);
const fmtPx = (v: number | null): string => (v === null ? "—" : `${v.toFixed(1)} px`);
const rectStr = (r: Rect): string => `${fmt(r.x)}, ${fmt(r.y)} · ${fmt(r.w)}×${fmt(r.h)}`;

/**
 * Panel de diagnóstico integrado (Ctrl+Alt+D / Ctrl+Alt+P).
 *
 * Incluye dos pestañas:
 * - "Trazo y latencia": instrumentación en vivo del recorrido del trazo, punto
 *   de referencia crudo en el lienzo, pruebas A/B reproducibles y métricas p50/p95.
 * - "Pipeline y visibilidad": sondeo de píxeles y capas (el inspector clásico).
 *
 * El refresco DOM corre a baja frecuencia (~3.3 Hz / 300 ms) y la instrumentación
 * se apaga por completo cuando se desactiva o cierra el panel.
 */
export class Diagnostics {
  readonly el: HTMLElement;
  private body: HTMLElement;
  private controlsMount: HTMLElement;
  private metricsMount: HTMLElement;
  private tabPerfBtn: HTMLElement;
  private tabTiltBtn: HTMLElement;
  private tabPipeBtn: HTMLElement;
  private timer = 0;
  private visible = false;
  private tab: DiagTab = "perf";
  private lastText = "";
  private controlsDirty = true;
  private positioned = false;
  /** Aviso opcional para sincronizar botones de barra (ej. TopBar). */
  onVisibilityChange?: (visible: boolean) => void;

  constructor(private host: DiagHost) {
    this.controlsMount = el("div", { class: "diag-controls" });
    this.metricsMount = el("div", { class: "diag-metrics" });
    this.body = el("div", { class: "diag-body" }, [this.controlsMount, this.metricsMount]);

    const btn = (label: string, on: () => void, cls = "diag-btn"): HTMLElement => {
      const b = el("button", { class: cls, type: "button" }, [label]);
      b.addEventListener("click", on);
      return b;
    };

    this.tabPerfBtn = btn("Trazo y latencia", () => this.setTab("perf"), "diag-tab is-active");
    this.tabTiltBtn = btn("Test Tilt", () => this.setTab("tilt"), "diag-tab");
    this.tabPipeBtn = btn("Pipeline", () => this.setTab("pipeline"), "diag-tab");

    const bar = el("div", { class: "diag-bar" }, [
      el("strong", {}, ["Diagnóstico"]),
      el("div", { class: "diag-tabs" }, [this.tabPerfBtn, this.tabTiltBtn, this.tabPipeBtn]),
      btn("Copiar", () => this.copy()),
      btn("Cerrar", () => this.hide()),
    ]);
    this.el = el("div", { class: "diag-overlay" }, [bar, this.body]);
    this.bindDrag(bar);
  }

  private bindDrag(handle: HTMLElement): void {
    let dragging = false;
    let pointerId = -1;
    let offsetX = 0;
    let offsetY = 0;

    handle.addEventListener("pointerdown", (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && target.closest("button, input, select")) return;
      dragging = true;
      pointerId = e.pointerId;
      const rect = this.el.getBoundingClientRect();
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      this.el.style.left = `${rect.left}px`;
      this.el.style.top = `${rect.top}px`;
      this.el.style.bottom = "auto";
      this.el.style.transform = "none";
      this.positioned = true;
      handle.classList.add("is-dragging");
      try {
        handle.setPointerCapture(pointerId);
      } catch {
        /* ignore */
      }
      e.preventDefault();
    });

    handle.addEventListener("pointermove", (e: PointerEvent) => {
      if (!dragging || e.pointerId !== pointerId) return;
      const w = this.el.offsetWidth || 480;
      const h = this.el.offsetHeight || 360;
      const maxX = Math.max(8, window.innerWidth - w - 8);
      const maxY = Math.max(8, window.innerHeight - h - 8);
      const nx = Math.max(8, Math.min(maxX, e.clientX - offsetX));
      const ny = Math.max(8, Math.min(maxY, e.clientY - offsetY));
      this.el.style.left = `${Math.round(nx)}px`;
      this.el.style.top = `${Math.round(ny)}px`;
    });

    const endDrag = (e: PointerEvent): void => {
      if (!dragging || e.pointerId !== pointerId) return;
      dragging = false;
      handle.classList.remove("is-dragging");
      try {
        handle.releasePointerCapture(pointerId);
      } catch {
        /* ignore */
      }
      pointerId = -1;
    };
    handle.addEventListener("pointerup", endDrag);
    handle.addEventListener("pointercancel", endDrag);
  }

  private centerOnScreen(): void {
    const w = this.el.offsetWidth || Math.min(520, window.innerWidth - 32);
    const h = this.el.offsetHeight || Math.min(640, window.innerHeight - 32);
    const left = Math.max(12, Math.round((window.innerWidth - w) / 2));
    const top = Math.max(12, Math.round((window.innerHeight - h) / 2));
    this.el.style.left = `${left}px`;
    this.el.style.top = `${top}px`;
    this.el.style.bottom = "auto";
    this.el.style.transform = "none";
    this.positioned = true;
  }

  toggle(): void {
    if (this.visible) this.hide();
    else this.show("perf");
  }

  openPerf(): void {
    this.show("perf");
  }

  openPipeline(): void {
    this.show("pipeline");
  }

  setTab(tab: DiagTab): void {
    this.tab = tab;
    this.tabPerfBtn.classList.toggle("is-active", tab === "perf");
    this.tabTiltBtn.classList.toggle("is-active", tab === "tilt");
    this.tabPipeBtn.classList.toggle("is-active", tab === "pipeline");
    this.controlsDirty = true;
    this.host.setTiltTestEnabled(this.visible && tab === "tilt");
    if (tab === "perf" && this.visible && !this.host.strokeDiag.enabled) {
      this.host.setStrokeDiagEnabled(true);
    }
    this.refresh();
  }

  show(tab?: DiagTab): void {
    if (tab) this.tab = tab;
    this.tabPerfBtn.classList.toggle("is-active", this.tab === "perf");
    this.tabTiltBtn.classList.toggle("is-active", this.tab === "tilt");
    this.tabPipeBtn.classList.toggle("is-active", this.tab === "pipeline");
    if (!this.el.isConnected) document.body.appendChild(this.el);
    this.visible = true;
    this.el.classList.add("is-open");
    this.onVisibilityChange?.(true);
    this.controlsDirty = true;
    this.host.setTiltTestEnabled(this.tab === "tilt");
    if (this.tab === "perf") {
      this.host.setStrokeDiagEnabled(true);
    }
    this.refresh();
    if (!this.positioned) {
      this.centerOnScreen();
    }
    window.clearInterval(this.timer);
    // Baja frecuencia (300 ms ≈ 3.3 Hz) para no competir con el bucle de dibujo.
    this.timer = window.setInterval(() => this.refresh(), 300);
  }

  hide(): void {
    this.visible = false;
    this.el.classList.remove("is-open");
    this.onVisibilityChange?.(false);
    window.clearInterval(this.timer);
    this.timer = 0;
    this.host.cancelReplay();
    this.host.setTiltTestEnabled(false);
    // Apaga la instrumentación al cerrar para costo 0 en uso normal.
    this.host.setStrokeDiagEnabled(false);
  }

  private copy(): void {
    const text = this.lastText;
    console.log("[drawi] Diagnóstico\n" + text);
    navigator.clipboard?.writeText(text).then(
      () => this.host.status("Diagnóstico copiado"),
      () => this.host.status("No se pudo copiar (mira la consola)"),
    );
  }

  private refresh(): void {
    if (!this.visible) return;
    if (this.tab === "perf") {
      this.refreshPerf();
    } else if (this.tab === "tilt") {
      this.refreshTilt();
    } else {
      this.refreshPipeline();
    }
  }

  // ------------------------------------------------ pestaña: test tilt (aggie)

  private refreshTilt(): void {
    if (this.controlsDirty) {
      clear(this.controlsMount);
      const clearBtn = el("button", { class: "diag-btn", type: "button" }, ["Limpiar puntos"]);
      clearBtn.addEventListener("click", () => {
        this.host.strokeDiag.clearTiltTest();
        this.host.invalidateAll();
        this.refreshTilt();
      });
      this.controlsMount.appendChild(
        el("div", { class: "diag-ctrl-row" }, [
          clearBtn,
          el("span", { class: "diag-subnote" }, [
            "Dibuja sobre el lienzo: puntos aguamarina = muestras crudas (r·presión), brújula azul = tilt/twist.",
          ]),
        ]),
      );
      this.controlsDirty = false;
    }

    const summary = this.host.getStrokeDiagSummary();
    const pt = summary.context.penTelemetry;
    const logLines = this.host.strokeDiag.tiltLogLines;

    clear(this.metricsMount);
    const statusLine =
      `type: ${pt.pointerType}, pressure: ${pt.rawPressure.toFixed(3)} (curva: ${pt.shapedPressure.toFixed(3)}), ` +
      `tiltX: ${pt.tiltX}, tiltY: ${pt.tiltY}, twist: ${pt.twistDeg}, width: ${Math.round(pt.width)}, height: ${Math.round(pt.height)}, ${pt.rateHz} Hz`;
    this.metricsMount.appendChild(el("div", { class: "diag-tilt-status" }, [statusLine]));

    const logBox = el(
      "pre",
      { class: "diag-tilt-log" },
      [logLines.length > 0 ? logLines.join("\n") : "Mueve o apoya el lápiz sobre el lienzo para ver los eventos crudos…"],
    );
    this.metricsMount.appendChild(logBox);
    this.lastText = `${statusLine}\n\n${logLines.join("\n")}`;
  }

  // ------------------------------------------------ pestaña: trazo y latencia

  private refreshPerf(): void {
    const uiStart = performance.now();
    const diag = this.host.strokeDiag;
    const summary = this.host.getStrokeDiagSummary();

    if (this.controlsDirty) {
      this.renderPerfControls(summary);
      this.controlsDirty = false;
    }

    clear(this.metricsMount);
    const out: string[] = [];

    const section = (title: string): void => {
      this.metricsMount.appendChild(el("div", { class: "diag-h" }, [title]));
      out.push(`== ${title}`);
    };
    const line = (k: string, val: string, cls = ""): void => {
      this.metricsMount.appendChild(
        el("div", { class: `diag-row ${cls}`.trim() }, [
          el("span", { class: "diag-k" }, [k]),
          el("span", { class: "diag-v" }, [val]),
        ]),
      );
      out.push(`${k}: ${val}`);
    };

    // 1. Etapas del trazo (p50 / p95)
    section("Recorrido del trazo (mediana p50 / percentil 95)");
    const table = el("table", { class: "diag-table" });
    table.appendChild(
      el("thead", {}, [
        el("tr", {}, [
          el("th", {}, ["Etapa"]),
          el("th", { class: "num" }, ["p50"]),
          el("th", { class: "num" }, ["p95"]),
          el("th", { class: "num" }, ["n"]),
        ]),
      ]),
    );
    const tbody = el("tbody");
    const addStageRow = (
      name: string,
      stats: StageStats,
      unit: "ms" | "px" = "ms",
      note?: string,
    ): void => {
      const f = unit === "px" ? fmtPx : fmtMs;
      const p50 = stats.count > 0 ? f(stats.p50) : note ?? "sin datos";
      const p95 = stats.count > 0 ? f(stats.p95) : "—";
      tbody.appendChild(
        el("tr", {}, [
          el("td", {}, [name]),
          el("td", { class: "num" }, [p50]),
          el("td", { class: "num" }, [p95]),
          el("td", { class: "num muted" }, [String(stats.count)]),
        ]),
      );
      out.push(`  ${name}: p50=${p50} p95=${p95} (n=${stats.count})`);
    };

    addStageRow("Evento → Handler", summary.eventDispatch);
    addStageRow("Suavizado + Pincel", summary.brushCalc);
    addStageRow("Espera hasta rAF", summary.frameWait);
    addStageRow("CPU Render (intermedia*)", summary.renderCpu);
    addStageRow("Total → Envío render*", summary.totalToSubmit);
    if (summary.gpu.available) {
      addStageRow("GPU (WebGL 2, separado)", summary.gpu);
    } else {
      const naCell = el("td", { class: "muted" }, [
        `no disponible — ${summary.gpu.reason}`,
      ]) as HTMLTableCellElement;
      naCell.colSpan = 3;
      tbody.appendChild(
        el("tr", { class: "is-na" }, [
          el("td", {}, ["GPU (separado)"]),
          naCell,
        ]),
      );
      out.push(`  GPU: no disponible (${summary.gpu.reason})`);
    }
    addStageRow("Desfase punto vs tinta", summary.spatialLagPx, "px");
    addStageRow("Costo propio panel UI", summary.diagUiMs);
    table.appendChild(tbody);
    this.metricsMount.appendChild(table);

    this.metricsMount.appendChild(
      el("div", { class: "diag-note" }, [
        "* Envío a render es una medición intermedia: requestAnimationFrame corre antes del repintado del navegador. Para comparar latencia visible con Photoshop usa cámara lenta (120–240 fps) con la misma tableta, pantalla y equipo.",
      ]),
    );

    // 2. Comparación A/B si existe A o B
    if (diag.snapshotA || diag.snapshotB) {
      section("Comparación A / B (mismo trazo, lienzo y capas)");
      this.renderAbComparison(diag.snapshotA, diag.snapshotB, out);
    }

    // 3. Tareas concurrentes
    section("Tareas concurrentes (coincidencia con trazo)");
    const bgRow = (label: string, s: StrokeDiagSummary["bgTasks"]["history"]): void => {
      const val =
        s.count === 0
          ? "0 eventos"
          : `${s.count} (${s.duringStroke} en trazo) · máx ${s.maxMs.toFixed(2)} ms · total ${s.totalMs.toFixed(1)} ms`;
      line(label, val, s.duringStroke > 0 ? "is-warn" : "");
    };
    bgRow("Historial", summary.bgTasks.history);
    bgRow("Miniaturas", summary.bgTasks.thumbnails);
    bgRow("Autoguardado", summary.bgTasks.autosave);

    // 3.5 Inspector de Lápiz / Tilt / Presión en vivo (estilo tilt.html de Aggie/Magma)
    const pt = summary.context.penTelemetry;
    section("Lápiz / Presión / Tilt (en vivo)");
    const tiltCanvas = el("canvas", { class: "diag-tilt-canvas" }) as HTMLCanvasElement;
    tiltCanvas.width = 76;
    tiltCanvas.height = 76;
    drawTiltRadar(tiltCanvas, pt);
    const tiltInfo = el("div", { class: "diag-tilt-info" }, [
      el("div", {}, [`tipo: ${pt.pointerType} · ev: ${pt.eventType} · ${pt.rateHz} Hz`]),
      el("div", {}, [
        `presión cruda: ${pt.rawPressure.toFixed(3)} → curva: ${pt.shapedPressure.toFixed(3)}`,
      ]),
      el("div", {}, [`tiltX: ${pt.tiltX}° · tiltY: ${pt.tiltY}° · twist: ${pt.twistDeg}°`]),
      el("div", {}, [
        `contacto: ${Math.round(pt.width)}×${Math.round(pt.height)} px · botones: ${pt.buttons}`,
      ]),
    ]);
    this.metricsMount.appendChild(el("div", { class: "diag-tilt-row" }, [tiltCanvas, tiltInfo]));
    out.push(
      `  pen=${pt.pointerType} ev=${pt.eventType} rate=${pt.rateHz}Hz rawP=${pt.rawPressure.toFixed(3)} shapedP=${pt.shapedPressure.toFixed(3)} tilt=(${pt.tiltX},${pt.tiltY}) twist=${pt.twistDeg}`,
    );

    // 4. Contexto del motor y lienzo
    const c = summary.context;
    section("Motor, lienzo y capas");
    line("Pincel activo", c.brushPipeline);
    line("Tinta / Ráster", c.inkEngine);
    line("Ink SO (DirectComp)", c.delegatedInkStatus);
    line("Materia / Acuarela", `${c.matterEngine} · ${c.aquaEngine}`);
    line("WebGPU", c.webgpuStatus);
    line("Timer GPU", c.gpuTimerStatus);
    line(
      "Lienzo",
      `${c.canvasCssW}×${c.canvasCssH} css · ${c.canvasBackingW}×${c.canvasBackingH} px · DPR ${fmt(c.dpr)}`,
    );
    line("Capas", `${c.layerCount} total (${c.visibleLayerCount} visibles) · activa: ${c.activeLayerKind}`);
    line(
      "Sesión",
      `${summary.strokesMeasured} trazos · ${summary.framesMeasured} frames · ${summary.enabled ? "ACTIVO" : "PAUSADO"}`,
    );

    // 5. Lectura / Veredicto orientado a configuración
    section("Lectura diagnóstica");
    for (const v of this.perfVerdicts(summary)) {
      line("•", v);
    }

    this.lastText = out.join("\n");
    const uiMs = Math.max(0, performance.now() - uiStart);
    this.host.strokeDiag.recordDiagUiCost(uiMs);
  }

  private renderPerfControls(summary: StrokeDiagSummary): void {
    clear(this.controlsMount);
    const diag = this.host.strokeDiag;
    const s = summary.settings;
    const orig = diag.originalSettings;

    const btn = (label: string, on: () => void, cls = "diag-btn"): HTMLElement => {
      const b = el("button", { class: cls, type: "button" }, [label]);
      b.addEventListener("click", on);
      return b;
    };

    // Fila 1: Estado y punto de referencia
    const row1 = el("div", { class: "diag-ctrl-row" }, [
      btn(
        diag.enabled ? "Medición: ON" : "Medición: OFF",
        () => {
          this.host.setStrokeDiagEnabled(!diag.enabled);
          this.controlsDirty = true;
          this.refreshPerf();
        },
        diag.enabled ? "diag-btn is-on" : "diag-btn",
      ),
      btn(
        diag.showRefDot ? "Punto ref: ON" : "Punto ref: OFF",
        () => {
          this.host.setStrokeDiagRefDot(!diag.showRefDot);
          this.controlsDirty = true;
          this.refreshPerf();
        },
        diag.showRefDot ? "diag-btn is-on" : "diag-btn",
      ),
      btn("Limpiar métricas", () => {
        diag.resetMetrics();
        this.refreshPerf();
      }),
    ]);
    this.controlsMount.appendChild(row1);

    // Fila 2: Grabación y reproducción reproducible
    const recLabel = diag.lastRecordedStroke
      ? diag.lastRecordedStroke.label
      : "Sin trazo grabado (se usará el sintético)";
    const row2 = el("div", { class: "diag-ctrl-row" }, [
      btn(
        diag.recordingArmed ? "Grabando próximo trazo…" : "Grabar trazo",
        () => {
          diag.recordingArmed = !diag.recordingArmed;
          if (!diag.enabled) this.host.setStrokeDiagEnabled(true);
          this.host.status(
            diag.recordingArmed
              ? "Dibuja un trazo con el lápiz para grabarlo"
              : "Grabación cancelada",
          );
          this.controlsDirty = true;
          this.refreshPerf();
        },
        diag.recordingArmed ? "diag-btn is-warn-btn" : "diag-btn",
      ),
      btn("Trazo sintético", () => {
        const ctx = summary.context;
        diag.setRecordedStroke(buildSyntheticStroke(ctx.canvasCssW || 800, ctx.canvasCssH || 600));
        this.controlsDirty = true;
        this.refreshPerf();
      }),
      btn(
        summary.replaying ? "Reproduciendo…" : "Reproducir trazo",
        () => {
          void this.host.replayStroke().then(() => {
            this.controlsDirty = true;
            this.refreshPerf();
          });
        },
        "diag-btn is-accent",
      ),
    ]);
    this.controlsMount.appendChild(row2);
    this.controlsMount.appendChild(el("div", { class: "diag-subnote" }, [`Trazo A/B: ${recLabel}`]));

    // Fila 3: Ajustes A/B (cambiar uno a la vez + restaurar originales)
    const abBox = el("div", { class: "diag-ab-box" });
    const diffList = orig ? describeSettingDiffs(orig, s) : [];
    abBox.appendChild(
      el("div", { class: "diag-ab-head" }, [
        el("span", {}, [
          diffList.length === 0
            ? "Ajustes A/B (originales)"
            : `Ajustes A/B · cambiado: ${diffList.join(", ")}`,
        ]),
        btn("Restaurar originales", () => {
          this.host.restoreAbOriginals();
          this.controlsDirty = true;
          this.refreshPerf();
        }),
      ]),
    );

    // Estabilizador ON/OFF + Modo + Intensidad
    const modeSel = el("select", { class: "diag-select" }) as HTMLSelectElement;
    (["pulled-string", "moving-average", "ema", "inertia"] as SmoothMode[]).forEach((m) => {
      const opt = el("option", { value: m }, [SMOOTH_MODE_LABELS[m]]) as HTMLOptionElement;
      if (m === s.smoothMode) opt.selected = true;
      modeSel.appendChild(opt);
    });
    modeSel.addEventListener("change", () => {
      this.host.applyAbSettings({ smoothMode: modeSel.value as SmoothMode });
      this.controlsDirty = true;
      this.refreshPerf();
    });

    const stabVal = s.smoothMode === "pulled-string" ? s.stringLength : s.smoothAmount;
    const stabRange = el("input", {
      class: "diag-range",
      type: "range",
      min: "0",
      max: "1",
      step: "0.05",
      value: String(Number(stabVal.toFixed(2))),
    }) as HTMLInputElement;
    stabRange.addEventListener("input", () => {
      const v = Number(stabRange.value);
      if (s.smoothMode === "pulled-string") {
        this.host.applyAbSettings({ stringLength: v, smoothAmount: v });
      } else {
        this.host.applyAbSettings({ smoothAmount: v });
      }
      this.controlsDirty = true;
      this.refreshPerf();
    });

    abBox.appendChild(
      el("div", { class: "diag-ctrl-row" }, [
        btn(
          s.stabilizerEnabled ? "Estabilizador: ON" : "Estabilizador: OFF",
          () => {
            this.host.applyAbSettings({ stabilizerEnabled: !s.stabilizerEnabled });
            this.controlsDirty = true;
            this.refreshPerf();
          },
          s.stabilizerEnabled ? "diag-btn is-on" : "diag-btn",
        ),
        modeSel,
        el("label", { class: "diag-slider-lbl" }, [
          `Fuerza ${Math.round(stabVal * 100)}%`,
          stabRange,
        ]),
      ]),
    );

    // Espaciado ráster + Predicción
    const spacingRange = el("input", {
      class: "diag-range",
      type: "range",
      min: "0.02",
      max: "0.5",
      step: "0.02",
      value: String(Number(s.rasterSpacing.toFixed(2))),
    }) as HTMLInputElement;
    spacingRange.addEventListener("input", () => {
      this.host.applyAbSettings({ rasterSpacing: Number(spacingRange.value) });
      this.controlsDirty = true;
      this.refreshPerf();
    });

    abBox.appendChild(
      el("div", { class: "diag-ctrl-row" }, [
        btn(
          s.delegatedInk ? "Ink SO: ON" : "Ink SO: OFF",
          () => {
            this.host.applyAbSettings({ delegatedInk: !s.delegatedInk });
            this.controlsDirty = true;
            this.refreshPerf();
          },
          s.delegatedInk ? "diag-btn is-on" : "diag-btn",
        ),
        btn(
          s.customPrediction ? "Predictor propio: ON" : "Predictor propio: OFF",
          () => {
            this.host.applyAbSettings({ customPrediction: !s.customPrediction });
            this.controlsDirty = true;
            this.refreshPerf();
          },
          s.customPrediction ? "diag-btn is-on" : "diag-btn",
        ),
        btn(
          s.prediction ? "Pred. navegador: ON" : "Pred. navegador: OFF",
          () => {
            this.host.applyAbSettings({ prediction: !s.prediction });
            this.controlsDirty = true;
            this.refreshPerf();
          },
          s.prediction ? "diag-btn is-on" : "diag-btn",
        ),
      ]),
    );

    abBox.appendChild(
      el("div", { class: "diag-ctrl-row" }, [
        el("label", { class: "diag-slider-lbl" }, [
          `Espaciado ráster ${Math.round(s.rasterSpacing * 100)}%`,
          spacingRange,
        ]),
      ]),
    );

    // Captura A / B + Prueba rápida Estabilizador ON vs OFF
    abBox.appendChild(
      el("div", { class: "diag-ctrl-row" }, [
        btn("Guardar A", () => {
          diag.snapshotA = {
            tag: "A",
            label: shortSettingsLabel(this.host.getAbSettings()),
            capturedAt: Date.now(),
            strokeLabel: diag.lastRecordedStroke?.label ?? "trazo en vivo",
            settings: this.host.getAbSettings(),
            summary: this.host.getStrokeDiagSummary(),
          };
          this.refreshPerf();
        }),
        btn("Guardar B", () => {
          diag.snapshotB = {
            tag: "B",
            label: shortSettingsLabel(this.host.getAbSettings()),
            capturedAt: Date.now(),
            strokeLabel: diag.lastRecordedStroke?.label ?? "trazo en vivo",
            settings: this.host.getAbSettings(),
            summary: this.host.getStrokeDiagSummary(),
          };
          this.refreshPerf();
        }),
        btn(
          "Auto A/B: Estab. ON vs OFF",
          () => {
            void this.runStabilizerAb();
          },
          "diag-btn is-accent",
        ),
      ]),
    );

    abBox.appendChild(
      el("div", { class: "diag-subnote" }, [
        "Usa la reproducción para comparar el procesamiento interno y valida con el lápiz real cómo se siente.",
      ]),
    );

    this.controlsMount.appendChild(abBox);
  }

  /** Ejecuta automáticamente la comparación A (Estab. ON) vs B (Estab. OFF) con el mismo trazo. */
  async runStabilizerAb(opts?: { fast?: boolean }): Promise<{ a: AbRunSnapshot; b: AbRunSnapshot }> {
    const diag = this.host.strokeDiag;
    if (!diag.originalSettings) this.host.captureAbOriginals();
    const before = this.host.getAbSettings();

    // A: Estabilizador ON (mantiene el modo/fuerza actuales o 0.35 por defecto)
    this.host.applyAbSettings({
      stabilizerEnabled: true,
      smoothMode: before.smoothMode,
      smoothAmount: before.smoothAmount > 0.01 ? before.smoothAmount : 0.35,
      stringLength: before.stringLength > 0.01 ? before.stringLength : 0.35,
    });
    const sumA = await this.host.replayStroke(undefined, {
      resetMetrics: true,
      undoPrevious: true,
      fast: opts?.fast,
    });
    const snapA: AbRunSnapshot = {
      tag: "A",
      label: `Estab. ON (${shortSettingsLabel(sumA.settings)})`,
      capturedAt: Date.now(),
      strokeLabel: diag.lastRecordedStroke?.label ?? "trazo sintético",
      settings: sumA.settings,
      summary: sumA,
    };
    diag.snapshotA = snapA;

    // B: Estabilizador OFF (solo cambia ese ajuste)
    this.host.applyAbSettings({ stabilizerEnabled: false });
    const sumB = await this.host.replayStroke(undefined, {
      resetMetrics: true,
      undoPrevious: true,
      fast: opts?.fast,
    });
    const snapB: AbRunSnapshot = {
      tag: "B",
      label: `Estab. OFF (${shortSettingsLabel(sumB.settings)})`,
      capturedAt: Date.now(),
      strokeLabel: diag.lastRecordedStroke?.label ?? "trazo sintético",
      settings: sumB.settings,
      summary: sumB,
    };
    diag.snapshotB = snapB;

    // Restaura los ajustes previos para no sorprender al usuario.
    this.host.applyAbSettings(before);
    this.controlsDirty = true;
    this.refreshPerf();
    return { a: snapA, b: snapB };
  }

  private renderAbComparison(
    a: AbRunSnapshot | null,
    b: AbRunSnapshot | null,
    out: string[],
  ): void {
    if (a) out.push(`  A: ${a.label}`);
    if (b) out.push(`  B: ${b.label}`);
    const info = el("div", { class: "diag-subnote" }, [
      `A: ${a ? a.label : "—"}  |  B: ${b ? b.label : "—"}`,
    ]);
    this.metricsMount.appendChild(info);

    const table = el("table", { class: "diag-table" });
    table.appendChild(
      el("thead", {}, [
        el("tr", {}, [
          el("th", {}, ["Etapa (p50 / p95)"]),
          el("th", { class: "num" }, ["A"]),
          el("th", { class: "num" }, ["B"]),
          el("th", { class: "num" }, ["Δ p50"]),
        ]),
      ]),
    );
    const tbody = el("tbody");
    const addCmp = (
      name: string,
      sa: StageStats | null,
      sb: StageStats | null,
      unit: "ms" | "px" = "ms",
    ): void => {
      const f = unit === "px" ? (v: number | null) => (v === null ? "—" : v.toFixed(1)) : (v: number | null) => (v === null ? "—" : v.toFixed(2));
      const aTxt = sa && sa.count > 0 ? `${f(sa.p50)} / ${f(sa.p95)}` : "—";
      const bTxt = sb && sb.count > 0 ? `${f(sb.p50)} / ${f(sb.p95)}` : "—";
      let dTxt = "—";
      let dCls = "num muted";
      if (sa?.p50 !== null && sa?.p50 !== undefined && sb?.p50 !== null && sb?.p50 !== undefined) {
        const diff = sb.p50 - sa.p50;
        const sign = diff > 0 ? "+" : "";
        dTxt = `${sign}${unit === "px" ? diff.toFixed(1) : diff.toFixed(2)} ${unit}`;
        dCls = diff < -0.05 ? "num is-good" : diff > 0.05 ? "num is-bad" : "num muted";
      }
      tbody.appendChild(
        el("tr", {}, [
          el("td", {}, [name]),
          el("td", { class: "num" }, [aTxt]),
          el("td", { class: "num" }, [bTxt]),
          el("td", { class: dCls }, [dTxt]),
        ]),
      );
      out.push(`  ${name}: A=${aTxt} B=${bTxt} delta=${dTxt}`);
    };

    addCmp("Evento→Handler", a?.summary.eventDispatch ?? null, b?.summary.eventDispatch ?? null);
    addCmp("Suav.+Pincel", a?.summary.brushCalc ?? null, b?.summary.brushCalc ?? null);
    addCmp("Espera rAF", a?.summary.frameWait ?? null, b?.summary.frameWait ?? null);
    addCmp("CPU Render*", a?.summary.renderCpu ?? null, b?.summary.renderCpu ?? null);
    addCmp("Total→Envío*", a?.summary.totalToSubmit ?? null, b?.summary.totalToSubmit ?? null);
    addCmp("Desfase (px)", a?.summary.spatialLagPx ?? null, b?.summary.spatialLagPx ?? null, "px");

    table.appendChild(tbody);
    this.metricsMount.appendChild(table);
  }

  private perfVerdicts(s: StrokeDiagSummary): string[] {
    const v: string[] = [];
    if (s.strokesMeasured === 0) {
      v.push("Dibuja un trazo o pulsa «Auto A/B: Estab. ON vs OFF» para recolectar muestras.");
      return v;
    }

    const lag = s.spatialLagPx.p50 ?? 0;
    const renderP95 = s.renderCpu.p95 ?? 0;
    const waitP95 = s.frameWait.p95 ?? 0;
    const calcP95 = s.brushCalc.p95 ?? 0;
    const dispP95 = s.eventDispatch.p95 ?? 0;

    if (lag > 4) {
      v.push(
        `El punto de referencia va por delante de la tinta (mediana ${lag.toFixed(1)} px, p95 ${fmtPx(s.spatialLagPx.p95)}): el desfase nace entre la muestra y el pincel (estabilizador «${SMOOTH_MODE_LABELS[s.settings.smoothMode]}»). Prueba bajar fuerza o desactivar el estabilizador.`,
      );
    } else if (s.spatialLagPx.count > 0) {
      v.push(
        `Punto de referencia y tinta van alineados (mediana ${lag.toFixed(1)} px). Si ambos se sienten detrás del lápiz físico, el retraso está en la entrega del evento, espera rAF, render compartido o compositor del navegador.`,
      );
    }

    if (renderP95 > 8) {
      v.push(
        `CPU Render p95 = ${renderP95.toFixed(2)} ms (alto para 120 Hz / 8.3 ms): recomponer ${s.context.layerCount} capas en Canvas 2D está consumiendo gran parte del fotograma.`,
      );
    }
    if (calcP95 > 4) {
      v.push(
        `Suavizado + Pincel p95 = ${calcP95.toFixed(2)} ms: revisa el espaciado del pincel ráster o la reconstrucción de contorno por evento.`,
      );
    }
    if (dispP95 > 12) {
      v.push(
        `Evento → Handler p95 = ${dispP95.toFixed(2)} ms: el hilo principal llegó ocupado antes de atender el puntero.`,
      );
    }
    if (waitP95 > 18) {
      v.push(
        `Espera hasta rAF p95 = ${waitP95.toFixed(2)} ms: hay fotogramas saltados o tasa de refresco baja.`,
      );
    }
    if (s.bgTasks.history.duringStroke > 0 || s.bgTasks.thumbnails.duringStroke > 0 || s.bgTasks.autosave.duringStroke > 0) {
      v.push(
        `Coincidieron tareas de fondo durante/junto al trazo (hist=${s.bgTasks.history.duringStroke}, min=${s.bgTasks.thumbnails.duringStroke}, auto=${s.bgTasks.autosave.duringStroke}).`,
      );
    }
    return v;
  }

  // --------------------------------------------- pestaña: pipeline (clásica)

  private refreshPipeline(): void {
    if (this.controlsDirty) {
      clear(this.controlsMount);
      const btn = (label: string, on: () => void): HTMLElement => {
        const b = el("button", { class: "diag-btn", type: "button" }, [label]);
        b.addEventListener("click", on);
        return b;
      };
      this.controlsMount.appendChild(
        el("div", { class: "diag-ctrl-row" }, [
          btn("Restablecer cámara", () => this.host.resetView()),
          btn("Ajustar", () => this.host.fitView()),
          btn("Repintar", () => this.host.invalidateAll()),
        ]),
      );
      this.controlsDirty = false;
    }

    const s = this.host.debugState();
    const cam = s.camera;
    const view = cam.visibleBounds(0);
    const doc = s.doc;
    const hostRect = s.host.getBoundingClientRect();
    const content = doc.contentBounds();
    const hasContent = content.w > 0 && content.h > 0;
    const onScreen = hasContent ? rectIntersects(content, view) : false;

    clear(this.metricsMount);
    const out: string[] = [];
    const section = (title: string): void => {
      this.metricsMount.appendChild(el("div", { class: "diag-h" }, [title]));
      out.push(`== ${title}`);
    };
    const line = (k: string, val: string): void => {
      this.metricsMount.appendChild(
        el("div", { class: "diag-row" }, [
          el("span", { class: "diag-k" }, [k]),
          el("span", { class: "diag-v" }, [val]),
        ]),
      );
      out.push(`${k}: ${val}`);
    };

    section("Contenedor");
    line("host", `${fmt(hostRect.width)}×${fmt(hostRect.height)} css`);
    line("dpr", fmt(s.dpr));

    section("Cámara");
    line("centro", `${fmt(cam.x)}, ${fmt(cam.y)}`);
    line("zoom / rot", `${fmt(cam.zoom)} · ${fmt(cam.rotation)} rad`);
    line("vista mundo", rectStr(view));

    section("Contenido");
    line("trazos / cuerpos", `${doc.items.length} / ${doc.bodies.length}`);
    line("caja", hasContent ? rectStr(content) : "(vacío)");
    line("¿dentro de la vista?", hasContent ? (onScreen ? "sí" : "NO — fuera de cámara") : "n/a");
    if (s.soloId) line("modo foco", s.soloId);
    if (s.maskMode) line("modo máscara", "activo");

    section(`Capas (${doc.layers.length})`);
    for (const l of doc.layers) {
      const n =
        l.kind === "matter"
          ? doc.physics.bodiesOf(l.id).length
          : l.kind === "aqua"
            ? Number(Boolean(l.aquaBaked))
            : doc.layerItems(l.id).length;
      const unit = l.kind === "matter" ? "cuerpos" : l.kind === "aqua" ? "horneado" : "it";
      const flags = `${l.kind} · ${n} ${unit} · op ${fmt(l.opacity)} · fill ${fmt(l.fill)} · ${l.blend}`;
      line(
        `${l.visible ? "ojo" : " — "} ${l.name}`,
        flags + (l.id === doc.activeLayerId ? " · ACTIVA" : ""),
      );
    }

    section("Lienzos (respaldo + sondeo de píxeles)");
    const probes: Record<string, Probe> = {};
    for (const c of s.canvases) {
      const cs = getComputedStyle(c.canvas);
      const pr = probe(c.canvas, c.role === "field" && s.fieldAvailable);
      probes[c.name] = pr;
      const note = pr.note ? ` (${pr.note})` : "";
      const attach = c.canvas.isConnected ? "" : " · SIN ADJUNTAR";
      line(
        c.name,
        `${c.canvas.width}×${c.canvas.height}px · ${cs.display}/${cs.visibility}/op${cs.opacity} · z${cs.zIndex || "auto"}${attach} · pint ${pr.painted}/${pr.total}${note}${c.dirty ? " · dirty" : ""}`,
      );
    }

    section("Qué hay encima del lienzo");
    const pts: Array<[string, number, number]> = [
      ["centro", hostRect.left + hostRect.width / 2, hostRect.top + hostRect.height / 2],
      ["sup-izq", hostRect.left + hostRect.width * 0.25, hostRect.top + hostRect.height * 0.25],
      ["inf-der", hostRect.left + hostRect.width * 0.75, hostRect.top + hostRect.height * 0.75],
    ];
    const tops: string[] = [];
    for (const [name, x, y] of pts) {
      const t = topAt(x, y);
      tops.push(t);
      line(name, t);
    }

    section("Veredicto");
    for (const verdict of this.verdicts(s, hostRect, onScreen, probes, tops)) {
      line("•", verdict);
    }
    this.lastText = out.join("\n");
  }

  /** Traduce los datos crudos a conclusiones legibles en español. */
  private verdicts(
    s: DiagSnapshot,
    hostRect: DOMRect,
    onScreen: boolean,
    probes: Record<string, Probe>,
    tops: string[],
  ): string[] {
    const v: string[] = [];
    const doc = s.doc;
    const items = doc.items.length;
    const ink = probes["tinta"];

    if (hostRect.width <= 1 || hostRect.height <= 1) {
      v.push("❌ El contenedor mide 0: ningún lienzo puede pintar. Revisa el layout de .canvas-host/.stage.");
    }
    for (const c of s.canvases) {
      if (c.canvas.isConnected && (c.canvas.width === 0 || c.canvas.height === 0)) {
        v.push(`❌ El lienzo «${c.name}» no tiene respaldo (0px): resize() no corrió o el host medía 0.`);
      }
      const cs = getComputedStyle(c.canvas);
      const hidden = cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0";
      if (c.canvas.isConnected && hidden) {
        if (c.role === "field") {
          v.push(`⚠️ La materia está oculta por CSS (${cs.display}/${cs.visibility}/op${cs.opacity}): ojo cerrado u opacidad 0.`);
        } else {
          v.push(`❌ El lienzo «${c.name}» está oculto por CSS (${cs.display}/${cs.visibility}/op${cs.opacity}).`);
        }
      }
    }
    if (items === 0 && doc.bodies.length === 0) {
      v.push("ℹ️ El documento está vacío (0 trazos, 0 cuerpos): dibuja algo para poder diagnosticar.");
    }
    if (ink) {
      if (items > 0 && ink.painted === 0) {
        if (!onScreen) v.push(`⚠️ Hay ${items} trazos pero su caja está FUERA de la vista. Pulsa «Ajustar» para traerlos.`);
        else v.push(`⚠️ Hay ${items} trazos en la vista pero la tinta sale VACÍA: el fallo está en el compositor o la cámara, no en el CSS.`);
      } else if (ink.painted > 0) {
        v.push(`✅ La tinta SÍ tiene píxeles pintados (${ink.painted}/${ink.total}).`);
        if (tops[0] && !tops[0].includes("lienzo")) {
          v.push(`⚠️ Pinta, pero en el centro lo tapa «${tops[0]}»: eso es lo que oculta el dibujo.`);
        }
      }
    }
    if (v.length === 0) {
      v.push("✅ Nada anómalo en el pipeline. Si aun así no ves nada, comprueba el color del trazo frente al fondo.");
    }
    return v;
  }
}

function shortSettingsLabel(s: AbSettingsSnapshot): string {
  const stab = s.stabilizerEnabled
    ? `${SMOOTH_MODE_LABELS[s.smoothMode]} ${Math.round((s.smoothMode === "pulled-string" ? s.stringLength : s.smoothAmount) * 100)}%`
    : "sin estab.";
  return `${stab} · pred ${s.prediction ? "ON" : "OFF"} · esp ${Math.round(s.rasterSpacing * 100)}%`;
}

function describeSettingDiffs(orig: AbSettingsSnapshot, cur: AbSettingsSnapshot): string[] {
  const diffs: string[] = [];
  if (orig.stabilizerEnabled !== cur.stabilizerEnabled) {
    diffs.push(`estabilizador=${cur.stabilizerEnabled ? "ON" : "OFF"}`);
  }
  if (orig.smoothMode !== cur.smoothMode) {
    diffs.push(`modo=${SMOOTH_MODE_LABELS[cur.smoothMode]}`);
  }
  if (Math.abs(orig.smoothAmount - cur.smoothAmount) > 0.01) {
    diffs.push(`suavizado=${Math.round(cur.smoothAmount * 100)}%`);
  }
  if (Math.abs(orig.stringLength - cur.stringLength) > 0.01) {
    diffs.push(`cuerda=${Math.round(cur.stringLength * 100)}%`);
  }
  if (Math.abs(orig.rasterSpacing - cur.rasterSpacing) > 0.005) {
    diffs.push(`espaciado=${Math.round(cur.rasterSpacing * 100)}%`);
  }
  if (orig.prediction !== cur.prediction) {
    diffs.push(`pred-nav=${cur.prediction ? "ON" : "OFF"}`);
  }
  if (orig.customPrediction !== cur.customPrediction) {
    diffs.push(`pred-propio=${cur.customPrediction ? "ON" : "OFF"}`);
  }
  if (orig.delegatedInk !== cur.delegatedInk) {
    diffs.push(`ink-SO=${cur.delegatedInk ? "ON" : "OFF"}`);
  }
  return diffs;
}

/** Dibuja el radar compacto de presión + inclinación (tiltX/tiltY) + twist, estilo tilt.html. */
function drawTiltRadar(
  canvas: HTMLCanvasElement,
  pt: StrokeDiagSummary["context"]["penTelemetry"],
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const cx = w / 2;
  const cy = h / 2;
  const R = Math.min(cx, cy) - 6;
  ctx.clearRect(0, 0, w, h);

  // Aro exterior y ejes
  ctx.strokeStyle = "rgba(143, 183, 255, 0.25)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.moveTo(cx - R, cy);
  ctx.lineTo(cx + R, cy);
  ctx.moveTo(cx, cy - R);
  ctx.lineTo(cx, cy + R);
  ctx.stroke();

  // Disco de presión cruda (radio proporcional a rawPressure)
  const pr = Math.max(2, Math.min(R, pt.rawPressure * R));
  ctx.fillStyle = "rgba(79, 140, 255, 0.45)";
  ctx.beginPath();
  ctx.arc(cx, cy, pr, 0, Math.PI * 2);
  ctx.fill();

  // Vector de inclinación (tiltX/tiltY en grados, -90..90)
  const tx = Math.max(-1, Math.min(1, pt.tiltX / 90));
  const ty = Math.max(-1, Math.min(1, pt.tiltY / 90));
  ctx.strokeStyle = "#58e0ff";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + tx * R, cy + ty * R);
  ctx.stroke();

  // Marca de rotación del barril (twist)
  const twRad = (pt.twistDeg * Math.PI) / 180;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(twRad);
  ctx.strokeStyle = "#ffb347";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(0, -R - 2);
  ctx.lineTo(0, -R + 5);
  ctx.stroke();
  ctx.restore();
}
