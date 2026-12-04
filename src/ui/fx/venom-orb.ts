/**
 * Mancha de tinta viva (estilo materia del splash / Venom) para el lanzador de IA.
 *
 * Renderiza una sustancia orgánica negra en un `<canvas>` de 112×112 (centrado sobre
 * el botón de 56×56) con filtro SVG gooey para que el núcleo, los zarcillos y las
 * gotas satélite se fundan y estiren con tensión superficial real.
 *
 * Animaciones combinadas:
 *  - Respiración orgánica + contorno líquido multi-armónico.
 *  - Gotas satélite que se desprenden, forman puentes viscosos y se reabsorben.
 *  - Zarcillos autónomos ("curiosidad") que brotan periódicamente en direcciones al azar.
 *  - Atracción magnética hacia el cursor cuando te acercas o haces hover.
 *  - Inercia elástica al arrastrar el botón por la pantalla.
 *  - Agitación rápida + núcleo iridiscente cuando la IA está generando respuesta.
 *  - Estallido líquido de gotitas al hacer clic.
 */

import { prefersReducedMotion } from "./materia";

const TAU = Math.PI * 2;
const CANVAS_SIZE = 116;
const HALF = CANVAS_SIZE / 2;

let venomFilterInjected = false;

function ensureVenomFilter(): void {
  if (venomFilterInjected || typeof document === "undefined") return;
  const holder = document.createElement("div");
  holder.style.cssText = "position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;";
  holder.innerHTML =
    '<svg aria-hidden="true" width="0" height="0"><defs>' +
    '<filter id="venom-ink-goo" color-interpolation-filters="sRGB">' +
    '<feGaussianBlur in="SourceGraphic" stdDeviation="4.4" result="blur"/>' +
    '<feColorMatrix in="blur" type="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 24 -9.5" result="goo"/>' +
    "</filter></defs></svg>";
  document.body.appendChild(holder);
  venomFilterInjected = true;
}

interface Drop {
  angle: number;
  speed: number;
  baseOrbit: number;
  orbitAmp: number;
  orbitFreq: number;
  phase: number;
  radius: number;
  /** Desplazamiento extra temporal (estallido / inercia). */
  burst: number;
  burstVel: number;
}

interface Tendril {
  angle: number;
  age: number;
  life: number;
  maxReach: number;
  thickness: number;
}

export class VenomOrb {
  readonly el: HTMLElement;
  private readonly inkCanvas: HTMLCanvasElement;
  private readonly inkCtx: CanvasRenderingContext2D;

  private raf = 0;
  private lastT = 0;
  private time = Math.random() * 40;

  private hovered = false;
  private busy = false;
  private open = false;

  /** Vector normalizado hacia el cursor cercano (magnético). */
  private pullX = 0;
  private pullY = 0;
  private pullStrength = 0;
  private targetPullX = 0;
  private targetPullY = 0;
  private targetPullStrength = 0;

  /** Inercia elástica al arrastrar el lanzador. */
  private dragLagX = 0;
  private dragLagY = 0;

  private drops: Drop[] = [];
  private tendrils: Tendril[] = [];
  private nextTendrilAt = 1.4;

  private readonly onWindowMove: (e: PointerEvent) => void;

  constructor(private readonly anchorEl: HTMLElement) {
    ensureVenomFilter();

    this.el = document.createElement("div");
    this.el.className = "venom-orb";

    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.inkCanvas = document.createElement("canvas");
    this.inkCanvas.className = "venom-orb-ink";
    this.inkCanvas.width = CANVAS_SIZE * dpr;
    this.inkCanvas.height = CANVAS_SIZE * dpr;
    this.inkCtx = this.inkCanvas.getContext("2d")!;
    this.inkCtx.scale(dpr, dpr);

    this.el.append(this.inkCanvas);

    // 8 gotas satélite con velocidades y órbitas incommensurables
    for (let i = 0; i < 8; i++) {
      this.drops.push({
        angle: (i / 8) * TAU + Math.random() * 0.4,
        speed: (i % 2 === 0 ? 1 : -1) * (0.38 + Math.random() * 0.42),
        baseOrbit: 17 + (i % 3) * 4.5,
        orbitAmp: 5 + Math.random() * 6.5,
        orbitFreq: 0.7 + Math.random() * 0.9,
        phase: Math.random() * TAU,
        radius: 4.2 + (i % 3) * 1.9,
        burst: 0,
        burstVel: 0,
      });
    }

    this.onWindowMove = (e: PointerEvent): void => {
      const r = this.anchorEl.getBoundingClientRect();
      const cx = r.left + r.width * 0.5;
      const cy = r.top + r.height * 0.5;
      const dx = e.clientX - cx;
      const dy = e.clientY - cy;
      const dist = Math.hypot(dx, dy);
      const radius = 125;
      if (dist < radius && dist > 1) {
        this.targetPullX = dx / dist;
        this.targetPullY = dy / dist;
        this.targetPullStrength = Math.pow(1 - dist / radius, 1.35);
      } else {
        this.targetPullStrength = 0;
      }
    };

    window.addEventListener("pointermove", this.onWindowMove, { passive: true });
    this.start();
  }

