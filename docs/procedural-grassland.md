# 风原：超大规模程序化草地

这是对上一版“苔藓贴片 + 垫状体 + 草卡”方案的替换实现。目标不是再做一层近景装饰，而是
《对马岛之魂》式的大尺度草海：**海量真实草叶几何、程序化高度场、相机流式分块、统一风吹行波**。

> 独立的 `grassland.html` 实验页已从仓库归档。共享运行时仍在
> `src/grassland/`，由主场景的 `src/scene/beach/GrasslandVegetation.ts` 接入。
>
> 上一版苔原实验（`tundra.html`）也已归档，不再作为主方案。

主场景入口：

```text
http://127.0.0.1:5173/
```

---

## 1. 核心结果

- 默认 **1,589,100 片草叶**（提交实例数；默认草密度倍率 1.35，按植被遮罩保留）。
- 主海滩场景已改用本系统，旧的 `beach/Vegetation.ts` 卡片/实例植被不再实例化；草甸尺度和高度都由 `Beach` 的真实高度场决定。
- 草叶全部是程序化生成的 ribbon 几何，**没有使用草贴图、alpha card 或导入模型**。
- 草叶高度、宽度、倾斜、颜色、相位逐株变化；草叶根部固定在地形上，只有上部随风弯曲。
- 场景从相机附近一直铺到约 220 m，远处由地形草色和低密度草叶自然接管。
- 相机跨入新 8 m / 10 m / 64 m 网格时，只回收/重排边缘草块，不会整片重建。

主要文件：

| 文件 | 职责 |
| --- | --- |
| `src/grassland/ProceduralGrassland.ts` | 高度场、草地几何、分块 LOD、风场 uniform、生命周期 |
| `src/grassland/grasslandShaders.ts` | 草叶顶点风场、草叶光照、地表草色、天空 |
| `src/grassland/index.ts` | 对外导出 |
| `src/scene/beach/GrasslandVegetation.ts` | 主场景接入层：地形/高度场/光照同步 |
| `src/scene/beach/GrasslandVegetation.ts` | 主海滩接入层：坐标/高度场/光照适配 |
| `src/scene/beach/renderedGround.ts` | 按主场景地形三角面复算草根高度 |
| `src/scene/beach/Vegetation.ts` | 旧版卡片植被，已停用，仅保留作回滚参考 |

---

## 2. 草叶是真的几何

每片草叶由一条 3 段（近景）或 2 段（远景）的弯曲 ribbon 构成，每段 2 个顶点、2 个三角形。
一个草簇由多片草叶在局部空间中散开组成，而不是一张交叉面片。

四个草环，彼此重叠并在各自边界前完成淡出：

| 草环 | 网格大小 | 块数 | 每块草簇 | 每簇草叶 | 密度特征 |
| --- | ---: | ---: | ---: | ---: | --- |
| 前景细节 | 8 m | 25 | 1,300 | 9 | 约 183 片/㎡，相机周围 0–25 m |
| 近景主环 | 10 m | 121 | 900 | 6 | 约 54 片/㎡，覆盖到约 52 m |
| 中景过渡环 | 48 m | 24 | 3,500 | 4 | 约 6.1 片/㎡，重叠 42–94 m |
| 远景稀疏环 | 64 m | 48 | 3,200 | 2 | 低模草簇，负责 84–220 m |

草叶几何只生成一次，之后全部由 `InstancedBufferGeometry` 复用；每个 tile 只是同一个
pattern 几何在不同世界位置的 Mesh。相机移动只改变 tile 的归属位置，不重建顶点或实例。

草簇分布使用 tile 内的**纯随机撒点**而不是抖动网格，并让邻接 tile 的撒点范围轻微越界重叠。
这样既不会在 tile 边界留下 0.2–0.9 m 的空白缝，也不会在低草高时露出规则的点阵。

每个 tile 的根点还会在 CPU 上做一次独立的 90° 旋转、镜像、切向平移和微抖动，再 wrap 回
tile 范围；pattern 数量也从前景 3 / 近景 4 / 中景 2 / 远景 2 增加到 5 / 6 / 4 / 4。
因此同一份实例几何不会在每个网格上以相同队形重复，俯视时也不会出现规则的方格边界。

