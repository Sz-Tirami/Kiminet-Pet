# Hakimi 桌宠 · 模块接口契约（Task 1.1 施工基线，v1）

> 本文件是 Task 1.1 各模块并行施工的唯一接口基线。所有文件路径相对 `hakimi-pet/`。
> 任何一方如需修改本契约，先在团队消息里说明，由 Lead 更新本文件后再施工。

## 1. 总体结构

```
hakimi-pet/
├─ package.json                 # main: src/main/main.js；devDependencies: electron 38.8.6（唯一依赖，纯 JS）
├─ config/default-settings.json # 出厂默认配置（只读基线，不写运行时数据）
├─ data/                        # 运行时用户数据目录（窗口坐标、Electron userData；可整目录清空）
│  ├─ window-state.json         # 运行时生成：{x,y,updatedAt}
│  └─ electron/                 # Electron userData（缓存等）；由 main 设置
├─ skins/default/               # 换装目录：idle|chatting|focus|praise|hiss|remind 的 .png/.gif
├─ src/
│  ├─ shared/                   # 主进程与渲染进程共用/可单测的纯逻辑（UMD：Node require 与 window.HakimiShared 均可用）
│  │  ├─ states.js              # 6 状态常量、标签、normalizeState
│  │  ├─ geometry.js            # 窗口坐标/多屏回正/拖拽夹紧纯函数
│  │  ├─ skin-resolver.js       # skins 目录文件名解析（png 优先于 gif）
│  │  ├─ interaction-logic.js   # 拖拽阈值、双击判定、鼠标穿透状态去重
│  │  └─ ipc.js                 # 主进程用 IPC 通道常量（CJS）
│  ├─ main/                     # 主进程（CommonJS）
│  │  ├─ main.js                # 入口：单实例锁、启动顺序、自检钩子、生命周期
│  │  ├─ app-protocol.js        # hakimi://pet/... 本地协议（渲染页、共享脚本、皮肤图；同源便于 canvas 取样）
│  │  ├─ settings-store.js      # 读 config/default-settings.json + data/window-state.json；原子写
│  │  ├─ skin-loader.js         # 扫描 skins/default，返回状态→皮肤映射（app:// URL）
│  │  ├─ window-manager.js      # 透明置顶窗口、保命键、鼠标穿透、拖拽、坐标恢复/夹紧
│  │  ├─ drag-controller.js     # 主进程光标轮询拖拽（平滑、跨屏夹紧、纯逻辑可单测）
│  │  └─ ipc.js                 # ipcMain.handle 注册
│  ├─ preload/preload.js        # contextBridge 暴露 window.hakimi（sandbox:true）
│  └─ renderer/
│     ├─ index.html             # 页面骨架、CSP、脚本加载顺序
│     ├─ styles/base.css        # 透明窗口布局、光标、脉冲反馈
│     ├─ styles/art.css         # 美术/动画（art 负责）
│     └─ js/
│        ├─ pet-art.js          # 6 态内置矢量图（art 负责，window.HakimiArt.render(state) -> SVG 字符串）
│        ├─ skin-view.js        # 外部皮肤/矢量兜底切换与加载失败回退
│        ├─ hit-test.js         # 命中测试：矢量 data-hit / 位图 alpha 通道
│        ├─ state-controller.js # 状态机、事件派发、瞬态 praise
│        ├─ interaction.js      # 穿透上/下行、拖拽手势、双击、光标
│        └─ app.js              # 引导、window.HakimiPet 公共 API
├─ test/
│  ├─ unit/*.test.js            # node --test（QA 负责）
│  ├─ e2e/self-test.js          # `electron . --self-test` 的检查脚本（QA 负责）
│  └─ artifacts/                # 自测截图/日志（非运行必需）
└─ 一键启动桌宠.bat              # 位于工作区根目录（shell 负责）
```

## 2. 关键设计决定（不得违背）

