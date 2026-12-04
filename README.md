# Reynisfjara Coast / 雷尼斯黑沙滩

使用 Three.js 的实时冰岛黑沙滩场景：由程序化地形与海面、体积云、扫描岩体山峦、
公里级级联阴影组成

![Reynisfjara coast with screen-space reflections](docs/media/ssr-on.jpg)

## 项目概览

- **主页面** `index.html`：完整海岸场景 + 参数面板 + 性能 HUD
- **步行页面** `walk.html`：第一人称行走测试、脚印、涉水波纹、雪地
- **技术栈**：TypeScript + Three.js + Vite，无游戏引擎、无外部运行时框架
- **世界单位**：海岸场景使用公里（km），草地/山体在内部使用米（m）
- **资源**：代码 MIT；模型和贴图全部为 CC0，不直接进入 Git

## 快速开始

需要 Node.js 18+ 和支持 WebGL2 的浏览器。

```bash
npm install
npm run assets     # 下载约 84 MB 的 CC0 运行时资源（只需一次）
npm run dev        # http://127.0.0.1:5173/
```

`npm run assets` 会从 Poly Haven / ambientCG 下载模型与贴图到 `public/`。这些文件
被 `.gitignore` 排除，所以新克隆的仓库必须先执行一次。

### 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 启动 Vite 开发服务器（5173） |
| `npm run assets` | 下载/修复运行时资源 |
| `npm run build` | 生产构建到 `dist/` |
| `npm run preview` | 预览生产构建（4173） |
| `npm run typecheck` | TypeScript 类型检查 |

> Windows 上如果 esbuild 在系统临时目录报 `Access is denied`，可以把 `TEMP` 和
> `TMP` 指向一个可写目录，例如 `E:\scene-gaint\.build-tmp`。

### 操作

| 页面 | 操作 |
| --- | --- |
| 主页面 | 拖拽视角；`WASD` 移动；`Q/E` 升降；`Shift` 加速；双击 `Space` 切换飞行；`H` 隐藏界面；`P` 收起性能面板 |
| 步行页 | 点击进入指针锁定；`WASD` 行走；`Shift` 奔跑/切换；`Space` 跳跃；`Ctrl` 蹲行；鼠标视角 |

常用查询参数：`?massif=0`、`?shadow=0`、`?ssr=0`、`?ui=0`、`?perf=1`、
`?hour=8`、`?t=20`、`?cam=x,y,z,yaw,pitch`。

## 系统组成

### 入口与主循环

```text
index.html ──► src/app.ts ──────────────────────────────┐
                                                       │
walk.html ──► src/walk/page.ts ──► src/walk/bridge.ts ─┤
                                                       ▼
                                             同一个 renderer / 主循环
```

- `src/app.ts`：创建 renderer、相机、太阳/大气、云、海滩、山体、阴影和参数面板，
  并负责每帧的 pass 顺序。
- `src/walk/page.ts`：先安装 `walkBridge` 回调，再动态 `import("../app")`，因此步行页
  不需要复制一套渲染管线；`app.ts` 只在 `walkBridge.enabled` 时走步行分支。

### 模块分工

| 模块 | 职责 | 关键文件 |
| --- | --- | --- |
| 海滩场景 | 组装地形、近海/远海、植被、海蚀柱 | `src/scene/Beach.ts` |
| 地形 | DEM 高度场、岸线距离场、地形 LOD | `src/scene/beach/heightField.ts`、`terrainGrid.ts` |
| 水体 | Gerstner 波、浅水颜色、泡沫、SSR | `src/scene/beach/waterShader.ts`、`waterGrid.ts` |
| 沙面 | 湿沙带、残留泡沫、沙/苔藓/岩石混合 | `src/scene/beach/terrainShader.ts` |
| 体积云 | 光线步进、天气图、时间累积、天空立方体 | `src/clouds/Clouds.ts`、`SkyCube.ts` |
| 大气/天文 | 大气散射、太阳/月亮、星表 | `src/atmosphere.ts`、`src/astro/*` |
| 扫描山体 | 扫描岩块拼装、减面、LOD、苔藓/地衣/雪 | `src/massif/*`、`src/scene/massif/*` |
| 草地 | 草叶几何、风场、分块 LOD、贴地 | `src/grassland/*`、`src/scene/beach/GrasslandVegetation.ts` |
| 阴影 | 三级级联太阳阴影 + GLSL 采样块 | `src/scene/shadow/*` |
| 步行 | 角色控制、脚印、波纹、shader patch | `src/walk/*` |
| 参数面板 | 分组、撤销/重做、默认值持久化 | `src/ui/inspector.ts` |

