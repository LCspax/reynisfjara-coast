# 太阳阴影系统 — 级联阴影贴图

> 主场景（`/` 雷尼斯黑沙滩）原本没有任何投影：整片沙滩、草甸、岩峰、海蚀柱都没有影子。
> 本文记录加入的阴影系统、为什么不能直接用 `renderer.shadowMap`、以及踩到的一个硬限制。

## 1. 为什么不是 `THREE.DirectionalLight.castShadow`

场景里没有一个 `THREE.Light`。所有表面都是手写 `ShaderMaterial`（沙面、水面、扫描岩、草叶），
各自从 `uSunDir` 算自己的光照，没有一个使用 three 的 `<lights_fragment_*>` 片段。
`renderer.shadowMap` 只会喂给通过那套 chunk 取光的材质；把沙滩换成 `MeshStandardMaterial`
等于扔掉整个观感。

所以阴影贴图由 `src/scene/shadow/ShadowSystem.ts` 自己搭建，采样由 `src/scene/shadow/shadowChunk.ts`
里的 `sunShadow()` 完成 —— 一个函数，所有材质都能调用。

```
                 ┌────────────── ShadowSystem（每帧，按需） ──────────────┐
太阳方向 sunDir ─→│ 3 级级联拟合（CSM）→ 深度预渲染 → 深度打包进 RGBA8   │
相机 camera     ─→│ 数组纹理 3 层（uShadowMap, sampler2DArray）           │
                 └───────────────────────────────────────────────────────┘
                                    ↓ uniforms（每帧一次赋值）
   沙面/湿沙 · 水面 · 扫描岩（山体+海蚀柱）· 草甸 → sunShadow(P, dist, N) → 1 亮 / 0 影
```

## 2. 级联

| 级联 | 覆盖距离 | 用途 | 只画"近场投射体" |
| --- | --- | --- | --- |
| 0 | 0 → 30 m | 脚下沙滩、石块接触阴影 | 是 |
| 1 | 30 m → 260 m | 岸线、草甸近景、岩块 | 是 |
| 2 | 260 m → 1.9 km | 山体阴影、海蚀柱、远处草甸 | 否 |

- 每级 2048²，按相机视锥切片拟合正交光锥；光空间中心按纹素对齐（否则静止画面会持续抖动），
  尺寸量化到 1/128，避免纹素网格随相机厘米级移动而"爬行"。
- 沿光线方向额外留 0.55 km 的余量，把"站在太阳和接收面之间"的高处物体（山顶、石柱）
  收进贴图，而不是被近裁剪面切掉。
- 距离 < 级联边界 14% 的区间做级联混合，边界不是一条硬线。
- 默认总距离 1.9 km；`?shadowDist=` 或面板"阴影距离"可调。

## 3. 投射体

| 投射体 | 深度材质 | 备注 |
| --- | --- | --- |
| 主机地形（`beach.terrain`） | `HEIGHT_DEPTH_VERTEX` | 高度只存在纹理里（几何是平的 xz 网格），深度替身必须做同样的位移，否则山体投出的是一片沙滩形状的假影 |
| 扫描山体 backing（`massif-terrain`） | 通用深度材质 | 几何自带高度 |
| 山体 tiled blocks（~270 个） | 通用深度材质 | 7.9 M 三角形，**只进前两级级联**（`NEAR_LAYER`）：1 km 外 backing 的轮廓已经足够 |
| 海蚀柱 Reynoldsdrangar（36 个合并网格） | 通用深度材质 | 全部级联 |

草叶**不投射**：草叶的顶点着色器包含风场、弯曲、弧长补偿，做一个能复现它的深度替身成本远高于收益
（每一帧多一倍草叶几何）。草甸**接收**阴影。

深度通过 `packDepthToRGBA(gl_FragCoord.z)` 打进 RGBA8，而不是用 `DepthTexture`：
本项目材质是 GLSL1 风格的 `texture2D` 写法，纹理深度在 `texture2D` 下的返回通道是驱动相关的；
打包是 32 位有效精度的可移植做法。清屏色设为白色 → 解包为 1.0（"这里没有遮挡物"）。

投射体通过 **layer 2** 标记，阴影相机只看这一层，因此星空、水面、道具不需要每帧被隐藏。
`renderMaps()` 期间强制 `visible = true`（沙滩会在反射/水面两趟里隐藏自己的壳），
结束后按原值恢复，而不是一律置 true。

### 开销与缓存

相机位置/朝向/fov/aspect/near 与太阳方向组成一个签名，只有签名变化（角度阈值 0.02°）才重画。

- 静止画面 + 冻结时钟：每帧 0 draw call（`?perf=1` 的 `shadow` scope 显示 0.00 ms）。
- 时钟运行（×120）：约每 4 帧重画一次。
- `?perf=1` 下 `shadowBlocks` 探针可以把山体 blocks 关掉，用来给它们的三角形定价。