1. **不调用 `win.maximize()`**；不出现 `-webkit-app-region: drag`；不引入 C++/node-gyp 依赖。
2. **窗口**：`frame:false, transparent:true, backgroundColor:'#00000000', alwaysOnTop:true, skipTaskbar:true, resizable:false, hasShadow:false, show:false`；就绪后 `showInactive()`，`setAlwaysOnTop(true, 'screen-saver')`。默认尺寸 `320x380`（来自配置）。不抢焦点。
3. **保命键**：`app.whenReady()` 后第一件事注册 `globalShortcut`（默认 `Ctrl+Shift+Q`，取自配置 `shortcuts.panicQuit`）；触发时先保存窗口坐标，再 `app.exit(0)` 立即退出；`will-quit` 时 `unregisterAll()`。注册失败要明确打印警告并继续可用。
4. **单实例**：入口在任何窗口创建前 `app.requestSingleInstanceLock()`；拿不到锁立即 `app.quit()`（不创建窗口、不注册快捷键）。第二次启动时，已有实例收到 `second-instance`：把窗口置前并发送 `pet:ping`（渲染层做轻微反馈），绝不创建第二个窗口。
5. **数据隔离**：默认配置只读 `config/default-settings.json`；运行时窗口坐标 `data/window-state.json`；Electron `userData` 设为 `data/electron`（支持环境变量 `HAKIMI_PET_DATA_DIR` 覆盖，测试用）。启动时自动建目录。
6. **皮肤目录**：`skins/default/`（支持 `HAKIMI_PET_SKIN_DIR` 覆盖，测试用）。同名文件优先级 `.png` > `.gif`；无图或读图失败 → 内置矢量兜底。启动时扫描；`reloadSkins()` 可重扫。
7. **本地协议**：main 注册 `hakimi` 协议（`standard/secure/supportFetchAPI/corsEnabled`），映射：
   - `hakimi://pet/renderer/*` → `src/renderer/`
   - `hakimi://pet/shared/*` → `src/shared/`
   - `hakimi://pet/skin/<filename>` → 当前皮肤目录（仅解析后的文件名，防目录穿越）
   页面通过 `win.loadURL('hakimi://pet/renderer/index.html')` 加载。外部皮肤 URL 形如 `hakimi://pet/skin/idle.png`（页面同源，便于 canvas alpha 取样；GIF 可动画）。
8. **CSP**（index.html meta）：`default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'`。不写内联 `<script>` / 内联事件，不引入远程资源。
9. **安全**：`contextIsolation:true, nodeIntegration:false, sandbox:true, webSecurity:true`；preload 只用 `contextBridge` + `ipcRenderer`；渲染层不直接接触 Node/fs。preload 因 sandbox 不 require 相对模块，通道名直接内联（与 `src/shared/ipc.js` 保持一致）。
10. **透明窗口鼠标穿透**：main 初始 `setIgnoreMouseEvents(true, {forward:true})`。渲染层根据命中结果与拖拽状态，**仅在期望值变化时**调用 `set-ignore-mouse`（状态去重）；main 侧也去重并统计实际调用次数。空白透明处必须穿透；`data-hit` 矢量轮廓内 / 位图 alpha ≥ 阈值 / 拖拽中 必须响应。
11. **拖拽**：禁止 CSS app-region。渲染层左键 mousedown 后位移超过 `settings.window.dragThresholdPx`（默认 4px）才进入拖拽：调用 `dragBegin`；main 以 `screen.getCursorScreenPoint()` 轮询（默认 16ms）跟随光标移动窗口并夹紧在光标所在显示器工作区内；`dragEnd` 停止轮询、保存坐标。松手未超阈值按点击处理，双击判定由渲染层自实现（不依赖原生 dblclick）。
12. **状态**：`idle/chatting/focus/praise/hiss/remind`，默认 `idle`。`idle` 有轻柔呼吸动效；6 态表情/姿态明显区分。双击默认轻微互动反馈（`praise` 瞬态 + 弹跳，可被监听器返回 `false` / `preventDefault` 或配置 `pet.doubleClickFeedback:'none'` 抑制），并调用已注册回调（Task 1.2 接聊天框）。`praise` 瞬态到时恢复先前状态。
13. **控制台干净**：正常启动不得出现语法错误、模块缺失、CSP 报错、未处理 Promise 拒绝。允许 `console.warn` 用于皮肤缺失等非致命情况（默认无图不报警）。
14. **不改** `工作流与交接本/` 以外的任务单；仅 Lead 写 `施工交工单.md`。

## 3. 启动顺序（main.js）

1. 解析参数/env：`--self-test`（或 `HAKIMI_PET_SELF_TEST=1`）、`--dev`（或 `HAKIMI_PET_DEV=1` 开 DevTools）。
2. 解析路径：`appRoot = path.resolve(__dirname, '../..')`；`dataDir = process.env.HAKIMI_PET_DATA_DIR || path.join(appRoot, 'data')`；`skinDir = process.env.HAKIMI_PET_SKIN_DIR || path.join(appRoot, 'skins', 'default')`；建目录；`app.setPath('userData', path.join(dataDir, 'electron'))`。
3. `app.requestSingleInstanceLock()`：失败 → `app.quit(); return`。
4. 注册 `second-instance` → 交给 window-manager（置前 + `pet:ping`；仅一个窗口）。
5. `protocol.registerSchemesAsPrivileged`（模块加载时/ready 前）。
6. `app.whenReady()`：
   a. **先**注册全局保命键；
   b. 初始化 `SettingsStore` → `SkinLoader` → `WindowManager` → 注册 IPC → 创建窗口/加载页面；
   c. 若 `--self-test`：窗口 `did-finish-load` 且渲染层 ready 后，调用 `test/e2e/self-test.js` 导出的 `run(ctx)`（`ctx` 见 §8），据结果 `app.exit(0|1)`；自检期间不注册额外快捷键冲突。
7. `before-quit` / `window-all-closed` / `will-quit`：保存坐标、注销快捷键、清理定时器。

## 4. IPC 契约

