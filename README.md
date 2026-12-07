# Rogue Fable III 《盗贼寓言 III》— PS Vita 原生中文移植版

<p align="center">
  <img src="docs/screenshots/main-menu.png" alt="Rogue Fable III PS Vita 主菜单" width="780" />
</p>

<p align="center">
  <a href="https://github.com/KoWming/RogueFable3-PSVita/actions/workflows/release-vpk.yml"><img src="https://github.com/KoWming/RogueFable3-PSVita/actions/workflows/release-vpk.yml/badge.svg" alt="Build and Release PS Vita VPK"></a>
  <a href="https://github.com/KoWming/RogueFable3-PSVita/releases/latest"><img src="https://img.shields.io/github/v/release/KoWming/RogueFable3-PSVita?label=Latest%20VPK" alt="Latest VPK"></a>
  <img src="https://img.shields.io/badge/Platform-PS%20Vita%20(HENkaku%20%2F%20Vita3K)-00439C?logo=playstationvita&logoColor=white" alt="Platform: PS Vita">
  <img src="https://img.shields.io/badge/Title%20ID-RF3PORT01-246643" alt="Title ID: RF3PORT01">
  <img src="https://img.shields.io/badge/%E5%8E%9F%E7%94%9F%E5%88%86%E8%BE%A8%E7%8E%87-960%C3%97544-007EC6" alt="原生分辨率: 960×544">
  <img src="https://img.shields.io/badge/%E6%B8%B2%E6%9F%93%E5%90%8E%E7%AB%AF-vita2d%20%2F%20SceGxm-5C4EE5" alt="渲染后端: vita2d / SceGxm">
  <img src="https://img.shields.io/badge/JS%20%E5%BC%95%E6%93%8E-QuickJS--ng-E05D44" alt="JS 引擎: QuickJS-ng">
</p>

本项目为经典传统 Roguelike 地牢探索游戏 **《Rogue Fable III》（盗贼寓言 III）** 的 **PlayStation Vita 原生中文移植版**。项目在不改动原版 114 个核心玩法脚本逻辑的前提下，通过 C11 原生宿主运行时（`QuickJS-ng` + 定制 `Phaser 2` 硬件渲染适配层 + `vita2d`/`SceGxm` 批处理管线 + 预烘焙中文字形图集 + C 原生寻路/视野加速内核），实现了 PS Vita 掌机原生满屏运行、完整实体按键与触屏双模操控以及即装即玩体验。

---

## 移植声明与上游项目致谢

> [!IMPORTANT]
> **AI 辅助移植声明**：本项目的 PS Vita 原生 C 运行时、Phaser 2 兼容与保留模式渲染层、`SceGxm` 显存生命周期恢复机制、流式音频混音驱动、预烘焙中文字形图集、掌机手柄/触屏交互适配、C 原生地图/寻路/视野性能优化内核以及自动化回归测试套件，均**由 AI 辅助完成移植开发与验证**。  
> **PS Vita 移植整理与发布**：凯友mrp下载

### 上游仓库与原作者信息

