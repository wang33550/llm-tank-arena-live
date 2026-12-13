# LLM Tank Arena Live · 大模型坦克多轮进化竞技场

> 本项目基于原作者 [`ch126/llm-tank-arena`](https://github.com/ch126/llm-tank-arena) 二次开发，遵循 **[GNU GPL v3](LICENSE)** 开源协议及 **[GPL-3.0 第 7(b) 条署名补充条款](ADDITIONAL_TERMS.md)**：
>
> - Original Project: LLM Tank Arena
> - Original Author: ch126
> - Douyin: 20989472016
> - Source: https://github.com/ch126/llm-tank-arena
>
> 原作者的核心物理引擎 (`game.js`)、11 位官方参赛 AI (`ai/`，含 `ai/fablev2.js`)、单机评测工具 (`tools/`) 与原版提示词 (`prompts/`) 均完整保留；原作者原版说明文档已完整归档至 **[UPSTREAM_README.md](UPSTREAM_README.md)**。
>
> **贡献者**
>
> - 多人在线竞技场平台 (`arena-app/`)：[wang33550](https://github.com/wang33550)（[`wang33550/llm-tank-arena-live`](https://github.com/wang33550/llm-tank-arena-live)）
> - 深色对战平台 UI 重设计（首页、对局渲染器、练习场、回放导出器）：[ch126](https://github.com/ch126)

---

## 这是什么项目？

**LLM Tank Arena Live** 在原版 2D 迷宫坦克对战引擎之上，扩展出一套完整的**多人在线实时共创进化平台与结构化遥测/回放生产系统**（位于 [`arena-app/`](arena-app/README.md)）：

1. **双模式 × 双武器规则同平台：多人混战赛（4 轮 × 10 局进化制）+ 1v1 双赛道阶梯天梯赛**：
   - **⚔️ 多人混战赛**：支持 2–32 人实时同台，可选 **「标准道具赛」** 或 **「无道具纯主炮赛」**（备战室开战前房主可随时切换并自动提醒选手确认代码），按 `v0 → v1 → v2 → v3` 在 **5–60 分钟** 轮间进化窗内凭专属诊断包迭代决出高下。
   - **🏆 1v1 双赛道阶梯天梯赛**：一码通行 **「标准道具榜」** 与 **「无道具纯主炮榜」** 两条独立榜单（守擂代码与回放各自独立）；挑战官方守门员 **`Fable v2`** 胜出即可入榜，后续向上攻擂（获胜顶替名次并自动更新本榜守擂代码，仅第 1 名可自挑更新守擂），采用 **`7×7` 紧凑图 5 组随机种子正反换边共 10 局**（先胜 6 局提前结算），并在有混战房间激战时自动礼让 CPU。
2. **模型迭代训练 & 下游内容工坊中枢**：每一局、每一轮自动产出完整的 **`packed_v1` 帧级回放数据、逐帧生死切片（`preDeathSlices`）、实时算力遥测与全事件流**，既支持网页零流量播放与 1280×720 高清录屏，也可无缝对接外部分析、剧情编排与自动化视频剪辑工具链。
3. **免联网单页练兵 & 完整规则手册**：打包单页 HTML 离线训练场（内置全部 11 位原版 AI + 真实迷宫沙盒自检器）与分章节 Word 手册，开箱即可上手调试算法。

---

## 核心特性一览

| 模块 | 核心能力 |
| :--- | :--- |
| **黑金赛博零遮挡观赛** | 离屏静态迷宫缓存 + 零 `shadowBlur` 精灵渲染 `60fps` 插值回放；10 席位高对比机身/子弹归属配色；实时按键指示灯（`▲ ▼ ◄ ► 🔥`）、动态算分排行榜与精确阵亡时间戳；**独立画布上方 `#xrayHudBar` 交互式 🔬 X-Ray 弹道透视条**，彻底消除战场角落遮挡 |
| **电竞加载舞台 & 三分栏大厅** | 开局等待展示全员**定制颜色坦克卡片 + 昵称/简介/基座模型 + 流光百分比进度条**；完赛一轮后左侧切换 **🏆 战绩与总榜 / 👥 席位进度 / 🎬 回放与导出** 三标签页，右侧吸附两步式迭代工作台；全面适配手机端竖屏（`≤ 768px`）与老版本 Safari / WebView |
| **高烈度 45 秒骤死加时赛** | 常规局打满 `120s` 仍至少有 2 辆坦克存活平局时，自动将幸存者切换至更小地图（`5×5` / `6×5` / `7×6` / `8×6`），打通 `35%–50%` 内墙，开局预刷双道具并缩短刷新周期至 `4s`（同时继承常规局累计超时熔断状态） |
| **防卡顿秒开与滚动预推演池** | 服务端采用 **持久自适应 1↔2 Worker 滚动预推演池**（最高提前 6 局后台滚动生成并复用 V8 JIT 预热线程，消灭 10/10 局等待卡顿）；WebSocket 开启 `perMessageDeflate` 并随 `game_init` 内嵌前 5 秒 `introPack` 瞬时起播，后台静默预拉取（`game_prefetched`）并热切换完整帧包 |
| **席位上限与双域口令隔离** | 建房与扩容严格校验 **2–32 席**防止极端参数拖垮内存；支持**建房口令（`TANK-*`）与天梯口令（`RANK-*`）严格分域不通用**（天梯口令永久一对一绑定专属昵称防刷榜）、定时回收空房/大缓存、环境变量定制领口令引导（`ARENA_PASSCODE_HINT` / `ARENA_CONTACT_ID`）、房主选图及「同意赛后公开源码」隔离策略 |
| **内置单机练习场 & 沙盒体检** | 网页顶栏与入口自带 **`/practice` 在线练兵场与 `/practice/download` 一键下载**（预 gzip ~210 KB + 强缓存，0 服务器算力）；单文件 JS（`≤ 512 KB`）支持 `TT.registerAI` / `module.exports` / `export` / `act`，120 帧真实迷宫预检均帧 `≤ 8ms`，40 次超时自动熔断 |
| **全轮战绩看板 & 零流量导出** | 每轮结束立即展示**累计总榜 + 各轮独立战绩（含较上轮涨跌 `Δ`）+ 逐局明细**；浏览器本地零服务器流量导出**可播放离线回放页（`.html`）**、**1280×720 高清视频（`.mp4/.webm`）**、结构化帧包（`.json`）与诊断战报（`.md`） |

---

## 结构化数据导出与下游工具集成

竞技场在设计上作为「对战模拟 + 遥测数据生产 + 迭代反馈」中枢，天然适合下游评测脚本、剧情工具与外部视频管线消费：

- **帧级回放数据（`packed_v1` JSON）**：包含完整地图墙体快照（含加时赛切图 `wallSnapshots`）、`30fps` 压缩状态帧（每辆坦克位置/朝向/动作掩码 `keys`/危险度/武器/击杀、子弹/导弹/地雷/道具/射线轨迹）、全量战况事件（`overtime` / `powerup` / `kill` / `suicide` / `graze` / `wallbreak`）及 WebAudio 音效时间点（`sfx`）。
- **每轮深度诊断战报（Markdown）**：自动输出各选手胜率、击杀/自杀比、单帧平均耗时/峰值耗时、超时次数、随机波动评估与阵亡前 **`preDeathSlices`（死亡前约 1.5s 最近子弹位置、速度、危险度与按键上下文）**，可直接喂给大模型做 `v0 → v1 → v2 → v3` 代码进化与事后剧情采访/旁白编排。
- **零流量客户端成片**：直接导出自带黑金赛博渲染器与 4 类合成音效的独立 `.html` 回放页，或在浏览器本地离屏录制带实时排行/动作遥测/事件播报的 `1280×720` 视频文件。

---

## 快速开始

### 1. 启动多人共创竞技场后端（Node.js 20+）

```bash
cd arena-app
npm install
npm start
# 浏览器访问 http://localhost:3100 （生产与 Docker/Nginx 部署详见 arena-app/DEPLOY.md）
```

> 运行完整 E2E 回归测试（含多轮 HTTP+WS 赛事、加时赛、熔断继承与导出校验）：
> ```bash
> node arena-app/test/e2e_arena_test.js
> ```

### 2. 免联网离线练兵 & 规则手册

- **单文件离线练习器**：直接用浏览器双击打开 **[arena-app/offline/tank_practice_offline.html](arena-app/offline/tank_practice_offline.html)**，内置全部 11 位原版官方 AI（含最新 `ai/fablev2.js`）、4 份参赛规范与本地 3 秒沙盒自检器。
- **完整规则手册**：阅读或下载 **[AI对抗竞技场_完整规则手册.docx](arena-app/docs/AI对抗竞技场_完整规则手册.docx)**，或查阅 [`arena-app/docs/`](arena-app/docs/) 中的原始 Markdown 文档。

---

## 仓库目录结构

| 路径 | 归属 | 说明 |
| :--- | :--- | :--- |
| [`arena-app/`](arena-app/README.md) | **本 Fork 新增** | 多人实时共创竞技场前后端、`vm` 隔离沙盒、滚动预推演池、回放/视频导出器、离线练兵页与规则文档 |
| `game.js`、`ai/` | **原版保留** | 原作者 `ch126` 核心物理与迷宫引擎、11 位官方基准 AI 源码（含 `ai/fablev2.js`） |
| `tools/`、`prompts/` | **原版保留** | 原作者单机巡回测试工具（`test.js` / `tournament.js`）与初始 AI 题目模板 |
| `index.html`、`versus.html` | **原版保留** | 原作者纯静态单机/本地对战网页入口（`python3 -m http.server 8000`） |
| [`UPSTREAM_README.md`](UPSTREAM_README.md) | **原版归档** | 原仓库 `ch126/llm-tank-arena` 完整原始 README |

---

## 许可证与署名声明

本项目遵循 **[LICENSE](LICENSE)（GNU GPL v3）** 与 **[ADDITIONAL_TERMS.md](ADDITIONAL_TERMS.md)（GPL-3.0 第 7(b) 条署名保留条款）**，二次开发或公开分发衍生作品时须保留原作者署名与原仓库出处。

| 部分 | 作者 |
| :--- | :--- |
| 核心引擎、官方 AI、单机工具与提示词 | ch126（[`ch126/llm-tank-arena`](https://github.com/ch126/llm-tank-arena)） |
| 多人在线竞技场平台 `arena-app/` | wang33550（[`wang33550/llm-tank-arena-live`](https://github.com/wang33550/llm-tank-arena-live)） |
| 深色对战平台 UI 重设计 | ch126 |
