# 素材台账（本地个人测试用途）

> 本项目用于个人试玩与公开非商业演示，不商用。以下记录每个外部模型与贴图的来源与授权状态；其中 amvlab 系列（CC BY 4.0）已按许可要求在本文档与 `public/models/AMVLAB-LICENSE.txt` 中署名、附许可链接并说明修改。

## 一、3D 模型

### 1.1 飞机模型

| 文件 | 对应机型 | 来源 URL | 作者 | 授权 | 备注 |
|---|---|---|---|---|---|
| `public/models/Grab3D-PassengerAirplane.glb` | A320 精模（29,706 面，2K 贴图） | https://grab3d.com/models/vehicles/passenger-airplane | Grab3D | CC0 1.0 | 免署名可商用；当前默认主角机 |
| `public/models/A320_nologo.glb` | A320neo | https://github.com/amvlab/aircraft-models | amvlab | **CC BY 4.0** | 需署名 + 许可链接 + 注明修改；本地个人测试无风险 |
| `public/models/A350_nologo.glb` | A350-900 | 同上 | amvlab | **CC BY 4.0** | 同上 |
| `public/models/A380_nologo.glb` | A380 | 同上 | amvlab | **CC BY 4.0** | 同上 |
| `public/models/B737_nologo.glb` | B737-800 | 同上 | amvlab | **CC BY 4.0** | 同上 |
| `public/models/B787_nologo.glb` | B787-9 | 同上 | amvlab | **CC BY 4.0** | 同上 |
| `public/models/Mint-double-deck-superjumbo-airliner.glb` | A380 客机（备选） | https://mint.gg/free-cc0-3d-models | Mint | CC0 1.0 | AI 生成，免署名可商用 |
| `public/models/Mint-jumbo-wide-body-airliner.glb` | B777 风格宽体 | 同上 | Mint | CC0 1.0 | 同上 |
| `public/models/Mint-commercial-passenger-airliner.glb` | 窄体客机 | 同上 | Mint | CC0 1.0 | 同上 |
| `public/models/Mint-cargo-transport-plane.glb` | 货运运输机 | 同上 | Mint | CC0 1.0 | 同上 |
| `public/models/Mint-firefighting-water-bomber-plane.glb` | 消防水轰机 | 同上 | Mint | CC0 1.0 | 同上 |
| `public/models/Mint-low-poly-jet-airliner.glb` | 轻型支线喷气机 | 同上 | Mint | CC0 1.0 | 同上 |
| `public/models/Mint-black-private-jet.glb` | 黑色公务机 | 同上 | Mint | CC0 1.0 | 同上 |
| `public/models/Mint-jet-trainer-aircraft.glb` | 教练机 | 同上 | Mint | CC0 1.0 | 备用，未接入机型列表 |

amvlab 许可全文见 `public/models/AMVLAB-LICENSE.txt`。
Mint 模型均为 CC0 1.0 Universal（public domain dedication），可商用、可修改、无需署名、无需账号。

### 1.2 地面设备与场景模型

| 文件 | 用途 | 来源 URL | 作者 | 授权 | 备注 |
|---|---|---|---|---|---|
| `public/models/Scene-airport-jet-bridge.glb` | 停机坪登机桥 | https://mint.gg/free-cc0-3d-models | Mint | CC0 1.0 | 运行时按包围盒归一化到真实尺度 |
| `public/models/Scene-airport-passenger-stairs-truck.glb` | 客梯车 | 同上 | Mint | CC0 1.0 | 同上 |
| `public/models/Scene-airport-baggage-cart.glb` | 行李拖车 | 同上 | Mint | CC0 1.0 | 同上 |
| `public/models/Scene-airport-catering-truck.glb` | 餐饮车 | 同上 | Mint | CC0 1.0 | 同上 |
| `public/models/Scene-aircraft-fuel-tanker-truck.glb` | 加油车 | 同上 | Mint | CC0 1.0 | 同上 |
| `public/models/Scene-aircraft-cargo-loader.glb` | 货运装载机 | 同上 | Mint | CC0 1.0 | 同上 |
| `public/models/Scene-aircraft-tow-tug.glb` | 飞机拖车 | 同上 | Mint | CC0 1.0 | 同上 |
| `public/models/Scene-oak-tree.glb` | 橡树（备用） | 同上 | Mint | CC0 1.0 | 备用未接入（当前树木为程序化生成） |
| `public/models/Scene-pine-tree.glb` | 松树（备用） | 同上 | Mint | CC0 1.0 | 备用未接入 |

