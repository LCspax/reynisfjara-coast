import * as THREE from "three";
import { InspectorPanel, type InspectorGroup, type InspectorParam } from "./ui/inspector";
import { VolumetricClouds, defaultCloudParams, type CloudParams } from "./clouds/Clouds";
import { SkyCube, SKY_CUBE_FACE_COUNT } from "./clouds/SkyCube";
import { cloudVertexShader, skyVertexShader, skyFragmentShader } from "./clouds/shaders";
import { underwaterPostFragmentShader } from "./postfx";
import { Beach, defaultBeachParams } from "./scene/Beach";
import { TERRAIN_FRAGMENT } from "./scene/beach/terrainShader";
import { WATER_FRAGMENT } from "./scene/beach/waterShader";
import {
  createBeachMassif,
  MASSIF_CENTER_KM,
  MASSIF_RADIUS_KM,
  MASSIF_CUT_KM,
} from "./scene/massif/beachMassif";
import { beachGuiSchema } from "./scene/beach/params";
import { StarField } from "./scene/StarField";
import { GpuProfiler } from "./perf";
import { NEAR_SIZE } from "./scene/beach/constants";
import {
  createAtmosphereUniforms,
  defaultAtmosphereParams,
  sunTransmittance,
} from "./atmosphere";
import {
  REYNISFJARA,
  dayOfYear,
  gmst,
  horizontalToDirection,
  julianDay,
  moonPosition,
  sunPosition,
} from "./astro/sun";
import {
  GALACTIC_CENTER,
  GALACTIC_NORTH_POLE,
  equatorialToSceneMatrix,
  starEquatorialVector,
} from "./astro/stars";
import { ShadowSystem } from "./scene/shadow/ShadowSystem";
import { walkBridge } from "./walk/bridge";

/**
 * The walk-experience page reuses this exact renderer, beach and frame loop.
 * page.ts sets the bridge before importing this module; on the main page the
 * bridge stays inert and every branch below is byte-for-byte the old path.
 */
const walkMode = walkBridge.enabled;

// ---------------------------------------------------------------- renderer

const renderer = new THREE.WebGLRenderer({
  antialias: false,
  powerPreference: "high-performance",
  alpha: false,
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setClearColor(0x000000, 1);
document.body.appendChild(renderer.domElement);

const canvas = renderer.domElement;

// ---------------------------------------------------------------- sun shadows
// The whole scene is hand-written ShaderMaterials with their own sun term, so
// three's shadow map cannot reach any of it. `ShadowSystem` builds a cascaded
// map from the terrain, the massif backing and the sea stacks, and publishes it
// as uniforms every material can sample through sunShadow() (shadowChunk.ts).
//   ?shadow=0        turn it off (A/B captures)
//   ?shadowMap=1024  cascade resolution
//   ?shadowDist=3    far edge of the last cascade, km
//   ?shadowBias=3.5  depth-bias multiplier (acne vs. detached contacts)
//   ?shadowReef=0    the sea stacks stop casting
//   ?shadowBlocks=0  the massif's tiled blocks stop casting (the expensive half)
// docs/sun-shadows.md has the full contract, including the texture-unit budget
// this had to fit into.
const shadowQuery = new URLSearchParams(location.search);
const shadowBlocks = shadowQuery.get("shadowBlocks") !== "0";
const shadow = new ShadowSystem(renderer, {
  enabled: shadowQuery.get("shadow") !== "0",
  mapSize: Number(shadowQuery.get("shadowMap") ?? 2048) || 2048,
  splits: (() => {
    const distance = Number(shadowQuery.get("shadowDist") ?? 1.9) || 1.9;
    return [distance * 0.016, distance * 0.137, distance];
  })(),
  // Depth bias multiplier; raise it if a slope shows acne and lower it if a
  // shadow detaches from the rock that casts it.
  bias: Number(shadowQuery.get("shadowBias") ?? 3.5) || 3.5,
});

// ---------------------------------------------------------------- camera

const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.0005, 40);
camera.position.set(-0.1, 0.01, 0);

let yaw = -Math.PI / 2 + 0.175;
let pitch = -0.17;
let flying = false;
let lastSpaceTap = 0;
let flightHintUntil = 0;
const keys = new Set<string>();

function applyCameraRotation() {
  camera.quaternion.setFromEuler(new THREE.Euler(pitch, yaw, 0, "YXZ"));
}
applyCameraRotation();

let dragging = false;
if (!walkMode) {
  canvas.addEventListener("pointerdown", (e) => {
    dragging = true;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointerup", (e) => {
    dragging = false;
    canvas.releasePointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    yaw -= e.movementX * 0.0022;
    pitch -= e.movementY * 0.0022;
    pitch = Math.max(-1.35, Math.min(1.35, pitch));
    applyCameraRotation();
  });

  window.addEventListener("keydown", (e) => {
    keys.add(e.code);
    // double-tap space toggles flight, so you can get off the sand and inspect the
    // sea from above without leaving the demo
    if (e.code === "Space" && !e.repeat) {
      const t = performance.now();
      if (t - lastSpaceTap < 350) {
        flying = !flying;
        flightHintUntil = t + 2200;
      }
      lastSpaceTap = t;
    }
  });
  window.addEventListener("keyup", (e) => keys.delete(e.code));
}

// ---------------------------------------------------------------- sky composite

// One shared atmosphere uniform set: sun elevation drives the sky palette, and
// the fog / underwater state is read by the sky, cloud, terrain and water passes.
const atmo = createAtmosphereUniforms();

/**
 * One shared uniform record for every material that draws the world.
 *
 * The atmosphere values are the same objects the cloud/sky pass updates, and the
 * sun-shadow cascades ride along in the same record - which is why a single
 * assignment per frame reaches the sand, the sea, the scanned rock, the grass
 * and the sea stacks instead of five separate pokes.
 */
const sceneUniforms: Record<string, THREE.IUniform> = { ...atmo, ...shadow.uniforms };

const skyScene = new THREE.Scene();
const skyCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

const skyMat = new THREE.ShaderMaterial({
  vertexShader: skyVertexShader,
  fragmentShader: skyFragmentShader,
  // The sky quad sits at the far plane and is drawn AFTER the opaque beach, so
  // every pixel the terrain/rocks/grass already covered is rejected by the depth
  // test and never runs the sky shader (which includes a 32-tap crepuscular
  // march). The transparent water is drawn after the sky, so it still blends
  // against it exactly as before.
  depthTest: true,
  depthWrite: false,
  uniforms: {
    uClouds: { value: null },
    uInvViewProj: { value: new THREE.Matrix4() },
    uCamPos: { value: new THREE.Vector3() },
    uSunDir: { value: new THREE.Vector3() },
    uSunColor: { value: new THREE.Color(1, 0.92, 0.82) },
    uSunIntensity: { value: 1 },
    uExposure: { value: 1.0 },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uSunUv: { value: new THREE.Vector2(0.5, 0.5) },
    uCrepuscular: { value: 0.85 },
    uGroundY: { value: 0 },
    uShowGround: { value: 0 },
    ...atmo,
  },
});

const skyQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), skyMat);
skyQuad.frustumCulled = false;
skyScene.add(skyQuad);

// ---------------------------------------------------------------- post
// The main scene renders into an offscreen target so the underwater pass can
// refract the whole frame and split its colour channels. Above water it is a
// pass-through copy.
const sceneRT = new THREE.WebGLRenderTarget(1, 1, {
  minFilter: THREE.LinearFilter,
  magFilter: THREE.LinearFilter,
  depthBuffer: true,
  stencilBuffer: false,
  // MSAA is off here because the SSR pass samples this target's depth texture,
  // and resolving a multisampled colour+depth pair is what produced
  // "glBlitFramebuffer: Attachments are not all the same size". The post pass has
  // a resolved image to work with either way; edge quality is handled by the
  // render scale rather than by per-target samples.
  samples: 0,
});
// Depth is sampled by the screen-space reflection pass, which needs the distance
// of the opaque surface behind every water pixel.
const sceneDepth = new THREE.DepthTexture(1, 1);
sceneDepth.type = THREE.UnsignedIntType;
sceneRT.depthTexture = sceneDepth;
const postScene = new THREE.Scene();
const postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const postMat = new THREE.ShaderMaterial({
  vertexShader: cloudVertexShader,
  fragmentShader: underwaterPostFragmentShader,
  depthTest: false,
  depthWrite: false,
  uniforms: {
    uScene: { value: null },
    uUnderwater: { value: 0 },
    uTime: { value: 0 },
    uResolution: { value: new THREE.Vector2(1, 1) },
  },
});
const postQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), postMat);
postQuad.frustumCulled = false;
postScene.add(postQuad);

// ---------------------------------------------------------------- screen-space reflection
// The sea samples the frame that was just drawn instead of rendering a second,
// mirrored pass. Two things live here:
//
//   * a half-resolution copy of the opaque frame with the LINEAR CAMERA DISTANCE
//     packed into alpha (the water pass cannot read sceneRT while writing it),
//   * the matrix that projects a kilometre-space world point into that copy.
//
// Half resolution is enough because the surface normals blur the reflection long
// before a pixel does, and it keeps the copy to one cheap fullscreen pass.
const ssrRT = new THREE.WebGLRenderTarget(1, 1, {
  // Mipmapped on purpose: the water samples the reflection with textureLod, and
  // a roughened sea should not show the mountain's rock grain one texel at a
  // time. three regenerates the chain at the end of every render into this
  // target, so the blur costs one generateMipmap on a half-res image per frame.
  minFilter: THREE.LinearMipmapLinearFilter,
  magFilter: THREE.LinearFilter,
  generateMipmaps: true,
  // RGBA8, not half-float: an RGBA16F colour attachment is not renderable on
  // every driver here (the framebuffer came back incomplete), and the copy only
  // has to carry display-encoded colour.
  type: THREE.UnsignedByteType,
  depthBuffer: false,
  stencilBuffer: false,
});
const ssrScene = new THREE.Scene();
const ssrCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const SSR_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;
const ssrMat = new THREE.ShaderMaterial({
  depthTest: false,
  depthWrite: false,
  uniforms: {
    uScene: { value: null },
    uDepth: { value: null },
    uInvProj: { value: new THREE.Matrix4() },
    uViewToWorld: { value: new THREE.Matrix4() },
  },
  vertexShader: SSR_VERTEX,
  fragmentShader: /* glsl */ `
    uniform sampler2D uScene;
    uniform sampler2D uDepth;
    uniform mat4 uInvProj;
    uniform mat4 uViewToWorld;
    varying vec2 vUv;
    void main() {
      vec4 col = texture2D(uScene, vUv);
      float d = texture2D(uDepth, vUv).x;
      vec4 clip = vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
      vec4 view = uInvProj * clip;
      view /= max(abs(view.w), 1e-6) * sign(view.w);
      // The water shell is hidden when this copy is made, so every pixel over
      // the sea shows the SEABED, not the surface. Marching against that
      // distance makes the reflected ray "hit" the sand a few metres away and
      // paints the whole sea with a dark smear. Mark everything at or below the
      // waterline as empty: reflected rays then travel to the mountain or the
      // sky, which is what a sea actually reflects.
      float worldY = (uViewToWorld * vec4(view.xyz, 1.0)).y;
      float occ = worldY > 0.0002 ? 1.0 : 0.0;
      // 4 km of range in 8 bits: ~16 m per step. The march detects a crossing,
      // not a proximity shell, so the quantisation only moves the sampled pixel
      // by one step - and the copy is half-res, so that is sub-pixel.
      gl_FragColor = vec4(col.rgb, occ * clamp(length(view.xyz) / 4.0, 0.0, 1.0));
    }
  `,
});
const ssrQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), ssrMat);
ssrQuad.frustumCulled = false;
ssrScene.add(ssrQuad);
const ssrViewProj = new THREE.Matrix4();

// ---------------------------------------------------------------- reflection
// The sea no longer renders a mirrored pass. Screen space is sampled instead
// (see the SSR source above): reflect the view ray, march it through the opaque
// frame, and fall back to the analytic sky where the march leaves the screen.
// The old planar-reflection camera and targets were removed with it.
// ---------------------------------------------------------------- loading UI
//
// The beach + water + massif stack is a long load: 3D noise bake, two 105 KB
// fragment programs the driver has to link, the scan kit and its 7 rock maps.
// The overlay used to be a single string that could sit unchanged for a minute,
// which is indistinguishable from a freeze. It is now a real progress bar with a
// stage line and an elapsed clock, driven by the boot sequence below.
const loadingEl = document.getElementById("loading")!;
const loadingFill = document.getElementById("loading-fill") as HTMLElement | null;
const loadingStageEl = document.getElementById("loading-stage");
const loadingPctEl = document.getElementById("loading-pct");
const loadingDetailEl = document.getElementById("loading-detail");

