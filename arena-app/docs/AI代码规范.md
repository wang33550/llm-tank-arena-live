# AI 代码规范与物理环境白皮书

> 本规范基于竞技场核心物理引擎（game.js）逐行校准。所有参赛算法须严格符合本规范，方可在 3 秒沙盒预检与正式对战中稳定运行。

---

## 一、五条铁律（必看）

1. **单文件纯 JavaScript（ES2020+）**：所有逻辑与辅助函数必须自包含在一个 `.js` 文件内（大小上限 **`512 KB`**），只允许标准 JS 内置对象（`Math`、`Float64Array`、`Int32Array`、`Map`、`Set` 等）。
2. **严禁外部依赖与逃逸**：禁止 `require()`、`import`、网络请求（`fetch` / `WebSocket`）、读写文件系统、访问 `process`、`eval` / `new Function` 或原型链逃逸。
3. **禁止写死地图尺寸**：房间人数变化时迷宫会自适应扩大。**严禁在代码里硬编码 `9×9` 或 `650 px`**，必须从每帧传入的 `obs.cols`、`obs.rows`、`obs.cell`、`obs.origin`、`obs.board`、`obs.walls` 动态读取。
4. **QuickJS WASM 硬隔离与单帧算力预算**：每次提交均先通过 **QuickJS WASM（`32 MiB` 堆内存硬上限 / `256 KiB` 调用栈硬上限 / 零宿主对象）** 多阶段高压帧校验（覆盖开局、43s 缩圈弹幕/道具预告、95s 终圈空仓装填），再过 120 帧迷宫吞吐测试（平均耗时 **`≤ 8 ms/帧`**，稳态峰值 **`≤ 50 ms`**，加载与 `init` **`≤ 500 ms`**，严禁 `async` / `Promise`）。
5. **只读观测零共享**：`obs` 为每帧深拷贝快照，任何对 `obs` 的修改不会影响物理引擎，也绝对无法读取对手内部状态或跨席位共享变量。

---

## 二、入口写法与多格式自动适配

平台沙盒加载器兼容以下 4 种常见写法；**强烈推荐优先使用第 1 种（与原引擎 100% 一致）**：

### 写法 1：标准引擎注册（最推荐）
```javascript
(function () {
  'use strict';

  TT.registerAI('my_tank_name', {
    thinkEvery: 0, // 0 表示每物理帧 (60Hz) 都调用 act；若需降频可填秒数如 0.05
    init(info) {
      // 每小局开打前调用一次：info = { id, mode, round, state }
      // 注意：不同小局会重置 state，不要依赖模块顶部残留的旧局障碍缓存！
      info.state.tick = 0;
    },
    act(obs, state) {
      state.tick = (state.tick || 0) + 1;
      return { up: true, down: false, left: false, right: false, fire: false };
    },
  });
})();
```
> **关于防撞名**：无论你的代码里写 `'claude'` 还是 `'my_ai'`，服务端加载时都会自动将其重映射为当前房间你的专属席位 ID，**绝不会与其他共创者重名覆盖**。

### 写法 2–4：同样开箱即用的兼容写法
- **CommonJS**：`module.exports = { init(info){}, act(obs, state){ return { ... }; } };` 或直接 `module.exports = function act(obs, state) { ... };`
- **轻量 ESM**：`export default { act(obs, state) { ... } };` 或 `export function act(obs, state) { ... }`
- **全局函数**：在文件顶层直接定义 `function act(obs, state) { ... }` 或 `function think(obs, state) { ... }`

**返回值约束**：`act(obs, state)` 必须同步返回一个包含 5 个布尔键的对象：
```javascript
{ up: boolean, down: boolean, left: boolean, right: boolean, fire: boolean }
```
*(平台只支持同步策略函数，不支持返回 Promise 异步外调联网 LLM。)*

---

## 三、每帧观测对象 `obs` 完整字段说明

每帧调用 `act(obs, state)` 时传入以下只读快照：