### 数据流

```text
太阳/大气 ──► 云层 ──► 天空立方体 ──► 水面反射
     │            │
     ├──► 阴影 ───┼──► 沙面 / 山体 / 草地 / 水面
     │            │
     ▼            ▼
 海滩高度场 ──► 地形网格 ──► 主场景渲染 ──► SSR ──► ACES/sRGB ──► HUD
```

`Beach.update()` 每帧写入太阳、雾、云影和相机参数；`ShadowSystem.update()` 必须在
主渲染前运行；云层 `render()` 之后才能更新 `SkyCube` 和星空遮挡。

## 如何在自己的项目中复用

### 先选择复用层级

| 层级 | 耦合度 | 需要一起复制 | 适合场景 |
| --- | --- | --- | --- |
| 体积云 | 低 | `src/clouds/*` | 已有自己的场景，只想要云 |
| 级联阴影 | 中 | `src/scene/shadow/*` + `src/scene/beach/constants.ts`（或替换默认值） | 自写 ShaderMaterial 的场景 |
| 程序化草地 | 中 | `src/grassland/*` + `src/atmosphere.ts` + `src/scene/shadow/shadowChunk.ts` + PBR 贴图 | 需要大面积可交互草地 |
| 大气/星空 | 中 | `src/atmosphere.ts` + `src/astro/*` + `src/scene/StarField.ts` + `stars.bsc5` | 需要统一的天空和昼夜 |
| 扫描山体 | 高 | `src/massif/*` + `src/scene/massif/beachMassif.ts` 参考 + 大气/阴影依赖 | 接受扫描块 + 高度场资产 |
| 整个海滩 | 很高 | `src/app.ts` + `src/scene/*` + 全部共享运行时 | 以本项目为起点改造成自己的海岸 |

### 坐标与单位约定

这是复用前最重要的一条：

- **云、阴影、海岸**：世界单位是 **公里**。`ShadowSystem` 的 `splits` 也是公里。
- **草地**：内部是 **米**；通过 `worldOrigin` 和 `worldUnitsPerMeter` 接到宿主世界。
- **扫描山体**：资产按 **米** 制作；接入公里级场景时整体乘 `0.001`，shader 用
  `uWorldScale` 保持米制噪声和贴图尺度。
- 如果你的项目是米制世界，建议在复用云/阴影时先把世界缩放成公里，或者同步修改
  shader 中的距离单位和 `splits`，不要只改一个地方。

### 复用体积云

`src/clouds/` 是耦合最低的模块：只依赖 Three.js，噪声在启动时程序化烘焙，不需要外部贴图。

```ts
import * as THREE from "three";
import { VolumetricClouds } from "./clouds/Clouds";

const clouds = new VolumetricClouds(renderer, {
  coverage: 0.8,
  density: 6.0,
  cloudBottom: 1.4,   // km
  cloudTop: 4.3,      // km
  resolutionScale: 0.4,
  steps: 64,
});

// 每帧渲染一次；使用 clouds.texture 的 pass（天空、水面反射、最终合成）都要在它之后：
clouds.render(camera, sunDir, sunColor, sunIntensity, dt);

// clouds.texture: RGB = 预乘的散射光，A = 云层透射率
// 合成公式：finalColor = sceneColor * cloud.a + cloud.rgb
```

要点：