function paintProgress(value: number, stage?: string, detail?: string) {
  const pct = Math.max(0, Math.min(1, value));
  if (loadingFill) loadingFill.style.width = `${(pct * 100).toFixed(1)}%`;
  if (loadingPctEl) loadingPctEl.textContent = `${Math.round(pct * 100)}%`;
  if (stage && loadingStageEl) loadingStageEl.textContent = stage;
  if (detail !== undefined && loadingDetailEl) loadingDetailEl.textContent = detail;
}

/** Let the browser paint the new bar state before the next blocking step. */
async function progress(value: number, stage?: string, detail?: string) {
  paintProgress(value, stage, detail);
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/**
 * Run a long task between two progress values.
 *
 * While it runs, the bar creeps toward `to` and the stage line shows the elapsed
 * time, so a 20 s shader link looks like work rather than a dead tab. The creep is
 * asymptotic - it never reaches `to` on its own.
 */
async function runStage<T>(
  from: number,
  to: number,
  stage: string,
  detail: string,
  task: () => Promise<T>
): Promise<T> {
  const started = performance.now();
  paintProgress(from, stage, detail);
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  let raf = requestAnimationFrame(function tick() {
    const elapsed = performance.now() - started;
    const k = 1 - Math.exp(-elapsed / 2400);
    paintProgress(from + (to - from) * Math.min(0.94, k));
    if (loadingStageEl) {
      // The clock is the honest progress signal here: the driver reports when a
      // program is linked, and there is no finer-grained number to show. After
      // 15 s, say so explicitly instead of letting a slow driver look like a hang.
      const hint = elapsed > 15000 ? " · 驱动仍在链接，完成后直接进入完整画面" : "";
      loadingStageEl.textContent = `${stage} · ${(elapsed / 1000).toFixed(1)}s${hint}`;
    }
    raf = requestAnimationFrame(tick);
  });
  try {
    const result = await task();
    paintProgress(to, stage, detail);
    // The boot timeline is the only way to tell "which program is slow" from
    // "the page is stuck"; the stages are minutes apart on a slow driver.
    console.info(`[boot] ${stage} ${(performance.now() - started).toFixed(0)} ms`);
    return result;
  } finally {
    cancelAnimationFrame(raf);
  }
}

// ---------------------------------------------------------------- world

await progress(0.02, "准备渲染器");
await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30)));

await progress(0.04, "烘焙 3D 噪声体积", "64³ Worley + 256² 天气图");
const clouds = new VolumetricClouds(renderer, {}, 64, atmo);
await progress(0.12, "烘焙 3D 噪声体积", "完成");
// Built with the placeholder sand/water fragment stages. The real ones are
// ~120-140 KB of GLSL and some drivers take tens of seconds - or never - to link
// them; blocking the loading overlay on that link is what made the tab look
// frozen. The full programs are warmed right after the first frame and swapped
// into these same meshes during boot (see compileBeachDetail).
//
// Nothing is lost by starting this way: the full stages are the same code as
// before, and `?full=1` builds the beach exactly as it used to (full fragments
// from the first frame) for an A/B on a driver that can link them.
const beachQuery = new URLSearchParams(location.search);
const fullDetailFromStart = beachQuery.get("full") === "1";
await progress(0.14, "构建海岸地形", "DEM 高度场 1024² · 分级网格 · 植被");
// `sceneUniforms`, not `atmo`: the beach materials must be built with the
// shadow cascade uniforms already in place, or the first frame samples unbound
// samplers and the grass would need four runtime recompiles.
const beach = new Beach({}, sceneUniforms, { liteFragment: !fullDetailFromStart }, renderer);
await progress(0.26, "构建海岸地形", "沙滩 / 水面 / 草地网格已生成");
// The reflection's sky. Baked AFTER Beach is built so the materials are created
// while uCloudSky is still null: waterFar is a clone(), and cloneUniforms()
// turns a render-target texture into null with a console warning. Assigning the
// cube afterwards drives the shared IUniform the three materials already hold.
const skyCube = new SkyCube(renderer, { faceSize: 128, blend: 0.35 });
atmo.uCloudSky.value = skyCube.texture;
atmo.uCloudSkyMix.value = new URLSearchParams(location.search).has("nocloudsky") ? 0 : 1;
const beachScene = new THREE.Scene();
beachScene.add(beach.group);

// The walk page installs its uniforms and decal geometry here, BEFORE
// compileBeachDetail() clones the live materials into its warm-up twins.
walkBridge.onWorld?.({ camera, renderer, beach, beachScene, sceneUniforms, clouds });

// Reynisdrangar is part of the boot sequence too, so the stacks cannot pop in
// after the first frame. It shares the scanned-rock kit with the mountain and
// loads asynchronously; a failed load only costs the reef, never the page.
await runStage(0.27, 0.33, "载入海蚀柱", "扫描岩块 · 6 座石柱 · 逐级 LOD", () =>
  beach.reef.ready.catch((error) => {
    console.error("[reef] failed", error);
  })
);

// ---------------------------------------------------------------- shadow casters
// Three casters cover every occlusion this coast can produce at eye height: the
// host terrain (it carries Reynisfjall's real DEM, so the massif's shadow on the
// meadow falls out of it), the scanned backing, and the stacks.
//
// The terrain takes a bespoke depth material because its heights live only in the
// height TEXTURE - the geometry is a flat grid in xz. Registered before the first
// frame, so the beach is never lit with a stale map.
shadow.addHeightFieldCaster(beach.terrain, beach.heightField.texture);
// `?shadowReef=0` leaves the stacks out - the A/B for "how much of the shadow on
// the sea is Reynisdrangar".
if (shadowQuery.get("shadowReef") !== "0") shadow.addCasterTree(beach.reef);

// The background massif is the scanned-rock runtime, rebuilt on the
// real DEM. It only draws above the grass line, so the beach and meadow below it
// are still the host terrain. `?massif=0` disables it.
const massifEnabled = new URLSearchParams(location.search).get("massif") !== "0";
let massif: Awaited<ReturnType<typeof createBeachMassif>> | null = null;

/**
 * Load the scanned massif and link its programs.
 *
 * This used to be a 900 ms timer that fired after the first frames. It is now part
 * of the boot sequence, so the first frame you see is the complete scene: the
 * mountain never pops in half a second later. `?massif=0` skips it entirely.
 */
async function loadMassif() {
  if (!massifEnabled) return;
  const ready = await createBeachMassif(
    renderer,
    (text) => {
      if (loadingDetailEl) loadingDetailEl.textContent = text;
    },
    sceneUniforms,
    beach.heightField.texture
  );
  // Compile the WHOLE group before it joins the scene, and do not bound the wait.
  //
  // Only compiling the backing was a ten-minute mistake on this machine: the
  // ~270 block meshes share a heavy program (atmosphere + shadow chunk + noise +
  // host detail) that then linked synchronously on the first frame that drew
  // them - i.e. on the very first frame after the loader, with the page frozen.
  // Measured: loader gone in 5 s with `?massif=0`, ~600 s with the massif. The
  // loadMassif() call is not awaited by the boot, so waiting here costs the
  // mountain a few seconds of delay and costs the page nothing.
  const previousTarget = renderer.getRenderTarget();
  renderer.setRenderTarget(sceneRT);
  const warm: Promise<unknown> = renderer.compileAsync(ready.group, camera);
  renderer.setRenderTarget(previousTarget);
  await warm;
  massif = ready;
  applyMassifTuning();
  // The backing plane plus the tiled blocks. The blocks are the expensive half
  // (7.9 M triangles with the full scan LOD near the eye), so they are their own
  // group: `?shadowBlocks=0` and the ?perf=1 `shadowBlocks` ablation switch them
  // off without a reload, which is the only honest way to price them.
  const backing = ready.group.getObjectByName("massif-terrain");
  if (backing) {
    // The continuous backdrop is gone: the beach terrain now owns the whole
    // mountain and gets a rock zone of its own in the sand shader. The mesh stays
    // in the graph only as a shadow caster (the shadow pass forces visibility).
    backing.visible = false;
    shadow.addCaster(backing);
  }
  shadow.addCasterTree(ready.group, (mesh) => mesh.name === "massif-terrain", "blocks", true);
  shadow.setGroupEnabled("blocks", shadowBlocks);
  shadow.invalidate();
  beachScene.add(ready.group);
  // The host terrain is no longer cut: it is the mountain now. `uMassifCut = 0`
  // disables the discard entirely, so the beach shader draws every square metre
  // of the DEM and the scanned blocks only decorate it.
  beach.setMassifCut(MASSIF_CENTER_KM, MASSIF_RADIUS_KM, 0, 0);
}
let massifGroundHex = "";

/**
 * Live tuning state for the scanned massif.
 *
 * The beach panel is built before the massif finishes loading, and the massif can
 * be switched off with `?massif=0`, so the values live here and are pushed into the
 * shared uniform objects whenever the assembly exists. Every massif material holds
 * the same uniform objects, which is what makes these rows retune the whole
 * mountain (backing + every mantle batch) without a rebuild or a recompile.
 */
const massifTuned: MixedState = {
  mossCoverage: 0.22,
  mossTint: "#3f4f2d",
  mossDryTint: "#55543a",
  snowLine: 235,
  snowAmount: 0.7,
  brightness: 0.92,
  detail: 1.0,
  lichen: 0.45,
  rockDetail: 0.48,
  scanLow: 0.28,
  rockTile: 0.075,
  rockTile2: 0.2,
  lichenTile: 0.62,
  mossTile: 0.42,
  sunGain: 1.0,
  ambientGain: 0.85,
  fogGain: 1.0,
};

function applyMassifTuning() {
  if (!massif) return;
  const u = massif.uniforms;
  u.uMossCoverage.value = Number(massifTuned.mossCoverage);
  u.uMossTint.value.setStyle(String(massifTuned.mossTint));
  u.uMossDryTint.value.setStyle(String(massifTuned.mossDryTint));
  u.uSnowLine.value = Number(massifTuned.snowLine);
  u.uSnowAmount.value = Number(massifTuned.snowAmount);
  u.uScanBrightness.value = Number(massifTuned.brightness);
  u.uScanDetail.value = Number(massifTuned.detail);
  u.uLichen.value = Number(massifTuned.lichen);
  u.uRockDetail.value = Number(massifTuned.rockDetail);
  if (u.uScanLow) u.uScanLow.value = Number(massifTuned.scanLow);
  if (u.uScanLow) u.uScanLow.value = Number(massifTuned.scanLow);
  u.uRockScale.value = Number(massifTuned.rockTile);
  u.uRockScale2.value = Number(massifTuned.rockTile2);
  u.uLichenScale.value = Number(massifTuned.lichenTile);
  u.uMossScale.value = Number(massifTuned.mossTile);
  massif.tuning.sunGain = Number(massifTuned.sunGain);
  massif.tuning.ambientGain = Number(massifTuned.ambientGain);
  massif.tuning.fogGain = Number(massifTuned.fogGain);
}

// Stars live in beachScene rather than in the sky pass. The sky pass is a
// fullscreen quad with depth writes off, so anything added to that scene after it
// would be painted over; here the point cloud is depth-tested against the sand and
// the sea, which also means the water reflects the real night sky for free.
const starField = new StarField(20);
starField.setPixelRatio(renderer.getPixelRatio());
// Finish swapping in the 9,096-star catalogue before the first frame, otherwise
// a still screenshot can catch the 111-star fallback.
await starField.ready;
beachScene.add(starField.object);

// stand on the beach at human eye height: the coast, the swash and the
// shallows must read at the scale of a 1.7 m person, not a 6 m giant 300 m
// offshore.
const shore = beach.shorelineX(0);
camera.position.set(shore - 0.010, 0.01, 0);

// Compile every program while the loading overlay is still up. Without this the
// first visible frame blocked on the driver compiling the cloud raymarch and the
// beach materials, so the overlay disappeared and left a black canvas (measured
// at ~59 s under headless ANGLE; the structural problem is the same on a GPU).
//
// Bind the scene target first. three.js picks the output colour space from the
// CURRENT render target when it builds a program: with no target bound it
// compiles the sRGB-on-screen variant, then the first real frame into sceneRT
// (linear) compiles a second copy of every material. That doubled both the
// startup cost and the program count. The post pass is the one scene that does
// render to the screen, so it is compiled after unbinding.
//
// Every wait is bounded. compileAsync only resolves when the driver reports the
// program complete, and a driver that never reports it (or takes a minute on one
// huge program) must not be able to hold the page on the loading overlay - that
// was the "tab is frozen at 准备岩面材质" report. A stage that misses its budget
// simply finishes compiling on its own later.
const compileStart = performance.now();
const bounded = <T>(work: Promise<T>, budgetMs: number) =>
  Promise.race([work, new Promise<void>((resolve) => setTimeout(resolve, budgetMs))]);

