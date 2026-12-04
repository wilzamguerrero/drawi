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
  randomRoomCode,
  type CollabPeer,
  type CollabStatus,
} from "../collab/client";
import { CollabOverlay } from "../collab/overlay";
import { loadRoomLocal, saveRoomLocal } from "../collab/idb-store";
import { el, setClass } from "./dom";
import { icon } from "./icons";
import { MateriaEdge } from "./fx/materia-edge";
import { MateriaFx, prefersReducedMotion } from "./fx/materia";

const SWATCH_COLORS = ["#60a5fa", "#f472b6", "#34d399", "#fbbf24", "#a78bfa", "#fb7185"];

export class CollabPanel {
  /** Botón compacto para montar en la barra superior. */
  readonly triggerBtn: HTMLButtonElement;
  /** Panel desplegable flotante con borde vivo MateriaEdge. */
  readonly panelEl: HTMLElement;
  /** Capa de partículas MateriaFx (misma animación que IA y Ayuda). */
  readonly fxLayerEl: HTMLElement;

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
  private applyingRemote = false;
  private commitTimer = 0;
  private localDrawing = false;
  private offDirty: (() => void) | null = null;
  private stageDisposers: Array<() => void> = [];

  constructor(private readonly editor: Editor, stage: HTMLElement) {
    this.overlay = new CollabOverlay(editor.camera);
    this.overlay.mount(stage);

    this.client = new CollaborationClient({
      onStatus: (status, detail) => {
        this.syncTrigger();
        this.renderPanel(detail);
        if (status === "connected" || status === "local") {
          this.editor.status(
            status === "connected"
              ? `Sala "${this.client.currentRoom}" conectada (Cloudflare)`
              : `Sala "${this.client.currentRoom}" activa (modo local multi-pestaña)`,
          );
        }
      },
      onPeersChange: (peers) => {
        this.overlay.syncPeers(peers);
        this.syncTrigger();
        if (this.open) this.renderPanel();
      },
      onCursor: (peer) => {
        this.overlay.updateCursor(peer);
      },
      onStrokeBatch: (batch) => {
        this.overlay.appendStrokeBatch(batch);
      },
      onStrokeEnd: (peerId) => {
        this.overlay.endStroke(peerId);
      },
      onRequestSnapshot: () => this.captureSnapshot(),
      onReceiveSnapshot: (json) => this.applyRemoteSnapshot(json),
      onDocCommit: (_peerId, json) => this.applyRemoteSnapshot(json),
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

    // Auto-conexión si la URL trae `?room=<id>`
    const urlRoom = new URLSearchParams(window.location.search).get("room");
    if (urlRoom && urlRoom.trim()) {
      void this.joinRoom(urlRoom.trim());
    }
  }

  private bindStageInput(stage: HTMLElement): void {
    const worldOf = (e: PointerEvent): { x: number; y: number } => {
      const r = stage.getBoundingClientRect();
      return this.editor.camera.screenToWorld(e.clientX - r.left, e.clientY - r.top);
    };

    const onDown = (e: PointerEvent): void => {
      if (!this.client.isActive || e.button !== 0) return;
      if (this.editor.state.mode3d) return;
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

  private captureSnapshot(): string | null {
    try {
      return serializeProject({
        doc: this.editor.doc,
        brush: this.editor.brush,
        camera: this.editor.camera.state,
      });
    } catch {
      return null;
    }
  }

  private applyRemoteSnapshot(json: string): void {
    if (this.applyingRemote) return;
    const project = parseProject(json);
    if (!project) return;
    this.applyingRemote = true;
    try {
      // Aplicamos solo el documento conservando la cámara, pincel y color propios de este artista
      applyProject(this.editor.doc, project);
      this.editor.reload();
      if (this.client.currentRoom) {
        void saveRoomLocal(this.client.currentRoom, json);
      }
    } finally {
      window.setTimeout(() => {
        this.applyingRemote = false;
      }, 40);
    }
  }

  private onLocalDocDirty(): void {
    if (this.applyingRemote || !this.client.isActive) return;
    window.clearTimeout(this.commitTimer);
    this.commitTimer = window.setTimeout(() => {
      if (this.applyingRemote || !this.client.isActive) return;
      const snap = this.captureSnapshot();
      if (!snap) return;
      this.client.broadcastDocCommit(snap);
      if (this.client.currentRoom) {
        void saveRoomLocal(this.client.currentRoom, snap);
      }
    }, 150);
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
      this.applyRemoteSnapshot(saved);
    }

    this.client.connect(clean, getSavedServerUrl());
    this.syncTrigger();
    this.renderPanel();
  }

  private leaveRoom(): void {
    this.client.disconnect();
    this.overlay.clear();
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete("room");
      window.history.replaceState({}, "", url.toString());
    } catch {}
    this.syncTrigger();
    this.renderPanel();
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

    // Perfil (Nombre + Color de cursor)
    const nameInp = el("input", {
      class: "collab-input",
      type: "text",
      placeholder: "Tu nombre",
      value: prof.name,
    });
    nameInp.addEventListener("keydown", (e) => e.stopPropagation());
    nameInp.addEventListener("change", () => this.client.updateProfile({ name: nameInp.value }));

    const swatches = el("div", { class: "collab-swatches" });
    for (const hex of SWATCH_COLORS) {
      const sw = el("button", {
        class: `collab-sw${prof.color === hex ? " is-active" : ""}`,
        type: "button",
        title: hex,
      });
      sw.style.background = hex;
      sw.addEventListener("click", () => {
        this.client.updateProfile({ color: hex });
        this.renderPanel(detail);
      });
      swatches.appendChild(sw);
    }

    this.panelContentEl.appendChild(
      el("div", { class: "collab-sec" }, [
        el("label", { class: "collab-lbl", text: "Tu cursor" }),
        nameInp,
        swatches,
      ]),
    );

    // Estado de sala
    if (active || status === "connecting") {
      const roomCode = this.client.currentRoom;
      const modeText =
        status === "connected"
          ? "En línea · tiempo real"
          : status === "local"
            ? "Modo local (pestañas)"
            : detail || "Conectando…";

      const copyBtn = el("button", {
        class: "collab-primary",
        type: "button",
        text: "Copiar enlace",
      });
      copyBtn.addEventListener("click", () => {
        const url = new URL(window.location.href);
        url.searchParams.set("room", roomCode);
        void navigator.clipboard?.writeText(url.toString());
        this.editor.status("Enlace de sala copiado");
      });

      const leaveBtn = el("button", {
        class: "collab-danger",
        type: "button",
        text: "Salir",
      });
      leaveBtn.addEventListener("click", () => this.leaveRoom());

      const peersWrap = el("div", { class: "collab-peers" });
      const allPeers: Array<{ name: string; color: string; self?: boolean }> = [
        { name: `${prof.name} (tú)`, color: prof.color, self: true },
        ...this.client.peerList.map((p: CollabPeer) => ({ name: p.name, color: p.color })),
      ];
      for (const p of allPeers) {
        const dot = el("span", { class: "collab-peer-dot" });
        dot.style.background = p.color;
        peersWrap.appendChild(
          el("div", { class: "collab-peer-row" }, [dot, el("span", { text: p.name })]),
        );
      }

      this.panelContentEl.appendChild(
        el("div", { class: "collab-sec collab-room-card" }, [
          el("div", { class: "collab-room-top" }, [
            el("span", { class: "collab-room-code", text: `Sala: ${roomCode}` }),
            el("span", { class: "collab-room-mode", text: modeText }),
          ]),
          peersWrap,
          el("div", { class: "collab-btn-row" }, [copyBtn, leaveBtn]),
        ]),
      );
    } else {
      const roomInp = el("input", {
        class: "collab-input",
        type: "text",
        placeholder: "Código de sala (ej. estudio1)",
      });
      roomInp.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter" && roomInp.value.trim()) void this.joinRoom(roomInp.value);
      });

      const joinBtn = el("button", { class: "collab-ghost", type: "button", text: "Unirse" });
      joinBtn.addEventListener("click", () => {
        if (roomInp.value.trim()) void this.joinRoom(roomInp.value);
      });

      const createBtn = el("button", {
        class: "collab-primary",
        type: "button",
        text: "Crear nueva sala",
      });
      createBtn.addEventListener("click", () => void this.joinRoom(randomRoomCode()));

      this.panelContentEl.appendChild(
        el("div", { class: "collab-sec" }, [
          el("label", { class: "collab-lbl", text: "Sala colaborativa" }),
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
    this.offDirty?.();
    for (const d of this.stageDisposers) d();
    this.client.disconnect();
    this.overlay.dispose();
    this.fx.clear();
    this.panelEdge.dispose();
    this.fxLayerEl.remove();
    this.panelEl.remove();
  }
}
