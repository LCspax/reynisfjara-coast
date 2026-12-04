import * as THREE from "three";
import { walkBridge, type WalkWorld, type WalkWorldReady } from "./bridge";
import { patchFragment } from "./shaderPatches";
import { Footprints } from "./footprints";
import { Ripples } from "./ripples";
import { WalkController, type StepEvent, type Surface, type WalkState } from "./controller";
import { TERRAIN_FRAGMENT } from "../scene/beach/terrainShader";
import { WATER_FRAGMENT } from "../scene/beach/waterShader";

/**
 * Entry for `walk.html`.
 *
 * It sets up the bridge first and then imports the main app, so the whole
 * render pipeline (volumetric clouds, planar reflection, cascaded sun shadows,
 * the full 105 KB sand/water programs and their warm-up sequence) is shared
 * rather than reimplemented. Everything below is experience-only: input, the
 * four locomotion states, footprints, ripples and a very small HUD.
 */

const snowField = new THREE.Vector4(0, 0, 12.5, 0);
let world: WalkWorld | null = null;
let ready: WalkWorldReady | null = null;
let footprints: Footprints | null = null;
let ripples: Ripples | null = null;
let controller: WalkController | null = null;
let waterTime = 0;
let shoreX = 0;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const intro = $("intro");
const introNote = $("intro-note");
const chip = $("state-chip");
const chipLabel = $("state-label");
const chipSpeed = $("state-speed");
const crosshair = $("crosshair");
const hints = $("hints");
const qualityNote = $("quality-note");
const compileNote = $("compile-note");
const retryBtn = $("retry-detail");
const enterBtn = $<HTMLButtonElement>("enter");

/**
 * The state of the full sand/water programs.
 *
 * The experience opens on the lite stage so it can never be held hostage by a
 * driver that refuses to link a ~105 KB fragment program. This badge tells the
 * walker what they are looking at, and what to do if the link failed.
 */
let detailState: { linked: boolean; pending: boolean; failed: boolean } | null = null;

function setQuality(text: string, tone: "info" | "ok" | "warn") {
  if (!qualityNote) return;
  qualityNote.textContent = text;
  qualityNote.dataset.tone = tone;
  qualityNote.classList.add("visible");
}

/**
 * Mirror the link state into the intro card.
 *
 * While the program is still being linked the walker is told what is going on
 * and the entry button waits - the lite beach behind the card is a fallback,
 * not the experience. After a failure the button stays available so the
 * scene can still be inspected, and a retry is offered.
 */
function applyDetailUi(state: { linked: boolean; pending: boolean; failed: boolean }) {
  if (state.linked) {
    compileNote.textContent = "";
    compileNote.removeAttribute("data-tone");
    retryBtn.hidden = true;
    enterBtn.disabled = false;
    enterBtn.textContent = "点击进入";
    return;
  }
  if (state.pending) {
    compileNote.textContent =
      "正在为你的显卡编译高精度海面（砂面细节 / 雪地 / 涉水波纹）…" +
      "部分显卡首次编译需要 1–3 分钟，期间请勿关闭页面。";
    compileNote.dataset.tone = "info";
    retryBtn.hidden = true;
    enterBtn.disabled = true;
    enterBtn.textContent = "编译中…";
    return;
  }
  compileNote.textContent =
    "高精度海面链接失败：当前显卡 / 驱动无法编译这个程序。" +
    "可用 Chrome 参数 --use-angle=gl 启动，或改用 Edge、更新显卡驱动后重试。";
  compileNote.dataset.tone = "warn";
  retryBtn.hidden = false;
  enterBtn.disabled = false;
  enterBtn.textContent = "进入（简化海面）";
}

walkBridge.onDetail = (state) => {
  detailState = state;
  applyDetailUi(state);
  if (state.linked) {
    setQuality("高精度海面已启用 · 雪地与波纹可用", "ok");
  } else if (state.pending) {
    setQuality("高精度海面仍在编译，当前为简化海面", "info");
  } else {
    setQuality(
      "高精度海面链接失败：当前显卡 / 驱动无法编译该程序，已回退到简化海面。" +
        "可用 Chrome 参数 --use-angle=gl 启动，或改用 Edge / 更新显卡驱动。",
      "warn"
    );
  }
};

retryBtn.addEventListener("click", () => {
  retryBtn.hidden = true;
  compileNote.textContent = "正在重新编译高精度海面…";
  compileNote.dataset.tone = "info";
  enterBtn.disabled = true;
  enterBtn.textContent = "编译中…";
  walkBridge.retryDetail?.();
});

const STATE_LABEL: Record<WalkState, string> = {
  idle: "静立",
  walk: "行走",
  run: "奔跑",
  crouch: "蹲行",
  air: "腾空",
};