// The mountain is kicked off here, in parallel with the beach links, and joined
// before the first frame further down. Fetching scans and linking its programs
// hides entirely behind the sand/water compile if we start it now.
const massifLoad: Promise<void> = massifEnabled
  ? loadMassif().catch((error) => console.error("[massif] failed", error))
  : Promise.resolve();

// Everything below compiles into the LINEAR scene target: three picks the output
// colour space from the render target bound when it builds a program, so compiling
// against the screen would build a second, sRGB copy of every material on the
// first real frame.
renderer.setRenderTarget(sceneRT);

// Stage 1 - the cheap programs (grass, rocks, sky quad, cloud raymarch). The two
// huge beach programs are NOT part of this: the beach is still on its placeholder
// stages, so this finishes in well under a second.
await runStage(0.34, 0.46, "编译环境着色器", "草地 / 岩石 / 天空 / 体积云", () =>
  bounded(
    Promise.all([renderer.compileAsync(beachScene, camera), renderer.compileAsync(skyScene, skyCamera), clouds.warmup()]),
    30000
  )
);

// Stage 2 and 3 - the sand and water fragment programs, compiled separately.
//
// They are the two programs that can take tens of seconds (105 KB of BEACH_COMMON
// plus a 600-line sand shader each), and doing them one at a time is what makes
// the progress bar tell the truth instead of stalling on one number. The budget
// `?detailBudget=ms` exists so the timeout path can be exercised; `?noswap=1`
// forces the placeholder path outright.
//
// The budget is generous ON PURPOSE. Linking is asynchronous
// (KHR_parallel_shader_compile) and `compileAsync` only resolves when the driver
// reports the program ready, so the loading clock keeps ticking while this runs -
// the page is not frozen, it is honestly waiting. Falling back early is what made
// the first frame a flat preview: the sand and water stayed on the placeholder
// stages and only swapped minutes later. Waiting here means the first frame is
// the finished scene.
const beachDetailBudget = Number(
  new URLSearchParams(location.search).get("detailBudget") ?? 180000
);

/** True while a link of the full sand/water programs is running. */
let detailLinkInFlight = false;

// The experience page offers a retry when the driver refused the program.
if (walkMode) {
  walkBridge.retryDetail = () => {
    console.info("[startup] retrying the full sand/water link");
    walkBridge.onDetail?.({ linked: false, pending: true, failed: false });
    void compileBeachDetail(beachDetailBudget);
  };
}
const detailLinked = await compileBeachDetail(beachDetailBudget);

// Join the mountain before the first frame. It has been loading in parallel with
// the sand/water links, so on a healthy run this is already resolved and only its
// own link time is left; on a slower one the loading bar keeps reporting it
// instead of dropping the player into a scene without the massif.
if (massifEnabled) {
  await runStage(0.84, 0.86, "拼装扫描岩峰", "岩面材质 · 与地形切分", () =>
    bounded(massifLoad, 150000)
  );
}

renderer.setRenderTarget(null);

// The post pass is the only scene that renders to the screen, so it compiles
// after unbinding.
await runStage(0.86, 0.88, "编译后处理", "水下 / 合成", () =>
  bounded(renderer.compileAsync(postScene, postCamera), 20000)
);

// The mountain has already been joined above; this is only a marker for the
// perf log's timeline.

if (location.search.includes("perf=1")) {
  console.info(
    `[startup] shader warmup ${(performance.now() - compileStart).toFixed(0)} ms · ` +
      `beach detail ${detailLinked ? "linked" : "placeholder"}`
  );
}

// ---------------------------------------------------------------- params

const sceneParams = {
  // Manual sun angles. These are only used when clock.manual is on; otherwise both
  // are overwritten every frame by the ephemeris for the simulated instant.
  sunElevation: 19.7,
  sunAzimuth: 226.1,
  sunIntensity: 0.30,
  exposure: 1.22,
  renderScale: 1.0,
  eyeHeight: 0.0017,
  cloudShadow: 0.35,
  crepuscular: 0.85,
  showSand: true,
  // Fog / underwater tuning (also mirrored into the shared atmosphere uniforms).
  ...defaultAtmosphereParams(),
};

/**
 * Sun-shadow tuning.
 *
 * The ShadowSystem owns the cascades; this flat record is what the panel diffs,
 * saves and undoes. Every write goes through applyShadow(), so a slider, an undo
 * and a restore all land on the same code path.
 */
const shadowTuning = {
  enabled: shadowQuery.get("shadow") !== "0",
  strength: 0.92,
  mapSize: Number(shadowQuery.get("shadowMap") ?? 2048) || 2048,
  /** Far edge of the last cascade, km. The two near slices scale with it. */
  distance: Number(shadowQuery.get("shadowDist") ?? 1.9) || 1.9,
};

function applyShadow() {
  shadow.enabled = shadowTuning.enabled;
  shadow.strength = shadowTuning.strength;
  shadow.setMapSize(shadowTuning.mapSize);
  const distance = Math.max(0.2, shadowTuning.distance);
  shadow.setSplits([Math.max(0.02, distance * 0.016), Math.max(0.06, distance * 0.137), distance]);
  shadow.invalidate();
}

// ---------------------------------------------------------------- clock
// The sky is no longer authored as an elevation. It is the sky over Reynisfjara at
// a real instant, so the sun's arc, the day length and the star field all come out
// of the same two numbers. Everything is UTC: Iceland keeps UTC all year, so the
// clock the user drags is also the local clock on the beach.
const clock = {
  /** day of 2026, 1..365. Default is the September equinox: 12 h of day, a proper
   *  astronomical night, and the Milky Way overhead after midnight. */
  dayOfYear: 264,
  /** UTC hour, 0..24 */
  hour: 16.05,
  /** simulated seconds per real second; 0 freezes the sky */
  rate: 120,
  /** drive the sun from the sliders instead of the ephemeris */
  manual: false,
};

function epochFrom(dayOfYearValue: number, hour: number): number {
  return Date.UTC(2026, 0, 1) + (dayOfYearValue - 1) * 86400000 + hour * 3600000;
}

// `?hour=23` freezes the clock at a given UTC hour. Debug only: it is the only way
// to screenshot a night scene without dragging the clock slider.
const hourOverride = (() => {
  const raw = new URLSearchParams(location.search).get("hour");
  return raw !== null && Number.isFinite(Number(raw)) ? Number(raw) : null;
})();
if (hourOverride !== null) {
  clock.hour = hourOverride;
  clock.rate = 0;
}

let simEpoch = epochFrom(clock.dayOfYear, clock.hour);
const simDate = new Date();

const cp: CloudParams = clouds.params;
const bp = beach.params;
const vegetation = beach.vegetation;
const grassParams = vegetation.grass.params;
const vegetationState = { enabled: true, windGain: 1 };
const vegetationDefaults = {
  coverage: grassParams.coverage,
  density: grassParams.density,
  heightScale: grassParams.heightScale,
  widthScale: grassParams.widthScale,
  bladeSegments: grassParams.bladeSegments,
  viewDistance: grassParams.viewDistance,
};

function resetVegetation() {
  // Rebuild first while bladeSegments still differs; assigning the default first
  // would make setBladeSegments() a no-op on its equality guard.
  vegetation.grass.setBladeSegments(vegetationDefaults.bladeSegments);
  Object.assign(grassParams, vegetationDefaults);
  vegetation.windGain = 1;
  vegetationState.enabled = true;
  vegetationState.windGain = 1;
  beach.setVegetationEnabled(true);
}

// Per-frame scratch objects. The render loop runs at 60-120 Hz; allocating
// vectors, matrices and the shadow descriptor inside it only creates garbage
// for the collector and makes frame-time spikes more likely.
const _forward = new THREE.Vector3();
const _right = new THREE.Vector3();
const _invViewProj = new THREE.Matrix4();
const _drawBufferSize = new THREE.Vector2();
const shadowState = {
  weather: clouds.weatherTexture,
  offset: clouds.drift,
  feature: cp.weatherFeatureSize,
  coverage: cp.coverage,
  strength: sceneParams.cloudShadow,
  midAlt: (cp.cloudBottom + cp.cloudTop) * 0.5,
  sandVisible: sceneParams.showSand,
  windX: cp.windDirX,
  windZ: cp.windDirZ,
  windSpeed: cp.windSpeed,
};

// ---------------------------------------------------------------- verification helpers
// Optional URL overrides for reproducible screenshots. All are off by default.
//   ?cam=x,z,y,yaw,pitch   x/z/y in metres relative to sea level, angles in degrees
//   ?ui=0                  hide tuning panels and HUD
//   ?t=12.5                freeze the beach/water clock at a fixed second
//   ?set=key:value,...     override numeric water/beach params (diagnostics)
//   ?date=2026-09-21T20:30:00Z  jump the clock to an instant
//   ?rate=0                freeze the clock (rate is simulated s per real s)
const query = new URLSearchParams(location.search);
const debugCam = query.has("cam")
  ? query.get("cam")!.split(",").map((v) => Number(v))
  : null;
const debugUIHidden = query.get("ui") === "0";
// A capture that lands before the noise volumes finish baking keeps the loading
// banner in frame, which is a label sitting across whatever was being checked.
// Under software rendering baking can outlast the capture budget, so ?ui=0 takes
// the banner with it.
if (debugUIHidden) loadingEl.style.display = "none";
const debugFrozenTime = query.has("t") ? Number(query.get("t")) : null;
// Verification helper: render one frame and stop, so a software-rendered
// screenshot does not wait for minutes of raymarching.
const debugStill = query.get("still") === "1";
if (query.has("date")) {
  const t = Date.parse(query.get("date")!);
  if (Number.isFinite(t)) simEpoch = t;
}
if (query.has("rate")) {
  const r = Number(query.get("rate"));
  if (Number.isFinite(r)) clock.rate = r;
}
if (query.get("sun") === "manual") clock.manual = true;

// Test prop for the planar reflection: ?rock=1 puts a 10 m marker above the water.
// Any mesh added to beachScene is reflected by the same pass.
if (query.has("rock")) {
  const rock = new THREE.Mesh(
    new THREE.BoxGeometry(0.010, 0.008, 0.010),
    new THREE.MeshBasicMaterial({ color: 0xff5522 })
  );
  rock.position.set(0.30, 0.002, 0.0);
  beachScene.add(rock);
}

// ------------------------------------------------------- authored defaults
// "Save as default" has to survive a refresh, and a browser-only copy does not
// survive a different browser or a fresh checkout. So the dev server owns a
// small endpoint that writes `coast.defaults.json` into the project and serves
// it back here; the saved look is source, reviewable and diffable. A static
// build has no writer, and the panel falls back to localStorage there.
const DEFAULTS_ENDPOINT = "/__defaults";
const DEFAULTS_FILE = "coast.defaults.json";
const DEFAULTS_STORAGE = "scene-gaint:coast:defaults";

interface AuthoredDefaults {
  /** The dev server can write the file, so the panel should use it. */
  available: boolean;
  /** The file was empty and a browser-only save was adopted: copy it across. */
  migrate: boolean;
  state: Record<string, unknown>;
}

function readLegacyDefaults(): Record<string, unknown> | null {
  try {
    const raw = window.localStorage.getItem(DEFAULTS_STORAGE);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Private mode / storage disabled.
  }
  return null;
}

async function loadAuthoredDefaults(): Promise<AuthoredDefaults> {
  const legacy = readLegacyDefaults();
  try {
    const response = await fetch(DEFAULTS_ENDPOINT, { headers: { accept: "application/json" } });
    const type = response.headers.get("content-type") ?? "";
    if (response.ok && type.includes("application/json")) {
      const parsed: unknown = await response.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const state = parsed as Record<string, unknown>;
        // The first build of the panel saved a full snapshot into the browser.
        // With an empty project file, adopt that copy once instead of silently
        // dropping a session's worth of tuning.
        if (Object.keys(state).length === 0 && legacy) {
          return { available: true, migrate: true, state: legacy };
        }
        return { available: true, migrate: false, state };
      }
    }
  } catch {
    // No endpoint: a static build, or the dev server is not up yet.
  }
  // A build baked the file in at compile time. A browser copy made by this
  // build's own save button is newer, so it wins key by key.
  return { available: false, migrate: false, state: { ...__COAST_DEFAULTS__, ...(legacy ?? {}) } };
}

const authoredDefaults = await loadAuthoredDefaults();

