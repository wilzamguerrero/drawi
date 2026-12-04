import type { Editor } from "../app/editor";
import { el, setClass } from "./dom";
import { icon } from "./icons";
import { MateriaEdge } from "./fx/materia-edge";
import { MateriaFx, prefersReducedMotion } from "./fx/materia";
import { VenomOrb } from "./fx/venom-orb";
import {
  addCustomProvider,
  aiConfig,
  customProvider,
  effectiveKey,
  hasCredential,
  probeServerKeys,
  providerLabel,
  setKey,
  setModel,
  setProvider,
} from "../ai/config";
import {
  BUILTIN_IDS,
  isCustom,
  PROVIDERS,
  type AiModel,
  type BuiltinId,
  type ChatMessage,
} from "../ai/types";
import { cachedCatalog, listModels } from "../ai/models";
import { streamChatDetailed } from "../ai/chat";
import { startAdsKeepAlive } from "../ai/ads";
import {
  startFreePiFlow,
  waitForFreePiToken,
  type FreePiStart,
} from "../ai/freepiDevice";
import {
  buildDrawiSystemPrompt,
  captureCanvasDataUrl,
  executeDrawiActions,
  stripActionBlocks,
  type PaletteResult,
} from "../ai/drawiAgent";

interface UiMessage {
  role: "user" | "assistant";
  text: string;
  applied?: string[];
  palettes?: PaletteResult[];
  hasImage?: boolean;
  error?: boolean;
}

const LAUNCHER_POS_KEY = "drawi.ai.launcher.pos";
const PANEL_POS_KEY = "drawi.ai.panel.pos";

const QUICK_PROMPTS = [
  {
    label: "Analizar dibujo",
    prompt:
      "Observa mi lienzo actual y dame 3 sugerencias concretas de composición, luz o color para mejorarlo.",
  },
  {
    label: "Paleta armónica",
    prompt:
      "Crea una paleta de 6 colores armónica que encaje con mi lienzo actual y aplica el color principal.",
  },
  {
    label: "Pincel acuarela",
    prompt:
      "Configura un pincel de acuarela suave listo para dar veladuras y crea una capa de acuarela.",
  },
  {
    label: "Escena 3D",
    prompt: "Activa el espacio 3D e inserta una esfera de referencia para estudiar iluminación.",
  },
];

export class AiAssistant {
  readonly launcherEl: HTMLElement;
  readonly panelEl: HTMLElement;
  readonly fxLayerEl: HTMLElement;

  private venomOrb: VenomOrb;
  private panelEdge: MateriaEdge;
  private fx: MateriaFx;
  private fxTimer = 0;
  private bloomTimer = 0;
  private revealTimer = 0;
  private statusDot: HTMLElement;

  private open = false;
  private view: "chat" | "settings" = "chat";
  private seeCanvas = true;
  private busy = false;
  private abortCtrl: AbortController | null = null;

  private messages: UiMessage[] = [];
  private history: ChatMessage[] = [];
  private models: AiModel[] = [];
  private loadingModels = false;

  // Device flow state (Free-Pi / GitHub)
  private deviceFlow: FreePiStart | null = null;
  private deviceAbort: AbortController | null = null;
  private deviceStatus = "";

  // DOM refs
  private subtitleEl!: HTMLElement;
  private visionBtn!: HTMLButtonElement;
  private settingsBtn!: HTMLButtonElement;
  private chatViewEl!: HTMLElement;
  private settingsViewEl!: HTMLElement;
  private msgListEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private sendBtn!: HTMLButtonElement;

  private offConfig: () => void;
  private stopAds: () => void;

