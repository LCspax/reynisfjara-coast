import type * as THREE from "three";
import type { Beach } from "../scene/Beach";
import type { VolumetricClouds } from "../clouds/Clouds";

/**
 * The walk page and the main app are two HTML entries, but only one renderer,
 * one beach and one render loop are allowed to exist. `page.ts` fills this
 * record BEFORE it dynamically imports `app.ts`; app.ts reads it while its
 * module body is still evaluating.
 *
 * This is a module singleton rather than a `window` global so both entries are
 * statically typed and neither can accidentally read a half-written hook.
 */
export interface WalkWorld {
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  beach: Beach;
  beachScene: THREE.Scene;
  sceneUniforms: Record<string, THREE.IUniform>;
  clouds: VolumetricClouds;
}

export interface WalkWorldReady extends WalkWorld {
  clock: { rate: number; hour: number; dayOfYear: number; manual: boolean };
  sceneParams: { renderScale: number; exposure: number; sunIntensity: number };
  resize: () => void;
}

export type WalkStage = "terrain" | "water";

/** How far the full sand/water programs have got. */
export interface WalkDetailState {
  /** The full programs are linked and installed. */
  linked: boolean;
  /** The link is still running in the background; the scene is on the lite stage. */
  pending: boolean;
  /** The driver refused to link the program. The scene stays on the lite stage. */
  failed: boolean;
}

export interface WalkBridge {
  enabled: boolean;
  /** Patches the FULL sand/water fragment stages before the driver links them. */
  fragmentHook?: (stage: WalkStage, source: string) => string;
  /** Runs right after Beach is built, before the full-program twins are cloned. */
  onWorld?: (world: WalkWorld) => void;
  /** Runs once the boot sequence is over, just before the first frame. */
  onReady?: (world: WalkWorldReady) => void;
  /** Reports the state of the full sand/water link, including a late success. */
  onDetail?: (state: WalkDetailState) => void;
  /** Starts the full sand/water link again after a failure. */
  retryDetail?: () => void;
  /** Per-frame, before camera.updateMatrixWorld(): owns input and camera motion. */
  update?: (dt: number, now: number, waterTime: number) => void;
}

export const walkBridge: WalkBridge = { enabled: false };
