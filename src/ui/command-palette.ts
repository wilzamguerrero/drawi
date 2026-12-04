import type { Editor, EditorState } from "../app/editor";
import { DEFAULT_PALETTES } from "../core/color";
import type { BrushMode } from "../stroke/types";
import { ColorPicker } from "./color-picker";
import { clear, el, setClass } from "./dom";
import { MateriaEdge } from "./fx/materia-edge";
import { prefersReducedMotion } from "./fx/materia";
import { icon } from "./icons";
import type { MenuHooks } from "./hotbox/menu";
import { buildCommands, type Command, type CommandEdit } from "./model/to-commands";
import { PressureCurveWidget } from "./pressure-curve";

/**
 * Puertos del super-panel hacia el resto de la app: abrir la opción en el dock
 * (ahora solo Capas), o hacerla nacer como chip flotante en el lienzo.
 */
export interface PalettePorts {
  openPanel(dockTab: string, fieldId: string): void;
  spawnChip(path: number[], id: string): void;
}

interface ModuleSpec {
  id: string;
  title: string;
  icon: string;
  /** Módulo contextual: solo aparece cuando está activo (o si hay búsqueda). */
  contextual?: boolean;
  /** Predicado para mostrar el módulo contextual sin búsqueda. */
  isActive?: (s: EditorState) => boolean;
  /** Etiqueta de insignia cuando es contextual y está activo. */
  badge?: string;
}

const MODULE_SPECS: ModuleSpec[] = [
  { id: "brush", title: "Pincel", icon: "brush" },
  {
    id: "brush-raster-presets",
    title: "Pinceles ráster",
    icon: "grid",
    contextual: true,
    isActive: (s) => s.brush.asRaster && s.brush.mode !== "erase",
    badge: "Biblioteca",
  },
  {
    id: "brush-raster",
    title: "Ajustes ráster",
    icon: "spark",
    contextual: true,
    isActive: (s) => s.brush.asRaster && s.brush.mode !== "erase",
    badge: "Ráster",
  },
  {
    id: "brush-aqua",
    title: "Acuarela",
    icon: "droplet",
    contextual: true,
    isActive: (s) => s.brush.asAqua && s.brush.mode !== "erase",
    badge: "Fluido",
  },
  { id: "brush-response", title: "Presión y respuesta", icon: "smooth" },
  { id: "color", title: "Color", icon: "palette" },
  { id: "matter", title: "Materia", icon: "shape" },
  { id: "symmetry", title: "Simetría", icon: "symmetry" },
  {
    id: "brush-3d",
    title: "Espacio 3D",
    icon: "cube",
    contextual: true,
    isActive: (s) => s.mode3d,
    badge: "3D",
  },
  { id: "select", title: "Selección y vista", icon: "selectOutline" },
  { id: "layers", title: "Capas", icon: "layers" },
  { id: "file", title: "Archivo y sistema", icon: "file" },
];

const BRUSH_MODES: { mode: BrushMode; label: string; icon: string; key: string }[] = [
  { mode: "stroke", label: "Trazo", icon: "brush", key: "1" },
  { mode: "fill", label: "Relleno", icon: "droplet", key: "2" },
  { mode: "pull", label: "Arrastre", icon: "matter", key: "3" },
  { mode: "erase", label: "Borrador", icon: "eraser", key: "4" },
];

/** Toggles que hacen aparecer o desaparecer módulos contextuales al instante. */
const CONTEXT_SWITCH_IDS = new Set([
  "as-raster",
  "as-aqua",
  "as-matter",
  "space-on",
  "mode-stroke",
  "mode-fill",
  "mode-pull",
  "mode-erase",
]);

// -------------------------------------------------------------- búsqueda difusa

function fold(s: string): string {
  let out = "";
  for (const ch of s) {
    const f = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    out += f.length ? f[0] : ch.toLowerCase();
  }
  return out;
}

function fuzzy(query: string, text: string): { score: number; hits: number[] } | null {
  const q = fold(query);
  const t = fold(text);
  if (!q) return { score: 0, hits: [] };
  const hits: number[] = [];
  let score = 0;
  let qi = 0;
  let prev = -2;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    hits.push(ti);
    score += prev === ti - 1 ? 6 : 1;
    if (ti === 0 || t[ti - 1] === " " || t[ti - 1] === "-") score += 9;
    prev = ti;
    qi++;
  }
  if (qi < q.length) return null;
  if (t.startsWith(q)) score += 16;
  score -= t.length * 0.05;
  return { score, hits };
}

/**
 * Super-panel modular con buscador (Tab / Ctrl+K).
 *
 * Ocupa toda la pantalla dejando un margen exterior respirable, con buscador
 * fijo arriba y un tablero infinito scrollable de tarjetas modulares —cada una
 * envuelta en su propia piel orgánica animada (`MateriaEdge`)—. Agrupa Pincel,
 * Pincel ráster (contextual), Acuarela (contextual), Respuesta, Color, Materia,
 * Simetría, Espacio 3D (contextual), Selección y Archivo/Sistema, manteniendo
 * edición en línea y creación de chips radiales desde cualquier opción.
 */
export class CommandPalette {
  readonly el: HTMLElement;
  private open = false;

  private static readonly GHOST_KEY = "drawi.ui.ghost";

  private editor: Editor;
  private hooks: MenuHooks;
  private ports: PalettePorts;

  private shell: HTMLElement;
  private topbar: HTMLElement;
  private topEdge: MateriaEdge;
  private input: HTMLInputElement;
  private clearBtn: HTMLButtonElement;
  private matchCount: HTMLElement;
  private ghostBtn!: HTMLButtonElement;
  private ghostMode = false;
  private quickModes: Map<BrushMode, HTMLButtonElement> = new Map();
  private quickSelectBtn!: HTMLButtonElement;
  private board: HTMLElement;