  constructor(private editor: Editor) {
    // 1. Botón lanzador orgánico flotante: mancha de tinta viva (estilo splash / Venom)
    this.statusDot = el("span", { class: "ai-launcher-dot" });
    this.launcherEl = el(
      "button",
      {
        class: "ai-launcher",
        type: "button",
        title: "Asistente IA de Drawi (arrastra para mover)",
      },
      [this.statusDot],
    );
    this.launcherEl.setAttribute("aria-label", "Abrir Asistente IA");
    this.venomOrb = new VenomOrb(this.launcherEl);
    this.launcherEl.prepend(this.venomOrb.el);
    this.launcherEl.addEventListener("pointerenter", () => this.venomOrb.setState({ hovered: true }));
    this.launcherEl.addEventListener("pointerleave", () => this.venomOrb.setState({ hovered: false }));
    this.restoreLauncherPos();
    this.bindLauncherDrag();

    // 2. Panel flotante de IA (Chat + Configuración en el mismo panel)
    // Mismo negro (#161619) y coreografía de partículas (MateriaFx) que la Ayuda.
    this.fx = new MateriaFx({
      coreSize: 108,
      reach: 86,
      dots: 9,
      gatherMs: 380,
      scatterMs: 320,
      bloomMs: 400,
    });
    this.fxLayerEl = el("div", { class: "ai-fx-layer" }, [this.fx.el]);

    this.panelEl = el("section", { class: "ai-panel" });
    this.panelEl.setAttribute("aria-label", "Asistente IA");
    this.panelEl.hidden = true;
    this.panelEdge = new MateriaEdge({
      full: true,
      fill: "#161619",
      radius: 16,
      amplitude: 3.2,
      inset: 6,
      speed: 0.65,
    });
    this.panelEl.appendChild(this.panelEdge.el);

    const header = this.buildHeader();
    this.chatViewEl = this.buildChatView();
    this.settingsViewEl = el("div", { class: "ai-settings-view" });
    const body = el("div", { class: "ai-panel-body" }, [this.chatViewEl, this.settingsViewEl]);
    this.panelEl.append(header, body);

    this.restorePanelPos();
    this.bindPanelDrag(header);

    // Suscripción a cambios de configuración
    this.offConfig = aiConfig.subscribe(() => {
      this.syncStatus();
      if (this.view === "settings") this.renderSettings();
    });

    // Keep-alive silencioso para Free-Pi (sin publicidad visible en la interfaz)
    this.stopAds = startAdsKeepAlive();
    void probeServerKeys();

    this.syncStatus();
    this.renderMessages();
  }

