/**
 * Verificación y benchmark A/B del modo de diagnóstico del trazo en navegador real.
 *
 * Sirve `dist/`, abre la app en Puppeteer, activa el panel de diagnóstico de trazo,
 * ejecuta la prueba A/B reproducible (Estabilizador ON vs OFF) con el mismo trazo,
 * lienzo, capas y pincel, y verifica que el panel funcione sin errores.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 4179;
const URL = `http://localhost:${PORT}`;

const waitForServer = async (url, timeoutMs = 45000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return true;
    } catch {
      /* esperando */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
};

const vite = spawn(
  process.platform === "win32" ? "npx.cmd" : "npx",
  ["vite", "preview", "--port", String(PORT), "--strictPort"],
  { cwd: root, stdio: "ignore", shell: process.platform === "win32" },
);

let browser;
try {
  const up = await waitForServer(URL);
  if (!up) throw new Error("vite preview no arrancó a tiempo");

  browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });

  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(URL, { waitUntil: "networkidle0" });
  await page.waitForFunction(() => Boolean(window.__drawiDiag && window.__drawiEditor));

  const report = await page.evaluate(async () => {
    const diag = window.__drawiDiag;
    const editor = window.__drawiEditor;

    // 1. Verifica estado inicial: desactivado por defecto (costo 0)
    const initialEnabled = editor.strokeDiag.enabled;

    // 2. Abre panel en modo rendimiento y ejecuta A/B reproducible (Estab. ON vs OFF)
    diag.openPerf();
    const abVector = await diag.runStabilizerAb({ fast: false });

    // 3. También corre A/B en pincel ráster para comparar impacto con estampado
    editor.setBrush({ asRaster: true });
    const abRaster = await diag.runStabilizerAb({ fast: false });
    editor.setBrush({ asRaster: false });

    // 4. Cierra panel y verifica que la instrumentación vuelve a OFF
    diag.hide();
    const afterHideEnabled = editor.strokeDiag.enabled;

    return {
      initialEnabled,
      afterHideEnabled,
      abVector,
      abRaster,
    };
  });

  const fmtStage = (s, unit = "ms") =>
    s && s.count > 0
      ? `p50=${s.p50.toFixed(unit === "px" ? 1 : 2)} ${unit} | p95=${s.p95.toFixed(unit === "px" ? 1 : 2)} ${unit} (n=${s.count})`
      : "sin datos";

  const printAb = (title, ab) => {
    console.log(`\n=== ${title} ===`);
    const ctx = ab.a.summary.context;
    console.log(
      `Contexto: ${ctx.brushPipeline} | ${ctx.canvasCssW}x${ctx.canvasCssH} css (${ctx.canvasBackingW}x${ctx.canvasBackingH} px, DPR ${ctx.dpr}) | Capas: ${ctx.layerCount} (${ctx.visibleLayerCount} visibles)`,
    );
    console.log(`Motores: Tinta=${ctx.inkEngine} | Materia=${ctx.matterEngine} | Acuarela=${ctx.aquaEngine} | WebGPU=${ctx.webgpuStatus}`);
    console.log(`A: ${ab.a.label}`);
    console.log(`B: ${ab.b.label}`);
    const stages = [
      ["Evento→Handler", "eventDispatch", "ms"],
      ["Suavizado+Pincel", "brushCalc", "ms"],
      ["Espera rAF", "frameWait", "ms"],
      ["CPU Render (interm.)", "renderCpu", "ms"],
      ["Total→Envío (interm.)", "totalToSubmit", "ms"],
      ["Desfase espacial", "spatialLagPx", "px"],
      ["Costo UI panel", "diagUiMs", "ms"],
    ];
    for (const [label, key, unit] of stages) {
      const sa = ab.a.summary[key];
      const sb = ab.b.summary[key];
      const d =
        sa.p50 !== null && sb.p50 !== null
          ? `${sb.p50 - sa.p50 >= 0 ? "+" : ""}${(sb.p50 - sa.p50).toFixed(unit === "px" ? 1 : 2)} ${unit}`
          : "—";
      console.log(`  ${label.padEnd(22)} A: ${fmtStage(sa, unit).padEnd(36)} B: ${fmtStage(sb, unit).padEnd(36)} Δp50: ${d}`);
    }
    console.log(`  GPU (separado)         ${ab.a.summary.gpu.available ? fmtStage(ab.a.summary.gpu) : "no disponible — " + ab.a.summary.gpu.reason}`);
    console.log(
      `  Tareas concurrentes A: hist=${ab.a.summary.bgTasks.history.count}(enTr=${ab.a.summary.bgTasks.history.duringStroke}) min=${ab.a.summary.bgTasks.thumbnails.count} auto=${ab.a.summary.bgTasks.autosave.count}`,
    );
    console.log(
      `  Tareas concurrentes B: hist=${ab.b.summary.bgTasks.history.count}(enTr=${ab.b.summary.bgTasks.history.duringStroke}) min=${ab.b.summary.bgTasks.thumbnails.count} auto=${ab.b.summary.bgTasks.autosave.count}`,
    );
  };

  console.log(`Instrumentación inicial OFF: ${report.initialEnabled === false ? "PASS" : "FAIL"}`);
  console.log(`Instrumentación al cerrar OFF: ${report.afterHideEnabled === false ? "PASS" : "FAIL"}`);
  console.log(`Errores de página: ${errors.length}`);
  if (errors.length > 0) console.error(errors);

  printAb("Tinta vectorial — Estabilizador ON vs OFF", report.abVector);
  printAb("Pincel ráster — Estabilizador ON vs OFF", report.abRaster);

  if (report.initialEnabled !== false || report.afterHideEnabled !== false || errors.length > 0) {
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close();
  vite.kill();
}