### 1.3 已下载但未接入（备选池）

`A320.glb` / `A350.glb` / `A380.glb` / `B737.glb` / `B787.glb` / `EVTOL.glb` / `drone.glb`（amvlab，含商标版本）与各 `_nologo` 版本为备选池。当前机型列表优先使用 CC0 与无商标版本。

## 二、贴图与环境光照（Poly Haven）

来源：https://polyhaven.com/a/textures 与 https://polyhaven.com/a/hdris
授权：**CC0 1.0**（全部免署名、可商用、可修改）

| 文件 | 用途 |
|---|---|
| `public/textures/kloofendal_48d_partly_cloudy_puresky_2k.hdr` | 主环境光照（晴空，IBL / PMREM） |
| `public/textures/qwantani_mid_morning_puresky_2k.hdr` | 备选环境（清晨） |
| `public/textures/dikhololo_night_2k.hdr` | 备选环境（夜间场景） |
| `public/textures/grass_ground_{Diffuse,nor_gl,Rough}.jpg` | 地表 PBR 三件套 |
| `public/textures/grass_medium_01_{Diffuse,nor_gl,Rough}.jpg` | 草地变体 |
| `public/textures/asphalt_01_{Diffuse,nor_gl,Rough}.jpg` | 跑道 / 道肩沥青 |
| `public/textures/concrete_{Diffuse,nor_gl,Rough}.jpg` | 航站楼 / 塔台混凝土 |
| `public/textures/gravel_{Diffuse,nor_gl,Rough}.jpg` | 碎石道面 |

## 三、程序化生成（无外部授权）

天空穹顶、地形高度场与顶点色、植被密度场、树木（阔叶 + 针叶，低多边形实例化）、岩石、云层（积云 + 卷云）、海洋、跑道标线纹理、机场灯牌、塔台、航站楼、机库、停机坪飞机剪影、城市楼群与玻璃幕墙、河流、公路网、探索航标环、襟翼 / 升降舵 / 方向舵 / 起落架等可动部件、引擎喷流与航行灯——全部由代码实时生成，无外部素材依赖。

## 四、待补充 / 需确认

| 目标机型 | 状态 | 备注 |
|---|---|---|
| C919 | **未找到干净现成 GLB** | 当前以「窄体单通道客机」（`Mint-commercial-passenger-airliner.glb` / `A320_nologo.glb`）替代，**并非原厂 C919 模型**。若后续要精确还原，需在 Sketchfab 按 `C919` / `COMAC` 检索并确认授权 |
| C909（ARJ21） | 待检索 | 同上，当前用支线喷气机模型替代 |
| B747-8 | 待下载 | Sketchfab `Free Boeing 747 Replica (Low-Poly / Basic Model)`，57.5k 面，**CC BY**，需署名 |
| 更精细的 A380 | 备选 | Sketchfab `Airbus A380 — G-XLEA`，377k 面，**CC0**，需 Blender 减面到约 10 万面后再用 |

## 五、公开发布授权核对（当前状态）

1. **amvlab 系列（CC BY 4.0）**：A320neo / A350 / A380 / B737 / B787 五个模型已在本台账与 `public/models/AMVLAB-LICENSE.txt` 标注作者、许可链接及修改说明；若嵌入游戏内展示页，可再补一行 credits。
2. **Grab3D / Poly Haven / Mint**：CC0，无需署名，但建议在 credits 页列出来源以示尊重。
3. **本次新增的地面设备模型**：全部 Mint CC0，同样无需署名。
4. 若替换掉 amvlab 模型为全 CC0 组合，则整个项目可做到零署名发布。