// ---------------------------------------------------------------- profiling
// ?perf=1 turns on per-pass GPU timing (EXT_disjoint_timer_query_webgl2) and
// exposes the ablation switches below on window.__dev, so one page load can be
// measured pass by pass instead of inferred from the frame rate. The HUD's own
// "体积云 pass" figure is `performance.now()` wrapped around clouds.render(),
// which is submit time and reads ~0 on an async renderer; this is the real one.
const perfMode = query.get("perf") === "1";
const prof = new GpuProfiler(renderer, perfMode);
/** Dev-only ablation switches, all on unless a probe turns one off. */
const perfFlags = {
  clouds: true,
  // Bake the reflection sky cube (one face per frame). Off = the cube freezes,
  // which is the "what does the volumetric deck cost the mirror" probe. The
  // ?nocloudsky capture switch turns both the bake and the sampling off, so it
  // reproduces the pre-cube look exactly.
  skyCube: !query.has("nocloudsky"),
  reflection: true,
  sky: true,
  water: true,
  waterFar: true,
  terrain: true,
  post: true,
  /** A/B the massif's tiled blocks as shadow casters (?perf=1). */
  shadowBlocks: true,
};
/** Screen-space sea reflection; `?ssr=0` is the A/B capture switch. */
const ssrOn = query.get("ssr") !== "0";
// Dev-only rolling measurement of the bake (submit time; ?perf=1 only).
let skyCubeMs = 0;
let skyCubeFrame = 0;

// ---------------------------------------------------------------- inspector
// The coast used to carry two lil-gui panels: one docked right for sky/clouds and
// one docked left for the sea. They are the same kind of knob, so they are one
// dock now - grouped by what a knob changes, not by which module owns it.
//
// The panel edits the live objects directly (clouds, water and grass read their
// params every frame) and only needs a flat, prefixed snapshot to diff, save and
// undo. That is why nothing here copies values: `sp.`, `bp.` and `cp.` are views
// onto the very objects the render loop reads.
type MixedState = Record<string, number | string | boolean>;

const cpRaw = cp as unknown as MixedState;
const bpRaw = bp as unknown as MixedState;
const spRaw = sceneParams as unknown as MixedState;
const clockRaw = clock as unknown as MixedState;
const vegRaw = vegetationState as unknown as MixedState;
const grassRaw = grassParams as unknown as MixedState;
const shadowTuningRaw = shadowTuning as unknown as MixedState;

const prefixed = (prefix: string, source: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(source).map(([key, value]) => [prefix + key, value]));

const takeState = (into: Record<string, unknown>, prefix: string, source: MixedState) => {
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
      into[prefix + key] = value;
    }
  }
};

const readState = (): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  takeState(out, "cp.", cpRaw);
  takeState(out, "bp.", bpRaw);
  takeState(out, "sp.", spRaw);
  takeState(out, "clock.", clockRaw);
  takeState(out, "veg.", vegRaw);
  takeState(out, "grass.", grassRaw);
  takeState(out, "adaptive.", adaptive as unknown as MixedState);
  takeState(out, "shadow.", shadowTuningRaw);
  if (massifEnabled) takeState(out, "massif.", massifTuned);
  return out;
};

const writeState = (state: Record<string, unknown>) => {
  const put = (prefix: string, target: MixedState) => {
    for (const key of Object.keys(target)) {
      const value = state[prefix + key];
      if (value !== undefined) target[key] = value as number | string | boolean;
    }
  };
  put("cp.", cpRaw);
  put("bp.", bpRaw);
  put("sp.", spRaw);
  put("clock.", clockRaw);
  put("veg.", vegRaw);
  put("grass.", grassRaw);
  put("adaptive.", adaptive as unknown as MixedState);
  put("shadow.", shadowTuningRaw);
  applyShadow();
  if (massifEnabled) {
    put("massif.", massifTuned);
    applyMassifTuning();
  }

  // The side effects a plain assignment cannot express. Only undo and
  // restoreDefaults reach this path, so paying for a water resize and a cloud
  // history reset here is cheap relative to what it fixes.
  simEpoch = epochFrom(clock.dayOfYear, clock.hour);
  beach.setVegetationEnabled(vegetationState.enabled);
  vegetation.windGain = vegetationState.windGain;
  vegetation.grass.setBladeSegments(grassParams.bladeSegments);
  clouds.requestReset();
  resize();
};

interface RowExtra {
  after?: () => void;
  commit?: () => void;
  visible?: () => boolean;
  track?: boolean | (() => boolean);
  hint?: string;
}

const numRow = (
  prefix: string,
  target: MixedState,
  prop: string,
  label: string,
  min: number,
  max: number,
  step: number,
  extra: RowExtra = {}
): InspectorParam => ({
  key: prefix + prop,
  label,
  kind: "slider",
  min,
  max,
  step,
  hint: extra.hint,
  visible: extra.visible,
  track: extra.track,
  get: () => Number(target[prop]),
  set: (value) => {
    target[prop] = value as number;
    extra.after?.();
  },
  onCommit: extra.commit,
});

const flagRow = (
  prefix: string,
  target: MixedState,
  prop: string,
  label: string,
  extra: RowExtra = {}
): InspectorParam => ({
  key: prefix + prop,
  label,
  kind: "toggle",
  hint: extra.hint,
  visible: extra.visible,
  get: () => Boolean(target[prop]),
  set: (value) => {
    target[prop] = value as boolean;
    extra.after?.();
  },
});

const cloudNum = (prop: string, label: string, min: number, max: number, step: number, extra?: RowExtra) =>
  numRow("cp.", cpRaw, prop, label, min, max, step, extra);
const skyNum = (prop: string, label: string, min: number, max: number, step: number, extra?: RowExtra) =>
  numRow("sp.", spRaw, prop, label, min, max, step, extra);
const seaNum = (prop: string, label: string, min: number, max: number, step: number, extra?: RowExtra) =>
  numRow("bp.", bpRaw, prop, label, min, max, step, extra);
const grassNum = (prop: string, label: string, min: number, max: number, step: number, extra?: RowExtra) =>
  numRow("grass.", grassRaw, prop, label, min, max, step, extra);
const seaColor = (prop: string, label: string): InspectorParam => ({
  key: `bp.${prop}`,
  label,
  kind: "color",
  get: () => String(bpRaw[prop]),
  set: (value) => {
    bpRaw[prop] = value as string;
  },
});

// ---- scanned massif rows. They write the shared uniform objects, so one slider
// retunes the backing plane and every merged mantle batch in the same frame.
const massifNum = (prop: string, label: string, min: number, max: number, step: number): InspectorParam => ({
  key: `massif.${prop}`,
  label,
  kind: "slider",
  min,
  max,
  step,
  get: () => Number(massifTuned[prop]),
  set: (value) => {
    massifTuned[prop] = value as number;
    applyMassifTuning();
  },
});

const massifColor = (prop: string, label: string): InspectorParam => ({
  key: `massif.${prop}`,
  label,
  kind: "color",
  get: () => String(massifTuned[prop]),
  set: (value) => {
    massifTuned[prop] = value as string;
    applyMassifTuning();
  },
});

const retimeClock = () => {
  simEpoch = epochFrom(clock.dayOfYear, clock.hour);
};

// ---------------------------------------------------------------- adaptive resolution
// The measured profile of this scene is fill-rate bound, not geometry bound: the
// terrain is only ~170k triangles yet costs more than a third of the frame,
// because every one of its pixels runs the seabed shader, and the water shells
// and the volumetric deck are the same story. That makes the internal resolution
// the one dial that moves all three at once - and it makes the right value a
// property of the GPU in front of the display rather than of the scene.
//
// So measure the frame interval and walk renderScale toward the budget instead
// of shipping a single number that is right for this laptop and wrong for every
// other machine. Steps are 0.1 with a cooldown longer than one resize, because
// changing the scale reallocates every render target and that hitch would
// otherwise be sampled back into the decision.
const adaptive = {
  /**
   * Forced off for frozen-time captures and for profiling runs: both exist to
   * produce numbers that can be compared with another run, and a resolution
   * that drifts underneath them destroys exactly that. `?adaptive=0` also turns
   * it off by hand.
   */
  enabled: query.get("adaptive") !== "0" && query.get("perf") !== "1" && !query.get("t"),
  /**
   * Under vsync the frame interval is quantised to the display cadence, so a
   * frame that costs 10 ms and one that costs 16 ms both measure 16.7 ms on a
   * 60 Hz panel. That means headroom cannot be measured directly - all the
   * interval can tell us is whether the cadence is being hit. Hence two
   * thresholds rather than a "fast enough" test: drop while the cadence is
   * missed, climb back only when the frame sits at it.
   *
   * 20 ms / 17.5 ms assume a 50-60 Hz cadence. On a 30 Hz display nothing ever
   * hits the cadence, and the governor parks at `min` - which is also the
   * correct outcome there, just reached by a blunt route.
   */
  /** Below this frame rate the resolution comes down. */
  dropAboveMs: 20.0,
  /** At or under this the cadence is being met with room to spare. */
  releaseUnderMs: 17.5,
  min: 0.6,
  max: 1.0,
};
const _adaptSamples: number[] = [];
let _adaptLastChange = 0;

// Shipped defaults, not "whatever the page booted with": ?set= and ?date= are
// diagnostics, and the restore button should still land on the authored look.
const codeDefaults: Record<string, unknown> = {
  ...prefixed("cp.", defaultCloudParams() as unknown as Record<string, unknown>),
  ...prefixed("bp.", defaultBeachParams() as unknown as Record<string, unknown>),
  ...prefixed("sp.", {
    ...defaultAtmosphereParams(),
    sunElevation: 19.7,
    sunAzimuth: 226.1,
    sunIntensity: 0.30,
    exposure: 1.22,
    renderScale: 1.0,
    eyeHeight: 0.0017,
    cloudShadow: 0.35,
    crepuscular: 0.85,
    showSand: true,
  }),
  ...prefixed("clock.", { dayOfYear: 264, hour: 16.05, rate: 120, manual: false }),
  ...prefixed("veg.", { enabled: true, windGain: 1 }),
  ...prefixed("grass.", vegetationDefaults as unknown as Record<string, unknown>),
};

// A saved default belongs to the project, not to the browser: it is merged over
// the code defaults and applied here, so a refresh - or a fresh checkout - opens
// on the last signed-off look instead of losing the session. `?set=` still runs
// after this, because a diagnostic override has to beat the saved default.
const bootDefaults: Record<string, unknown> = { ...codeDefaults, ...authoredDefaults.state };
writeState(bootDefaults);

/** Rows the panel exposes as an authored knob, i.e. not simulation or device state. */
function authorableKeys(): string[] {
  const keys: string[] = [];
  for (const group of groups) {
    for (const param of group.params) {
      if (param.kind === "action") continue;
      // Adaptive resolution belongs to the machine the scene was tuned on.
      if (param.key.startsWith("adaptive.")) continue;
      const tracked = typeof param.track === "function" ? param.track() : param.track !== false;
      if (tracked) keys.push(param.key);
    }
  }
  return keys;
}

const saveAuthoredDefaults = async (state: Record<string, unknown>) => {
  const stamp = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  // Store only what differs from the code, so the file stays a short list of
  // deliberate overrides instead of a 100-line dump of every knob - and only
  // for keys the panel calls authored. The raw snapshot also carries grass wind
  // state, the running clock and the adaptive governor, none of which should be
  // pinned into the project: they would drift on every save.
  const overrides: Record<string, unknown> = {};
  for (const key of authorableKeys()) {
    const value = state[key];
    if (value === undefined) continue;
    if (JSON.stringify(codeDefaults[key]) !== JSON.stringify(value)) overrides[key] = value;
  }

  if (authoredDefaults.available) {
    try {
      const response = await fetch(DEFAULTS_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(overrides),
      });
      if (response.ok) {
        authoredDefaults.state = overrides;
        return { ok: true, message: `已写入 ${DEFAULTS_FILE} · ${stamp}` };
      }
    } catch {
      // Fall through to the browser copy below.
    }
    return { ok: false, message: "写入源码失败：开发服务器未响应" };
  }

  try {
    window.localStorage.setItem(DEFAULTS_STORAGE, JSON.stringify(overrides));
    return { ok: true, message: `静态构建无写入通道 · 已存到浏览器 · ${stamp}` };
  } catch {
    return { ok: false, message: "保存失败：浏览器存储不可用" };
  }
};

// Debug-only numeric parameter override, e.g. ?set=sunSpec:0,foamAmount:0.
// Applied before the panel is built, so the initial history entry and the
// defaults diff both see the overridden state.
const setOverride = query.get("set");
if (setOverride) {
  for (const pair of setOverride.split(",")) {
    const [key, raw] = pair.split(":");
    const value = Number(raw);
    if (key in bp && Number.isFinite(value)) {
      bpRaw[key] = value;
    } else if (key in sceneParams && Number.isFinite(value)) {
      spRaw[key] = value;
    } else if (key in cp && Number.isFinite(value)) {
      cpRaw[key] = value;
      clouds.requestReset();
    }
  }
}

