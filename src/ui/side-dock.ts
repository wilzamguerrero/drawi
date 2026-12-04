import type { Editor, EditorState } from "../app/editor";
import type { BrushMode } from "../stroke/types";
import type { ToolId } from "../tools/types";
import { blurSoon, el, setClass } from "./dom";
import { MateriaEdge } from "./fx/materia-edge";
import { icon } from "./icons";
import { LayersPanel } from "./layers-panel";

/**
 * Único dominio del esquema que mantiene cajón desplegable en el dock lateral.
 * El resto (Pincel, Pincel ráster, Color, Materia, Simetría, 3D, etc.) vive en
 * el super-panel modular de Tab (`CommandPalette`).
 */
export const DOCK_TAB_DOMAINS: string[] = ["layers"];

const BRUSH_MODE_BUTTONS: { mode: BrushMode; label: string; icon: string; key: string }[] = [
  { mode: "stroke", label: "Trazo", icon: "brush", key: "1" },
  { mode: "fill", label: "Relleno", icon: "droplet", key: "2" },
  { mode: "pull", label: "Arrastre", icon: "matter", key: "3" },
  { mode: "erase", label: "Borrador", icon: "eraser", key: "4" },
];

/**
 * Dock lateral izquierdo simplificado.
 *
 * Barra compacta con exactamente:
 * - Flecha de selección (`select`)
 * - 4 botones de modo del pincel (`Trazo`, `Relleno`, `Arrastre`, `Borrador`)
 *   para ver siempre cuál está activo con un vistazo
 * - Botón `Capas` (`layers`), único cajón desplegable que permanece en el
 *   lateral con su borde orgánico vivo (`MateriaEdge`).
 */
export class SideDock {
  readonly el: HTMLElement;

  private editor: Editor;
  private layersPanel: LayersPanel;

  private selectBtn: HTMLButtonElement;
  private modeBtns = new Map<BrushMode, HTMLButtonElement>();
  private layersBtn: HTMLButtonElement;
  private hubBtn: HTMLButtonElement;

  private drawer: HTMLElement;
  private edge: MateriaEdge;
  private content: HTMLElement;
  private open = false;

  constructor(
    editor: Editor,
    _onOpenWheel: () => void = () => {},
    _onOpenBrushAdvanced: (tab?: "tip" | "dynamics") => void = () => {},
    onToggleHub: () => void = () => {},
  ) {
    this.editor = editor;

    const strip = el("div", { class: "dock-tabs" });

    // 1. Flecha de selección
    this.selectBtn = el("button", {
      class: "dock-tab dock-tool-btn",
      type: "button",
      title: "Selección (V)",
      html: icon("select"),
    }) as HTMLButtonElement;
    this.selectBtn.addEventListener("click", () => {
      if (this.editor.mode3d) {
        this.editor.setScene3D({ tool: "object" });
      } else {
        this.editor.setTool("select");
      }
      blurSoon(this.selectBtn);
    });
    strip.appendChild(this.selectBtn);

    strip.appendChild(el("span", { class: "dock-sep", aria: { hidden: "true" } }));

    // 2. Cuatro modos del pincel (Trazo, Relleno, Arrastre, Borrador)
    for (const m of BRUSH_MODE_BUTTONS) {
      const btn = el("button", {
        class: "dock-tab dock-tool-btn",
        type: "button",
        title: `${m.label} (${m.key})`,
        html: icon(m.icon),
      }) as HTMLButtonElement;
      btn.addEventListener("click", () => {
        this.editor.setTool("brush");
        this.editor.setBrush({ mode: m.mode });
        if (this.editor.mode3d && this.editor.state.scene3dSettings.tool !== "brush") {
          this.editor.selectObject3D(null);
          this.editor.setScene3D({ tool: "brush" });
        }
        blurSoon(btn);
      });
      this.modeBtns.set(m.mode, btn);
      strip.appendChild(btn);
    }

    strip.appendChild(el("span", { class: "dock-sep", aria: { hidden: "true" } }));

    // 3. Capas (único panel desplegable lateral)
    this.layersBtn = el("button", {
      class: "dock-tab",
      type: "button",
      title: "Capas",
      html: icon("layers"),
    }) as HTMLButtonElement;
    this.layersBtn.addEventListener("click", () => {
      this.setOpen(!this.open);
      blurSoon(this.layersBtn);
    });
    strip.appendChild(this.layersBtn);

    // 4. Botón para lanzar el super-menú modular (misma acción que Tab)
    this.hubBtn = el("button", {
      class: "dock-tab",
      type: "button",
      title: "Super-menú de herramientas (Tab)",
      html: icon("grid"),
    }) as HTMLButtonElement;
    this.hubBtn.addEventListener("click", () => {
      onToggleHub();
      blurSoon(this.hubBtn);
    });
    strip.appendChild(this.hubBtn);

    // Cajón lateral de Capas
    const titleEl = el("span", { class: "dock-title", text: "Capas" });
    const closeBtn = el("button", {
      class: "dock-close",
      type: "button",
      title: "Cerrar capas",
      html: icon("close"),
    });
    closeBtn.addEventListener("click", () => this.setOpen(false));
    const head = el("div", { class: "dock-head" }, [titleEl, closeBtn]);

    this.layersPanel = new LayersPanel(editor);
    const page = el("div", { class: "dock-page is-shown" }, [this.layersPanel.el]);
    const scroll = el("div", { class: "dock-scroll" }, [page]);

    this.edge = new MateriaEdge({ fill: "#161619", radius: 22, amplitude: 11 });
    this.edge.el.classList.add("dock-skin");
    this.content = el("div", { class: "dock-content" }, [head, scroll]);
    this.drawer = el("div", { class: "dock-drawer" }, [this.edge.el, this.content]);

    this.el = el("aside", { class: "side-dock", role: "toolbar", aria: { label: "Herramientas y capas" } }, [
      this.drawer,
      strip,
    ]);
    this.syncToolState(editor.state);
  }

  mount(parent: HTMLElement): void {
    parent.appendChild(this.el);
  }

  /** Abre el cajón de Capas si se invoca desde el buscador. */
  reveal(domainId: string, _fieldId?: string): void {
    if (domainId === "layers") this.setOpen(true);
  }

  focusTool(_tool: ToolId): void {
    this.syncToolState(this.editor.state);
  }

  private setOpen(open: boolean): void {
    this.open = open;
    if (open) {
      this.edge.start();
      this.editor.status("Panel Capas");
    } else {
      this.edge.collapse();
    }
    setClass(this.el, "is-open", open);
    setClass(this.layersBtn, "is-open", open);
  }

  private syncToolState(state: EditorState): void {
    const isSelect = state.mode3d
      ? state.scene3dSettings.tool === "object"
      : state.tool === "select";
    const isBrush = state.mode3d
      ? state.scene3dSettings.tool === "brush"
      : state.tool === "brush";
    setClass(this.selectBtn, "is-active", isSelect);
    for (const [mode, btn] of this.modeBtns) {
      setClass(btn, "is-active", isBrush && state.brush.mode === mode);
    }
  }

  update(state: EditorState): void {
    this.syncToolState(state);
    this.layersPanel.update(state);
  }
}