  /** Pieles vivas de cada tarjeta modular montada actualmente. */
  private cardEdges: MateriaEdge[] = [];
  private collapsedModules = new Set<string>();

  private commands: Command[] = [];
  private filtered: Command[] = [];
  private rows: HTMLElement[] = [];
  private activeIndex = -1;
  private query = "";
  private hideTimer = 0;
  private enterTimer = 0;
  private ghostScroll = 0;

  // Widgets persistentes para no perder el estado de arrastre.
  private colorPicker: ColorPicker | null = null;
  private pressureCurve: PressureCurveWidget | null = null;
  private lastCols = 0;
  private onResize = (): void => {
    if (!this.open) return;
    const cols = this.computeCols();
    if (cols !== this.lastCols) this.refreshLive();
  };

  constructor(editor: Editor, hooks: MenuHooks, ports: PalettePorts) {
    this.editor = editor;
    this.hooks = hooks;
    this.ports = ports;

    this.input = el("input", {
      class: "cmd-input",
      type: "text",
      placeholder: "Buscar herramienta, pincel, materia, simetría, diagnóstico…",
      aria: { label: "Buscar herramienta o accion" },
    }) as HTMLInputElement;
    this.input.autocomplete = "off";
    this.input.spellcheck = false;
    this.input.addEventListener("input", () => {
      this.query = this.input.value;
      this.clearBtn.hidden = this.query.length === 0;
      this.renderBoard();
    });

    this.clearBtn = el("button", {
      class: "cmd-clear-btn",
      type: "button",
      title: "Limpiar búsqueda",
      html: icon("close"),
    }) as HTMLButtonElement;
    this.clearBtn.hidden = true;
    this.clearBtn.addEventListener("click", () => {
      this.query = "";
      this.input.value = "";
      this.clearBtn.hidden = true;
      this.renderBoard();
      this.input.focus({ preventScroll: true });
    });

    this.matchCount = el("span", { class: "cmd-count" });

    // Barra compacta de herramientas rápidas (Selección + 4 modos de pincel con iconos).
    const quickBar = el("div", { class: "cmd-quick-modes", role: "group", aria: { label: "Modos rápidos" } });
    this.quickSelectBtn = el("button", {
      class: "cmd-qbtn",
      type: "button",
      title: "Selección (V)",
      html: icon("select"),
    }) as HTMLButtonElement;
    this.quickSelectBtn.addEventListener("click", () => {
      this.editor.setTool("select");
      this.syncQuickModes();
    });
    quickBar.appendChild(this.quickSelectBtn);
    quickBar.appendChild(el("span", { class: "cmd-qsep" }));

    for (const m of BRUSH_MODES) {
      const b = el("button", {
        class: "cmd-qbtn",
        type: "button",
        title: `${m.label} (${m.key})`,
        html: icon(m.icon),
      }) as HTMLButtonElement;
      b.addEventListener("click", () => {
        this.editor.setTool("brush");
        this.editor.setBrush({ mode: m.mode });
        this.refreshLive();
      });
      this.quickModes.set(m.mode, b);
      quickBar.appendChild(b);
    }

    // Accesos directos compactos a paneles flotantes (Rueda y Diagnóstico).
    const quickTools = el("div", { class: "cmd-quick-tools" });
    const wheelBtn = el("button", {
      class: "cmd-qpill",
      type: "button",
      title: "Rueda de color (R)",
      html: `${icon("wheel")}<span>Rueda</span>`,
    });
    wheelBtn.addEventListener("click", () => {
      this.hide();
      this.hooks.toggleWheel();
    });
    quickTools.appendChild(wheelBtn);

    if (this.hooks.diagnostics) {
      const diagBtn = el("button", {
        class: "cmd-qpill",
        type: "button",
        title: "Diagnóstico de trazo y latencia (Ctrl+Alt+P)",
        html: `${icon("help")}<span>Diag</span>`,
      });
      diagBtn.addEventListener("click", () => {
        this.hide();
        this.hooks.diagnostics?.();
      });
      quickTools.appendChild(diagBtn);
    }

    // Modo transparente: oculta los fondos/sombras de materia y adapta textos/iconos al lienzo.
    this.ghostMode = this.readGhostPref();
    this.applyGhostMode();
    this.ghostBtn = el("button", {
      class: `cmd-qpill${this.ghostMode ? " is-active" : ""}`,
      type: "button",
      title: "Ocultar fondos de materia y adaptar la interfaz al color del lienzo",
      html: `${icon(this.ghostMode ? "eyeOff" : "eye")}<span>Transparente</span>`,
    }) as HTMLButtonElement;
    this.ghostBtn.addEventListener("click", () => {
      this.ghostMode = !this.ghostMode;
      this.writeGhostPref(this.ghostMode);
      this.applyGhostMode();
      setClass(this.ghostBtn, "is-active", this.ghostMode);
      this.ghostBtn.innerHTML = `${icon(this.ghostMode ? "eyeOff" : "eye")}<span>Transparente</span>`;
      this.editor.status(this.ghostMode ? "Interfaz transparente adaptativa" : "Fondos de materia restaurados");
    });
    quickTools.appendChild(this.ghostBtn);

    const closeBtn = el("button", {
      class: "cmd-close-btn",
      type: "button",
      title: "Cerrar (Esc / Tab)",
      html: icon("close"),
    });
    closeBtn.addEventListener("click", () => this.hide());

    const topInner = el("div", { class: "cmd-topbar-inner" }, [
      el("span", { class: "cmd-search-ico", html: icon("search") }),
      this.input,
      this.clearBtn,
      this.matchCount,
      quickBar,
      quickTools,
      el("span", { class: "cmd-hint", html: `Enter ${icon("enter")}` }),
      closeBtn,
    ]);

    this.topEdge = new MateriaEdge({ fill: "#161619", radius: 18, amplitude: 5, inset: 10, full: true });
    this.topEdge.el.classList.add("cmd-card-skin");

    this.topbar = el("header", { class: "cmd-topbar" }, [this.topEdge.el, topInner]);

    this.board = el("div", { class: "cmd-board", role: "listbox", aria: { label: "Paneles modulares" } });

    this.shell = el("div", { class: "cmd-shell", role: "dialog", aria: { label: "Super-panel modular" } }, [
      this.topbar,
      this.board,
    ]);

    this.el = el("div", { class: "cmd-overlay" }, [this.shell]);
    this.el.hidden = true;

    // Clic fuera de las tarjetas/barra (en el fondo del overlay o huecos entre columnas): cerrar.
    this.el.addEventListener("pointerdown", (e) => {
      const t = e.target as HTMLElement | null;
      if (
        t === this.el ||
        t === this.shell ||
        t === this.board ||
        (t && t.classList.contains("cmd-masonry-col"))
      ) {
        this.hide();
      }
    });
    this.el.addEventListener("keydown", (e) => this.onKey(e));
    // En modo transparente, `.cmd-overlay` usa `overflow: visible` para no aislar
    // `mix-blend-mode: difference` de cada tarjeta (permitiendo que el selector de
    // Color conserve sus colores reales). Desplazamos con `margin-top` al girar la rueda.
    this.el.addEventListener(
      "wheel",
      (e) => {
        if (!this.open || !this.ghostMode) return;
        const maxScroll = Math.max(0, this.shell.scrollHeight - window.innerHeight + 84);
        if (maxScroll <= 0) return;
        e.preventDefault();
        this.ghostScroll = Math.max(0, Math.min(maxScroll, this.ghostScroll + e.deltaY));
        this.shell.style.marginTop = `${-this.ghostScroll}px`;
      },
      { passive: false },
    );
    window.addEventListener("resize", this.onResize);
  }

