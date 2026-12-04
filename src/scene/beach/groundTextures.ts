import * as THREE from "three";

export interface GroundTextureSet {
  sand: THREE.Texture;
  sandNormal: THREE.Texture;
  gravel: THREE.Texture;
  gravelNormal: THREE.Texture;
  moss: THREE.Texture;
  mossNormal: THREE.Texture;
  rock: THREE.Texture;
  rockNormal: THREE.Texture;
  dispose(): void;
}

function fallbackColor() {
  const data = new Uint8Array([255, 255, 255, 255]);
  const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
  tex.needsUpdate = true;
  return tex;
}
function fallbackNormal() {
  const data = new Uint8Array([128, 128, 255, 255]);
  const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
  tex.needsUpdate = true;
  return tex;
}

/** Build the placeholder set before any network request completes. */
export function createGroundTextureSet(): GroundTextureSet {
  const owned: THREE.Texture[] = [];
  const white = fallbackColor();
  const flat = fallbackNormal();
  owned.push(white, flat);
  return {
    sand: white,
    sandNormal: flat,
    gravel: white,
    gravelNormal: flat,
    moss: white,
    mossNormal: flat,
    rock: white,
    rockNormal: flat,
    dispose() {
      for (const t of owned) t.dispose();
    },
  };
}

function loadTexture(url: string, normal: boolean): Promise<THREE.Texture> {
  return new Promise((resolve, reject) => {
    new THREE.TextureLoader().load(
      url,
      (tex) => {
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = true;
        tex.anisotropy = 8;
        tex.colorSpace = THREE.NoColorSpace;
        if (normal) tex.colorSpace = THREE.NoColorSpace;
        tex.needsUpdate = true;
        resolve(tex);
      },
      undefined,
      () => reject(new Error(url))
    );
  });
}

/**
 * Four CC0 material pairs from ambientCG, used as *luminance and normal*
 * modulation rather than as literal colour. Iceland's black sand is almost
 * black; a beige sand albedo would be wrong, but its granularity and ripple
 * normals are exactly what the procedural surface was missing.
 *
 *   sand    Ground080   fine rippled sand
 *   gravel  Ground079S  coarse beach shingle
 *   moss    Moss002     dense moss cushion
 *   rock    Rock061     layered dark basalt/tuff
 */
export async function loadGroundTextureSet(): Promise<GroundTextureSet> {
  const base = "/textures";
  try {
    const [sand, sandNormal, gravel, gravelNormal, moss, mossNormal, rock, rockNormal] =
      await Promise.all([
        loadTexture(`${base}/sand_color.jpg`, false),
        loadTexture(`${base}/sand_normal.jpg`, true),
        loadTexture(`${base}/gravel_color.jpg`, false),
        loadTexture(`${base}/gravel_normal.jpg`, true),
        loadTexture(`${base}/moss_color.jpg`, false),
        loadTexture(`${base}/moss_normal.jpg`, true),
        loadTexture(`${base}/rock_color.jpg`, false),
        loadTexture(`${base}/rock_normal.jpg`, true),
      ]);
    const all = [sand, sandNormal, gravel, gravelNormal, moss, mossNormal, rock, rockNormal];
    return {
      sand,
      sandNormal,
      gravel,
      gravelNormal,
      moss,
      mossNormal,
      rock,
      rockNormal,
      dispose() {
        for (const t of all) t.dispose();
      },
    };
  } catch {
    return createGroundTextureSet();
  }
}
