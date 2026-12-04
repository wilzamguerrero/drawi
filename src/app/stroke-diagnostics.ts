import type { InputSample } from "../input/pointer";
import type { SmoothMode } from "../stroke/types";

/**
 * Diagnóstico de rendimiento y latencia del trazo.
 *
 * Diseñado para costo prácticamente nulo cuando está desactivado: todos los
 * puntos de instrumentación comprueban `diag.enabled` antes de leer relojes o
 * asignar objetos. Nunca realiza lecturas bloqueantes de GPU (`gl.finish`,
 * `readPixels`) ni sondeos `getImageData` durante el trazo.
 */

export interface StageStats {
  count: number;
  p50: number | null;
  p95: number | null;
  max: number | null;
}

export type BgTaskKind = "history" | "thumbnails" | "autosave";

export interface BgTaskEvent {
  kind: BgTaskKind;
  label: string;
  durationMs: number;
  at: number;
  duringStroke: boolean;
}

export interface BgTaskSummary {
  count: number;
  duringStroke: number;
  totalMs: number;
  maxMs: number;
}

export interface StrokeRefDot {
  /** Última coordenada cruda recibida del puntero (px CSS del lienzo). */
  rawX: number;
  rawY: number;
  /** Última punta de tinta procesada (px CSS del lienzo), si existe. */
  inkX: number | null;
  inkY: number | null;
  /** Distancia instantánea entre puntero crudo y punta de tinta (px CSS). */
  lagPx: number;
  /** Si el trazo sigue activo en este fotograma. */
  active: boolean;
}

export interface RecordedBatch {
  /** Tipo de evento en la secuencia grabada. */
  type: "down" | "move" | "up";
  /** Milisegundos relativos al inicio del trazo. */
  dt: number;
  samples: Omit<InputSample, "t">[];
  predicted: Omit<InputSample, "t">[];
}

export interface RecordedStroke {
  id: string;
  label: string;
  createdAt: number;
  durationMs: number;
  sampleCount: number;
  canvasW: number;
  canvasH: number;
  batches: RecordedBatch[];
}

export interface AbSettingsSnapshot {
  stabilizerEnabled: boolean;
  smoothMode: SmoothMode;
  smoothAmount: number;
  stringLength: number;
  rasterSpacing: number;
  prediction: boolean;
  customPrediction: boolean;
  delegatedInk: boolean;
}

export interface PenDiagTelemetry {
  pointerType: string;
  eventType: string;
  rawPressure: number;
  shapedPressure: number;
  tiltX: number;
  tiltY: number;
  twistDeg: number;
  width: number;
  height: number;
  buttons: number;
  rateHz: number;
}

export interface StrokeEngineContext {
  inkEngine: string;
  delegatedInkStatus: string;
  matterEngine: string;
  aquaEngine: string;
  webgpuStatus: string;
  gpuTimerStatus: string;
  canvasCssW: number;
  canvasCssH: number;
  canvasBackingW: number;
  canvasBackingH: number;
  dpr: number;
  layerCount: number;
  visibleLayerCount: number;
  activeLayerKind: string;
  brushPipeline: string;
  penTelemetry: PenDiagTelemetry;
}