  private applyGhostMode(): void {
    document.documentElement.classList.toggle("ui-ghost", this.ghostMode);
    if (!this.ghostMode) {
      this.ghostScroll = 0;
      if (this.shell) this.shell.style.marginTop = "";
    } else if (this.el && this.open) {
      this.el.scrollTop = 0;
    }
  }

  private readGhostPref(): boolean {
    try {
      return window.localStorage.getItem(CommandPalette.GHOST_KEY) === "1";
    } catch {
      return false;
    }
  }

  private writeGhostPref(on: boolean): void {
    try {
      window.localStorage.setItem(CommandPalette.GHOST_KEY, on ? "1" : "0");
    } catch {
      // Sin almacenamiento (modo privado)
    }
  }

  mount(parent: HTMLElement): void {
    parent.appendChild(this.el);
  }

  get isOpen(): boolean {
    return this.open;
  }

  toggle(): void {
    if (this.open) this.hide();
    else this.show();
  }

  show(): void {
    if (this.open) return;
    window.clearTimeout(this.hideTimer);
    window.clearTimeout(this.enterTimer);
    this.el.hidden = false;
    this.open = true;

    this.commands = buildCommands(this.editor, this.editor.state, this.hooks);
    this.input.value = this.query;
    this.clearBtn.hidden = this.query.length === 0;
    this.syncQuickModes();
    this.renderBoard();

    if (this.ghostMode) {
      this.ghostScroll = 0;
      this.shell.style.marginTop = "";
    }
    this.topEdge.start();
    for (const e of this.cardEdges) e.start();

    this.el.classList.remove("is-closing");
    if (prefersReducedMotion()) {
      this.el.classList.add("is-visible");
      this.focusInput();
      return;
    }

    this.el.classList.add("is-entering");
    void this.el.offsetWidth;
    this.el.classList.add("is-visible");
    this.enterTimer = window.setTimeout(() => {
      this.el.classList.remove("is-entering");
    }, 460);
    requestAnimationFrame(() => this.focusInput());
  }