瓦片共用同一个 `ShaderMaterial`。Three.js 对连续使用同一材质的绘制只会在程序切换时上传
uniform，所以 `onBeforeRender` 改写 per-tile 旋转/偏移后必须设置
`material.uniformsNeedUpdate = true`；否则整片草会使用“本帧第一个绘制草块”的随机变换，
相机移动导致绘制顺序变化时，草地分布就会看起来频繁重排。该标志现在在每块草绘制前设置，
每个 `cellX/cellZ` 的随机变换是固定的，不会随玩家位置重新洗牌。

### 2.1 可调草叶骨骼分段

`bladeSegments`（UI 中为“草叶分段（近景）”）可在 1–6 段之间实时调整。调整时只重建
`InstancedBufferGeometry` 的草叶骨架，不重建高度场、tile 或风场：

```ts
grass.setBladeSegments(5); // 1..6，近景用于弯曲表现的段数
```

近景/细节环使用完整分段数；中景/远景环自动限制在 1–2 段，以控制远景成本。

---

## 3. 程序化高度场

`GrassFieldMap` 在启动时生成一张 **800 m × 800 m、768² 的浮点 RGBA 高度图**：

| 通道 | 内容 |
| --- | --- |
| R | 地形高度（米） |
| G | 植被遮罩（0..1） |
| B | 坡度（用于排除陡坡） |
| A | 生长势（成片的高草/矮草变化） |

地形网格的顶点高度直接来自同一份高度数据；草叶顶点着色器对同一张图采样，因此：

- 根系高度统一，不需要 CPU 逐叶查询；
- 地形与草叶之间的贴合误差由 `uRootSink = 0.025 m` 向下埋住（主海滩为 0.035 m）；
- 大面积裸地、碎石沟、坡面由同一遮罩控制，草不会长到陡坡或裸岩上。

高度场本身由程序噪声生成。远山由半径 238–386 m 的环形山脊叠加生成，
结合雾效和天空渐变形成封闭的大景。

### 3.1 苔藓 / 土壤地表 PBR

地形着色器在程序化底色的基础上叠加三套 CC0 贴图（2K，见 `public/textures/pbr/`）：

- **Moss 002**：覆盖植被遮罩内的苔藓地表。
- **Mud Forest**：湿润、深色的腐殖土，作为裸土主体。
- **Farm Soil**：干燥翻耕土，只以低频斑块混入，提供土块变化。

贴图只参与 **Albedo / Normal / Roughness / AO**，没有启用几何置换。当前地形网格约
31 万顶点、格距约 1.4 m，2K 置换图的高频细节无法被网格分辨；全域置换需要把地形细分到
厘米级，成本远高于收益。近景裸土如需真实轮廓起伏，应另建局部高细分地块，并让草根采样
同一份置换高度。

混合方式：

```text
fringe = noise(0.73/m) + noise(3.1/m)
lobe   = noise(0.21/m) + noise(1.15/m)
moss   = smoothstep(mask + fringe + lobe + medium)
soil   = mix(FarmSoil, MudForest, broad + medium)
edge   = damp peat / dead-grass tongue around moss boundary
```

- 苔藓边界被两层独立噪声打散，不会沿着高度场遮罩形成整齐等高线。
- 苔藓内部有细小裸土窗口，裸土内也会出现苔藓斑块。
- 边界加入湿润深色带与枯草/泥炭过渡，避免绿色直接跳到黑色。
- 两套土壤的 UV 旋转、平铺尺度与苔藓不同，减少同频重复纹理。
- 贴图法线在距离 28–165 m 间逐渐退化为几何法线，避免远景闪烁。
- `grass.ready` 在贴图上传完成后 resolve；加载失败时自动退回纯程序化地表，不影响演示启动。

运行时使用 `public/textures/pbr/web/` 中的 1K 版本（由 `npm run assets` 下载）：2K 原图单套
已足够，但三套 12 张 2K RGBA 会占约 200–260 MB 显存；1K + 土壤 ARM 打包后约 50–65 MB。
每像素共 10 次地表贴图采样（3 张 Albedo、3 张 Normal、Moss Rough/AO、2 张土壤 ARM）。
没有新增地形三角形、draw call 或草叶实例。

---

## 4. 风场：从单片叶子到整片草海

所有 tile、所有草叶共享同一个世界坐标行波：

