import * as THREE from "three";
import type { Beach } from "../scene/Beach";

export type Surface = "sand" | "snow" | "water";
export type WalkState = "idle" | "walk" | "run" | "crouch" | "air";

export interface StepEvent {
  x: number; // km
  z: number; // km
  yaw: number;
  side: -1 | 1;
  splay: number;
  weight: number;
  speed: number; // m/s
  surface: Surface;
}

export interface WalkCallbacks {
  onStep: (step: StepEvent) => void;
  onSplash: (x: number, z: number, force: number) => void;
  onState: (state: WalkState, speed: number, wading: boolean) => void;
}

const WALK_SPEED = 0.00145; // km/s (1.45 m/s)
const RUN_SPEED = 0.0043; // km/s
const CROUCH_SPEED = 0.0008; // km/s
const EYE_STAND = 0.00168; // km
const EYE_CROUCH = 0.00104;
const GRAVITY = 0.00981; // km/s²
const JUMP_V = 0.00425; // km/s (~0.92 m apex)
const WADE_FLOOR = -0.00045; // deepest water the walker can wade into

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/**
 * First-person locomotion with a deliberately physical camera.
 *
 * The body is a point mass with acceleration, friction, gravity and a wading
 * floor. The HEAD is a separate, spring-driven mass riding on top of it:
 *  - stride phase drives a vertical double-bounce, lateral weight shift, roll,
 *    pitch and a small yaw oscillation;
 *  - each heel strike and each landing kicks a critically damped spring, so the
 *    camera dips and settles instead of looping a sine wave;
 *  - breathing, vestibular micro-saccades and turn inertia keep it alive when
 *    the player stands still or swings the view around;
 *  - eye height and FOV are spring-smoothed between walk / run / crouch.
 *
 * The scene unit is one kilometre, so every metre-based constant above is
 * converted once, at the point of use.
 */
export class WalkController {
  private pos = new THREE.Vector2();
  private vel = new THREE.Vector2();
  private y = 0;
  private vy = 0;
  private yaw = 0;
  private pitch = 0;
  private lookYaw = 0;
  private lookPitch = 0;
  private grounded = true;
  private stride = 0;
  private lastStepIndex = 0;
  private eye = EYE_STAND;
  private fov = 70;
  private punch = 0;

  // heel-strike / landing springs
  private impY = 0;
  private impV = 0;
  private impRoll = 0;
  private impRollV = 0;
  private turnRoll = 0;
  private accelPitch = 0;
  private speedSmooth = 0;

  private readonly keys = new Set<string>();
  private shiftHeld = false;
  private ctrlHeld = false;
  private shiftLatch = false;
  private ctrlLatch = false;
  private shiftDown = 0;
  private ctrlDown = 0;
  private enabled = false;
  private lastYaw = 0;
  private stateClock = 0;