export interface StrokeDiagSummary {
  enabled: boolean;
  strokeActive: boolean;
  replaying: boolean;
  showRefDot: boolean;
  strokesMeasured: number;
  framesMeasured: number;
  /** Tiempo desde PointerEvent.timeStamp hasta entrada al handler (ms). */
  eventDispatch: StageStats;
  /** Costo de suavizado + cálculo de geometría/estampado del pincel (ms). */
  brushCalc: StageStats;
  /** Espera desde que se procesó la muestra hasta el inicio del rAF que la pinta (ms). */
  frameWait: StageStats;
  /** Tiempo de CPU preparando y enviando el render en rAF (medición intermedia, ms). */
  renderCpu: StageStats;
  /** Total desde event.timeStamp hasta fin de envío a render en rAF (intermedia, ms). */
  totalToSubmit: StageStats;
  /** Tiempo de GPU (WebGL2 EXT_disjoint_timer_query_webgl2), separado y no bloqueante. */
  gpu: StageStats & { available: boolean; reason: string };
  /** Desfase espacial entre el punto crudo y la punta de tinta (px CSS). */
  spatialLagPx: StageStats;
  /** Costo propio del panel de diagnóstico (actualización DOM, ms). */
  diagUiMs: StageStats;
  /** Tareas en segundo plano que coincidieron con el trazo o sesión. */
  bgTasks: Record<BgTaskKind, BgTaskSummary>;
  recentBgTasks: BgTaskEvent[];
  /** Último punto de referencia crudo vs tinta. */
  refDot: StrokeRefDot | null;
  /** Contexto del motor, lienzo y capas. */
  context: StrokeEngineContext;
  /** Ajustes actuales de A/B. */
  settings: AbSettingsSnapshot;
}

export interface AbRunSnapshot {
  tag: "A" | "B";
  label: string;
  capturedAt: number;
  strokeLabel: string;
  settings: AbSettingsSnapshot;
  summary: StrokeDiagSummary;
}

/**
 * Temporizador GPU no bloqueante para WebGL 2 (`EXT_disjoint_timer_query_webgl2`).
 *
 * Nunca bloquea esperando un resultado: inicia una query en el fotograma N y
 * recolecta las queries completadas en fotogramas posteriores solo cuando
 * `QUERY_RESULT_AVAILABLE` ya es true.
 */
interface ExtDisjointTimerQueryWebGL2 {
  readonly TIME_ELAPSED_EXT: number;
  readonly GPU_DISJOINT_EXT: number;
}

export class WebGL2GpuTimer {
  private ext: ExtDisjointTimerQueryWebGL2 | null = null;
  private pending: WebGLQuery[] = [];
  private activeQuery: WebGLQuery | null = null;
  private readonly maxPending = 6;
  readonly available: boolean;
  readonly reason: string;

  constructor(private gl: WebGL2RenderingContext | null) {
    if (!gl) {
      this.available = false;
      this.reason = "sin contexto WebGL 2 activo";
      return;
    }
    const ext = gl.getExtension("EXT_disjoint_timer_query_webgl2") as ExtDisjointTimerQueryWebGL2 | null;
    if (!ext) {
      this.available = false;
      this.reason = "EXT_disjoint_timer_query_webgl2 no soportada por este navegador/GPU";
      return;
    }
    this.ext = ext;
    this.available = true;
    this.reason = "WebGL 2 EXT_disjoint_timer_query_webgl2 (asíncrono)";
  }

  /** Recolecta tiempos de GPU ya terminados sin bloquear. */
  poll(onSampleMs: (ms: number) => void): void {
    const gl = this.gl;
    const ext = this.ext;
    if (!gl || !ext || this.pending.length === 0) return;
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT) as boolean;
    while (this.pending.length > 0) {
      const q = this.pending[0];
      const ready = gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE) as boolean;
      if (!ready) break;
      this.pending.shift();
      if (!disjoint) {
        const ns = gl.getQueryParameter(q, gl.QUERY_RESULT) as number;
        if (Number.isFinite(ns) && ns >= 0) {
          onSampleMs(ns / 1e6);
        }
      }
      gl.deleteQuery(q);
    }
  }

  /** Comienza una medición de GPU si no hay demasiadas pendientes. */
  begin(): boolean {
    const gl = this.gl;
    const ext = this.ext;
    if (!gl || !ext || this.activeQuery || this.pending.length >= this.maxPending) return false;
    const q = gl.createQuery();
    if (!q) return false;
    gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
    this.activeQuery = q;
    return true;
  }

  /** Cierra la medición activa y la encola para recolección asíncrona. */
  end(): void {
    const gl = this.gl;
    const ext = this.ext;
    if (!gl || !ext || !this.activeQuery) return;
    gl.endQuery(ext.TIME_ELAPSED_EXT);
    this.pending.push(this.activeQuery);
    this.activeQuery = null;
  }

  dispose(): void {
    const gl = this.gl;
    if (!gl) return;
    if (this.activeQuery) {
      gl.deleteQuery(this.activeQuery);
      this.activeQuery = null;
    }
    for (const q of this.pending) gl.deleteQuery(q);
    this.pending = [];
  }
}

