/**
 * Visor 3D: el modo de dibujo espacial.
 *
 * Es autonómo a proposito. El editor 2D tiene su propio bucle, sus herramientas y
 * su gestion de puntero; meter el 3D ahi dentro habria obligado a tocar todas las
 * herramientas. En su lugar, el visor pone su propio lienzo encima y **captura el
 * puntero antes de que llegue al editor**: los manejadores del 2D escuchan en fase
 * de burbuja sobre el anfitrion, asi que un `stopPropagation` en fase de captura
 * sobre el lienzo del visor basta para que el motor 2D no vea nada mientras el
 * modo 3D esta activo. Ni una herramienta tiene que saber que el 3D existe.
 *
 * Dos reglas de interaccion, y las dos importan:
 *
 *  - **Navegar nunca dibuja.** La orbita va con el boton central, el derecho o la
 *    barra espaciadora. El boton izquierdo y la punta del lapiz son siempre para
 *    pintar.
 *  - **Dibujar nunca mueve la camara.** Un gesto de trazo no toca el estado de la
 *    camara en absoluto.
 *
 * El trazo se dibuja sobre un **plano de profundidad fija** que mira a la camara.
 * Es la decision que hace que dibujar funcione sin configurar nada: el trazo
 * aparece justo bajo el cursor. El boceto libre en el aire, sin plano, es lo que
 * academicamente se sabe que falla -el usuario pierde la profundidad y no acierta
 * donde pinta-, asi que el plano es fijo y la profundidad se ajusta aparte.
 */

import { DEFAULT_BRUSH, type BrushSettings, type Polygon } from "../stroke/types";
import { Stroke3DBuilder } from "../scene3d/builder";
import { StrokeScene } from "../scene3d/batch";
import {
  radiusAt,
  boundsOf,
  boundsCenter,
  boundsRadius,
  POINT_FLOATS,
  RADIUS_OFFSET,
  type Sample3D,
  type Stroke3D,
} from "../scene3d/types";
import { computeFrames } from "../scene3d/frames";
import type { SceneDocument } from "../scene/document";
import type { History } from "../app/history";
import {
  CameraController3D,
  clampZoomFactor,
  snapDepth,
} from "../scene3d/controls3d";
import {
  DEFAULT_CAMERA_3D,
  forwardOf,
  orbit,
  pan,
  projectPoint,
  rightOf,
  upOf,
  viewProjection,
  type Camera3DState,
} from "../scene3d/camera3d";
import { Scene3DBackend, type LayerPaint } from "../render3d/backend";
import { relaxStroke, touches } from "../scene3d/relax";
import type { Scene3DSettings } from "../scene3d/tools3d";
import {
  MAX_OUTLINE_POINTS,
  FillScene,
  makeFill,
  outlineArea,
  outlineNormal,
  type Fill3D,
} from "../scene3d/fill";
import { placePullShape, pullShape, randomPullShape, type PullFamily } from "../tools/pull-shapes";
import {
  axisDirection,
  blendTangent,
  constrainToAxis,
  resolveStart,
  FLOOR_Y,
  type SnapAxis,
} from "../scene3d/snap";
import { drawPlane, planeNormalFor, planePoint, rotateEulerXYZ, screenRay } from "../scene3d/drawplane";
import polygonClipping from "polygon-clipping";
import { alongRay, placedPlanePoint, strokeDepthAt } from "../scene3d/placement";
import {
  beginGizmo,
  dragGizmo,
  gizmoWorldSize,
  pickAxis,
  rayPlane,
  GIZMO_MODE_ORDER,
  GIZMO_MODE_LABELS,
  type GizmoGrab,
  type GizmoMode,
  type Ray,
} from "../scene3d/gizmo";
import {
  makeObject,
  DEFAULT_PRIMITIVE_SIZE,
  type Object3D,
  type PrimitiveKind,
} from "../scene3d/objects";

/** Radio de la esfera que encierra una primitiva a su escala, para el picking. */
const objectRadius = (o: Object3D): number => {
  const s = o.transform.scale;
  // El toro es el mas ancho a igual escala; el resto cabe en media diagonal del
  // cubo base. Se toma el eje mayor para no quedarse corto.
  const k = o.kind === "torus" ? 0.56 : 0.87;
  return DEFAULT_PRIMITIVE_SIZE * k * Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
};

/** Distancia a la que un rayo entra en una esfera, o `null` si no la toca. */
const raySphere = (ray: Ray, center: V3, radius: number): number | null => {
  const ox = ray.origin.x - center.x;
  const oy = ray.origin.y - center.y;
  const oz = ray.origin.z - center.z;
  const b = ox * ray.dir.x + oy * ray.dir.y + oz * ray.dir.z;
  const c = ox * ox + oy * oy + oz * oz - radius * radius;
  const disc = b * b - c;
  if (disc < 0) return null;
  const t = -b - Math.sqrt(disc);
  return t >= 0 ? t : null;
};
import { Rng, uid } from "../core/rng";
import { v3, type V3 } from "../scene3d/vec3";
import { icon } from "../ui/icons";

/** Tecla estandar de cada modo del gizmo, para el tooltip de la barra. */
const GIZMO_MODE_KEYS: Record<GizmoMode, string> = { move: "W", rotate: "E", scale: "R" };
/** Icono de cada modo del gizmo en la barra flotante. */
const GIZMO_MODE_ICONS: Record<GizmoMode, string> = { move: "move", rotate: "rotate", scale: "scale" };

/** Distancia de un punto `(px,py)` al segmento `(ax,ay)-(bx,by)`, en el plano. */
const distPointToSegment2D = (
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number => {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  // Segmento degenerado (un punto): distancia al punto.
  const t = len2 > 1e-12 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  const cx = ax + dx * t;
  const cy = ay + dy * t;
  return Math.hypot(px - cx, py - cy);
};

/** Distancia entre dos puntos. Se usa para medir el avance del gesto. */
const distancia = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number =>
  Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);

/**
 * Huella de la goma entre dos puntos, como poligono para el recorte de manchas.
 *
 * Es un "estadio" (dos circulos y el rectangulo entre sus centros), construido por
 * union de esas tres piezas. Devolverlo ya unido evita que el recorte tenga que
 * lidiar con solapes. Coordenadas en pantalla escaladas por `scale`.
 */
const eraserFootprint = (
  from: { x: number; y: number },
  to: { x: number; y: number },
  radNdc: number,
  scale: number,
): number[][] => {
  const ax = from.x * scale;
  const ay = from.y * scale;
  const bx = to.x * scale;
  const by = to.y * scale;
  const rad = radNdc * scale;
  const K = 20;
  const circle = (cx: number, cy: number): number[][] => {
    const ring: number[][] = [];
    for (let i = 0; i < K; i++) {
      const a = (i / K) * Math.PI * 2;
      ring.push([cx + Math.cos(a) * rad, cy + Math.sin(a) * rad]);
    }
    ring.push(ring[0]!);
    return ring;
  };
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return circle(ax, ay);
  const px = (-dy / len) * rad;
  const py = (dx / len) * rad;
  const rect: number[][] = [
    [ax + px, ay + py],
    [bx + px, by + py],
    [bx - px, by - py],
    [ax - px, ay - py],
    [ax + px, ay + py],
  ];
  const merged = polygonClipping.union(
    [[circle(ax, ay)]] as unknown as Parameters<typeof polygonClipping.union>[0],
    [[rect]] as unknown as Parameters<typeof polygonClipping.union>[0],
    [[circle(bx, by)]] as unknown as Parameters<typeof polygonClipping.union>[0],
  ) as unknown as number[][][][];
  // La union puede devolver varias piezas; para la huella de la goma basta la
  // primera -las piezas sueltas serian ruido numerico-.
  return merged[0]?.[0] ?? rect;
};

/** Proyecta un anillo de mundo a pantalla escalada, o `null` si algo cae detras. */
const projectRingScaled = (
  vp: Float32Array,
  ring: Float32Array,
  count: number,
  scale: number,
): number[][] | null => {
  const out: number[][] = [];
  for (let i = 0; i < count; i++) {
    const o = i * 3;
    const p = projectPoint(vp, ring[o]!, ring[o + 1]!, ring[o + 2]!);
    if (p.w <= 0) return null;
    out.push([p.x * scale, p.y * scale]);
  }
  if (count > 0) out.push([out[0]![0]!, out[0]![1]!]); // cerrado para el recorte
  return out;
};

/** Area con signo de un anillo (en el orden dado). */
const ringArea = (ring: number[][]): number => {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j]![0]! * ring[i]![1]! - ring[i]![0]! * ring[j]![1]!;
  }
  return a * 0.5;
};

/** Area neta de un poligono con agujeros: exterior menos los huecos (en magnitud). */
const ringsArea = (rings: number[][][]): number => {
  if (rings.length === 0) return 0;
  let a = Math.abs(ringArea(rings[0]!));
  for (let i = 1; i < rings.length; i++) a -= Math.abs(ringArea(rings[i]!));
  return a;
};

/** Area neta de un multipoligono (lista de poligonos con agujeros). */
const ringsAreaMulti = (polys: number[][][][]): number => {
  let a = 0;
  for (const poly of polys) a += ringsArea(poly);
  return a;
};

/** ¿La caja de un anillo roza el segmento engordado al radio? Descarte barato. */
const bboxNearSegment = (
  ring: number[][],
  ax: number,
  ay: number,
  bx: number,
  by: number,
  rad: number,
): boolean => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of ring) {
    if (p[0]! < minX) minX = p[0]!;
    if (p[0]! > maxX) maxX = p[0]!;
    if (p[1]! < minY) minY = p[1]!;
    if (p[1]! > maxY) maxY = p[1]!;
  }
  const segMinX = Math.min(ax, bx) - rad;
  const segMaxX = Math.max(ax, bx) + rad;
  const segMinY = Math.min(ay, by) - rad;
  const segMaxY = Math.max(ay, by) + rad;
  return !(maxX < segMinX || minX > segMaxX || maxY < segMinY || minY > segMaxY);
};

/** Caja de un anillo en pantalla escalada. */
const bboxOfRing = (ring: number[][]): { minX: number; minY: number; maxX: number; maxY: number } => {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of ring) {
    if (p[0]! < minX) minX = p[0]!;
    if (p[0]! > maxX) maxX = p[0]!;
    if (p[1]! < minY) minY = p[1]!;
    if (p[1]! > maxY) maxY = p[1]!;
  }
  return { minX, minY, maxX, maxY };
};

const bboxesOverlap = (
  a: { minX: number; minY: number; maxX: number; maxY: number },
  b: { minX: number; minY: number; maxX: number; maxY: number },
): boolean => !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);

const pointInPoly2D = (poly: number[][], x: number, y: number): boolean => {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0]!, yi = poly[i][1]!, xj = poly[j][0]!, yj = poly[j][1]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};

/** Recurso de un lote cuya capa ya no existe: no se dibuja. */
const HIDDEN_PAINT: LayerPaint = { visible: false, opacity: 1, order: 0 };

/**
 * Grosor del contorno con el que se enseña un relleno o un arrastre mientras se
 * dibujan, en unidades de mundo.
 *
 * Es fino y constante a proposito: no es la pintura, es el borde de lo que va a
 * quedar. Con el grosor del pincel, un pincel grueso taparia con la vista previa
 * justo lo que se esta intentando encuadrar.
 */
const OUTLINE_WIDTH = 2.5;

/**
 * Area minima de una mancha, en unidades de mundo al cuadrado.
 *
 * Por debajo de esto el gesto fue un tiron y no un contorno: rellenarlo dejaria
 * una astilla que nadie pidio. El valor es pequeno a proposito -una mancha de
 * cuatro unidades de lado ya pasa-, porque quien decide el tamano es quien dibuja.
 */
const MIN_FILL_AREA = 8;

/**
 * Gesto en curso.
 *
 * - `stroke`: el trazado normal, con su vista previa en vivo.
 * - `erase`: barrido del borrador; va borrando lo que toca por el camino.
 * - `pull`: agarra los puntos que caen dentro del radio y los arrastra. Guarda la
 *   forma ORIGINAL de lo agarrado, porque el desplazamiento se aplica entero sobre
 *   ella en cada fotograma; acumularlo sobre la forma ya movida haria que el trazo
 *   se fuese quedando donde no se pidio.
 * - `smooth`: relaja lo que va tocando el puntero, acumulando pasadas mientras se
 *   insiste, que es como se dosifica un suavizado a mano.
 * - `fill`: acumula el contorno para rellenarlo al soltar. Mientras dura, la cinta
 *   provisional pinta ese contorno, que es lo unico que se puede enseñar en el
 *   acto: la mancha no existe hasta que el gesto cierra.
 * - `pull`: estira una forma geometrica entre donde se apoya y donde esta el
 *   puntero, que es lo que hace el arrastre en el lienzo. La forma se calcula en
 *   coordenadas del plano de dibujo y se sube al espacio, asi que se reutilizan
 *   las mismas familias -blob, hoja, astilla...- que en 2D.
 * - `erase`: barrido del borrador; va borrando lo que toca por el camino.
 * - `smooth`: relaja lo que va tocando el puntero, acumulando pasadas mientras se
 *   insiste, que es como se dosifica un suavizado a mano.
 */
type Gesture =
  | {
      kind: "stroke";
      planeNormal: V3;
      /**
       * Origen del trazado: el punto ya resuelto por el ajuste.
       *
       * El eje y la continuidad de tangente se aplican a los puntos SIGUIENTES
       * tomando este punto como origen; moverlo habria perdido el enganche.
       */
      anchor: V3;
      /** Tangente del trazo al que se ha encadenado, o `null`. */
      tangent: V3 | null;
      /** Lo recorrido desde el ancla, para soltar la tangente poco a poco. */
      travelled: number;
      /**
       * El gesto empezo con Mayusculas, asi que puede ser un clic seco para
       * marcar el anclaje.
       *
       * Se decide al SOLTAR, no al pulsar: Mayusculas sostenida es el bloqueo
       * temporal del eje mientras se arrastra, y un clic sin arrastre es la marca
       * del anclaje. Decidirlo al pulsar obligaria a elegir entre las dos.
       */
      maybeAnchor: boolean;
    }  | { kind: "fill"; planeNormal: V3; outline: number[]; minStep: number; erasing: boolean }
  | {
       kind: "pull";
       /** Base del plano de dibujo: pasar del mundo a 2D y volver. */
       origin: V3;
       u: V3;
       w: V3;
       /** Donde se apoyo el lapiz y donde esta ahora, en coordenadas del plano. */
       a: { x: number; y: number };
       b: { x: number; y: number };
       /** La forma de la familia activa, en espacio unitario. */
       shape: Polygon;
       erasing: boolean;
     }
  | { kind: "erase"; erasing: boolean }
  | { kind: "smooth" }
  | {
      kind: "gizmo";
      /** El objeto que se esta transformando. */
      objectId: string;
      /** Lo que se guardo al agarrar el eje, para medir el arrastre contra ello. */
      grab: GizmoGrab;
    }
  | {
      kind: "origin-gizmo";
      grab: GizmoGrab;
    }
  | null;

/** Rejilla de profundidad, en unidades de mundo. */
const DEPTH_STEP = 25;

/** Radio de captura del borrador, en pixeles de pantalla. */
const ERASE_SLOP = 10;

/**
 * Movimiento por debajo del cual un gesto con Mayusculas cuenta como clic seco.
 *
 * En unidades de mundo, y pequeño: el temblor de un clic normal no llega a un
 * pixel, asi que ningun trazo de verdad cae por debajo. Es lo que separa "marcar
 * el anclaje" de "trazar con el eje bloqueado".
 */
const ANCHOR_CLICK_SLOP = 2;


export interface Viewport3DHost {
  /** Color activo del editor. */
  color(): string;
  /** Ajustes del pincel activo. */
  brush(): BrushSettings;
  /** Familia de forma del arrastre activa; "random" elige una distinta cada vez. */
  pullFamily(): PullFamily | "random";
  /** El documento: los trazos del espacio viven en el, no en el visor. */
  doc(): SceneDocument;
  /** Historial, para que las operaciones del espacio sean deshacibles. */
  history(): History;
  /** Ajustes propios del visor: herramienta, radio de agarre y fuerza. */
  settings(): Scene3DSettings;
  /** Sube con cada cambio de esos ajustes: es el aviso de que hay que repintar. */
  settingsRevision(): number;
  /** Marca o quita el punto de anclaje del ajuste (`null` lo quita). */
  setAnchor(p: V3 | null): void;
  /** El objeto seleccionado en el panel, o `null`. */
  selectedObject(): string | null;
  /** Selecciona (o deselecciona con `null`) un objeto del espacio. */
  selectObject(id: string | null): void;
  /** Cambia el modo del gizmo (W/E/R desde el teclado del visor). */
  setGizmoMode(mode: GizmoMode): void;
  /** Cambia la herramienta activa del espacio 3D (pincel, suavizar, objetos). */
  setTool3D?(tool: import("../scene3d/tools3d").Tool3D): void;
  /** Abre el selector de modelos 3D (GLB/GLTF/FBX/OBJ/PLY/USDZ). */
  importModel3D?(): void;
  /** Cambia el plano de dibujo 3D desde la barra flotante de profundidad. */
  setDrawPlane?(plane: import("../scene3d/drawplane").DrawPlaneKind): void;
  /** Cambia el modo de colocación 3D (p. ej. "surface" para dibujar sobre objetos). */
  setPlacementMode?(mode: import("../scene3d/placement").StrokePlacement): void;
  /** Ajusta el desplazamiento sobre la normal en modo superficie (adentro/afuera). */
  setSurfaceOffset?(offset: number): void;
  /** Muestra u oculta la rejilla del suelo desde la barra flotante 3D. */
  setGridEnabled?(on: boolean): void;
  /** Activa o desactiva el imán a la rejilla desde la barra flotante 3D. */
  setSnapSource?(src: import("../scene3d/snap").SnapSource): void;
  /** Actualiza el Origen 3D (posición, rotación, escala, edición, mover trazos). */
  setOrigin?(patch: Partial<import("../scene3d/tools3d").Origin3DSettings>): void;
  /** Borra el objeto seleccionado (Supr desde el visor). */
  deleteObject(): void;
  /** Deshacer rápido (p. ej. tap con 2 dedos en pantalla táctil). */
  undo?(): void;
  /** Avisa al editor de algo que el usuario debe leer. */
  status(message: string): void;
  /** Avisa de que el estado cambio (para refrescar la interfaz). */
  changed(): void;
  /** La barra de estado tiene que releer el estado, sin marcar el documento como
   *  sucio: la profundidad del plano o el modo del puntero no son cambios del
   *  dibujo. */
  refresh(): void;
}

