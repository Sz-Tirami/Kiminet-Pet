# skins/default/ · 换装皮肤目录

把图片按下面的**同名规则**放进本目录，重启桌宠后会自动优先使用外部图；没有对应文件的的状态会继续使用内置 Q 版矢量兜底图。

| 状态 | 含义 | 文件名 |
|---|---|---|
| `idle` | 待机 | `idle.png` 或 `idle.gif` |
| `chatting` | 思考回话 | `chatting.png` 或 `chatting.gif` |
| `focus` | 监督专注 | `focus.png` 或 `focus.gif` |
| `praise` | 开心夸夸 | `praise.png` 或 `praise.gif` |
| `hiss` | 炸毛哈气 | `hiss.png` 或 `hiss.gif` |
| `remind` | 闹钟提醒 | `remind.png` 或 `remind.gif` |

规则与建议：

- 支持透明背景 `.png` 与动态 `.gif`；同时存在同名 `.png` 和 `.gif` 时，**`.png` 优先**。
- 文件名大小写不敏感；`idle.PNG` 也可识别。
- 建议画布比例接近窗口默认尺寸 `320 × 380`（更大也可以，会等比缩放居中显示；留出透明边距观感最佳）。
- 透明区域可穿透鼠标；非透明像素（alpha ≥ 配置 `pet.hitAlphaThreshold`，默认 24）会响应悬停/拖拽。GIF 按当前图片帧做透明度命中判断。
- 单张图片建议 ≤ 10 MB（上限 25 MB）；损坏、超限或格式不符会被忽略并回退矢量图，控制台给出 warning。
- 运行时可在渲染层调用 `window.HakimiPet.reloadSkins()` 免重启重扫本目录（等价于“换装”刷新）。
- 本目录不随任务提交测试图片；验证换装时临时放入同名图，验证完请清理。
