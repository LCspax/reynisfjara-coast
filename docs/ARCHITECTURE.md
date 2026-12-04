# Architecture

## Entry points

| HTML | Module | Responsibility |
| --- | --- | --- |
| `index.html` | `src/app.ts` | Main coast scene, render loop, inspector, HUD |
| `walk.html` | `src/walk/page.ts` | First-person experience; sets `walkBridge`, then imports `src/app.ts` |

The walk page deliberately reuses the main renderer and frame loop. `walkBridge`
is a small mutable interface: `page.ts` installs callbacks, then dynamically
imports `app.ts`, and `app.ts` branches on `walkBridge.enabled`. On the main page
the bridge stays inert.

## Module ownership

```text
src/
  app.ts
    ├─ scene/Beach.ts
    │    ├─ beach/heightField.ts     CPU height field + encoded textures
    │    ├─ beach/terrainGrid.ts     terrain LOD grid
    │    ├─ beach/waterGrid.ts       offshore water LOD rings
    │    ├─ beach/materials.ts       ShaderMaterial construction
    │    ├─ beach/terrainShader.ts   sand / wet band / foam
    │    ├─ beach/waterShader.ts     Gerstner + water optics
    │    ├─ beach/GrasslandVegetation.ts ──┐
    │    └─ massif/beachReef.ts            │
    ├─ scene/massif/beachMassif.ts         │
    │    └─ massif/ (shared runtime) ◄─────┤
    ├─ grassland/ (shared runtime) ◄───────┘
    ├─ clouds/                       raymarched clouds + sky cube
    ├─ astro/                        sun / moon / star catalogue
    ├─ atmosphere.ts                 shared atmosphere uniforms + GLSL
    ├─ scene/shadow/                 cascaded shadow system
    ├─ scene/StarField.ts            celestial sphere
    ├─ ui/inspector.ts               parameter panel
    └─ walk/                         walk controller, footprints, ripples
```

`src/massif/` is a runtime library, not a lab:

- `scans.ts` loads the eleven CC0 glTF scans, bakes transforms and builds LODs
- `decimate.ts` is the clustering decimator used by every scan
- `assembly.ts` places blocks, panels, boulders and the terrain backing
- `scanMaterial.ts` / `terrainMaterial.ts` are the hosted shaders
- `field.ts` is the massif height field
- `noise.ts` / `shaders.ts` are the shared CPU/GLSL primitives

`src/grassland/` is the same kind of shared runtime. It owns the blade geometry,
wind shader and field sampling; `scene/beach/GrasslandVegetation.ts` is the host
adapter that maps kilometre world coordinates to grass metres and synchronises
terrain height, lighting and visibility.

## Frame flow

1. `Beach` updates its height field, water uniforms, foam and vegetation.
2. `ShadowSystem` renders the cascade atlas from the beach terrain, massif
   backing and sea stacks, then publishes the atlas and matrices as uniforms.
3. `VolumetricClouds` raymarches the cloud layer and updates the sky cube.
4. The scene renders into a colour/depth target.
5. The SSR pass samples the opaque frame for sea reflections.
6. The post pass applies exposure, ACES and sRGB, then the HUD/inspector updates.

The exact order is in `src/app.ts`; comments there call out which passes must run
before others (for example, the depth copy must exist before SSR).

## Coordinates and units

- The beach world uses **kilometres**; sea level is `y = 0`.
- Public beach parameters are in **metres** and are converted once at the
  `Beach` boundary.
- The massif is authored in metres and scaled by `0.001` when hosted by the
  kilometre-scale beach. Its shaders divide by `uWorldScale` to keep metre-scale
  noise and texture projection.
- Grass is authored in metres too; `GrasslandVegetation` handles the hand-off.

## Assets

Runtime assets are not committed. `scripts/fetch-assets.mjs` rebuilds:

```text
public/models/scans/<id>/             Poly Haven 1K glTF + flattened textures
public/textures/rock/                Poly Haven + ambientCG rock maps
public/textures/pbr/web/             1K moss / soil maps
public/textures/*.jpg                sand, gravel, foam, ground detail
public/stars.bsc5                    compact Yale BSC5 catalogue
```

See `public/*/CREDITS.md` for licenses. The download script is idempotent and
only writes the files the runtime requests.

## Where to change things

| Task | File |
| --- | --- |
| Beach look, foam, wet band | `src/scene/beach/terrainShader.ts` |
| Ocean shape / optics | `src/scene/beach/waterShader.ts` |
| Beach tuning + GUI schema | `src/scene/beach/params.ts` |
| Cloud shape / lighting | `src/clouds/Clouds.ts`, `src/clouds/shaders.ts` |
| Sun path / atmosphere | `src/astro/sun.ts`, `src/atmosphere.ts` |
| Shadow cascades | `src/scene/shadow/ShadowSystem.ts` |
| Massif assembly / scan LOD | `src/massif/assembly.ts`, `src/massif/scans.ts` |
| Grass field / wind | `src/grassland/ProceduralGrassland.ts`, `grasslandShaders.ts` |
| Walk locomotion | `src/walk/controller.ts` |