  private readonly euler = new THREE.Euler(0, 0, 0, "YXZ");

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    private readonly beach: Beach,
    private readonly snowField: THREE.Vector4,
    private readonly cb: WalkCallbacks,
    initialYaw = -0.2,
    initialPitch = -0.055
  ) {
    this.yaw = this.lookYaw = this.lastYaw = initialYaw;
    this.pitch = this.lookPitch = initialPitch;
    this.camera.fov = this.fov;
    this.camera.updateProjectionMatrix();

    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.onBlur);
    document.addEventListener("mousemove", this.onMouseMove);
  }

  setEnabled(v: boolean) {
    this.enabled = v;
    if (!v) {
      this.keys.clear();
      this.shiftHeld = false;
      this.ctrlHeld = false;
    }
  }

  get isEnabled() {
    return this.enabled;
  }

  teleport(x: number, z: number, yaw = this.yaw, pitch = this.pitch) {
    this.pos.set(x, z);
    this.y = this.groundAt(x, z);
    this.vel.set(0, 0);
    this.vy = 0;
    this.grounded = true;
    this.yaw = this.lookYaw = this.lastYaw = yaw;
    this.pitch = this.lookPitch = pitch;
    this.stride = 0;
    this.lastStepIndex = 0;
  }

  get wading() {
    return this.beach.height(this.pos.x, this.pos.y) < -0.00002;
  }

  get speed() {
    return this.speedSmooth;
  }
  get isGrounded() {
    return this.grounded;
  }
  get moving() {
    return this.speedSmooth > 0.14;
  }
  get heading() {
    return this.yaw;
  }
  get position() {
    return { x: this.pos.x, z: this.pos.y };
  }

  get state(): WalkState {
    if (!this.grounded) return "air";
    if (this.crouchActive) return "crouch";
    if (this.speedSmooth > 0.14 && this.runActive) return "run";
    if (this.speedSmooth > 0.14) return "walk";
    return "idle";
  }

  private get runActive() {
    return !this.crouchActive && (this.shiftHeld || this.shiftLatch);
  }
  private get crouchActive() {
    return this.ctrlHeld || this.ctrlLatch;
  }

  private groundAt(x: number, z: number) {
    return Math.max(this.beach.height(x, z), WADE_FLOOR);
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (!this.enabled) return;
    if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.code)) {
      e.preventDefault();
    }
    if (this.keys.has(e.code)) return;
    this.keys.add(e.code);
    const now = performance.now();
    if (e.code === "ShiftLeft" || e.code === "ShiftRight") {
      this.shiftHeld = true;
      this.shiftDown = now;
    }
    if (e.code === "ControlLeft" || e.code === "ControlRight") {
      this.ctrlHeld = true;
      this.ctrlDown = now;
    }
    if (e.code === "Space" && this.grounded && !this.crouchActive && !e.repeat) {
      this.vy = JUMP_V;
      this.grounded = false;
      this.impV -= 0.00012;
    }
  };

  private onKeyUp = (e: KeyboardEvent) => {
    this.keys.delete(e.code);
    const now = performance.now();
    // Hold for the duration of a stride, or tap once to latch the state on.
    // A second tap releases it. That makes both the FPS convention and a plain
    // "click Shift to run" work without a settings panel.
    if (e.code === "ShiftLeft" || e.code === "ShiftRight") {
      this.shiftHeld = false;
      if (this.enabled && now - this.shiftDown < 210) this.shiftLatch = !this.shiftLatch;
    }
    if (e.code === "ControlLeft" || e.code === "ControlRight") {
      this.ctrlHeld = false;
      if (this.enabled && now - this.ctrlDown < 210) this.ctrlLatch = !this.ctrlLatch;
    }
  };

  private onBlur = () => {
    this.keys.clear();
    this.shiftHeld = false;
    this.ctrlHeld = false;
  };

  private onMouseMove = (e: MouseEvent) => {
    if (!this.enabled || document.pointerLockElement === null) return;
    this.yaw -= e.movementX * 0.00205;
    this.pitch = clamp(this.pitch - e.movementY * 0.00205, -1.45, 1.45);
  };

  /** Debug hook: move the view without a pointer lock. */
  look(dx: number, dy: number) {
    this.yaw -= dx * 0.00205;
    this.pitch = clamp(this.pitch - dy * 0.00205, -1.45, 1.45);
  }

  update(dt: number, time: number) {
    if (!this.enabled) return;

    const wading = this.wading;
    const waterDrag = wading
      ? 1 - 0.40 * clamp(-this.beach.height(this.pos.x, this.pos.y) / 0.00045, 0, 1)
      : 1;

    // ---- horizontal: acceleration toward the desired velocity, then friction
    let ix = (this.keys.has("KeyD") || this.keys.has("ArrowRight") ? 1 : 0) -
             (this.keys.has("KeyA") || this.keys.has("ArrowLeft") ? 1 : 0);
    let iz = (this.keys.has("KeyW") || this.keys.has("ArrowUp") ? 1 : 0) -
             (this.keys.has("KeyS") || this.keys.has("ArrowDown") ? 1 : 0);
    const mag = Math.hypot(ix, iz);
    if (mag > 1) { ix /= mag; iz /= mag; }

    const crouching = this.crouchActive;
    const running = this.runActive;
    const maxSpeed = (crouching ? CROUCH_SPEED : running ? RUN_SPEED : WALK_SPEED) * waterDrag;
    const fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw);
    const rx = Math.cos(this.yaw), rz = -Math.sin(this.yaw);
    const wantX = (fx * iz + rx * ix) * maxSpeed;
    const wantZ = (fz * iz + rz * ix) * maxSpeed;
    const accel = this.grounded ? 11.5 : 1.7;
    const blend = 1 - Math.exp(-accel * dt);
    const prevVX = this.vel.x;
    const prevVZ = this.vel.y;
    this.vel.x += (wantX - this.vel.x) * blend;
    this.vel.y += (wantZ - this.vel.y) * blend;
    this.pos.x += this.vel.x * dt;
    this.pos.y += this.vel.y * dt;
    const speed = Math.hypot(this.vel.x, this.vel.y) * 1000; // m/s
    this.speedSmooth += (speed - this.speedSmooth) * (1 - Math.exp(-9 * dt));

    // ---- vertical: gravity, ground snap, landing impact
    this.vy -= GRAVITY * dt;
    this.y += this.vy * dt;
    const ground = this.groundAt(this.pos.x, this.pos.y);
    if (this.y <= ground + 0.000035 && this.vy <= 0) {
      if (!this.grounded && this.vy < -0.0008) {
        const force = clamp(-this.vy / JUMP_V, 0.25, 1.6);
        this.impV -= 0.00046 * force;
        this.impRollV += (Math.random() - 0.5) * 0.09 * force;
        this.punch += 1.25 * force;
        if (this.wading) this.cb.onSplash(this.pos.x, this.pos.y, force);
      }
      this.y = ground;
      this.vy = 0;
      this.grounded = true;
    } else {
      this.grounded = false;
    }

    // ---- stride phase and footfalls
    const moving = this.grounded && speed > 0.12;
    if (moving) {
      const stepLen = crouching ? 0.00056 : running ? 0.00104 : 0.00074;
      this.stride += (Math.hypot(this.vel.x, this.vel.y) * Math.PI / stepLen) * dt;
      const index = Math.floor(this.stride / Math.PI);
      while (this.lastStepIndex < index) {
        this.lastStepIndex++;
        this.emitStep(this.lastStepIndex, speed, fx, fz, rx, rz);
      }
    }

    // ---- springs (heel strike / landing / roll)
    const kY = 190, cY = 19, kR = 170, cR = 18;
    this.impV += (-kY * this.impY - cY * this.impV) * dt;
    this.impY += this.impV * dt;
    this.impRollV += (-kR * this.impRoll - cR * this.impRollV) * dt;
    this.impRoll += this.impRollV * dt;
    this.punch *= Math.exp(-7 * dt);

    // ---- head motion
    const amp = clamp(speed / 1.45, 0, 2.7) * (this.grounded ? 1 : 0.12);
    const s1 = Math.sin(this.stride + 0.22);
    const s2 = Math.sin(this.stride * 2 - 0.35);
    const bobY =
      (0.000024 * s2 + 0.0000055 * Math.sin(this.stride * 4 + 0.4)) * amp +
      0.0000016 * Math.sin(time * 1.35) * (1 - 0.55 * Math.min(1, amp));
    const bobX = 0.000016 * s1 * amp;
    const rollBob = -0.0105 * s1 * amp;
    const pitchBob = 0.0042 * Math.cos(this.stride * 2) * amp;
    const yawBob = 0.0031 * Math.sin(this.stride + 0.9) * amp;

    // Vestibular micro-motion: smooth, incommensurate sines rather than random
    // jitter, so the eye never snaps. It calms down while sprinting.
    const micro = 1 - 0.45 * Math.min(1, speed / 1.5);
    const microYaw =
      (0.00105 * Math.sin(time * 1.70 + 0.3) +
        0.00065 * Math.sin(time * 2.90 + 1.7) +
        0.00035 * Math.sin(time * 0.63 + 2.2) +
        0.00130 * Math.sin(time * 0.21 + 0.8) * (1 - Math.min(1, speed))) * micro;
    const microPitch =
      (0.00085 * Math.sin(time * 1.31 + 2.1) + 0.00045 * Math.sin(time * 3.70 + 0.2)) * micro;
    const microRoll =
      (0.00070 * Math.sin(time * 0.91 + 1.1) + 0.00030 * Math.sin(time * 2.20 + 0.6)) * micro;

    // Look inertia: the head lags the mouse by ~35 ms and leans into a turn.
    const lookBlend = 1 - Math.exp(-28 * dt);
    this.lookYaw += (this.yaw - this.lookYaw) * lookBlend;
    this.lookPitch += (this.pitch - this.lookPitch) * lookBlend;
    const yawRate = (this.yaw - this.lastYaw) / Math.max(dt, 1e-4);
    this.lastYaw = this.yaw;
    const wantTurnRoll = clamp(-yawRate * 0.042, -0.034, 0.034);
    this.turnRoll += (wantTurnRoll - this.turnRoll) * (1 - Math.exp(-8 * dt));
    const accelF = ((this.vel.x - prevVX) * fx + (this.vel.y - prevVZ) * fz) / Math.max(dt, 1e-4);
    const wantAccelPitch = clamp(-accelF * 0.30, -0.018, 0.018);
    this.accelPitch += (wantAccelPitch - this.accelPitch) * (1 - Math.exp(-7 * dt));

    // ---- eye height + FOV
    const wantEye = crouching ? EYE_CROUCH : EYE_STAND;
    this.eye += (wantEye - this.eye) * (1 - Math.exp(-9 * dt));
    const runF = clamp((speed - 1.45) / (4.3 - 1.45), 0, 1);
    const targetFov = 70 + 7.0 * runF - 3.2 * (crouching ? 1 : 0) + this.punch;
    this.fov += (targetFov - this.fov) * (1 - Math.exp(-5.5 * dt));
    if (Math.abs(this.camera.fov - this.fov) > 0.012) {
      this.camera.fov = this.fov;
      this.camera.updateProjectionMatrix();
    }

    // ---- compose the eye
    this.euler.set(
      clamp(this.lookPitch + microPitch + pitchBob + this.accelPitch, -1.48, 1.48),
      this.lookYaw + microYaw + yawBob,
      rollBob + this.turnRoll + microRoll + this.impRoll,
      "YXZ"
    );
    this.camera.quaternion.setFromEuler(this.euler);
    this.camera.position.set(
      this.pos.x + rx * bobX,
      this.y + this.eye + bobY + this.impY,
      this.pos.y + rz * bobX
    );

    if (time - this.stateClock > 0.1) {
      this.stateClock = time;
      this.cb.onState(this.state, speed, this.wading);
    }
  }

  private emitStep(
    index: number,
    speed: number,
    fx: number,
    fz: number,
    rx: number,
    rz: number
  ) {
    const side: -1 | 1 = index % 2 === 0 ? 1 : -1;
    const x = this.pos.x + fx * 0.00007 + rx * side * 0.000105;
    const z = this.pos.y + fz * 0.00007 + rz * side * 0.000105;
    const h = this.beach.height(x, z);
    let surface: Surface = h < -0.00002 ? "water" : "sand";
    if (surface === "sand" && this.snowField.w > 0.5 && h > 0.0003) {
      const dM = Math.hypot(x - this.snowField.x, z - this.snowField.y) * 1000;
      if (dM < this.snowField.z - 2) surface = "snow";
    }
    const weight = clamp(0.62 + speed * 0.16 + (h < 0.0016 ? 0.12 : 0), 0.55, 1.25);
    this.cb.onStep({
      x,
      z,
      yaw: this.yaw,
      side,
      splay: side * 0.035 + (Math.random() - 0.5) * 0.15,
      weight,
      speed,
      surface,
    });
    this.impV -= 0.00020 * (0.7 + 0.3 * Math.min(speed / 1.45, 2));
    this.impRollV += side * 0.052 * (0.8 + 0.2 * Math.min(speed / 1.45, 2));
  }

  /** Put the eye at the spawn before the intro is dismissed. */
  pose() {
    this.euler.set(this.pitch, this.yaw, 0, "YXZ");
    this.camera.quaternion.setFromEuler(this.euler);
    this.camera.position.set(this.pos.x, this.y + this.eye, this.pos.y);
  }

  dispose() {
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.onBlur);
    document.removeEventListener("mousemove", this.onMouseMove);
  }
}
