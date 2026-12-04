/**
 * Panel y controlador de trabajo colaborativo en tiempo real (estilo Magma.com).
 *
 * Conecta `CollaborationClient` + `CollabOverlay` + `IndexedDB` con `Editor`:
 * - Client-side prediction (0ms local): el usuario dibuja directo en Drawi sin esperar red.
 * - Batching de trazos en vivo (20ms) + cursores interpolados a 60fps.
 * - Sincronización P2P de snapshots vía Cloudflare Durable Object (o BroadcastChannel local)
 *   preservando la cámara independiente de cada participante.
 */

import type { Editor } from "../app/editor";
import { applyProject, parseProject, serializeProject } from "../io/project";
import {
  CollaborationClient,
  getSavedServerUrl,
  processAvatarFile,
  randomRoomCode,
  type CollabPeer,
  type CollabStatus,
  type LayerPermissionRequest,
} from "../collab/client";
import { CollabOverlay } from "../collab/overlay";
import { loadRoomLocal, saveRoomLocal } from "../collab/idb-store";
import { el, setClass } from "./dom";
import { icon } from "./icons";
import { MateriaEdge } from "./fx/materia-edge";
import { MateriaFx, prefersReducedMotion } from "./fx/materia";

const SWATCH_COLORS = [
  "#60a5fa",
  "#22d3ee",
  "#34d399",
  "#a3e635",
  "#fbbf24",
  "#fb923c",
  "#f87171",
  "#f472b6",
  "#a78bfa",
];

export class CollabPanel {
  /** Botón compacto para montar en la barra superior. */
  readonly triggerBtn: HTMLButtonElement;
  /** Panel desplegable flotante con borde vivo MateriaEdge. */
  readonly panelEl: HTMLElement;
  /** Capa de partículas MateriaFx (misma animación que IA y Ayuda). */
  readonly fxLayerEl: HTMLElement;
  /** Contenedor de notificaciones de permisos justo debajo del botón Live. */
  readonly toastHostEl: HTMLElement;

  private readonly client: CollaborationClient;
  private readonly overlay: CollabOverlay;
  private readonly badgeEl: HTMLElement;
  private readonly dotEl: HTMLElement;
  private readonly panelEdge: MateriaEdge;
  private readonly panelContentEl: HTMLElement;
  private readonly fx: MateriaFx;
  private fxTimer = 0;
  private bloomTimer = 0;
  private revealTimer = 0;

  private open = false;
  private lastStatus: CollabStatus = "disconnected";
  private applyingRemote = false;
  private commitTimer = 0;
  private localDrawing = false;
  /** Capas ajenas sobre las que el dueño nos concedió permiso de edición. */
  private grantedLayers = new Set<string>();
  /** Timers de respaldo para limpiar trazos remotos si no llegase commit. */
  private strokeEndTimers = new Map<string, number>();
  /** Evita spamear el aviso de capa protegida en cada toque consecutivo. */
  private lastLockedPromptAt = 0;
  private offDirty: (() => void) | null = null;
  private stageDisposers: Array<() => void> = [];

