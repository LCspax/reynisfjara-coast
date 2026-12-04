# Tileable rock texture credits

The continuous massif terrain uses these tileable CC0 rock materials. They are
projected triplanar in world space, so the same texture orientation is shared by
the whole mountain. `npm run assets` downloads and renames the 1K JPG maps into
the paths the materials expect.

| Folder | Asset | Source |
| --- | --- | --- |
| `cliff_side/` | Cliff Side | https://polyhaven.com/a/cliff_side |
| `rock_face/` | Rock Face | https://polyhaven.com/a/rock_face |
| `lichen/` | Lichen Rock | https://polyhaven.com/a/lichen_rock |
| `rock030/` | Rock 030 | https://ambientcg.com/view?id=Rock030 |

Poly Haven maps:

- `diff_1k.jpg` — albedo, sRGB
- `nor_gl_1k.jpg` — OpenGL normal, linear
- `arm_1k.jpg` — packed AO / roughness / metalness, linear

ambientCG Rock 030 maps:

- `rock030_diff_1k.jpg` — albedo, sRGB
- `rock030_nor_gl_1k.jpg` — OpenGL normal, linear
- `rock030_arm_1k.jpg` — the material samples the AO channel as its packed ARM map

The 3D photogrammetry scans used for boulders live in
`public/models/scans/`; their credits are in that folder's `CREDITS.md`.

License: https://polyhaven.com/license and https://docs.ambientcg.com/license