```text
phase = dot(worldRoot, windDir) * TAU / wavelength
      - time * windSpeed * TAU / wavelength
      + perInstancePhase
wave  = sin(phase)
front = pow(0.5 + 0.5 * sin(phase - 1.05), 3)
bend  = bladeHeight * windStrength * flex² * (base + gust * (wave + front))
```

- **根部固定**：弯曲权重是 `flex²`，根部为 0。
- **连续波前**：相位只取决于世界位置和统一时间，不依赖 tile、相机或帧。
- **波前速度**：`windSpeed` 直接是 m/s，`wavelength` 是米，二者决定视觉传播速度。
- **叶片颤动**：每片草叶有独立相位，叠加高频细碎抖动。
- **颜色同步**：草尖反照率也乘同一行波，远处能看到整片草海变亮/变暗的波带。
- **地表同步**：地表草色使用相同的行波相位，因此远景与草叶 LOD 不会一个动一个不动。

验证数据：固定机位 t=0.20 与 t=0.90 两帧（间隔 0.70 s），在 8/255 阈值下 **35.9% 像素发生改变**，
说明变化不是少量近景抖动，而是整片草海在移动。

---

## 5. 分块与 LOD

- **细节环** 8 m tile，5×5，只替换离开视野边缘的记录；14–25 m 淡出。
- **近景环** 10 m tile，11×11；38–52 m 淡出。
- **中景环** 48 m tile，5×5 去除中心一块，共 24 块；42–94 m 覆盖，74–94 m 淡出。
- **远景环** 64 m tile，7×7 去除中心一块，共 48 块；84 m 之后可见，淡出由 `viewDistance` 控制。
- 所有层都在自己的 tile 覆盖面结束前完成淡出，并且相邻层有 8–12 m 的重叠区，避免硬切。
- 遮挡剔除由每块 `frustumCulled = true` 完成；草叶实例在顶点阶段按遮罩/密度/距离丢弃。
- 低草高时顶点着色器自动提高 1.0–1.8 倍的实例保留率，并用米级干涉场打散分布，避免“变矮就稀疏”。

---

## 6. 光照与颜色

- 太阳低角度、逆光；草叶有一个专门透光项，使草尖在逆光下呈金色。
- 草地底部有基础暗化，地表在近距离还会被植被遮罩压暗，制造草层体积。
- 地表颜色与草叶颜色共用绿色、干草色和黑色沙土色板；远处按 `farCanopy` 渐变为平均草色。
- 天空使用独立全屏穹顶着色器，暖色地平线 + 冷色天顶 + 日照光环 + 薄云噪声。
- 全部 ShaderMaterial 内部完成 ACES / sRGB，不依赖外部后处理即可得到统一输出。

---

## 7. 参数

```ts
const p = grassland.params;

p.coverage = 0.9;       // 草场覆盖遮罩
p.density = 1.35;       // 草密度倍率，实时生效；可调至 2.5
p.heightScale = 0.34;   // 草高倍率（几何 authored 为 1 m）
p.widthScale = 1.0;     // 草叶宽度/簇幅
p.bladeSegments = 3;    // 草叶骨骼段数，1–6，调整会重建草叶几何
p.pbrStrength = 1.0;    // 苔藓/土壤贴图混合，0 = 纯程序化地表
p.pbrNormalStrength = 0.85; // 贴图法线强度
p.viewDistance = 220;    // 远景草淡出距离

p.windDirection = 28;    // 度
p.windStrength = 1.0;
p.windSpeed = 4.2;       // m/s
p.waveLength = 13.0;     // m
p.gust = 0.9;
p.flutter = 0.55;
```

所有参数都是 uniform，不需要重建。`coverage` / `density` 是由顶点着色器直接丢弃实例，
不产生 fragment 成本。

---

## 8. 演示与验证

```bash
npm run dev
# http://127.0.0.1:5173/
```

调试 URL：

| 参数 | 作用 |
| --- | --- |
| `?t=2.9` | 固定风场时间 |
| `?ui=0` | 隐藏界面 |
| `?view=low\|edge\|ridge\|wide` | 预设机位，`edge` 为苔藓/土壤近景交界 |
| `?cam=x,y,z,tx,ty,tz` | 自定义机位，单位 m，y 为相对地面高度 |
| `?segments=1..6` | 覆盖草叶骨骼段数，用于 A/B 截图 |
| `?wind=0` | 关闭弯曲强度，检查分布与 LOD 接缝 |
| `?height=0.2` | 覆盖草高，检查低草密度 |
| `?pbr=0..1` | 地表 PBR 混合强度，`0` 为纯程序化对比 |
| `?pbrnormal=0..2` | 地表法线贴图强度 |
| `?still=1` | 只渲染一帧 |