  setState(opts: { hovered?: boolean; busy?: boolean; open?: boolean; ready?: boolean }): void {
    if (opts.hovered !== undefined) this.hovered = opts.hovered;
    if (opts.busy !== undefined) this.busy = opts.busy;
    if (opts.open !== undefined) this.open = opts.open;
  }

  /** Impulso líquido cuando el usuario arrastra el lanzador. */
  nudgeDrag(dx: number, dy: number): void {
    this.dragLagX = Math.max(-18, Math.min(18, this.dragLagX - dx * 0.55));
    this.dragLagY = Math.max(-18, Math.min(18, this.dragLagY - dy * 0.55));
  }

  /** Estallido orgánico de gotitas y zarcillos al hacer clic. */
  pulse(): void {
    for (const d of this.drops) {
      d.burstVel = 42 + Math.random() * 38;
    }
    for (let i = 0; i < 3; i++) {
      this.spawnTendril(Math.random() * TAU, 36 + Math.random() * 10, 0.75);
    }
  }

  private spawnTendril(angle: number, maxReach = 34, life = 2.1): void {
    if (this.tendrils.length >= 4) return;
    this.tendrils.push({
      angle,
      age: 0,
      life,
      maxReach,
      thickness: 3.2 + Math.random() * 2.2,
    });
  }