- `sunDir` 是**指向太阳**的单位向量。
- `cloudBottom` / `cloudTop` 使用场景单位；如果场景是公里，就填公里。
- `planetRadius` 用来保持大世界的浮点精度，默认 6360（公里）；单位变化时要一起改。
- 低分辨率 + 时间累积是性能关键；`resolutionScale: 0.4` 是项目默认值。

如果还需要天空立方体（用于水面反射和星空遮挡）：

```ts
import { SkyCube } from "./clouds/SkyCube";

const sky = new SkyCube(renderer, { faceSize: 128, blend: 0.35 });

// 必须在 clouds.render() 之后调用；每次只更新一个 cube face
sky.update(clouds, camera, sunDir, true);

// sky.target.texture 是 THREE.CubeTexture
```

### 复用级联阴影

`src/scene/shadow/` 适用于**自己写 ShaderMaterial、没有使用 Three.js 灯光系统**的场景。
它不依赖 `renderer.shadowMap`。

注意：`ShadowSystem.ts` 为了默认参数引用了 `src/scene/beach/constants.ts`；复用时可
一并复制，或把 `TERRAIN_SIZE` / `H_MIN` / `H_MAX` 换成你自己的地形常量。

```ts
import * as THREE from "three";
import { ShadowSystem } from "./scene/shadow/ShadowSystem";
import { SHADOW_GLSL } from "./scene/shadow/shadowChunk";

const shadows = new ShadowSystem(renderer, {
  mapSize: 2048,
  splits: [0.03, 0.26, 1.9], // km
  bias: 3.5,
});

// 普通网格投射体
shadows.addCasterTree(rocks, undefined, "rocks");

// 高度场地形：几何是平面网格，高度在纹理里
shadows.addHeightFieldCaster(terrainMesh, heightTexture, sizeKm, hMin, hSpan);

// 材质里共享 shadows.uniforms，并在 fragment shader 里加入 SHADOW_GLSL
const material = new THREE.ShaderMaterial({
  uniforms: {
    ...shadows.uniforms,
    // ...你自己的 uniforms
  },
  vertexShader: /* glsl */ `
    varying vec3 vWorld;
    varying vec3 vNormal;
    varying float vDist;
    // ...
  `,
  fragmentShader: /* glsl */ `
    ${SHADOW_GLSL}
    // ...
    float vis = sunShadow(vWorld, vDist, normalize(vNormal));
    // vis: 1.0 = 被太阳照亮，0.0 = 在阴影里
  `,
});

// 每帧，必须在主渲染之前：
shadows.update(scene, camera, sunDir);
```

要点：

- `splits` 是每个级联的远边界，单位公里。
- 投射体必须加入阴影相机的 layer；`addCaster` / `addCasterTree` 会处理。
- 接收材质需要 `SHADOW_GLSL` 和 `shadows.uniforms`；两者缺一不可。
- 高度场地形必须用 `addHeightFieldCaster`，否则阴影会按平面网格计算。
- 阴影只在相机/太阳变化时重绘；静止时几乎没有开销。

### 复用程序化草地

`src/grassland/` 是一个相对独立的草地运行时，核心入口是 `ProceduralGrassland`。
它的 shader 依赖 `src/atmosphere.ts` 和 `src/scene/shadow/shadowChunk.ts`，复用时要
把这两个文件一起带上。

```ts
import * as THREE from "three";
import { ProceduralGrassland } from "./grassland";

const grass = new ProceduralGrassland({
  params: {
    coverage: 0.9,
    viewDistance: 220,
    windSpeed: 4.2,
    windDirection: 28,
  },
  palette: {
    grassDark: "#3f4b29",
    grassLight: "#8b9360",
    bladeTip: "#b8b47e",
  },
  fieldSource: {
    // 参数是“草地局部米”，返回世界高度和 0..1 的植被遮罩
    heightAt: (x, z) => myTerrainHeight(x, z),
    maskAt: (x, z) => myGrassMask(x, z),
  },
  worldOrigin: new THREE.Vector3(0, 0, 0),
  worldUnitsPerMeter: 1,       // 公里世界填 0.001
  textureBase: "/textures/pbr", // 需要 web/ 下的 moss/soil 贴图
  uniforms: { ...shadows.uniforms }, // 草叶采样级联阴影
  terrainTextures: false,      // 宿主自己画地面时关掉草地地面材质
  frustumCulled: false,        // 宿主坐标和草地局部坐标不同，交给内部剔除
});

scene.add(grass);

// 每帧：
grass.setLighting({ sunDirection, sunColor, sunIntensity, ambientColor, fogColor, fogDensity });
grass.update(time, camera);
```