`window.__grassland` 暴露 `grass / params / camera / controls / renderer / setView / stats`。

已通过：

- `npx tsc --noEmit`
- `npm run build`
- 浏览器无 JS / GLSL 编译错误
- 风场连续帧差异验证
- `?pbr=0` / `?pbr=1` 地表 A/B 对比，及苔藓/土壤交界近景检查
- 主场景默认海景、向陆、沿岸和俯视机位渲染，确认草根贴合、无水面穿草、反射 pass 不绘制草
- 主场景验收图：[`docs/media/grassland.png`](media/grassland.png)

---

## 9. 已接入主海滩场景

主场景使用千米坐标，草地使用米制坐标。接入层在
[`src/scene/beach/GrasslandVegetation.ts`](../../src/scene/beach/GrasslandVegetation.ts)，
`Beach` 已不再实例化旧的 `beach/Vegetation.ts`。

1. **坐标适配**：草地核心新增 `worldOrigin` 与 `worldUnitsPerMeter`。瓦片、风场和
   草叶仍以米计算，上传 GPU 前由 `uWorldOrigin + local * uUnitScale` 转成主场景 km；
   相机位置则反向转回草甸局部米。按相机距离分块/淡出，全部沿用原来的数值。
2. **真实地形采样**：`GrasslandFieldSource` 把 `beach.heightField.at(x,z)` 烘进
   800 m 草甸高度场；按 `shoreDistanceAt` 留出 10–30 m 盐雾裸沙带，按海拔
   62–104 m 淡出，再用两层 patch 噪声打散边缘。坡度仍由草地核心根据高度差计算。
3. **单一地面**：草地自带的 PBR 地面 Mesh 在主场景隐藏，避免与海滩地形双层重叠。
   草根直接落在 `Beach` 地形的高度上；所有地表颜色、湿沙、泡沫仍由海滩材质负责。
4. **光照/色调**：主场景没有启用 renderer tone mapping（海滩材质自己在 shader 里做
   ACES + sRGB）。草地因此使用 `manualGrade`，在片元里应用同一个 ACES 和
   `sceneParams.exposure`，否则同一太阳下草地会比沙滩暗一档。
5. **风与可见性**：`Beach.update` 把云层风向量、风速、太阳、曝光和主相机一起传给
   草地；反射 pass / 隐藏沙滩时，草地跟随旧植被同样隐藏。`Beach.setVegetationEnabled()`
   提供独立的植被总开关。
6. **参数面板**：主 GUI 的“植被 / 草甸”文件夹绑定 `ProceduralGrassland.params`：
   显示植被、覆盖密度、密度倍率、草高、叶宽、草叶分段、远景距离、风摆倍率。
   除“草叶分段”会重建草叶骨架外，其余都是实时 uniform。

烟测机位：`/?cam=-60,0,2,90,-5`（向陆）、`/?cam=-60,0,2,180,-7`（沿岸）。
草甸覆盖相机周围约 800 m；继续走出该烘焙区域需要重新生成高度场，当前没有做动态重定位。

---

## 10. 限制与后续优化

- 当前没有草叶阴影、角色踩踏、物理交互；这些需要深度/碰撞或 compute pass。
- 主海滩的高度采样不是直接读 1 m 高度场，而是复算 `buildGroundGrid()` 的三角形插值
  （`RenderedGroundHeight`），再向下埋 3.5 cm；独立演示仍使用程序高度场 + 2.5 cm 下沉。
  地形如果是全新的非规则网格，需要提供对应的三角面高度采样。
- 远景是低模草 + 程序化地表草色的混合，不是真正无限密度；继续扩大范围需要
  按相机距离的 tile 流式加载和显存预算管理。
- 主海滩草甸目前是一块以初始岸段为中心的 800 m 烘焙区域。相机走出该区域后需要
  重建 `GrasslandFieldSource`；后续可改成按网格块异步烘焙并复用同一批 tile。
- WebGL2 没有 geometry shader，草叶 LOD 只能在实例/顶点阶段完成；进一步接近 3A
  效果需要 compute shader / GPU culling / impostor 距离场。
