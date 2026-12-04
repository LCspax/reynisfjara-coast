import * as THREE from "three";

/**
 * Foam density mask: ambientCG "Foam001" colour map (CC0), 1k, tileable.
 * Used both as the near-field foam lace and as the spray sprite. Loaded from
 * /public/textures so Vite serves it directly in dev and copies it on build.
 * Falls back to the procedural bake if the asset is unavailable.
 */
export function loadFoamMask(fallback: THREE.Texture): Promise<THREE.Texture> {
  return new Promise((resolve) => {
    new THREE.TextureLoader().load(
      "/textures/foam001_color.jpg",
      (tex) => {
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = true;
        tex.anisotropy = 8;
        tex.colorSpace = THREE.NoColorSpace;
        tex.needsUpdate = true;
        resolve(tex);
      },
      undefined,
      () => resolve(fallback)
    );
  });
}
