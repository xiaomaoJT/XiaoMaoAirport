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
| `public/models/B747-400.glb` | B747-400 女王 | https://github.com/zuujis-cc0/free-game-assets-aircraft | Zuujis | **CC0 1.0** | 原 `b744.glb`，经 gltf-transform Meshopt + WebP 压缩；已按实机比例归一化 |
| `public/models/G650.glb` | G650 公务机 | 同上 | Zuujis | **CC0 1.0** | 原 `g650.glb`，同上压缩与归一化 |
| `public/models/Concorde.glb` | 协和号超音速 | 同上 | Zuujis | **CC0 1.0** | 原 `concorde.glb`，同上压缩与归一化 |
| `public/models/F16.glb` | F-16 战隼 | 同上 | Zuujis | **CC0 1.0** | 原 `models/f16/F16.glb`，已按实机比例归一化 |
| `public/models/F22.glb` | F-22 猛禽 | 同上 | Zuujis | **CC0 1.0** | 原 `models/f22/f22.glb`，同上 |
| `public/models/F35.glb` | F-35 闪电 II | 同上 | Zuujis | **CC0 1.0** | 原 `models/f35/f35.glb`，同上 |
| `public/models/FA18.glb` | F/A-18 大黄蜂 | 同上 | Zuujis | **CC0 1.0** | 原 `models/fa18/fa18.glb`，同上 |
| `public/models/Typhoon.glb` | 台风战斗机 | 同上 | Zuujis | **CC0 1.0** | 原 `models/typhoon/typhoon.glb`，同上 |
| `public/models/An225.glb` | **An-225 梦想号**（六发双垂尾） | https://github.com/Flightradar24/fr24-3d-models/blob/master/models/an225.gltf | Flightradar24 / FlightGear 社区 | **GPL v2** | 原 glTF 1.0 转 glTF 2.0 + Meshopt / WebP（512px）压缩，约 128 KB；署名与许可说明见下文 |
| `public/models/stealth-fighter-6g.glb` | 六代隐身战机（概念） | https://mint.gg/free-3d-models/stealth-fighter-jet | Mint | CC0 1.0 | Meshopt + WebP（512px）压缩，136 KB；机头朝向已校准 |
| `public/models/stealth-flying-wing.glb` | 隐身飞翼轰炸机 | https://mint.gg/free-3d-models/stealth-bomber-flying-wing | Mint | CC0 1.0 | 同上压缩，162 KB |
| `public/models/uav-surveillance.glb` | 察打一体无人机 | https://mint.gg/free-3d-models/military-surveillance-drone | Mint | CC0 1.0 | 同上压缩，200 KB |
| `public/models/recon-drone-jet.glb` | 高空侦察机 | https://mint.gg/free-3d-models/high-altitude-reconnaissance-jet | Mint | CC0 1.0 | 同上压缩，156 KB |

### 1.2 赛车模型（首页「汽车 · 赛车」分类，按需加载）

| 文件 | 对应车型 | 来源 URL | 作者 | 授权 | 备注 |
|---|---|---|---|---|---|
| `public/models/race-formula.glb` | 杏色开放式方程式赛车 | https://grab3d.com/models/vehicles/race-car | Grab3D | CC0 1.0 | 19,440 面，原 1.1 MB → Meshopt + WebP 512px 压缩为 179 KB；四轮独立、无商标 |
| `public/models/race-sports.glb` | 珊瑚色双门跑车（白色赛车条纹 + 尾翼） | https://grab3d.com/models/vehicles/sports-car | Grab3D | CC0 1.0 | 34,763 面，原 1.5 MB → 同上压缩为 212 KB |
| `public/models/race-f1.glb` | 深灰红纹 F1 赛车 | https://mint.gg/free-3d-models/formula-race-car | Mint | CC0 1.0 | 18,402 面，原 1.7 MB → 同上压缩为 239 KB |

> 卡通 Q 版飞车（「小小卡丁」「霓虹飞车」）为项目原创程序化建模，无第三方依赖；玩法参考卡通竞速游戏的漂移 / 集气 / 氮气机制，不使用任何商业游戏模型或商标。