function surfaceAt(x: number, z: number): Surface {
  const h = world!.beach.height(x, z);
  if (h < -0.00002) return "water";
  if (snowField.w > 0.5 && h > 0.0003) {
    const dM = Math.hypot(x - snowField.x, z - snowField.y) * 1000;
    if (dM < snowField.z - 2) return "snow";
  }
  return "sand";
}

// ------------------------------------------------------------------ bridge

walkBridge.enabled = true;
walkBridge.fragmentHook = (stage, source) => patchFragment(stage, source);

walkBridge.onWorld = (w) => {
  world = w;
  shoreX = w.beach.shorelineX(0);
  // A reachable snowfield on the upper beach, ~20 m down the shore from spawn.
  // It is a shader-side cover, not a separate mesh, so it keeps the sand's sun,
  // shadow and fog. All four systems read the SAME centre/radius.
  snowField.set(shoreX - 0.024, -0.028, 13.0, 1);
  const mats = [
    w.beach.materials.terrain,
    w.beach.materials.water,
    w.beach.materials.waterFar,
  ];

  // The beach starts on its lightweight placeholder stages. The full sand and
  // water programs - with the snowfield and the wading ripples patched in - are
  // compiled in the background by app.ts (compileBeachDetail) and swapped into
  // these same meshes when the driver reports them ready.
  //
  // Installing the full sources here instead would put the whole page on one
  // unverified program: when the driver cannot link a ~105 KB fragment stage,
  // every later program failed with it and the scene stopped rendering. The
  // lite stage always links, so the walker can always walk; the full stage
  // arrives when the driver is ready.
  //
  // ?full=1 forces the old behaviour (full programs from the first frame) for
  // drivers that are known to link them quickly.
  if (new URLSearchParams(location.search).get("full") === "1") {
    const terrainSrc = patchFragment("terrain", TERRAIN_FRAGMENT);
    const waterSrc = patchFragment("water", WATER_FRAGMENT);
    mats[0].fragmentShader = terrainSrc;
    mats[1].fragmentShader = waterSrc;
    mats[2].fragmentShader = waterSrc;
    for (const m of mats) m.needsUpdate = true;
  }

  ripples = new Ripples(mats);
  ripples.setSnowField(snowField.x, snowField.y, snowField.z);
  footprints = new Footprints(w.beach);
};

walkBridge.update = (dt, _now, time) => {
  waterTime = time;
  if (!controller || !footprints || !ripples || !world) return;
  controller.update(dt, time);
  footprints.update(time);
  const p = controller.position;
  ripples.update(time, {
    x: p.x,
    z: p.z,
    wading: controller.wading,
    grounded: controller.isGrounded,
    speed: controller.speed,
    moving: controller.moving,
  });
  const spread = 2.2 + Math.min(controller.speed, 5) * 1.15 +
    (controller.state === "air" ? 3 : 0) +
    (controller.state === "crouch" ? -1 : 0);
  crosshair.style.setProperty("--spread", `${spread.toFixed(1)}px`);
};

// ------------------------------------------------------------------ intro / input

let hasLocked = false;
let dragging = false;
let lastX = 0;
let lastY = 0;

function start() {
  intro.classList.remove("visible");
  controller?.setEnabled(true);
  const canvas = ready?.renderer.domElement;
  if (canvas) {
    try {
      const result = canvas.requestPointerLock() as unknown as Promise<void> | undefined;
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // Keyboard + drag look still work; the HUD never mentions a failure.
    }
  }
}

function pause() {
  intro.classList.add("visible");
  controller?.setEnabled(false);
}

walkBridge.onReady = (w) => {
  ready = w;
  const { camera, beach, renderer } = w;
  // Freeze the authored late-afternoon light; this is a finished experience,
  // not a sky simulator. A slightly higher internal scale keeps the surf crisp.
  w.clock.rate = 0;
  w.sceneParams.renderScale = 0.85;
  w.resize();

  controller = new WalkController(
    camera,
    beach,
    snowField,
    {
      onStep: (step: StepEvent) => {
        if (step.surface === "water") {
          ripples?.footstep(step.x, step.z, waterTime, step.speed);
        } else {
          footprints?.stamp(step, waterTime);
        }
      },
      onSplash: (x, z, force) => ripples?.splash(x, z, waterTime, force),
      onState: (state, speed, wading) => {
        chipLabel.textContent = STATE_LABEL[state] + (wading ? " · 涉水" : "");
        chipSpeed.textContent = `${speed.toFixed(1)} m/s`;
        chip.dataset.state = state;
        if (speed > 0.3) hints.classList.add("faded");
      },
    },
    -0.06,
    -0.055
  );
  controller.teleport(shoreX - 0.0105, 0.002, -0.06, -0.055);
  controller.pose();

  const canvas = renderer.domElement;
  // A lost GPU context (driver reset, TDR) invalidates every program at once,
  // which is what turns into a wall of shader errors and a black canvas. Say
  // what happened instead of leaving the walker in front of a dead scene.
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    setQuality(
      "显卡上下文丢失（驱动重置或显存不足）。刷新页面即可恢复；" +
        "关闭其他占用显卡的页面、关闭浏览器硬件加速可减少发生。",
      "warn"
    );
  });
  $("enter").addEventListener("click", start);
  intro.addEventListener("click", (e) => {
    if (e.target === intro) start();
  });

  document.addEventListener("pointerlockchange", () => {
    if (document.pointerLockElement === canvas) {
      hasLocked = true;
      intro.classList.remove("visible");
      controller?.setEnabled(true);
    } else if (hasLocked) {
      pause();
    }
  });

  // Drag-to-look fallback for browsers / capture tools that refuse pointer lock.
  canvas.addEventListener("pointerdown", (e) => {
    if (document.pointerLockElement === canvas) return;
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!dragging || !controller?.isEnabled) return;
    controller.look(e.clientX - lastX, e.clientY - lastY);
    lastX = e.clientX;
    lastY = e.clientY;
  });
  const endDrag = (e: PointerEvent) => {
    dragging = false;
    try { canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);

  // Once the loading banner has faded, invite the player in.
  window.setTimeout(() => {
    intro.classList.add("visible");
    document.body.classList.add("walk-ready");
  }, 650);
  window.setTimeout(() => hints.classList.add("faded"), 16000);

  installDebugApi();
};