通道常量见 `src/shared/ipc.js`（`CHANNELS`）：

| 方向 | 通道 | 载荷 | 返回/说明 |
|---|---|---|---|
| R→M invoke | `pet:bootstrap` | — | Bootstrap 对象（§5） |
| R→M invoke | `pet:set-ignore-mouse` | `ignore: boolean` | `{ok:true, ignore, changed}`；非布尔按 `true` 处理；仅变化时真正调 `setIgnoreMouseEvents` |
| R→M invoke | `pet:drag-begin` | — | `{ok:true, position:{x,y}}`；幂等 |
| R→M invoke | `pet:drag-end` | — | `{ok:true, position:{x,y}}`；幂等，保存 `data/window-state.json` |
| R→M invoke | `pet:report-state` | `state: string` | `{ok:true, state}`；校验并记录（供测试/后续使用） |
| R→M invoke | `pet:reload-skins` | — | `{ok:true, skins, skinDir}`（同 Bootstrap.skins） |
| R→M invoke | `pet:quit` | — | `{ok:true}`；保存后退出（开发/应急用，保命键不依赖它） |
| M→R send | `pet:set-state` | `{state, source}` | 渲染层执行 `setState(state, {source})` |
| M→R send | `pet:ping` | `{source:'second-instance'}` | 渲染层轻微弹跳/闪光反馈，不改变状态 |

所有 `ipcMain.handle` 必须校验 `event.sender === petWindow.webContents`（或 senderFrame），不匹配返回 `{ok:false, error:'unauthorized'}` 或忽略。

## 5. 共享模块 API（`src/shared/`）

### states.js
- `PET_STATES`: `['idle','chatting','focus','praise','hiss','remind']`（冻结）
- `DEFAULT_STATE`: `'idle'`
- `STATE_LABELS`: `{idle:'待机', chatting:'思考回话', focus:'监督专注', praise:'开心夸夸', hiss:'炸毛哈气', remind:'闹钟提醒'}`
- `STATE_DESCRIPTIONS`: 每态一句说明
- `isValidState(value): boolean`
- `normalizeState(value, fallback='idle'): string`

### geometry.js
显示器对象：`{id?, bounds:{x,y,width,height}, workArea:{x,y,width,height}, primary?}`。尺寸 `{width,height}`，位置 `{x,y}`（DIP 整数）。
- `rectIntersectionArea(a,b)`, `rectDistance(a,b)`, `pointInRect(point, rect)`
- `chooseDisplayForRect(rect, displays)` → display|null（交集最大，其次最近）
- `chooseDisplayForPoint(point, displays)` → display|null（先 workArea 包含，再 bounds 包含，再最近 workArea）
- `clampRectIntoWorkArea(rect, workArea)` → `{x,y}`（整窗可见；比工作区大时贴左上）
- `ensureWindowVisible(pos, size, displays)` → `{x,y,displayId,clamped}`（恢复上次坐标时用）
- `defaultWindowPosition(size, displays, margin=24)` → `{x,y,displayId}`（主屏右下角）
- `clampWindowToDisplayAtPoint(pos, size, displays, point)` → `{x,y,displayId,clamped}`（拖拽时用）
- 所有返回坐标取整；`displays` 为空时安全返回原值/`{x:0,y:0}`，不抛异常。

### skin-resolver.js
- `SKIN_EXTENSIONS = ['png','gif']`（优先级顺序）；`MIME_BY_EXT`；`MAX_SKIN_BYTES = 25 * 1024 * 1024`
- `extOf(filename)`
- `resolveSkinEntries(entries)` → `{skins: {[state]: {state, filename, ext, mime}|null}, ignored: string[], overridden: string[]}`
  - 输入为文件名数组（忽略路径部分；大小写不敏感；忽略隐藏文件）；只认 `idle|chatting|focus|praise|hiss|remind` 的 `.png/.gif`。
  - 同名 png+gif 并存时 png 胜出，gif 记入 `overridden`；其它图片名（如 `happy.png`）记入 `ignored`。
  - 重复仅取首个。

### interaction-logic.js
- `exceedsDragThreshold(startX, startY, currentX, currentY, threshold=4): boolean`（欧氏距离 > threshold）
- `createDoubleClickTracker({windowMs=320, distancePx=6} = {})` → `{register({x,y,time=Date.now()}) -> 'single'|'double', reset(), getLast()}`
  - 首次点击返回 `'single'`；在时间窗内且与上次点击距离 ≤ distancePx 的第二次点击返回 `'double'` 并清空；超时/过远则作为新的首次点击返回 `'single'`。
- `createIgnoreGate(initial=true)` → `{update(ignore) -> {ignore, changed, previous}, get(), getChanges(), reset(initial)}`
  - `update` 只在 `ignore` 与当前已发送值不同时返回 `changed:true` 并更新；用于穿透状态去重。
- `computeDesiredIgnore({interactive, dragging})` → `boolean`（拖拽中或命中交互区 → `false`；否则 `true`）