/** Búfer circular acotado para evitar crecimiento de memoria en sesiones largas. */
class RingBuffer {
  private data: Float64Array;
  private head = 0;
  private size = 0;

  constructor(readonly capacity = 1024) {
    this.data = new Float64Array(capacity);
  }

  push(v: number): void {
    if (!Number.isFinite(v) || v < 0) return;
    this.data[this.head] = v;
    this.head = (this.head + 1) % this.capacity;
    if (this.size < this.capacity) this.size++;
  }

  clear(): void {
    this.head = 0;
    this.size = 0;
  }

  stats(): StageStats {
    if (this.size === 0) return { count: 0, p50: null, p95: null, max: null };
    const arr = new Float64Array(this.size);
    if (this.size < this.capacity) {
      arr.set(this.data.subarray(0, this.size));
    } else {
      const tail = this.capacity - this.head;
      arr.set(this.data.subarray(this.head), 0);
      arr.set(this.data.subarray(0, this.head), tail);
    }
    arr.sort();
    const p50 = percentileSorted(arr, 0.5);
    const p95 = percentileSorted(arr, 0.95);
    const max = arr[arr.length - 1];
    return { count: this.size, p50, p95, max };
  }
}

export function percentileSorted(sorted: ArrayLike<number>, p: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0];
  const idx = p * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * frac;
}

interface PendingSampleMark {
  eventTs: number;
  processedAt: number;
}

/**
 * Recolector central de métricas del recorrido del trazo, punto de referencia,
 * grabador de trazos y registro de tareas concurrentes.
 */
export interface TiltDot {
  x: number;
  y: number;
  r: number;
}

export interface TiltOverlayState {
  dots: readonly TiltDot[];
  pen: {
    x: number;
    y: number;
    pressure: number;
    tiltX: number;
    tiltY: number;
    twistDeg: number;
    width: number;
    height: number;
  } | null;
}

export class StrokeDiagnostics {
  /** Interruptor maestro: en `false` evita todo trabajo de instrumentación. */
  enabled = false;
  /** Muestra el punto de referencia crudo dentro del lienzo. */
  showRefDot = true;
  /** Modo visual tipo `tilt.html` (puntos crudos aguamarina + brújula de inclinación + log). */
  tiltTestEnabled = false;
  /** Indica si estamos grabando explícitamente el próximo trazo. */
  recordingArmed = false;
  /** Indica si hay una reproducción A/B en curso. */
  replaying = false;

  private strokeActive = false;
  private lastStrokeActivityAt = 0;
  private strokesMeasured = 0;
  private framesMeasured = 0;

  private eventDispatch = new RingBuffer(1024);
  private brushCalc = new RingBuffer(1024);
  private frameWait = new RingBuffer(1024);
  private renderCpu = new RingBuffer(1024);
  private totalToSubmit = new RingBuffer(1024);
  private gpuTime = new RingBuffer(512);
  private spatialLagPx = new RingBuffer(1024);
  private diagUiMs = new RingBuffer(256);

  private pendingSamples: PendingSampleMark[] = [];
  private refDot: StrokeRefDot | null = null;

  private gpuAvailable = false;
  private gpuReason = "sin trazo sobre motor WebGL 2 (tinta usa Canvas 2D)";