  constructor(private readonly editor: Editor, stage: HTMLElement) {
    this.overlay = new CollabOverlay(editor.camera);
    this.overlay.mount(stage);

    this.client = new CollaborationClient({
      onStatus: (status, detail) => {
        const prev = this.lastStatus;
        this.lastStatus = status;
        this.syncTrigger();
        this.renderPanel(detail);
        if (status === "connected" || status === "local") {
          this.applyThemeAccent(this.client.currentProfile.color);
          this.tagOwnedLayers();
          this.enforceLayerLocks();
          this.editor.status(
            status === "connected"
              ? `Sala "${this.client.currentRoom}" conectada`
              : `Sala "${this.client.currentRoom}" activa`,
          );
        } else if (status === "connecting" && (prev === "connected" || prev === "local")) {
          this.showInfoToast(detail || "Conexión perdida · reconectando…", "#f59e0b");
        } else if (status === "disconnected" && (prev === "connected" || prev === "local")) {
          this.applyThemeAccent(null);
        }
      },
      onPeersChange: (peers) => {
        this.overlay.syncPeers(peers);
        this.syncTrigger();
        if (this.open) this.renderPanel();
      },
      onPeerLeft: (peerId) => {
        this.releasePeerLayers(peerId);
      },
      onCursor: (peer) => {
        this.overlay.updateCursor(peer);
      },
      onStrokeBatch: (batch) => {
        const t = this.strokeEndTimers.get(batch.peerId);
        if (t) {
          window.clearTimeout(t);
          this.strokeEndTimers.delete(batch.peerId);
        }
        this.overlay.appendStrokeBatch(batch);
      },
      onStrokeEnd: (peerId) => {
        // NO borramos de inmediato para evitar parpadeo: esperamos a que llegue el
        // commit del documento (onDocCommit) y solo limpiamos tras un respaldo de 900ms.
        const prev = this.strokeEndTimers.get(peerId);
        if (prev) window.clearTimeout(prev);
        const timer = window.setTimeout(() => {
          this.strokeEndTimers.delete(peerId);
          this.overlay.endStroke(peerId);
        }, 900);
        this.strokeEndTimers.set(peerId, timer);
      },
      onRequestSnapshot: () => {
        this.tagOwnedLayers();
        return this.captureSnapshot();
      },
      onReceiveSnapshot: (json) => this.applyRemoteSnapshot(json, null, true),
      onDocCommit: (peerId, json) => this.applyRemoteSnapshot(json, peerId, false),
      onPermissionRequest: (req) => this.showPermissionRequestToast(req),
      onPermissionResponse: (res) => {
        const layer = this.editor.doc.layerById(res.layerId);
        const layerName = layer?.name ?? "la capa";
        if (res.granted) {
          this.grantedLayers.add(res.layerId);
          this.enforceLayerLocks();
          this.editor.touchSpace();
          this.showInfoToast(`${res.ownerName} te permitió editar «${layerName}»`, "#10b981");
          this.editor.status(`Permiso concedido en «${layerName}»`);
        } else {
          this.showInfoToast(`${res.ownerName} rechazó editar «${layerName}»`, "#ef4444");
        }
      },
    });

    // Botón compacto para la barra superior
    this.dotEl = el("span", { class: "collab-dot" });
    this.badgeEl = el("span", { class: "collab-count", text: "Live" });
    this.triggerBtn = el(
      "button",
      {
        class: "btn collab-trigger",
        type: "button",
        title: "Colaboración en tiempo real (estilo Magma)",
      },
      [this.dotEl, this.badgeEl],
    );
    this.triggerBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggle();
    });

    this.fx = new MateriaFx({
      coreSize: 96,
      reach: 78,
      dots: 9,
      gatherMs: 360,
      scatterMs: 300,
      bloomMs: 380,
    });
    this.fxLayerEl = el("div", { class: "collab-fx-layer" }, [this.fx.el]);

    this.panelEl = el("div", { class: "collab-panel" });
    this.panelEl.hidden = true;
    this.panelEdge = new MateriaEdge({
      full: true,
      fill: "#161619",
      radius: 16,
      amplitude: 3.2,
      inset: 6,
      speed: 0.65,
    });
    this.panelContentEl = el("div", { class: "collab-panel-inner" });
    this.panelEl.append(this.panelEdge.el, this.panelContentEl);
    this.panelEl.addEventListener("pointerdown", (e) => e.stopPropagation());

    this.toastHostEl = el("div", { class: "collab-toast-host" });
    this.toastHostEl.addEventListener("pointerdown", (e) => e.stopPropagation());

    window.addEventListener("pointerdown", (e) => {
      if (
        this.open &&
        !this.panelEl.contains(e.target as Node) &&
        !this.triggerBtn.contains(e.target as Node)
      ) {
        this.setOpen(false);
      }
    });

    this.bindStageInput(stage);
    this.offDirty = this.editor.events.on("dirty", () => this.onLocalDocDirty());

    this.syncTrigger();
    this.renderPanel();
  }

  /** Conecta desde el splash de invitación (o externamente) aplicando nombre, color, avatar y tema. */
  joinWithProfile(roomId: string, name?: string, color?: string, avatar?: string): void {
    if (name || color || avatar !== undefined) {
      this.client.updateProfile({
        ...(name ? { name } : {}),
        ...(color ? { color } : {}),
        ...(avatar !== undefined ? { avatar } : {}),
      });
    }
    this.applyThemeAccent(this.client.currentProfile.color);
    void this.joinRoom(roomId);
  }

  /** Tiñe el color de acento global de la UI con tu color de sala (o restaura el azul). */
  private applyThemeAccent(hex: string | null): void {
    const root = document.documentElement;
    if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) {
      root.classList.remove("has-collab-accent");
      root.style.removeProperty("--accent");
      root.style.removeProperty("--accent-soft");
      root.style.removeProperty("--collab-accent");
      root.style.removeProperty("--collab-accent-bg");
      return;
    }
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    root.classList.add("has-collab-accent");
    root.style.setProperty("--accent", hex);
    root.style.setProperty("--accent-soft", `rgba(${r}, ${g}, ${b}, 0.22)`);
    root.style.setProperty("--collab-accent", hex);
    root.style.setProperty("--collab-accent-bg", `rgba(${r}, ${g}, ${b}, 0.34)`);
  }

  private bindStageInput(stage: HTMLElement): void {
    const worldOf = (e: PointerEvent): { x: number; y: number } => {
      const r = stage.getBoundingClientRect();
      return this.editor.camera.screenToWorld(e.clientX - r.left, e.clientY - r.top);
    };

    const onDown = (e: PointerEvent): void => {
      if (!this.client.isActive || e.button !== 0) return;
      if (this.editor.state.mode3d) return;

      // Si la capa activa pertenece a otro participante y está protegida, ofrece pedir permiso
      const activeLayer = this.editor.doc.activeLayer;
      const myId = this.client.currentProfile.id;
      if (
        activeLayer &&
        activeLayer.ownerId &&
        activeLayer.ownerId !== myId &&
        !this.grantedLayers.has(activeLayer.id)
      ) {
        const now = performance.now();
        if (now - this.lastLockedPromptAt > 1800) {
          this.lastLockedPromptAt = now;
          this.showRequestAccessPrompt(
            activeLayer.ownerId,
            activeLayer.ownerName || "Otro artista",
            activeLayer.ownerColor || "#60a5fa",
            activeLayer.id,
            activeLayer.name,
          );
        }
        return;
      }

      this.localDrawing = true;
      const w = worldOf(e);
      const st = this.editor.state;
      const p = e.pressure > 0 ? e.pressure : 0.7;
      this.client.sendCursor(w.x, w.y, true);
      if (st.tool === "brush" && st.brush.mode !== "erase") {
        this.client.pushStrokePoint(w.x, w.y, p, st.color, st.brush.size, st.brush.opacity);
      }
    };

    const onMove = (e: PointerEvent): void => {
      if (!this.client.isActive) return;
      if (this.editor.state.mode3d) return;
      const w = worldOf(e);
      const drawing = this.localDrawing && (e.buttons & 1) !== 0;
      this.client.sendCursor(w.x, w.y, drawing);
      if (drawing) {
        const st = this.editor.state;
        const p = e.pressure > 0 ? e.pressure : 0.7;
        if (st.tool === "brush" && st.brush.mode !== "erase") {
          this.client.pushStrokePoint(w.x, w.y, p, st.color, st.brush.size, st.brush.opacity);
        }
      }
    };

    const onUp = (): void => {
      if (!this.localDrawing) return;
      this.localDrawing = false;
      this.client.endStroke();
      // Envía el commit casi al instante tras soltar para transición 0-parpadeo en el otro usuario
      this.scheduleCommit(16);
    };

    stage.addEventListener("pointerdown", onDown, { passive: true });
    stage.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerup", onUp, { passive: true });
    window.addEventListener("pointercancel", onUp, { passive: true });

    this.stageDisposers.push(
      () => stage.removeEventListener("pointerdown", onDown),
      () => stage.removeEventListener("pointermove", onMove),
      () => window.removeEventListener("pointerup", onUp),
      () => window.removeEventListener("pointercancel", onUp),
    );
  }

  /** Etiqueta cualquier capa nueva (o sin dueño) con el perfil de este participante. */
  private tagOwnedLayers(): void {
    const prof = this.client.currentProfile;
    let changed = false;
    for (const l of this.editor.doc.layers) {
      if (!l.ownerId) {
        l.ownerId = prof.id;
        l.ownerName = prof.name;
        l.ownerColor = prof.color;
        changed = true;
      } else if (l.ownerId === prof.id && (l.ownerName !== prof.name || l.ownerColor !== prof.color)) {
        l.ownerName = prof.name;
        l.ownerColor = prof.color;
        changed = true;
      }
    }
    if (changed) this.editor.touchSpace();
  }

  /** Protege las capas ajenas (locked = true) salvo aquellas con permiso concedido. */
  private enforceLayerLocks(): void {
    const myId = this.client.currentProfile.id;
    for (const l of this.editor.doc.layers) {
      if (l.ownerId && l.ownerId !== myId) {
        l.locked = !this.grantedLayers.has(l.id);
      } else if (l.ownerId === myId && l.locked) {
        // Tus propias capas nunca se quedan bloqueadas por sincronización ajena
        l.locked = false;
      }
    }
  }

  private captureSnapshot(): string | null {
    try {
      // Horneamos acuarela y pincel ráster para que también se sincronicen en vivo
      this.editor.bakeAllAquaLayers();
      this.editor.flattenRasterLayers();
      return serializeProject({
        doc: this.editor.doc,
        brush: this.editor.brush,
        camera: this.editor.camera.state,
      });
    } catch {
      return null;
    }
  }

  private applyRemoteSnapshot(json: string, fromPeerId: string | null, isInitialJoin: boolean): void {
    if (this.applyingRemote) return;
    const project = parseProject(json);
    if (!project) return;
    this.applyingRemote = true;
    let createdOwnLayer = false;
    try {
      // Preservamos la capa activa local y la cámara 3D propia para no mover la vista del artista
      const prevActiveId = this.editor.doc.activeLayerId;
      const hadOwnCam3d = this.editor.doc.scene3dLayers.length > 0;
      const prevCam3d = { ...this.editor.doc.camera3d };

      applyProject(this.editor.doc, project);
      if (hadOwnCam3d) this.editor.doc.camera3d = prevCam3d;
      this.enforceLayerLocks();

      const myId = this.client.currentProfile.id;
      const hasOwnLayer = this.editor.doc.layers.some((l) => l.ownerId === myId);

      // Si acabas de unirte a una sala con capas ajenas y aún no tienes una tuya,
      // creamos automáticamente una capa propia con tu color para que dibujes sin pisar nada.
      if (isInitialJoin && !hasOwnLayer && this.editor.doc.layers.length > 0) {
        const mine = this.editor.doc.addLayer();
        mine.ownerId = myId;
        mine.ownerName = this.client.currentProfile.name;
        mine.ownerColor = this.client.currentProfile.color;
        mine.locked = false;
        this.editor.doc.setActiveLayer(mine.id);
        createdOwnLayer = true;
      } else if (prevActiveId && this.editor.doc.layerById(prevActiveId)) {
        this.editor.doc.setActiveLayer(prevActiveId);
      }

      // Si el snapshot trae contenido 3D, aseguramos que el visor 3D esté montado para pintarlo
      const has3d =
        this.editor.doc.strokes3d.length > 0 ||
        this.editor.doc.fills3d.length > 0 ||
        this.editor.doc.objects3d.length > 0;
      if (has3d) {
        void this.editor.viewport3d;
      }

      this.editor.doc.spaceRevision++;
      this.editor.reload();
      this.editor.touchSpace();

      // Solo limpiamos la vista previa remota DESPUÉS de que el trazo definitivo ya está en pantalla → 0 parpadeo!
      if (fromPeerId) {
        const t = this.strokeEndTimers.get(fromPeerId);
        if (t) {
          window.clearTimeout(t);
          this.strokeEndTimers.delete(fromPeerId);
        }
        this.overlay.endStroke(fromPeerId);
      }

      if (this.client.currentRoom) {
        void saveRoomLocal(this.client.currentRoom, json);
      }
    } finally {
      window.setTimeout(() => {
        this.applyingRemote = false;
        // Ahora que `applyingRemote` es false, difundimos la nueva capa propia al host y demás peers
        if (createdOwnLayer && this.client.isActive) {
          this.scheduleCommit(20);
        }
      }, 30);
    }
  }

  private scheduleCommit(delayMs: number): void {
    if (this.applyingRemote || !this.client.isActive) return;
    window.clearTimeout(this.commitTimer);
    this.commitTimer = window.setTimeout(() => {
      if (this.applyingRemote || !this.client.isActive) return;
      this.tagOwnedLayers();
      const snap = this.captureSnapshot();
      if (!snap) return;
      this.client.broadcastDocCommit(snap);
      if (this.client.currentRoom) {
        void saveRoomLocal(this.client.currentRoom, snap);
      }
    }, delayMs);
  }

  private onLocalDocDirty(): void {
    if (this.applyingRemote || !this.client.isActive) return;
    this.scheduleCommit(65);
  }

  // ------------------------------------------------ notificaciones bajo el botón Live

  private positionToastHost(): void {
    const r = this.triggerBtn.getBoundingClientRect();
    this.toastHostEl.style.top = `${Math.round(r.bottom + 8)}px`;
    this.toastHostEl.style.right = `${Math.max(10, Math.round(window.innerWidth - r.right))}px`;
  }

  private showPermissionRequestToast(req: LayerPermissionRequest): void {
    this.positionToastHost();
    const dot = el("span", { class: "collab-peer-dot" });
    dot.style.background = req.fromColor;

    const toast = el("div", { class: "collab-toast" });
    const allowBtn = el("button", { class: "collab-primary", type: "button", text: "Permitir" });
    const denyBtn = el("button", { class: "collab-ghost", type: "button", text: "Rechazar" });

    const finish = (granted: boolean): void => {
      this.client.respondLayerPermission(req.fromId, req.layerId, granted);
      toast.remove();
      if (granted) this.editor.status(`Permiso concedido a ${req.fromName} en «${req.layerName}»`);
    };
    allowBtn.addEventListener("click", () => finish(true));
    denyBtn.addEventListener("click", () => finish(false));

    toast.append(
      el("div", { class: "collab-toast-msg" }, [
        dot,
        el("span", { text: `${req.fromName} quiere editar tu capa «${req.layerName}»` }),
      ]),
      el("div", { class: "collab-btn-row" }, [allowBtn, denyBtn]),
    );
    this.toastHostEl.appendChild(toast);
    window.setTimeout(() => toast.remove(), 25_000);
  }

  private showRequestAccessPrompt(
    ownerId: string,
    ownerName: string,
    ownerColor: string,
    layerId: string,
    layerName: string,
  ): void {
    this.positionToastHost();
    const dot = el("span", { class: "collab-peer-dot" });
    dot.style.background = ownerColor;

    const toast = el("div", { class: "collab-toast" });
    const askBtn = el("button", { class: "collab-primary", type: "button", text: "Pedir permiso" });
    const closeBtn = el("button", { class: "collab-ghost", type: "button", text: "Cerrar" });

    askBtn.addEventListener("click", () => {
      this.client.requestLayerPermission(ownerId, layerId, layerName);
      toast.remove();
      this.showInfoToast(`Solicitud enviada a ${ownerName}…`, ownerColor);
    });
    closeBtn.addEventListener("click", () => toast.remove());

    toast.append(
      el("div", { class: "collab-toast-msg" }, [
        dot,
        el("span", { text: `«${layerName}» es de ${ownerName}. Pide permiso para editarla.` }),
      ]),
      el("div", { class: "collab-btn-row" }, [askBtn, closeBtn]),
    );
    this.toastHostEl.appendChild(toast);
    window.setTimeout(() => toast.remove(), 9000);
  }

  private showInfoToast(message: string, color: string): void {
    this.positionToastHost();
    const dot = el("span", { class: "collab-peer-dot" });
    dot.style.background = color;
    const toast = el("div", { class: "collab-toast collab-toast-info" }, [
      el("div", { class: "collab-toast-msg" }, [dot, el("span", { text: message })]),
    ]);
    this.toastHostEl.appendChild(toast);
    window.setTimeout(() => toast.remove(), 4500);
  }

  private async joinRoom(roomId: string): Promise<void> {
    const clean = roomId.trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
    if (!clean) return;

    // Actualiza la URL con `?room=<id>` sin recargar la página
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("room", clean);
      window.history.replaceState({}, "", url.toString());
    } catch {}

    // Restaura copia local de IndexedDB si existe y el lienzo actual está vacío
    const saved = await loadRoomLocal(clean);
    if (saved && this.editor.doc.items.length === 0 && this.editor.doc.strokes3d.length === 0) {
      this.applyRemoteSnapshot(saved, null, false);
    }

    this.client.connect(clean, getSavedServerUrl());
    this.syncTrigger();
    this.renderPanel();
  }

  /** Libera (desbloquea y limpia el color colaborativo) de las capas de un peer que salió. */
  private releasePeerLayers(peerId: string): void {
    let releasedName = "";
    let changed = false;
    for (const l of this.editor.doc.layers) {
      if (l.ownerId === peerId) {
        if (!releasedName && l.ownerName) releasedName = l.ownerName;
        delete l.ownerId;
        delete l.ownerName;
        delete l.ownerColor;
        l.locked = false;
        changed = true;
      }
    }
    if (changed) {
      this.editor.reload();
      this.showInfoToast(
        releasedName
          ? `${releasedName} salió · sus capas quedaron libres`
          : "Un participante salió · sus capas quedaron libres",
        "#9ca3af",
      );
    }
  }

  /** Limpia todos los colores y bloqueos colaborativos al desconectarte tú de la sala. */
  private clearAllCollabLayerState(): void {
    let changed = false;
    for (const l of this.editor.doc.layers) {
      if (l.ownerId || l.ownerColor || l.ownerName || l.locked) {
        delete l.ownerId;
        delete l.ownerName;
        delete l.ownerColor;
        l.locked = false;
        changed = true;
      }
    }
    if (changed) this.editor.reload();
  }

  private leaveRoom(): void {
    const room = this.client.currentRoom;
    this.client.disconnect();
    this.overlay.clear();
    this.grantedLayers.clear();
    this.applyThemeAccent(null);
    this.clearAllCollabLayerState();
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete("room");
      window.history.replaceState({}, "", url.toString());
    } catch {}
    this.syncTrigger();
    this.renderPanel();
    this.showInfoToast(room ? `Saliste de la sala «${room}»` : "Sesión colaborativa finalizada", "#9ca3af");
    this.editor.status("Desconectado de la sala colaborativa");
  }

  toggle(): void {
    this.setOpen(!this.open);
  }

  setOpen(on: boolean): void {
    if (on === this.open) return;
    this.open = on;
    setClass(this.triggerBtn, "is-active", on);

    window.clearTimeout(this.fxTimer);
    window.clearTimeout(this.bloomTimer);
    window.clearTimeout(this.revealTimer);

    if (on) {
      this.renderPanel();
      this.panelEl.hidden = false;
      this.panelEl.classList.remove("is-closing", "is-forming", "is-revealed");
      this.panelEl.classList.add("is-open");
      const tr = this.triggerBtn.getBoundingClientRect();
      this.panelEl.style.top = `${Math.round(tr.bottom + 10)}px`;
      this.panelEl.style.right = `${Math.max(10, Math.round(window.innerWidth - tr.right))}px`;
      this.panelEdge.start();

      if (prefersReducedMotion()) {
        this.panelEl.classList.add("is-revealed");
        this.fx.clear();
        return;
      }

      const r = this.panelEl.getBoundingClientRect();
      const cx = r.width > 0 ? r.left + r.width / 2 : window.innerWidth - 170;
      const cy = r.height > 0 ? r.top + r.height / 2 : 180;
      const rw = r.width > 0 ? r.width : 292;
      const rh = r.height > 0 ? r.height : 280;
      this.fx.center(cx, cy);

      this.panelEl.classList.add("is-forming");
      this.fx.gather();

      this.fxTimer = window.setTimeout(() => {
        if (!this.open) return;
        this.fx.bloom(rw, rh, 18);
        this.bloomTimer = window.setTimeout(() => {
          if (!this.open) return;
          this.panelEl.classList.remove("is-forming");
          this.fx.fadeOut();
          this.revealTimer = window.setTimeout(() => {
            if (!this.open) return;
            this.panelEl.classList.add("is-revealed");
          }, 100);
        }, Math.round(this.fx.bloomMs * 0.55));
      }, Math.round(this.fx.gatherMs * 0.6));
    } else {
      this.panelEl.classList.remove("is-forming", "is-revealed");
      this.panelEdge.collapse();

      if (prefersReducedMotion()) {
        this.panelEl.classList.remove("is-open", "is-closing");
        this.panelEl.hidden = true;
        this.fx.clear();
        return;
      }

      const r = this.panelEl.getBoundingClientRect();
      if (r.width > 0) this.fx.center(r.left + r.width / 2, r.top + r.height / 2);
      this.panelEl.classList.add("is-closing");
      this.fx.scatter();

      this.fxTimer = window.setTimeout(() => {
        if (this.open) return;
        this.panelEl.classList.remove("is-open", "is-closing");
        this.panelEl.hidden = true;
        this.fx.clear();
      }, this.fx.scatterMs);
    }
  }

  private syncTrigger(): void {
    const st: CollabStatus = this.client.currentStatus;
    const count = this.client.peerList.length + (this.client.isActive ? 1 : 0);
    setClass(this.dotEl, "is-live", st === "connected");
    setClass(this.dotEl, "is-local", st === "local");
    setClass(this.dotEl, "is-connecting", st === "connecting");
    this.badgeEl.textContent = this.client.isActive ? `Live · ${count}` : "Live";
  }

  private renderPanel(detail?: string): void {
    this.panelContentEl.innerHTML = "";
    const prof = this.client.currentProfile;
    const active = this.client.isActive;
    const status = this.client.currentStatus;

    // Cabecera
    const closeBtn = el("button", {
      class: "collab-xbtn",
      type: "button",
      title: "Cerrar",
      html: icon("close"),
    });
    closeBtn.addEventListener("click", () => this.setOpen(false));
    this.panelContentEl.appendChild(
      el("div", { class: "collab-head" }, [
        el("span", { class: "collab-title", text: "Colaboración en vivo" }),
        closeBtn,
      ]),
    );

    // Perfil minimalista estilo Magma: [Avatar PNG/JPG] + [Nombre] + [Color Picker]
    const avatarBtn = el("button", {
      class: "collab-avatar-btn",
      type: "button",
      title: prof.avatar ? "Cambiar avatar (PNG/JPG)" : "Subir foto de perfil (PNG/JPG)",
    });
    if (prof.avatar) {
      const im = document.createElement("img");
      im.src = prof.avatar;
      im.alt = "";
      avatarBtn.appendChild(im);
    } else {
      avatarBtn.innerHTML = icon("image");
    }
    avatarBtn.addEventListener("click", () => {
      const inp = document.createElement("input");
      inp.type = "file";
      inp.accept = "image/png,image/jpeg,image/webp";
      inp.onchange = () => {
        const f = inp.files?.[0];
        if (!f) return;
        void processAvatarFile(f).then((dataUrl) => {
          if (!dataUrl) return;
          this.client.updateProfile({ avatar: dataUrl });
          this.renderPanel(detail);
        });
      };
      inp.click();
    });

    const nameInp = el("input", {
      class: "collab-input",
      type: "text",
      placeholder: "Tu nombre",
      value: prof.name,
    });
    nameInp.addEventListener("keydown", (e) => e.stopPropagation());
    nameInp.addEventListener("change", () => this.client.updateProfile({ name: nameInp.value }));

    const pickerWrap = el("label", { class: "collab-picker-wrap", title: "Elegir cualquier color" });
    pickerWrap.style.background = prof.color;
    const pickerInp = el("input", { class: "collab-picker-input", type: "color", value: prof.color });
    pickerWrap.appendChild(pickerInp);

    const onColorPick = (hex: string, commit: boolean): void => {
      pickerWrap.style.background = hex;
      this.client.updateProfile({ color: hex });
      if (this.client.isActive) {
        this.applyThemeAccent(hex);
        this.tagOwnedLayers();
        if (commit) this.scheduleCommit(30);
      }
      if (commit) this.renderPanel(detail);
    };
    pickerInp.addEventListener("input", () => onColorPick(pickerInp.value, false));
    pickerInp.addEventListener("change", () => onColorPick(pickerInp.value, true));

    const swatches = el("div", { class: "collab-swatches" });
    for (const hex of SWATCH_COLORS) {
      const sw = el("button", {
        class: `collab-sw${prof.color.toLowerCase() === hex.toLowerCase() ? " is-active" : ""}`,
        type: "button",
        title: hex,
      });
      sw.style.background = hex;
      sw.addEventListener("click", () => onColorPick(hex, true));
      swatches.appendChild(sw);
    }

    this.panelContentEl.appendChild(
      el("div", { class: "collab-sec" }, [
        el("div", { class: "collab-profile-row" }, [avatarBtn, nameInp, pickerWrap]),
        swatches,
      ]),
    );

    // Estado de sala minimalista con iconos
    if (active || status === "connecting") {
      const roomCode = this.client.currentRoom;
      const modeText =
        status === "connected"
          ? "En vivo"
          : status === "local"
            ? "Local"
            : detail || "Conectando…";

      const copyBtn = el("button", {
        class: "collab-ico-btn collab-ico-accent",
        type: "button",
        title: "Copiar enlace de invitación",
        html: icon("duplicate"),
      });
      copyBtn.addEventListener("click", () => {
        const url = new URL(window.location.href);
        url.searchParams.set("room", roomCode);
        void navigator.clipboard?.writeText(url.toString());
        this.showInfoToast("Enlace de sala copiado", prof.color);
        this.editor.status("Enlace de sala copiado");
      });

      const leaveBtn = el("button", {
        class: "collab-ico-btn collab-ico-danger",
        type: "button",
        title: "Salir de la sala",
        html: icon("close"),
      });
      leaveBtn.addEventListener("click", () => this.leaveRoom());

      const peersWrap = el("div", { class: "collab-peers" });
      const allPeers: Array<{ name: string; color: string; avatar: string }> = [
        { name: `${prof.name} (tú)`, color: prof.color, avatar: prof.avatar },
        ...this.client.peerList.map((p: CollabPeer) => ({ name: p.name, color: p.color, avatar: p.avatar })),
      ];
      for (const p of allPeers) {
        const marker = p.avatar
          ? (() => {
              const im = document.createElement("img");
              im.className = "collab-peer-av";
              im.src = p.avatar;
              im.style.borderColor = p.color;
              return im;
            })()
          : (() => {
              const dot = el("span", { class: "collab-peer-dot" });
              dot.style.background = p.color;
              return dot;
            })();
        peersWrap.appendChild(
          el("div", { class: "collab-peer-row" }, [marker, el("span", { text: p.name })]),
        );
      }

      this.panelContentEl.appendChild(
        el("div", { class: "collab-sec collab-room-card" }, [
          el("div", { class: "collab-room-bar" }, [
            el("div", { class: "collab-room-top" }, [
              el("span", { class: "collab-room-code", text: roomCode }),
              el("span", { class: "collab-room-mode", text: modeText }),
            ]),
            el("div", { class: "collab-ico-group" }, [copyBtn, leaveBtn]),
          ]),
          peersWrap,
        ]),
      );
    } else {
      const roomInp = el("input", {
        class: "collab-input",
        type: "text",
        placeholder: "Código de sala…",
      });
      roomInp.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter" && roomInp.value.trim()) void this.joinRoom(roomInp.value);
      });

      const joinBtn = el("button", {
        class: "collab-ico-btn",
        type: "button",
        title: "Unirse a la sala",
        html: icon("play"),
      });
      joinBtn.addEventListener("click", () => {
        if (roomInp.value.trim()) void this.joinRoom(roomInp.value);
      });

      const createBtn = el("button", {
        class: "collab-primary collab-create-btn",
        type: "button",
      }, [
        el("span", { class: "collab-btn-ico", html: icon("plus") }),
        el("span", { text: "Nueva sala" }),
      ]);
      createBtn.addEventListener("click", () => void this.joinRoom(randomRoomCode()));

      this.panelContentEl.appendChild(
        el("div", { class: "collab-sec" }, [
          el("div", { class: "collab-btn-row" }, [roomInp, joinBtn]),
          createBtn,
        ]),
      );
    }
  }

  dispose(): void {
    window.clearTimeout(this.commitTimer);
    window.clearTimeout(this.fxTimer);
    window.clearTimeout(this.bloomTimer);
    window.clearTimeout(this.revealTimer);
    for (const t of this.strokeEndTimers.values()) window.clearTimeout(t);
    this.strokeEndTimers.clear();
    this.offDirty?.();
    for (const d of this.stageDisposers) d();
    this.client.disconnect();
    this.applyThemeAccent(null);
    this.overlay.dispose();
    this.fx.clear();
    this.panelEdge.dispose();
    this.fxLayerEl.remove();
    this.toastHostEl.remove();
    this.panelEl.remove();
  }
}