// ---------------------------------------------------------------- panel groups
const cloudReset = () => clouds.requestReset();

const waterNotes: Record<string, string> = {
  水体: "BODY",
  主浪: "SWELL",
  中尺度: "MID",
  高频细节: "DETAIL",
  波峰形态: "CREST",
  近岸衔接: "SHOAL",
  拍岸带: "SURF",
  "泡沫 / 湿沙": "FOAM",
  沙滩: "SAND",
};

// The water groups are generated from beach/params.ts, so the code and the UI
// cannot drift apart. Lengths are in metres, colours are sRGB.
const waterGroups: InspectorGroup[] = beachGuiSchema.map((group) => ({
  id: `sea-${group.name}`,
  title: group.name,
  note: waterNotes[group.name],
  collapsed: ["中尺度", "高频细节", "波峰形态", "沙滩"].includes(group.name),
  params: group.controls.map<InspectorParam>((control) => {
    if (control.kind === "color") return seaColor(control.key as string, control.label);
    if (control.kind === "bool") return flagRow("bp.", bpRaw, control.key as string, control.label);
    return seaNum(control.key as string, control.label, control.min, control.max, control.step);
  }),
}));

const groups: InspectorGroup[] = [
  {
    id: "sun",
    title: "昼夜 / 太阳",
    note: "SUN",
    params: [
      // The clock runs, so these two are always moving: they read as "where the
      // simulation is", not as an edit the user made.
      numRow("clock.", clockRaw, "hour", "时刻 (UTC)", 0, 24, 0.01, { after: retimeClock, track: false }),
      numRow("clock.", clockRaw, "dayOfYear", "一年中的第几天", 1, 365, 1, {
        after: retimeClock,
        track: false,
      }),
      numRow("clock.", clockRaw, "rate", "时间流速 (×实时)", 0, 3600, 1),
      flagRow("clock.", clockRaw, "manual", "手动太阳角度"),
      // Derived from the ephemeris unless the sun is pinned by hand.
      skyNum("sunElevation", "太阳高度角", -18, 90, 0.1, {
        visible: () => clock.manual,
        track: () => clock.manual,
      }),
      skyNum("sunAzimuth", "太阳方位角", 0, 360, 0.5, {
        visible: () => clock.manual,
        track: () => clock.manual,
      }),
      skyNum("sunIntensity", "太阳强度", 0, 3, 0.01),
      skyNum("exposure", "曝光", 0.2, 3, 0.01),
      skyNum("eyeHeight", "视点高度", 0.0002, 0.02, 0.0001),
      skyNum("milkyWay", "银河 / 星空强度", 0, 2, 0.01),
    ],
  },
  {
    id: "atmos",
    title: "大气 / 雾",
    note: "ATMOSPHERE",
    params: [
      skyNum("fogDensity", "雾密度", 0, 0.8, 0.005),
      skyNum("fogHeight", "雾层高度 (m)", 40, 1200, 10),
      skyNum("fogMaxDistance", "雾最远距离 (km)", 3, 40, 0.5),
      skyNum("fogSunScatter", "雾中太阳散射", 0, 3, 0.01),
      skyNum("fogGroundScale", "地面/水面雾增益", 0, 6, 0.05),
      skyNum("crepuscular", "云隙丁达尔光", 0, 2, 0.01),
      skyNum("underwaterDensity", "水下雾密度 (1/km)", 0.5, 40, 0.5),
    ],
  },
  {
    id: "cloud-shape",
    title: "云层形态",
    note: "CLOUD SHAPE",
    params: [
      cloudNum("coverage", "覆盖率", 0, 1, 0.01),
      cloudNum("density", "密度", 0, 20, 0.05),
      cloudNum("cloudBottom", "云底高度", 0.2, 6, 0.05),
      cloudNum("cloudTop", "云顶高度", 0.4, 12, 0.05),
      cloudNum("bottomSoftness", "云底柔度", 0.01, 0.6, 0.005),
      cloudNum("topSoftness", "云顶柔度", 0.1, 0.99, 0.005),
      cloudNum("shapeFeatureSize", "团块尺度", 0.3, 12, 0.05),
      cloudNum("detailScale", "细节倍频", 1, 10, 0.05),
      cloudNum("detailStrength", "细节侵蚀", 0, 1, 0.01),
      cloudNum("weatherFeatureSize", "天气图尺度", 5, 120, 1),
    ],
  },
  {
    id: "cloud-light",
    title: "散射 / 自阴影",
    note: "SCATTER",
    collapsed: true,
    params: [
      cloudNum("extinction", "消光系数", 0.1, 4, 0.05),
      cloudNum("scatter", "散射强度", 0, 3, 0.01),
      cloudNum("skyAmbient", "天空环境光", 0, 1.5, 0.01),
    ],
  },
  {
    id: "cloud-wind",
    title: "风",
    note: "WIND",
    params: [
      cloudNum("windDirX", "风向 X", -1, 1, 0.01),
      cloudNum("windDirZ", "风向 Z", -1, 1, 0.01),
      cloudNum("windSpeed", "风速", 0, 1, 0.005),
    ],
  },
  ...waterGroups,
  {
    id: "grass",
    title: "植被 / 草甸",
    note: "GRASS",
    params: [
      flagRow("veg.", vegRaw, "enabled", "显示植被", {
        after: () => beach.setVegetationEnabled(vegetationState.enabled),
      }),
      grassNum("coverage", "覆盖密度", 0.1, 1.5, 0.01),
      grassNum("density", "草密度倍率", 0.4, 2.5, 0.01),
      grassNum("heightScale", "草高 (m)", 0.12, 0.7, 0.005),
      grassNum("widthScale", "草叶宽度", 0.5, 1.8, 0.01),
      grassNum("bladeSegments", "草叶分段", 1, 6, 1, {
        // Rebuilding the blade skeleton on every drag tick would stutter, so it
        // waits for the release. This mirrors the old onFinishChange wiring.
        commit: () => vegetation.grass.setBladeSegments(grassParams.bladeSegments),
      }),
      grassNum("viewDistance", "远景草距离 (m)", 80, 220, 1),
      numRow("veg.", vegRaw, "windGain", "风摆倍率", 0, 2, 0.01, {
        after: () => {
          vegetation.windGain = vegetationState.windGain;
        },
      }),
      {
        key: "action.resetVegetation",
        label: "· 恢复植被默认",
        kind: "action",
        action: resetVegetation,
        done: "植被参数已恢复默认",
      },
    ],
  },
  {
    id: "display",
    title: "显示",
    note: "OVERLAY",
    params: [
      flagRow("sp.", spRaw, "showSand", "显示沙滩"),
      skyNum("cloudShadow", "云影强度", 0, 1, 0.01),
      flagRow("shadow.", shadowTuningRaw, "enabled", "太阳阴影", {
        hint: "地形 / 岩峰 / 海蚀柱投下的实时阴影（浏览器内 ?shadow=0 关闭）",
        after: applyShadow,
      }),
      numRow("shadow.", shadowTuningRaw, "strength", "阴影强度", 0, 1, 0.01, { after: applyShadow }),
      // Resolution and distance reallocate / refit every cascade, so they wait for
      // the release instead of running on every drag tick.
      numRow("shadow.", shadowTuningRaw, "mapSize", "阴影分辨率", 512, 4096, 512, {
        hint: "每级级联贴图边长；越大越锐利，显存与带宽按平方增长",
        commit: applyShadow,
      }),
      numRow("shadow.", shadowTuningRaw, "distance", "阴影距离 (km)", 0.3, 6, 0.1, {
        hint: "最远一级级联的边界；这个范围之外不再有阴影",
        commit: applyShadow,
      }),
    ],
  },
  {
    id: "perf",
    title: "性能",
    note: "PERFORMANCE",
    collapsed: true,
    params: [
      cloudNum("resolutionScale", "渲染分辨率", 0.2, 1, 0.05, { after: cloudReset }),
      cloudNum("steps", "主步数", 16, 160, 1, { after: cloudReset }),
      cloudNum("lightSteps", "光照步进", 1, 10, 1, { after: cloudReset }),
      cloudNum("maxDistance", "最大距离", 5, 300, 1),
      cloudNum("temporalBlend", "时域累积", 0, 0.98, 0.01),
      skyNum("renderScale", "画布分辨率", 0.4, 1.5, 0.05, {
        // A deliberate choice by the user wins over the governor, permanently for
        // this session: silently dragging the slider back would be worse than any
        // frame rate. The resize itself waits for the release - every target is
        // reallocated, and doing that per drag tick would stutter the whole scene.
        after: () => {
          adaptive.enabled = false;
        },
        commit: () => resize(),
      }),
      flagRow("adaptive.", adaptive as unknown as MixedState, "enabled", "自适应分辨率", {
        hint: "按帧时间自动调整画布分辨率",
      }),
    ],
  },
];

// The scanned massif keeps its own tuning set - rock brightness, lichen,
// snow line, the four texture tilings and its light/fog gains. Moss *geometry*
// is not part of the beach integration (the backing plane + blocks carry the
// moss in their material), so those rows are not here.
if (massifEnabled) {
  groups.push(
    {
      id: "massif-rock",
      title: "岩峰 · 岩壁",
      note: "SCAN MASSIF",
      params: [
        massifNum("brightness", "岩壁明度", 0.55, 1.6, 0.01),
        massifNum("detail", "岩面细节", 0.4, 1.5, 0.01),
        massifNum("rockDetail", "岩面颗粒强度", 0, 1, 0.01),
        // 0 = only the scan's fine grain, 1 = the raw scan (blocky patches show).
        massifNum("scanLow", "扫描低频保留", 0, 1, 0.01),
        // 0 = only the scan's fine grain, 1 = the raw scan (blocky patches show).
        massifNum("scanLow", "扫描低频保留", 0, 1, 0.01),
        massifNum("lichen", "地衣强度", 0, 1.6, 0.01),
        massifNum("mossCoverage", "苔藓覆盖", 0, 1.5, 0.01),
        massifColor("mossTint", "苔藓颜色"),
        massifColor("mossDryTint", "干苔颜色"),
      ],
    },
    {
      id: "massif-weather",
      title: "岩峰 · 积雪与贴图",
      note: "SNOW / TILING",
      collapsed: true,
      params: [
        massifNum("snowLine", "雪线 (m)", 120, 420, 1),
        massifNum("snowAmount", "积雪强度", 0, 1, 0.01),
        massifNum("rockTile", "岩面平铺", 0.015, 0.25, 0.001),
        massifNum("rockTile2", "细节平铺", 0.05, 0.6, 0.005),
        massifNum("lichenTile", "地衣平铺", 0.1, 2, 0.01),
        massifNum("mossTile", "苔藓平铺", 0.1, 1.5, 0.01),
      ],
    },
    {
      id: "massif-light",
      title: "岩峰 · 光照 / 雾",
      note: "MASSIF LIGHT",
      collapsed: true,
      params: [
        massifNum("sunGain", "阳光强度 ×", 0, 3, 0.01),
        massifNum("ambientGain", "环境光 ×", 0, 3, 0.01),
        massifNum("fogGain", "雾浓度 ×", 0, 3, 0.01),
      ],
    }
  );
}

// The experience page has no parameter panel at all: not even a collapsed one.
// A no-op stand-in keeps the frame loop's refresh calls untouched and avoids
// restoring a browser-local snapshot that would fight the authored coast look.
const panel: Pick<InspectorPanel, "refresh"> = walkMode
  ? { refresh: () => {} }
  : new InspectorPanel({
  kicker: "REYNISFJARA / INSPECTOR",
  title: "参数 · 黑沙滩与体积云",
  storageKey: "scene-gaint:coast",
  groups,
  read: readState,
  write: writeState,
  factory: bootDefaults,
  saveDefaults: saveAuthoredDefaults,
  saveHint: authoredDefaults.available
    ? `把当前参数写为新的默认值（写入 ${DEFAULTS_FILE}）`
    : "把当前参数写为新的默认值（存入浏览器，静态构建无写入通道）",
});

// A saved panel snapshot can restore its own clock hour, so the debug override is
// re-applied after the panel has loaded its state.
if (hourOverride !== null) {
  clock.hour = hourOverride;
  clock.rate = 0;
  simEpoch = epochFrom(clock.dayOfYear, clock.hour);
}

// The first build of the panel kept its "save as default" copy in the browser.
// Now that the project file is the home for it, carry such a copy across once -
// after the groups exist, because the write only persists authored keys.
if (authoredDefaults.migrate) void saveAuthoredDefaults(bootDefaults);

// ---------------------------------------------------------------- sun & sky

const sunDir = new THREE.Vector3();
const sunColor = new THREE.Color();
const _sunTrans = new THREE.Color();
// underwater in-scatter tint, rebuilt from the water palette every frame
const underShallow = new THREE.Color();
const underDeep = new THREE.Color();
const underTint = new THREE.Color();
let underShallowHex = "";
let underDeepHex = "";