### ipc.js（CJS）
- `CHANNELS`: `{ bootstrap:'pet:bootstrap', setIgnoreMouse:'pet:set-ignore-mouse', dragBegin:'pet:drag-begin', dragEnd:'pet:drag-end', reportState:'pet:report-state', reloadSkins:'pet:reload-skins', quit:'pet:quit', setState:'pet:set-state', ping:'pet:ping' }`

## 6. Preload：`window.hakimi`

```ts
interface HakimiBridge {
  platform: 'win32' | string;
  getBootstrap(): Promise<Bootstrap>;
  setIgnoreMouseEvents(ignore: boolean): Promise<{ok:boolean, ignore:boolean, changed:boolean}>;
  dragBegin(): Promise<{ok:boolean, position:{x:number,y:number}}>;
  dragEnd(): Promise<{ok:boolean, position:{x:number,y:number}}>;
  reportState(state: string): Promise<{ok:boolean, state:string}>;
  reloadSkins(): Promise<{ok:boolean, skins:SkinMap, skinDir:string}>;
  quit(): Promise<{ok:boolean}>;
  onSetState(cb: (payload:{state:string, source:string}) => void): () => void;
  onPing(cb: (payload:{source:string}) => void): () => void;
}
```

## 7. Bootstrap、皮肤与窗口状态

```ts
type SkinMap = { [state in PetState]: { url: string, filename: string, ext: 'png'|'gif', mime: string, source: 'external' } | null };

interface Bootstrap {
  app: { name: string, version: string, platform: string, isDev: boolean, isSelfTest: boolean };
  states: PetState[];
  labels: Record<PetState, string>;
  state: PetState;                         // 初始状态（来自 settings.pet.defaultState，非法→idle）
  settings: {                              // 已合并/校验后的配置（config/default-settings.json）
    window: { width:number, height:number, defaultMargin:number, dragThresholdPx:number, dragIntervalMs:number, alwaysOnTop:boolean };
    pet: { defaultState:string, doubleClickFeedback:'praise'|'bounce'|'none', doubleClickPraiseMs:number, doubleClickWindowMs:number, doubleClickDistancePx:number, hitAlphaThreshold:number };
    shortcuts: { panicQuit:string };
  };
  skins: SkinMap;
  skinDir: string;
  dataDir: string;
}
```

`data/window-state.json`：`{ "x": number, "y": number, "updatedAt": "ISO-8601" }`（写入用临时文件+rename 原子替换；损坏时忽略并重新生成，不崩溃）。

## 8. 渲染层公共 API：`window.HakimiPet`（Task 1.2 及后续任务调用入口）

脚本同步创建对象（`ready` 为 Promise）；引导完成后 resolve。调用 `setState` 可早于 ready（排队最后应用）。

```ts
interface HakimiPetApi {
  readonly version: string;
  readonly ready: Promise<void>;
  readonly states: string[];                       // 6 态
  setState(state: string, options?: {source?: string}): string;  // 立即返回归一化后的状态；非法→'idle'；取消未到期的瞬态恢复
  getState(): string;
  onStateChange(fn: (detail:{state:string, previous:string, source:string}) => void): () => void;
  onDoubleClick(fn: (detail:{x:number,y:number,timestamp:number}) => boolean|void): () => void;
  onSkinsChange(fn: (info:{skins:SkinMap, activeSource:'external'|'vector', state:string}) => void): () => void;
  reloadSkins(): Promise<{skins:SkinMap, activeSource:'external'|'vector'}>;
  getSkinsInfo(): {skins:SkinMap, activeSource:'external'|'vector', state:string};
  quit(): Promise<void>;
}
```

行为约定：
- 状态变化：`#pet-root[data-state]` 更新、`#pet-vector`/`#pet-image` 切换（见下）、`document.body.dataset.petState` 同步；派发 `window` 上的 `CustomEvent('hakimi:statechange', {detail:{state,previous,source}})`；调用 `onStateChange` 监听器。初始状态也触发一次（previous 为 `null`，source 为 `'init'`）。source 取值：`init|api|main|doubleclick|restore|ping`。
- 双击：渲染层检测到双击后先派发可取消的 `CustomEvent('hakimi:doubleclick', {detail, cancelable:true})` 并调用 `onDoubleClick` 监听器；若任一监听器返回 `false` 或事件被 `preventDefault()`，则不做默认反馈；否则按 `settings.pet.doubleClickFeedback` 执行：`'praise'`（瞬态切到 praise，`doubleClickPraiseMs` 后恢复此前状态，期间若被显式 setState 则取消恢复；同时加 `is-pulse` 类）、`'bounce'`（仅 `is-pulse` 类）、`'none'`。默认 `'praise'`。
- 皮肤：外部图优先。`skin-view` 在 `#pet-image` 上加载 `url`（`draggable=false`）；加载成功 → 隐藏 `#pet-vector`、`#pet-root[data-skin-source="external"]`；无图/加载失败 → 显示矢量、`data-skin-source="vector"` 并 `console.warn`（仅失败时）。矢量内容由 `window.HakimiArt.render(state)` 注入 `#pet-vector`。`#pet-image` 使用 `object-fit: contain; width:100%; height:100%`，居中于舞台。
- 命中：`#pet-root[data-skin-source="external"]` 且图片已加载 → alpha 命中（canvas 读取当前图片；`alpha >= settings.pet.hitAlphaThreshold` 视为命中；canvas 不可读时回退到图片显示区域矩形）；否则 → 矢量 `data-hit` 命中（`document.elementFromPoint` → `closest('[data-hit]')`，且位于 `#pet-vector` 内）。
- `reloadSkins()` 调 `window.hakimi.reloadSkins()` 后应用新皮肤并派发 `hakimi:skinschange`。
- `window.HakimiPet.quit()` 调 preload `quit()`。
- 另暴露只读调试信息 `window.HakimiPet.getSkinsInfo()`；**不**暴露内部 DOM 操作要求。

