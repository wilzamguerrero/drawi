import "./styles.css";
import "./styles-fx.css";
import "./styles-radial-menu.css";
import "./styles-radial-chips.css";
import "./styles-panels.css";
import "./styles-side-dock.css";
import "./styles-command.css";
import "./styles-busy.css";
import "./styles-diagnostics.css";
import "./styles-brush-advanced.css";
import "./styles-ai.css";
import "./styles-collab.css";
import "./styles-pwa.css";
import { App } from "./ui/app";
import { startFavicon } from "./ui/favicon";
import { initPWA } from "./pwa";

import { loadCollabProfile } from "./collab/client";

const root = document.getElementById("app");
if (!root) throw new Error("Falta el contenedor #app");

const app = new App(root);
app.startStatusPolling();

// Favicon animado: la misma materia viva del buscador, latiendo en la pestaña.
startFavicon();

// PWA instalable: registra /sw.js, gestiona updates y banner de instalación.
initPWA();

// Retira el splash de arranque (vive en index.html) ahora que el editor esta montado.
function dismissSplash(): void {
  const splash = document.getElementById("splash");
  if (!splash) return;
  splash.classList.add("is-gone");
  splash.addEventListener("transitionend", () => splash.remove(), { once: true });
  window.setTimeout(() => splash.remove(), 700);
}

const inviteRoom = new URLSearchParams(window.location.search).get("room")?.trim() ?? "";

if (inviteRoom) {
  // Al entrar por enlace de invitación (?room=...), el splash se queda vivo hasta
  // que el invitado elija su nombre y su color de cursor/tema.
  window.setTimeout(() => {
    const splash = document.getElementById("splash");
    if (!splash) {
      app.joinCollabRoom(inviteRoom);
      return;
    }
    const prof = loadCollabProfile();
    let chosenColor = prof.color;

    const card = document.createElement("form");
    card.className = "splash-join-card";

    const roomTag = document.createElement("div");
    roomTag.className = "splash-join-room";
    roomTag.textContent = `Sala · ${inviteRoom}`;

    const row = document.createElement("div");
    row.className = "splash-join-row";

    const nameInp = document.createElement("input");
    nameInp.type = "text";
    nameInp.className = "splash-join-input";
    nameInp.placeholder = "Tu nombre…";
    nameInp.value = prof.name;
    nameInp.maxLength = 28;
    nameInp.required = true;

    const colorWrap = document.createElement("label");
    colorWrap.className = "splash-join-color-wrap";
    colorWrap.title = "Elegir tu color";
    colorWrap.style.background = chosenColor;

    const colorInp = document.createElement("input");
    colorInp.type = "color";
    colorInp.className = "splash-join-color";
    colorInp.value = chosenColor;
    colorWrap.appendChild(colorInp);

    row.append(nameInp, colorWrap);

    const presets = document.createElement("div");
    presets.className = "splash-join-presets";
    const presetColors = ["#60a5fa", "#f472b6", "#34d399", "#fbbf24", "#a78bfa", "#fb7185"];

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "splash-join-btn";
    submitBtn.textContent = "Entrar a la sala";
    submitBtn.style.background = chosenColor;

    const setColor = (hex: string): void => {
      chosenColor = hex;
      colorInp.value = hex;
      colorWrap.style.background = hex;
      submitBtn.style.background = hex;
    };

    colorInp.addEventListener("input", () => setColor(colorInp.value));

    for (const hex of presetColors) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "splash-join-dot";
      b.style.background = hex;
      b.addEventListener("click", () => setColor(hex));
      presets.appendChild(b);
    }

    card.append(roomTag, row, presets, submitBtn);
    card.addEventListener("submit", (e) => {
      e.preventDefault();
      const name = nameInp.value.trim() || prof.name;
      app.joinCollabRoom(inviteRoom, name, chosenColor);
      dismissSplash();
    });

    splash.appendChild(card);
    requestAnimationFrame(() => {
      card.classList.add("is-visible");
      nameInp.focus();
      nameInp.select();
    });
  }, 1550);
} else {
  // Flujo normal: las gotas se funden (~1.7s) y el logo se revela (~0.8s).
  window.setTimeout(dismissSplash, 2800);
}

// Acceso desde la consola para depurar sin exponer nada en produccion.
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).drawi = app;
}