/**
 * Bearing -> scene direction.
 *
 * The coastline in this scene runs along Z with the open water toward +X. On
 * Reynisfjara the Atlantic is to the south-southwest, roughly bearing 190, so
 * scene +X is that bearing. The astronomy modules all speak true compass bearings
 * and the star matrix is built in the standard +X east / -Z north frame, so this
 * constant is the only place the two frames are joined - every direction handed to
 * a shader goes through here, and the star sphere is rotated by the same offset.
 */
const SEA_BEARING = 190;
const COMPASS_TO_WORLD_DEG = 90 - SEA_BEARING;
const COMPASS_TO_WORLD_YAW = -THREE.MathUtils.degToRad(COMPASS_TO_WORLD_DEG);

function bearingToSceneDir(altDeg: number, bearingDeg: number, out: THREE.Vector3): THREE.Vector3 {
  return horizontalToDirection(altDeg, bearingDeg + COMPASS_TO_WORLD_DEG, out) as THREE.Vector3;
}

const _galNorth = new THREE.Vector3();
const _galCenter = new THREE.Vector3();
const _eqToScene = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);
/** Projected position of the sun, for the cloud-gap shaft integral. */
const _sunWorld = new THREE.Vector3();
const _sunScreen = new THREE.Vector3();

/** Darkness of the sky, 0 in daylight, 1 once the sun is well below the horizon. */
let nightFactor = 0;
/** Luminance of the direct beam after atmospheric extinction, 0..1. */
let beamLum = 1;

function updateAstronomy(dt: number): void {
  if (clock.rate > 0) simEpoch += dt * 1000 * clock.rate;
  simDate.setTime(simEpoch);
  const date = simDate;
  const hour = ((simEpoch / 3600000) % 24 + 24) % 24;
  clock.hour = hour;
  clock.dayOfYear = dayOfYear(date);

  const jd = julianDay(date);
  const lst = gmst(jd) + REYNISFJARA.longitude;

  // --- sun
  const sun = sunPosition(date, REYNISFJARA.latitude, REYNISFJARA.longitude);
  if (!clock.manual) {
    sceneParams.sunElevation = sun.altitude;
    sceneParams.sunAzimuth = sun.azimuth;
  }
  bearingToSceneDir(sceneParams.sunElevation, sceneParams.sunAzimuth, sunDir);

  // Sun colour is the atmosphere's own transmittance, normalised to a hue. It is
  // the same integral the sky scatters, so the disc, the cloud rims and the
  // glints on the water go through the same sequence of colours instead of through
  // a hand-picked "warm at sunset" lerp.
  sunTransmittance(sceneParams.sunElevation, _sunTrans);
  const maxChan = Math.max(_sunTrans.r, _sunTrans.g, _sunTrans.b, 1e-4);
  sunColor.setRGB(_sunTrans.r / maxChan, _sunTrans.g / maxChan, _sunTrans.b / maxChan);
  // A low sun is also a dimmer sun: the beam has lost most of its energy, not just
  // its blue. A square root keeps the fall-off visible without crushing daylight.
  const beamLumLocal = Math.pow(
    THREE.MathUtils.clamp(
      0.2126 * _sunTrans.r + 0.7152 * _sunTrans.g + 0.0722 * _sunTrans.b,
      0,
      1
    ),
    0.5
  );
  beamLum = beamLumLocal;

  nightFactor = 1 - THREE.MathUtils.smoothstep(sceneParams.sunElevation, -12, -2);

  // --- moon
  const moon = moonPosition(date, REYNISFJARA.latitude, REYNISFJARA.longitude);
  bearingToSceneDir(moon.altitude, moon.azimuth, atmo.uMoonDir.value as THREE.Vector3);
  const moonUp = THREE.MathUtils.smoothstep(moon.altitude, -2, 8);
  const moonLight = moon.illuminated * moonUp * nightFactor;
  atmo.uMoonLight.value = moonLight * 0.9;
  atmo.uMoonAngularRadius.value = THREE.MathUtils.degToRad(moon.angularRadius);

  // --- stars
  // Faint stars survive dusk longer than bright ones only in the sense that the
  // bright ones appear first, so the whole field fades together and the first
  // thing you see is Sirius, not a uniform sprinkle. A bright moon lifts the sky
  // background and washes the faint end out.
  const moonWash = 1 - 0.62 * moon.illuminated * moonUp;
  starField.setOpacity(nightFactor * moonWash);
  starField.setOrientation(REYNISFJARA.latitude, lst);
  starField.object.rotation.y = COMPASS_TO_WORLD_YAW;
  starField.object.updateMatrixWorld();

  // --- galactic frame, for the Milky Way band in the sky shader
  equatorialToSceneMatrix(REYNISFJARA.latitude, lst, _eqToScene);
  _galNorth
    .copy(starEquatorialVector(GALACTIC_NORTH_POLE.ra, GALACTIC_NORTH_POLE.dec, 1))
    .applyMatrix4(_eqToScene)
    .applyAxisAngle(UP, COMPASS_TO_WORLD_YAW)
    .normalize();
  _galCenter
    .copy(starEquatorialVector(GALACTIC_CENTER.ra, GALACTIC_CENTER.dec, 1))
    .applyMatrix4(_eqToScene)
    .applyAxisAngle(UP, COMPASS_TO_WORLD_YAW)
    .normalize();
  (atmo.uGalNorth.value as THREE.Vector3).copy(_galNorth);
  (atmo.uGalCenter.value as THREE.Vector3).copy(_galCenter);
  atmo.uMilkyWay.value = sceneParams.milkyWay;

  // --- hand the result to the sky pass
  // The sun's visibility is not the same for every receiver: the beach is in
  // shadow as soon as the disc touches the horizon, while the 2-4.5 km cloud deck
  // still catches the light for a couple more degrees.
  const skyFade = THREE.MathUtils.smoothstep(sceneParams.sunElevation, -2.0, 2.0);
  skyMat.uniforms.uSunIntensity.value = sceneParams.sunIntensity * skyFade * beamLum;
  skyMat.uniforms.uSunColor.value.copy(sunColor);
  skyMat.uniforms.uSunDir.value.copy(sunDir);
  skyMat.uniforms.uExposure.value = sceneParams.exposure;
}

/** Direct sun still reaching the cloud deck (seen from 3 km, the horizon dips). */
function cloudSunIntensity(): number {
  return sceneParams.sunIntensity * THREE.MathUtils.smoothstep(sceneParams.sunElevation, -4.0, 0.0) * beamLum;
}

/** Direct sun still reaching the beach: gone once the disc is below the horizon. */
function groundSunIntensity(): number {
  return sceneParams.sunIntensity * THREE.MathUtils.smoothstep(sceneParams.sunElevation, -1.0, 3.0);
}

// ---------------------------------------------------------------- resize

function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5) * sceneParams.renderScale);
  renderer.setSize(w, h);
  const size = renderer.getDrawingBufferSize(_drawBufferSize);
  sceneRT.setSize(size.x, size.y);
  // Half-res SSR source: the waves blur the reflection anyway, and the copy is
  // one fullscreen pass per frame.
  ssrRT.setSize(
    Math.max(2, Math.round(size.x * 0.5)),
    Math.max(2, Math.round(size.y * 0.5))
  );
  postMat.uniforms.uResolution.value.set(size.x, size.y);
  // A star is a point sprite, so its size is in device pixels: without this the
  // whole catalogue swells on a 1.5x canvas and the magnitude hierarchy collapses.
  starField.setPixelRatio(renderer.getPixelRatio());
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}

window.addEventListener("resize", resize);

// ---------------------------------------------------------------- loop

const hud = document.getElementById("hud")!;
const hudBody = document.getElementById("hud-body")!;
const hudGlance = document.getElementById("hud-glance")!;
const hudToggle = document.getElementById("hud-toggle") as HTMLButtonElement | null;
let last = performance.now();
let fpsSmooth = 0;
let msSmooth = 0;
let lastSunIntensity = Number.NaN;
let lastExposure = Number.NaN;
let lastHudAt = -Infinity;
let lastGuiSyncAt = -Infinity;

// The HUD collapses the same way the inspector does: one click (or P) turns it
// into a one-line fps pill. A collapsed HUD also stops rebuilding its markup six
// times a second, which is the point of a perf readout you are not reading.
let hudCollapsed = false;
function setHudCollapsed(collapsed: boolean) {
  hudCollapsed = collapsed;
  document.body.classList.toggle("hud-collapsed", collapsed);
  if (hudToggle) {
    hudToggle.setAttribute("aria-expanded", String(!collapsed));
    hudToggle.title = collapsed ? "展开性能面板（P）" : "收起性能面板（P）";
    hudToggle.setAttribute("aria-label", collapsed ? "展开性能面板" : "收起性能面板");
  }
  if (collapsed) hudGlance.textContent = `${fpsSmooth.toFixed(1)} fps`;
  else lastHudAt = -Infinity; // repaint the body on the next tick
}
hudToggle?.addEventListener("click", () => setHudCollapsed(!hudCollapsed));

// Presentation mode: one button (or H) strips the walk link, the HUD and the
// inspector so the frame can be shown or captured clean. The button itself
// stays behind at low opacity - a completely invisible switch would leave no
// way back for someone who does not know the shortcut.
const uiToggle = document.getElementById("ui-toggle") as HTMLButtonElement | null;
const uiToggleLabel = uiToggle?.querySelector<HTMLElement>(".ui-toggle-label") ?? null;
function setUiHidden(hidden: boolean) {
  document.body.classList.toggle("ui-hidden", hidden);
  if (!uiToggle) return;
  uiToggle.setAttribute("aria-pressed", String(hidden));
  uiToggle.title = hidden ? "显示界面（H）" : "隐藏界面（H）";
  uiToggle.setAttribute("aria-label", hidden ? "显示界面" : "隐藏界面");
  if (uiToggleLabel) uiToggleLabel.textContent = hidden ? "显示界面" : "隐藏界面";
}
uiToggle?.addEventListener("click", () => {
  setUiHidden(!document.body.classList.contains("ui-hidden"));
});
window.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement | null;
  // Never steal the key while a parameter field has focus.
  if (target && (target.tagName === "INPUT" || target.tagName === "SELECT" || target.isContentEditable)) return;
  if (event.key === "p" || event.key === "P") setHudCollapsed(!hudCollapsed);
  if (uiToggle && (event.key === "h" || event.key === "H")) {
    event.preventDefault();
    setUiHidden(!document.body.classList.contains("ui-hidden"));
  }
});

// The temporal cloud history is only valid while the shape parameters are
// unchanged. This used to build and compare a joined string every frame; the
// numeric compare is allocation-free and does exactly the same test.
const cloudSignature = new Float64Array(16);
const lastCloudSignature = new Float64Array(16).fill(Number.NaN);
function cloudParamsChanged(): boolean {
  cloudSignature[0] = cp.coverage;
  cloudSignature[1] = cp.density;
  cloudSignature[2] = cp.cloudBottom;
  cloudSignature[3] = cp.cloudTop;
  cloudSignature[4] = cp.shapeFeatureSize;
  cloudSignature[5] = cp.detailScale;
  cloudSignature[6] = cp.detailStrength;
  cloudSignature[7] = cp.weatherFeatureSize;
  cloudSignature[8] = cp.extinction;
  cloudSignature[9] = cp.scatter;
  cloudSignature[10] = cp.skyAmbient;
  cloudSignature[11] = cp.bottomSoftness;
  cloudSignature[12] = cp.topSoftness;
  cloudSignature[13] = cp.maxDistance;
  cloudSignature[14] = cp.planetRadius;
  cloudSignature[15] = cp.temporalBlend;
  let changed = false;
  for (let i = 0; i < cloudSignature.length; i++) {
    if (cloudSignature[i] !== lastCloudSignature[i]) {
      changed = true;
      lastCloudSignature[i] = cloudSignature[i];
    }
  }
  return changed;
}

// The cloud buffer bakes the sun colour into it, so changing the sun has to
// discard the temporal history instead of smearing the previous lighting.
// Elevation and azimuth are deliberately absent: with a running clock they change
// every frame, and resetting on every frame would throw the accumulation away and
// leave the sky as raw ray-march noise. They are handled by the angular threshold
// below instead, which only pays for a reset once the sun has actually moved.
/** cos(1 degree): the sun has swept far enough that the baked lighting is stale. */
const SUN_DRIFT_COS = Math.cos(THREE.MathUtils.degToRad(1.0));
const _lastCloudSunDir = new THREE.Vector3(0, 1, 0);
function sunDriftedTooFar(): boolean {
  return _lastCloudSunDir.dot(sunDir) < SUN_DRIFT_COS;
}