## 9. 渲染层文件职责与加载顺序

`index.html` 中经典脚本（`defer` 顺序）：
1. `../shared/states.js`（→ `window.HakimiShared.states`）
2. `../shared/interaction-logic.js`（→ `window.HakimiShared.interaction`）
3. `./js/pet-art.js`（→ `window.HakimiArt`；art 负责）
4. `./js/skin-view.js`（→ `window.HakimiSkinView`）
5. `./js/hit-test.js`（→ `window.HakimiHitTest`）
6. `./js/state-controller.js`（→ `window.HakimiStateController`）
7. `./js/interaction.js`（→ `window.HakimiInteraction`）
8. `./js/app.js`（引导 + `window.HakimiPet`）

DOM 骨架（ui 负责，art 需遵守）：
```html
<main id="pet-root" data-state="idle" data-skin-source="vector" aria-label="Hakimi 桌宠">
  <div id="pet-stage" class="pet-stage">
    <div id="pet-vector" class="pet-layer pet-vector" aria-hidden="true"></div>
    <img id="pet-image" class="pet-layer pet-image" alt="" draggable="false" hidden>
  </div>
  <div id="pet-a11y" class="sr-only" aria-live="polite"></div>
</main>
```
- `body` 与 `#pet-root` 背景完全透明；`html, body { width:100%; height:100%; margin:0; overflow:hidden; background:transparent; user-select:none; }`。
- 舞台 `#pet-stage` 占满窗口（可留少量内边距），`#pet-vector`/`#pet-image` 绝对铺满。
- 光标：`body.pet-hover { cursor: grab; }`，`body.is-dragging, body.is-dragging * { cursor: grabbing; }`，默认 `cursor: default`。
- 反馈类：`#pet-root.is-pulse` → 轻微弹跳；`body.is-dragging`；`body.pet-hover`。
- 样式分层：base.css（布局/透明/光标/脉冲）由 ui 负责；art.css（SVG 美术、呼吸/各态动画、`[data-hit]` 命中规则、减少动效媒体查询）由 art 负责。`index.html` 中 `art.css` 在 `base.css` 之后加载。
- 交互细节（ui 负责）：
  - 监听 `window` 的 `mousemove`（rAF 节流）：用命中测试 + 拖拽状态计算期望 ignore，经 ignore gate 去重后调 `window.hakimi.setIgnoreMouseEvents`；同步 `body.pet-hover`。
  - `mousedown`（button 0）且命中：`preventDefault`；进入 pending；记录起点 client 坐标；保持 ignore=false；不触发原生拖拽（`dragstart` preventDefault）。
  - `mousemove` 时 pending 且 `exceedsDragThreshold` → 进入 dragging：调 `dragBegin()`，body 加 `is-dragging`；此后不再逐帧发 IPC。
  - `mouseup`：dragging → `dragEnd()`，退出拖拽并按当前位置重算命中；否则交给双击 tracker：`double` → onDoubleClick 流程；`single` → 可选单机回调（无默认动作）。`blur`/拖拽中 `mouseup` 丢失 → 以 `dragEnd()` 兜底（`blur` 时）。
  - `document.documentElement` 的 `mouseleave`：非拖拽时立即将 ignore 置 true。
  - 状态切换后重算命中（用最近一次鼠标位置）避免轮廓变化后残留响应。
  - 不吞右键；`contextmenu` 不阻止（保留系统默认/后续扩展）；`selectstart`、`dragstart` 阻止。
- 浏览器端错误：所有 `window.hakimi` 调用 catch 后 `console.warn`，不得产生未处理 Promise 拒绝。

## 10. 主进程模块要点

### app-protocol.js
- `registerSchemes()`（在 app ready 前调用 `protocol.registerSchemesAsPrivileged`）。
- `registerProtocolHandler({appRoot, getSkinDir, resolveSkinFilename})`（ready 后 `protocol.handle('hakimi', ...)`）：
  - 解析 URL：`hakimi://pet/renderer/...`、`/shared/...`、`/skin/<name>`；
  - 路径规范化 + 前缀校验，拒绝 `..`、非白名单；返回 403/404；
  - 皮肤仅允许当前 `resolveSkinEntries` 解析出的文件名（或至少限 `skins/default` 内 `.png/.gif` 且无路径分隔符）；正确 Content-Type；用 `net.fetch(pathToFileURL(file).toString())` 或 `fs.readFileSync` + `Response`。
  - 其他 host/path 返回 404。