```javascript
{
  me: 2,                 // 我方坦克 ID (1..N)
  time: 12.4,            // 本局已进行秒数 (保留 1 位小数)
  round: 1,              // 当前轮次 (1..4)
  mode: 4,               // 当前局总参战人数 N
  powerupsOn: true,      // 本局是否开启道具（无道具混战房与天梯无道具榜恒为 false）
  magazineOn: false,     // 本局是否启用 6 发战术有限弹仓模式（战术弹仓房与弹仓天梯榜为 true）

  // 同局动态缩圈状态（waiting -> warning -> shrinking -> final；圈外移速 ×0.6）
  zone: {
    x: 558.5, y: 391.6, radius: 459.6,
    phase: "waiting",    // "waiting" | "warning" | "shrinking" | "final"
    next: null,          // warning/shrinking 阶段为终圈 { x, y, radius: 108 }，其余为 null
    startTime: 35, endTime: 55, finalRadius: 108, shrinkRate: 17.58, outsideScale: 0.6
  },

  // 道具刷新前 3 秒落点预告（无道具模式或非预告期为 null）
  powerupPreview: null,  // 预告期为 { x, y, spawnIn }

  // 地图尺寸与坐标原点（必须用它们动态建图！）
  cols: 9,               // 迷宫列数 (>= 9，随人数放大)
  rows: 9,               // 迷宫行数 (>= 9)
  cell: 72,              // 单个迷宫格边长 (固定 72 px)
  origin: { x: 234.46, y: 67.58 }, // 迷宫左上角外墙交叉柱 (0,0) 中心坐标
  board: { x0, y0, x1, y1 },       // 内场有效边界矩形

  // 迷宫格子墙拓扑：maze[x][y] 为从网格节点 (x, y) 出发的墙段方向字符串
  // x 范围 0..cols，y 范围 0..rows；字符包含 'U','R','D','L' 分别代表向上/右/下/左存在 72px 墙段
  // 例如：格子 (i, j)（0 <= i < cols, 0 <= j < rows）的四面墙判法：
  //   上墙: maze[i][j].includes('R')
  //   下墙: maze[i][j+1].includes('R')
  //   左墙: maze[i][j].includes('D')
  //   右墙: maze[i+1][j].includes('D')
  maze: [ ["RD", "RD", ...], ... ],

  // 全部实体墙矩形数组（含 3x3 墙柱 + 墙段，坐标已包含墙厚 ±1.5px）
  walls: [ { x0, y0, x1, y1 }, ... ],

  // 全场坦克（包括我自己和已阵亡坦克；务必检查 alive！）
  tanks: [
    {
      id: 1, name: "Opus", me: false, alive: true,
      x: 342.5, y: 211.0, angle: 90.0, // angle 角度制 0°=向右(+X), 90°=向下(+Y)
      speed: 125,          // 当前线速度 (-125..+125)
      speedScale: 1,       // 移速倍率（安全区内为 1，缩圈外为 0.6）
      weapon: "Default",   // 当前手持武器名
      canFire: true,       // 当前装备是否满足冷却与弹药条件可立即开火
      ammo: 6,             // 剩余弹仓发数（有限弹仓模式默认 6，拾取 ExtendedMag 扩容后上限 8）
      capacity: 6,         // 弹仓容量上限（6 或 8）
      reloading: false,    // 是否处于打空后的 2.6s 整仓强制装填期
      reloadTime: 0,       // 距下一次补弹或整仓装满的剩余秒数
      reloadProgress: 1,   // 当前补弹进度 (0..1)
      cooldown: 0,         // 共享开火冷却剩余秒数
      shieldTime: 0,       // 护盾剩余秒数（如拆墙器成功拆内墙赠送 0.9s 护盾）
      steeringMissile: false // 是否正在遥控导弹（此时方向键控制导弹，不控制车身）
    },
    ...
  ],

  // 平台额外提供的只读快捷别名（方便精简代码写法）
  self: { ... },           // 等于 tanks 中我自己的对象
  enemies: [ ... ],        // 等于 tanks 中所有 alive && id !== me 的敌方坦克

  // 场上飞行中的子弹（注意：自己射出的子弹同样会伤害自己！）
  bullets: [
    { x, y, vx, vy, r, kind: "med" | "small" | "large", owner, age }
  ],

  // 场上导弹
  missiles: [
    { x, y, angle, speed, kind: "homing" | "rc", owner, homing, target }
  ],

  // 场上地雷（armed=true 代表已激活，碰即延爆 0.35s）
  mines: [ { x, y, owner, armed } ],

  // 场上可拾取道具箱
  powerups: [ { x, y, weapon } ],

  // 当前场上激活的死亡射线激光段数量
  deathRays: 0
}
```

> **性能提醒**：`obs.walls` 在 `13×11` 迷宫会有几百个小矩形，切忌每帧在全量 `walls` 上做上万次射线相交！建议在每局 `init` 或首帧拿到 `obs.walls` 后（**并在拆墙器或加时缩圈改变地图签名 `${obs.cols}x${obs.rows}:${obs.walls.length}:${obs.board.x0}` 时重建**）用空间网格桶缓存。当 `obs.powerupsOn === false`（无道具纯主炮赛 / 无道具天梯榜）时，`obs.powerups`、`obs.missiles`、`obs.mines` 恒为空数组，`obs.deathRays` 恒为 `0`，常规局内墙壁 100% 静态不变，可将省下的算力全部用于更高阶的多跳反弹轨迹搜索与动作库避弹。