  private buildHeader(): HTMLElement {
    const title = el("span", { class: "ai-title", text: "Asistente IA" });
    this.subtitleEl = el("span", { class: "ai-subtitle", text: "" });
    const titleWrap = el("div", { class: "ai-title-wrap" }, [
      el("span", { class: "ai-head-ico", html: icon("spark") }),
      el("div", { class: "ai-title-col" }, [title, this.subtitleEl]),
    ]);

    this.visionBtn = el("button", {
      class: "ai-hbtn is-active",
      type: "button",
      title: "Ver lienzo: adjunta captura de tu dibujo para que la IA lo vea",
      html: icon("eye"),
    });
    this.visionBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.seeCanvas = !this.seeCanvas;
      setClass(this.visionBtn, "is-active", this.seeCanvas);
      this.editor.status(this.seeCanvas ? "IA: viendo el lienzo" : "IA: solo texto");
    });

    const clearBtn = el("button", {
      class: "ai-hbtn",
      type: "button",
      title: "Nueva conversación",
      html: icon("plus"),
    });
    clearBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.messages = [];
      this.history = [];
      this.renderMessages();
      if (this.view !== "chat") this.setView("chat");
    });

    this.settingsBtn = el("button", {
      class: "ai-hbtn",
      type: "button",
      title: "Configuración de IA (Free-Pi, OpenAI, Anthropic, APIs, modelos)",
      html: icon("sliders"),
    });
    this.settingsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.setView(this.view === "settings" ? "chat" : "settings");
    });

    const closeBtn = el("button", {
      class: "ai-hbtn",
      type: "button",
      title: "Cerrar panel de IA",
      html: icon("close"),
    });
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.setOpen(false);
    });

    const actions = el("div", { class: "ai-head-actions" }, [
      this.visionBtn,
      clearBtn,
      this.settingsBtn,
      closeBtn,
    ]);
    return el("header", { class: "ai-panel-head" }, [titleWrap, actions]);
  }

  private buildChatView(): HTMLElement {
    this.msgListEl = el("div", { class: "ai-messages" });

    this.inputEl = el("textarea", {
      class: "ai-input",
      placeholder: "Pide una paleta, crítica de tu dibujo, ajuste de pincel o escena 3D…",
    });
    this.inputEl.rows = 2;
    this.inputEl.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void this.handleSend();
      }
    });
    this.inputEl.addEventListener("keyup", (e) => e.stopPropagation());

    this.sendBtn = el("button", {
      class: "ai-send-btn",
      type: "button",
      title: "Enviar mensaje",
      html: icon("arrowUp"),
    });
    this.sendBtn.addEventListener("click", () => {
      if (this.busy) {
        this.abortCtrl?.abort();
      } else {
        void this.handleSend();
      }
    });

    const composer = el("div", { class: "ai-composer" }, [this.inputEl, this.sendBtn]);
    return el("div", { class: "ai-chat-view" }, [this.msgListEl, composer]);
  }

  setOpen(on: boolean): void {
    if (on === this.open) return;
    this.open = on;
    setClass(this.launcherEl, "is-active", on);
    this.venomOrb.setState({ open: on });

    window.clearTimeout(this.fxTimer);
    window.clearTimeout(this.bloomTimer);
    window.clearTimeout(this.revealTimer);

    if (on) {
      this.panelEl.hidden = false;
      this.panelEl.classList.remove("is-closing", "is-forming", "is-revealed");
      this.panelEl.classList.add("is-open");
      this.panelEdge.start();
      this.syncStatus();
      if (this.view === "settings") this.renderSettings();
      void this.ensureModelsLoaded(false);

      if (prefersReducedMotion()) {
        this.panelEl.classList.add("is-revealed");
        this.fx.clear();
        if (this.view === "chat") setTimeout(() => this.inputEl.focus(), 40);
        return;
      }

      // Medir el panel a tamaño real antes de poner .is-forming
      const r = this.panelEl.getBoundingClientRect();
      const cx = r.width > 0 ? r.left + r.width / 2 : window.innerWidth - 200;
      const cy = r.height > 0 ? r.top + r.height / 2 : window.innerHeight - 360;
      const rw = r.width > 0 ? r.width : 356;
      const rh = r.height > 0 ? r.height : 510;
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
            if (this.view === "chat") this.inputEl.focus();
          }, 110);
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

  toggle(): void {
    this.setOpen(!this.open);
  }

  private setView(next: "chat" | "settings"): void {
    this.view = next;
    setClass(this.chatViewEl, "is-hidden", next !== "chat");
    setClass(this.settingsViewEl, "is-open", next === "settings");
    setClass(this.settingsBtn, "is-active", next === "settings");
    if (next === "settings") {
      this.renderSettings();
      void this.ensureModelsLoaded(false);
    } else {
      setTimeout(() => this.inputEl.focus(), 40);
    }
  }

  private syncStatus(): void {
    const cfg = aiConfig.get();
    const ready = hasCredential(cfg.provider);
    const label = providerLabel(cfg.provider);
    const modelShort = cfg.models[cfg.provider]?.split("/").pop() ?? "auto";
    this.subtitleEl.textContent = `${label} · ${modelShort}`;
    setClass(this.statusDot, "is-ready", ready);
    setClass(this.statusDot, "is-busy", this.busy);
    this.venomOrb.setState({ ready, busy: this.busy, open: this.open });
  }

  private async ensureModelsLoaded(force: boolean): Promise<void> {
    const provider = aiConfig.get().provider;
    if (!force) {
      const cached = cachedCatalog(provider);
      if (cached && cached.models.length > 0) {
        this.models = cached.models;
        if (!aiConfig.get().models[provider] && cached.defaultModel) {
          setModel(provider, cached.defaultModel);
        }
        if (this.view === "settings") this.renderSettings();
        return;
      }
    }
    if (!hasCredential(provider) && provider !== "freepi") return;
    this.loadingModels = true;
    if (this.view === "settings") this.renderSettings();
    try {
      const cat = await listModels(provider, { force });
      this.models = cat.models;
      if (!aiConfig.get().models[provider] && cat.defaultModel) {
        setModel(provider, cat.defaultModel);
      }
    } catch {
      // Silencioso; el usuario puede reintentar en configuración
    } finally {
      this.loadingModels = false;
      if (this.view === "settings") this.renderSettings();
    }
  }

  private async handleSend(overridePrompt?: string): Promise<void> {
    const text = (overridePrompt ?? this.inputEl.value).trim();
    if (!text || this.busy) return;

    const cfg = aiConfig.get();
    if (!hasCredential(cfg.provider)) {
      this.messages.push({
        role: "assistant",
        text: "Conecta Free-Pi o añade una clave API en Configuración para comenzar.",
        error: true,
      });
      this.renderMessages();
      this.setView("settings");
      return;
    }

    if (!overridePrompt) this.inputEl.value = "";

    const imageDataUrl = this.seeCanvas ? captureCanvasDataUrl(this.editor) : null;
    this.messages.push({ role: "user", text, hasImage: Boolean(imageDataUrl) });
    const assistantMsg: UiMessage = { role: "assistant", text: "" };
    this.messages.push(assistantMsg);

    const userContent: ChatMessage["content"] = imageDataUrl
      ? [
          { type: "text", text },
          { type: "image_url", image_url: { url: imageDataUrl } },
        ]
      : text;

    const systemMsg: ChatMessage = {
      role: "system",
      content: buildDrawiSystemPrompt(this.editor),
    };
    const requestMessages: ChatMessage[] = [
      systemMsg,
      ...this.history,
      { role: "user", content: userContent },
    ];

    this.busy = true;
    this.sendBtn.innerHTML = icon("close");
    this.sendBtn.title = "Detener respuesta";
    this.syncStatus();
    this.renderMessages();

    const ctrl = new AbortController();
    this.abortCtrl = ctrl;

    try {
      const model = cfg.models[cfg.provider] || undefined;
      let fullText = "";

      const res = await streamChatDetailed({
        provider: cfg.provider,
        model,
        messages: requestMessages,
        signal: ctrl.signal,
        onDelta: (chunk: string) => {
          fullText += chunk;
          assistantMsg.text = stripActionBlocks(fullText);
          this.renderMessages();
        },
      });

      const finalRaw = res.text || fullText;
      const summary = executeDrawiActions(this.editor, finalRaw);
      assistantMsg.text =
        stripActionBlocks(finalRaw) ||
        (summary.applied.length > 0 ? "Listo, aplicado en el lienzo." : "");
      assistantMsg.applied = summary.applied;
      assistantMsg.palettes = summary.palettes;

      this.history = [
        ...this.history,
        { role: "user" as const, content: text },
        { role: "assistant" as const, content: finalRaw },
      ].slice(-16);
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        assistantMsg.text = assistantMsg.text || "(Respuesta detenida)";
      } else {
        assistantMsg.text = err instanceof Error ? err.message : String(err);
        assistantMsg.error = true;
      }
    } finally {
      this.busy = false;
      this.abortCtrl = null;
      this.sendBtn.innerHTML = icon("arrowUp");
      this.sendBtn.title = "Enviar mensaje";
      this.syncStatus();
      this.renderMessages();
    }
  }

  private renderMessages(): void {
    this.msgListEl.innerHTML = "";

    if (this.messages.length === 0) {
      const cfg = aiConfig.get();
      const connected = hasCredential(cfg.provider);
      const hero = el("div", { class: "ai-empty" }, [
        el("div", { class: "ai-empty-ico", html: icon("spark") }),
        el("div", { class: "ai-empty-title", text: "Tu copiloto creativo en Drawi" }),
        el("div", {
          class: "ai-empty-sub",
          text: connected
            ? "Puedo ver tu lienzo 2D/3D, crear paletas de colores, ajustar pinceles y ayudarte con composición e iluminación."
            : "Conecta Free-Pi (gratis) o tu API favorita pulsando el botón de configuración arriba.",
        }),
      ]);

      if (!connected) {
        const cfgBtn = el("button", {
          class: "ai-primary-btn",
          type: "button",
          text: "Conectar IA ahora",
        });
        cfgBtn.addEventListener("click", () => this.setView("settings"));
        hero.appendChild(cfgBtn);
      } else {
        const chips = el("div", { class: "ai-quick-chips" });
        for (const q of QUICK_PROMPTS) {
          const b = el("button", { class: "ai-quick-chip", type: "button", text: q.label });
          b.addEventListener("click", () => void this.handleSend(q.prompt));
          chips.appendChild(b);
        }
        hero.appendChild(chips);
      }
      this.msgListEl.appendChild(hero);
      return;
    }

    for (const m of this.messages) {
      const bubble = el("div", {
        class: `ai-msg ai-msg-${m.role}${m.error ? " is-error" : ""}`,
      });
      if (m.hasImage) {
        bubble.appendChild(el("div", { class: "ai-msg-tag", text: "Lienzo adjunto" }));
      }
      const body = el("div", {
        class: "ai-msg-text",
        text: m.text || (this.busy && m.role === "assistant" ? "Pensando…" : ""),
      });
      bubble.appendChild(body);

      if (m.palettes && m.palettes.length > 0) {
        for (const pal of m.palettes) {
          const wrap = el("div", { class: "ai-palette-card" }, [
            el("div", { class: "ai-palette-name", text: pal.name }),
          ]);
          const row = el("div", { class: "ai-palette-swatches" });
          for (const hex of pal.colors) {
            const sw = el("button", {
              class: "ai-swatch",
              type: "button",
              title: `Usar color ${hex}`,
            });
            sw.style.background = hex;
            sw.addEventListener("click", () => {
              this.editor.setColor(hex);
              this.editor.status(`Color IA: ${hex}`);
            });
            row.appendChild(sw);
          }
          wrap.appendChild(row);
          bubble.appendChild(wrap);
        }
      }

      if (m.applied && m.applied.length > 0) {
        const badges = el("div", { class: "ai-applied-list" });
        for (const a of m.applied) {
          badges.appendChild(el("span", { class: "ai-applied-badge", text: `✓ ${a}` }));
        }
        bubble.appendChild(badges);
      }

      this.msgListEl.appendChild(bubble);
    }

    this.msgListEl.scrollTop = this.msgListEl.scrollHeight;
  }

  private renderSettings(): void {
    const cfg = aiConfig.get();
    const provider = cfg.provider;
    this.settingsViewEl.innerHTML = "";

    const backRow = el("div", { class: "ai-set-top" }, [
      el("span", { class: "ai-set-heading", text: "Configuración de IA" }),
      (() => {
        const b = el("button", { class: "ai-link-btn", type: "button", text: "Volver al chat" });
        b.addEventListener("click", () => this.setView("chat"));
        return b;
      })(),
    ]);
    this.settingsViewEl.appendChild(backRow);

    // 1. Selector de proveedor
    const provGrid = el("div", { class: "ai-prov-grid" });
    for (const id of BUILTIN_IDS) {
      const b = el("button", {
        class: `ai-prov-btn${provider === id ? " is-active" : ""}`,
        type: "button",
      });
      const dot = el("span", { class: `ai-prov-dot${hasCredential(id) ? " is-on" : ""}` });
      b.append(dot, el("span", { text: PROVIDERS[id].label }));
      b.addEventListener("click", () => {
        setProvider(id);
        this.deviceFlow = null;
        this.deviceStatus = "";
        this.models = cachedCatalog(id)?.models ?? [];
        this.renderSettings();
        void this.ensureModelsLoaded(false);
      });
      provGrid.appendChild(b);
    }
    // Custom API
    const firstCustom = cfg.custom[0];
    const customBtn = el("button", {
      class: `ai-prov-btn${isCustom(provider) ? " is-active" : ""}`,
      type: "button",
    });
    customBtn.append(
      el("span", {
        class: `ai-prov-dot${isCustom(provider) && hasCredential(provider) ? " is-on" : ""}`,
      }),
      el("span", { text: "API personalizada" }),
    );
    customBtn.addEventListener("click", () => {
      const id =
        firstCustom?.id ??
        addCustomProvider({
          label: "API personalizada",
          baseUrl: "http://localhost:11434/v1",
          format: "openai",
        });
      setProvider(id);
      this.renderSettings();
    });
    provGrid.appendChild(customBtn);

    this.settingsViewEl.appendChild(
      el("div", { class: "ai-set-section" }, [
        el("label", { class: "ai-set-label", text: "Proveedor" }),
        provGrid,
      ]),
    );

    // 2. Credenciales según proveedor
    const authSec = el("div", { class: "ai-set-section" });
    if (provider === "freepi") {
      const connected = hasCredential("freepi");
      authSec.appendChild(el("label", { class: "ai-set-label", text: "Conexión Free-Pi (GitHub)" }));
      if (connected) {
        const row = el("div", { class: "ai-conn-row" }, [
          el("span", { class: "ai-conn-ok", text: "● Conectado y listo" }),
          (() => {
            const dis = el("button", { class: "ai-ghost-btn", type: "button", text: "Desconectar" });
            dis.addEventListener("click", () => {
              setKey("freepi", "");
              this.renderSettings();
            });
            return dis;
          })(),
        ]);
        authSec.appendChild(row);
      } else if (this.deviceFlow) {
        const codeBox = el("div", { class: "ai-device-box" }, [
          el("div", { class: "ai-device-code", text: this.deviceFlow.userCode }),
          el("div", {
            class: "ai-device-hint",
            text: this.deviceStatus || "Abre GitHub e introduce este código:",
          }),
          el("div", { class: "ai-device-actions" }, [
            (() => {
              const a = el("a", {
                class: "ai-primary-btn",
                text: "Abrir GitHub",
              });
              a.href = this.deviceFlow!.verificationUriComplete || this.deviceFlow!.verificationUri;
              a.target = "_blank";
              a.rel = "noopener";
              return a;
            })(),
            (() => {
              const c = el("button", { class: "ai-ghost-btn", type: "button", text: "Copiar" });
              c.addEventListener("click", () => {
                void navigator.clipboard?.writeText(this.deviceFlow!.userCode);
                this.editor.status("Código copiado");
              });
              return c;
            })(),
          ]),
        ]);
        authSec.appendChild(codeBox);
      } else {
        const btn = el("button", {
          class: "ai-primary-btn",
          type: "button",
          text: "Conectar Free-Pi con GitHub",
        });
        btn.addEventListener("click", () => void this.startFreePiLogin());
        authSec.appendChild(btn);
        if (this.deviceStatus) {
          authSec.appendChild(el("div", { class: "ai-set-hint is-err", text: this.deviceStatus }));
        }
      }
    } else if (isCustom(provider)) {
      const existing = customProvider(provider);
      const urlInp = el("input", {
        class: "ai-set-input",
        type: "url",
        placeholder: "https://api.ejemplo.com/v1",
        value: existing?.baseUrl ?? "http://localhost:11434/v1",
      });
      const keyInp = el("input", {
        class: "ai-set-input",
        type: "password",
        placeholder: "API Key (opcional para Ollama local)",
        value: effectiveKey(provider),
      });
      for (const inp of [urlInp, keyInp]) {
        inp.addEventListener("keydown", (e) => e.stopPropagation());
      }
      const saveBtn = el("button", { class: "ai-primary-btn", type: "button", text: "Guardar API" });
      saveBtn.addEventListener("click", () => {
        const nextUrl = urlInp.value.trim();
        if (nextUrl && existing && nextUrl !== existing.baseUrl) {
          aiConfig.set((cur) => ({
            ...cur,
            custom: cur.custom.map((c) => (c.id === provider ? { ...c, baseUrl: nextUrl } : c)),
          }));
        }
        setKey(provider, keyInp.value.trim());
        void this.ensureModelsLoaded(true);
        this.editor.status("API personalizada guardada");
      });
      authSec.append(
        el("label", { class: "ai-set-label", text: "Endpoint OpenAI / Anthropic compatible" }),
        urlInp,
        keyInp,
        saveBtn,
      );
    } else {
      const pInfo = PROVIDERS[provider as BuiltinId];
      const keyInp = el("input", {
        class: "ai-set-input",
        type: "password",
        placeholder: `Pega tu clave de ${pInfo?.label ?? provider}…`,
        value: effectiveKey(provider),
      });
      keyInp.addEventListener("keydown", (e) => e.stopPropagation());
      const saveBtn = el("button", { class: "ai-primary-btn", type: "button", text: "Guardar clave" });
      saveBtn.addEventListener("click", () => {
        setKey(provider, keyInp.value.trim());
        void this.ensureModelsLoaded(true);
        this.editor.status("Clave API guardada");
      });
      authSec.append(
        el("label", { class: "ai-set-label", text: "Clave API" }),
        el("div", { class: "ai-key-row" }, [keyInp, saveBtn]),
      );
    }
    this.settingsViewEl.appendChild(authSec);

    // 3. Selector de modelo
    const modelSec = el("div", { class: "ai-set-section" });
    const currentModel = cfg.models[provider] ?? "";
    const select = el("select", { class: "ai-set-select" });
    if (this.models.length === 0) {
      const opt = el("option", {
        value: currentModel,
        text: this.loadingModels ? "Cargando modelos…" : currentModel || "Automático (predeterminado)",
      });
      select.appendChild(opt);
    } else {
      for (const m of this.models) {
        const opt = el("option", { value: m.id, text: m.name || m.id });
        if (m.id === currentModel) opt.selected = true;
        select.appendChild(opt);
      }
    }
    select.addEventListener("change", () => {
      setModel(provider, select.value);
      this.syncStatus();
    });

    const refBtn = el("button", {
      class: "ai-ghost-btn",
      type: "button",
      title: "Recargar lista de modelos",
      text: this.loadingModels ? "…" : "Actualizar",
    });
    refBtn.addEventListener("click", () => void this.ensureModelsLoaded(true));

    modelSec.append(
      el("label", { class: "ai-set-label", text: "Modelo" }),
      el("div", { class: "ai-key-row" }, [select, refBtn]),
    );
    this.settingsViewEl.appendChild(modelSec);
  }

  private async startFreePiLogin(): Promise<void> {
    this.deviceAbort?.abort();
    const ctrl = new AbortController();
    this.deviceAbort = ctrl;
    this.deviceStatus = "Iniciando conexión con GitHub…";
    this.renderSettings();

    try {
      const flow = await startFreePiFlow(ctrl.signal);
      this.deviceFlow = flow;
      this.deviceStatus = "Abre GitHub, introduce el código y autoriza…";
      this.renderSettings();

      const res = await waitForFreePiToken(flow, ctrl.signal);
      setKey("freepi", res.token);
      this.deviceFlow = null;
      this.deviceStatus = "";
      this.syncStatus();
      this.renderSettings();
      void this.ensureModelsLoaded(true);
      this.editor.status("Free-Pi conectado correctamente");
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        this.deviceFlow = null;
        this.deviceStatus = err instanceof Error ? err.message : String(err);
        this.renderSettings();
      }
    }
  }

  // ----------------------------------------------------------- drag & pos
  private restoreLauncherPos(): void {
    try {
      const raw = localStorage.getItem(LAUNCHER_POS_KEY);
      if (raw) {
        const p = JSON.parse(raw) as { x: number; y: number };
        if (Number.isFinite(p.x) && Number.isFinite(p.y)) {
          this.launcherEl.style.left = `${Math.max(12, Math.min(window.innerWidth - 64, p.x))}px`;
          this.launcherEl.style.top = `${Math.max(12, Math.min(window.innerHeight - 64, p.y))}px`;
          this.launcherEl.style.right = "auto";
          this.launcherEl.style.bottom = "auto";
          return;
        }
      }
    } catch {
      // default CSS position
    }
  }

  private bindLauncherDrag(): void {
    let dragging = false;
    let moved = false;
    let sx = 0,
      sy = 0,
      ox = 0,
      oy = 0,
      lastX = 0,
      lastY = 0;

    this.launcherEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      dragging = true;
      moved = false;
      const r = this.launcherEl.getBoundingClientRect();
      sx = lastX = e.clientX;
      sy = lastY = e.clientY;
      ox = r.left;
      oy = r.top;
      this.launcherEl.setPointerCapture(e.pointerId);
    });

    this.launcherEl.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;
      if (!moved && Math.hypot(dx, dy) > 6) moved = true;
      if (!moved) return;
      this.venomOrb.nudgeDrag(e.clientX - lastX, e.clientY - lastY);
      lastX = e.clientX;
      lastY = e.clientY;
      const x = Math.max(8, Math.min(window.innerWidth - 60, ox + dx));
      const y = Math.max(8, Math.min(window.innerHeight - 60, oy + dy));
      this.launcherEl.style.left = `${x}px`;
      this.launcherEl.style.top = `${y}px`;
      this.launcherEl.style.right = "auto";
      this.launcherEl.style.bottom = "auto";
    });

    const end = (e: PointerEvent): void => {
      if (!dragging) return;
      dragging = false;
      try {
        this.launcherEl.releasePointerCapture(e.pointerId);
      } catch {}
      if (moved) {
        const r = this.launcherEl.getBoundingClientRect();
        try {
          localStorage.setItem(
            LAUNCHER_POS_KEY,
            JSON.stringify({ x: Math.round(r.left), y: Math.round(r.top) }),
          );
        } catch {}
      } else {
        this.venomOrb.pulse();
        this.toggle();
      }
    };
    this.launcherEl.addEventListener("pointerup", end);
    this.launcherEl.addEventListener("pointercancel", end);
  }

  private restorePanelPos(): void {
    try {
      const raw = localStorage.getItem(PANEL_POS_KEY);
      if (raw) {
        const p = JSON.parse(raw) as { x: number; y: number };
        if (Number.isFinite(p.x) && Number.isFinite(p.y)) {
          this.panelEl.style.left = `${Math.max(12, Math.min(window.innerWidth - 360, p.x))}px`;
          this.panelEl.style.top = `${Math.max(12, Math.min(window.innerHeight - 240, p.y))}px`;
          this.panelEl.style.right = "auto";
          this.panelEl.style.bottom = "auto";
        }
      }
    } catch {
      // default CSS position
    }
  }

  private bindPanelDrag(handle: HTMLElement): void {
    let dragging = false;
    let sx = 0,
      sy = 0,
      ox = 0,
      oy = 0;

    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
      e.stopPropagation();
      dragging = true;
      const r = this.panelEl.getBoundingClientRect();
      sx = e.clientX;
      sy = e.clientY;
      ox = r.left;
      oy = r.top;
      handle.setPointerCapture(e.pointerId);
    });

    handle.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const x = Math.max(8, Math.min(window.innerWidth - 340, ox + (e.clientX - sx)));
      const y = Math.max(8, Math.min(window.innerHeight - 120, oy + (e.clientY - sy)));
      this.panelEl.style.left = `${x}px`;
      this.panelEl.style.top = `${y}px`;
      this.panelEl.style.right = "auto";
      this.panelEl.style.bottom = "auto";
    });

    const end = (e: PointerEvent): void => {
      if (!dragging) return;
      dragging = false;
      try {
        handle.releasePointerCapture(e.pointerId);
      } catch {}
      const r = this.panelEl.getBoundingClientRect();
      try {
        localStorage.setItem(
          PANEL_POS_KEY,
          JSON.stringify({ x: Math.round(r.left), y: Math.round(r.top) }),
        );
      } catch {}
    };
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }

  dispose(): void {
    window.clearTimeout(this.fxTimer);
    window.clearTimeout(this.bloomTimer);
    window.clearTimeout(this.revealTimer);
    this.abortCtrl?.abort();
    this.deviceAbort?.abort();
    this.offConfig();
    this.stopAds();
    this.fx.clear();
    this.venomOrb.dispose();
    this.panelEdge.dispose();
  }
}
