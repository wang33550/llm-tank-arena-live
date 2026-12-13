# arena-app · LLM Tank Co-Creator Live Arena

> 本目录是 **`wang33550/llm-tank-arena-live`** 的多人实时共创竞技场核心应用，基于根目录原作者 `ch126` 的 `game.js` 引擎构建，遵循 [GPL-3.0](../LICENSE) 与 [第 7(b) 条署名条款](../ADDITIONAL_TERMS.md)。

## 目录架构

```text
arena-app/
├── server/
│   ├── index.js              # HTTP + WS 服务器（/practice 强缓存路由、房间/1v1天梯/九人混战Elo/开源展厅/换肤全接口）
│   ├── room_manager.js       # 房间状态机、三模式（标准道具/无道具纯主炮/战术有限弹仓）、2–32 人校验与滚动预推演池
│   ├── ladder_manager.js     # 1v1 三赛道阶梯天梯（标准/无道具/有限弹仓、向上攻擂、7 天 Action Tape 60fps 守擂回放归档）
│   ├── ffa_ladder_manager.js # 常驻九人 9×9 异步混战 Elo 天梯（三赛道、9 档官方 AI 陪练补位、逐局轮座、成对对比 Elo）
│   ├── community_store.js    # 64×64 DIY 坦克皮肤零依赖 PNG 存储 & 持口令认证发布的战车开源展厅
│   ├── sim_engine.js         # 隔离物理引擎封装、可选有限弹仓、平滑动态缩圈 obs.zone、3s 道具落点预告、Action Tape 60fps 录像重建
│   ├── sim_worker.js         # Worker Thread 执行单元（运行 QuickJS+V8 preflight 与 runGame，含 resourceLimits）
│   ├── qjs_bridge.js         # QuickJS WASM (0.32.0) 硬隔离沙盒（32 MiB 堆内存 + 256 KiB 栈 + 多阶段高压帧预检）
│   ├── ai_sandbox.js         # 双层安全沙盒（QuickJS WASM 硬隔离预检 + Node vm DONT_CONTEXTIFY 稳态推演与 40 次超时熔断）
│   ├── scoring.js            # 积分规则计算（存活/击杀/排名/自杀）、跨轮累计总榜 Δ 与诊断报告生成
│   └── passcode_store.js     # 一次性建房（TANK-*）与天梯（RANK-*）分域口令存储及热更新校验
├── public/
│   ├── index.html            # 多模式入口（多人房间/1v1三榜天梯/九人混战Elo/开源展厅）、64×64 换肤工坊与页脚署名
│   ├── styles.css            # 深色对战平台样式体系与 ≤768px / ≤520px 手机端自适应排版
│   ├── skin_spec.js          # 前后端共用的 64×64 坦克皮肤遮罩规范（强制保留 32.5% 席位色窗与炮口通道，防隐身皮）
│   ├── arena_canvas.js       # 离屏静态迷宫缓存、60fps 插值、DIY 皮肤/头顶分格弹药条/动态缩圈/3s 道具预告环/护盾渲染
│   ├── replay_exporter.js    # 零服务器流量独立 .html 回放页打包器 & 1280×720 .mp4/.webm 浏览器端含音效录屏器
│   └── app.js                # WS 同步、Action Tape 60fps 历史回放、单帧步进（-1/+1帧）、点击高亮追踪与 IndexedDB 缓存
├── docs/                     # 赛程规则、代码规范、引导手册、提示词模板及整理后的 Word 手册 (.docx)
├── offline/                  # 单文件免联网离线练习、逐局录像与含音效视频导出页面 (.html)
├── scripts/                  # 离线包构建脚本、Word 手册生成脚本、命令行批量换边测试器（practice_cli.js）、口令工具（passcode_ctl.js）
└── test/
    ├── e2e_arena_test.js     # 多人混战 8 套完整自动化测试（预检、加时赛、熔断、4 轮 HTTP+WS、离线包、导出器）
    ├── ladder_smoke_test.js  # 天梯全链路测试（口令分域防窜用、守门员关卡、排名反超、第 1 名自我更新）
    └── merge_features_test.js# QuickJS 硬隔离、有限弹仓、Action Tape 60fps 重建、九人 Elo、皮肤反作弊与开源展厅回归测试
```

## 关键设计指标

- **沙盒超时分级**：代码加载 `500ms`、`init() ≤ 500ms`、热身前 5 帧 `≤ 150ms`、稳态 `≤ 50ms/帧`（15 次超时降频至 `25ms`）、120 帧真迷宫预检均帧 `≤ 8ms`，单局累计 40 次超时熔断（进入 45s 加时赛时继承累计超时次数）。
- **自适应预推演与零卡顿**：按 `os.cpus().length` 上限启用持久 1↔2 Worker 滚动预推演（落后低于 2 局时双核并发追赶，充足后回落单核为 HTTP/WS 留出余量）；`game_init` 携带前 5s `introPack` 瞬时起播并推送 `game_prefetched` 后台静默拉取下一局完整包。
- **结构化与练习路由**：
  - `GET /practice` & `GET /practice/download`：提供单文件离线练习场在线访问（gzip + `ETag` 强缓存）与下载；
  - `GET /api/rooms/:code/live-game?round=R&game=G`：返回预压缩 `packed_v1` 帧与事件包（支持 gzip）；
  - `GET /api/rooms/:code/report`：生成含全轮战绩与 `preDeathSlices` 的 Markdown 诊断报告；
  - 支持环境变量 `ARENA_PASSCODE_HINT` 与 `ARENA_CONTACT_ID` 动态下发领口令引导，源码不硬编码个人联系方式。

## 本地运行与测试

```bash
npm install
npm start                # 默认监听 http://localhost:3100
node test/e2e_arena_test.js
node test/ladder_smoke_test.js
node test/merge_features_test.js
```

生产环境 HTTPS / Nginx 反代 / Docker / 口令鉴权说明请参见 [DEPLOY.md](DEPLOY.md)。