// ------------------------------------------------------------------ QA hooks
// Small, invisible automation surface. It is not a UI and exposes no tuning
// knobs; it exists so a headless capture can pose the walker and lay a trail.

function stampTrail(count = 16, spacing = 0.00062, ahead = true) {
  if (!controller || !footprints || !world) return;
  const p = controller.position;
  const yaw = controller.heading;
  const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
  const rx = Math.cos(yaw), rz = -Math.sin(yaw);
  const sign = ahead ? 1 : -1;
  for (let i = 0; i < count; i++) {
    const side: -1 | 1 = i % 2 === 0 ? 1 : -1;
    const d = 0.0016 + (count - i) * spacing;
    const x = p.x + fx * d * sign + rx * side * 0.000105;
    const z = p.z + fz * d * sign + rz * side * 0.000105;
    footprints.stamp(
      {
        x, z, yaw, side,
        splay: side * 0.035,
        weight: 0.95,
        speed: 1.45,
        surface: surfaceAt(x, z),
      },
      waterTime - i * 0.2
    );
  }
}

function installDebugApi() {
  const api = {
    start,
    pause,
    teleport(x: number, z: number, yaw = -0.06, pitch = -0.055) {
      controller?.teleport(x, z, yaw, pitch);
      controller?.pose();
    },
    look(dx: number, dy: number) {
      controller?.look(dx, dy);
    },
    key(code: string, down: boolean) {
      window.dispatchEvent(
        new KeyboardEvent(down ? "keydown" : "keyup", { code, bubbles: true })
      );
    },
    stampTrail,
    ripple(x: number, z: number, strength = 1, delay = 0) {
      ripples?.emit(x, z, waterTime + delay, strength);
    },
    splash(x: number, z: number, force = 1, delay = 0) {
      ripples?.splash(x, z, waterTime + delay, force);
    },
    rippleDebug(on: boolean) {
      ripples?.setDebug(on);
    },
    /** QA only: pretend the link reported a given state, to check the UI. */
    setDetail(state: { linked: boolean; pending: boolean; failed: boolean }) {
      walkBridge.onDetail?.(state);
    },
    verify() {
      const m = world!.beach.materials;
      return {
        terrainPatched: m.terrain.fragmentShader.includes("uSnowField"),
        waterPatched: m.water.fragmentShader.includes("uRippleCount"),
        snowUniform: (m.terrain.uniforms.uSnowField?.value as THREE.Vector4)?.toArray(),
        rippleCount: m.water.uniforms.uRippleCount?.value,
        rippleTime: m.water.uniforms.uRippleTime?.value,
        rippleDebug: m.water.uniforms.uRippleDebug?.value,
        rippleSources: (m.water.uniforms.uRipples?.value as THREE.Vector4[])
          .slice(0, 6)
          .map((v) => v.toArray()),
        waterTime,
      };
    },
    info() {
      return {
        shore: shoreX,
        snow: { x: snowField.x, z: snowField.y, radiusM: snowField.z },
        position: controller?.position,
        heading: controller?.heading,
        state: controller?.state,
        speed: controller?.speed,
        wading: controller?.wading,
        grounded: controller?.isGrounded,
        enabled: controller?.isEnabled,
        waterTime,
        detail: detailState,
      };
    },
  };
  (window as unknown as Record<string, unknown>).__walkDebug = api;
  introNote.textContent = "建议桌面浏览器 + 键鼠 · Esc 释放鼠标";
}

// Boot the shared world. This promise resolves after app.ts' whole boot
// sequence, at which point onReady has already installed everything above.
await import("../app");