  private bgSummary: Record<BgTaskKind, BgTaskSummary> = {
    history: { count: 0, duringStroke: 0, totalMs: 0, maxMs: 0 },
    thumbnails: { count: 0, duringStroke: 0, totalMs: 0, maxMs: 0 },
    autosave: { count: 0, duringStroke: 0, totalMs: 0, maxMs: 0 },
  };
  private recentBg: BgTaskEvent[] = [];

  // Grabación del trazo
  private recBatches: RecordedBatch[] = [];
  private recStartMs = 0;
  private recCanvasW = 0;
  private recCanvasH = 0;
  private recSampleCount = 0;
  private recordedStroke: RecordedStroke | null = null;

  // Instantáneas A/B
  snapshotA: AbRunSnapshot | null = null;
  snapshotB: AbRunSnapshot | null = null;
  originalSettings: AbSettingsSnapshot | null = null;

  // Test visual de lápiz / tilt (estilo x.aggie.io/tilt.html)
  private tiltDots: TiltDot[] = [];
  private tiltLog: string[] = [];
  private tiltPen: TiltOverlayState["pen"] = null;

  get tiltOverlay(): TiltOverlayState | null {
    if (!this.tiltTestEnabled) return null;
    return { dots: this.tiltDots, pen: this.tiltPen };
  }

  get tiltLogLines(): readonly string[] {
    return this.tiltLog;
  }

  clearTiltTest(): void {
    this.tiltDots.length = 0;
    this.tiltLog.length = 0;
  }

