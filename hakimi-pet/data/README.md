# data/ · 运行时用户数据目录

本目录存放桌宠运行期产生的**用户数据**，与出厂默认配置（`../config/default-settings.json`）严格隔离。
打包分享或重置桌宠时，可以整体清空本目录（保留本说明文件即可）。

| 路径 | 说明 |
|---|---|
| `window-state.json` | 桌宠上次关闭/拖拽结束时的窗口坐标：`{ "x": 120, "y": 300, "updatedAt": "..." }`。启动时若坐标已超出当前屏幕可视区会自动回正。 |
| `settings.json` | 用户设置：`{ "window": { "alwaysOnTop": true, "scale": 1.0 }, "pet": { "studyMode": false }, "chatWindow": { "width": 520, "height": 640 }, "updatedAt": "..." }`。`scale` 为桌宠缩放（0.5~1.5，默认 0.75），`chatWindow` 为微信风对话窗记住的宽高（260~760 × 300~820，默认 320×420），二者未显式设置时不写入该键。缺失时使用默认配置回退；损坏时忽略并告警，不覆盖原文件。 |
| `ai-config.json` | AI 大脑配置（Task 2.2-polish 新增 `reasoningEffort` 思考速度档位；Task 2.2-polish2 支持多套配置方案）：新版结构 `{ "version": 1, "schemaVersion": 2, "profiles": [{ "id": "profile-1", "name": "DeepSeek 主用", "presetId": "deepseek", "baseUrl": "...", "apiKey": "...", "chatModel": "...", "visionSeparate": false, "visionBaseUrl": "", "visionApiKey": "", "visionModel": "", "reasoningEffort": "low" }], "activeProfileId": "profile-1", "updatedAt": "..." }`，同时顶层保留当前启用方案的扁平字段以兼容旧版读取。读取旧版单配置（无 `profiles`）时自动升级为第 1 套方案；新建/切换/删除方案即时生效，至少保留 1 套；`getConfig()` 始终返回当前启用方案的扁平配置。`reasoningEffort` 取值 `low`（快速响应，默认）/ `medium`（均衡）/ `default`（模型默认，不指定）；谷歌官方接口（`generativelanguage.googleapis.com`）或显式选择 `low`/`medium` 时请求体会附带 `reasoning_effort`，若服务端返回 HTTP 400 会自动去掉该字段重试一次。保存聊天/识图模型接口地址、密钥与模型名；原子写入（先写 `.tmp` 再重命名）。缺失时回落默认预设且不创建文件；损坏时告警并忽略、不覆盖原文件。API Key 仅保存在本机，不会写入日志或出厂配置。 |
| `memory.json` | 可视化双栏长期记忆本（Task 2.2；Task 2.2-polish 将第二栏更名为「短期记忆栏」，定位为记录近期日常聊天、近况状态、临时安排与学习表现，不止限于学习）：`{ "version": 1, "enabled": true, "maxChars": 2000, "importantNotes": [{ "id", "text", "createdAt" }], "recentStudyLogs": [{ "id", "text", "createdAt" }], "pendingCompaction": null, "updatedAt": "..." }`。第二栏底层字段名保留 `recentStudyLogs` 以兼容已有存档与后续学习模块写入接口（读取时亦平滑兼容旧键 `shortTermLogs`）。双栏总字数达到 `maxChars`（500~10000，默认 2000）时只把浓缩瘦身草稿暂存到 `pendingCompaction`（含 `before`/`after` 新旧对照），**绝不自动覆盖原记忆**；必须在设置中心点「批准替换」才落盘替换，点「取消保留原版」则清除草稿。原子写入；缺失时为空记忆且不创建文件；损坏时告警并忽略、不覆盖原文件。 |
| `persona.json` | 自定义人设 / 系统提示词（Task 2.2）：`{ "version": 1, "text": "...", "updatedAt": "..." }`。聊天发送时优先作为系统提示词，其后自动拼接已开启的双栏记忆摘要；缺失或文本为空时使用内置默认基米奈人设；原子写入；损坏时告警并忽略、不覆盖原文件。 |
| `electron/` | Electron / Chromium 的 userData（缓存、本地存储等），由主进程自动创建。 |

> 后续任务（密钥、记忆、存档等）也统一写入本目录，不要写到 `config/` 或程序目录其他位置。
> 测试时可用环境变量 `HAKIMI_PET_DATA_DIR` 重定向到临时目录，避免污染真实数据。