### settings-store.js
- `createSettingsStore({appRoot, dataDir, configPath?})` → `{paths, loadSettings(), getSettings(), getWindowState(), saveWindowPosition({x,y}), getSkinDir(), close?}`
- 配置校验与兜底：数值范围（width 240–800，height 280–900，dragThresholdPx 1–40，dragIntervalMs 8–50，doubleClickPraiseMs 200–10000，doubleClickWindowMs 150–1000，hitAlphaThreshold 1–254）；`doubleClickFeedback` 仅 `praise|bounce|none`；非法字段回落默认。`panicQuit` 非空字符串，默认 `Ctrl+Shift+Q`。不写入默认配置文件。
- 位置读写：`data/window-state.json`；损坏/字段非法返回 `null`；保存原子（先写 `.tmp` 再 rename；失败回退直接写并 `console.warn`）；确保目录存在。`updatedAt` ISO 字符串。
- 启动时若 `window-state.json` 缺失/损坏，不报错；保存时生成。

### skin-loader.js
- `createSkinLoader({skinDir})` → `{getSkinDir(), loadSkins() -> {skins: SkinMap, skinDir, ignored, overridden, warnings}}`
- 扫描目录（不存在→空映射，不抛）；解析后逐个 `fs.readFileSync` 校验大小 ≤ MAX_SKIN_BYTES 与 PNG/GIF 魔数；成功 → `{url:'hakimi://pet/skin/'+encodeURIComponent(filename), filename, ext, mime, source:'external'}`；读失败/超限/魔数不符 → 该态 `null` 并记录 warning（`console.warn`）；其它缺失静默 fallback。
- URL 无需查询串；每次 loadSkins 重新读取（reloadSkins 生效）。

### window-manager.js
- `createWindowManager({app, settingsStore, skinLoader, isDev, isSelfTest})` → 对象：
  - `createWindow()`：读设置/窗口状态，`ensureWindowVisible` 或 `defaultWindowPosition`，`BrowserWindow` 选项按 §2；加载 `hakimi://pet/renderer/index.html`；`ready-to-show` → `showInactive()` + `setAlwaysOnTop(true,'screen-saver')`；初始 `setIgnoreMouseEvents(true,{forward:true})`；`win.on('closed')` 清理；显示器变化（`display-removed/added/metrics-changed`）时若未拖拽则回正并保存。
  - `getWindow()`, `getWindowPosition()`, `isReady()`
  - `handleSecondInstance()`：显示/置前 + 发送 `pet:ping`；不新建窗口
  - `setIgnoreMouse(ignore): {ignore, changed}`：类型校验、去重、调用 `win.setIgnoreMouseEvents(ignore, ignore ? {forward:true} : undefined)`；记录 `ignoreMouse` 与 `ignoreSetCalls`
  - `startDrag()` / `endDrag()`：委托 `drag-controller`（端点幂等）；`endDrag` 后把最终位置夹紧（`ensureWindowVisible` 或已在 drag 中按屏夹紧）并保存；返回 `{x,y}`
  - `requestState(state)`：`normalizeState` 后 `webContents.send(CHANNELS.setState, {state, source:'main'})`；返回归一化状态
  - `handlePanicQuit()`：保存当前位置 → 注销快捷键/清理 → `app.exit(0)`
  - `saveCurrentPosition()`、`quitSafely()`（`pet:quit` 用：保存后 `app.quit()`）
  - `getDebugInfo()`（供自检）：`{windowId, bounds, contentBounds, visible, alwaysOnTop, isMaximized, isFullScreen, ignoreMouse, ignoreSetCalls, currentState, dragActive, secondInstanceCount, savedPosition, displayCount, webPreferences:{contextIsolation,nodeIntegration,sandbox}}`
  - `getWindowCount()` / `getSecondInstanceCount()` / `getCurrentState()`
  - 事件：`win.once('ready-to-show')` 后 resolve `ready` Promise；`onReady` 回调或 `await windowManager.whenReady()`。
