import type { Editor } from "../app/editor";
import type { PrimitiveKind } from "../scene3d/objects";
import type { SymmetryMode } from "../symmetry/symmetry";

export interface PaletteResult {
  name: string;
  colors: string[];
}

export interface ActionExecutionSummary {
  applied: string[];
  palettes: PaletteResult[];
}

interface RawAction {
  type?: string;
  hex?: string;
  name?: string;
  colors?: unknown;
  size?: number;
  opacity?: number;
  smoothing?: number;
  mode?: string;
  slices?: number;
  kind?: string;
  enabled?: boolean;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/**
 * Captura una instantánea compacta (máx. 640 px) de todo el lienzo visible
 * (fondo + capas 2D + visor 3D) para que la IA pueda ver lo que estás dibujando.
 */
export function captureCanvasDataUrl(editor: Editor): string | null {
  try {
    const stage = document.querySelector(".canvas-host") as HTMLElement | null;
    if (!stage) return null;
    const canvases = [...stage.querySelectorAll("canvas")].filter((c) => {
      const st = getComputedStyle(c);
      return st.display !== "none" && st.visibility !== "hidden" && c.width > 0 && c.height > 0;
    });
    if (canvases.length === 0) return null;

    const rect = stage.getBoundingClientRect();
    const srcW = Math.max(1, Math.round(rect.width || canvases[0]!.clientWidth || 800));
    const srcH = Math.max(1, Math.round(rect.height || canvases[0]!.clientHeight || 600));
    const scale = Math.min(1, 640 / Math.max(srcW, srcH));
    const outW = Math.max(64, Math.round(srcW * scale));
    const outH = Math.max(64, Math.round(srcH * scale));

    const out = document.createElement("canvas");
    out.width = outW;
    out.height = outH;
    const ctx = out.getContext("2d");
    if (!ctx) return null;

    ctx.fillStyle = editor.state.background || "#f6f5f0";
    ctx.fillRect(0, 0, outW, outH);

    for (const c of canvases) {
      try {
        ctx.drawImage(c, 0, 0, outW, outH);
      } catch {
        // Ignorar canvas taint o no listo
      }
    }
    return out.toDataURL("image/jpeg", 0.78);
  } catch {
    return null;
  }
}

/** Construye el prompt del sistema con el estado vivo del lienzo en Drawi. */
export function buildDrawiSystemPrompt(editor: Editor): string {
  const s = editor.state;
  const layersDesc = editor.doc.layers
    .map((l) => `- ${l.name} (${l.kind}${l.id === s.activeLayerId ? ", activa" : ""}${l.visible ? "" : ", oculta"})`)
    .join("\n");
  const objsDesc =
    editor.doc.objects3d.length > 0
      ? editor.doc.objects3d.map((o) => `- ${o.name} (${o.kind})`).join("\n")
      : "(ninguno)";

  return [
    "Eres el Asistente creativo integrado en Drawi (estudio profesional de dibujo 2D, acuarela fluida, materia y espacio 3D).",
    "Responde siempre en español, de forma concisa, clara y profesional.",
    "Puedes ver el lienzo del usuario cuando se adjunta una imagen, dar críticas constructivas de composición, luz, proporción y color, proponer paletas de colores armónicas, y ejecutar acciones directas en el editor.",
    "",
    "ESTADO ACTUAL DE DRAWI:",
    `- Modo: ${s.mode3d ? "Espacio 3D" : "Lienzo 2D"}`,
    `- Color activo: ${s.color} | Secundario: ${s.secondaryColor} | Fondo: ${s.background}`,
    `- Pincel: tamaño ${Math.round(s.brush.size)}px, opacidad ${Math.round(s.brush.opacity * 100)}%, tipo ${
      s.brush.asRaster ? "ráster" : s.brush.asAqua ? "acuarela" : s.brush.asMatter ? "materia" : "tinta vectorial"
    }`,
    `- Simetría: ${s.symmetry.mode}`,
    `- Capas:\n${layersDesc}`,
    `- Objetos 3D:\n${objsDesc}`,
    "",
    "ACCIONES EJECUTABLES:",
    "Cuando el usuario pida crear una paleta de colores, cambiar colores o fondo, ajustar el pincel, activar simetría, crear capas o insertar primitivas 3D, incluye al final de tu respuesta un bloque JSON exactamente con la etiqueta `drawi-actions` así:",
    "```drawi-actions",
    '[',
    '  { "type": "create_palette", "name": "Atardecer cálido", "colors": ["#1e1b2e", "#5b2c6f", "#c0392b", "#f39c12", "#fdebd0"] },',
    '  { "type": "set_color", "hex": "#c0392b" }',
    ']',
    "```",
    "Tipos de acción válidos:",
    '- `create_palette`: `{ "type": "create_palette", "name": string, "colors": ["#rrggbb", ...] }` (3 a 8 colores hex).',
    '- `set_color`: `{ "type": "set_color", "hex": "#rrggbb" }`',
    '- `set_background`: `{ "type": "set_background", "hex": "#rrggbb" }`',
    '- `set_brush`: `{ "type": "set_brush", "size"?: number, "opacity"?: number (0..1), "smoothing"?: number (0..1), "mode"?: "ink"|"raster"|"aqua"|"matter" }`',
    '- `set_symmetry`: `{ "type": "set_symmetry", "mode": "off"|"vertical"|"horizontal"|"quad"|"radial", "slices"?: number }`',
    '- `add_layer`: `{ "type": "add_layer", "kind"?: "ink"|"aqua"|"matter"|"scene3d", "name"?: string }`',
    '- `set_mode_3d`: `{ "type": "set_mode_3d", "enabled": boolean }`',
    '- `insert_primitive_3d`: `{ "type": "insert_primitive_3d", "kind": "box"|"sphere"|"cylinder"|"cone"|"plane"|"torus" }`',
    "Solo incluye el bloque `drawi-actions` cuando realmente quieras aplicar acciones o mostrar una paleta interactiva.",
  ].join("\n");
}

/** Elimina los bloques técnicos `drawi-actions` del texto visible del mensaje. */
export function stripActionBlocks(text: string): string {
  return text.replace(/```drawi-actions[\s\S]*?```/g, "").trim();
}

/** Extrae y ejecuta las acciones `drawi-actions` devueltas por el modelo. */
export function executeDrawiActions(editor: Editor, text: string): ActionExecutionSummary {
  const applied: string[] = [];
  const palettes: PaletteResult[] = [];
  const regex = /```drawi-actions\s*([\s\S]*?)```/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]!.trim());
    } catch {
      continue;
    }
    const list: RawAction[] = Array.isArray(parsed) ? parsed : [parsed as RawAction];
    for (const act of list) {
      if (!act || typeof act !== "object" || typeof act.type !== "string") continue;

      switch (act.type) {
        case "create_palette": {
          const cols = Array.isArray(act.colors)
            ? act.colors.filter((c): c is string => typeof c === "string" && HEX_RE.test(c))
            : [];
          if (cols.length > 0) {
            palettes.push({
              name: typeof act.name === "string" && act.name.trim() ? act.name.trim() : "Paleta IA",
              colors: cols,
            });
            applied.push(`Paleta "${act.name || "Paleta IA"}" (${cols.length} colores)`);
          }
          break;
        }
        case "set_color": {
          if (typeof act.hex === "string" && HEX_RE.test(act.hex)) {
            editor.setColor(act.hex);
            applied.push(`Color ${act.hex}`);
          }
          break;
        }
        case "set_background": {
          if (typeof act.hex === "string" && HEX_RE.test(act.hex)) {
            editor.setBackground(act.hex);
            applied.push(`Fondo ${act.hex}`);
          }
          break;
        }
        case "set_brush": {
          const patch: Record<string, unknown> = {};
          if (typeof act.size === "number" && act.size > 0) patch.size = Math.min(400, Math.max(1, act.size));
          if (typeof act.opacity === "number") patch.opacity = Math.min(1, Math.max(0.02, act.opacity));
          if (typeof act.smoothing === "number") patch.smoothing = Math.min(1, Math.max(0, act.smoothing));
          if (act.mode === "ink") {
            patch.asRaster = false;
            patch.asAqua = false;
            patch.asMatter = false;
          } else if (act.mode === "raster") {
            patch.asRaster = true;
            patch.asAqua = false;
            patch.asMatter = false;
          } else if (act.mode === "aqua") {
            patch.asRaster = false;
            patch.asAqua = true;
            patch.asMatter = false;
          } else if (act.mode === "matter") {
            patch.asRaster = false;
            patch.asAqua = false;
            patch.asMatter = true;
          }
          if (Object.keys(patch).length > 0) {
            editor.setBrush(patch);
            applied.push("Pincel actualizado");
          }
          break;
        }
        case "set_symmetry": {
          const valid: SymmetryMode[] = ["none", "mirror", "radial", "kaleido"];
          const rawMode = act.mode === "off" ? "none" : act.mode === "vertical" || act.mode === "horizontal" ? "mirror" : act.mode;
          if (typeof rawMode === "string" && valid.includes(rawMode as SymmetryMode)) {
            editor.setSymmetry({
              mode: rawMode as SymmetryMode,
              ...(typeof act.slices === "number" ? { count: Math.min(16, Math.max(3, Math.round(act.slices))) } : {}),
            });
            applied.push(`Simetría: ${rawMode}`);
          }
          break;
        }
        case "add_layer": {
          if (act.kind === "aqua") {
            editor.addAquaLayer();
            applied.push("Nueva capa de acuarela");
          } else if (act.kind === "matter") {
            editor.addMatterLayer();
            applied.push("Nueva capa de materia");
          } else if (act.kind === "scene3d") {
            editor.setMode3D(true);
            applied.push("Capa de espacio 3D");
          } else {
            editor.addLayer();
            applied.push("Nueva capa");
          }
          break;
        }
        case "set_mode_3d": {
          if (typeof act.enabled === "boolean") {
            editor.setMode3D(act.enabled);
            applied.push(act.enabled ? "Espacio 3D activado" : "Modo 2D activado");
          }
          break;
        }
        case "insert_primitive_3d": {
          const valid: PrimitiveKind[] = ["box", "sphere", "cylinder", "cone", "plane", "torus"];
          if (typeof act.kind === "string" && valid.includes(act.kind as PrimitiveKind)) {
            editor.insertPrimitive(act.kind as PrimitiveKind);
            applied.push(`Primitiva 3D: ${act.kind}`);
          }
          break;
        }
      }
    }
  }

  return { applied, palettes };
}