  hide(): void {
    if (!this.open) return;
    this.open = false;
    window.clearTimeout(this.enterTimer);
    this.input.blur();
    if (document.activeElement instanceof HTMLElement && this.el.contains(document.activeElement)) {
      document.activeElement.blur();
    }

    this.topEdge.stop();
    for (const e of this.cardEdges) e.stop();
    this.el.classList.remove("is-visible", "is-entering");

    if (prefersReducedMotion()) {
      this.el.hidden = true;
      return;
    }

    this.el.classList.add("is-closing");
    window.clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => {
      if (!this.open) {
        this.el.hidden = true;
        this.el.classList.remove("is-closing");
      }
    }, 280);
  }

  /** Reconstruye el tablero preservando scroll cuando cambia un modo contextual en vivo. */
  private refreshLive(): void {
    if (!this.open) return;
    const prevScroll = this.el.scrollTop;
    this.commands = buildCommands(this.editor, this.editor.state, this.hooks);
    this.syncQuickModes();
    this.renderBoard();
    this.el.scrollTop = prevScroll;
  }

  private computeCols(): number {
    const w = window.innerWidth;
    if (w >= 1180) return 3;
    if (w >= 780) return 2;
    return 1;
  }

  private syncQuickModes(): void {
    const s = this.editor.state;
    setClass(this.quickSelectBtn, "is-active", s.tool === "select");
    for (const [mode, btn] of this.quickModes) {
      setClass(btn, "is-active", s.tool === "brush" && s.brush.mode === mode);
    }
  }

  private onKey(e: KeyboardEvent): void {
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        this.setActive(this.activeIndex + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        this.setActive(this.activeIndex - 1);
        break;
      case "Tab":
        e.preventDefault();
        e.stopPropagation();
        this.hide();
        break;
      case "Enter":
        e.preventDefault();
        this.runActive();
        break;
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        this.hide();
        break;
      default:
        break;
    }
  }

  private focusInput(): void {
    this.input.focus({ preventScroll: true });
    if (this.query.length > 0) this.input.select();
  }

  private clearBoard(): void {
    for (const e of this.cardEdges) e.dispose();
    this.cardEdges = [];
    this.filtered = [];
    this.rows = [];
    clear(this.board);
  }

  /** Pinta las tarjetas modulares (filtradas y marcadas si hay consulta). */
  private renderBoard(): void {
    this.clearBoard();
    const s = this.editor.state;
    const q = this.query.trim();
    const isSearching = q.length > 0;

    // Agrupar comandos por moduleId.
    const byModule = new Map<string, Array<{ cmd: Command; hits: number[]; score: number }>>();

    for (const cmd of this.commands) {
      // Los 4 modos del pincel ya viven como botones iconográficos en la barra superior y
      // en la cabecera de la tarjeta Pincel; solo los mostramos como filas al buscar.
      if (!isSearching && cmd.kind === "mode") continue;
      // Sin búsqueda, ocultamos campos contextuales que no aplican al modo actual.
      if (!isSearching && !cmd.visible) continue;

      if (!isSearching) {
        let arr = byModule.get(cmd.moduleId);
        if (!arr) {
          arr = [];
          byModule.set(cmd.moduleId, arr);
        }
        arr.push({ cmd, hits: [], score: 0 });
      } else {
        const label = fuzzy(q, cmd.label);
        if (label) {
          let arr = byModule.get(cmd.moduleId);
          if (!arr) {
            arr = [];
            byModule.set(cmd.moduleId, arr);
          }
          arr.push({ cmd, hits: label.hits, score: label.score });
          continue;
        }
        const alt = fuzzy(q, `${cmd.trail.join(" ")} ${cmd.keywords}`);
        if (alt) {
          let arr = byModule.get(cmd.moduleId);
          if (!arr) {
            arr = [];
            byModule.set(cmd.moduleId, arr);
          }
          arr.push({ cmd, hits: [], score: alt.score - 8 });
        }
      }
    }

    if (isSearching) {
      for (const arr of byModule.values()) arr.sort((a, b) => b.score - a.score);
    }

    // Al buscar, ordenamos los módulos por su mejor coincidencia para que la tarjeta
    // más relevante aparezca primero y Enter ejecute la mejor opción al instante.
    const orderedSpecs = isSearching
      ? [...MODULE_SPECS].sort((a, b) => {
          const sa = byModule.get(a.id)?.[0]?.score ?? -999;
          const sb = byModule.get(b.id)?.[0]?.score ?? -999;
          return sb - sa;
        })
      : MODULE_SPECS;

    const colCount = this.computeCols();
    this.lastCols = colCount;
    const cols: HTMLElement[] = [];
    const colHeights: number[] = [];
    for (let i = 0; i < colCount; i++) {
      const col = el("div", { class: "cmd-masonry-col" });
      cols.push(col);
      colHeights.push(0);
    }

    let renderedCards = 0;

    for (const spec of orderedSpecs) {
      const items = byModule.get(spec.id) ?? [];

      // Sin búsqueda: ocultar módulos contextuales inactivos (p. ej. Ráster si asRaster=false).
      if (!isSearching && spec.contextual && spec.isActive && !spec.isActive(s)) continue;

      // Con búsqueda: mostrar módulos con coincidencias o widgets propios que coincidan.
      const colorSearchHit = isSearching && spec.id === "color" && !!fuzzy(q, "color paleta swatches rueda hsv");
      const presetSearchHit =
        isSearching &&
        spec.id === "brush-raster-presets" &&
        !!fuzzy(q, "pinceles raster abr presets biblioteca importar guardar");
      const curveSearchHit =
        isSearching &&
        spec.id === "brush-response" &&
        !!fuzzy(q, "curva presion pressure curve lapiz suave fuerte magma");
      if (isSearching && items.length === 0 && !colorSearchHit && !presetSearchHit && !curveSearchHit) continue;

      // Sin búsqueda: omitir módulos sin controles (salvo los de widget propio).
      const hasOwnWidget = spec.id === "color" || spec.id === "brush-raster-presets";
      if (!isSearching && items.length === 0 && !hasOwnWidget) continue;

      const card = this.buildModuleCard(spec, items, s, isSearching);

      // Masonry dinámico: asigna cada tarjeta a la columna más corta estimada
      // (en búsqueda, las 3 primeras llenan de izquierda a derecha para que el #1 quede arriba-izquierda).
      let targetCol = 0;
      if (isSearching && renderedCards < colCount) {
        targetCol = renderedCards;
      } else {
        let minH = colHeights[0];
        for (let c = 1; c < colCount; c++) {
          if (colHeights[c] < minH) {
            minH = colHeights[c];
            targetCol = c;
          }
        }
      }
      cols[targetCol].appendChild(card);

      // Dirección y retardo de ensamblado dinámico según columna y posición:
      // izquierda entra desde la izquierda, centro desde abajo, derecha desde la derecha.
      let enterX = 0;
      let enterY = 34;
      if (colCount >= 3) {
        if (targetCol === 0) {
          enterX = -46;
          enterY = renderedCards < colCount ? -14 : 22;
        } else if (targetCol === 2) {
          enterX = 46;
          enterY = renderedCards < colCount ? -14 : 22;
        } else {
          enterX = 0;
          enterY = renderedCards < colCount ? -26 : 42;
        }
      } else if (colCount === 2) {
        enterX = targetCol === 0 ? -40 : 40;
        enterY = 18;
      } else {
        enterX = renderedCards % 2 === 0 ? -28 : 28;
        enterY = 22;
      }
      card.style.setProperty("--enter-x", `${enterX}px`);
      card.style.setProperty("--enter-y", `${enterY}px`);
      card.style.setProperty("--enter-delay", `${Math.min(renderedCards, 7) * 26}ms`);
      card.style.setProperty("--exit-delay", `${Math.min(renderedCards, 6) * 16}ms`);

      // Peso estimado para equilibrar columnas sin causar forced reflow por cada tarjeta.
      const collapsed = !isSearching && this.collapsedModules.has(spec.id);
      let estH = 72;
      if (!collapsed) {
        estH += items.length * 34;
        if (spec.id === "color") estH += 270;
        else if (spec.id === "brush-response") estH += 190;
        else if (spec.id === "brush-raster-presets") {
          estH += 64 + Math.ceil(Math.max(1, s.rasterPresets.length) / 4) * 66;
        } else if (spec.id === "brush") estH += 48;
      }
      colHeights[targetCol] += estH;
      renderedCards++;
    }

    if (renderedCards === 0) {
      this.board.appendChild(
        el("div", { class: "cmd-empty-card" }, [
          el("span", { class: "cmd-empty-ico", html: icon("search") }),
          el("span", { text: `Sin resultados para “${q}”` }),
        ]),
      );
      this.activeIndex = -1;
      this.matchCount.textContent = "0";
      this.matchCount.hidden = false;
      return;
    }

    for (const col of cols) {
      if (col.childElementCount > 0) this.board.appendChild(col);
    }

    if (isSearching) {
      this.matchCount.textContent = `${this.filtered.length}`;
      this.matchCount.hidden = false;
      this.setActive(0);
    } else {
      this.matchCount.hidden = true;
      this.activeIndex = -1;
    }
  }

  private buildModuleCard(
    spec: ModuleSpec,
    items: Array<{ cmd: Command; hits: number[]; score: number }>,
    s: EditorState,
    isSearching: boolean,
  ): HTMLElement {
    const collapsed = !isSearching && this.collapsedModules.has(spec.id);

    const headLeft = el("div", { class: "cmd-card-title-wrap" }, [
      el("span", { class: "cmd-card-ico", html: icon(spec.icon) }),
      el("h3", { class: "cmd-card-title", text: spec.title }),
    ]);
    if (spec.contextual && spec.isActive?.(s)) {
      headLeft.appendChild(el("span", { class: "cmd-card-badge", text: spec.badge ?? "Activo" }));
    }

    const collapseBtn = el("button", {
      class: "cmd-card-toggle",
      type: "button",
      title: collapsed ? "Expandir módulo" : "Colapsar módulo",
      html: icon("chevron"),
    });

    const head = el("div", { class: "cmd-card-head" }, [headLeft, collapseBtn]);

    const body = el("div", { class: "cmd-card-body" });

    // Widgets modulares enriquecidos propios de cada dominio.
    if (!isSearching) {
      if (spec.id === "brush") body.appendChild(this.buildBrushHeaderWidget(s));
      else if (spec.id === "brush-raster-presets") body.appendChild(this.buildRasterPresetsWidget(s));
      else if (spec.id === "brush-response") body.appendChild(this.buildPressureCurveWidget(s));
      else if (spec.id === "color") body.appendChild(this.buildColorWidget(s));
      else if (spec.id === "symmetry") body.appendChild(this.buildSymmetryWidget(s));
      else if (spec.id === "matter") body.appendChild(this.buildMatterWidget());
    } else {
      if (spec.id === "color") body.appendChild(this.buildColorWidget(s));
      else if (spec.id === "brush-raster-presets") body.appendChild(this.buildRasterPresetsWidget(s));
      else if (spec.id === "brush-response" && fuzzy(this.query.trim(), "curva presion pressure curve lapiz suave fuerte magma")) {
        body.appendChild(this.buildPressureCurveWidget(s));
      }
    }

    if (items.length > 0) {
      const list = el("ul", { class: "cmd-card-list" });
      for (const { cmd, hits } of items) {
        const idx = this.filtered.length;
        this.filtered.push(cmd);
        const row = this.buildRow(cmd, hits, idx, isSearching);
        this.rows.push(row);
        list.appendChild(row);
      }
      body.appendChild(list);
    }

    const inner = el("div", { class: "cmd-card-inner" }, [head, body]);

    // Piel orgánica animada (MateriaEdge) para cada tarjeta, como el mockup.
    const edge = new MateriaEdge({ fill: "#161619", radius: 20, amplitude: 6.5, inset: 12, full: true });
    edge.el.classList.add("cmd-card-skin");
    this.cardEdges.push(edge);
    if (this.open) edge.start();

    const card = el("section", { class: "cmd-card", dataset: { module: spec.id } }, [edge.el, inner]);
    if (spec.contextual && spec.isActive?.(s)) card.classList.add("is-contextual");
    if (collapsed) card.classList.add("is-collapsed");

    const toggleCollapse = (ev: Event): void => {
      ev.stopPropagation();
      if (this.collapsedModules.has(spec.id)) {
        this.collapsedModules.delete(spec.id);
        card.classList.remove("is-collapsed");
        collapseBtn.title = "Colapsar módulo";
      } else {
        this.collapsedModules.add(spec.id);
        card.classList.add("is-collapsed");
        collapseBtn.title = "Expandir módulo";
      }
    };
    head.addEventListener("click", toggleCollapse);

    return card;
  }

  /** Cabecera compacta iconográfica para el módulo Pincel (4 modos + accesos rápidos). */
  private buildBrushHeaderWidget(s: EditorState): HTMLElement {
    const modeRow = el("div", { class: "cmd-mode-strip", role: "group", aria: { label: "Modo de pincel" } });
    for (const m of BRUSH_MODES) {
      const active = s.tool === "brush" && s.brush.mode === m.mode;
      const btn = el("button", {
        class: `cmd-mode-btn${active ? " is-active" : ""}`,
        type: "button",
        title: `${m.label} (${m.key})`,
        html: `${icon(m.icon)}<span>${m.label}</span>`,
      });
      btn.addEventListener("click", () => {
        this.editor.setTool("brush");
        this.editor.setBrush({ mode: m.mode });
        this.refreshLive();
      });
      modeRow.appendChild(btn);
    }
    return modeRow;
  }

  /** Editor visual interactivo de la curva de presión (antes en el botón Avanzado). */
  private buildPressureCurveWidget(s: EditorState): HTMLElement {
    if (!this.pressureCurve) {
      this.pressureCurve = new PressureCurveWidget(s.brush.pressureCurve, (curve) => {
        this.editor.setBrush({ pressureCurve: curve });
      });
    } else {
      this.pressureCurve.set(s.brush.pressureCurve);
    }
    return el("div", { class: "cmd-widget-block cmd-pcurve-block" }, [this.pressureCurve.el]);
  }

  /** Biblioteca dedicada de pinceles ráster (.abr / presets) en su propio panel modular. */
  private buildRasterPresetsWidget(s: EditorState): HTMLElement {
    const wrap = el("div", { class: "cmd-widget-block cmd-presets-only" });
    const grid = el("div", { class: "cmd-preset-grid" });

    if (s.rasterPresets.length === 0) {
      grid.appendChild(el("span", { class: "cmd-widget-note", text: "Sin presets guardados — importa un .abr o guarda el pincel actual." }));
    } else {
      for (const p of s.rasterPresets) {
        const active = p.id === s.rasterPresetId;
        const img = el("img", { class: "cmd-preset-img" }) as HTMLImageElement;
        if (p.thumb) img.src = p.thumb;
        img.alt = p.name;
        const btn = el("button", {
          class: `cmd-preset-cell${active ? " is-active" : ""}`,
          type: "button",
          title: `${p.name} — clic para usar`,
        }, [img, el("span", { class: "cmd-preset-name", text: p.name })]);
        btn.addEventListener("click", () => {
          this.editor.applyRasterPreset(p.id);
          this.refreshLive();
        });
        grid.appendChild(btn);
      }
    }

    const fileInput = el("input", { type: "file", style: { display: "none" } }) as HTMLInputElement;
    fileInput.accept = ".abr,.json,application/json";
    fileInput.addEventListener("change", () => {
      const f = fileInput.files?.[0];
      fileInput.value = "";
      if (!f) return;
      if (f.name.toLowerCase().endsWith(".abr")) {
        void f.arrayBuffer().then((buf) => {
          const n = this.editor.importAbrBuffer(buf, f.name.replace(/\.abr$/i, ""));
          this.editor.status(n > 0 ? `${n} pincel(es) ABR importados` : `No se pudo importar ${f.name}`);
          this.refreshLive();
        });
      } else {
        void f.text().then((txt) => {
          const n = this.editor.importRasterPresetsJson(txt);
          this.editor.status(n > 0 ? `${n} pincel(es) cargados` : "JSON de pinceles inválido");
          this.refreshLive();
        });
      }
    });

    const actions = el("div", { class: "cmd-widget-actions" }, [
      el("button", {
        class: "cmd-mini-btn",
        type: "button",
        text: "Importar .abr",
        on: { click: () => fileInput.click() },
      }),
      el("button", {
        class: "cmd-mini-btn",
        type: "button",
        text: "Exportar .json",
        on: {
          click: () => {
            const json = this.editor.exportRasterPresetsJson();
            const blob = new Blob([json], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = el("a", {}) as HTMLAnchorElement;
            a.href = url;
            a.download = "pinceles.drawi.json";
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          },
        },
      }),
      el("button", {
        class: "cmd-mini-btn",
        type: "button",
        text: "Guardar actual",
        on: {
          click: () => {
            this.editor.addCurrentAsPreset();
            this.refreshLive();
          },
        },
      }),
    ]);

    wrap.append(grid, actions, fileInput);
    return wrap;
  }

  /** Módulo compacto de Color: primario/secundario, Rueda, HSV picker, paletas y recientes. */
  private buildColorWidget(s: EditorState): HTMLElement {
    const wrap = el("div", { class: "cmd-widget-block cmd-color-widget" });

    const prim = el("span", { class: "cmd-swatch-prim", title: "Color primario" });
    prim.style.background = s.color;
    const sec = el("button", {
      class: "cmd-swatch-sec",
      type: "button",
      title: "Color secundario · clic para intercambiar (X)",
      on: {
        click: () => {
          this.editor.swapColors();
          this.refreshLive();
        },
      },
    });
    sec.style.background = s.secondaryColor;

    const topRow = el("div", { class: "cmd-color-top" }, [
      el("div", { class: "cmd-swatch-pair" }, [sec, prim]),
      el("button", {
        class: "cmd-mini-btn",
        type: "button",
        title: "Intercambiar primario ⇄ secundario (X)",
        html: `${icon("swap")}<span>Invertir</span>`,
        on: {
          click: () => {
            this.editor.swapColors();
            this.refreshLive();
          },
        },
      }),
      el("button", {
        class: "cmd-mini-btn",
        type: "button",
        title: "Abrir rueda de color flotante (R)",
        html: `${icon("wheel")}<span>Rueda</span>`,
        on: {
          click: () => {
            this.hide();
            this.hooks.toggleWheel();
          },
        },
      }),
    ]);

    if (!this.colorPicker) {
      this.colorPicker = new ColorPicker(s.color, (hex) => {
        this.editor.setColor(hex);
        prim.style.background = hex;
      });
    } else {
      this.colorPicker.set(s.color);
    }

    // Selector de paleta + muestras
    const palTabs = el("div", { class: "cmd-pal-tabs" });
    DEFAULT_PALETTES.forEach((p, idx) => {
      const b = el("button", {
        class: `cmd-pal-tab${idx === s.paletteIndex ? " is-active" : ""}`,
        type: "button",
        text: p.name,
        on: {
          click: () => {
            this.editor.setPalette(idx);
            this.refreshLive();
          },
        },
      });
      palTabs.appendChild(b);
    });

    const swGrid = el("div", { class: "cmd-swatches" });
    for (const hex of s.palette.colors) {
      const sw = el("button", {
        class: `cmd-sw${hex.toLowerCase() === s.color.toLowerCase() ? " is-active" : ""}`,
        type: "button",
        title: hex,
        on: {
          click: () => {
            this.editor.setColor(hex);
            this.colorPicker?.set(hex);
            prim.style.background = hex;
          },
        },
      });
      sw.style.background = hex;
      swGrid.appendChild(sw);
    }

    wrap.append(topRow, this.colorPicker.el, palTabs, swGrid);

    if (s.recentColors.length > 0) {
      const recGrid = el("div", { class: "cmd-swatches cmd-swatches-recent" });
      for (const hex of s.recentColors.slice(0, 10)) {
        const sw = el("button", {
          class: "cmd-sw",
          type: "button",
          title: `Reciente ${hex}`,
          on: {
            click: () => {
              this.editor.setColor(hex);
              this.colorPicker?.set(hex);
              prim.style.background = hex;
            },
          },
        });
        sw.style.background = hex;
        recGrid.appendChild(sw);
      }
      wrap.appendChild(recGrid);
    }

    return wrap;
  }

  /** Presets rápidos de ángulo y rotación dentro del módulo Simetría. */
  private buildSymmetryWidget(s: EditorState): HTMLElement {
    const curDeg = Math.round((s.symmetry.angle * 180) / Math.PI);
    const wrap = el("div", { class: "cmd-widget-block" });
    const angles = el("div", { class: "cmd-widget-actions" }, [
      ...[0, 45, 90].map((deg) =>
        el("button", {
          class: `cmd-mini-btn${curDeg === deg ? " is-active" : ""}`,
          type: "button",
          text: `${deg}°`,
          on: {
            click: () => {
              this.editor.setSymmetry({ angle: (deg * Math.PI) / 180 });
              this.refreshLive();
            },
          },
        }),
      ),
      el("button", { class: "cmd-mini-btn", type: "button", text: "90° ↻", on: { click: () => this.editor.rotateContent(90) } }),
      el("button", { class: "cmd-mini-btn", type: "button", text: "90° ↺", on: { click: () => this.editor.rotateContent(-90) } }),
      el("button", { class: "cmd-mini-btn", type: "button", text: "Flip H", on: { click: () => this.editor.flipContentHorizontal() } }),
      el("button", { class: "cmd-mini-btn", type: "button", text: "Flip V", on: { click: () => this.editor.flipContentVertical() } }),
    ]);
    wrap.appendChild(angles);
    return wrap;
  }

  /** Acceso rápido a Hornear a tinta en el módulo Materia. */
  private buildMatterWidget(): HTMLElement {
    return el("div", { class: "cmd-widget-block" }, [
      el("div", { class: "cmd-widget-actions" }, [
        el("button", {
          class: "cmd-mini-btn",
          type: "button",
          title: "Convierte el contorno fundido en trazos editables",
          html: `${icon("bake")}<span>Hornear a tinta</span>`,
          on: { click: () => this.editor.bakeMatter() },
        }),
      ]),
    ]);
  }

  private buildRow(cmd: Command, hits: number[], idx: number, isSearching: boolean): HTMLElement {
    const row = el("li", { class: "cmd-row", role: "option" });

    // Si el control numérico tiene dynamicToggle (Tamaño, Opacidad, Flujo), mostramos el
    // icono interactivo de presión al frente; si no, el icono normal de la orden.
    if (cmd.edit?.kind === "number" && cmd.edit.dynamicToggle) {
      const dt = cmd.edit.dynamicToggle;
      const dynBtn = el("button", {
        class: "cmd-dyn-btn",
        type: "button",
        title: dt.title ?? "Activar dinámica por presión",
        html: icon("brush"),
      });
      const syncDyn = (): void => {
        const on = dt.get();
        setClass(dynBtn, "is-on", on);
        dynBtn.setAttribute("aria-pressed", String(on));
      };
      syncDyn();
      dynBtn.addEventListener("pointerdown", (ev) => ev.stopPropagation());
      dynBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        dt.set(!dt.get());
        syncDyn();
      });
      row.appendChild(dynBtn);
    } else {
      row.appendChild(el("span", { class: "cmd-ico", html: cmd.icon ? icon(cmd.icon) : "" }));
    }

    row.appendChild(this.renderMain(cmd, hits, isSearching));

    const editEl = this.renderEdit(cmd, row);
    if (editEl) row.appendChild(editEl);

    row.appendChild(this.renderActions(cmd));

    setClass(row, "is-on", cmd.on);
    setClass(row, "is-disabled", cmd.disabled);
    if (isSearching && hits.length > 0) row.classList.add("is-match");

    row.addEventListener("pointermove", () => {
      if (this.activeIndex !== idx) this.setActive(idx, false);
    });
    row.addEventListener("click", () => {
      this.setActive(idx, false);
      this.runActive();
    });

    return row;
  }

  private renderMain(cmd: Command, hits: number[], isSearching: boolean): HTMLElement {
    const kids: HTMLElement[] = [this.renderLabel(cmd.label, hits)];
    // Mostramos la sub-ruta cuando hay subgrupo (p. ej. Física, Acabado) o en búsqueda.
    const subTrail = isSearching ? cmd.trail : cmd.trail.slice(1);
    if (subTrail.length > 0) {
      kids.push(el("span", { class: "cmd-trail", text: subTrail.join(" › ") }));
    }
    return el("span", { class: "cmd-main" }, kids);
  }

  private renderActions(cmd: Command): HTMLElement {
    const acts = el("span", { class: "cmd-actions" });
    if (cmd.dockTab) {
      acts.appendChild(this.actionBtn("panel", "Abrir en el panel lateral", () => {
        this.hide();
        this.ports.openPanel(cmd.dockTab!, cmd.id);
      }));
    }
    if (cmd.radialPath) {
      acts.appendChild(this.actionBtn("pin", "Crear chip en el lienzo", () => {
        this.hide();
        this.ports.spawnChip(cmd.radialPath!, cmd.id);
      }));
    }
    return acts;
  }

  private actionBtn(iconName: string, title: string, onClick: () => void): HTMLElement {
    const btn = el("button", { class: "cmd-act", type: "button", title, html: icon(iconName) });
    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  private renderLabel(label: string, hits: number[]): HTMLElement {
    const span = el("span", { class: "cmd-label" });
    if (hits.length === 0) {
      span.textContent = label;
      return span;
    }
    const set = new Set(hits);
    [...label].forEach((ch, i) => {
      if (set.has(i)) span.appendChild(el("mark", { class: "cmd-hit", text: ch }));
      else span.appendChild(document.createTextNode(ch));
    });
    return span;
  }

  private setActive(i: number, scroll = true): void {
    const n = this.filtered.length;
    if (n === 0) {
      this.activeIndex = -1;
      return;
    }
    this.activeIndex = ((i % n) + n) % n;
    this.rows.forEach((r, idx) => setClass(r, "is-active", idx === this.activeIndex));
    if (scroll) this.rows[this.activeIndex]?.scrollIntoView({ block: "nearest" });
  }

  private runActive(): void {
    const cmd = this.filtered[this.activeIndex];
    if (!cmd || cmd.disabled) return;
    // Si es un toggle contextual, alternamos sin cerrar para ver aparecer su módulo.
    if (cmd.kind === "toggle" && CONTEXT_SWITCH_IDS.has(cmd.id)) {
      cmd.run?.();
      this.refreshLive();
      return;
    }
    this.hide();
    if (cmd.run) cmd.run();
    else if (cmd.dockTab) this.ports.openPanel(cmd.dockTab, cmd.id);
    else if (cmd.radialPath) this.ports.spawnChip(cmd.radialPath, cmd.id);
  }

  private renderEdit(cmd: Command, row: HTMLElement): HTMLElement | null {
    const e = cmd.edit;
    if (!e || cmd.disabled) return null;
    if (e.kind === "toggle") return this.renderToggleEdit(cmd.id, e, row);
    if (e.kind === "number") return this.renderNumberEdit(e);
    return this.renderChoiceEdit(e);
  }

  private renderToggleEdit(cmdId: string, e: Extract<CommandEdit, { kind: "toggle" }>, row: HTMLElement): HTMLElement {
    const pill = el("button", {
      class: "cmd-edit cmd-toggle",
      type: "button",
      aria: { label: "Alternar" },
    }, [el("span", { class: "cmd-toggle-knob" })]);
    const sync = (): void => {
      const on = e.get();
      setClass(pill, "is-on", on);
      setClass(row, "is-on", on);
      pill.title = on ? "Activado" : "Desactivado";
    };
    sync();
    pill.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    pill.addEventListener("click", (ev) => {
      ev.stopPropagation();
      e.set(!e.get());
      sync();
      if (CONTEXT_SWITCH_IDS.has(cmdId)) this.refreshLive();
    });
    return pill;
  }

  private renderNumberEdit(e: Extract<CommandEdit, { kind: "number" }>): HTMLElement {
    const RES = 1000;
    const gamma = e.gamma > 0 ? e.gamma : 1;
    const toSlider = (v: number): number => {
      const t = (v - e.min) / (e.max - e.min || 1);
      return Math.round(Math.pow(Math.max(0, Math.min(1, t)), 1 / gamma) * RES);
    };
    const fromSlider = (sv: number): number => {
      const t = Math.pow(sv / RES, gamma);
      const v = e.min + t * (e.max - e.min);
      return e.step > 0 ? Math.round(v / e.step) * e.step : v;
    };
    const p = Math.pow(10, e.decimals);
    const clamp = (n: number): number => Math.min(e.max, Math.max(e.min, Math.round(n * p) / p));
    const fmt = (n: number): string => `${n.toFixed(e.decimals)}${e.unit ? ` ${e.unit}` : ""}`;

    const dec = el("button", { class: "cmd-num-btn", type: "button", title: "Menos", html: icon("minus") });
    const range = el("input", { class: "cmd-num-range", type: "range", min: 0, max: RES, step: 1 }) as HTMLInputElement;
    const readout = el("span", { class: "cmd-num-val" });
    const inc = el("button", { class: "cmd-num-btn", type: "button", title: "Más", html: icon("plus") });

    const paint = (v: number): void => {
      range.style.setProperty("--fill", `${(toSlider(v) / RES) * 100}%`);
    };
    const sync = (): void => {
      const v = e.get();
      readout.textContent = fmt(v);
      range.value = String(toSlider(v));
      paint(v);
      dec.toggleAttribute("disabled", v <= e.min);
      inc.toggleAttribute("disabled", v >= e.max);
    };
    const bump = (dir: number): void => {
      e.set(clamp(e.get() + dir * e.step));
      sync();
    };
    sync();

    dec.addEventListener("click", () => bump(-1));
    inc.addEventListener("click", () => bump(1));
    range.addEventListener("input", () => {
      const v = clamp(fromSlider(Number(range.value)));
      e.set(v);
      readout.textContent = fmt(v);
      paint(v);
      dec.toggleAttribute("disabled", v <= e.min);
      inc.toggleAttribute("disabled", v >= e.max);
    });

    const wrap = el("span", { class: "cmd-edit cmd-num" }, [dec, range, readout, inc]);
    wrap.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    wrap.addEventListener("click", (ev) => ev.stopPropagation());
    return wrap;
  }

  private renderChoiceEdit(e: Extract<CommandEdit, { kind: "choice" }>): HTMLElement {
    const chip = el("button", { class: "cmd-edit cmd-choice", type: "button", title: "Cambiar" });
    const sync = (): void => {
      const cur = e.options.find((o) => o.value === e.get());
      chip.textContent = cur ? cur.label : e.get();
    };
    sync();
    chip.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    chip.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (e.options.length === 0) return;
      const i = e.options.findIndex((o) => o.value === e.get());
      e.set(e.options[(i + 1) % e.options.length].value);
      sync();
    });
    return chip;
  }
}