**An-225 模型署名与许可**：`models/an225.gltf` 来自 Flightradar24 3D models 仓库（https://github.com/Flightradar24/fr24-3d-models），依据该仓库 README 以 **GNU GPL v2** 授权；本项目对其做了 glTF 1.0 → 2.0 格式转换与 Meshopt/WebP 压缩（未改动几何与涂装）。GPL v2 全文：https://www.gnu.org/licenses/old-licenses/gpl-2.0.html 。该模型作为独立美术资产随项目分发，保留原许可与署名。

amvlab 许可全文见 `public/models/AMVLAB-LICENSE.txt`。
Zuujis CC0 仓库声明为 CC0 1.0 Universal（public domain dedication），免署名、可修改、可商用；本项目仅做格式压缩与尺寸归一化，未改变几何与配色。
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
| `public/models/pickup-truck.glb` | 机场引导车（可驾驶） | https://mint.gg/free-3d-models/download/pickup-truck | Mint | CC0 1.0 | Meshopt + WebP 压缩，约 532 KB |
| `public/models/police-car.glb` | 地勤巡逻车（可驾驶） | https://mint.gg/free-3d-models/download/police-car | Mint | CC0 1.0 | 同上，约 534 KB |
| `public/models/airport-fire-truck.glb` | 机场消防车（可驾驶） | https://mint.gg/free-3d-models/download/airport-fire-truck | Mint | CC0 1.0 | 同上，约 499 KB |
| `public/models/forklift.glb` | 叉车（备选） | https://mint.gg/free-3d-models/download/forklift | Mint | CC0 1.0 | 同上，约 493 KB，备用未接入 |
| `public/models/Scene-oak-tree.glb` | 橡树（备用） | 同上 | Mint | CC0 1.0 | 备用未接入（当前树木为程序化生成） |
| `public/models/Scene-pine-tree.glb` | 松树（备用） | 同上 | Mint | CC0 1.0 | 备用未接入 |

### 1.2b 自由世界动态生命与地标模型（Mint CC0 1.0）

来源：https://mint.gg/free-3d-models 与 https://github.com/mintdotgg/free-3d-models（`catalog.json`），全部 **CC0 1.0 Universal**，免署名可商用；本项目仅做 Meshopt + WebP（512px 上限）压缩与尺寸归一化。

| 文件 | 用途 | 原始模型 |
|---|---|---|
| `public/models/train-locomotive.glb` | 铁路机车 | Blue Freight Diesel Locomotive |
| `public/models/train-coach.glb` | 客运车厢 | Modern Passenger Train Coach |
| `public/models/ship-cargo.glb` | 远洋集装箱货轮 | Cargo Container Ship |
| `public/models/ship-tanker.glb` | 原油轮 | Oil Tanker Ship |
| `public/models/ship-ferry.glb` | 高速双体渡轮 | High Speed Catamaran Ferry |
| `public/models/ship-tugboat.glb` | 港口拖轮 / 内河船 | Harbor Tugboat |
| `public/models/bus-shuttle.glb` | 机场摆渡车 | Airport Shuttle Bus |
| `public/models/truck-container.glb` | 集装箱卡车 | Container Truck |
| `public/models/car-taxi.glb` | 城市出租车 | Black City Taxi |
| `public/models/car-suv.glb` | 城市 SUV | Black Crossover SUV |
| `public/models/person-man.glb` | 行人（男） | Walking Pedestrian Man |
| `public/models/person-woman.glb` | 行人（女） | Walking Pedestrian Woman |
| `public/models/wind-turbine.glb` | 风电场地标 | Wind Turbine |
| `public/models/landmark-tower.glb` | 地标观光塔 | Airport Control Tower |
| `public/models/port-terminal.glb` | 集装箱码头 | Container Port Terminal |
| `public/models/office-glass.glb` | 玻璃商务中心 | Glass Office Building |
| `public/models/gas-station.glb` | 公路加油站 | Modern Gas Station |
| `public/models/port-crane.glb` | 港口起重机 | Crawler Crane |
| `public/models/stadium.glb` | 城市体育场 | Football Stadium |
| `public/models/bridge.glb` | 悬索桥（备用池） | Red Suspension Bridge |