export class Viewport3D {
  readonly canvas: HTMLCanvasElement;
  readonly scene = new StrokeScene();
  /** Manchas del espacio. Igual que `scene`, es un derivado del documento. */
  readonly fills = new FillScene();
  readonly camera: Camera3DState = { ...DEFAULT_CAMERA_3D };

  private readonly controls = new CameraController3D(this.camera);
  private readonly backend: Scene3DBackend;
  private readonly builder = new Stroke3DBuilder({ ...DEFAULT_BRUSH });
  /**
   * Constructor propio para el contorno de lo que se esta encuadrando -un relleno
   * o un arrastre-.
   *
   * Va aparte del de dibujo y con el pincel domado: sin ruido, sin estabilizador,
   * sin afilado y de grosor fino y constante. Es un borde, no pintura; con el
   * pincel real, un pincel grueso taparia con la vista previa justo lo que se
   * esta intentando encuadrar.
   */
  private readonly outline = new Stroke3DBuilder({
    ...DEFAULT_BRUSH,
    size: OUTLINE_WIDTH,
    dynamics: "constant",
    smoothing: 0,
    streamline: 0,
    jitter: 0,
    taperIn: 0,
    taperOut: 0,
  });
  private readonly rng = new Rng();
  private readonly api: Viewport3DHost;

  /**
   * El espacio recibe el puntero.
   *
   * Es una cosa distinta de "el lienzo se ve": el espacio se ve siempre que tenga
   * algo que enseñar, este activo o no, porque salirse de el no debe hacer
   * desaparecer lo dibujado. Lo que cambia al activarlo es quien atiende el raton.
   */
  private live = false;
  /** El lienzo del espacio esta en pantalla. Ver `frame`. */
  private showing = false;
  /**
   * Gesto en curso, o `null`.
   *
   * Es un unico campo con una etiqueta en vez de varios booleanos porque los
   * gestos son excluyentes y porque cada uno necesita llevar sus propios datos:
   * el arrastre guarda de donde salio y la forma original de lo que agarro.
   */
  private gesture: Gesture = null;
  /** Revision del documento que los lotes ya reflejan. Evita reconciliar en cada
   *  fotograma algo que solo cambia cuando alguien dibuja o deshace. */
  private syncedRevision = -1;
  /** Revision de la pila de capas que ya se pinto. Ver `syncScene`. */
  private syncedInk = -1;
  /** Firma de la pila que ya se pinto: identidad, ojo y opacidad de cada capa. */
  private syncedLayers = "";
  /** Revision de los ajustes del visor que ya se pintaron. */
  private syncedSettings = -1;
  /**
   * Ultima muestra cruda bajo el puntero.
   *
   * La vista previa anade esta cola al trazo en curso: el muestreo minimo del
   * constructor hace que el ultimo punto guardado vaya por detras del cursor, y
   * sin ella el trazo se veria retrasado respecto al lapiz.
   */
  private tail: Sample3D | null = null;
  /** Ultimo punto de pantalla por el que paso el borrador, para no dejar huecos. */
  private eraseFrom: { x: number; y: number } | null = null;
  /** Buffers reutilizados para proyectar el contorno de una mancha al hacer picking. */
  private readonly pickScratchX = new Float32Array(MAX_OUTLINE_POINTS);
  private readonly pickScratchY = new Float32Array(MAX_OUTLINE_POINTS);
  /**
   * Ultimo punto CRUDO del trazo en curso.
   *
   * Es lo que mide el avance del gesto: el ajuste puede mover los puntos, y medir
   * el avance sobre los ya movidos falsearia cuanto lleva recorrido el trazo -y
   * con ello cuanto pesa todavia la tangente del anterior-.
   */
  private lastRaw: V3 | null = null;
  /** Eje del gizmo bajo el cursor, resaltado. Solo con la herramienta de objetos. */
  private hoverAxis: import("../scene3d/gizmo").GizmoAxis | null = null;
  private depth = 0;
  private space = false;
  private dirty = true;
  private disposers: Array<() => void> = [];
  /** Barra flotante de modos del gizmo (estilo ZBrush), sobre el objeto. */
  private readonly gizmoBar: HTMLElement;
  /** Sonda visual de profundidad sobre la rejilla (plomada 3D + cruz en suelo). */
  private readonly depthGuide: SVGSVGElement;
  private readonly guidePlumb: SVGLineElement;
  private readonly guideCrossX: SVGLineElement;
  private readonly guideCrossZ: SVGLineElement;
  private readonly guideFloorDot: SVGCircleElement;
  private readonly guideCursorRing: SVGCircleElement;
  private readonly guideText: SVGTextElement;
  /** Marcador visual del Origen 3D (plano local + ejes X/Y/Z rotados + pivote naranja). */
  private readonly originGroup: SVGGElement;
  private readonly originPlanePoly: SVGPolygonElement;
  private readonly originAxisX: SVGLineElement;
  private readonly originAxisY: SVGLineElement;
  private readonly originAxisZ: SVGLineElement;
  private readonly originDot: SVGCircleElement;
  /** Barra flotante compacta e iconográfica de plano de dibujo, Origen 3D y rejilla. */
  private readonly planeBar: HTMLElement;
  private toolBtns = new Map<import("../scene3d/tools3d").Tool3D, HTMLButtonElement>();
  private touchOrbitBtn!: HTMLButtonElement;
  private touchOrbitMode = false;
  /** Estado multi-touch táctil (2 dedos: pan + pinch zoom; 3 dedos: orbitar 360°; tap 2 dedos: deshacer). */
  private activeTouches = new Map<number, { x: number; y: number }>();
  private multiTouch: {
    count: number;
    cx: number;
    cy: number;
    dist: number;
    startTime: number;
    maxMove: number;
    didTransform: boolean;
  } | null = null;
  private planeBtns = new Map<import("../scene3d/drawplane").DrawPlaneKind, HTMLButtonElement>();
  private surfaceBtn!: HTMLButtonElement;
  private axisGroup!: HTMLElement;
  private axisBtns = new Map<import("../scene3d/tools3d").OriginPlaneAxis, HTMLButtonElement>();
  private depthSlider!: HTMLInputElement;
  private depthValEl!: HTMLButtonElement;
  private editOriginBtn!: HTMLButtonElement;
  private resetOriginWrap!: HTMLElement;
  private resetOriginMenu!: HTMLElement;
  private snapGridBtn!: HTMLButtonElement;
  private gridVisBtn!: HTMLButtonElement;
  private lastHoverClient: { x: number; y: number } | null = null;
  /** Última normal de superficie impactada en modo "surface" (para orientar la cinta del trazo). */
  private lastSurfaceNormal: V3 | null = null;
  /** Teclas/botones activos de navegación de cámara 3D (WASD + Q/E). */
  private navKeys = new Set<string>();
  private lastNavTime = 0;

  constructor(host: HTMLElement, api: Viewport3DHost) {
    this.api = api;

    this.canvas = document.createElement("canvas");
    this.canvas.className = "layer layer-3d";
    this.canvas.style.touchAction = "none";
    host.appendChild(this.canvas);

    const g = this.buildDepthGuide();
    this.depthGuide = g.svg;
    this.guidePlumb = g.plumb;
    this.guideCrossX = g.crossX;
    this.guideCrossZ = g.crossZ;
    this.guideFloorDot = g.floorDot;
    this.guideCursorRing = g.cursorRing;
    this.guideText = g.text;
    this.originGroup = g.originGroup;
    this.originPlanePoly = g.originPlanePoly;
    this.originAxisX = g.originAxisX;
    this.originAxisY = g.originAxisY;
    this.originAxisZ = g.originAxisZ;
    this.originDot = g.originDot;
    host.appendChild(this.depthGuide);

    this.gizmoBar = this.buildGizmoBar();
    host.appendChild(this.gizmoBar);

    this.planeBar = this.buildPlaneBar();
    host.appendChild(this.planeBar);

    this.backend = new Scene3DBackend(this.canvas);

    this.attach(host);
    this.setActive(false);
  }

  /** Sonda vectorial de profundidad 3D: proyecta el punto de dibujo y su pie en la rejilla. */
  private buildDepthGuide(): {
    svg: SVGSVGElement;
    plumb: SVGLineElement;
    crossX: SVGLineElement;
    crossZ: SVGLineElement;
    floorDot: SVGCircleElement;
    cursorRing: SVGCircleElement;
    text: SVGTextElement;
    originGroup: SVGGElement;
    originPlanePoly: SVGPolygonElement;
    originAxisX: SVGLineElement;
    originAxisY: SVGLineElement;
    originAxisZ: SVGLineElement;
    originDot: SVGCircleElement;
  } {
    const NS = "http://www.w3.org/2000/svg";
    const mk = <K extends keyof SVGElementTagNameMap>(tag: K, cls: string): SVGElementTagNameMap[K] => {
      const n = document.createElementNS(NS, tag);
      n.setAttribute("class", cls);
      return n;
    };
    const svg = mk("svg", "v3d-depth-guide");
    svg.setAttribute("aria-hidden", "true");
    svg.style.display = "none";

    const plumb = mk("line", "v3d-guide-plumb");
    const crossX = mk("line", "v3d-guide-cross");
    const crossZ = mk("line", "v3d-guide-cross");
    const floorDot = mk("circle", "v3d-guide-floor-dot");
    floorDot.setAttribute("r", "3");
    const cursorRing = mk("circle", "v3d-guide-ring");
    cursorRing.setAttribute("r", "5.5");
    const text = mk("text", "v3d-guide-label");

    const originGroup = mk("g", "v3d-origin-marker");
    originGroup.style.display = "none";
    const originPlanePoly = mk("polygon", "v3d-origin-plane");
    const originAxisX = mk("line", "v3d-origin-x");
    const originAxisY = mk("line", "v3d-origin-y");
    const originAxisZ = mk("line", "v3d-origin-z");
    const originDot = mk("circle", "v3d-origin-dot");
    originDot.setAttribute("r", "5");
    originGroup.append(originPlanePoly, originAxisX, originAxisY, originAxisZ, originDot);

    svg.append(originGroup, crossX, crossZ, floorDot, plumb, cursorRing, text);
    return {
      svg,
      plumb,
      crossX,
      crossZ,
      floorDot,
      cursorRing,
      text,
      originGroup,
      originPlanePoly,
      originAxisX,
      originAxisY,
      originAxisZ,
      originDot,
    };
  }

  /** Barra flotante compacta e iconográfica de plano de dibujo, Origen 3D y rejilla. */
  private buildPlaneBar(): HTMLElement {
    const bar = document.createElement("div");
    bar.className = "v3d-plane-bar";
    bar.style.display = "none";

    const planes: Array<{
      id: import("../scene3d/drawplane").DrawPlaneKind;
      ico: string;
      label: string;
      title: string;
    }> = [
      { id: "view", ico: "eye", label: "Vista", title: "Plano mirando a la cámara" },
      { id: "top", ico: "layers", label: "Suelo", title: "Dibujar acostado sobre la rejilla del suelo (X-Z)" },
      { id: "wall", ico: "alignCenter", label: "Vertical", title: "Dibujar hacia arriba (Y) de pie sobre la rejilla" },
      { id: "origin", ico: "compass", label: "Origen", title: "Dibujar alineado al Origen 3D (posición, rotación y plano local XY/XZ/ZY)" },
    ];

    const stop = (e: Event): void => {
      e.stopPropagation();
      e.preventDefault();
    };

    // Acceso rápido a herramientas 3D (Pincel / Suavizar / Objetos) sin abrir el super-panel
    const quickTools: Array<{
      id: import("../scene3d/tools3d").Tool3D;
      ico: string;
      title: string;
    }> = [
      { id: "brush", ico: "brush", title: "Pincel 3D — dibujar trazos en el espacio" },
      { id: "smooth", ico: "sliders", title: "Suavizar trazos 3D" },
      { id: "object", ico: "select", title: "Objetos 3D — seleccionar y transformar con Gizmo" },
    ];
    for (const qt of quickTools) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "v3d-pbtn v3d-pico";
      b.innerHTML = icon(qt.ico);
      b.title = qt.title;
      b.addEventListener("pointerdown", (e) => {
        stop(e);
        this.touchOrbitMode = false;
        this.api.setTool3D?.(qt.id);
        this.dirty = true;
        this.syncPlaneBar();
      });
      this.toolBtns.set(qt.id, b);
      bar.appendChild(b);
    }

    // Modo Cámara táctil con 1 dedo (orbitar 360° cómodamente en móvil/tablet)
    this.touchOrbitBtn = document.createElement("button");
    this.touchOrbitBtn.type = "button";
    this.touchOrbitBtn.className = "v3d-pbtn v3d-pico";
    this.touchOrbitBtn.innerHTML = icon("rotate");
    this.touchOrbitBtn.title = "Cámara táctil (1 dedo: orbitar · 2 dedos: pan/zoom · 3 dedos: orbitar)";
    this.touchOrbitBtn.addEventListener("pointerdown", (e) => {
      stop(e);
      this.touchOrbitMode = !this.touchOrbitMode;
      this.api.status(
        this.touchOrbitMode
          ? "Cámara 3D: 1 dedo orbita · 2 dedos zoom/pan"
          : "Dibujo 3D activo (2 dedos zoom/pan · 3 dedos orbitan)",
      );
      this.syncPlaneBar();
    });
    bar.appendChild(this.touchOrbitBtn);

    const sep0 = document.createElement("span");
    sep0.className = "v3d-psep";
    bar.appendChild(sep0);