  recordTiltSample(
    eventType: string,
    pointerType: string,
    button: number,
    x: number,
    y: number,
    pressure: number,
    tiltX: number,
    tiltY: number,
    twistDeg: number,
    width: number,
    height: number,
    drawing: boolean,
  ): void {
    if (!this.tiltTestEnabled) return;
    this.tiltPen = { x, y, pressure, tiltX, tiltY, twistDeg, width, height };
    if (drawing) {
      const p = pressure > 0 ? pressure : 0.35;
      this.tiltDots.push({ x, y, r: Math.max(0.8, 10 * p) });
      if (this.tiltDots.length > 4000) this.tiltDots.splice(0, 500);
    }
    const line = `${eventType} (${pointerType}, button: ${button}, x: ${Math.round(x)}, y: ${Math.round(y)}, tx: ${tiltX}, ty: ${tiltY}, p: ${pressure.toFixed(3)})`;
    this.tiltLog.unshift(line);
    if (this.tiltLog.length > 80) this.tiltLog.length = 80;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) {
      this.strokeActive = false;
      this.pendingSamples.length = 0;
      this.refDot = null;
    }
  }

  resetMetrics(): void {
    this.strokesMeasured = 0;
    this.framesMeasured = 0;
    this.eventDispatch.clear();
    this.brushCalc.clear();
    this.frameWait.clear();
    this.renderCpu.clear();
    this.totalToSubmit.clear();
    this.gpuTime.clear();
    this.spatialLagPx.clear();
    this.diagUiMs.clear();
    this.pendingSamples.length = 0;
    this.bgSummary = {
      history: { count: 0, duringStroke: 0, totalMs: 0, maxMs: 0 },
      thumbnails: { count: 0, duringStroke: 0, totalMs: 0, maxMs: 0 },
      autosave: { count: 0, duringStroke: 0, totalMs: 0, maxMs: 0 },
    };
    this.recentBg = [];
  }

  get lastRecordedStroke(): RecordedStroke | null {
    return this.recordedStroke;
  }

  setRecordedStroke(stroke: RecordedStroke): void {
    this.recordedStroke = stroke;
  }

  get currentRefDot(): StrokeRefDot | null {
    if (!this.enabled || !this.showRefDot) return null;
    return this.refDot;
  }

  // --------------------------------------------------- instrumentación del trazo

  onStrokeStart(sample: InputSample, canvasW: number, canvasH: number): number {
    if (!this.enabled) return 0;
    const now = performance.now();
    this.strokeActive = true;
    this.lastStrokeActivityAt = now;
    this.strokesMeasured++;

    this.recordDispatchLatency(sample.t, now);
    this.refDot = {
      rawX: sample.x,
      rawY: sample.y,
      inkX: null,
      inkY: null,
      lagPx: 0,
      active: true,
    };

    if (!this.replaying) {
      this.recStartMs = now;
      this.recCanvasW = canvasW;
      this.recCanvasH = canvasH;
      this.recSampleCount = 1;
      this.recBatches = [
        {
          type: "down",
          dt: 0,
          samples: [stripTime(sample)],
          predicted: [],
        },
      ];
    }
    return now;
  }

  onStrokeMoveStart(samples: readonly InputSample[], predicted: readonly InputSample[]): number {
    if (!this.enabled) return 0;
    const now = performance.now();
    this.lastStrokeActivityAt = now;

    for (let i = 0; i < samples.length; i++) {
      this.recordDispatchLatency(samples[i].t, now);
    }

    const last = samples[samples.length - 1];
    if (last) {
      if (!this.refDot) {
        this.refDot = { rawX: last.x, rawY: last.y, inkX: null, inkY: null, lagPx: 0, active: true };
      } else {
        this.refDot.rawX = last.x;
        this.refDot.rawY = last.y;
        this.refDot.active = true;
      }
    }

    if (!this.replaying && this.recBatches.length > 0) {
      this.recSampleCount += samples.length;
      this.recBatches.push({
        type: "move",
        dt: Math.max(0, now - this.recStartMs),
        samples: samples.map(stripTime),
        predicted: predicted.map(stripTime),
      });
    }
    return now;
  }

  onStrokeProcessed(
    handlerStartMs: number,
    latestEventTs: number,
    inkTipScreen: { x: number; y: number } | null,
  ): void {
    if (!this.enabled || handlerStartMs === 0) return;
    const done = performance.now();
    const calcMs = Math.max(0, done - handlerStartMs);
    this.brushCalc.push(calcMs);

    if (this.refDot && inkTipScreen) {
      this.refDot.inkX = inkTipScreen.x;
      this.refDot.inkY = inkTipScreen.y;
      const lag = Math.hypot(this.refDot.rawX - inkTipScreen.x, this.refDot.rawY - inkTipScreen.y);
      this.refDot.lagPx = lag;
      this.spatialLagPx.push(lag);
    }

    if (this.pendingSamples.length < 64) {
      this.pendingSamples.push({ eventTs: latestEventTs, processedAt: done });
    }
  }

  onStrokeEnd(sample: InputSample, handlerStartMs: number): void {
    if (!this.enabled) return;
    const done = performance.now();
    if (handlerStartMs > 0) {
      this.brushCalc.push(Math.max(0, done - handlerStartMs));
    }
    this.strokeActive = false;
    this.lastStrokeActivityAt = done;
    if (this.refDot) {
      this.refDot.rawX = sample.x;
      this.refDot.rawY = sample.y;
      this.refDot.active = false;
    }

    if (!this.replaying && this.recBatches.length > 0) {
      this.recSampleCount++;
      this.recBatches.push({
        type: "up",
        dt: Math.max(0, done - this.recStartMs),
        samples: [stripTime(sample)],
        predicted: [],
      });
      if (this.recSampleCount >= 4) {
        const dur = Math.max(1, done - this.recStartMs);
        this.recordedStroke = {
          id: `rec-${Date.now()}`,
          label: this.recordingArmed
            ? `Trazo grabado (${this.recSampleCount} muestras, ${Math.round(dur)} ms)`
            : `Último trazo (${this.recSampleCount} muestras, ${Math.round(dur)} ms)`,
          createdAt: Date.now(),
          durationMs: dur,
          sampleCount: this.recSampleCount,
          canvasW: this.recCanvasW,
          canvasH: this.recCanvasH,
          batches: this.recBatches,
        };
        this.recordingArmed = false;
      }
      this.recBatches = [];
    }
  }

  onStrokeCancel(): void {
    if (!this.enabled) return;
    this.strokeActive = false;
    this.pendingSamples.length = 0;
    this.recBatches = [];
    if (this.refDot) this.refDot.active = false;
  }

  /** Llamado al inicio de `Editor.frame()` cuando hubo trabajo de trazo o render. */
  onFrameBegin(frameStartMs: number): boolean {
    if (!this.enabled) return false;
    const hasPending = this.pendingSamples.length > 0;
    if (hasPending) {
      for (let i = 0; i < this.pendingSamples.length; i++) {
        const wait = Math.max(0, frameStartMs - this.pendingSamples[i].processedAt);
        this.frameWait.push(wait);
      }
    }
    return hasPending || this.strokeActive;
  }

  /** Llamado al final de `Editor.frame()` tras enviar el render (medición intermedia). */
  onFrameEnd(frameStartMs: number, renderedWork: boolean): void {
    if (!this.enabled) return;
    const end = performance.now();
    const hadPending = this.pendingSamples.length > 0;
    if (renderedWork && (hadPending || this.strokeActive)) {
      this.framesMeasured++;
      this.renderCpu.push(Math.max(0, end - frameStartMs));
      if (hadPending) {
        for (let i = 0; i < this.pendingSamples.length; i++) {
          const evTs = this.pendingSamples[i].eventTs;
          const total = end - evTs;
          if (total >= 0 && total < 2000) {
            this.totalToSubmit.push(total);
          }
        }
      }
    }
    this.pendingSamples.length = 0;
  }

  /** Registra una muestra de tiempo de GPU (ms) desde un `WebGL2GpuTimer`. */
  recordGpuSample(ms: number, sourceLabel: string): void {
    if (!this.enabled) return;
    this.gpuAvailable = true;
    this.gpuReason = sourceLabel;
    this.gpuTime.push(ms);
  }

  setGpuStatus(available: boolean, reason: string): void {
    this.gpuAvailable = available;
    this.gpuReason = reason;
  }

  /** Registra tareas en segundo plano (historial, miniaturas, autoguardado). */
  recordBgTask(kind: BgTaskKind, label: string, durationMs: number): void {
    if (!this.enabled) return;
    const now = performance.now();
    const duringStroke = this.strokeActive || now - this.lastStrokeActivityAt < 120;
    const s = this.bgSummary[kind];
    s.count++;
    if (duringStroke) s.duringStroke++;
    s.totalMs += durationMs;
    if (durationMs > s.maxMs) s.maxMs = durationMs;

    this.recentBg.push({ kind, label, durationMs, at: now, duringStroke });
    if (this.recentBg.length > 24) this.recentBg.shift();
  }

  /** Mide el costo propio del refresco DOM del panel de diagnóstico. */
  recordDiagUiCost(ms: number): void {
    if (!this.enabled) return;
    this.diagUiMs.push(ms);
  }

  private recordDispatchLatency(eventTs: number, handlerNow: number): void {
    if (!Number.isFinite(eventTs) || eventTs <= 0) return;
    const delta = handlerNow - eventTs;
    // Ignora desfases de origen de reloj (>2s) o eventos futuros anómalos.
    if (delta >= -2 && delta < 2000) {
      this.eventDispatch.push(Math.max(0, delta));
    }
  }

  // ------------------------------------------------------------- resumen

  summarize(context: StrokeEngineContext, settings: AbSettingsSnapshot): StrokeDiagSummary {
    const gpuStats = this.gpuTime.stats();
    return {
      enabled: this.enabled,
      strokeActive: this.strokeActive,
      replaying: this.replaying,
      showRefDot: this.showRefDot,
      strokesMeasured: this.strokesMeasured,
      framesMeasured: this.framesMeasured,
      eventDispatch: this.eventDispatch.stats(),
      brushCalc: this.brushCalc.stats(),
      frameWait: this.frameWait.stats(),
      renderCpu: this.renderCpu.stats(),
      totalToSubmit: this.totalToSubmit.stats(),
      gpu: {
        ...gpuStats,
        available: this.gpuAvailable && gpuStats.count > 0,
        reason: this.gpuReason,
      },
      spatialLagPx: this.spatialLagPx.stats(),
      diagUiMs: this.diagUiMs.stats(),
      bgTasks: {
        history: { ...this.bgSummary.history },
        thumbnails: { ...this.bgSummary.thumbnails },
        autosave: { ...this.bgSummary.autosave },
      },
      recentBgTasks: this.recentBg.slice(-8),
      refDot: this.refDot ? { ...this.refDot } : null,
      context,
      settings,
    };
  }
}