  start(): void {
    if (this.raf) return;
    if (prefersReducedMotion()) {
      this.drawFrame(0.016);
      return;
    }
    this.lastT = performance.now();
    const loop = (now: number): void => {
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastT) / 1000));
      this.lastT = now;
      this.drawFrame(dt);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop(): void {
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  }

  private drawFrame(dt: number): void {
    const speedMult = this.busy ? 2.4 : this.hovered ? 1.55 : this.open ? 1.25 : 1.0;
    this.time += dt * speedMult;

    // Suavizado de atracción magnética e inercia de arrastre
    const k = Math.min(1, dt * 8.5);
    this.pullX += (this.targetPullX - this.pullX) * k;
    this.pullY += (this.targetPullY - this.pullY) * k;
    this.pullStrength += (this.targetPullStrength - this.pullStrength) * k;
    this.dragLagX *= Math.pow(0.08, dt);
    this.dragLagY *= Math.pow(0.08, dt);

    // Zarcillos autónomos ("sustancia viva buscando")
    this.nextTendrilAt -= dt * (this.busy ? 2.8 : this.hovered ? 1.6 : 1);
    if (this.nextTendrilAt <= 0) {
      const ang =
        this.pullStrength > 0.25
          ? Math.atan2(this.pullY, this.pullX) + (Math.random() - 0.5) * 0.7
          : Math.random() * TAU;
      this.spawnTendril(
        ang,
        (this.busy ? 38 : 31) + Math.random() * 9,
        this.busy ? 1.05 : 1.9 + Math.random() * 1.1,
      );
      this.nextTendrilAt = this.busy ? 0.55 : 2.6 + Math.random() * 3.0;
    }

    const ctx = this.inkCtx;
    ctx.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);

    const t = this.time;
    const baseR = (this.open ? 22.5 : 21) + Math.sin(t * 1.45) * 1.25;

    // 1. Núcleo líquido deformado (polígono orgánico multi-armónico)
    ctx.fillStyle = "#0b0c10";
    ctx.beginPath();
    const SEG = 36;
    const pullAng = Math.atan2(this.pullY, this.pullX);
    for (let i = 0; i <= SEG; i++) {
      const a = (i / SEG) * TAU;
      let r =
        baseR +
        Math.sin(a * 3 + t * 1.7) * (this.busy ? 2.8 : 1.7) +
        Math.cos(a * 5 - t * 2.3) * (this.busy ? 1.8 : 1.05) +
        Math.sin(a * 2 + t * 0.9) * 1.3;

      // Protuberancia magnética hacia el cursor
      if (this.pullStrength > 0.02) {
        const align = Math.max(0, Math.cos(a - pullAng));
        r += Math.pow(align, 3.5) * this.pullStrength * (this.hovered ? 9.5 : 6.5);
      }

      const x = HALF + Math.cos(a) * r;
      const y = HALF + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();

    // 2. Zarcillos viscosos tipo Venom (se estiran, serpentean y se retraen)
    for (let i = this.tendrils.length - 1; i >= 0; i--) {
      const td = this.tendrils[i]!;
      td.age += dt;
      if (td.age >= td.life) {
        this.tendrils.splice(i, 1);
        continue;
      }
      const p = td.age / td.life;
      // Curva suave: sale rápido, tantea y se retrae elásticamente
      const ext = Math.sin(p * Math.PI);
      const reach = baseR * 0.7 + td.maxReach * Math.pow(ext, 0.85);
      const wiggle = Math.sin(t * 6.5 + i * 2.1) * 0.16 * ext;
      const midA = td.angle + wiggle;
      const tipA = td.angle - wiggle * 1.2;

      const x0 = HALF + Math.cos(td.angle) * (baseR * 0.65);
      const y0 = HALF + Math.sin(td.angle) * (baseR * 0.65);
      const xm = HALF + Math.cos(midA) * (reach * 0.62) + this.dragLagX * 0.35;
      const ym = HALF + Math.sin(midA) * (reach * 0.62) + this.dragLagY * 0.35;
      const x1 = HALF + Math.cos(tipA) * reach + this.dragLagX * 0.6;
      const y1 = HALF + Math.sin(tipA) * reach + this.dragLagY * 0.6;

      ctx.strokeStyle = "#0b0c10";
      ctx.lineWidth = td.thickness * (0.45 + 0.55 * ext);
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.quadraticCurveTo(xm, ym, x1, y1);
      ctx.stroke();

      // Gotita en la punta del zarcillo
      ctx.beginPath();
      ctx.arc(x1, y1, td.thickness * 0.62 * ext + 1.5, 0, TAU);
      ctx.fill();
    }

    // 3. Gotas satélite metaball + inercia elástica
    for (let i = 0; i < this.drops.length; i++) {
      const d = this.drops[i]!;
      d.angle += d.speed * dt * speedMult;

      // Resorte del estallido al clic
      d.burst += d.burstVel * dt;
      d.burstVel -= d.burst * 28 * dt;
      d.burstVel *= Math.pow(0.09, dt);
      if (d.burst < 0) {
        d.burst = 0;
        d.burstVel = 0;
      }

      const wave = Math.sin(t * d.orbitFreq + d.phase);
      let dist = d.baseOrbit + wave * d.orbitAmp + d.burst;
      if (this.busy) dist += 4.5;
      if (this.hovered) dist += 2.5;

      // Sesgo magnético hacia el cursor
      const gx =
        HALF +
        Math.cos(d.angle) * dist +
        this.pullX * this.pullStrength * 6.5 +
        this.dragLagX * (0.55 + (i % 3) * 0.22);
      const gy =
        HALF +
        Math.sin(d.angle) * dist +
        this.pullY * this.pullStrength * 6.5 +
        this.dragLagY * (0.55 + (i % 3) * 0.22);

      const rad = d.radius * (0.82 + 0.22 * Math.sin(t * 2.1 + d.phase));

      // Hilo viscoso si la gota se alejó lo suficiente
      if (dist > baseR + 2) {
        ctx.strokeStyle = "#0b0c10";
        ctx.lineWidth = Math.max(1.8, rad * 0.55);
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(HALF, HALF);
        ctx.lineTo(gx, gy);
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(gx, gy, rad, 0, TAU);
      ctx.fill();
    }
  }

  dispose(): void {
    this.stop();
    window.removeEventListener("pointermove", this.onWindowMove);
  }
}