要点：

- `heightAt` / `maskAt` 的坐标是**草地局部米**，不是宿主世界坐标。
- `worldOrigin` 是草地局部 `(0,0,0)` 在宿主世界中的位置。
- `worldUnitsPerMeter` 决定局部米到宿主单位的缩放；公里场景用 `0.001`。
- `terrainTextures: false` 适合“宿主已经有地面材质”的情况；否则草地会自己画一层地面。
- `uniforms` 必须在构造时传入（例如阴影 uniform），运行时再补会导致 shader 重新编译。
- 需要 `public/textures/pbr/web/` 下的苔藓/土壤贴图；没有贴图时会退回程序化地面并打印警告。

### 复用扫描山体

`src/massif/` 比前三个模块耦合高：它需要扫描资产、放置参数、宿主高度场和一套共享
uniform。最稳妥的复用方式是**复制 `src/massif/` 和 `src/scene/massif/beachMassif.ts`
作为参考实现**，然后替换高度场和材质参数。

大致流程：

```ts
import { loadScanKit, type ScanId } from "./massif/scans";
import { buildMassif } from "./massif/assembly";

const subset: ScanId[] = [
  "namaqualand_cliff_01",
  "namaqualand_cliff_02",
  "rock_moss_set_02",
  "namaqualand_boulder_02",
  "namaqualand_boulder_03",
  "namaqualand_boulder_04",
  "namaqualand_boulder_05",
  "namaqualand_boulder_06",
  "namaqualand_boulders_01",
  "boulder_01",
  "rock_moss_set_01",
];

const kit = await loadScanKit(undefined, subset, true);

const assembly = buildMassif(kit, {
  shared,                       // ScanMaterialUniforms：太阳、雾、苔藓、雪、贴图尺度
  terrainMaps: { rock, rock2 }, // 两套 1K 岩石贴图
  field,                        // MassifField：center / radius / height / normal
  radiusScale: 1.6,
  // 宿主接入时可传 heightTexture / minHeight / hostAtmo / hostGrade 等
});

scene.add(assembly.group);
```

`beachMassif.ts` 里已经处理好这些宿主细节，值得直接对照：

- 把 `beachHeight` 的公里高度场换成米制 `MassifField`
- 共享海滩的大气 uniform，保证山体和沙面的雾/环境光一致
- 用同一个高度纹理做“地形/山体”像素级交接
- 为反射 pass 隐藏高开销的岩块
- 提供 `update()`、`setVisible()`、`dispose()`

如果只需要“远山剪影”，不必复用完整扫描山体；可以用低模 + 程序化材质，成本低得多。

### 复用大气、太阳和星空

```ts
import * as THREE from "three";
import {
  ATMOSPHERE_GLSL,
  createAtmosphereUniforms,
  sunTransmittance,
} from "./atmosphere";
import { StarField } from "./scene/StarField";

const atmo = createAtmosphereUniforms();

const sunColor = sunTransmittance(12, new THREE.Color()); // 太阳高度角 12°

// 材质 fragment shader 里加入 ATMOSPHERE_GLSL，并共享 atmo uniforms
const material = new THREE.ShaderMaterial({
  uniforms: { ...atmo },
  fragmentShader: /* glsl */ `
    ${ATMOSPHERE_GLSL}
    // atmoAmbient(...)、atmoApplyFog(...) 等
  `,
});

// 星空：需要 public/stars.bsc5；没有时使用内置亮星回退
const stars = new StarField(20);
await stars.ready;
scene.add(stars.object);
stars.setOpacity(0.8);
stars.setOrientation(latitudeDeg, localSiderealTimeDeg);
```