    for (const p of planes) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "v3d-pbtn v3d-pico";
      b.innerHTML = icon(p.ico);
      b.title = `${p.label} — ${p.title}`;
      b.addEventListener("pointerdown", (e) => {
        stop(e);
        if (p.id === "origin" && !this.api.settings().origin.enabled) {
          this.api.setOrigin?.({
            enabled: true,
            transform: {
              position: { x: this.camera.px, y: FLOOR_Y, z: this.camera.pz },
              rotation: { x: 0, y: 0, z: 0 },
              scale: { x: 1, y: 1, z: 1 },
            },
          });
        }
        if (this.api.settings().placement.mode === "surface") {
          this.api.setPlacementMode?.("plane");
        }
        this.api.setDrawPlane?.(p.id);
        this.dirty = true;
        this.syncPlaneBar();
      });
      this.planeBtns.set(p.id, b);
      bar.appendChild(b);
    }

    // Dibujar pegado sobre la superficie de cualquier objeto 3D
    this.surfaceBtn = document.createElement("button");
    this.surfaceBtn.type = "button";
    this.surfaceBtn.className = "v3d-pbtn v3d-pico";
    this.surfaceBtn.innerHTML = icon("cube");
    this.surfaceBtn.title = "Superficie — dibujar trazos pegados sobre objetos 3D";
    this.surfaceBtn.addEventListener("pointerdown", (e) => {
      stop(e);
      const on = this.api.settings().placement.mode === "surface";
      this.api.setPlacementMode?.(on ? "plane" : "surface");
      this.api.status(on ? "Colocación: En el plano" : "Superficie 3D: dibuja directo sobre los objetos");
      this.dirty = true;
      this.syncPlaneBar();
    });
    bar.appendChild(this.surfaceBtn);

    // Selector de plano local del Origen (XY / XZ / ZY)
    this.axisGroup = document.createElement("div");
    this.axisGroup.className = "v3d-axis-group";
    const axes: Array<{ id: import("../scene3d/tools3d").OriginPlaneAxis; label: string; title: string }> = [
      { id: "xy", label: "XY", title: "Plano frontal local del Origen (ejes X-Y)" },
      { id: "xz", label: "XZ", title: "Plano horizontal local del Origen (ejes X-Z)" },
      { id: "zy", label: "ZY", title: "Plano lateral local del Origen (ejes Z-Y)" },
    ];
    for (const ax of axes) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "v3d-pbtn v3d-paxis";
      b.textContent = ax.label;
      b.title = ax.title;
      b.addEventListener("pointerdown", (e) => {
        stop(e);
        this.api.setOrigin?.({ axis: ax.id, enabled: true });
        if (this.api.settings().drawPlane !== "origin") this.api.setDrawPlane?.("origin");
        this.dirty = true;
        this.syncPlaneBar();
      });
      this.axisBtns.set(ax.id, b);
      this.axisGroup.appendChild(b);
    }
    bar.appendChild(this.axisGroup);

    const sep1 = document.createElement("span");
    sep1.className = "v3d-psep";
    bar.appendChild(sep1);

    // Editar pivote (Gizmo Mover W / Rotar E) + botón Restablecer con menú selectivo
    this.editOriginBtn = document.createElement("button");
    this.editOriginBtn.type = "button";
    this.editOriginBtn.className = "v3d-pbtn v3d-pico";
    this.editOriginBtn.innerHTML = icon("move");
    this.editOriginBtn.title = "Mover / Rotar Origen 3D (W Mover · E Rotar · clic en vacío reubica el punto)";
    this.editOriginBtn.addEventListener("pointerdown", (e) => {
      stop(e);
      const cur = this.api.settings().origin;
      const nextEdit = !cur.editing;
      if (nextEdit) {
        // Si el gizmo estaba en escala, pasamos a mover (el pivote usa posición y rotación).
        if (this.api.settings().gizmo === "scale") this.api.setGizmoMode("move");
        if (!cur.enabled) {
          this.api.setOrigin?.({
            enabled: true,
            editing: true,
            transform: {
              position: { x: this.camera.px, y: FLOOR_Y, z: this.camera.pz },
              rotation: { x: 0, y: 0, z: 0 },
              scale: { x: 1, y: 1, z: 1 },
            },
          });
        } else {
          this.api.setOrigin?.({ editing: true, enabled: true });
        }
      } else {
        this.api.setOrigin?.({ editing: false });
      }
      this.dirty = true;
      this.syncPlaneBar();
    });

    this.resetOriginWrap = document.createElement("div");
    this.resetOriginWrap.className = "v3d-reset-wrap";
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "v3d-pbtn v3d-pico";
    resetBtn.innerHTML = icon("rotate");
    resetBtn.title = "Restablecer Origen 3D (elegir Posición, Rotación o Todo)";

    this.resetOriginMenu = document.createElement("div");
    this.resetOriginMenu.className = "v3d-reset-menu";
    this.resetOriginMenu.style.display = "none";

    const addResetItem = (label: string, onPick: () => void): void => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "v3d-reset-item";
      item.textContent = label;
      item.addEventListener("pointerdown", (e) => {
        stop(e);
        onPick();
        this.resetOriginMenu.style.display = "none";
        this.dirty = true;
        this.syncPlaneBar();
      });
      this.resetOriginMenu.appendChild(item);
    };
    addResetItem("Posición (0,0,0)", () => {
      const cur = this.api.settings().origin.transform;
      this.api.setOrigin?.({
        transform: { position: { x: 0, y: 0, z: 0 }, rotation: { ...cur.rotation }, scale: { ...cur.scale } },
      });
      this.api.status("Posición del Origen restablecida");
    });
    addResetItem("Rotación (0°)", () => {
      const cur = this.api.settings().origin.transform;
      this.api.setOrigin?.({
        transform: { position: { ...cur.position }, rotation: { x: 0, y: 0, z: 0 }, scale: { ...cur.scale } },
      });
      this.api.status("Rotación del Origen restablecida");
    });
    addResetItem("Todo (Pos + Rot + Nivel)", () => {
      this.api.setOrigin?.({
        transform: {
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0 },
          scale: { x: 1, y: 1, z: 1 },
        },
      });
      this.resetDepth();
      this.api.status("Origen 3D restablecido por completo");
    });

    resetBtn.addEventListener("pointerdown", (e) => {
      stop(e);
      const open = this.resetOriginMenu.style.display !== "none";
      this.resetOriginMenu.style.display = open ? "none" : "flex";
    });

    this.resetOriginWrap.append(resetBtn, this.resetOriginMenu);
    bar.append(this.editOriginBtn, this.resetOriginWrap);

    const sep2 = document.createElement("span");
    sep2.className = "v3d-psep";
    bar.appendChild(sep2);

    const sliderWrap = document.createElement("div");
    sliderWrap.className = "v3d-slider-wrap";

    this.depthSlider = document.createElement("input");
    this.depthSlider.type = "range";
    this.depthSlider.className = "v3d-pslider";
    this.depthSlider.min = "-400";
    this.depthSlider.max = "400";
    this.depthSlider.step = "10";
    this.depthSlider.value = "0";
    this.depthSlider.title = "Acercar/alejar plano (o desplazamiento adentro/afuera sobre superficie)";
    this.depthSlider.addEventListener("pointerdown", (e) => e.stopPropagation());
    this.depthSlider.addEventListener("change", () => this.depthSlider.blur());
    this.depthSlider.addEventListener("pointerup", () => this.depthSlider.blur());
    this.depthSlider.addEventListener("input", () => {
      const val = Number(this.depthSlider.value);
      if (this.api.settings().placement.mode === "surface") {
        this.api.setSurfaceOffset?.(val);
        this.dirty = true;
        this.syncPlaneBar();
      } else {
        this.depth = val;
        this.dirty = true;
        this.syncPlaneBar();
        if (this.lastHoverClient) this.updateDepthGuide(this.lastHoverClient.x, this.lastHoverClient.y);
        this.refreshState();
      }
    });

    this.depthValEl = document.createElement("button");
    this.depthValEl.type = "button";
    this.depthValEl.className = "v3d-pbtn v3d-pdepth";
    this.depthValEl.title = "Clic para restablecer el valor";
    this.depthValEl.textContent = "0";
    this.depthValEl.addEventListener("pointerdown", (e) => {
      stop(e);
      if (this.api.settings().placement.mode === "surface") {
        this.api.setSurfaceOffset?.(0.65);
        this.dirty = true;
        this.syncPlaneBar();
      } else {
        this.resetDepth();
        this.refreshState();
      }
    });

    sliderWrap.append(this.depthSlider, this.depthValEl);
    bar.appendChild(sliderWrap);

    const sep3 = document.createElement("span");
    sep3.className = "v3d-psep";
    bar.appendChild(sep3);

    this.snapGridBtn = document.createElement("button");
    this.snapGridBtn.type = "button";
    this.snapGridBtn.className = "v3d-pbtn v3d-pico";
    this.snapGridBtn.innerHTML = icon("spark");
    this.snapGridBtn.title = "Imantar el inicio del trazo a los cruces de la rejilla";
    this.snapGridBtn.addEventListener("pointerdown", (e) => {
      stop(e);
      const cur = this.api.settings().snap.source;
      this.api.setSnapSource?.(cur === "grid" ? "off" : "grid");
      this.dirty = true;
      this.syncPlaneBar();
    });

    this.gridVisBtn = document.createElement("button");
    this.gridVisBtn.type = "button";
    this.gridVisBtn.className = "v3d-pbtn v3d-pico";
    this.gridVisBtn.title = "Mostrar u ocultar la rejilla del suelo";
    this.gridVisBtn.innerHTML = icon("grid");
    this.gridVisBtn.addEventListener("pointerdown", (e) => {
      stop(e);
      const on = !this.api.settings().grid.enabled;
      this.api.setGridEnabled?.(on);
      this.dirty = true;
      this.syncPlaneBar();
    });

    const importBtn = document.createElement("button");
    importBtn.type = "button";
    importBtn.className = "v3d-pbtn v3d-pico";
    importBtn.innerHTML = icon("upload");
    importBtn.title = "Importar modelo 3D (GLB, GLTF, FBX con animación, OBJ, PLY, USDZ)";
    importBtn.addEventListener("pointerdown", (e) => {
      stop(e);
      this.api.importModel3D?.();
    });

    bar.append(this.snapGridBtn, this.gridVisBtn, importBtn);

    const sep4 = document.createElement("span");
    sep4.className = "v3d-psep";
    bar.appendChild(sep4);

    // Mini pad táctil de navegación de cámara (WASD + Q/E) para usar sin teclado
    const navWrap = document.createElement("div");
    navWrap.className = "v3d-nav-pad";
    const navDefs: Array<{ code: string; glyph: string; title: string }> = [
      { code: "KeyA", glyph: "◀", title: "Cámara izquierda (A)" },
      { code: "KeyW", glyph: "▲", title: "Cámara adelante (W)" },
      { code: "KeyS", glyph: "▼", title: "Cámara atrás (S)" },
      { code: "KeyD", glyph: "▶", title: "Cámara derecha (D)" },
      { code: "KeyE", glyph: "⤒", title: "Subir cámara (E)" },
      { code: "KeyQ", glyph: "⤓", title: "Bajar cámara (Q)" },
    ];
    for (const nd of navDefs) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "v3d-pbtn v3d-pnav";
      b.textContent = nd.glyph;
      b.title = nd.title;
      const startHold = (e: PointerEvent): void => {
        stop(e);
        this.navKeys.add(nd.code);
        this.lastNavTime = performance.now();
        b.classList.add("is-active");
      };
      const endHold = (): void => {
        this.navKeys.delete(nd.code);
        b.classList.remove("is-active");
      };
      b.addEventListener("pointerdown", startHold);
      b.addEventListener("pointerup", endHold);
      b.addEventListener("pointerleave", endHold);
      b.addEventListener("pointercancel", endHold);
      navWrap.appendChild(b);
    }
    bar.appendChild(navWrap);
    return bar;
  }

  private syncPlaneBar(): void {
    if (!this.live) {
      this.planeBar.style.display = "none";
      this.resetOriginMenu.style.display = "none";
      return;
    }
    this.planeBar.style.display = "flex";
    const s = this.api.settings();
    for (const [id, btn] of this.toolBtns) {
      btn.classList.toggle("is-active", !this.touchOrbitMode && s.tool === id);
    }
    this.touchOrbitBtn?.classList.toggle("is-active", this.touchOrbitMode);
    const isSurface = s.placement.mode === "surface";
    for (const [id, btn] of this.planeBtns) {
      btn.classList.toggle("is-active", !isSurface && s.drawPlane === id);
    }
    this.surfaceBtn.classList.toggle("is-active", isSurface);
    const showOriginControls = s.origin.enabled || s.drawPlane === "origin";
    this.axisGroup.style.display = showOriginControls ? "inline-flex" : "none";
    for (const [ax, btn] of this.axisBtns) {
      btn.classList.toggle("is-active", s.origin.axis === ax);
    }
    this.resetOriginWrap.style.display = showOriginControls ? "inline-flex" : "none";
    if (isSurface) {
      const off = s.placement.surfaceOffset ?? 0.65;
      this.depthSlider.min = "-20";
      this.depthSlider.max = "40";
      this.depthSlider.step = "0.5";
      this.depthSlider.value = String(off);
      this.depthSlider.title = "Desplazamiento sobre superficie: negativo = adentro del objeto, positivo = afuera";
      const rounded = Math.round(off * 10) / 10;
      this.depthValEl.textContent = rounded > 0 ? `+${rounded}` : String(rounded);
      this.depthValEl.title = "Desplazamiento sobre superficie · clic para restablecer (+0.7)";
      this.depthValEl.classList.toggle("is-active", Math.abs(off - 0.65) > 0.05);
    } else {
      const d = Math.round(this.depth);
      this.depthSlider.min = "-400";
      this.depthSlider.max = "400";
      this.depthSlider.step = "10";
      this.depthSlider.value = String(Math.max(-400, Math.min(400, d)));
      this.depthSlider.title = "Acercar/bajar o alejar/subir plano de dibujo ([ / ] o Alt+Rueda)";
      this.depthValEl.textContent = d > 0 ? `+${d}` : String(d);
      this.depthValEl.title = "Profundidad del plano · clic para volver a 0";
      this.depthValEl.classList.toggle("is-active", d !== 0);
    }
    this.editOriginBtn.classList.toggle("is-active", s.origin.enabled && s.origin.editing);
    this.snapGridBtn.classList.toggle("is-active", s.snap.source === "grid");
    this.gridVisBtn.classList.toggle("is-active", s.grid.enabled);
  }

  /** Avanza la cámara 3D de forma continua mientras se mantienen teclas WASD/QE o los botones. */
  private stepCameraNav(): void {
    if (!this.live || this.navKeys.size === 0) {
      this.lastNavTime = 0;
      return;
    }
    const now = performance.now();
    const dt = this.lastNavTime > 0 ? Math.min(0.05, (now - this.lastNavTime) / 1000) : 1 / 60;
    this.lastNavTime = now;

    const speed = Math.max(80, this.camera.distance * 0.95) * dt;
    const f = forwardOf(this.camera, v3());
    const fl = Math.hypot(f.x, f.z);
    const fx = fl > 1e-4 ? f.x / fl : 0;
    const fz = fl > 1e-4 ? f.z / fl : -1;
    const r = rightOf(this.camera, v3());

    let dx = 0, dy = 0, dz = 0;
    if (this.navKeys.has("KeyW")) { dx += fx * speed; dz += fz * speed; }
    if (this.navKeys.has("KeyS")) { dx -= fx * speed; dz -= fz * speed; }
    if (this.navKeys.has("KeyD")) { dx += r.x * speed; dz += r.z * speed; }
    if (this.navKeys.has("KeyA")) { dx -= r.x * speed; dz -= r.z * speed; }
    if (this.navKeys.has("KeyE")) { dy += speed; }
    if (this.navKeys.has("KeyQ")) { dy -= speed; }

    if (dx !== 0 || dy !== 0 || dz !== 0) {
      this.camera.px += dx;
      this.camera.py += dy;
      this.camera.pz += dz;
      this.dirty = true;
    }
  }

  private hideDepthGuide(): void {
    this.guidePlumb.style.display = "none";
    this.guideCrossX.style.display = "none";
    this.guideCrossZ.style.display = "none";
    this.guideFloorDot.style.display = "none";
    this.guideCursorRing.style.display = "none";
    this.guideText.style.display = "none";
    if (!this.live || !this.api.settings().origin.enabled) {
      this.originGroup.style.display = "none";
      this.depthGuide.style.display = "none";
    }
  }

  /** Dibuja el marcador visual del Origen 3D (pivote naranja + ejes X/Y/Z rotados). */
  private renderOriginMarker(): void {
    const s = this.api.settings();
    if (!this.live || !s.origin.enabled) {
      this.originGroup.style.display = "none";
      return;
    }
    const r = this.rect();
    if (r.width <= 0 || r.height <= 0) return;
    const aspect = r.width / r.height;
    const vp = viewProjection(this.camera, aspect);
    const toScreen = (wx: number, wy: number, wz: number): { x: number; y: number } | null => {
      const pr = projectPoint(vp, wx, wy, wz);
      if (pr.w <= 0) return null;
      return {
        x: (pr.x * 0.5 + 0.5) * r.width,
        y: (1 - (pr.y * 0.5 + 0.5)) * r.height,
      };
    };
    const { position: pos, rotation: rot, scale: sc } = s.origin.transform;
    const c = toScreen(pos.x, pos.y, pos.z);
    if (!c) {
      this.originGroup.style.display = "none";
      return;
    }
    const avgScale = (Math.abs(sc.x) + Math.abs(sc.y) + Math.abs(sc.z)) / 3;
    const len = Math.max(24, Math.min(120, 42 * avgScale));
    const ax = rotateEulerXYZ(v3(len, 0, 0), rot);
    const ay = rotateEulerXYZ(v3(0, len, 0), rot);
    const az = rotateEulerXYZ(v3(0, 0, len), rot);
    const sx = toScreen(pos.x + ax.x, pos.y + ax.y, pos.z + ax.z);
    const sy = toScreen(pos.x + ay.x, pos.y + ay.y, pos.z + ay.z);
    const sz = toScreen(pos.x + az.x, pos.y + az.y, pos.z + az.z);

    this.depthGuide.style.display = "block";
    this.depthGuide.setAttribute("viewBox", `0 0 ${r.width} ${r.height}`);
    this.originGroup.style.display = "";
    this.originDot.setAttribute("cx", c.x.toFixed(1));
    this.originDot.setAttribute("cy", c.y.toFixed(1));

    const setLine = (el: SVGLineElement, p: { x: number; y: number } | null): void => {
      if (!p) {
        el.style.display = "none";
        return;
      }
      el.style.display = "";
      el.setAttribute("x1", c.x.toFixed(1));
      el.setAttribute("y1", c.y.toFixed(1));
      el.setAttribute("x2", p.x.toFixed(1));
      el.setAttribute("y2", p.y.toFixed(1));
    };
    setLine(this.originAxisX, sx);
    setLine(this.originAxisY, sy);
    setLine(this.originAxisZ, sz);

    // Marco en perspectiva del plano local activo del Origen (XY / XZ / ZY)
    const uVec = s.origin.axis === "zy" ? ay : ax;
    const vVec = s.origin.axis === "xz" ? az : s.origin.axis === "zy" ? az : ay;
    const c1 = toScreen(pos.x - uVec.x - vVec.x, pos.y - uVec.y - vVec.y, pos.z - uVec.z - vVec.z);
    const c2 = toScreen(pos.x + uVec.x - vVec.x, pos.y + uVec.y - vVec.y, pos.z + uVec.z - vVec.z);
    const c3 = toScreen(pos.x + uVec.x + vVec.x, pos.y + uVec.y + vVec.y, pos.z + uVec.z + vVec.z);
    const c4 = toScreen(pos.x - uVec.x + vVec.x, pos.y - uVec.y + vVec.y, pos.z - uVec.z + vVec.z);
    if (c1 && c2 && c3 && c4) {
      this.originPlanePoly.style.display = "";
      this.originPlanePoly.setAttribute(
        "points",
        `${c1.x.toFixed(1)},${c1.y.toFixed(1)} ${c2.x.toFixed(1)},${c2.y.toFixed(1)} ${c3.x.toFixed(1)},${c3.y.toFixed(1)} ${c4.x.toFixed(1)},${c4.y.toFixed(1)}`,
      );
    } else {
      this.originPlanePoly.style.display = "none";
    }
  }

  /** Proyecta el punto 3D bajo el cursor y su pie en la rejilla del suelo. */
  private updateDepthGuide(clientX: number, clientY: number): void {
    const s = this.api.settings();
    if (!this.live || s.tool !== "brush" || !s.grid.enabled || this.controls.navigating) {
      this.hideDepthGuide();
      return;
    }
    const r = this.rect();
    if (r.width <= 0 || r.height <= 0) {
      this.hideDepthGuide();
      return;
    }
    const p = this.worldPoint({ clientX, clientY } as PointerEvent);
    if (!p) {
      this.hideDepthGuide();
      return;
    }
    const snapped = s.snap.source === "grid";
    const step = Math.max(5, s.snap.gridStep || 50);
    const px = snapped ? Math.round(p.x / step) * step : p.x;
    const py = s.drawPlane === "top" ? FLOOR_Y + this.depth : p.y;
    const pz = snapped ? Math.round(p.z / step) * step : p.z;

    const aspect = r.width / r.height;
    const vp = viewProjection(this.camera, aspect);
    const toScreen = (wx: number, wy: number, wz: number): { x: number; y: number } | null => {
      const pr = projectPoint(vp, wx, wy, wz);
      if (pr.w <= 0) return null;
      return {
        x: (pr.x * 0.5 + 0.5) * r.width,
        y: (1 - (pr.y * 0.5 + 0.5)) * r.height,
      };
    };

    const sp = toScreen(px, py, pz);
    const sf = toScreen(px, FLOOR_Y, pz);
    if (!sp || !sf) {
      this.hideDepthGuide();
      return;
    }

    const half = step * 0.28;
    const fx0 = toScreen(px - half, FLOOR_Y, pz);
    const fx1 = toScreen(px + half, FLOOR_Y, pz);
    const fz0 = toScreen(px, FLOOR_Y, pz - half);
    const fz1 = toScreen(px, FLOOR_Y, pz + half);

    this.depthGuide.style.display = "block";
    this.depthGuide.setAttribute("viewBox", `0 0 ${r.width} ${r.height}`);
    this.depthGuide.classList.toggle("is-snapped", snapped);

    if (fx0 && fx1) {
      this.guideCrossX.setAttribute("x1", fx0.x.toFixed(1));
      this.guideCrossX.setAttribute("y1", fx0.y.toFixed(1));
      this.guideCrossX.setAttribute("x2", fx1.x.toFixed(1));
      this.guideCrossX.setAttribute("y2", fx1.y.toFixed(1));
      this.guideCrossX.style.display = "";
    } else {
      this.guideCrossX.style.display = "none";
    }
    if (fz0 && fz1) {
      this.guideCrossZ.setAttribute("x1", fz0.x.toFixed(1));
      this.guideCrossZ.setAttribute("y1", fz0.y.toFixed(1));
      this.guideCrossZ.setAttribute("x2", fz1.x.toFixed(1));
      this.guideCrossZ.setAttribute("y2", fz1.y.toFixed(1));
      this.guideCrossZ.style.display = "";
    } else {
      this.guideCrossZ.style.display = "none";
    }

    this.guideFloorDot.style.display = "";
    this.guideFloorDot.setAttribute("cx", sf.x.toFixed(1));
    this.guideFloorDot.setAttribute("cy", sf.y.toFixed(1));

    const dy = py - FLOOR_Y;
    const onFloor = Math.abs(dy) < 2;
    if (onFloor) {
      this.guidePlumb.style.display = "none";
    } else {
      this.guidePlumb.style.display = "";
      this.guidePlumb.setAttribute("x1", sp.x.toFixed(1));
      this.guidePlumb.setAttribute("y1", sp.y.toFixed(1));
      this.guidePlumb.setAttribute("x2", sf.x.toFixed(1));
      this.guidePlumb.setAttribute("y2", sf.y.toFixed(1));
    }

    this.guideCursorRing.style.display = "";
    this.guideCursorRing.setAttribute("cx", sp.x.toFixed(1));
    this.guideCursorRing.setAttribute("cy", sp.y.toFixed(1));

    this.guideText.style.display = "";
    const yText = onFloor ? "Suelo" : `Y ${dy > 0 ? "+" : ""}${Math.round(dy)}`;
    this.guideText.textContent = snapped ? `${yText} · Imán` : yText;
    this.guideText.setAttribute("x", (sf.x + 10).toFixed(1));
    this.guideText.setAttribute("y", (sf.y - 6).toFixed(1));
  }

  /**
   * Barra flotante del gizmo, al estilo de ZBrush: los modos del manipulador
   * (mover, rotar, escalar) como botones sobre el objeto seleccionado, para
   * cambiarlos sin ir al panel. Se coloca cada fotograma sobre la proyeccion del
   * objeto; vive en el anfitrion -no en el lienzo WebGL- porque es interfaz, no
   * dibujo, y asi recibe clics y se lee nitida.
   */
  private buildGizmoBar(): HTMLElement {
    const bar = document.createElement("div");
    bar.className = "gizmo-bar";
    bar.style.display = "none";
    for (const mode of GIZMO_MODE_ORDER) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "gizmo-bar-btn";
      b.dataset.mode = mode;
      b.title = `${GIZMO_MODE_LABELS[mode]} (${GIZMO_MODE_KEYS[mode]})`;
      b.innerHTML = icon(GIZMO_MODE_ICONS[mode]);
      // pointerdown, no click: el lienzo captura el puntero en captura, y un
      // click llegaria tarde o se lo comeria el gesto del visor.
      b.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.api.setGizmoMode(mode);
        this.refreshState();
      });
      bar.appendChild(b);
    }
    return bar;
  }

  get available(): boolean {
    return this.backend.available;
  }

  get error(): string | null {
    return this.backend.error;
  }

  get active(): boolean {
    return this.live;
  }

  /** Profundidad actual del plano de dibujo, en unidades de mundo. */
  get planeDepth(): number {
    return this.depth;
  }

  /**
   * El espacio toma el puntero, o lo suelta.
   *
   * Ya **no** oculta el lienzo ni le pone fondo: el espacio se ve siempre, y su
   * lienzo es transparente para que debajo se vean la tinta, la acuarela y la
   * materia. Esa es la diferencia entre un modo del que se sale y una capa con la
   * que se convive: lo que se apaga al soltarlo es la atencion del puntero, no la
   * imagen. El papel lo pone el fondo del anfitrion, que esta por debajo de todo.
   */
  setActive(on: boolean): void {
    this.live = on && this.backend.available;
    this.canvas.classList.toggle("is-active", this.live);
    if (this.live) {
      // El punto de vista viaja con el documento: al volver al espacio se vuelve
      // a donde se estaba mirando, no a un encuadre por defecto.
      Object.assign(this.camera, this.api.doc().camera3d);
      this.controls.viewportHeight = this.canvas.clientHeight || 800;
      this.resetDepth();
      this.dirty = true;
      this.syncPlaneBar();
      this.refreshState();
    } else {
      this.saveCamera();
      this.cancelGesture();
      // Al soltar el espacio, la barra del gizmo y la de plano no se quedan sobre el 2D.
      this.gizmoBar.style.display = "none";
      this.planeBar.style.display = "none";
      this.navKeys.clear();
      this.activeTouches.clear();
      this.multiTouch = null;
      this.hideDepthGuide();
    }
  }

  /** Guarda el punto de vista en el documento para que sobreviva al guardado. */
  saveCamera(): void {
    this.api.doc().camera3d = { ...this.camera };
  }

  resize(width: number, height: number, dpr: number): void {
    this.controls.viewportHeight = height;
    this.backend.resize(width, height, dpr);
    this.dirty = true;
  }

  /**
   * Pone los lotes de acuerdo con el documento, y marca sucio si algo cambio.
   *
   * Son dos avisos distintos y los dos hacen falta. `spaceRevision` dice que
   * cambio el dibujo del espacio; `inkRevision` dice que cambio la pila de capas
   * -un ojo, una opacidad, un reordenamiento-, que no toca ni un vertice pero
   * cambia la imagen. Sin el segundo, apagar una capa dejaba el lienzo con el
   * fotograma anterior: el visor solo redibuja cuando algo lo marca sucio, y
   * conserva el buffer de dibujado.
   */
  /**
   * Pone los lotes de acuerdo con el documento, y marca sucio si algo cambio.
   *
   * Son dos avisos distintos y los dos hacen falta. `spaceRevision` dice que
   * cambio el dibujo del espacio; la pila de capas dice como se pinta -un ojo, una
   * opacidad, un reordenamiento-, que no toca ni un vertice pero cambia la imagen.
   * Sin el segundo, apagar una capa dejaba el lienzo con el fotograma anterior.
   *
   * La pila se mira por FIRMA y no por `inkRevision`, porque `inkRevision` sube
   * tambien cada vez que se pinta tinta en el lienzo 2D, y eso no cambia nada de
   * lo que se ve aqui: sin la firma, cada trazo de tinta en 2D obligaria a
   * redibujar el espacio entero.
   */
  private syncScene(): void {
    const doc = this.api.doc();
    if (doc.spaceRevision !== this.syncedRevision) {
      this.scene.sync(doc.strokes3d);
      this.fills.sync(doc.fills3d);
      this.syncedRevision = doc.spaceRevision;
      this.dirty = true;
    }
    if (doc.inkRevision !== this.syncedInk) {
      this.syncedInk = doc.inkRevision;
      const firma = this.layerSignature(doc);
      if (firma !== this.syncedLayers) {
        this.syncedLayers = firma;
        this.dirty = true;
      }
    }
    // Los ajustes del visor -la rejilla, el ajuste del trazo, la marca del
    // anclaje- cambian la imagen sin tocar el documento. Se avisa por revision y
    // no comparando objetos, que seria recorrerlos en cada fotograma.
    const ajustes = this.api.settingsRevision();
    if (ajustes !== this.syncedSettings) {
      this.syncedSettings = ajustes;
      this.dirty = true;
    }
  }

  /** Lo de la pila de capas que cambia lo que se ve: identidad, ojo y opacidad. */
  private layerSignature(doc: SceneDocument): string {
    let s = "";
    for (const l of doc.layers) s += `${l.id}:${l.visible ? 1 : 0}:${l.opacity};`;
    return s;
  }

  /**
   * Como se pinta cada capa: ojo, opacidad y sitio en la pila.
   *
   * El mapa se rehace en cada sincronizacion porque las capas son pocas y
   * reordenarlas o apagar una no debe obligar a reconstruir ni un vertice.
   */
  private paintMap(): Map<string, LayerPaint> {
    const doc = this.api.doc();
    const map = new Map<string, LayerPaint>();
    for (let i = 0; i < doc.layers.length; i++) {
      const l = doc.layers[i];
      map.set(l.id, { visible: doc.layerVisible(l.id), opacity: l.opacity, order: i });
    }
    return map;
  }

  /** Encaja la vista en todo lo dibujado. */
  frameAll(): void {
    this.stepCameraNav();
    this.syncScene();
    const paint = this.paintMap();
    const paintOf = (id: string): LayerPaint => paint.get(id) ?? HIDDEN_PAINT;
    this.backend.sync(this.scene.all, paintOf);
    this.backend.syncFills(this.fills.all, paintOf);
    const b = this.backend.bounds();
    if (!b) {
      this.camera.px = 0;
      this.camera.py = 0;
      this.camera.pz = 0;
      this.camera.distance = 900;
    } else {
      this.camera.px = b.cx;
      this.camera.py = b.cy;
      this.camera.pz = b.cz;
      this.camera.distance = Math.max(50, b.radius / Math.tan(this.camera.fovY * 0.5));
    }
    this.resetDepth();
    this.dirty = true;
    this.saveCamera();
    this.refreshState();
  }

  /** Devuelve el estado de dibujado al plano por defecto, delante del punto de mira. */
  resetDepth(): void {
    this.depth = 0;
    this.syncPlaneBar();
    if (this.lastHoverClient) this.updateDepthGuide(this.lastHoverClient.x, this.lastHoverClient.y);
  }

  adjustDepth(steps: number): void {
    this.depth = snapDepth(this.depth + steps * DEPTH_STEP, DEPTH_STEP);
    this.syncPlaneBar();
    if (this.lastHoverClient) this.updateDepthGuide(this.lastHoverClient.x, this.lastHoverClient.y);
    this.refreshState();
  }

  /**
   * Un fotograma.
   *
   * Se llama tambien cuando el espacio NO esta activo: si tiene algo que enseñar,
   * se dibuja compuesto sobre el lienzo 2D y se queda ahi. De ahi que la primera
   * decision sea si hay que enseñarlo, antes que si hay que repintarlo.
   */
  frame(): void {
    if (!this.backend.available) return;
    const doc = this.api.doc();

    // El lienzo solo se aparta cuando no hay nada del espacio a la vista. Dejarlo
    // siempre puesto costaria componer un lienzo WebGL a pantalla completa en
    // cada fotograma para no enseñar nada.
    const want = this.live || this.hasVisibleSpace(doc);
    if (want !== this.showing) {
      this.showing = want;
      this.canvas.style.display = want ? "" : "none";
      this.dirty = true;
    }
    if (!this.showing) return;

    // El aviso de cambio se mira ANTES de tocar nada: `syncScene` son dos
    // comparaciones, y con el espacio a la vista pero quieto -que es como estara
    // la mayor parte del tiempo mientras se dibuja en el lienzo- no hay motivo
    // para rehacer el mapa de capas ni para volver a sincronizar los lotes en
    // cada fotograma.
    this.stepCameraNav();
    this.syncScene();
    const tracing = this.gesture?.kind === "stroke";
    const contouring = this.gesture?.kind === "fill" || this.gesture?.kind === "pull";
    if (!this.dirty && !tracing && !contouring && !this.backend.hasAnimations()) return;

    const paint = this.paintMap();
    const paintOf = (id: string): LayerPaint => paint.get(id) ?? HIDDEN_PAINT;
    this.backend.sync(this.scene.all, paintOf);
    this.backend.syncFills(this.fills.all, paintOf);
    this.backend.syncObjects(doc.objects3d, paintOf);
    // Sombras de contacto sobre el suelo: un disco difuso bajo cada objeto segun
    // Sombras reales de los objetos sobre el suelo: el mapa de sombra de three las
    // proyecta con la forma del objeto y las recibe un plano receptor. El usuario
    // gradua encendido, opacidad y suavidad; la forma y donde caen las ponen el
    // objeto y la luz principal. Solo con la rejilla puesta, que hace de suelo.
    const settings = this.api.settings();
    const grid = settings.grid;
    const shadow = settings.shadow;
    this.backend.syncShadows({
      enabled: grid.enabled && shadow.enabled,
      opacity: shadow.opacity,
      softness: shadow.softness,
      color: shadow.color,
      extent: shadow.extent,
      resolution: shadow.resolution,
    });
    // Oclusion de trazos: que un objeto solido tape el trazo que tiene detras, o
    // que los trazos vayan siempre por encima. Lo decide el usuario.
    this.backend.setOccludeStrokes(settings.occludeStrokes);
    // Que los trazos proyecten su sombra sobre el suelo, los objetos y otros
    // trazos. Solo tiene efecto con la sombra encendida.
    this.backend.setStrokeCastShadow(shadow.enabled && settings.strokeShadow);
    // Que los trazos y manchas RECIBAN sombra de objetos y otros trazos.
    this.backend.setStrokeReceiveShadow(
      shadow.enabled && settings.strokeReceiveShadow,
      shadow.opacity,
    );
    // El gizmo solo aparece con la herramienta de objetos y uno seleccionado. El
    // eje resaltado es el que haya bajo el cursor cuando no se esta arrastrando;
    // en pleno arrastre, el que se agarro.
    const gd = this.gizmoDraw();
    this.backend.drawGizmo(gd);
    // La barra flotante de modos acompaña al gizmo: encima del objeto, en pantalla.
    this.placeGizmoBar(gd);
    this.syncPlaneBar();
    this.renderOriginMarker();
    // La marca del anclaje solo se enseña cuando el ajuste esta puesto en el: si
    // no, seria un adorno mas en medio del dibujo.
    const s = this.api.settings().snap;
    this.backend.drawAnchor(s.source === "anchor" ? s.anchor : null, Math.max(4, s.radius * 0.35));
    // La rejilla se centra en el punto de mira: asi siempre hay suelo bajo lo que
    // se esta dibujando, se mire donde se mire. Su paso es el MISMO que el del
    // enganche, para que lo que se ve sea exactamente a lo que se pega el trazo.
    this.backend.syncGrid(
      grid.enabled
        ? {
            centerX: this.camera.px,
            centerZ: this.camera.pz,
            floorY: FLOOR_Y,
            step: s.gridStep,
            opacity: grid.opacity,
          }
        : null,
    );
    // La vista previa se rehace una vez por fotograma y no una por evento de
    // puntero: el navegador puede entregar varios eventos coalescidos entre dos
    // fotogramas, y recomponer la cinta para cada uno seria trabajo tirado.
    let live: Stroke3D | null = null;
    if (tracing) live = this.builder.preview(this.tail);
    else if (contouring) live = this.outline.preview(null);
    this.backend.setLive(live);
    this.backend.render(this.camera, doc.lights3d);
    this.dirty = false;
  }

  /**
   * ¿Hay algo del espacio que enseñar?
   *
   * Basta con que exista una capa del espacio visible y que haya trazos o
   * manchas: mirar capa por capa cual tiene contenido costaria un recorrido del
   * dibujo entero en cada fotograma, y el caso raro -todo el contenido en una
   * capa oculta mientras otra esta vacia y visible- solo deja un lienzo
   * transparente de mas, que no se ve.
   */
  private hasVisibleSpace(doc: SceneDocument): boolean {
    if (doc.strokes3d.length === 0 && doc.fills3d.length === 0 && doc.objects3d.length === 0) {
      return false;
    }
    for (const l of doc.scene3dLayers) if (doc.layerVisible(l.id)) return true;
    return false;
  }

  /**
   * Lo que hay que pasarle al backend para dibujar el gizmo, o `null`.
   *
   * Solo con la herramienta de objetos y uno seleccionado que exista y se vea. El
   * eje resaltado es, en reposo, el que esta bajo el cursor; en pleno arrastre, el
   * que se agarro -no tiene sentido que el resalte salte a otro mientras se mueve-.
   */
  private gizmoDraw(): import("../render3d/backend").GizmoDraw | null {
    const s = this.api.settings();
    if (s.origin.enabled && s.origin.editing) {
      const g = this.gesture;
      const hover = g?.kind === "origin-gizmo" ? g.grab.axis : this.hoverAxis;
      return {
        center: { ...s.origin.transform.position },
        size: this.gizmoSize(),
        mode: s.gizmo === "scale" ? "move" : s.gizmo,
        hover,
      };
    }
    if (s.tool !== "object") return null;
    const id = this.api.selectedObject();
    if (!id) return null;
    const doc = this.api.doc();
    const obj = doc.objectById(id);
    if (!obj || obj.hidden || !doc.layerVisible(obj.layerId)) return null;

    const g = this.gesture;
    const hover = g?.kind === "gizmo" ? g.grab.axis : this.hoverAxis;
    return {
      center: { ...obj.transform.position },
      size: this.gizmoSize(),
      mode: s.gizmo,
      hover,
    };
  }

  /**
   * Coloca la barra de modos sobre el objeto, o la oculta.
   *
   * Se proyecta el centro del objeto a pantalla y se pone la barra un poco por
   * encima. `gd` ya resolvio si hay gizmo que enseñar -misma condicion que el
   * dibujo-, asi que basta con reusarlo. Si el punto queda detras de la camara
   * (`w <= 0`), no se enseña. El modo activo se marca con una clase.
   */
  private placeGizmoBar(gd: import("../render3d/backend").GizmoDraw | null): void {
    if (!gd || !this.live) {
      if (this.gizmoBar.style.display !== "none") this.gizmoBar.style.display = "none";
      return;
    }
    const r = this.rect();
    const aspect = Math.max(1, r.width) / Math.max(1, r.height);
    const vp = viewProjection(this.camera, aspect);
    const p = projectPoint(vp, gd.center.x, gd.center.y, gd.center.z);
    if (p.w <= 0) {
      this.gizmoBar.style.display = "none";
      return;
    }
    // NDC (-1..1) a pixeles del lienzo. La barra sube un poco por encima del gizmo
    // -su tamano en pantalla ronda el 14% del alto-, para no taparlo.
    const sx = (p.x * 0.5 + 0.5) * r.width;
    const sy = (1 - (p.y * 0.5 + 0.5)) * r.height;
    const lift = r.height * 0.12 + 46;
    this.gizmoBar.style.display = "flex";
    this.gizmoBar.style.left = `${Math.round(sx)}px`;
    this.gizmoBar.style.top = `${Math.round(sy - lift)}px`;
    const active = this.api.settings().gizmo;
    for (const b of Array.from(this.gizmoBar.children) as HTMLElement[]) {
      b.classList.toggle("is-active", b.dataset.mode === active);
    }
  }

  stats(): {
    drawCalls: number;
    instances: number;
    bytes: number;
    fillVertices: number;
    strokes: number;
    fills: number;
  } {
    // Los trazos y las manchas se cuentan en el DOCUMENTO y no en los lotes: los
    // lotes son datos derivados y su reparto en rangos -con huecos de lo borrado-
    // no es lo que el usuario tiene dibujado.
    const doc = this.api.doc();
    return { ...this.backend.stats(), strokes: doc.strokes3d.length, fills: doc.fills3d.length };
  }

  /** Borra todo lo dibujado en el espacio, en todas sus capas. */
  clear(): void {
    const doc = this.api.doc();
    if (doc.strokes3d.length === 0 && doc.fills3d.length === 0) return;
    this.api.history().begin();
    for (const l of doc.scene3dLayers) {
      doc.clearStrokes3D(l.id);
      doc.clearFills3D(l.id);
    }
    this.api.history().commit("Borrar el espacio");
    this.dirty = true;
    this.refreshState();
    this.api.changed();
  }

  dispose(): void {
    for (const d of this.disposers) d();
    this.disposers = [];
    this.backend.dispose();
    this.canvas.remove();
    this.gizmoBar.remove();
    this.planeBar.remove();
    this.depthGuide.remove();
  }

  // ------------------------------------------------------------- entrada

  /**
   * Los manejadores van en fase de captura y cortan la propagacion.
   *
   * Es lo que hace que el editor 2D no vea ni un evento mientras el visor esta
   * activo, sin que haya que desactivar sus propias escuchas ni que el 2D sepa
   * que existe un modo 3D.
   */
  private attach(host: HTMLElement): void {
    const on = <K extends keyof HTMLElementEventMap>(
      type: K,
      fn: (e: HTMLElementEventMap[K]) => void,
      opts: AddEventListenerOptions = { capture: true },
    ): void => {
      const handler = (e: Event): void => {
        if (!this.live) return;
        e.stopPropagation();
        fn(e as HTMLElementEventMap[K]);
      };
      this.canvas.addEventListener(type, handler, opts);
      this.disposers.push(() => this.canvas.removeEventListener(type, handler, opts));
    };

    on("pointerdown", (e) => this.onDown(e));
    on("pointermove", (e) => this.onMove(e), { capture: true, passive: false });
    on("pointerup", (e) => this.onUp(e));
    on("pointercancel", () => this.cancelGesture());
    on("pointerleave", () => {
      this.lastHoverClient = null;
      this.hideDepthGuide();
    });
    on("wheel", (e) => this.onWheel(e), { capture: true, passive: false });
    on("contextmenu", (e) => e.preventDefault());

    // El espacio se escucha en la ventana pero solo se atiende en modo 3D; el
    // editor 2D tambien lo mira, asi que se corta la propagacion solo mientras
    // el visor esta activo.
    const NAV_CODES = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE"]);
    const isTextEditable = (target: HTMLElement | null): boolean => {
      if (!target) return false;
      if (target.isContentEditable || target.tagName === "TEXTAREA") return true;
      if (target.tagName === "INPUT") {
        const type = (target as HTMLInputElement).type.toLowerCase();
        // Sliders (range), checkboxes y botones nunca deben bloquear WASD/QE
        return !["range", "checkbox", "radio", "button", "color"].includes(type);
      }
      return false;
    };
    const keyDown = (e: KeyboardEvent): void => {
      if (!this.live) return;
      const target = e.target as HTMLElement | null;
      if (isTextEditable(target)) return;

      if (!e.ctrlKey && !e.metaKey && !e.altKey && NAV_CODES.has(e.code)) {
        this.navKeys.add(e.code);
        if (this.lastNavTime === 0) this.lastNavTime = performance.now();
        this.dirty = true;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        return;
      }
      if (e.code === "Space") {
        this.space = true;
        e.stopPropagation();
        e.preventDefault();
        this.refreshState();
      } else if (e.code === "BracketLeft") {
        this.adjustDepth(1);
      } else if (e.code === "BracketRight") {
        this.adjustDepth(-1);
      } else if (e.code === "KeyF") {
        this.frameAll();
      } else if (this.api.settings().tool === "object" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.code === "KeyR") {
          this.api.setGizmoMode("scale");
          e.stopPropagation();
        } else if ((e.code === "Delete" || e.code === "Backspace") && this.api.selectedObject()) {
          this.api.deleteObject();
          e.stopPropagation();
        }
      }
    };
    const keyUp = (e: KeyboardEvent): void => {
      if (NAV_CODES.has(e.code)) {
        this.navKeys.delete(e.code);
        return;
      }
      if (e.code === "Space") {
        this.space = false;
        if (this.live) {
          e.stopPropagation();
          this.refreshState();
        }
      }
    };
    const onBlur = (): void => {
      this.navKeys.clear();
      this.space = false;
    };
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("keyup", keyUp, true);
    window.addEventListener("blur", onBlur);
    this.disposers.push(() => window.removeEventListener("keydown", keyDown, true));
    this.disposers.push(() => window.removeEventListener("keyup", keyUp, true));
    this.disposers.push(() => window.removeEventListener("blur", onBlur));

    void host;
  }

  private mods(e: {
    shiftKey: boolean;
    altKey: boolean;
    pointerType?: string;
  }): { shift: boolean; alt: boolean; space: boolean; pen: boolean } {
    return {
      shift: e.shiftKey,
      alt: e.altKey,
      space: this.space,
      pen: e.pointerType === "pen",
    };
  }

  private computeTouchMetrics(): { cx: number; cy: number; dist: number; count: number } {
    const pts = [...this.activeTouches.values()];
    const count = pts.length;
    if (count === 0) return { cx: 0, cy: 0, dist: 0, count: 0 };
    let sx = 0;
    let sy = 0;
    for (const p of pts) {
      sx += p.x;
      sy += p.y;
    }
    const cx = sx / count;
    const cy = sy / count;
    const dist =
      count >= 2 ? Math.hypot(pts[1]!.x - pts[0]!.x, pts[1]!.y - pts[0]!.y) : 0;
    return { cx, cy, dist, count };
  }

  private onDown(e: PointerEvent): void {
    const r = this.rect();
    const lx = e.clientX - r.left;
    const ly = e.clientY - r.top;

    // Gestión multi-touch profesional para pantallas táctiles (móvil / tablet):
    //  - 2 dedos: Pan + Pinch-Zoom simultáneos (tap rápido = Deshacer)
    //  - 3 dedos: Orbitar 360° libre sin salir de la herramienta de pincel
    if (e.pointerType === "touch") {
      this.activeTouches.set(e.pointerId, { x: lx, y: ly });
      try {
        this.canvas.setPointerCapture(e.pointerId);
      } catch {}

      if (this.activeTouches.size >= 2) {
        e.preventDefault();
        // Cancelar cualquier trazo accidental del 1er dedo al apoyar el 2º/3º
        if (this.gesture) this.cancelGesture();
        if (this.controls.navigating) this.controls.end();
        this.hideDepthGuide();
        const m = this.computeTouchMetrics();
        this.multiTouch = {
          count: m.count,
          cx: m.cx,
          cy: m.cy,
          dist: m.dist,
          startTime: performance.now(),
          maxMove: 0,
          didTransform: false,
        };
        return;
      }

      // 1 dedo en modo Cámara táctil: orbita 360° directamente
      if (this.touchOrbitMode) {
        e.preventDefault();
        this.controls.begin(1, { shift: false, alt: false, space: false, pen: false }, lx, ly);
        this.refreshState();
        return;
      }
    }

    // Con un gesto ya en marcha, un segundo puntero no empieza otro. Importa sobre
    // todo con el boton lateral del lapiz: pulsarlo a mitad de un trazo llamaba al
    // borrador, y ese `history.begin()` pisaba la instantanea que el gesto tenia
    // pendiente, de modo que deshacer despues devolvia un estado equivocado.
    if (this.gesture) return;

    this.canvas.setPointerCapture(e.pointerId);

    if (this.controls.begin(e.button, this.mods(e), lx, ly)) {
      e.preventDefault();
      this.refreshState();
      return;
    }

    // El borrador del lapiz llega como boton 5; Alt hace lo mismo con cualquier
    // puntero. Se mira ANTES de descartar los botones que no son el izquierdo, y
    // borra un trazo entero de un golpe. Con la herramienta de objetos no: alli
    // Alt no deberia borrar trazos a la espalda de quien esta moviendo un cubo.
    if (
      this.api.settings().tool !== "object" &&
      (e.button === 5 || (e.button === 0 && e.altKey))
    ) {
      e.preventDefault();
      this.eraseAt(e);
      return;
    }

    if (e.button !== 0) return;
    e.preventDefault();
    this.beginGesture(e);
  }

  /**
   * Marca (o quita) el punto de anclaje del ajuste.
   *
   * Es el punto del que arrancan los trazos cuando la continuacion esta puesta en
   * "Anclaje": dibujar en abanico desde un mismo origen. Volver a marcar en el
   * mismo sitio lo quita, para no tener que ir al panel a deshacerlo.
   */
  private markAnchor(p: V3): void {
    const actual = this.api.settings().snap.anchor;
    const mismo = actual !== null && distancia(actual, p) < 1e-3;
    this.api.setAnchor(mismo ? null : p);
    this.api.status(
      mismo
        ? "Anclaje quitado"
        : `Anclaje en (${Math.round(p.x)}, ${Math.round(p.y)}, ${Math.round(p.z)})`,
    );
    this.dirty = true;
  }

  private onMove(e: PointerEvent): void {
    const r = this.rect();
    const lx = e.clientX - r.left;
    const ly = e.clientY - r.top;

    if (e.pointerType === "touch" && this.activeTouches.has(e.pointerId)) {
      this.activeTouches.set(e.pointerId, { x: lx, y: ly });
      if (this.multiTouch && this.activeTouches.size >= 2) {
        e.preventDefault();
        const m = this.computeTouchMetrics();
        if (m.count !== this.multiTouch.count) {
          // Cambio limpio entre 2 y 3 dedos sin saltos
          this.multiTouch.count = m.count;
          this.multiTouch.cx = m.cx;
          this.multiTouch.cy = m.cy;
          this.multiTouch.dist = m.dist;
          return;
        }
        const dx = m.cx - this.multiTouch.cx;
        const dy = m.cy - this.multiTouch.cy;
        const dDist = m.dist - this.multiTouch.dist;
        this.multiTouch.maxMove = Math.max(
          this.multiTouch.maxMove,
          Math.hypot(dx, dy),
          Math.abs(dDist),
        );

        const vpH = Math.max(1, r.height);
        if (m.count >= 3) {
          // 3 dedos: Orbitar 360° suave alrededor del objetivo
          orbit(this.camera, -dx * 0.0075, -dy * 0.0075);
          this.multiTouch.didTransform = true;
        } else {
          // 2 dedos: Pan + Pinch-Zoom simultáneos
          if (Math.abs(dx) > 0.1 || Math.abs(dy) > 0.1) {
            pan(this.camera, dx, dy, vpH);
            this.multiTouch.didTransform = true;
          }
          if (this.multiTouch.dist > 12 && m.dist > 12) {
            const rawFactor = m.dist / this.multiTouch.dist;
            if (Math.abs(rawFactor - 1) > 0.002) {
              const ndcX = (m.cx / Math.max(1, r.width)) * 2 - 1;
              const ndcY = -((m.cy / vpH) * 2 - 1);
              const aspect = Math.max(1, r.width) / vpH;
              this.controls.zoomAt(clampZoomFactor(rawFactor), ndcX, ndcY, aspect);
              this.multiTouch.didTransform = true;
            }
          }
        }
        this.multiTouch.cx = m.cx;
        this.multiTouch.cy = m.cy;
        this.multiTouch.dist = m.dist;
        this.dirty = true;
        return;
      }
    }

    this.lastHoverClient = { x: e.clientX, y: e.clientY };
    if (this.controls.navigating) {
      this.hideDepthGuide();
      this.controls.move(lx, ly, this.mods(e));
      this.dirty = true;
      return;
    }
    if (!this.gesture) {
      // Sin gesto en marcha, con la herramienta de objetos se sigue el raton para
      // resaltar el eje del gizmo que hay debajo; con pincel, se proyecta la sonda
      // de profundidad sobre la rejilla del suelo.
      this.updateHoverAxis(e);
      this.updateDepthGuide(e.clientX, e.clientY);
      return;
    }
    e.preventDefault();
    this.moveGesture(e);
    if (this.gesture?.kind === "stroke") this.updateDepthGuide(e.clientX, e.clientY);
  }

  /** Resalta el eje del gizmo bajo el cursor (objetos o edición de Origen 3D). */
  private updateHoverAxis(e: PointerEvent): void {
    const s = this.api.settings();
    let center: V3 | null = null;
    if (s.origin.enabled && s.origin.editing) {
      center = s.origin.transform.position;
    } else if (s.tool === "object") {
      const id = this.api.selectedObject();
      const obj = id ? this.api.doc().objectById(id) : undefined;
      if (obj) center = obj.transform.position;
    }
    if (!center) {
      if (this.hoverAxis !== null) {
        this.hoverAxis = null;
        this.dirty = true;
      }
      return;
    }
    const axis = pickAxis(s.gizmo, this.rayAt(e), center, this.gizmoSize());
    if (axis !== this.hoverAxis) {
      this.hoverAxis = axis;
      this.dirty = true;
    }
  }

  private onUp(e: PointerEvent): void {
    if (this.canvas.hasPointerCapture(e.pointerId)) {
      this.canvas.releasePointerCapture(e.pointerId);
    }
    if (e.pointerType === "touch") {
      this.activeTouches.delete(e.pointerId);
      if (this.multiTouch) {
        if (this.activeTouches.size < 2) {
          const mt = this.multiTouch;
          const elapsed = performance.now() - mt.startTime;
          // Tap rápido con 2 dedos (sin arrastrar) → Deshacer
          if (mt.count === 2 && !mt.didTransform && mt.maxMove < 14 && elapsed < 260) {
            this.api.undo?.();
          }
          this.multiTouch = null;
          this.saveCamera();
          this.refreshState();
        }
        return;
      }
    }
    if (this.controls.navigating) {
      this.controls.end();
      this.refreshState();
      return;
    }
    this.endGesture();
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    if (e.altKey) {
      this.adjustDepth(e.deltaY < 0 ? 1 : -1);
      this.updateDepthGuide(e.clientX, e.clientY);
      return;
    }
    const r = this.rect();
    const ndcX = ((e.clientX - r.left) / Math.max(1, r.width)) * 2 - 1;
    const ndcY = -(((e.clientY - r.top) / Math.max(1, r.height)) * 2 - 1);
    const factor = clampZoomFactor(Math.exp(-e.deltaY * 0.0018));
    this.controls.zoomAt(factor, ndcX, ndcY, r.width / Math.max(1, r.height));
    this.dirty = true;
    this.refreshState();
  }

  // --------------------------------------------------------------- gestos

  /**
   * Decide que hace el gesto segun el modo del pincel.
   *
   * Son los mismos modos del lienzo, y aqui significan lo que su nombre dice. La
   * herramienta de suavizado se antepone a todos: es del visor y no del pincel,
   * asi que manda sobre el modo.
   */
  private beginGesture(e: PointerEvent): void {
    const s = this.api.settings();
    if (s.origin.enabled && s.origin.editing) {
      this.beginOriginGizmo(e);
      return;
    }
    const tool = s.tool;
    if (tool === "object") {
      this.beginObject(e);
      return;
    }
    if (tool === "smooth") {
      this.beginEdit(e);
      return;
    }

    const brush = this.api.brush();
    const invert =
      brush.invertErase && brush.mode !== "erase" && !brush.asMatter && !brush.asAqua && !brush.asRaster;
    if (brush.mode === "erase" || (invert && brush.mode === "stroke")) {
      this.api.history().begin();
      this.gesture = { kind: "erase", erasing: false };
      this.eraseAlong(e);
      return;
    }
    if (brush.mode === "pull") {
      this.beginPull(e);
      return;
    }
    if (brush.mode === "fill") {
      this.beginFill(e);
      return;
    }
    this.beginStroke(e);
  }

  private moveGesture(e: PointerEvent): void {
    const g = this.gesture;
    if (!g) return;
    if (g.kind === "stroke") {
      this.pushStroke(e);
      return;
    }
    if (g.kind === "fill") {
      this.pushFill(e);
      return;
    }
    if (g.kind === "pull") {
      this.movePull(e);
      return;
    }
    if (g.kind === "erase") {
      this.eraseAlong(e);
      return;
    }
    if (g.kind === "gizmo") {
      this.moveObject(e);
      return;
    }
    if (g.kind === "origin-gizmo") {
      this.moveOriginGizmo(e);
      return;
    }
    const p = this.worldPoint(e);
    if (!p) return;
    this.smoothAt(p);
  }

  private endGesture(): void {
    const g = this.gesture;
    this.gesture = null;
    this.eraseFrom = null;
    if (!g) return;

    const history = this.api.history();
    if (g.kind === "origin-gizmo") {
      this.api.changed();
      return;
    }
    if (g.kind === "stroke") {
      // Un clic seco con Mayusculas no es un trazo: es marcar el anclaje. Se
      // descarta lo que hubiera en el constructor y se marca el punto. El umbral
      // es corto a proposito -el temblor de un clic normal no llega ni a un
      // pixel-, asi que no se come ningun trazo por error.
      if (g.maybeAnchor && g.travelled < ANCHOR_CLICK_SLOP) {
        this.builder.cancel();
        this.lastRaw = null;
        this.tail = null;
        this.markAnchor(g.anchor);
        this.refreshState();
        return;
      }
      const stroke = this.builder.finalize();
      this.builder.cancel();
      this.tail = null;
      this.lastRaw = null;
      if (!stroke) return;
      history.begin();
      // La mejora al soltar se aplica ANTES de guardar: lo que entra en el
      // documento es ya lo definitivo, asi que deshacerlo es un solo paso.
      this.api.doc().addStroke3D(this.refine(stroke));
      history.commit("Trazo en el espacio");
      this.dirty = true;
      this.refreshState();
      this.api.changed();
      return;
    }

    if (g.kind === "fill") {
      this.outline.cancel();
      this.tail = null;
      this.closeFill(g);
      this.refreshState();
      return;
    }

    if (g.kind === "pull") {
      this.outline.cancel();
      this.tail = null;
      this.closePull(g);
      this.refreshState();
      return;
    }

    if (g.kind === "gizmo") {
      this.endObject(g);
      this.refreshState();
      return;
    }

    if (g.kind === "erase") {
      // Si el gesto no se llevo nada, no hay nada que deshacer.
      if (g.erasing) history.commit("Borrar en el espacio");
      else history.abort();
    } else {
      // Queda el suavizado: el arrastre y el relleno ya salieron arriba.
      history.commit("Suavizar trazos");
      this.api.changed();
    }
    this.refreshState();
  }

  private cancelGesture(): void {
    const g = this.gesture;
    this.gesture = null;
    this.eraseFrom = null;
    this.tail = null;
    this.builder.cancel();
    this.outline.cancel();
    this.controls.end();
    // El trazado, el relleno y el arrastre no tocaron el documento -solo el
    // constructor-, pero suavizar si lo modifico: cancelar es volver a la
    // instantanea que se fotografio al empezar, sin dejar rastro en el historial.
    if (g && g.kind === "smooth") {
      this.api.history().rollback();
      this.dirty = true;
      this.refreshState();
    }
  }

  // ---------------------------------------------------------------- trazo

  private beginStroke(e: PointerEvent): void {
    const raw = this.worldPoint(e);
    if (!raw) return;

    const brush = this.api.brush();
    this.builder.settings = brush;
    this.builder.setZoom(1);
    const planeNormal = this.planeNormal();

    // De donde arranca el trazo y con que direccion sale lo decide el ajuste:
    // puede engancharse al extremo de otro trazo, a la rejilla o a un anclaje, y
    // traer consigo la tangente para que la union no haga pico.
    const snap = this.api.settings().snap;
    const arranque = resolveStart(raw, snap, this.api.doc().strokes3d, this.camera);
    const anchor = arranque.point;
    this.lastRaw = { ...raw };
    this.gesture = {
      kind: "stroke",
      planeNormal,
      anchor,
      tangent: arranque.tangent,
      travelled: 0,
      maybeAnchor: e.shiftKey,
    };

    const doc = this.api.doc();
    const sample = this.sampleOf(e, anchor);
    this.tail = sample;
    this.builder.begin(sample, {
      brush: brush.mode === "erase" ? "ribbon" : brush.mode,
      color: this.api.color(),
      // La capa sale del documento, no de un literal: es lo que hace que el trazo
      // caiga en la capa del espacio que el usuario tenga elegida.
      layerId: doc.scene3dTarget().id,
      planeNormal,
    });
    this.dirty = true;
  }

  private pushStroke(e: PointerEvent): void {
    const g = this.gesture;
    if (!g || g.kind !== "stroke") return;
    const samples = this.coalescedSamples(e);
    if (samples.length === 0) return;

    // Cada muestra se ajusta con el avance que llevaba el trazo AL LLEGAR a ella,
    // no con el mismo para todas: la tangente pesa mucho al principio y nada al
    // final, y aplicarles el mismo avance apelotonaria un gesto rapido en un solo
    // punto. El avance se mide sobre los puntos CRUDOS, que son los del gesto; si
    // se midiera sobre los ya ajustados, el eje lo falsearia.
    // Con Mayusculas sostenida, el eje del panel se sustituye por la horizontal de
    // la vista mientras dure el gesto. Es el bloqueo temporal de toda la vida, y
    // no pisa el ajuste permanente: al soltar, vuelve el del panel.
    const snap = this.api.settings().snap;
    const eje: SnapAxis = e.shiftKey ? "view-x" : snap.axis;
    const dir = axisDirection(eje, this.camera, v3());
    const ajustadas: Sample3D[] = [];
    let avance = g.travelled;
    for (const s of samples) {
      if (this.lastRaw) avance += distancia(this.lastRaw, s);
      this.lastRaw = { x: s.x, y: s.y, z: s.z };
      const punto = this.snapPoint(g.anchor, s, avance, dir);
      ajustadas.push({ ...s, x: punto.x, y: punto.y, z: punto.z });
    }
    this.gesture = { ...g, travelled: avance };

    this.tail = ajustadas[ajustadas.length - 1];
    this.builder.push(ajustadas);
    this.dirty = true;
  }

  /**
   * Lleva un punto del puntero a donde manda el ajuste.
   *
   * El orden de los dos pasos importa: primero se endereza la direccion hacia la
   * tangente del trazo enganchado y despues se lleva al eje. Al reves, el ultimo
   * paso dejaria el punto fuera del eje, que es lo que el usuario ha pedido de
   * forma explicita.
   */
  private snapPoint(anchor: V3, p: V3, travelled: number, dir: V3 | null): V3 {
    const g = this.gesture;
    const snap = this.api.settings().snap;
    const tang = g?.kind === "stroke" ? g.tangent : null;
    const girado = blendTangent(
      anchor,
      p,
      tang,
      travelled,
      snap.tangentBlend,
      snap.tangent ? 1 : 0,
    );
    return constrainToAxis(anchor, girado, dir);
  }

  /** Mejora el trazo recien cerrado, si el ajuste lo pide. */
  private refine(stroke: Stroke3D): Stroke3D {
    const s = this.api.settings();
    if (!s.refineOnRelease) return stroke;
    return (
      relaxStroke(stroke, {
        strength: s.refineStrength,
        iterations: 2,
        radius: true,
        ends: false,
      }) ?? stroke
    );
  }

  /**
   * Muestras de un evento, con las coalescidas.
   *
   * El navegador entrega varios eventos entre dos fotogramas cuando el puntero va
   * rapido: usarlos todos es lo que hace que un trazo veloz no salga a saltos.
   */
  private coalescedSamples(e: PointerEvent): Sample3D[] {
    const out: Sample3D[] = [];
    const events = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [e];
    for (const ev of events.length > 0 ? events : [e]) {
      const q = this.worldPoint(ev as PointerEvent);
      if (!q) continue;
      out.push(this.sampleOf(ev as PointerEvent, q));
    }
    return out;
  }

  // --------------------------------------------------------------- relleno

  /**
   * Empieza un contorno para rellenarlo.
   *
   * El camino se acumula aparte de la cinta provisional. La cinta sirve para VER
   * el contorno mientras se dibuja -es lo unico que se puede enseñar, porque la
   * mancha no existe hasta que el gesto cierra-, pero el relleno se construye con
   * el camino crudo, sin decimar ni afilar.
   */
  private beginFill(e: PointerEvent): void {
    const p = this.worldPoint(e);
    if (!p) return;
    const planeNormal = this.planeNormal();
    const brush = this.api.brush();
    const invert =
      brush.invertErase && brush.mode !== "erase" && !brush.asMatter && !brush.asAqua && !brush.asRaster;
    const erasing = invert && brush.mode === "fill";
    this.gesture = {
      kind: "fill",
      planeNormal,
      outline: [p.x, p.y, p.z],
      // Mismo criterio de muestreo que el constructor: medio radio. Un contorno
      // con puntos mas juntos que eso solo engorda la triangulacion.
      minStep: Math.max(0.55, brush.size * 0.25),
      erasing,
    };
    const sample = this.sampleOf(e, p);
    this.tail = sample;
    this.outline.begin(sample, {
      brush: "fill",
      color: this.api.color(),
      layerId: this.api.doc().scene3dTarget().id,
      planeNormal,
    });
    this.dirty = true;
  }

  private pushFill(e: PointerEvent): void {
    const g = this.gesture;
    if (!g || g.kind !== "fill") return;
    const p = this.worldPoint(e);
    if (!p) return;
    const samples = this.coalescedSamples(e);
    if (samples.length > 0) {
      this.tail = samples[samples.length - 1];
      this.outline.push(samples);
    }
    this.appendOutline(g, p.x, p.y, p.z);
    this.dirty = true;
  }

  /**
   * Anade un punto al contorno, con el muestreo minimo.
   *
   * Al llegar al tope se diezma el contorno a la mitad y se dobla la distancia
   * minima: asi un gesto larguisimo se sigue aceptando, con menos detalle, en vez
   * de dejar de crecer o de dispararse en memoria.
   */
  private appendOutline(
    g: { outline: number[]; minStep: number },
    x: number,
    y: number,
    z: number,
  ): void {
    const n = g.outline.length;
    if (n >= 3) {
      const dx = x - g.outline[n - 3];
      const dy = y - g.outline[n - 2];
      const dz = z - g.outline[n - 1];
      if (Math.hypot(dx, dy, dz) < g.minStep) return;
    }
    if (n / 3 >= MAX_OUTLINE_POINTS) {
      const reducido: number[] = [];
      for (let i = 0; i < n / 3; i += 2) {
        reducido.push(g.outline[i * 3], g.outline[i * 3 + 1], g.outline[i * 3 + 2]);
      }
      g.outline = reducido;
      g.minStep *= 2;
    }
    g.outline.push(x, y, z);
  }

  /**
   * Cierra el contorno y lo convierte en mancha.
   *
   * Se descartan los gestos que no encierran area: un tiron no es un contorno, y
   * rellenarlo dejaria una astilla que nadie pidio. Se avisa, en vez de no hacer
   * nada en silencio.
   */
  private closeFill(g: { planeNormal: V3; outline: number[]; erasing: boolean }): void {
    const count = g.outline.length / 3;
    if (count < 3) {
      this.api.status("El relleno necesita un contorno cerrado");
      return;
    }
    const outline = new Float32Array(g.outline);
    if (outlineArea(outline, count, g.planeNormal) < MIN_FILL_AREA) {
      this.api.status("Ese gesto no encierra area: no hay nada que rellenar");
      return;
    }

    // "Usar como borrador" con Relleno: el contorno recorta en vez de crear.
    if (g.erasing) {
      const poly: V3[] = [];
      for (let i = 0; i < count; i++) poly.push(v3(g.outline[i * 3]!, g.outline[i * 3 + 1]!, g.outline[i * 3 + 2]!));
      const history = this.api.history();
      history.begin();
      const changed = this.eraseWithWorldPolygon(poly);
      if (changed) {
        history.commit("Borrar con relleno");
        this.dirty = true;
        this.refreshState();
        this.api.changed();
      } else {
        history.abort();
        this.api.status("El borrado no toco nada");
      }
      return;
    }

    const doc = this.api.doc();
    const fill = makeFill(uid(), outline, count, {
      color: this.api.color(),
      layerId: doc.scene3dTarget().id,
      planeNormal: g.planeNormal,
    });
    const history = this.api.history();
    history.begin();
    doc.addFill3D(fill);
    history.commit("Relleno en el espacio");
    this.dirty = true;
    this.api.changed();
  }

  // ------------------------------------------------- suavizar y arrastrar

  /**
   * Empieza a suavizar.
   *
   * Abre un paso de historial, porque el gesto entero -con sus muchos fotogramas-
   * tiene que deshacerse de una vez.
   */
  private beginEdit(e: PointerEvent): void {
    const p = this.worldPoint(e);
    if (!p) return;
    this.api.history().begin();
    this.gesture = { kind: "smooth" };
    this.smoothAt(p);
  }

  /**
   * Relaja los trazos que toca la punta.
   *
   * Se aplica sobre el estado ACTUAL y no sobre una copia del principio: insistir
   * con el puntero sobre la misma zona suaviza mas, que es como se dosifica un
   * suavizado a mano. La fuerza por fotograma es lo que lo hace controlable.
   */
  private smoothAt(p: V3): void {
    const s = this.api.settings();
    const doc = this.api.doc();
    let touched = 0;
    for (const stroke of doc.strokes3d) {
      if (!doc.layerVisible(stroke.layerId)) continue;
      if (!touches(stroke, p, s.radius)) continue;
      const next = relaxStroke(stroke, {
        strength: s.strength,
        iterations: 1,
        radius: false,
        ends: false,
      });
      if (next && doc.replaceStroke3D(next)) touched++;
    }
    if (touched > 0) {
      this.dirty = true;
      this.api.changed();
    }
  }

  /** Arrastra: estira la forma activa entre donde se apoyo y donde esta ahora. */
  private movePull(e: PointerEvent): void {
    const g = this.gesture;
    if (!g || g.kind !== "pull") return;
    const p = this.worldPoint(e);
    if (!p) return;
    this.tail = this.sampleOf(e, p);
    g.b = this.toPlane2d(p, g.origin, g.u, g.w);
    const contorno = this.pullOutline(g);
    this.outline.cancel();
    this.previewOutline(contorno);
    this.dirty = true;
  }

  // -------------------------------------------------------------- arrastre

  /**
   * Empieza un arrastre: estira una forma geometrica entre donde se apoya el
   * lapiz y donde este el puntero al soltar.
   *
   * Es la mecanica del arrastre del lienzo -la de Alchemy-, y se hace igual: las
   * mismas familias de formas y la misma colocacion. Lo que cambia es el soporte.
   * En 2D la forma es un poligono de tinta; en el espacio es una mancha sobre el
   * plano de dibujo, porque es exactamente eso: una superficie con area.
   */
  private beginPull(e: PointerEvent): void {
    const p = this.worldPoint(e);
    if (!p) return;
    const origin = v3(this.camera.px, this.camera.py, this.camera.pz);
    const u = rightOf(this.camera, v3());
    const w = upOf(this.camera, v3());
    const familia = this.api.pullFamily();
    const shape = familia === "random" ? randomPullShape(this.rng) : pullShape(familia, this.rng);
    const a = this.toPlane2d(p, origin, u, w);
    const brush = this.api.brush();
    const invert =
      brush.invertErase && brush.mode !== "erase" && !brush.asMatter && !brush.asAqua && !brush.asRaster;
    const erasing = invert && brush.mode === "pull";
    this.gesture = { kind: "pull", origin, u, w, a, b: { ...a }, shape, erasing };
    this.tail = this.sampleOf(e, p);
    this.dirty = true;
  }

  /**
   * La forma estirada, en puntos de mundo.
   *
   * `placePullShape` trabaja en dos dimensiones: se le dan el punto de apoyo y el
   * actual ya proyectados sobre el plano, y devuelve el contorno ahi mismo. Subirlo
   * al espacio es deshacer esa proyeccion, que es exacta porque los dos puntos y
   * la forma viven en el plano.
   */
  private pullOutline(g: {
    origin: V3;
    u: V3;
    w: V3;
    a: { x: number; y: number };
    b: { x: number; y: number };
    shape: Polygon;
  }): V3[] {
    const poly = placePullShape(g.shape, g.a.x, g.a.y, g.b.x, g.b.y, 0.5, this.api.brush().size);
    const out: V3[] = [];
    for (const q of poly) out.push(this.fromPlane2d(q.x, q.y, g.origin, g.u, g.w));
    return out;
  }

  /**
   * Cierra el arrastre: la forma estirada pasa a ser una mancha.
   *
   * Se descarta si el recorrido fue tan corto que la forma no llega a tener area,
   * y se avisa: un tiron sin recorrido no dibuja nada, y conviene decirlo en vez
   * de no hacer nada en silencio.
   */
  private closePull(g: {
    origin: V3;
    u: V3;
    w: V3;
    a: { x: number; y: number };
    b: { x: number; y: number };
    shape: Polygon;
    erasing: boolean;
  }): void {
    const puntos = this.pullOutline(g);
    if (puntos.length < 3) {
      this.api.status("Arrastre: el recorrido es demasiado corto");
      return;
    }
    const outline = new Float32Array(puntos.length * 3);
    for (let i = 0; i < puntos.length; i++) {
      outline[i * 3] = puntos[i].x;
      outline[i * 3 + 1] = puntos[i].y;
      outline[i * 3 + 2] = puntos[i].z;
    }
    // La forma vive en el plano de dibujo, asi que su normal es la mirada de la
    // camara: no hace falta deducirla del contorno.
    const planeNormal = this.planeNormal();
    if (outlineArea(outline, puntos.length, planeNormal) < MIN_FILL_AREA) {
      this.api.status("Arrastre: el recorrido no llega a formar una figura");
      return;
    }

    if (g.erasing) {
      const history = this.api.history();
      history.begin();
      const changed = this.eraseWithWorldPolygon(puntos);
      if (changed) {
        history.commit("Borrar con arrastre");
        this.dirty = true;
        this.refreshState();
        this.api.changed();
      } else {
        history.abort();
        this.api.status("El borrado no toco nada");
      }
      return;
    }

    const doc = this.api.doc();
    const fill = makeFill(uid(), outline, puntos.length, {
      color: this.api.color(),
      layerId: doc.scene3dTarget().id,
      planeNormal,
    });
    const history = this.api.history();
    history.begin();
    doc.addFill3D(fill);
    history.commit("Arrastre en el espacio");
    this.dirty = true;
    this.api.changed();
  }

  /** Un punto de mundo, en las dos coordenadas del plano de dibujo. */
  private toPlane2d(p: V3, origin: V3, u: V3, w: V3): { x: number; y: number } {
    const dx = p.x - origin.x;
    const dy = p.y - origin.y;
    const dz = p.z - origin.z;
    return {
      x: dx * u.x + dy * u.y + dz * u.z,
      y: dx * w.x + dy * w.y + dz * w.z,
    };
  }

  /** Y al reves: dos coordenadas del plano, de vuelta al mundo. */
  private fromPlane2d(x: number, y: number, origin: V3, u: V3, w: V3): V3 {
    return v3(
      origin.x + u.x * x + w.x * y,
      origin.y + u.y * x + w.y * y,
      origin.z + u.z * x + w.z * y,
    );
  }

  /**
   * Enseña un contorno con la cinta provisional.
   *
   * Se rehace el constructor entero en cada movimiento en vez de acumular: en un
   * arrastre la forma cambia por completo de un fotograma al siguiente, asi que no
   * hay nada que conservar. En un relleno si se acumula, y de eso se encarga quien
   * lo llama.
   */
  private previewOutline(puntos: readonly V3[]): void {
    if (puntos.length < 2) return;
    const planeNormal = this.planeNormal();
    const muestra = (p: V3, t: number): Sample3D => ({
      x: p.x,
      y: p.y,
      z: p.z,
      pressure: 1,
      tilt: 0,
      azimuth: 0,
      t,
      predicted: false,
    });
    this.outline.begin(muestra(puntos[0], 0), {
      brush: "outline",
      color: this.api.color(),
      layerId: "outline",
      planeNormal,
    });
    const resto: Sample3D[] = [];
    for (let i = 1; i < puntos.length; i++) resto.push(muestra(puntos[i], i * 8));
    this.outline.push(resto, true);
  }

  // -------------------------------------------------------------- objetos

  /**
   * Rayo del mundo que sale por un punto de pantalla. Lo usa el gizmo y el
   * picking de objetos: proyectar el cursor en el espacio.
   */
  private rayAt(e: PointerEvent): Ray {
    const r = this.rect();
    const ndcX = ((e.clientX - r.left) / Math.max(1, r.width)) * 2 - 1;
    const ndcY = -(((e.clientY - r.top) / Math.max(1, r.height)) * 2 - 1);
    const { origin, dir } = screenRay(this.camera, ndcX, ndcY, r.width / Math.max(1, r.height));
    return { origin: { ...origin }, dir: { ...dir } };
  }

  /** Tamano del gizmo en el mundo, para el objeto seleccionado. */
  private gizmoSize(): number {
    return gizmoWorldSize(this.camera.distance);
  }

  /**
   * Empieza un gesto con la herramienta de objetos.
   *
   * Si hay un objeto seleccionado y el cursor agarra un eje de su gizmo, empieza a
   * transformar. Si no, hace picking: selecciona el objeto bajo el cursor, o
   * deselecciona si no hay ninguno. Mover la camara sigue siendo con el boton
   * central o el derecho, asi que aqui solo llega el izquierdo.
   */
  private beginObject(e: PointerEvent): void {
    const ray = this.rayAt(e);
    const doc = this.api.doc();
    const sel = this.api.selectedObject();
    const mode = this.api.settings().gizmo;

    if (sel) {
      const obj = doc.objectById(sel);
      if (obj) {
        const axis = pickAxis(mode, ray, obj.transform.position, this.gizmoSize());
        if (axis) {
          this.api.history().begin();
          this.gesture = { kind: "gizmo", objectId: sel, grab: beginGizmo(mode, axis, obj.transform, ray) };
          return;
        }
      }
    }

    // Sin eje agarrado: picking. El objeto cuya esfera envolvente corta el rayo
    // mas cerca de la camara.
    const hit = this.pickObject(ray);
    if (!hit && e.pointerType === "touch") {
      // En pantalla táctil, arrastrar con 1 dedo en el vacío orbita la cámara 360°
      const r = this.rect();
      this.controls.begin(1, { shift: false, alt: false, space: false, pen: false }, e.clientX - r.left, e.clientY - r.top);
      this.refreshState();
      return;
    }
    this.api.selectObject(hit);
    this.dirty = true;
    this.refreshState();
  }

  /** Inicia arrastre del Gizmo sobre el Origen 3D (solo mueve/rota el pivote; no altera trazos previos). */
  private beginOriginGizmo(e: PointerEvent): void {
    const s = this.api.settings();
    const ray = this.rayAt(e);
    const mode = s.gizmo === "scale" ? "move" : s.gizmo;
    const axis = pickAxis(mode, ray, s.origin.transform.position, this.gizmoSize());
    if (!axis) {
      // Clic fuera de los ejes del gizmo: reubica el Origen 3D en el punto bajo el cursor.
      const p = this.worldPoint(e);
      if (p) {
        const snapped = s.snap.source === "grid";
        const step = Math.max(5, s.snap.gridStep || 50);
        const pos = snapped
          ? { x: Math.round(p.x / step) * step, y: Math.round(p.y / step) * step, z: Math.round(p.z / step) * step }
          : { x: p.x, y: p.y, z: p.z };
        this.api.setOrigin?.({
          transform: {
            position: pos,
            rotation: { ...s.origin.transform.rotation },
            scale: { ...s.origin.transform.scale },
          },
        });
        this.api.status(`Origen 3D en (${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)})`);
        this.dirty = true;
        this.refreshState();
      }
      return;
    }

    const start: import("../scene3d/objects").Transform3D = {
      position: { ...s.origin.transform.position },
      rotation: { ...s.origin.transform.rotation },
      scale: { ...s.origin.transform.scale },
    };
    this.gesture = {
      kind: "origin-gizmo",
      grab: beginGizmo(mode, axis, start, ray),
    };
  }

  /** Mueve o rota el Origen 3D en vivo para orientar los próximos trazos y objetos. */
  private moveOriginGizmo(e: PointerEvent): void {
    const g = this.gesture;
    if (!g || g.kind !== "origin-gizmo") return;
    const next = dragGizmo(g.grab, this.rayAt(e));
    this.api.setOrigin?.({ transform: next });
    this.dirty = true;
    this.refreshState();
  }

  /** Transforma el objeto agarrado siguiendo el cursor. */
  private moveObject(e: PointerEvent): void {
    const g = this.gesture;
    if (!g || g.kind !== "gizmo") return;
    const t = dragGizmo(g.grab, this.rayAt(e));
    this.api.doc().setObjectTransform(g.objectId, t);
    this.dirty = true;
    this.refreshState();
    this.api.changed();
  }

  /** Cierra la transformacion: un solo paso de historial para todo el arrastre. */
  private endObject(g: Gesture & { kind: "gizmo" }): void {
    void g;
    this.api.history().commit("Transformar objeto");
    this.api.changed();
  }

  /**
   * Objeto bajo el cursor, por su esfera envolvente.
   *
   * Barato y suficiente para seleccionar: la esfera que encierra la primitiva a su
   * escala. El que la corte mas cerca de la camara gana. Un picking por triangulo
   * seria mas fino, pero para agarrar un objeto y moverlo la esfera basta y no se
   * nota la diferencia.
   */
  private pickObject(ray: Ray): string | null {
    const doc = this.api.doc();
    let best: string | null = null;
    let bestT = Infinity;
    for (const o of doc.objects3d) {
      if (o.hidden || !doc.layerVisible(o.layerId)) continue;
      const c = o.transform.position;
      const radius = objectRadius(o);
      const t = raySphere(ray, c, radius);
      if (t !== null && t < bestT) {
        bestT = t;
        best = o.id;
      }
    }
    return best;
  }

  /** Inserta una primitiva en la capa del espacio, delante de la camara. */
  insertPrimitive(kind: PrimitiveKind): void {
    const doc = this.api.doc();
    const layer = doc.scene3dTarget();
    const origin = this.api.settings().origin;
    const at = origin.enabled ? { ...origin.transform.position } : v3(this.camera.px, this.camera.py, this.camera.pz);
    const rot = origin.enabled ? { ...origin.transform.rotation } : { x: 0, y: 0, z: 0 };
    const obj = makeObject(kind, uid(), layer.id, {
      transform: {
        position: at,
        rotation: rot,
        scale: { x: 1, y: 1, z: 1 },
      },
    });
    const history = this.api.history();
    history.begin();
    doc.addObject3D(obj);
    history.commit("Insertar objeto");
    this.api.selectObject(obj.id);
    this.dirty = true;
    this.refreshState();
    this.api.changed();
  }

  // ------------------------------------------------------------- borrador

  /**
   * Borra lo que toca el borrador a lo largo del gesto.
   *
   * Se barre el camino entre la posicion anterior y la actual en pasos de medio
   * margen. Sin ese barrido, un gesto rapido deja huecos entre muestra y muestra
   * y el borrador perdona justo lo que se queria quitar.
   */
  /**
   * Borra a lo largo del gesto de la goma, de forma libre.
   *
   * Tanto los trazos como las manchas (relleno y arrastre) se cortan por donde
   * pasa la goma, con su forma -no se llevan enteros-:
   *  - **Trazos**: se parten en los tramos que la goma no toca.
   *  - **Manchas**: se les resta la region de la goma. Morder un borde las recorta,
   *    cruzarlas de lado a lado las parte en dos, y morder el centro les deja un
   *    agujero. Es una resta de poligonos de verdad.
   */
  private eraseAlong(e: PointerEvent): void {
    const g = this.gesture;
    if (!g || g.kind !== "erase") return;
    const r = this.rect();
    const w = Math.max(1, r.width);
    const h = Math.max(1, r.height);
    const to = { x: ((e.clientX - r.left) / w) * 2 - 1, y: -(((e.clientY - r.top) / h) * 2 - 1) };
    const from = this.eraseFrom ?? to;

    // Trazos: se parte lo que la goma cruza entre la posicion anterior y la actual.
    if (this.erasePartialStrokes(from, to)) g.erasing = true;
    // Manchas: se les resta la region barrida por la goma en el mismo tramo.
    if (this.carveFills(from, to)) g.erasing = true;

    this.eraseFrom = to;
    if (g.erasing) {
      this.dirty = true;
      this.refreshState();
      this.api.changed();
    }
  }

  /**
   * Resta a cada mancha la region que la goma barre entre `from` y `to`.
   *
   * Todo ocurre en PANTALLA, que es donde la goma esta definida, y luego se
   * devuelve al plano de la mancha. Por mancha:
   *  1. Se proyectan sus anillos -contorno y agujeros- a pantalla.
   *  2. Se construye la huella de la goma -dos circulos y el rectangulo entre
   *     ellos, unidos- como poligono.
   *  3. Se resta esa huella de la mancha con un recorte de poligonos de verdad.
   *     El resultado puede ser varias piezas, cada una con sus agujeros.
   *  4. Cada pieza se devuelve al plano de la mancha lanzando un rayo por cada
   *     vertice y cortandolo con el plano -asi la perspectiva sale exacta-.
   *
   * Trabaja en coordenadas de pantalla escaladas (`CARVE_SCALE`) porque el recorte
   * de poligonos pierde precision con numeros muy pequenos como los de NDC.
   */
  private carveFills(from: { x: number; y: number }, to: { x: number; y: number }): boolean {
    const r = this.rect();
    const w = Math.max(1, r.width);
    const h = Math.max(1, r.height);
    const aspect = w / h;
    const vp = viewProjection(this.camera, aspect);
    const doc = this.api.doc();
    const eraseRad = (Math.max(ERASE_SLOP, this.api.brush().size * 0.5) / h) * 2;
    const S = 1000; // escala para dar precision al recorte de poligonos
    const eraser = eraserFootprint(from, to, eraseRad, S);

    let changed = false;
    for (const fill of [...doc.fills3d]) {
      if (!doc.layerVisible(fill.layerId)) continue;

      const outer = projectRingScaled(vp, fill.outline, fill.count, S);
      if (!outer) continue; // algun vertice detras de la camara: no se toca
      // Descarte rapido: si la caja del contorno no roza el rastro de la goma.
      if (!bboxNearSegment(outer, from.x * S, from.y * S, to.x * S, to.y * S, eraseRad * S)) {
        continue;
      }

      const subjectRings: number[][][] = [outer];
      let bad = false;
      if (fill.holes) {
        for (const hole of fill.holes) {
          const hr = projectRingScaled(vp, hole, hole.length / 3, S);
          if (!hr) {
            bad = true;
            break;
          }
          subjectRings.push(hr);
        }
      }
      if (bad) continue;

      const before = ringsArea(subjectRings);
      let result: number[][][][];
      try {
        result = polygonClipping.difference(
          [subjectRings] as unknown as Parameters<typeof polygonClipping.difference>[0],
          [eraser] as unknown as Parameters<typeof polygonClipping.difference>[0],
        ) as unknown as number[][][][];
      } catch {
        continue; // un recorte degenerado no debe tumbar el gesto
      }
      const after = ringsAreaMulti(result);
      // Si no se quito area apreciable, la goma no toco de verdad esta mancha.
      if (before - after < Math.abs(before) * 1e-4) continue;

      const plane = this.fillPlane(fill);
      const nuevas: Fill3D[] = [];
      for (const poly of result) {
        const outerData = this.unprojectRing(poly[0], S, plane, aspect);
        if (!outerData || outerData.count < 3) continue;
        const holes: Float32Array[] = [];
        for (let hi = 1; hi < poly.length; hi++) {
          const hd = this.unprojectRing(poly[hi], S, plane, aspect);
          if (hd && hd.count >= 3) holes.push(hd.data);
        }
        nuevas.push(
          makeFill(uid(), outerData.data, outerData.count, {
            color: fill.color,
            layerId: fill.layerId,
            planeNormal: fill.planeNormal,
            holes,
          }),
        );
      }
      doc.replaceFill3DMany(fill.id, nuevas);
      changed = true;
    }
    return changed;
  }

  /** Borra con el contorno de mundo `poly` (cerrado) proyectado a pantalla. */
  private eraseWithWorldPolygon(poly: readonly V3[]): boolean {
    if (poly.length < 3) return false;
    const r = this.rect();
    const w = Math.max(1, r.width);
    const h = Math.max(1, r.height);
    const aspect = w / h;
    const vp = viewProjection(this.camera, aspect);
    const S = 1000;
    const cutter: number[][] = [];
    for (const p of poly) {
      const pr = projectPoint(vp, p.x, p.y, p.z);
      if (pr.w <= 0) return false;
      cutter.push([pr.x * S, pr.y * S]);
    }
    cutter.push([cutter[0]![0]!, cutter[0]![1]!]);
    let changed = false;
    if (this.carveFillsWithPoly(cutter, S, vp, aspect)) changed = true;
    if (this.carveStrokesWithPoly(cutter, S, vp)) changed = true;
    return changed;
  }

  private carveFillsWithPoly(
    cutter: number[][],
    scale: number,
    vp: Float32Array,
    aspect: number,
  ): boolean {
    const doc = this.api.doc();
    const cutterBox = bboxOfRing(cutter);
    let changed = false;
    for (const fill of [...doc.fills3d]) {
      if (!doc.layerVisible(fill.layerId)) continue;
      const outer = projectRingScaled(vp, fill.outline, fill.count, scale);
      if (!outer) continue;
      if (!bboxesOverlap(bboxOfRing(outer), cutterBox)) continue;
      const subjectRings: number[][][] = [outer];
      let bad = false;
      if (fill.holes) for (const hole of fill.holes) {
        const hr = projectRingScaled(vp, hole, hole.length / 3, scale);
        if (!hr) { bad = true; break; }
        subjectRings.push(hr);
      }
      if (bad) continue;
      const before = ringsArea(subjectRings);
      let result: number[][][][];
      try {
        result = polygonClipping.difference(
          [subjectRings] as unknown as Parameters<typeof polygonClipping.difference>[0],
          [[cutter]] as unknown as Parameters<typeof polygonClipping.difference>[0],
        ) as unknown as number[][][][];
      } catch { continue; }
      const after = ringsAreaMulti(result);
      if (before - after < Math.abs(before) * 1e-4) continue;
      const plane = this.fillPlane(fill);
      const nuevas: Fill3D[] = [];
      for (const poly2 of result) {
        const outerData = this.unprojectRing(poly2[0], scale, plane, aspect);
        if (!outerData || outerData.count < 3) continue;
        const holes: Float32Array[] = [];
        for (let hi = 1; hi < poly2.length; hi++) {
          const hd = this.unprojectRing(poly2[hi], scale, plane, aspect);
          if (hd && hd.count >= 3) holes.push(hd.data);
        }
        nuevas.push(makeFill(uid(), outerData.data, outerData.count, { color: fill.color, layerId: fill.layerId, planeNormal: fill.planeNormal, holes }));
      }
      doc.replaceFill3DMany(fill.id, nuevas);
      changed = true;
    }
    return changed;
  }

  private carveStrokesWithPoly(cutter: number[][], scale: number, vp: Float32Array): boolean {
    const tanHalf = Math.tan(this.camera.fovY * 0.5);
    const doc = this.api.doc();
    const cutterBox = bboxOfRing(cutter);
    let changed = false;
    for (const stroke of [...doc.strokes3d]) {
      if (!doc.layerVisible(stroke.layerId)) continue;
      if (stroke.count < 2) continue;
      const c = boundsCenter(stroke.bounds);
      const pc = projectPoint(vp, c.x, c.y, c.z);
      if (pc.w > 0) {
        const scrR = boundsRadius(stroke.bounds) / pc.w / tanHalf * scale;
        const b = {
          minX: pc.x * scale - scrR, minY: pc.y * scale - scrR,
          maxX: pc.x * scale + scrR, maxY: pc.y * scale + scrR,
        };
        if (!bboxesOverlap(b, cutterBox)) continue;
      }
      const built = this.densifyWithPoly(stroke, vp, cutter, scale, tanHalf);
      if (!built.any) continue;
      doc.replaceStroke3DMany(stroke.id, this.runsFromSamples(stroke, built.data, built.flags));
      changed = true;
    }
    return changed;
  }

  private densifyWithPoly(
    stroke: Stroke3D,
    vp: Float32Array,
    cutter: number[][],
    scale: number,
    tanHalf: number,
  ): { data: number[]; flags: boolean[]; any: boolean } {
    const STEP_PX = 5;
    const d = stroke.data;
    const out: number[] = [];
    const flags: boolean[] = [];
    let any = false;
    const isInside = (x: number, y: number, z: number, rad: number): boolean => {
      const p = projectPoint(vp, x, y, z);
      if (p.w <= 0) return false;
      const sx = p.x * scale, sy = p.y * scale, r = (rad / p.w / tanHalf) * scale;
      if (pointInPoly2D(cutter, sx, sy)) return true;
      // Borde engordado al radio: roza el contorno aunque el centro quede fuera.
      for (let i = 0, j = cutter.length - 1; i < cutter.length; j = i++) {
        if (distPointToSegment2D(sx, sy, cutter[j][0]!, cutter[j][1]!, cutter[i][0]!, cutter[i][1]!) <= r) return true;
      }
      return false;
    };
    for (let i = 0; i < stroke.count - 1; i++) {
      const oa = i * POINT_FLOATS, ob = (i + 1) * POINT_FLOATS;
      const pa = projectPoint(vp, d[oa]!, d[oa + 1]!, d[oa + 2]!);
      const pb = projectPoint(vp, d[ob]!, d[ob + 1]!, d[ob + 2]!);
      let subs = 1;
      if (pa.w > 0 && pb.w > 0) {
        const scrPx = Math.hypot(pb.x - pa.x, pb.y - pa.y) * 0.5 * this.rect().height;
        subs = Math.min(256, Math.max(1, Math.ceil(scrPx / STEP_PX)));
      }
      const kStart = i === 0 ? 0 : 1;
      for (let k = kStart; k <= subs; k++) {
        const u = k / subs;
        for (let f = 0; f < POINT_FLOATS; f++) out.push(d[oa + f]! + (d[ob + f]! - d[oa + f]!) * u);
        const base = out.length - POINT_FLOATS;
        const hit = isInside(out[base]!, out[base + 1]!, out[base + 2]!, out[base + RADIUS_OFFSET]!);
        flags.push(hit);
        if (hit) any = true;
      }
    }
    return { data: out, flags, any };
  }

  /** Plano de una mancha: un punto suyo y su normal. */
  private fillPlane(fill: { outline: Float32Array; count: number; planeNormal: V3 | null }): {
    point: V3;
    normal: V3;
  } {
    const point = v3(fill.outline[0]!, fill.outline[1]!, fill.outline[2]!);
    const normal = fill.planeNormal
      ? { ...fill.planeNormal }
      : outlineNormal(fill.outline, fill.count, v3());
    return { point, normal };
  }

  /**
   * Devuelve al mundo un anillo de pantalla escalada, sobre el plano de la mancha.
   *
   * Cada vertice lanza un rayo por su punto de pantalla y se corta con el plano:
   * como la mancha es plana, ese corte es unico y recupera la posicion exacta pese
   * a la perspectiva. Se quita el vertice de cierre que repite el primero.
   */
  private unprojectRing(
    ring: number[][],
    scale: number,
    plane: { point: V3; normal: V3 },
    aspect: number,
  ): { data: Float32Array; count: number } | null {
    const n = ring.length >= 2 && ring[0]![0] === ring[ring.length - 1]![0] && ring[0]![1] === ring[ring.length - 1]![1]
      ? ring.length - 1
      : ring.length;
    if (n < 3) return null;
    const data = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const ndcX = ring[i]![0] / scale;
      const ndcY = ring[i]![1] / scale;
      const ray = screenRay(this.camera, ndcX, ndcY, aspect);
      const hit = rayPlane({ origin: ray.origin, dir: ray.dir }, plane.point, plane.normal);
      if (!hit) return null;
      data[i * 3] = hit.x;
      data[i * 3 + 1] = hit.y;
      data[i * 3 + 2] = hit.z;
    }
    return { data, count: n };
  }

  /**
   * Parte los trazos que la goma cruza entre `from` y `to` (en NDC).
   *
   * El trazo se guarda como pocos puntos de control -una recta son dos o tres-, y
   * la cinta se interpola entre ellos. Por eso NO basta con quitar puntos: la goma
   * caeria entre dos puntos lejanos y no cortaria nada. Se **densifica** el trazo
   * -se recorre cada segmento a pasos finos en pantalla- y se marca cada muestra
   * segun caiga o no en el rastro de la goma (una capsula: el segmento `from`-`to`
   * engordado a su radio). Los tramos de muestras que sobreviven se vuelven trazos
   * nuevos en el sitio del original, insertando el corte justo donde pasa la goma.
   * Asi cortar por el medio deja dos trozos y recortar una punta la acorta.
   */
  private erasePartialStrokes(from: { x: number; y: number }, to: { x: number; y: number }): boolean {
    const r = this.rect();
    const h = Math.max(1, r.height);
    const vp = viewProjection(this.camera, Math.max(1, r.width) / h);
    const doc = this.api.doc();
    // Radio de la goma en NDC: su tamano en pixeles, llevado al espacio -1..1. El
    // minimo de `ERASE_SLOP` evita que una goma fina no agarre nada.
    const eraseRad = (Math.max(ERASE_SLOP, this.api.brush().size * 0.5) / h) * 2;
    const tanHalf = Math.tan(this.camera.fovY * 0.5);

    let changed = false;
    // Copia de la lista: se va a modificar mientras se recorre.
    for (const stroke of [...doc.strokes3d]) {
      if (!doc.layerVisible(stroke.layerId)) continue;
      if (stroke.count < 2) continue;

      // Descarte rapido: si ni la esfera envolvente del trazo roza el rastro de la
      // goma, no se densifica -que es lo caro-. Es lo que deja barato pasar la goma
      // por una escena con muchos trazos.
      const c = boundsCenter(stroke.bounds);
      const pc = projectPoint(vp, c.x, c.y, c.z);
      if (pc.w > 0) {
        const scrR = boundsRadius(stroke.bounds) / pc.w / tanHalf;
        if (distPointToSegment2D(pc.x, pc.y, from.x, from.y, to.x, to.y) > eraseRad + scrR) {
          continue;
        }
      }

      const built = this.densifyWithErase(stroke, vp, from, to, eraseRad, tanHalf);
      if (!built.any) continue;
      doc.replaceStroke3DMany(stroke.id, this.runsFromSamples(stroke, built.data, built.flags));
      changed = true;
    }
    return changed;
  }

  /**
   * Densifica un trazo a pasos finos en pantalla y marca que muestras borra la goma.
   *
   * Devuelve las muestras como floats empaquetados -el mismo formato del trazo- y
   * una bandera por muestra. Interpolar los nueve floats (posicion, normal, radio,
   * presion, tiempo) mantiene el grosor y el perfil del trazo en los trozos que
   * quedan; la normal se rehace luego, asi que su valor interpolado da igual.
   */
  private densifyWithErase(
    stroke: Stroke3D,
    vp: Float32Array,
    from: { x: number; y: number },
    to: { x: number; y: number },
    eraseRad: number,
    tanHalf: number,
  ): { data: number[]; flags: boolean[]; any: boolean } {
    const STEP_PX = 5;
    const d = stroke.data;
    const out: number[] = [];
    const flags: boolean[] = [];
    let any = false;

    const sample = (x: number, y: number, z: number, rad: number): void => {
      const p = projectPoint(vp, x, y, z);
      let erased = false;
      if (p.w > 0) {
        const rNdc = rad / p.w / tanHalf;
        erased = distPointToSegment2D(p.x, p.y, from.x, from.y, to.x, to.y) <= eraseRad + rNdc;
      }
      flags.push(erased);
      if (erased) any = true;
    };

    for (let i = 0; i < stroke.count - 1; i++) {
      const oa = i * POINT_FLOATS;
      const ob = (i + 1) * POINT_FLOATS;
      // Cuantas subdivisiones: por la longitud del segmento en pantalla.
      const pa = projectPoint(vp, d[oa]!, d[oa + 1]!, d[oa + 2]!);
      const pb = projectPoint(vp, d[ob]!, d[ob + 1]!, d[ob + 2]!);
      let subs = 1;
      if (pa.w > 0 && pb.w > 0) {
        const scrPx = Math.hypot(pb.x - pa.x, pb.y - pa.y) * 0.5 * this.rect().height;
        subs = Math.min(256, Math.max(1, Math.ceil(scrPx / STEP_PX)));
      }
      // El primer punto del trazo entra una vez; luego cada segmento aporta sus
      // subdivisiones sin repetir el extremo que comparte con el vecino.
      const kStart = i === 0 ? 0 : 1;
      for (let k = kStart; k <= subs; k++) {
        const u = k / subs;
        for (let f = 0; f < POINT_FLOATS; f++) {
          out.push(d[oa + f]! + (d[ob + f]! - d[oa + f]!) * u);
        }
        const base = out.length - POINT_FLOATS;
        sample(out[base]!, out[base + 1]!, out[base + 2]!, out[base + RADIUS_OFFSET]!);
      }
    }
    return { data: out, flags, any };
  }

  /**
   * Construye los trazos que sobreviven de las muestras densificadas y sus marcas.
   *
   * Cada tramo de muestras seguidas sin borrar, de dos o mas, es un trazo nuevo.
   * Los sueltos se descartan -una muestra no es una cinta-, y si no sobrevive
   * ninguna el trazo desaparece, que es lo correcto cuando la goma lo cubre entero.
   */
  private runsFromSamples(stroke: Stroke3D, flat: readonly number[], flags: readonly boolean[]): Stroke3D[] {
    const runs: Stroke3D[] = [];
    const n = flags.length;
    let start = -1;
    for (let i = 0; i <= n; i++) {
      const alive = i < n && !flags[i];
      if (alive && start < 0) start = i;
      else if (!alive && start >= 0) {
        if (i - start >= 2) runs.push(this.sliceSamples(stroke, flat, start, i));
        start = -1;
      }
    }
    return runs;
  }

  /** Un trazo nuevo con las muestras `[i0, i1)` del buffer densificado. */
  private sliceSamples(stroke: Stroke3D, flat: readonly number[], i0: number, i1: number): Stroke3D {
    const n = i1 - i0;
    const data = new Float32Array(flat.slice(i0 * POINT_FLOATS, i1 * POINT_FLOATS));
    // Los marcos de la cinta se recalculan: el tramo cortado tiene otros extremos.
    computeFrames(data, n, stroke.planeNormal ?? null);
    return {
      id: uid(),
      brush: stroke.brush,
      color: stroke.color,
      layerId: stroke.layerId,
      data,
      count: n,
      bounds: boundsOf(data, n),
      seed: stroke.seed,
      planeNormal: stroke.planeNormal ? { ...stroke.planeNormal } : null,
    };
  }

  /**
   * Id del trazo mas cercano a un punto de pantalla, o `null`.
   *
   * Se prueba el rayo contra las esferas envolventes, no contra la geometria: es
   * lo que hace que acertar cueste lo mismo con mil trazos que con uno, y el
   * margen de `ERASE_SLOP` compensa que la esfera sea mas generosa que la cinta.
   *
   * Las capas ocultas no entran: no se puede borrar lo que no se ve.
   */
  private pickStroke(ndcX: number, ndcY: number): string | null {
    const r = this.rect();
    const h = Math.max(1, r.height);
    // El margen tambien en NDC: asi el area de captura es la misma en pixeles
    // este donde este la camara.
    const slopNdc = (ERASE_SLOP / h) * 2;
    const vp = viewProjection(this.camera, Math.max(1, r.width) / h);
    const doc = this.api.doc();

    let bestId: string | null = null;
    let bestDist = Infinity;
    for (const batch of this.scene.all) {
      if (!doc.layerVisible(batch.layerId)) continue;
      for (const range of batch.ranges) {
        if (!range.active) continue;
        const p = projectPoint(vp, range.cx, range.cy, range.cz);
        if (p.w <= 0) continue;
        // Radio de la esfera en NDC: a profundidad w, el semialto visible es
        // w * tan(fovY/2), y NDC va de -1 a 1.
        const rNdc = range.radius / p.w / Math.tan(this.camera.fovY * 0.5);
        const d = Math.hypot(p.x - ndcX, p.y - ndcY);
        if (d <= rNdc + slopNdc && d < bestDist) {
          bestDist = d;
          bestId = range.strokeId;
        }
      }
    }
    return bestId;
  }

  /**
   * Id de la mancha bajo un punto de pantalla, o `null`.
   *
   * A diferencia del trazo, una mancha es grande y plana: su esfera envolvente
   * borraria de mas -bastaria acercarse-, asi que se proyecta su contorno a
   * pantalla y se hace un test de punto-en-poligono. Solo acierta donde de verdad
   * hay relleno. Entre varias que se solapan, la mas cercana a la camara. Cubre a
   * la vez el relleno y el arrastre: los dos son `Fill3D`.
   */
  private pickFill(ndcX: number, ndcY: number): string | null {
    const r = this.rect();
    const h = Math.max(1, r.height);
    const vp = viewProjection(this.camera, Math.max(1, r.width) / h);
    const doc = this.api.doc();

    let bestId: string | null = null;
    let bestDepth = Infinity;
    for (const f of doc.fills3d) {
      if (!doc.layerVisible(f.layerId)) continue;
      if (f.count < 3 || f.count > MAX_OUTLINE_POINTS) continue;

      // Se proyecta el contorno a NDC. Si algun vertice queda detras de la camara,
      // se omite la mancha: un poligono con puntos invertidos no da un test fiable.
      const xs = this.pickScratchX;
      const ys = this.pickScratchY;
      let behind = false;
      let depthSum = 0;
      for (let i = 0; i < f.count; i++) {
        const o = i * 3;
        const p = projectPoint(vp, f.outline[o]!, f.outline[o + 1]!, f.outline[o + 2]!);
        if (p.w <= 0) {
          behind = true;
          break;
        }
        xs[i] = p.x;
        ys[i] = p.y;
        depthSum += p.w;
      }
      if (behind) continue;

      // Punto en poligono por lanzamiento de rayo: se cuenta cuantas aristas cruza
      // una semirrecta horizontal desde el cursor. Impar = dentro.
      let inside = false;
      for (let i = 0, j = f.count - 1; i < f.count; j = i++) {
        const xi = xs[i]!;
        const yi = ys[i]!;
        const xj = xs[j]!;
        const yj = ys[j]!;
        if ((yi > ndcY) !== (yj > ndcY) && ndcX < ((xj - xi) * (ndcY - yi)) / (yj - yi) + xi) {
          inside = !inside;
        }
      }
      if (!inside) continue;

      const depth = depthSum / f.count;
      if (depth < bestDepth) {
        bestDepth = depth;
        bestId = f.id;
      }
    }
    return bestId;
  }

  /** Borra lo que haya bajo el cursor -trazo o mancha-. Devuelve si borro algo. */
  private eraseAt(e: PointerEvent): boolean {
    const r = this.rect();
    const w = Math.max(1, r.width);
    const h = Math.max(1, r.height);
    const ndcX = ((e.clientX - r.left) / w) * 2 - 1;
    const ndcY = -(((e.clientY - r.top) / h) * 2 - 1);
    const strokeId = this.pickStroke(ndcX, ndcY);
    if (strokeId) {
      this.deleteSpaceItem(() => this.api.doc().removeStroke3D(strokeId), "Borrar en el espacio");
      return true;
    }
    const fillId = this.pickFill(ndcX, ndcY);
    if (fillId) {
      this.deleteSpaceItem(() => this.api.doc().removeFill3D(fillId), "Borrar en el espacio");
      return true;
    }
    return false;
  }

  /** Quita del documento lo que borre `remove`, con su paso por el historial. */
  private deleteSpaceItem(remove: () => boolean, label: string): void {
    const history = this.api.history();
    history.begin();
    remove();
    history.commit(label);
    this.dirty = true;
    this.refreshState();
    this.api.changed();
  }

  /** Punto de mundo del plano de dibujo bajo el puntero. */
  private worldPoint(e: PointerEvent): V3 | null {
    const r = this.rect();
    if (r.width <= 0 || r.height <= 0) return null;
    const ndcX = ((e.clientX - r.left) / r.width) * 2 - 1;
    const ndcY = -(((e.clientY - r.top) / r.height) * 2 - 1);
    const aspect = r.width / Math.max(1, r.height);
    const s = this.api.settings();
    const anchor = s.snap.anchor;

    // Dos ejes independientes deciden donde cae el trazo:
    //  - el PLANO de dibujo da la orientacion de la superficie (hacia la camara,
    //    uno del mundo, o el del ancla);
    //  - la COLOCACION la mueve en profundidad (en el plano, en el origen, en el
    //    ancla, o pegada al trazo que haya debajo).
    const plane = drawPlane(s.drawPlane, this.camera, {
      depth: this.depth,
      anchor,
      origin: s.origin.enabled ? { ...s.origin.transform, axis: s.origin.axis } : null,
    });

    // Modo "Superficie 3D": proyecta el trazo directo sobre la malla del objeto bajo el cursor.
    if (s.placement.mode === "surface") {
      const hit = this.backend.pickSurface(ndcX, ndcY, this.camera);
      if (hit) {
        this.lastSurfaceNormal = hit.normal;
        const off = s.placement.surfaceOffset ?? 0.65;
        return {
          x: hit.point.x + hit.normal.x * off,
          y: hit.point.y + hit.normal.y * off,
          z: hit.point.z + hit.normal.z * off,
        };
      }
      this.lastSurfaceNormal = null;
    }

    // Modo "sobre el trazo": la profundidad sale del trazo que esta debajo del
    // cursor. Si no hay ninguno a tiro, se cae al plano, que es el respaldo
    // razonable: dibujar en el aire a la profundidad de la vista.
    if (s.placement.mode === "stroke") {
      const ray = screenRay(this.camera, ndcX, ndcY, aspect);
      const t = strokeDepthAt(
        this.api.doc().strokes3d,
        ray.origin,
        ray.dir,
        s.placement.radius,
        s.placement.target,
      );
      if (t !== null) return alongRay(ray.origin, ray.dir, t);
      return planePoint(plane, this.camera, ndcX, ndcY, aspect);
    }

    // Los demas modos solo desplazan el plano en profundidad.
    const movido = {
      point: placedPlanePoint(s.placement.mode, plane.point, anchor),
      normal: plane.normal,
    };
    return planePoint(movido, this.camera, ndcX, ndcY, aspect);
  }

  /** Normal del plano de dibujo activo, para que el trazo la guarde. */
  private planeNormal(): V3 {
    const s = this.api.settings();
    if (s.placement.mode === "surface" && this.lastSurfaceNormal) {
      return { ...this.lastSurfaceNormal };
    }
    return planeNormalFor(
      s.drawPlane,
      this.camera,
      s.snap.anchor,
      s.origin.enabled ? { ...s.origin.transform, axis: s.origin.axis } : null,
    );
  }

  private sampleOf(e: PointerEvent, p: V3): Sample3D {
    const tiltX = ((e.tiltX ?? 0) * Math.PI) / 180;
    const tiltY = ((e.tiltY ?? 0) * Math.PI) / 180;
    return {
      x: p.x,
      y: p.y,
      z: p.z,
      // El raton reporta 0.5 constante; -1 marca "no hay presion real" y el
      // constructor la sustituye por la velocidad, igual que en el lienzo 2D.
      pressure: e.pointerType === "mouse" ? -1 : e.pressure,
      tilt: Math.hypot(tiltX, tiltY),
      azimuth: Math.atan2(tiltY, tiltX),
      t: e.timeStamp,
      predicted: false,
    };
  }

  private rect(): DOMRect {
    return this.canvas.getBoundingClientRect();
  }

  /**
   * Avisa a la interfaz de que el estado del visor cambio.
   *
   * El visor ya no tiene HUD propio. Lo que hay que saber -el modo del puntero,
   * cuantos trazos y manchas hay, las llamadas de dibujado y la profundidad del
   * plano- va en la barra de estado, con el resto de la informacion del editor:
   * dos sitios diciendo lo mismo es ruido, y ademas el de abajo tapaba el dibujo.
   */
  private refreshState(): void {
    this.api.refresh();
  }
}

/** Radio del trazo en su punto medio, para pruebas y depuracion. */
export const midRadius = (stroke: Stroke3D): number =>
  radiusAt(stroke.data, Math.floor(stroke.count / 2));
