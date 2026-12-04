# Scan asset credits

All rock meshes and their albedo / normal / ARM maps in this directory are from
[Poly Haven](https://polyhaven.com/) and are licensed **CC0**. Run
`npm run assets` (or `node scripts/fetch-assets.mjs`) to download the 1K glTF
variants into this folder.

The runtime uses eleven closed, volumetric scans. Each one has real thickness,
so a block can be embedded in the mountain without exposing a paper-thin back
face. Thin cliff sheets and obsolete detail candidates are intentionally not
part of the download set.

| Folder | Asset | Source |
| --- | --- | --- |
| `namaqualand_cliff_01/` | Namaqualand Cliff 01 | https://polyhaven.com/a/namaqualand_cliff_01 |
| `namaqualand_cliff_02/` | Namaqualand Cliff 02 | https://polyhaven.com/a/namaqualand_cliff_02 |
| `rock_moss_set_02/` | Rock Moss Set 02 | https://polyhaven.com/a/rock_moss_set_02 |
| `namaqualand_boulders_01/` | Namaqualand Boulders 01 | https://polyhaven.com/a/namaqualand_boulders_01 |
| `namaqualand_boulder_02/` | Namaqualand Boulder 02 | https://polyhaven.com/a/namaqualand_boulder_02 |
| `namaqualand_boulder_03/` | Namaqualand Boulder 03 | https://polyhaven.com/a/namaqualand_boulder_03 |
| `namaqualand_boulder_04/` | Namaqualand Boulder 04 | https://polyhaven.com/a/namaqualand_boulder_04 |
| `namaqualand_boulder_05/` | Namaqualand Boulder 05 | https://polyhaven.com/a/namaqualand_boulder_05 |
| `namaqualand_boulder_06/` | Namaqualand Boulder 06 | https://polyhaven.com/a/namaqualand_boulder_06 |
| `boulder_01/` | Boulder 01 | https://polyhaven.com/a/boulder_01 |
| `rock_moss_set_01/` | Rock Moss Set 01 | https://polyhaven.com/a/rock_moss_set_01 |

The glTF files are normalised by the download script: texture URIs are
flattened to basenames next to the glTF so the loader does not need a
`textures/` subfolder.

License: https://polyhaven.com/license