`atmosphere.ts` 的关键约定：

- 雾密度单位是 **1/km**，`uFogScaleHeight` 是公里。
- `sunTransmittance()` 和 shader 使用同一套 Rayleigh/Mie 常数，太阳颜色和天空不会脱节。
- 把 `atmo` 对象按引用共享给所有材质；更新一个 `IUniform` 就会同步所有材质。

### 整场景复用

`src/scene/beach/` 与 `src/scene/massif/` 是 Reynisfjara 的宿主实现，和具体 DEM、
海岸线、公里坐标强绑定。想复用整个海滩，建议：

1. 复制 `src/app.ts`、`src/scene/`、`src/massif/`、`src/grassland/`、`src/clouds/` 等模块。
2. 替换 `heightField.ts` / `reynisfjaraDem.ts` / `coastLine.ts` 里的地形数据。
3. 调整 `beach/params.ts` 的默认值和 `app.ts` 的相机初始位置。
4. 保留 `ShadowSystem`、`Clouds`、`SkyCube` 的更新顺序，不要改变单位约定。

### 资源路径与部署

运行时使用根绝对路径：

```text
/models/scans/<id>/<id>_1k.gltf
/textures/rock/...
/textures/pbr/web/...
/stars.bsc5
```

如果部署在子路径（例如 GitHub Pages 的 `/repo/`），需要同步修改 `vite.config.ts` 的
`base`、`scans.ts` 的 `BASE`、`groundTextures.ts` / `beachMassif.ts` 的贴图路径，或者
在服务器上把这些目录挂到站点根目录。

## 项目结构

```text
index.html                 主页面
walk.html                  步行体验页面
src/
  app.ts                   主入口：renderer、帧循环、inspector 接线
  atmosphere.ts            大气/雾/太阳透射率
  perf.ts                  GPU timer query 性能采样
  postfx.ts                后处理辅助
  astro/                   太阳、月亮、星表数学
  clouds/                  体积云、天空立方体、云噪声
  scene/
    Beach.ts               海滩世界组装
    beach/                 地形、水面、贴图、参数、shader
    massif/                山体与海蚀柱的宿主接入
    shadow/                级联阴影与 GLSL 采样块
    StarField.ts           星表驱动的天球
  massif/                  扫描山体运行时：扫描、拼装、减面、材质
  grassland/               程序化草地运行时
  ui/                      参数面板
  walk/                    角色控制、脚印、波纹、shader patch
public/                    运行时资源（gitignore；npm run assets）
scripts/                   资源下载、截图、性能工具
docs/                      架构文档、工程笔记、展示图
```

`src/massif/` 和 `src/grassland/` 是独立的特性运行时；`src/scene/` 是公里级宿主接入层。
步行页通过 `src/walk/bridge.ts` 复用同一个 `app.ts` 和 renderer。

## 资产与许可

- 代码：**MIT**，见 [LICENSE](LICENSE)。
- 运行时资产：**CC0**，通过 `npm run assets` 下载。
- 资产来源与许可见：
  - `public/models/scans/CREDITS.md`
  - `public/textures/rock/CREDITS.md`
  - `public/textures/CREDITS.txt`
  - `public/textures/pbr/README.md`
- `public/stars.bsc5` 是 Yale Bright Star Catalogue v5 的紧凑数据（公共领域天文数据）。

## 文档

- [架构与模块图](docs/ARCHITECTURE.md)
- [扫描山体笔记](docs/scan-massif.md)
- [程序化草地笔记](docs/procedural-grassland.md)
- [水体系统改造](docs/water-rework.md)
- [级联太阳阴影](docs/sun-shadows.md)

`docs/` 里的内容是开发过程中的工程记录，包含测量数据和失败尝试，不是 API 手册。

## 历史实验

开发期间的草地、苔原、mountain lab、scan-massif lab、shadow lab 独立页面已经从
开源树中移除；其中可复用的部分已经并入 `src/massif/` 和 `src/grassland/`。