---

## 四、底层精确物理参数速查表（直接与引擎 1:1 匹配）

做弹道反弹预测与极限擦弹的同学，可直接按以下精确数值建模：

| 类别 | 参数项 | 精确引擎数值 |
|---|---|---|
| **物理步长** | 帧率 / `dt` | `60 Hz`，固定 `dt = 1 / 60` s |
| **迷宫与墙** | 单格 `TILE` / 墙厚 | `72 px` / 墙总厚 **`3.0 px`**（`WALL_HALF = 1.5 px`） |
| **坦克车身** | 碰撞箱 (`TANK_BOX`) | 相对中心偏移 `cx = -0.45, cy = -0.16`，半宽 **`hw = 11.95`**, 半高 **`hh = 9.68`**（约 `23.9 × 19.4`） |
| **炮口与炸膛** | 炮口判定 (`TURRET_BOX`) | `cx = +15, cy = 0, hw = 3, hh = 3.5`；**开火时炮口伸入墙内立即自爆 (`turret`)** |
| **坦克机动** | 线速度 / 加速度 | 前进/倒车极速 **`±125 px/s`**，加/减速度 **`200 px/s²`** |
| **坦克转向** | 转向角速度 / 漂移回正 | **`4° / 帧`**（`240° / s`）；撞墙后速度保留 `10%` 并沿法线反弹，回正速度 `200°/s` |
| **主炮射速** | `FIRE_GAP` | 最快 **`0.1 s`** 一发（每 `6` 帧 1 发），弹药无限 |
| **普通/三连发子弹** | `med` | 半径 **`r = 3.5 px`**，速度 **`194.92 px/s`**，寿命 **`10 s`**（无上限墙体弹性反弹） |
| **加特林子弹** | `small` | 半径 **`r = 2.0 px`**，速度 **`198.94 px/s`**，寿命 **`5 s`**，散射 `±10°`，持续 `3 s` |
| **破片母弹** | `large` (`FragBomb`) | 半径 **`r = 5.0 px`**，速度 **`127.32 px/s`**，寿命 **`5 s`**，再次按 `fire` 引爆产生 `25–30` 颗致命破片（速度 `200 px/s`） |
| **制导/特殊武器** | 其他道具 | `HomingMissile`（`120 px/s`，2s 后寻的，15s）、`RCMissile`（`150 px/s`，方向键操控，出边界自爆）、`DeathRay`（1.5s 蓄力后追踪光束）、`Mines`（2s 启动）、`WallBreaker`（拆面前内墙） |

---

## 五、标准起步模板（100% 动态尺寸合规示例）

下面这段极简模板已通过平台沙盒预检，可以直接发给你的 AI 作为改装底座：

```javascript
(function () {
  'use strict';
  const DEG = Math.PI / 180;

  function normAngleDiff(a, b) {
    let d = ((b - a) % 360 + 360) % 360;
    if (d > 180) d -= 360;
    return d;
  }

  TT.registerAI('starter_bot', {
    thinkEvery: 0,
    init(info) {
      info.state.lastWalls = -1;
    },
    act(obs, state) {
      const me = obs.self || obs.tanks.find(t => t.id === obs.me);
      const out = { up: false, down: false, left: false, right: false, fire: false };
      if (!me || !me.alive) return out;

      // 动态读取迷宫大小（禁止写死 9x9）
      const boardCx = (obs.board.x0 + obs.board.x1) / 2;
      const boardCy = (obs.board.y0 + obs.board.y1) / 2;

      const enemies = obs.enemies || obs.tanks.filter(t => t.id !== obs.me && t.alive);
      let target = enemies[0] || { x: boardCx, y: boardCy };
      let bestDist = Infinity;
      for (const e of enemies) {
        const d = Math.hypot(e.x - me.x, e.y - me.y);
        if (d < bestDist) { bestDist = d; target = e; }
      }

      const wantAng = Math.atan2(target.y - me.y, target.x - me.x) / DEG;
      const diff = normAngleDiff(me.angle, wantAng);
      if (diff > 5) out.right = true;
      else if (diff < -5) out.left = true;

      if (Math.abs(diff) < 35) out.up = true;
      if (Math.abs(diff) < 12 && me.canFire && bestDist < obs.cell * 4) {
        out.fire = true;
      }
      return out;
    },
  });
})();
```