/** Frames left before the loop stops; Infinity keeps it running. */
let frameBudget = Number.POSITIVE_INFINITY;

function frame(now: number) {
  if (frameBudget > 0) {
    frameBudget--;
    if (frameBudget > 0) requestAnimationFrame(frame);
  } else {
    requestAnimationFrame(frame);
  }

  prof.beginFrame();

  const frameMs = now - last;
  const dt = Math.min(frameMs / 1000, 0.1);
  last = now;

  if (adaptive.enabled) {
    // A frame longer than 200 ms is a stall - a tab switch, a shader compile, a
    // resize - not the steady-state cost, so it must not drag the median.
    if (frameMs > 0 && frameMs < 200) _adaptSamples.push(frameMs);
    if (now - _adaptLastChange > 900 && _adaptSamples.length >= 20) {
      _adaptSamples.sort((a, b) => a - b);
      const medianMs = _adaptSamples[_adaptSamples.length >> 1];
      _adaptSamples.length = 0;
      let next = sceneParams.renderScale;
      if (medianMs > adaptive.dropAboveMs) {
        next = Math.max(adaptive.min, Math.round((next - 0.1) * 100) / 100);
      } else if (medianMs < adaptive.releaseUnderMs) {
        next = Math.min(adaptive.max, Math.round((next + 0.1) * 100) / 100);
      }
      if (next !== sceneParams.renderScale) {
        sceneParams.renderScale = next;
        _adaptLastChange = now;
        // A row refresh only reads the state into the widget; it fires no
        // `set`, so the slider's "the user chose this" handler stays quiet.
        panel.refresh(["sp.renderScale"]);
        resize();
      }
    }
  }

  // The walk page owns input and camera motion; hand it the frame before any
  // camera-dependent uniform, reflection or shadow work happens.
  if (walkMode) {
    walkBridge.update?.(dt, now, debugFrozenTime ?? now * 0.001);
  } else {
  const speed = (flying ? (keys.has("ShiftLeft") ? 0.25 : 0.055) : keys.has("ShiftLeft") ? 0.02 : 0.004) * dt;
  const forward = _forward.set(0, 0, -1).applyQuaternion(camera.quaternion);
  const right = _right.set(1, 0, 0).applyQuaternion(camera.quaternion);
  if (!flying) {
    forward.y = 0;
    right.y = 0;
  }
  forward.normalize();
  right.normalize();
  if (keys.has("KeyW")) camera.position.addScaledVector(forward, speed);
  if (keys.has("KeyS")) camera.position.addScaledVector(forward, -speed);
  if (keys.has("KeyA")) camera.position.addScaledVector(right, -speed);
  if (keys.has("KeyD")) camera.position.addScaledVector(right, speed);
  if (flying) {
    if (keys.has("KeyE")) camera.position.y += speed;
    if (keys.has("KeyQ")) camera.position.y -= speed;
  }

  if (!flying) {
    // walk on the sand, and let the camera wade a little below sea level
    const groundY = Math.max(beach.height(camera.position.x, camera.position.z), -0.0006);
    camera.position.y = groundY + sceneParams.eyeHeight;
  }
  }

  updateAstronomy(dt);

  if (cloudParamsChanged()) clouds.requestReset();
  if (sceneParams.sunIntensity !== lastSunIntensity || sceneParams.exposure !== lastExposure) {
    lastSunIntensity = sceneParams.sunIntensity;
    lastExposure = sceneParams.exposure;
    clouds.requestReset();
  }
  if (sunDriftedTooFar()) {
    _lastCloudSunDir.copy(sunDir);
    clouds.requestReset();
  }

  // The clock sliders follow the simulation while it runs, so the panel always
  // shows the instant the sky was computed for. Touching the DOM costs a layout;
  // 10 Hz is visually indistinguishable from every frame and only two rows are
  // written, so the render loop does not pay for the other ~90 controls.
  if (clock.rate > 0 && !clock.manual && now - lastGuiSyncAt > 100) {
    lastGuiSyncAt = now;
    panel.refresh(["clock.hour", "clock.dayOfYear"]);
  }

  // Push the atmosphere state into the uniforms shared by every pass.
  atmo.uSunElevation.value = sceneParams.sunElevation;
  atmo.uFogDensity.value = sceneParams.fogDensity;
  atmo.uFogScaleHeight.value = sceneParams.fogHeight * 0.001;
  atmo.uFogMaxDistance.value = sceneParams.fogMaxDistance;
  atmo.uFogSunScatter.value = sceneParams.fogSunScatter;
  atmo.uFogGroundScale.value = sceneParams.fogGroundScale;
  atmo.uUnderwaterDensity.value = sceneParams.underwaterDensity;
  atmo.uUnderwater.value = camera.position.y < 0 ? 1 : 0;
  // Underwater in-scatter follows the water palette, so the fog always matches
  // the sea colour the demo is tuned to. Re-parsing the CSS colours every frame
  // was measurable DOM/colour work for values that only change in the GUI.
  if (bp.shallowColor !== underShallowHex) {
    underShallowHex = bp.shallowColor;
    underShallow.setStyle(underShallowHex);
  }
  if (bp.deepColor !== underDeepHex) {
    underDeepHex = bp.deepColor;
    underDeep.setStyle(underDeepHex);
  }
  underTint.copy(underShallow).lerp(underDeep, 0.55);
  atmo.uUnderwaterTint.value.copy(underTint);

  camera.updateMatrixWorld();
  _invViewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).invert();
  _sunWorld.copy(camera.position).addScaledVector(sunDir, 10);
  _sunScreen.copy(_sunWorld).project(camera);
  skyMat.uniforms.uSunUv.value.set(_sunScreen.x * 0.5 + 0.5, _sunScreen.y * 0.5 + 0.5);
  skyMat.uniforms.uCrepuscular.value = sceneParams.crepuscular;

  const t0 = performance.now();
  prof.begin("clouds");
  if (perfFlags.clouds) clouds.render(camera, sunDir, sunColor, cloudSunIntensity(), dt);
  prof.end();
  const t1 = performance.now();

  // Pre-bake one face of the reflection sky cube. This MUST follow the cloud
  // pass: it reuses the sun / wind / density uniforms that render() just pushed,
  // which is what makes the baked deck identical to the one overhead. One face
  // per frame = the whole cube refreshes every 6 frames (10 Hz at 60 fps) for
  // 1/6 of a face-bake of cost. The cube is world-oriented, so looking around
  // never invalidates it - only wind drift, the sun's arc and the sliders do.
  if (perfFlags.skyCube) {
    prof.begin("skyCube");
    const scT = perfMode ? performance.now() : 0;
    skyCube.update(clouds, camera, sunDir, perfFlags.clouds);
    if (perfMode) {
      skyCubeMs = skyCubeMs * 0.9 + (performance.now() - scT) * 0.1;
      skyCubeFrame++;
      if ((skyCubeFrame & 31) === 0) console.info(`[skyCube] ${skyCubeMs.toFixed(2)} ms/frame`);
    }
    prof.end();
  }

  const waterTime = debugFrozenTime ?? now * 0.001;
  const groundSun = groundSunIntensity();
  shadowState.weather = clouds.weatherTexture;
  shadowState.offset = clouds.drift;
  shadowState.feature = cp.weatherFeatureSize;
  shadowState.coverage = cp.coverage;
  shadowState.strength = sceneParams.cloudShadow;
  shadowState.midAlt = (cp.cloudBottom + cp.cloudTop) * 0.5;
  shadowState.sandVisible = sceneParams.showSand;
  shadowState.windX = cp.windDirX;
  shadowState.windZ = cp.windDirZ;
  shadowState.windSpeed = cp.windSpeed;
  skyMat.uniforms.uClouds.value = clouds.texture;
  skyMat.uniforms.uInvViewProj.value.copy(_invViewProj);
  skyMat.uniforms.uCamPos.value.copy(camera.position);
  skyMat.uniforms.uResolution.value.set(canvas.width, canvas.height);
  starField.setClouds(clouds.texture, canvas.width, canvas.height);

  beach.update(camera, sunDir, sunColor, groundSun, sceneParams.exposure, waterTime, shadowState, canvas.height);

  // The massif shares the beach sun. Its shaders work in metres, so the fog
  // density is converted from per-km and the camera is handled inside update().
  if (massif) {
    // Keep the rock's hand-off colour locked to the meadow it meets. Only touches
    // the THREE.Color when the GUI value actually changes.
    if (bp.grassColor !== massifGroundHex) {
      massifGroundHex = bp.grassColor;
      massif.uniforms.uHostGroundColor?.value.setStyle(massifGroundHex);
    }
    // Ambient, fog colour, fog density and the day/night ramp now all come from the
    // atmosphere uniforms the massif shares with the sand (HOST_ATMO), so there is
    // nothing to approximate here any more - only the panel gains, which the
    // shader applies itself. `groundSun` is the same direct-sun term the beach
    // terrain uses, so rock and sand are lit by one number.
    massif.update(camera, sunDir, sunColor, groundSun, sceneParams.exposure);
  }

  // Sun shadows, built from this frame's eye and sun. Before the reflection pass
  // on purpose: the mirror samples the same beach, and a map published after it
  // would land one frame late in the sea.
  if (perfMode) shadow.setGroupEnabled("blocks", perfFlags.shadowBlocks);
  prof.begin("shadow");
  shadow.update(beachScene, camera, sunDir);
  prof.end();

  renderer.autoClear = false;

  // Ablation switches (dev only). They have to be applied AFTER setReflectionPass
  // and beach.update, both of which set visibility every frame.
  if (perfMode) {
    beach.water.visible = perfFlags.water;
    beach.waterFar.visible = perfFlags.waterFar;
    beach.terrain.visible = perfFlags.terrain && sceneParams.showSand;
  }

  renderer.setRenderTarget(sceneRT);
  renderer.clear();
  // Opaque ground and props first. The sky is then drawn at the far plane with
  // the depth test on, so it only shades the pixels that are still empty; the
  // transparent shells follow and blend against the same sky/ground as before.
  prof.begin("beach");
  beach.setOpaquePass(true);
  renderer.render(beachScene, camera);
  beach.setOpaquePass(false);
  prof.end();
  prof.begin("sky");
  if (perfFlags.sky) renderer.render(skyScene, skyCamera);
  prof.end();

  // Screen-space reflection source: copy the opaque frame (colour + distance)
  // before the water pass. The water draws INTO sceneRT, so it cannot sample
  // sceneRT itself; the half-res copy is a separate target and perfectly legal.
  // It MUST run after the opaque pass has initialised sceneRT's colour and depth
  // attachments: sampling the 1x1 depth texture before its first setup left the
  // driver with a 1x1 depth attachment on a 875x612 target ("attachments are not
  // all the same size") and the whole frame went black.
  // `?ssr=0` is the A/B switch; default on.
  prof.begin("ssr");
  if (ssrOn && atmo.uUnderwater.value < 0.5 && perfFlags.reflection) {
    ssrMat.uniforms.uScene.value = sceneRT.texture;
    ssrMat.uniforms.uDepth.value = sceneRT.depthTexture;
    ssrMat.uniforms.uInvProj.value.copy(camera.projectionMatrixInverse);
    ssrMat.uniforms.uViewToWorld.value.copy(camera.matrixWorld);
    renderer.setRenderTarget(ssrRT);
    renderer.clear();
    renderer.render(ssrScene, ssrCamera);
    renderer.setRenderTarget(sceneRT);
    ssrViewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    beach.setSsr(ssrRT.texture, ssrViewProj, 1);
  } else {
    beach.setSsr(null, ssrViewProj, 0);
  }
  prof.end();

  prof.begin("beachWater");
  beach.setWaterPass(true);
  // The mountain is opaque and already in the depth buffer from the pass above,
  // so drawing it again in the water pass costs ~270 draw calls and 8 M triangles
  // for fragments the depth test throws away. It is not part of Beach, so
  // setWaterPass does not hide it - this does.
  massif?.setVisible(false);
  renderer.render(beachScene, camera);
  massif?.setVisible(true);
  beach.setWaterPass(false);
  prof.end();
  renderer.setRenderTarget(null);
  renderer.clear();
  postMat.uniforms.uScene.value = sceneRT.texture;
  postMat.uniforms.uUnderwater.value = atmo.uUnderwater.value;
  postMat.uniforms.uTime.value = now * 0.001;
  prof.begin("post");
  if (perfFlags.post) renderer.render(postScene, postCamera);
  prof.end();
  renderer.autoClear = true;
  prof.endFrame();
  const t2 = performance.now();

  msSmooth = msSmooth * 0.9 + (t1 - t0) * 0.1;
  fpsSmooth = fpsSmooth * 0.9 + (1 / Math.max(dt, 1e-4)) * 0.1;

  // Rebuilding the HUD parses HTML and invalidates layout. Six updates a second
  // are already faster than the eye can read; doing it every frame only steals
  // time from the renderer. Collapsed, only the fps glance is written.
  if (!walkMode && now - lastHudAt >= 150) {
    lastHudAt = now;
    if (hudCollapsed) {
      hudGlance.textContent = `${fpsSmooth.toFixed(1)} fps`;
    } else {
      const dw = renderer.getDrawingBufferSize(_drawBufferSize);
      const groundAtCam = beach.height(camera.position.x, camera.position.z);
      const hh = Math.floor(clock.hour);
      const mm = Math.floor((clock.hour - hh) * 60);
      const dateLabel = simDate.toISOString().slice(0, 10);
      hudBody.innerHTML =
        `<b>${fpsSmooth.toFixed(1)} fps</b>   ${(1000 / Math.max(fpsSmooth, 1e-3)).toFixed(1)} ms\n` +
        `时刻 ${dateLabel} ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")} UTC` +
        `   ${clock.rate > 0 ? `×${clock.rate.toFixed(0)}` : "已暂停"}\n` +
        `太阳  高度 ${sceneParams.sunElevation.toFixed(1)}°  方位 ${sceneParams.sunAzimuth.toFixed(0)}°\n` +
        `夜空  ${(nightFactor * 100).toFixed(0)}%  银河 ${sceneParams.milkyWay.toFixed(2)}\n` +
        `体积云 pass   ${msSmooth.toFixed(2)} ms\n` +
        `画布          ${dw.x}×${dw.y}\n` +
        `云层分辨率   ${Math.round(dw.x * cp.resolutionScale)}×${Math.round(dw.y * cp.resolutionScale)}\n` +
        `站位离海岸   ${(groundAtCam * 1000).toFixed(1)} m\n` +
        `合成 pass     ${(t2 - t1).toFixed(2)} ms\n` +
        (flying ? `<b>飞行模式</b>  W/S 前后 · E/Q 升降 · Shift 加速 · 双击空格退出\n` : ``) +
        `拖拽看四周 · WASD 移动 · 双击空格进入飞行 · P 收起性能面板 · H 隐藏界面`;
    }
  }
}

