/**
 * Delegated Ink Trail (`navigator.ink.requestPresenter`) para Chrome/Edge en Windows.
 *
 * Entrega el punto de inicio del trazo directamente al compositor de hardware
 * del sistema operativo (DirectComposition en Windows), pintando la punta viva
 * del lápiz sin pasar por la cola de fotogramas del navegador (-16 a -30 ms).
 *
 * Solo pinta la punta temporal; jamás altera el documento ni el bitmap.
 * Si el navegador no soporta `navigator.ink`, se desactiva de forma transparente.
 */

interface InkTrailStyle {
  color: string;
  diameter: number;
}

interface InkPresenterLike {
  updateInkTrailStartPoint(event: PointerEvent, style: InkTrailStyle): void;
}

interface NavigatorInkLike {
  requestPresenter(param?: { presentationArea?: Element | null }): Promise<InkPresenterLike>;
}

export class DelegatedInkController {
  readonly supported: boolean;
  /** Activo por defecto en Chrome/Edge (Windows DirectComposition) siguiendo el flujo exacto del explainer W3C. */
  enabled = true;
  private presenter: InkPresenterLike | null = null;
  private initFailed = false;
  private activeUpdates = 0;
  private lastError: string | null = null;

  constructor(private presentationArea: HTMLElement) {
    const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { ink?: NavigatorInkLike }) : null;
    this.supported = Boolean(nav?.ink && typeof nav.ink.requestPresenter === "function");
    if (this.supported && nav?.ink) {
      nav.ink
        .requestPresenter({ presentationArea: this.presentationArea })
        .then((p) => {
          this.presenter = p;
        })
        .catch(() => {
          this.initFailed = true;
        });
    }
  }

  get available(): boolean {
    return this.supported && !this.initFailed && this.presenter !== null;
  }

  get statusText(): string {
    if (!this.supported) return "no soportado en este navegador";
    if (this.initFailed) return "rechazado por el navegador";
    if (!this.presenter) return "inicializando…";
    if (!this.enabled) return "disponible (desactivado)";
    if (this.lastError) return `error (${this.lastError})`;
    return this.activeUpdates > 0
      ? `activo (DirectComposition · ${this.activeUpdates} envíos)`
      : "listo (esperando pointermove real)";
  }

  /**
   * Notifica al compositor del SO el punto actual del trazo.
   * Según la especificación MDN, debe recibir el evento `pointermove` real
   * (`isTrusted === true`) del fotograma en curso.
   */
  update(ev: PointerEvent | undefined, color: string, diameterCssPx: number): void {
    if (!this.enabled || !this.presenter || !ev || !ev.isTrusted || ev.type !== "pointermove") return;
    const d = Math.max(1, Math.min(200, diameterCssPx));
    try {
      this.presenter.updateInkTrailStartPoint(ev, { color, diameter: d });
      this.activeUpdates++;
      this.lastError = null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }
}
