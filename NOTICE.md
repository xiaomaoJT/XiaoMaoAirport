# 第三方素材署名与许可声明（NOTICE）

本文件汇总项目中使用的第三方美术资产及其授权要求；逐文件明细见 [`ASSETS.md`](ASSETS.md)。这些资产**不受**项目根目录 `LICENSE`（MIT）覆盖，各自保留原许可。

## 1. CC BY 4.0 — 需署名

**amvlab 飞机模型**（`A320_nologo.glb`、`A350_nologo.glb`、`A380_nologo.glb`、`B737_nologo.glb`、`B787_nologo.glb` 等）

- 作者：amvlab
- 来源：https://github.com/amvlab/aircraft-models
- 许可：Creative Commons Attribution 4.0 International (CC BY 4.0)
- 许可链接：https://creativecommons.org/licenses/by/4.0/
- 许可全文副本：`public/models/AMVLAB-LICENSE.txt`
- 修改说明：仅做 glTF 格式转换与 Meshopt/WebP 压缩及尺寸归一化，未改变几何与配色。

## 2. GNU General Public License v2 — 独立美术资产

**An-225 梦想号**（`public/models/An225.glb`）

- 作者：Flightradar24 / FlightGear 社区
- 来源：https://github.com/Flightradar24/fr24-3d-models （`models/an225.gltf`）
- 许可：GNU GPL v2
- 许可链接：https://www.gnu.org/licenses/old-licenses/gpl-2.0.html
- 修改说明：glTF 1.0 → 2.0 格式转换与 Meshopt/WebP（512px）压缩，未改动几何与涂装。
- 说明：该模型作为独立美术资产随项目分发，保留原许可与署名，不将 GPL 传染至项目原创代码。

## 3. CC0 1.0 Universal — 免署名（仍列出以示致谢）

| 来源 | 作者 / 站点 | 许可链接 | 用途 |
|---|---|---|---|
| https://grab3d.com/models/vehicles/passenger-airplane | Grab3D | https://creativecommons.org/publicdomain/zero/1.0/ | A320 精模等 |
| https://grab3d.com/models/vehicles/race-car · https://grab3d.com/models/vehicles/sports-car | Grab3D | 同上 | 赛车（方程式 / 跑车） |
| https://mint.gg/free-3d-models/formula-race-car | Mint | 同上 | F1 赛车 |
| https://mint.gg/free-3d-models / https://github.com/mintdotgg/free-3d-models | Mint | 同上 | 飞机、车辆、地勤设备、机场建筑、聚落建筑等 |
| https://github.com/zuujis-cc0/free-game-assets-aircraft | Zuujis | 同上 | B747-400、An 系列战斗机、G650、协和号等 |
| https://polyhaven.com/a/textures · https://polyhaven.com/a/hdris | Poly Haven | 同上 | PBR 地表贴图与 2K HDRI |

上述 CC0 资产在本项目中仅做 Meshopt + WebP 压缩、减面、尺寸归一化与顶点量化浮点化，免署名、可修改、可商用。

## 4. 程序化内容

地形、树木、岩石、云层、海洋、跑道标线、小区道路、特效贴图与全部游戏逻辑由本项目代码实时生成，无第三方授权依赖。