- 保命键模块可并在 `window-manager.js` 或 `shortcuts.js`：`registerPanicShortcut(accelerator, handler) -> {registered:boolean, accelerator}`；`unregisterPanicShortcut()`；`isPanicShortcutRegistered()`。
- `drag-controller.js`：`createDragController({getCursor, getPosition, setPosition, getDisplays, getSize, intervalMs, now?, setIntervalFn?, clearIntervalFn?})` → `{start(), stop(), tick(), isActive(), getOffset(), getLastPosition()}`；逻辑按 §2.11 与 §5 geometry。`tick()` 可被单测手动调用；`start()` 启动定时器并立即 tick 一次；`stop()` 先 tick 再停；`getSize` 返回 `[w,h]` 或 `{width,height}` 均需兼容（约定内部用 `{width,height}`，实际传 `() => { const [width,height] = win.getSize(); return {width,height}; }`）。夹紧导致期望位置变化时同步调整 offset 以保持光标贴合窗口。位置变化才调 `setPosition`。
- `ipc.js`：`registerIpcHandlers({ipcMain, windowManager, settingsStore, skinLoader, app, isSelfTest})`；每个 handler 校验 sender 为窗口 webContents；`pet:bootstrap` 组装 §7；`pet:quit` 返回 `{ok:true}` 后异步保存并退出。

### main.js 自检钩子
- 当 `--self-test`（argv 含）或 `HAKIMI_PET_SELF_TEST=1`：
  - 创建窗口后不自动退出；等待渲染层 ready（通过 `pet:bootstrap` 已处理或 `did-finish-load` + 轮询 `window.HakimiPet.ready`）；
  - `const selfTest = require('../../test/e2e/self-test.js');` 若存在则 `await selfTest.run(ctx)`；ctx 见下；根据 `{ok, failures}` 打印 `SELF-TEST ...` 并以 `app.exit(ok ? 0 : 1)`。
  - `ctx = { app, electron, windowManager, settingsStore, skinLoader, paths:{appRoot,dataDir,skinDir,artifactsDir}, flags:{isDev,isSelfTest}, requestState: (s)=>windowManager.requestState(s), getWindow: ()=>windowManager.getWindow(), waitForRendererReady: async (timeoutMs)=>boolean }`。
  - 自检模式下仍必须走正常启动路径（含保命键注册、单实例锁），保证测的是真实启动逻辑。触发二次实例测试时用 `child_process.spawn(process.execPath, [appRoot], {env:{...process.env, HAKIMI_PET_SELF_TEST:'', HAKIMI_PET_DEV:''}, stdio:'ignore'})`，等待其退出（应 < 5s，exit 0），并等待主进程 `secondInstanceCount` 变为 1。
- 自检模式下 `settingsStore` / 数据目录建议由测试脚本通过 `HAKIMI_PET_DATA_DIR` 指定到 `test/artifacts/e2e-data-*`，避免污染真实 `data/`；如需测试真实默认路径，测试前后备份/恢复 `data/`。QA 决定并写入报告。

## 11. 美术规范（art 负责）

- 角色：经典 Q 版娘化 Gemini——蓝紫星空配色；长卷发（蓝→紫渐变）、猫耳、**异色瞳（粉/金）**、**四角星发饰**（建议在角色左侧/画面右侧耳旁，与参考图一致）；深蓝星空礼服 + 白色袖口/裙边 + 紫色飘带与星饰；**明确不穿女仆装**（无女仆围裙、无蕾丝发箍、无女仆头饰）；可含猫尾、双星/双子星元素呼应 Gemini。参考图见工作区 `参考图/`（`2983.webp`、`微信图片_20261215105724_178_53.png` 等）。
- 画布：SVG `viewBox="0 0 320 380"`，铺满窗口；主体居中、脚底约 y≈350、头顶约 y≈35；四周留 10–20px 透明呼吸；不要绘制整窗不透明底或大面积光晕（会被误判命中/显脏）。
- 6 态必须一眼可分（表情 + 姿态 + 小道具/特效至少两项变化）：
  - `idle` 待机：柔和微笑、放松眼、轻摆尾/星光；**轻柔呼吸动效**（整体 scaleY/translateY 3.5–4.5s 缓动循环，幅度 ≤ 2–3%）。
  - `chatting` 思考回话：托腮/抬手、眼望上方、思考泡泡或小星星、嘴微张/微笑。
  - `focus` 监督专注：认真/锐利眼神（眉压低、眼神光集中）、手拿星光教鞭/小本子/星形靶心，周围小刻线；不凶。
  - `praise` 开心夸夸：弯弯笑眼/星星眼、腮红、张嘴笑、举手/比心、星星与爱心飞散、尾巴开心翘起。
  - `hiss` 炸毛哈气：猫耳压平/后倾、皱眉、圆睁眼或竖瞳、露小虎牙、炸毛尾巴/怒气符号/`!!` 惊吓线，紫红警示色点缀；可爱不恐怖。
  - `remind` 闹钟提醒：睁大眼、举手/摇铃或抱小闹钟、闹钟音符/`ding` 铃铛线、`!` 提示，明显"提醒"感。