### 1.2c 防空导弹车 / 双管机枪车（Mint CC0 1.0）

来源：https://mint.gg/free-3d-models 与 https://github.com/mintdotgg/free-3d-models（`catalog.json`），全部 **CC0 1.0 Universal**；本项目仅做 Meshopt + WebP（512px 上限）压缩与尺寸归一化，并在底盘上叠加程序化 4 联装导弹发射架 / 双管机枪炮塔。两款底盘既用于敌军防空车辆，也加入首页「汽车」库并支持驾驶与车载武器开火。

| 文件 | 用途 | 原始模型 | 来源 URL |
|---|---|---|---|
| `public/models/missile-truck.glb` | 敌军防空导弹车底盘 | Military Cargo Truck | https://mint.gg/free-3d-models/military-cargo-truck |
| `public/models/machinegun-truck.glb` | 敌军防空机枪车底盘 | Military Utility Truck | https://mint.gg/free-3d-models/military-utility-truck |

### 1.2d 机场建筑与空中加油机（Mint CC0 1.0）

来源：`https://mint.gg/free-3d-models` 与 `https://github.com/mintdotgg/free-3d-models`（`catalog.json`），全部 **CC0 1.0 Universal**；本项目仅做 Meshopt + WebP（512px 上限）压缩与尺寸归一化。程序化建筑体仅保留为撞击碰撞盒，外观由下列模型异步替换。

| 文件 | 用途 | 原始模型 |
|---|---|---|
| `public/models/airport-terminal-building.glb` | 航站楼 | Airport Terminal Building |
| `public/models/airport-control-tower.glb` | 塔台 | Airport Control Tower |
| `public/models/aircraft-hangar.glb` | 机库 | Aircraft Hangar |
| `public/models/low-poly-warehouse.glb` | 货运仓库 | Low Poly Warehouse |
| `public/models/airport-windsock.glb` | 跑道风向袋 | Airport Windsock |
| `public/models/aerial-refueling-tanker-plane.glb` | 空中加油机 | Aerial Refueling Tanker Plane |

### 1.2e 聚落建筑：城市楼群 / 住宅小区 / 乡村房屋（Mint CC0 1.0）

来源：`https://mint.gg/free-3d-models`，全部 **CC0 1.0 Universal**；本项目先 `weld + simplify` 减面，再 `optimize --compress meshopt --texture-compress webp --texture-size 512` 压缩（单栋 2.2k–11.6k 三角面，69–306 KB）。`src/settlements.js` 按集群以 `InstancedMesh` 批量实例化并按相机距离剔除，密度与可视距离随画质档位（流畅/均衡/高清）分级，首帧渲染后渐进载入不阻塞启动；每栋建筑注册为统一三阶段可打击目标，反潜导弹命中后冒烟/着火，击毁塌陷为焦黑残骸。

| 文件 | 用途 | 归一化高度 |
|---|---|---|
| `public/models/apartment-tower.glb` | 高层公寓塔楼（城市） | 78 m |
| `public/models/city-building.glb` | 商务写字楼（城市） | 54 m |
| `public/models/residential-apartment.glb` | 多层居民楼（城市 / 小区） | 34 m |
| `public/models/suburban-house.glb` | 独栋住宅（小区 / 乡村） | 11 m |
| `public/models/modern-villa.glb` | 现代别墅（小区 / 乡村） | 12 m |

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
| `public/textures/grass_ground_{Diffuse,nor_gl,Rough}.webp` | 地表 PBR 三件套（JPG 转 WebP） |
| `public/textures/grass_medium_01_{Diffuse,nor_gl,Rough}.webp` | 草地变体（JPG 转 WebP） |
| `public/textures/asphalt_01_{Diffuse,nor_gl,Rough}.webp` | 跑道 / 道肩沥青（JPG 转 WebP） |
| `public/textures/concrete_{Diffuse,nor_gl,Rough}.webp` | 航站楼 / 塔台混凝土（JPG 转 WebP） |
| `public/textures/gravel_{Diffuse,nor_gl,Rough}.webp` | 碎石道面（JPG 转 WebP） |

