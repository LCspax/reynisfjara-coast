# Documentation

These notes were written alongside the implementation. They are useful because
they keep the measurements and dead ends that explain the current design, not
because they are a polished manual.

| Document | Scope |
| --- | --- |
| [Architecture](ARCHITECTURE.md) | Entry points, module ownership and frame flow |
| [Scanned massif](scan-massif.md) | Height field, scanned blocks, LOD, moss/lichen, host integration |
| [Procedural grassland](procedural-grassland.md) | Blade geometry, wind, tiling/LOD, terrain hand-off |
| [Water system rework](water-rework.md) | Shoreline, foam, reflections and the wet-band model |
| [Cascaded sun shadows](sun-shadows.md) | Why three.js shadows cannot be used, cascade layout and sampling |

Development screenshots referenced by older notes have been archived. The
showcase images used by the README live in [`media/`](media/).

## Historical experiments

The standalone lab pages and their code are intentionally not in this
repository. The runtime pieces that survived were folded into:

- `src/massif/` — scanned-rock assembly, decimation, materials, noise and GLSL
- `src/grassland/` — procedural grass field and wind shader

The old tundra-vegetation experiment was replaced by the grassland system and is
not part of the current tree.