## 4. 光照里怎么用

阴影只削减**直接太阳**，天空光单独处理：

```glsl
float sunVis = sunShadow(P, dist, N);        // 9 tap PCF × 选中的那一级
vec3 sun  = uSunColor * uSunIntensity * ndl * sunVis;
vec3 col  = albedo * (sun + ambient * 0.85 * shadowSky(sunVis));
```

`shadowSky(vis)` 在阴影里把天光乘 0.82。这不是物理（遮挡物只挡掉一部分天穹），而是这个场景必需的：
默认太阳强度 0.30、天空是刻意的阴天，纯单次散射算出来的阴影在画面上几乎不存在
（一块 40 m 岩体投下的阴影只让均值从 96 掉到 88）。留 18% 天光衰减是"影子能被看见"和
"影子在物理上更准"之间的取舍，和电影渲染里的做法一致。

投影偏移用"沿法线偏移 ~4 纹素 + 深度偏置"组合：高度场上掠射角的深度误差就在法线方向上，
单纯加大常数偏置会把接触阴影整个掀起来。`?shadowBias=` 可调。

## 5. 一个硬限制：纹理单元

WebGL2/D3D11 的片元阶段最多 16 个纹理单元，而沙滩片元本来就正好用满 16 个
（高度、岸线距离、4 组 PBR 反照率+法线、泡沫、气泡、焦散、波纹法线、云天气图、烘焙天空立方体）。
第一版给 3 级级联各一个 sampler，直接编译失败：

```
THREE.WebGLProgram: Shader Error 1282 - VALIDATE_STATUS false
Program Info Log: FRAGMENT shader texture image units count exceeds MAX_TEXTURE_IMAGE_UNITS(16)
```

两处改动解决：

1. **3 级级联合成一张 `sampler2DArray`**（`WebGLArrayRenderTarget`，每级一层）→ 1 个单元。
2. **岸线距离场并入高度纹理的 B/A 通道**（同一张 2048² 图、同一次烘焙、同一采样级别）
   → 省掉 1 个单元。

之后沙滩着色器稳定在 16 个单元上限内，`?full=1` 强制完整着色器编译不再报错。
**给沙滩再加 sampler 之前必须先腾一个出来。**

## 6. 验证手段

```bash
# 完整着色器（跳过占位阶段）+ 固定时刻截图；capture 会等 #loading.done 再拍
node scripts/capture.mjs on="full=1&hour=8&ui=0&cam=-5,0,1.7,95,-8" \
                         off="full=1&hour=8&ui=0&cam=-5,0,1.7,95,-8&shadow=0"

# 只看"太阳可见性"本身（白=亮，黑=影），把"没有影子"和"影子朝反方向"区分开
node scripts/capture.mjs vis="hour=8&ui=0&cam=-5,0,1.7,95,-8&set=debugView:45"

# 主场景固定机位
http://127.0.0.1:5173/?shadow=1
```

> 独立的 `shadow-lab.html` 最小复现页已归档。它曾用 1 km 方块世界 + 同一套
> ShadowSystem / 同一个 GLSL chunk，在 3 秒内区分"矩阵错了"和"太阳方向没有可遮挡物"。
> 现在主场景仍可通过 `?perf=1` 和 `__dev.shadowProbe(i)` 检查级联贴图。

`?perf=1` 打开后 `__dev.shadowProbe(i)` 会回读第 i 级贴图，返回覆盖率与参数 ——
全白的贴图意味着投射体没进去，和"贴图是黑的但矩阵错了"是两种完全不同的 bug。

## 7. 开关

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `?shadow=0` | 开 | 关闭整套阴影（A/B 截图用） |
| `?shadowMap=2048` | 2048 | 每级贴图边长 |
| `?shadowDist=1.9` | 1.9 | 最远级联边界，km |
| `?shadowBias=3.5` | 3.5 | 深度偏置倍率 |
| `?shadowReef=0` | 开 | 海蚀柱不投射 |
| `?shadowBlocks=0` | 开 | 山体 blocks 不投射 |
| 面板 → 显示 | — | 太阳阴影开关 / 强度 / 分辨率 / 距离 |

## 8. 已知取舍

- **草叶不投射**（见 §3）。
- **级联 2 不含山体 blocks**：1 km 外它们只有几像素，backing 的轮廓已覆盖。
- **掠射角的接触阴影**：法线偏移 4 纹素在级联 2 是 10 m。远距离阴影与投射物之间可能"脱开"几米，
  在 1 km 处不可辨；级联 0/1 是厘米级。
- 阴影**不进入平面反射的几何本身**，但镜像渲染时采样同一张图，所以水面里的影子是自洽的。