原始 JPG 与未接入的备选 GLB 已移至 `assets-archive/`，不进入打包产物。

## 二之二、语音播报音频（Kokoro 神经语音）

`public/voice/` 下的 1489 条语音 MP3（246 条文案 × 6 个中文音色 = 1476 条，另加 `public/voice/en/` 下 13 条独立英文座舱呼号；含 136 条飞行播报、438 条首页切换播报、84 条纯中文座舱告警及动态文案片段，其中 5 条为赛车名称逐款播报）由本地离线运行 **Kokoro-82M v1.0** 生成（模型权重 https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0 ，Apache-2.0；中文音素化使用 `misaki[zh]`，英文呼号采用 Kokoro IPA 音素与 `am_michael` 座舱音色，1.22 倍速），共 6 个中文音色：`zf_xiaoxiao`（晓晓，默认）、`zf_xiaoyi`（晓伊）、`zm_yunyang`（云扬）、`zm_yunxi`（云希）、`zf_xiaoni`（晓妮）、`zm_yunjian`（云健），合计约 17 MB，按需加载。模型与音素化库不随项目分发，仅预生成结果音频；文案与文件映射见 `src/voice-clips.js`。全部播报（含动态目标、徽章、坠毁原因等）均使用 Kokoro 音频或 Kokoro 片段合成，不回退到浏览器系统语音；英文呼号由独立声道快速连播三次，与中文说明不重叠。运行时由 `src/audio-cache.js` 将常用告警与呼号预解码为 Web Audio AudioBuffer 并缓存复用，避免移动端出现的句间网络空白与 seek 缓冲；解码失败时回退到强引用 HTMLAudioElement 缓存池。

## 三、程序化生成（无外部授权）

天空穹顶、地形高度场与顶点色、植被密度场、树木（阔叶 + 针叶，低多边形实例化）、岩石、云层（积云 + 卷云）、海洋、跑道标线纹理、机场灯牌、塔台、航站楼、机库、停机坪飞机剪影、城市水泥台地基座与小区地坪/内部道路、河流、公路网、铁路轨道与枕木、海面深水航线与动态车流/列车/航运/行人调度、探索航标环、襟翼 / 升降舵 / 方向舵 / 起落架等可动部件、引擎喷流与航行灯——全部由代码实时生成，无外部素材依赖；城市楼群与住宅房屋已替换为上表 CC0 真实建筑 GLB。

## 四、待补充 / 需确认

| 目标机型 | 状态 | 备注 |
|---|---|---|
| C919 | **未找到干净现成 GLB** | 当前以「窄体单通道客机」（`Mint-commercial-passenger-airliner.glb` / `A320_nologo.glb`）替代，**并非原厂 C919 模型**。若后续要精确还原，需在 Sketchfab 按 `C919` / `COMAC` 检索并确认授权 |
| C909（ARJ21） | 待检索 | 同上，当前用支线喷气机模型替代 |
| B747-8 | 已用 B747-400 替代 | 已接入 Zuujis CC0 `B747-400.glb`，经典女王机型；暂不引入需署名的 Sketchfab CC BY 模型 |
| 更精细的 A380 | 备选 | 已有 amvlab `A380_nologo.glb` 与 Mint 双层宽体；Sketchfab `Airbus A380 — G-XLEA` 需 Blender 减面后再评估 |

## 五、公开发布授权核对（当前状态）

1. **amvlab 系列（CC BY 4.0）**：A320neo / A350 / A380 / B737 / B787 五个模型已在本台账与 `public/models/AMVLAB-LICENSE.txt` 标注作者、许可链接及修改说明；若嵌入游戏内展示页，可再补一行 credits。
2. **Grab3D / Poly Haven / Mint**：CC0，无需署名，但建议在 credits 页列出来源以示尊重。
3. **本次新增的地面设备模型**：全部 Mint CC0，同样无需署名。
4. 若替换掉 amvlab 模型为全 CC0 组合，则整个项目可做到零署名发布。
5. 项目原创代码见根目录 `LICENSE`（MIT），第三方署名摘要见 `NOTICE.md`，玩法与构建说明见 `README.md`。
