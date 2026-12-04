# Moss & Soil PBR Textures

运行时使用三套 CC0 地面素材：Moss 002 作为苔藓，Mud Forest 作为湿润腐殖土，
Farm Soil 作为干土斑块。地形只使用 Albedo / Normal / Roughness / AO，不启用几何置换。

`web/` 是运行时实际加载的 **1024×1024** 轻量版本，共 9 张贴图；Roughness/AO 已打包进
ARM，加载约 12 MB。2K 原图不进入 Git，也不参与构建；需要离线渲染或近景特写时，
可重新从下列来源下载。

```bash
npm run assets
```

该命令会把所需的 1K 贴图下载并重命名到 `web/`，同时补齐岩石、沙地、泡沫等运行时贴图。

| 素材 | 来源 | 运行时文件 |
| --- | --- | --- |
| Moss 002 | [ambientCG](https://ambientcg.com/view?id=Moss002) | `moss_color.jpg`, `moss_normal.jpg`, `moss_rough.jpg`, `moss_ao.jpg` |
| Farm Soil | [Poly Haven](https://polyhaven.com/a/farm_soil) | `farm_color.jpg`, `farm_normal.jpg`, `farm_arm.jpg` |
| Mud Forest | [Poly Haven](https://polyhaven.com/a/mud_forest) | `mud_color.jpg`, `mud_normal.jpg`, `mud_arm.jpg` |

## 通道约定

- Albedo 使用 `SRGBColorSpace`
- Normal 使用 **OpenGL** 法线，`NoColorSpace`
- ARM 打包图：R=AO，G=Roughness，B=Metalness，`NoColorSpace`
- 跨项目复用时开启 `RepeatWrapping`

```ts
import * as THREE from "three";

const loader = new THREE.TextureLoader();
const base = "/textures/pbr/web/";

const color = loader.load(base + "moss_color.jpg");
color.colorSpace = THREE.SRGBColorSpace;

const normal = loader.load(base + "moss_normal.jpg");
const arm = loader.load(base + "moss_arm.jpg");

for (const map of [color, normal, arm]) {
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(8, 8);
  map.anisotropy = 8;
}
```

注意：

- Three.js 使用 **OpenGL** 法线；不要使用 AmbientCG 的 `NormalDX`。
- `aoMap` 需要几何体的第二套 UV（`uv1`）；本项目直接采样 ARM 的通道。
- 苔藓和土壤的拼接尺度不同，混用时不要把同一 `repeat` 值硬套到两套材质。

## License

- Moss 002 — ambientCG — **CC0** — https://docs.ambientcg.com/license
- Farm Soil — Poly Haven — **CC0** — https://polyhaven.com/license
- Mud Forest — Poly Haven — **CC0** — https://polyhaven.com/license