if (debugUIHidden) setUiHidden(true);

if (debugCam && debugCam.length >= 5 && debugCam.every(Number.isFinite)) {
  const [dx, dz, dy, dYaw, dPitch] = debugCam;
  camera.position.set(dx * 0.001, dy * 0.001, dz * 0.001);
  yaw = THREE.MathUtils.degToRad(dYaw);
  pitch = THREE.MathUtils.degToRad(dPitch);
  applyCameraRotation();
  flying = true;
}

resize();
if (!debugCam) {
  camera.position.y = beach.height(camera.position.x, camera.position.z) + sceneParams.eyeHeight;
}

// Profiling hooks. Only on ?perf=1; nothing is allocated otherwise.
if (perfMode) {
  (window as unknown as Record<string, unknown>).__dev = {
    prof,
    flags: perfFlags,
    cp,
    bp,
    sceneParams,
    renderer,
    clouds,
    beach,
    camera,
    starField,
    skyMat,
    /** Has the scanned massif finished loading and linking its programs? */
    massifReady: () => massif !== null,
    /** Live scene + massif assembly, for probes that count draw work. */
    scene: beachScene,
    massif: () => massif,
    shadow,
    /** Read back one cascade so a probe can tell "empty map" from "wrong math". */
    shadowProbe: (index = 1, count = 4096) => shadow.probe(index, count),
    /** Size of the canvas / the cloud buffer, so a probe can report the work area. */
    sizes: () => {
      const dw = renderer.getDrawingBufferSize(new THREE.Vector2());
      return {
        canvas: [dw.x, dw.y],
        pr: renderer.getPixelRatio(),
        cloud: [Math.round(dw.x * cp.resolutionScale), Math.round(dw.y * cp.resolutionScale)],
        refl: [Math.round(dw.x * 0.5), Math.round(dw.y * 0.5)],
        gpuTiming: prof.timed,
      };
    },
    /**
     * Swap the dense patch for a different tessellation at runtime. Timing two
     * builds in separate page loads is useless on a laptop GPU (clock drift
     * alone moves the frame 2x), so the A/B has to happen inside one load.
     */
    retessellate: (segs: number) => {
      const geo = new THREE.PlaneGeometry(NEAR_SIZE, NEAR_SIZE, segs, segs);
      geo.rotateX(-Math.PI / 2);
      const cell = new Float32Array(geo.getAttribute("position").count).fill((NEAR_SIZE / segs) * 1000);
      geo.setAttribute("aCell", new THREE.BufferAttribute(cell, 1));
      beach.water.geometry.dispose();
      beach.water.geometry = geo;
      return { segs, tris: (segs * segs * 2).toLocaleString() };
    },
    /**
     * Internal resolution, for the same reason: the only honest measure of what
     * resolution costs is an A/B inside one page load. Goes through the same
     * path the GUI slider and the governor use, so render targets are resized.
     */
    setRenderScale: (v: number) => {
      adaptive.enabled = false;
      sceneParams.renderScale = v;
      panel.refresh(["sp.renderScale"]);
      resize();
      return v;
    },
  };
}

// Everything is compiled and the first frame is about to be drawn; only now is
// it honest to remove the loading banner.
paintProgress(1, "完成", "首帧渲染");
await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
loadingEl.classList.add("done");
// The UI switch belongs to the finished frame, not to the loading banner.
document.body.classList.add("ui-ready");

// The experience page wires its controller, effects and chrome here: the world
// is fully built, the loading banner is gone, and the first frame has not been
// scheduled yet (that happens at the very bottom of this module).
if (walkMode) {
  walkBridge.onReady?.({
    camera,
    renderer,
    beach,
    beachScene,
    sceneUniforms,
    clouds,
    clock,
    sceneParams,
    resize,
  });
}

// ---------------------------------------------------------------- beach detail
/**
 * Compile the full sand and water fragment stages, one program at a time.
 *
 * `BEACH_COMMON` is ~105 KB of GLSL and both beach programs pull all of it, so the
 * driver can spend tens of seconds - or never finish - linking the fragment stage.
 * The beach therefore runs on the placeholder stages (`Beach`/`liteFragment`) from
 * the first frame. This builds a twin material per stage with the real fragment
 * source, waits for the driver to report each program ready, and only then copies
 * the source into the material that is already rendering: at that point the program
 * is in three's cache and the swap costs no compile.
 *
 * Splitting terrain from water is what gives the progress bar something to show -
 * two big waits instead of one opaque one. Returns false (and leaves the
 * placeholders in place) when either link misses its budget, which is the only
 * honest outcome on a driver that cannot build them.
 */
async function compileBeachDetail(budgetMs: number): Promise<boolean> {
  // The walk page patches the full stages on the way in (snowfield + wading
  // ripples). On the main page the hook is absent and these are the originals.
  const hook = walkBridge.fragmentHook;
  const terrainFragment = hook ? hook("terrain", TERRAIN_FRAGMENT) : TERRAIN_FRAGMENT;
  const waterFragment = hook ? hook("water", WATER_FRAGMENT) : WATER_FRAGMENT;
  const targets: Array<[THREE.ShaderMaterial, string]> = [
    [beach.materials.terrain, terrainFragment],
    [beach.materials.water, waterFragment],
    [beach.materials.waterFar, waterFragment],
  ];
  if (targets.every(([live, fragment]) => live.fragmentShader === fragment)) return true;
  if (new URLSearchParams(location.search).has("noswap")) {
    paintProgress(0.84, "沙滩着色器", "?noswap=1 · 保持占位阶段");
    return false;
  }
  // A retry must not start a second link while the first one is still running:
  // two copies of the same 105 KB program would fight over the driver.
  if (detailLinkInFlight) {
    console.info("[startup] a beach-detail link is already running");
    return false;
  }
  detailLinkInFlight = true;

  const geometry = new THREE.PlaneGeometry(0.02, 0.02);
  const twins = targets.map(([live, fragment]) => {
    const twin = live.clone();
    twin.fragmentShader = fragment;
    const scene = new THREE.Scene();
    scene.add(new THREE.Mesh(geometry, twin));
    return { live, twin, fragment, scene };
  });

  // One promise per stage. They are NEVER abandoned: disposing a material while
  // three is still polling its program makes the poller throw, and a timed-out
  // link that completes later should still be able to swap itself in.
  const terrainWork = Promise.all(twins.slice(0, 1).map((t) => renderer.compileAsync(t.scene, camera)));
  const waterWork = Promise.all(twins.slice(1).map((t) => renderer.compileAsync(t.scene, camera)));

  const withBudget = async (work: Promise<unknown>[]): Promise<boolean> => {
    let timer = 0;
    const all = Promise.all(work)
      .then(() => true)
      .catch((error) => {
        console.error("[startup] beach detail compile failed", error);
        return false;
      });
    const result = await Promise.race([
      all,
      new Promise<boolean>((resolve) => {
        timer = window.setTimeout(() => resolve(false), budgetMs);
      }),
    ]);
    window.clearTimeout(timer);
    return result;
  };

  /**
   * Did the driver actually LINK these programs?
   *
   * three reports a failed link on the console and then keeps using the broken
   * program, so a failed twin would drag the live scene down with it: every
   * later program fails the same way and the page stops rendering. three
   * records the verdict in the program's diagnostics, so the swap can be
   * blocked and the lite stage kept instead.
   */
  const twinsLinked = () =>
    twins.every(({ twin }) => {
      // three does not type the per-material property bag; it holds the current
      // program, and the program holds the link verdict in its diagnostics.
      const properties = renderer.properties.get(twin) as
        | { currentProgram?: { diagnostics?: { runnable?: boolean } } }
        | undefined;
      const diagnostics = properties?.currentProgram?.diagnostics;
      return !diagnostics || diagnostics.runnable !== false;
    });

  let swapped = false;
  const swapWhenReady = async () => {
    if (swapped) return;
    if (!twinsLinked()) {
      console.warn(
        "[startup] a full sand/water program failed to link on this driver; the beach stays on the lite stage"
      );
      walkBridge.onDetail?.({ linked: false, pending: false, failed: true });
      return;
    }
    swapped = true;
    for (const { live, fragment } of twins) {
      live.fragmentShader = fragment;
      live.needsUpdate = true;
    }
    for (const { twin } of twins) twin.dispose();
    geometry.dispose();
    console.info("[startup] full sand/water shaders linked and swapped in");
    walkBridge.onDetail?.({ linked: true, pending: false, failed: false });
  };

  const terrainReady = await runStage(0.46, 0.66, "编译沙滩着色器", "地形 · 105 KB 片元 · 砂面 / 湿沙 / 泡沫", () =>
    withBudget([terrainWork])
  );
  const waterReady = await runStage(0.66, 0.84, "编译水面着色器", "近岸 / 远海双壳 · 105 KB 片元 · 波浪 / 泡沫", () =>
    withBudget([waterWork])
  );

  if (terrainReady && waterReady) {
    await swapWhenReady();
    detailLinkInFlight = false;
    return true;
  }

  // A hard link failure is not a slow link: nothing is going to arrive later,
  // and swapping a broken program in would be worse than keeping the lite stage.
  if (!twinsLinked()) {
    console.warn(
      "[startup] a full sand/water program failed to link on this driver; " +
        "the beach keeps the lite stage"
    );
    walkBridge.onDetail?.({ linked: false, pending: false, failed: true });
    detailLinkInFlight = false;
    return false;
  }

  console.warn(
    `[startup] the full sand/water shaders did not link within ${Math.round(budgetMs / 1000)} s ` +
      `(terrain ${terrainReady ? "ok" : "timeout"}, water ${waterReady ? "ok" : "timeout"}); ` +
      "the beach keeps the placeholder stages"
  );
  walkBridge.onDetail?.({ linked: false, pending: true, failed: false });
  if (walkMode) {
    // The walk page is a finished experience and keeps retrying: a driver that
    // catches up should still get its sand back without a reload.
    void Promise.all([terrainWork, waterWork])
      .then(() => swapWhenReady())
      .catch((error) => console.error("[startup] late shader link failed", error))
      .finally(() => {
        detailLinkInFlight = false;
      });
  } else {
    // The main page does NOT swap late. Swapping a 105 KB program mid-session
    // forces the link at the next draw - a multi-second freeze with no warning,
    // which is exactly the "tab froze while I was looking at it" report. Better to
    // stay on the placeholder for this visit and let `?detailBudget=` raise the
    // boot budget if the driver is consistently slower than 180 s.
    detailLinkInFlight = false;
  }
  return false;
}

if (debugStill) frame(performance.now());
else {
  requestAnimationFrame(frame);
}