| 模块 / 角色 | 上游仓库 / 作者 | 版本 / 说明 |
| :--- | :--- | :--- |
| **中文完整汉化上游仓库（`src/` 基础）** | [https://github.com/Panda-995/RogueFable3](https://github.com/Panda-995/RogueFable3) | Commit `67ea634`（补全技能、天赋、状态与 UI 汉化） |
| **早期中文汉化上游仓库** | [https://github.com/jeason1997/RogueFable3](https://github.com/jeason1997/RogueFable3) | 汉化作者：**Jeason1997** |
| **原版游戏作者与素材** | **Justin Wang**（*Rogue Fable III* v1.3） | 音效：`www.kenney.nl` & `ArtisticDude`；音乐：`Nooskewl Games` |
| **嵌入式 JavaScript 引擎** | [https://github.com/quickjs-ng/quickjs](https://github.com/quickjs-ng/quickjs) | Commit `947ffe4`（MIT License，含 PS Vita `newlib` 适配补丁） |

---

## 游戏真实运行 UI 截图

以下截图均为移植版在 `960×544` PS Vita 原生视口分辨率下的真实运行画面：

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/main-menu.png" alt="主菜单界面" />
      <br />
      <sub><b>主菜单界面</b>（原版动态探索地牢背景与焦点高亮导航）</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/class-select.png" alt="职业选择界面" />
      <br />
      <sub><b>职业与每日挑战选择</b>（10 大职业与连胜记录统计）</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/dungeon-gameplay.png" alt="地牢探索界面" />
      <br />
      <sub><b>地牢实机探索</b>（C 原生加速小地图、光照视野与快捷栏）</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/character-menu.png" alt="角色属性与装备界面" />
      <br />
      <sub><b>角色属性与天赋树</b>（支持十字键焦点游标与触屏拖拽换装）</sub>
    </td>
  </tr>
  <tr>
    <td align="center" colspan="2">
      <img src="docs/screenshots/controls-help.png" alt="PS Vita 控制说明界面" width="68%" />
      <br />
      <sub><b>PS Vita 专属控制说明</b>（实体按键与前触摸屏完整映射指南）</sub>
    </td>
  </tr>
</table>

---

## PS Vita 移植特性亮点

- **零插件依赖，即装即玩**：默认采用预编译 `SceGxm` 着色器的 `vita2d` 硬件批处理渲染后端，**无需**额外部署 `libshacccg.suprx` 或 `kubridge.skprx` 等内核/用户态插件。
- **字节码冷启动缓存**：首次启动自动将 114 个游戏脚本编译并序列化至 `ux0:data/RogueFable3/jsbc.bin`，后续启动直接映射字节码，冷启动秒进主菜单。
- **深度性能优化（60 FPS 目标帧率）**：
  - 将高频热路径（A* 寻路、全图自动探索 BFS、视野射线投射 LoS、小地图脏行光栅化、环形滚动图块矩阵 UTMS、场景树遍历与 Y 轴稳定排序）下沉至 C11 原生内核（`rf3_search.c`、`rf3_world.c`、`rf3_walk.c`、`rf3_floor.c`、`rf3_retained.c`）；
  - 预烘焙高清像素 + 中文点阵字形图集（`port/assets/font_atlas.bin`），实现 1:1 像素对齐的零抖动中文渲染。
- **掌机专属交互体验**：
  - **全菜单手柄焦点导航**：主菜单、职业/种族选择、角色面板、商店、祭坛、对话框及右侧 HUD 技能/装备栏均支持手柄无缝切换；
  - **智能自动探索跨层引导**：当前楼层全部探索完毕后按 `□` 自动弹出跨层导航提示框，一键自动寻路至下一层或上一层楼梯处；
  - **上下文感知 `L` / `R` 肩键**：平地战斗时保留 `L` 快速武器攻击、`R` 切换主副武器；站在楼梯格上时智能切换为 `L` 上楼梯、`R` 下楼梯；
  - **LiveArea 后台挂起与待机安全恢复**：完整适配 PS Vita 按 `PS` 键切回 LiveArea 桌面及系统待机唤醒后的 `SceGxm` 显存/着色器上下文恢复。

---

## 安装与运行说明（PS Vita / PS TV / Vita3K）

### 1. 运行环境要求
- 已破解变革系统（HENkaku / Enso `3.60` / `3.65` 及以上）的 **PS Vita** 或 **PS TV** 实机（亦兼容 **Vita3K** 模拟器）；
- 机身存储卡剩余空间建议不少于 **25 MB**。

### 2. VPK 安装步骤
1. 前往本仓库 [Releases](../../releases) 页面下载最新带版本号的安装包（文件名格式：`RogueFable3-PSVita-v<版本号>.vpk`，例如 `RogueFable3-PSVita-v1.0.0.vpk`）。
2. 通过 USB 或 FTP 将 `.vpk` 文件传输至 PS Vita（如 `ux0:download/`）。
3. 在主机上打开 **VitaShell**，找到该 `.vpk` 文件并按下确认键安装（安装后桌面气泡 Title ID 为 `RF3PORT01`，名称为 **Rogue Fable III**）。
4. 点击桌面气泡启动游戏：
   - **首次启动**会显示加载进度并在 `ux0:data/RogueFable3/jsbc.bin` 生成字节码缓存（耗时数秒）；
   - **第二次及以后启动**会自动命中字节码缓存快速进入主菜单。

### 3. 存档与数据目录说明
游戏所有持久化数据均保存在 `ux0:data/RogueFable3/` 目录下：

| 文件路径 | 用途说明 |
| :--- | :--- |
| `ux0:data/RogueFable3/save_*.dat` | 当前局自动存档、全局职业解锁、成就与胜率统计数据 |
| `ux0:data/RogueFable3/jsbc.bin` | QuickJS 预编译字节码缓存（升级游戏版本后若脚本哈希变化会自动重建） |

---

## 按键与触屏操作说明

| 按键 / 输入 | 游戏内功能说明 |
| :--- | :--- |
| **十字键 / 左摇杆** | 八方向/四方向移动角色；在各类菜单、背包、对话框中移动高亮焦点 |
| **右摇杆** | 进入/移动右侧边栏焦点（技能栏 / 武器栏 / 消耗品背包 / `M` `C` `E` 快捷按钮） |
| **`×`（交叉键）** | 攻击最近敌人 / 互动；菜单确认；释放右摇杆选中的技能或使用物品 |
| **`○`（圆圈键）** | 取消瞄准或关闭当前菜单；退出右侧边栏焦点选择模式 |
| **`□`（方块键）** | **自动探索**（当前层探索完毕后会智能弹窗询问前往下一层或上一层楼梯） |
| **`△`（三角键）** | 打开或关闭 **角色属性/天赋/装备菜单** |
| **`L` 肩键** | **平地**：快速使用当前远程/近战武器攻击；**站在上行楼梯上**：前往上一层；**菜单内**：切换分类 |
| **`R` 肩键** | **平地**：快速切换武器（对应 `Qw`）；**站在下行楼梯上**：前往下一层；**菜单内**：切换分类 |
| **`SELECT`** | **一键快速休息**（原地连续休息恢复生命值与法力值，遇敌自动中断） |
| **`START`** | 打开或关闭 **游戏主菜单**（设置、控制说明、返回主菜单、退出游戏） |
| **前触摸屏** | 点击地图图块自动寻路/攻击；直接点选按钮与技能；在角色菜单中**按住拖拽**物品换装或丢弃 |

---

## 项目目录结构

```text
RogueFable3/
├── .github/
│   └── workflows/
│       └── release-vpk.yml        # GitHub Actions 自动测试、交叉编译与 VPK 版本发布工作流
├── docs/
│   └── screenshots/               # 游戏 960×544 原生分辨率真实运行 UI 截图
├── port/                          # PS Vita 原生移植运行时工程（CMake 构建入口）
│   ├── CMakeLists.txt             # 支持 PS Vita (VitaSDK) 与 Linux 桌面宿主的双平台构建配置
│   ├── app/                       # 游戏宿主入口 (game_main.c)：QuickJS VM、字节码缓存与帧循环
│   ├── assets/                    # 预烘焙中文字形与像素字体图集 (font_atlas.bin)
│   ├── desktop/                   # Linux 桌面端无头测试与软件帧缓冲宿主支持
│   ├── platform/                  # 平台抽象层（PS Vita 按键/触屏/文件 I/O 与桌面脚本回放）
│   ├── runtime/                   # 核心运行时（vita2d/GXM 批处理渲染、流式音频、C 原生寻路/视野内核）
│   │   └── js/                    # Phaser 2 原生桥接适配层 (prelude.js, phaser.js) 与汉化补充词表
│   ├── sce_sys/                   # PS Vita LiveArea 气泡图标、启动背景与模板配置
│   ├── scripts/                   # 构建期 JS 脚本嵌入工具 (embed_js.py, embed_game_scripts.py)
│   ├── tests/                     # 核心游戏逻辑与 SceGxm 后台恢复回归单元测试
│   ├── third_party/               # 精简嵌入式依赖（QuickJS-ng 核心、stb_image/vorbis、minimp3）
│   └── vita/                      # PS Vita 线程栈/堆容量与系统生命周期参数配置
├── src/                           # 上游《Rogue Fable III》中文版核心游戏脚本与资源
│   ├── assets/                    # 游戏图块集、UI 精灵表、地图 JSON、音效与背景音乐
│   └── {ability,character,entity,generator,item,level,menu,ui}/ # 原版 114 个核心玩法脚本
├── VERSION                        # 当前发布版本号（更新提交后自动触发 GitHub Release 构建）
└── README.md                      # 项目说明文档
```

---

## 本地编译与 GitHub Actions 自动构建发布

### 1. 自动构建发布工作流（GitHub Actions）

仓库已配置 [`.github/workflows/release-vpk.yml`](.github/workflows/release-vpk.yml) 自动化发布流水线，支持以下两种触发方式：

1. **版本提交更新自动触发（默认）**：修改仓库根目录 [`VERSION`](VERSION) 文件中的版本号（如改为 `1.0.1`）并提交推送到 `main` 或 `master` 分支，自动创建对应 `v<版本号>` 标签并发布最新 VPK；
2. **手动网页触发**：在 GitHub Actions 页面选择 **Build and Release PS Vita VPK** 点击 `Run workflow`，可填入自定义版本号一键构建发布。

工作流执行时会自动完成：
- 运行 Node.js 游戏逻辑/性能回归测试与 C11 `SceGxm` 后台显存恢复单元测试；
- 在官方 `vitasdk/vitasdk:latest` 容器中交叉编译 Release 版 VPK，并自动将 `VERSION` 同步至 `sce_sys/param.sfo`；
- 校验 VPK 包结构完整性（验证 `RF3PORT01` Title ID、必要资源以及零 `.DS_Store` 等系统垃圾文件）；
- 生成包含发布版本号的安装包 **`RogueFable3-PSVita-v<版本号>.vpk`** 及配套 **`RogueFable3-PSVita-v<版本号>.vpk.sha256`** 校验文件，并自动创建/更新对应的 **GitHub Release**。

### 2. 本地交叉编译 PS Vita VPK

需预先安装 [VitaSDK](https://vitasdk.org/)（确保环境变量 `VITASDK` 已配置且已通过 `vdpm` 安装 `vita2d`）与 `CMake >= 3.16`、`Python 3`：

```bash
export VITASDK=/usr/local/vitasdk
export PATH="$VITASDK/bin:$PATH"

cmake -S port -B port/build-vita \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_TOOLCHAIN_FILE="$VITASDK/share/vita.toolchain.cmake"

cmake --build port/build-vita --target rf3_game.vpk-vpk -j"$(nproc)"

# 构建产物位于：port/build-vita/rf3_game.vpk
cp port/build-vita/rf3_game.vpk "RogueFable3-PSVita-v$(tr -d '[:space:]' < VERSION).vpk"
```

### 3. 本地桌面宿主构建与回归测试（无需 VitaSDK）

```bash
# 编译 Linux 桌面软件光栅化宿主目标（用于自动化截图、脚本回放与调试）
cmake -S port -B port/build-desktop -DRF3_DESKTOP=ON
cmake --build port/build-desktop -j"$(nproc)"

# 运行 JS 适配层与性能回归测试
node port/tests/test_gameplay_perf.cjs

# 运行 SceGxm 后台挂起与渲染恢复 C11 单元测试
gcc -std=c11 -O2 -Wall -Wextra -DRF3_VITA2D_GXM_WRAP_TEST=1 \
  -Iport/tests/vita2d_gxm_stubs -Iport/runtime \
  port/tests/test_vita2d_gxm_recovery.c \
  port/runtime/render_vita2d.c port/runtime/rf3_font.c port/runtime/rf3_profile.c \
  -lm -o /tmp/test_gxm && /tmp/test_gxm
```
