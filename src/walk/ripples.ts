import * as THREE from "three";
import { RIPPLE_SLOTS } from "./shaderPatches";

interface RippleSource {
  x: number;
  z: number;
  birth: number;
  strength: number;
}

export interface WadingState {
  x: number;
  z: number;
  wading: boolean;
  grounded: boolean;
  speed: number; // m/s
  moving: boolean;
}

/**
 * Water disturbances around the player's legs.
 *
 * The look is modelled on CS2's wading water rather than a single expanding
 * decal: every disturbance is a packet of 2-3 concentric wavefronts that
 * travels outward, decays with age, and is strongest when it is young. The
 * shader turns the packet's radial slope into a normal perturbation, so the
 * rings bend the planar reflection and the fresnel highlight as well as adding
 * a faint crest glow.
 */
export class Ripples {
  private readonly list: RippleSource[] = [];
  private readonly slots: THREE.Vector4[] = Array.from(
    { length: RIPPLE_SLOTS },
    () => new THREE.Vector4(0, 0, -1000, 0)
  );
  private readonly uniforms: Array<Record<string, THREE.IUniform>>;
  private lastIdle = -Infinity;
  private idleSide = 1;

  constructor(materials: THREE.ShaderMaterial[]) {
    this.uniforms = materials.map((mat) => {
      mat.uniforms.uRipples = { value: this.slots };
      mat.uniforms.uRippleCount = { value: 0 };
      mat.uniforms.uRippleTime = { value: 0 };
      mat.uniforms.uRippleFocus = { value: new THREE.Vector2() };
      mat.uniforms.uRippleDebug = { value: 0 };
      mat.uniforms.uSnowField = { value: new THREE.Vector4() };
      return mat.uniforms;
    });
  }

  /** Bind the snowfield uniform on every beach material (only terrain reads it). */
  setSnowField(x: number, z: number, radiusM: number) {
    for (const u of this.uniforms) (u.uSnowField.value as THREE.Vector4).set(x, z, radiusM, 1);
  }

  /** QA-only: paint the ripple mask instead of the shaded sea. */
  setDebug(on: boolean) {
    for (const u of this.uniforms) u.uRippleDebug.value = on ? 1 : 0;
  }

  /** A single disturbance. `time` is the water clock in seconds. */
  emit(x: number, z: number, time: number, strength: number) {
    this.list.push({ x, z, birth: time, strength });
    if (this.list.length > RIPPLE_SLOTS) this.list.shift();
  }

  /** A foot striking water: main ring plus a delayed, smaller secondary ring. */
  footstep(x: number, z: number, time: number, speed: number) {
    const s = Math.min(1.25, 0.72 + speed * 0.10);
    this.emit(x, z, time, s);
    this.emit(x + 0.00006, z - 0.00004, time + 0.10, s * 0.52);
  }

  /** Landing from a jump, or stepping off a ledge into the surf. */
  splash(x: number, z: number, time: number, force = 1) {
    this.emit(x, z, time, 1.35 * force);
    this.emit(x + 0.00009, z + 0.00007, time + 0.14, 0.72 * force);
    this.emit(x - 0.00007, z + 0.00009, time + 0.26, 0.42 * force);
  }

  update(time: number, state: WadingState) {
    // Standing in water is never perfectly still: slow rings keep coming off
    // the legs. Walking shortens the interval and pushes them up in strength.
    if (state.wading && state.grounded) {
      const interval = state.moving ? 0.34 : 0.68;
      if (time - this.lastIdle > interval) {
        this.lastIdle = time;
        this.idleSide *= -1;
        const off = this.idleSide * 0.00011;
        const amp = state.moving
          ? 0.30 + Math.min(0.28, state.speed * 0.045)
          : 0.19;
        // A gentle drift seaward makes the packet sit where the legs disturb
        // the surface, not exactly on the camera's centre line.
        this.emit(state.x + off, state.z + off * 0.35, time, amp);
      }
    } else {
      this.lastIdle = -Infinity;
    }

    // Compact: expired packets leave, the survivors fill the uniform slots in
    // order so the shader loop can break on uRippleCount.
    let n = 0;
    for (const r of this.list) {
      if (time - r.birth > 2.85) continue;
      this.list[n++] = r;
    }
    this.list.length = n;
    for (let i = 0; i < RIPPLE_SLOTS; i++) {
      const r = this.list[i];
      if (r) this.slots[i].set(r.x, r.z, r.birth, r.strength);
      else this.slots[i].set(0, 0, -1000, 0);
    }
    for (const u of this.uniforms) {
      u.uRippleCount.value = Math.min(n, RIPPLE_SLOTS);
      u.uRippleTime.value = time;
      (u.uRippleFocus.value as THREE.Vector2).set(state.x, state.z);
    }
  }
}