- 命中：将角色主体（头发、身体、服饰、尾巴、猫耳、手持道具）放进 `<g data-hit="body">…</g>`；星屑、光晕、气泡、`!` 等装饰**不放**入 data-hit（保持空白装饰区可穿透）。SVG 根与装饰元素 `pointer-events:none`，`[data-hit]` 内恢复（art.css 写 `#pet-vector svg { pointer-events:none; } #pet-vector svg [data-hit] { pointer-events:auto; }`，注意继承）。
- 动效：CSS `@keyframes` 写在 `art.css`，按 `#pet-root[data-state="..."]` 限定；只用 transform/opacity；提供 `@media (prefers-reduced-motion: reduce)` 关闭；待机呼吸不可引起窗口内命中区域明显漂移。
- 禁止：外链资源/字体/图片、内联 `<script>`、文字依赖特殊字体（优先手绘 shape 表达 `!`、`?`、`...`、`Zzz`、`ding` 等；如需文字仅用系统字体并转路径优先）。不使用 `foreignObject`（避免 CSP/命中问题）。不使用 `<image>` 引用外部图。
- 交付：`src/renderer/js/pet-art.js` 暴露 `window.HakimiArt = { STATES, render(state) }`（`render` 对非法 state 归一化到 idle，返回完整 `<svg ...>…</svg>` 字符串）；`src/renderer/styles/art.css`。另建 `scripts/preview-art.cjs` + 预览 HTML（可选，供自己截图核验），截图存 `test/artifacts/art/`。自检：用 Electron 截图查看 6 态（`electron scripts/preview-art.cjs`），确认无裁切、表情清楚、透明背景、非女仆装。

## 12. 验收自测清单（QA 负责落实到 `test/`）

1. `npm install` 干净完成（纯 JS 依赖）；`npm test` 全绿；`npm run test:e2e` 自检全绿。
2. 正常启动（`一键启动桌宠.bat` 或 `npm start`）：控制台无语法/模块缺失/CSP/未处理拒绝错误；窗口出现且透明、无边框、置顶、不在任务栏；尺寸 320×380；未最大化。
3. 重复启动：第二个进程快速退出（exit 0），窗口数仍为 1，`secondInstanceCount === 1`；原实例收到 `pet:ping`。
4. 拖拽：真实 OS 鼠标拖拽验证（或至少自检 + 单元 + 真实输入）后窗口位置改变，`data/window-state.json` 更新；重启后恢复到保存坐标；把保存坐标改为屏外/换显示器场景能被 `ensureWindowVisible` 回正（单测覆盖；可真实写屏外坐标重启验证）。
5. 鼠标穿透：空白区域（四角）期望 ignore=true 且不响应；角色命中区 ignore=false；状态去重（重复同值不刷 IPC）；真实桌面点击穿透（可用 OS 级/窗口属性验证：主进程 `ignoreMouse` 状态 + 实际点击测试至少一项）。
6. 保命键：`Ctrl+Shift+Q` 真实按键触发（OS 级 SendInput/SendKeys）后进程 ≤ 2s 退出且坐标已保存；自检确认 `globalShortcut.isRegistered('Ctrl+Shift+Q')`。
7. 皮肤：`skins/default/` 空时 6 态矢量兜底，`idle` 有呼吸动画，6 态截图互不相同且命中区/透明背景正常；放入同名 `.png` 重启后优先显示外部图（`data-skin-source="external"`，图片加载成功，矢量隐藏）；`.gif` 同理；png+gif 并存 png 胜；损坏/超大文件回退矢量并 warn。
8. 双击：默认瞬态 `praise` + `is-pulse`，随后恢复；注册监听器返回 false 可抑制默认反馈；`onStateChange`/DOM 事件触发正确；公共 API 可用。
9. 单实例与数据隔离：测试用 `HAKIMI_PET_DATA_DIR`/`HAKIMI_PET_SKIN_DIR` 不污染真实 `data/` 与 `skins/default/`；最终 `skins/default/` 仅保留 README（无测试图），`data/` 无测试残留（除允许的运行期文件）。
10. 代码审查：无 `-webkit-app-region: drag`；无 `maximize()` 调用；无 native 依赖；无超出契约的隐藏行为。

## 13. 协作与文件归属（写权限边界，防止互相覆盖）

| 角色 | 独占写入范围 |
|---|---|
| Lead | `docs/INTERFACES.md`、`src/shared/*`（基线，可审改）、`README.md`、`config/default-settings.json`、`工作流与交接本/施工交工单.md`、最终整合修复 |
| shell | `src/main/**`、`src/preload/preload.js`、`package.json`（不得新增 native/多余依赖）、`一键启动桌宠.bat`、`scripts/` 下主进程自用脚本（如需） |
| ui | `src/renderer/index.html`、`src/renderer/styles/base.css`、`src/renderer/js/{app,interaction,hit-test,skin-view,state-controller}.js` |
| art | `src/renderer/js/pet-art.js`、`src/renderer/styles/art.css`、`scripts/preview-art.cjs`、`test/artifacts/art/**` |
| qa | `test/unit/**`、`test/e2e/**`、`test/artifacts/e2e/**`、`test/fixtures/**` |

- 任何跨范围修改先消息沟通；发现契约问题先报 Lead。
- 完成后在团队消息中报告：改动文件、如何自测、结果、遗留风险。
- 并行期间不要运行 `npm install`（Lead 已执行）；不要清空 `node_modules`。