function stripTime(s: InputSample): Omit<InputSample, "t"> {
  return {
    x: s.x,
    y: s.y,
    pressure: s.pressure,
    tilt: s.tilt,
    azimuth: s.azimuth,
    twist: s.twist,
    contact: s.contact,
    kind: s.kind,
    predicted: s.predicted,
    barrel: s.barrel,
    eraser: s.eraser,
  };
}

/**
 * Construye un trazo sintético reproducible (curva en S rápida + giro cerrado)
 * para ejecutar pruebas A/B inmediatamente sin depender de grabar a mano.
 */
export function buildSyntheticStroke(canvasW: number, canvasH: number): RecordedStroke {
  const w = Math.max(320, canvasW || 800);
  const h = Math.max(240, canvasH || 600);
  const cx = w * 0.5;
  const cy = h * 0.5;
  const rx = Math.min(w * 0.32, 260);
  const ry = Math.min(h * 0.24, 150);

  const totalSteps = 72;
  const stepMs = 6; // ~166 Hz, similar a una tableta digitalizadora moderna
  const batches: RecordedBatch[] = [];

  const ptAt = (i: number): Omit<InputSample, "t"> => {
    const u = i / totalSteps;
    const x = cx - rx + u * rx * 2;
    const y = cy + Math.sin(u * Math.PI * 2.5) * ry * (0.65 + 0.35 * Math.cos(u * Math.PI));
    const pressure = 0.25 + 0.65 * Math.sin(u * Math.PI);
    return {
      x,
      y,
      pressure,
      tilt: 0.25,
      azimuth: 0.6,
      twist: 0,
      contact: 0,
      kind: "pen",
      predicted: false,
      barrel: false,
      eraser: false,
    };
  };

  batches.push({
    type: "down",
    dt: 0,
    samples: [ptAt(0)],
    predicted: [],
  });

  // Agrupa de a 2 muestras por lote (~83 Hz de entrega con coalesced events)
  for (let i = 1; i < totalSteps; i += 2) {
    const s1 = ptAt(i);
    const s2 = i + 1 < totalSteps ? ptAt(i + 1) : null;
    const samples = s2 ? [s1, s2] : [s1];
    const lastIdx = s2 ? i + 1 : i;
    const nextPt = ptAt(Math.min(totalSteps, lastIdx + 1));
    batches.push({
      type: "move",
      dt: lastIdx * stepMs,
      samples,
      predicted: [{ ...nextPt, predicted: true }],
    });
  }

  batches.push({
    type: "up",
    dt: totalSteps * stepMs,
    samples: [ptAt(totalSteps)],
    predicted: [],
  });

  return {
    id: "synthetic-s-curve",
    label: `Trazo sintético S (${totalSteps + 1} muestras, ${totalSteps * stepMs} ms)`,
    createdAt: Date.now(),
    durationMs: totalSteps * stepMs,
    sampleCount: totalSteps + 1,
    canvasW: w,
    canvasH: h,
    batches,
  };
}
