'use strict';

/**
 * Hakimi 桌宠 · 主进程入口（契约 §3 启动顺序）
 *
 * 1. 解析参数/env：--self-test（HAKIMI_PET_SELF_TEST=1）、--dev（HAKIMI_PET_DEV=1）
 * 2. 解析路径：dataDir / skinDir（支持 HAKIMI_PET_DATA_DIR / HAKIMI_PET_SKIN_DIR 覆盖），建目录，
 *    app.setPath('userData', dataDir/electron)
 * 3. 单实例锁：拿不到锁立即退出（不建窗、不注册快捷键）
 * 4. second-instance → 置前 + pet:ping（不建第二个窗口）
 * 5. ready 前注册 hakimi 特权协议
 * 6. whenReady：第一件事注册退出快捷键 → 设置/皮肤/窗口/IPC → 创建窗口 → 自检钩子
 * 7. before-quit / window-all-closed / will-quit：保存坐标、注销快捷键、清理定时器
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const electron = require('electron');
const { app } = electron;

const { createSettingsStore } = require('./settings-store.js');
const { createAiConfigStore } = require('./ai-config.js');
const { createAiClient } = require('./ai-client.js');
const { createSkinLoader } = require('./skin-loader.js');
const { createCustomAssetsManager } = require('./custom-assets.js');
const { createWindowManager } = require('./window-manager.js');
const { registerIpcHandlers } = require('./ipc.js');
const { registerSchemes, registerProtocolHandler } = require('./app-protocol.js');
const shortcuts = require('./shortcuts.js');
const { createChatService } = require('./chat-service.js');
const { createPetControls } = require('./pet-controls.js');
const { createTrayManager } = require('./tray-manager.js');
const { createSettingsWindowController } = require('./settings-window.js');
const { createMemoryStore } = require('./memory-store.js');
const { createPersonaStore } = require('./persona-store.js');
const { createScreenCapture } = require('./screen-capture.js');
const { createChatWindowController } = require('./chat-window.js');
const { createAlarmManager } = require('./alarm-manager.js');
const { createAlarmAiExtractor } = require('./alarm-parser.js');
const { createStudyGuard } = require('./study-guard.js');
const { createStudyPlan } = require('./study-plan.js');
const { createStudyFolder } = require('./study-folder.js');
const { createDndManager } = require('./dnd-manager.js');
const niriIpc = require('./niri-ipc.js');

const APP_ROOT = path.resolve(__dirname, '..', '..');
const APP_DISPLAY_NAME = 'Kiminet Pet';
const SELF_TEST_SCRIPT = path.join(APP_ROOT, 'test', 'e2e', 'self-test.js');
const SELF_TEST_READY_TIMEOUT_MS = 15000;

// ------------------------------------------------------------------ 参数 / 环境

function readFlag(name) {
  const flag = `--${name}`;
  return process.argv.some(
    (arg) => arg === flag || arg === `${flag}=1` || arg === `${flag}=true`
  );
}

function readEnvFlag(name) {
  const value = process.env[name];
  return value === '1' || value === 'true' || value === 'yes';
}

const isDev = readFlag('dev') || readEnvFlag('HAKIMI_PET_DEV');
const isSelfTest = readFlag('self-test') || readEnvFlag('HAKIMI_PET_SELF_TEST');
// E2E 专用：合成鼠标输入测试期间隔离真实 OS 光标（保持 OS 层穿透、不转发真实鼠标事件、拖拽使用冻结光标），
// 避免用户真实鼠标移动与 sendInputEvent 互相覆盖导致自检抖动；真实 OS 行为由 test/e2e/os-level.js 单独验证。
const isolateMouse = readEnvFlag('HAKIMI_PET_E2E_ISOLATE_MOUSE');

// ------------------------------------------------------------------ 路径

function isDirectoryWritable(dirPath) {
  try {
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch (err) {
    return false;
  }
}

function resolveDefaultDataDir() {
  const localDataDir = path.join(APP_ROOT, 'data');
  if (process.platform !== 'linux') return localDataDir;
  const checkDir = fs.existsSync(localDataDir) ? localDataDir : APP_ROOT;
  if (isDirectoryWritable(checkDir)) return localDataDir;
  const xdgDataHome =
    typeof process.env.XDG_DATA_HOME === 'string' && process.env.XDG_DATA_HOME.trim()
      ? process.env.XDG_DATA_HOME.trim()
      : path.join(os.homedir(), '.local', 'share');
  return path.join(xdgDataHome, 'kiminet-pet');
}

function resolvePaths() {
  const envData = typeof process.env.HAKIMI_PET_DATA_DIR === 'string' ? process.env.HAKIMI_PET_DATA_DIR.trim() : '';
  const envSkin = typeof process.env.HAKIMI_PET_SKIN_DIR === 'string' ? process.env.HAKIMI_PET_SKIN_DIR.trim() : '';
  const dataDir = path.resolve(envData || resolveDefaultDataDir());
  const skinDir = path.resolve(envSkin || path.join(APP_ROOT, 'skins', 'default'));
  return {
    appRoot: APP_ROOT,
    dataDir,
    skinDir,
    electronUserDataDir: path.join(dataDir, 'electron'),
    artifactsDir: path.join(APP_ROOT, 'test', 'artifacts', 'e2e'),
  };
}

const paths = resolvePaths();

/** 确保数据目录存在（失败不阻塞启动，后续读写会各自兜底）。 */
function ensureDataDirs() {
  try {
    fs.mkdirSync(paths.dataDir, { recursive: true });
  } catch (err) {
    console.warn(`[Hakimi] 创建数据目录失败（${paths.dataDir}）：${err && err.message}`);
  }
  try {
    fs.mkdirSync(paths.electronUserDataDir, { recursive: true });
  } catch (err) {
    console.warn(`[Hakimi] 创建 Electron userData 目录失败（${paths.electronUserDataDir}）：${err && err.message}`);
  }
}

// 进程级兜底：记录但绝不产生未处理拒绝/未捕获异常导致的静默崩溃
process.on('unhandledRejection', (reason) => {
  const detail = reason && reason.stack ? reason.stack : reason;
  console.error('[Hakimi] 未处理的 Promise 拒绝：', detail);
});
process.on('uncaughtException', (err) => {
  const detail = err && err.stack ? err.stack : err;
  console.error('[Hakimi] 未捕获异常：', detail);
});

// 应用名（用于 app.getName() / bootstrap.app.name；userData 仍显式指向 data/electron）
try {
  app.setName(APP_DISPLAY_NAME);
  if (process.platform === 'linux' && typeof app.setDesktopName === 'function') {
    app.setDesktopName('kiminet-pet.desktop');
  }
} catch (err) {
  // ignore
}

ensureDataDirs();

// Electron userData 指向 data/electron（必须在 ready 与单实例锁之前）
try {
  app.setPath('userData', paths.electronUserDataDir);
} catch (err) {
  console.warn(`[Hakimi] 设置 userData 失败：${err && err.message}`);
}

// ------------------------------------------------------------------ 单实例锁

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  // 已有实例：立即退出，不创建窗口、不注册快捷键
  console.log('[Hakimi] 检测到已有桌宠实例在运行，本次启动直接退出');
  app.quit();
} else {
  startPrimaryInstance();
}

// ------------------------------------------------------------------ 主实例

function startPrimaryInstance() {
  // 冒烟：ready 前注册 hakimi 特权协议（standard/secure/supportFetchAPI/corsEnabled）
  try {
    registerSchemes();
  } catch (err) {
    console.warn(`[Hakimi] 注册本地协议 scheme 失败：${err && err.message}`);
  }

  // 配置与存储（纯 Node，可在 whenReady 前预读；默认配置不写回）
  const settingsStore = createSettingsStore({
    appRoot: paths.appRoot,
    dataDir: paths.dataDir,
    skinDir: paths.skinDir,
  });
  try {
    settingsStore.loadSettings();
  } catch (err) {
    console.warn(`[Hakimi] 预读配置失败：${err && err.message}`);
  }

  // AI 大脑配置（data/ai-config.json，与出厂默认配置隔离；读取失败/缺失回退默认且不写盘）
  const aiConfigStore = createAiConfigStore({ dataDir: paths.dataDir });
  try {
    aiConfigStore.loadConfig();
  } catch (err) {
    console.warn(`[Hakimi] 预读 AI 配置失败：${err && err.message}`);
  }

  let skinLoader = null;
  let customAssets = null;
  let windowManager = null;
  let ipcHandle = null;
  let chatService = null;
  let petControls = null;
  let trayManager = null;
  let settingsWindowController = null;
  let memoryStore = null;
  let personaStore = null;
  let screenCapture = null;
  let chatWindowController = null;
  let alarmManager = null;
  let studyGuard = null;
  let studyPlan = null;
  let studyFolder = null;
  let dndManager = null;
  let pendingSecondInstanceCount = 0;
  let selfTestRunning = false;

  /** 退出前尽力销毁托盘图标 / 设置窗口（退出快捷键走 app.exit 不触发 will-quit）。 */
  function cleanupDesktopShell() {
    if (trayManager) {
      try {
        trayManager.destroy();
      } catch (err) {
        // ignore
      }
    }
    if (settingsWindowController) {
      try {
        settingsWindowController.dispose();
      } catch (err) {
        // ignore
      }
    }
    if (chatWindowController) {
      try {
        chatWindowController.dispose();
      } catch (err) {
        // ignore
      }
    }
    if (alarmManager) {
      try {
        alarmManager.dispose();
      } catch (err) {
        // ignore
      }
    }
    if (studyPlan) {
      try {
        studyPlan.dispose();
      } catch (err) {
        // ignore
      }
    }
    if (studyFolder) {
      try {
        if (typeof studyFolder.dispose === 'function') studyFolder.dispose();
      } catch (err) {
        // ignore
      }
    }
    if (dndManager) {
      try {
        dndManager.dispose();
      } catch (err) {
        // ignore
      }
    }
    if (studyGuard) {
      try {
        studyGuard.dispose();
      } catch (err) {
        // ignore
      }
    }
  }

  function handlePanicShortcut() {
    try {
      cleanupDesktopShell();
      if (windowManager) {
        windowManager.handlePanicQuit();
        return;
      }
    } catch (err) {
      console.warn(`[Hakimi] 退出快捷键退出处理异常：${err && err.message}`);
    }
    try {
      app.exit(0);
    } catch (err) {
      process.exit(0);
    }
  }

  /** 注册退出快捷键（whenReady 后第一件事；失败 warn 并继续）。 */
  function registerPanicShortcutFirst() {
    const settings = settingsStore.getSettings();
    const accelerator = settings.shortcuts.panicQuit;
    const result = shortcuts.registerPanicShortcut(accelerator, handlePanicShortcut);
    if (result.registered) {
      console.log(`[Hakimi] 退出快捷键已注册：${result.accelerator}`);
    }
    // 注册失败时 registerPanicShortcut 已 console.warn；程序继续运行
    return result;
  }

  // second-instance：只置前 + 发 pet:ping，绝不建第二个窗口
  app.on('second-instance', () => {
    if (windowManager) {
      try {
        windowManager.handleSecondInstance();
      } catch (err) {
        console.warn(`[Hakimi] 处理第二实例失败：${err && err.message}`);
      }
      if (trayManager) {
        try {
          trayManager.refresh();
        } catch (err) {
          // ignore
        }
      }
    } else {
      // 极早期（窗口尚未创建）：累计后补处理
      pendingSecondInstanceCount += 1;
    }
  });

  app.on('before-quit', () => {
    if (windowManager) {
      try {
        windowManager.saveCurrentPosition();
      } catch (err) {
        // ignore
      }
    }
  });

  app.on('window-all-closed', () => {
    if (windowManager) {
      try {
        windowManager.saveCurrentPosition();
      } catch (err) {
        // ignore
      }
    }
    if (process.platform !== 'darwin') {
      try {
        app.quit();
      } catch (err) {
        // ignore
      }
    }
  });

  app.on('will-quit', () => {
    cleanupDesktopShell();
    try {
      shortcuts.unregisterAllShortcuts();
    } catch (err) {
      // ignore
    }
    if (windowManager) {
      try {
        windowManager.cleanup();
      } catch (err) {
        // ignore
      }
    }
    if (ipcHandle) {
      try {
        ipcHandle.dispose();
      } catch (err) {
        // ignore
      }
    }
  });

  // ------------------------------------------------------------------ ready

  async function onReady() {
    // 1) 第一件事：注册全局退出快捷键
    registerPanicShortcutFirst();

    // 2) 皮肤扫描 → 协议 → 窗口 → IPC
    try {
      // Task 5.1：自定义素材管理器（data/custom-assets.json + data/custom-assets/），立绘优先于默认皮肤
      customAssets = createCustomAssetsManager({ dataDir: paths.dataDir });
      skinLoader = createSkinLoader({ skinDir: paths.skinDir, customAssets });
      try {
        skinLoader.loadSkins();
      } catch (err) {
        console.warn(`[Hakimi] 首次皮肤扫描失败：${err && err.message}`);
      }

      registerProtocolHandler({
        appRoot: paths.appRoot,
        getSkinDir: () => skinLoader.getSkinDir(),
        resolveSkinFilename: (name) => skinLoader.resolveSkinFilename(name),
        getCustomAssetsDir: () => (customAssets && customAssets.paths ? customAssets.paths.assetsDir : ''),
      });

      windowManager = createWindowManager({
        app,
        settingsStore,
        skinLoader,
        isDev,
        isSelfTest,
        isolateMouse,
      });

      // 长期记忆 / 自定义人设存储（Task 2.2：data/memory.json、data/persona.json，运行时按需创建）
      memoryStore = createMemoryStore({ dataDir: paths.dataDir });
      personaStore = createPersonaStore({ dataDir: paths.dataDir });
      // Task 3.3：学习专属文件夹安全读写沙箱（默认关闭、默认空路径，落盘 data/study-folder.json）
      studyFolder = createStudyFolder({ dataDir: paths.dataDir });
      // 0.1 秒隐身截屏器（Windows 走隐身+desktopCapturer；Linux 暂不支持截屏隐身，niri 会话优先走原生 Socket 截屏）
      screenCapture = createScreenCapture({
        electron,
        hideBeforeCapture: process.platform !== 'linux',
        useNiriCapture: niriIpc.isNiriSession(),
        getWindow: () => {
          try {
            return windowManager ? windowManager.getWindow() : null;
          } catch (err) {
            return null;
          }
        },
        getWindows: () => {
          const list = [];
          try {
            const mainWin = windowManager ? windowManager.getWindow() : null;
            if (mainWin) list.push(mainWin);
          } catch (err) {
            // ignore
          }
          try {
            if (chatWindowController) {
              const chatWin = chatWindowController.getWindow();
              if (chatWin) list.push(chatWin);
            }
          } catch (err) {
            // ignore
          }
          return list;
        },
      });

      // 共用一个 AI 客户端（聊天 / 设置页测试 / 闹钟 AI 回退），零额外依赖
      const sharedAiClient = createAiClient({
        warn: (message) => {
          try {
            console.warn(message);
          } catch (err) {
            // ignore
          }
        },
      });

      chatService = createChatService({
        aiClient: sharedAiClient,
        aiConfigStore,
        memoryStore,
        personaStore,
      });

      // Task 3.1：口语闹钟（alarms.json 持久化 + 每秒轻量调度 + 重启补响 + 常驻提醒气泡事件）
      alarmManager = createAlarmManager({
        dataDir: paths.dataDir,
        settingsStore,
        ipcMain: electron.ipcMain,
        getWindow: () => {
          try {
            return windowManager ? windowManager.getWindow() : null;
          } catch (err) {
            return null;
          }
        },
        getRendererWebContents: () => {
          try {
            const w = windowManager ? windowManager.getWindow() : null;
            if (!w || (typeof w.isDestroyed === 'function' && w.isDestroyed())) return null;
            return w.webContents || null;
          } catch (err) {
            return null;
          }
        },
        setPetState: (state) => {
          try {
            if (!windowManager) return;
            windowManager.requestState(state);
            // 页面尚在加载时补发一次，避免启动补响时状态消息早于渲染层就绪而丢失
            const w = typeof windowManager.getWindow === 'function' ? windowManager.getWindow() : null;
            const wc = w && w.webContents;
            if (wc && typeof wc.isLoading === 'function' && wc.isLoading() && typeof wc.once === 'function') {
              const target = state;
              wc.once('did-finish-load', () => {
                try {
                  windowManager.requestState(target);
                } catch (err) {
                  // ignore
                }
              });
            }
          } catch (err) {
            // ignore
          }
        },
        showPet: () => {
          try {
            if (!windowManager) return;
            if (typeof windowManager.showPet === 'function') windowManager.showPet();
            if (typeof windowManager.bringToFront === 'function') windowManager.bringToFront();
          } catch (err) {
            // ignore
          }
        },
        getStudyMode: () => {
          try {
            if (petControls && typeof petControls.getState === 'function') {
              const st = petControls.getState();
              if (st && typeof st.studyMode === 'boolean') return st.studyMode;
            }
          } catch (err) {
            // ignore
          }
          try {
            if (settingsStore && typeof settingsStore.getUserSettings === 'function') {
              const st = settingsStore.getUserSettings();
              if (st && typeof st.studyMode === 'boolean') return st.studyMode;
            }
          } catch (err) {
            // ignore
          }
          return false;
        },
        getDndManager: () => dndManager,
      });

      const alarmAiExtractor = createAlarmAiExtractor({
        aiClient: sharedAiClient,
        aiConfigStore,
      });

      // Task 3.3：学习计划引擎（自然语言建计划 / 打卡 / 延期 / 三段式反馈 + 防摸鱼联动）
      // setStudyMode 通过闭包访问稍后创建的 petControls / studyGuard，仅在收到消息或定时触发时调用。
      studyPlan = createStudyPlan({
        dataDir: paths.dataDir,
        ipcMain: electron.ipcMain,
        getWindow: () => {
          try {
            return windowManager ? windowManager.getWindow() : null;
          } catch (err) {
            return null;
          }
        },
        getRendererWebContents: () => {
          try {
            const w = windowManager ? windowManager.getWindow() : null;
            if (!w || (typeof w.isDestroyed === 'function' && w.isDestroyed())) return null;
            return w.webContents || null;
          } catch (err) {
            return null;
          }
        },
        setPetState: (state) => {
          try {
            if (!windowManager) return;
            windowManager.requestState(state);
          } catch (err) {
            // ignore
          }
        },
        showPet: () => {
          try {
            if (!windowManager) return;
            if (typeof windowManager.showPet === 'function') windowManager.showPet();
            if (typeof windowManager.bringToFront === 'function') windowManager.bringToFront();
          } catch (err) {
            // ignore
          }
        },
        setStudyMode: (on) => {
          try {
            if (petControls && typeof petControls.updateUserSettings === 'function') {
              petControls.updateUserSettings({ studyMode: !!on });
            }
          } catch (err) {
            // ignore
          }
          try {
            if (studyGuard) studyGuard.syncStudyMode();
          } catch (err) {
            // ignore
          }
        },
        memoryStore,
        aiClient: sharedAiClient,
        aiConfigStore,
        getDndManager: () => dndManager,
        onEvent: (payload) => {
          try {
            if (chatWindowController && typeof chatWindowController.notifyStudyPlan === 'function') {
              chatWindowController.notifyStudyPlan(payload);
            }
          } catch (err) {
            // ignore
          }
          try {
            if (settingsWindowController && typeof settingsWindowController.notifyStateChanged === 'function') {
              settingsWindowController.notifyStateChanged();
            }
          } catch (err) {
            // ignore
          }
        },
        getTodayFishCount: () => {
          try {
            if (studyGuard && typeof studyGuard.getTodayFishCount === 'function') {
              return studyGuard.getTodayFishCount();
            }
          } catch (err) {
            // ignore
          }
          return 0;
        },
        getHissSoundEnabled: () => {
          try {
            if (studyGuard && typeof studyGuard.getPublicConfig === 'function') {
              const cfg = studyGuard.getPublicConfig();
              return !cfg || cfg.hissSound !== false;
            }
          } catch (err) {
            // ignore
          }
          return true;
        },
      });

      // 微信风多轮对话悬浮窗（悬停弹出 / 拖拽暂隐 / 500ms 自动收起 / 清空历史）
      chatWindowController = createChatWindowController({
        electron,
        chatService,
        screenCapture,
        settingsStore,
        alarmManager,
        alarmAiExtractor,
        studyPlan,
        studyFolder,
        customAssets,
        isDev,
        getAnchorBounds: () => {
          try {
            const w = windowManager ? windowManager.getWindow() : null;
            if (w && (!w.isDestroyed || !w.isDestroyed())) {
              const bounds = w.getBounds();
              if (bounds) return bounds;
            }
            const pos = windowManager ? windowManager.getWindowPosition() : null;
            if (pos) return { x: pos.x, y: pos.y, width: 320, height: 380 };
          } catch (err) {
            // ignore
          }
          return null;
        },
        getDisplays: () => {
          try {
            return electron.screen.getAllDisplays();
          } catch (err) {
            return [];
          }
        },
      });

      // Task 3.2：纯本地防摸鱼巡逻（单实例常驻隐藏 PowerShell 探针 + 判定引擎 + 二次炸毛闭环状态机）
      // 仅在学习监督开启时启动探针；关闭监督 / 退出应用（will-quit / 退出快捷键）时立即干净终止。
      studyGuard = createStudyGuard({
        dataDir: paths.dataDir,
        ipcMain: electron.ipcMain,
        getWindow: () => {
          try {
            return windowManager ? windowManager.getWindow() : null;
          } catch (err) {
            return null;
          }
        },
        getRendererWebContents: () => {
          try {
            const w = windowManager ? windowManager.getWindow() : null;
            if (!w || (typeof w.isDestroyed === 'function' && w.isDestroyed())) return null;
            return w.webContents || null;
          } catch (err) {
            return null;
          }
        },
        setPetState: (state) => {
          try {
            if (!windowManager) return;
            windowManager.requestState(state);
            const w = typeof windowManager.getWindow === 'function' ? windowManager.getWindow() : null;
            const wc = w && w.webContents;
            if (wc && typeof wc.isLoading === 'function' && wc.isLoading() && typeof wc.once === 'function') {
              const target = state;
              wc.once('did-finish-load', () => {
                try {
                  windowManager.requestState(target);
                } catch (err) {
                  // ignore
                }
              });
            }
          } catch (err) {
            // ignore
          }
        },
        showPet: () => {
          try {
            if (!windowManager) return;
            if (typeof windowManager.showPet === 'function') windowManager.showPet();
            if (typeof windowManager.bringToFront === 'function') windowManager.bringToFront();
          } catch (err) {
            // ignore
          }
        },
        getStudyMode: () => {
          try {
            if (petControls && typeof petControls.getState === 'function') {
              const st = petControls.getState();
              if (st && typeof st.studyMode === 'boolean') return st.studyMode;
            }
          } catch (err) {
            // ignore
          }
          try {
            if (settingsStore && typeof settingsStore.getUserSettings === 'function') {
              const st = settingsStore.getUserSettings();
              if (st && typeof st.studyMode === 'boolean') return st.studyMode;
            }
          } catch (err) {
            // ignore
          }
          return false;
        },
      });

      // Task 5.2：免打扰模式（data/dnd.json 持久化；隐藏桌宠/对话窗 + 暂停防摸鱼 + 拦截提醒入队 + 恢复后逐条回放）
      dndManager = createDndManager({
        dataDir: paths.dataDir,
        ipcMain: electron.ipcMain,
        getWindow: () => {
          try {
            return windowManager ? windowManager.getWindow() : null;
          } catch (err) {
            return null;
          }
        },
        getRendererWebContents: () => {
          try {
            const w = windowManager ? windowManager.getWindow() : null;
            if (!w || (typeof w.isDestroyed === 'function' && w.isDestroyed())) return null;
            return w.webContents || null;
          } catch (err) {
            return null;
          }
        },
        hidePet: () => {
          try {
            if (windowManager && typeof windowManager.hidePet === 'function') windowManager.hidePet();
          } catch (err) {
            // ignore
          }
        },
        showPet: () => {
          try {
            if (!windowManager) return;
            if (typeof windowManager.showPet === 'function') windowManager.showPet();
            if (typeof windowManager.bringToFront === 'function') windowManager.bringToFront();
          } catch (err) {
            // ignore
          }
        },
        hideChatWindow: () => {
          try {
            if (chatWindowController && typeof chatWindowController.hide === 'function') {
              chatWindowController.hide('dnd');
            }
          } catch (err) {
            // ignore
          }
        },
        studyGuard,
        setPetState: (state) => {
          try {
            if (!windowManager) return;
            windowManager.requestState(state);
            const w = typeof windowManager.getWindow === 'function' ? windowManager.getWindow() : null;
            const wc = w && w.webContents;
            if (wc && typeof wc.isLoading === 'function' && wc.isLoading() && typeof wc.once === 'function') {
              const target = state;
              wc.once('did-finish-load', () => {
                try {
                  windowManager.requestState(target);
                } catch (err) {
                  // ignore
                }
              });
            }
          } catch (err) {
            // ignore
          }
        },
        onEvent: () => {
          try {
            if (trayManager) trayManager.refresh();
          } catch (err) {
            // ignore
          }
        },
      });

      petControls = createPetControls({
        settingsStore,
        windowManager,
        onChange: () => {
          if (trayManager) {
            try {
              trayManager.refresh();
            } catch (err) {
              // ignore
            }
          }
          // Task 3.2：托盘或设置中心切换「学习监督模式」时，自动启停本地防摸鱼巡逻（免打扰生效期间保持挂起）
          if (studyGuard && !(dndManager && typeof dndManager.isActive === 'function' && dndManager.isActive())) {
            try {
              studyGuard.syncStudyMode();
            } catch (err) {
              console.warn(`[Hakimi] 同步防摸鱼巡逻失败（不影响桌宠运行）：${err && err.message ? err.message : err}`);
            }
          }
        },
      });

      settingsWindowController = createSettingsWindowController({
        app,
        petControls,
        settingsStore,
        windowManager,
        aiConfigStore,
        memoryStore,
        personaStore,
        alarmManager,
        studyGuard,
        studyPlan,
        studyFolder,
        dndManager,
        customAssets,
        aiClient: sharedAiClient,
        isDev,
        onChanged: () => {
          if (trayManager) {
            try {
              trayManager.refresh();
            } catch (err) {
              // ignore
            }
          }
        },
        onCustomAssetsChanged: () => {
          // 实时刷新：重新扫描皮肤（自定义立绘优先/损坏回退）→ 通知桌宠主窗刷新立绘 → 通知对话窗刷新头像
          try {
            if (skinLoader) skinLoader.loadSkins();
          } catch (err) {
            console.warn(`[Hakimi] 自定义素材变更后刷新皮肤失败：${err && err.message}`);
          }
          try {
            if (windowManager && typeof windowManager.getWindow === 'function') {
              const mainWin = windowManager.getWindow();
              if (mainWin && mainWin.webContents && typeof mainWin.webContents.send === 'function') {
                mainWin.webContents.send('pet:skins-updated', { source: 'custom-assets' });
              }
            }
          } catch (err) {
            // ignore
          }
          try {
            if (chatWindowController && typeof chatWindowController.notifyAvatarChanged === 'function') {
              let avatarUrl = '';
              if (customAssets) {
                const st = customAssets.getState();
                if (st && st.slots && st.slots.avatar && st.slots.avatar.customized) avatarUrl = st.slots.avatar.url || '';
              }
              chatWindowController.notifyAvatarChanged(avatarUrl);
            }
          } catch (err) {
            // ignore
          }
        },
        onDataImported: () => {
          // 一键导入后全模块内存热重载，杜绝旧内存反向写盘覆盖刚导入的数据
          try {
            if (settingsStore && typeof settingsStore.close === 'function') settingsStore.close();
            if (settingsStore) {
              const userSt = typeof settingsStore.getUserSettings === 'function' ? settingsStore.getUserSettings() : null;
              if (userSt && windowManager && typeof windowManager.setAlwaysOnTop === 'function') {
                windowManager.setAlwaysOnTop(userSt.alwaysOnTop !== false);
              }
              if (typeof settingsStore.getScale === 'function' && windowManager && typeof windowManager.setScale === 'function') {
                windowManager.setScale(settingsStore.getScale());
              }
            }
          } catch (err) {
            console.warn(`[Hakimi] 热重载基础设置失败：${err && err.message}`);
          }
          for (const [label, fn] of [
            ['AI 配置', () => aiConfigStore && typeof aiConfigStore.loadConfig === 'function' && aiConfigStore.loadConfig()],
            ['双人设', () => personaStore && typeof personaStore.loadPersona === 'function' && personaStore.loadPersona()],
            ['记忆本', () => memoryStore && typeof memoryStore.loadMemory === 'function' && memoryStore.loadMemory()],
            ['学习文件夹', () => studyFolder && typeof studyFolder.load === 'function' && studyFolder.load()],
            ['自定义素材', () => customAssets && typeof customAssets.load === 'function' && customAssets.load()],
            ['闹钟', () => {
              if (alarmManager && typeof alarmManager.load === 'function') alarmManager.load();
              if (alarmManager && typeof alarmManager.tick === 'function') alarmManager.tick();
            }],
            ['学习计划与档案', () => {
              if (studyPlan && typeof studyPlan.load === 'function') studyPlan.load();
              const arc = studyPlan && typeof studyPlan.getArchive === 'function' ? studyPlan.getArchive() : null;
              if (arc && typeof arc.load === 'function') arc.load();
              if (studyPlan && typeof studyPlan.syncScheduledFuture === 'function') studyPlan.syncScheduledFuture();
            }],
            ['免打扰', () => {
              if (dndManager && typeof dndManager.reload === 'function') dndManager.reload();
              else if (dndManager && typeof dndManager.load === 'function') dndManager.load();
            }],
            ['防摸鱼巡逻', () => {
              if (studyGuard && typeof studyGuard.load === 'function') studyGuard.load();
              if (
                studyGuard &&
                typeof studyGuard.syncStudyMode === 'function' &&
                !(dndManager && typeof dndManager.isActive === 'function' && dndManager.isActive())
              ) {
                studyGuard.syncStudyMode();
              }
            }],
          ]) {
            try {
              fn();
            } catch (err) {
              console.warn(`[Hakimi] 热重载${label}失败：${err && err.message}`);
            }
          }
          try {
            if (skinLoader) skinLoader.loadSkins();
            const mainWin = windowManager && typeof windowManager.getWindow === 'function' ? windowManager.getWindow() : null;
            if (mainWin && mainWin.webContents && typeof mainWin.webContents.send === 'function') {
              mainWin.webContents.send('pet:skins-updated', { source: 'data-import' });
            }
            if (chatWindowController && typeof chatWindowController.notifyAvatarChanged === 'function') {
              let avatarUrl = '';
              if (customAssets) {
                const st = customAssets.getState();
                if (st && st.slots && st.slots.avatar && st.slots.avatar.customized) avatarUrl = st.slots.avatar.url || '';
              }
              chatWindowController.notifyAvatarChanged(avatarUrl);
            }
            if (chatWindowController && typeof chatWindowController.notifyStudyPlan === 'function' && studyPlan) {
              chatWindowController.notifyStudyPlan({ type: 'imported', state: studyPlan.getState() });
            }
            if (trayManager && typeof trayManager.refresh === 'function') trayManager.refresh();
          } catch (err) {
            // ignore
          }
        },
      });

      ipcHandle = registerIpcHandlers({
        ipcMain: electron.ipcMain,
        windowManager,
        settingsStore,
        skinLoader,
        app,
        isDev,
        isSelfTest,
        chatService,
        petControls,
        screenCapture,
        chatWindowController,
        alarmManager,
        alarmAiExtractor,
        studyPlan,
        studyFolder,
        customAssets,
        openSettings: () => {
          if (settingsWindowController) settingsWindowController.open();
        },
      });

      windowManager.createWindow();

      // Task 3.1：窗口创建后启动闹钟调度（加载持久化闹钟、补响关闭期间错过的到点闹钟）
      try {
        if (alarmManager) alarmManager.start();
      } catch (err) {
        console.warn(`[Hakimi] 启动闹钟调度失败（不影响桌宠运行）：${err && err.message ? err.message : err}`);
      }

      // Task 3.2：若持久化的学习监督模式为开启（且未处于免打扰期），启动时自动拉起防摸鱼巡逻
      try {
        if (studyGuard && !(dndManager && typeof dndManager.isActive === 'function' && dndManager.isActive())) {
          studyGuard.syncStudyMode();
        }
      } catch (err) {
        console.warn(`[Hakimi] 启动防摸鱼巡逻失败（不影响桌宠运行）：${err && err.message ? err.message : err}`);
      }

      // Task 5.2：窗口、闹钟与防摸鱼就绪后再次同步免打扰续接（确保免打扰期内重启真正隐身、到期积压提醒可靠补投递）
      try {
        if (dndManager && typeof dndManager.resumeOnStartup === 'function') {
          dndManager.resumeOnStartup();
        }
      } catch (err) {
        console.warn(`[Hakimi] 续接免打扰状态失败（不影响桌宠运行）：${err && err.message ? err.message : err}`);
      }

      // 系统托盘：右键菜单（显隐/置顶/学习监督/穿透模式(Wayland)/基础设置/安全退出），左键显示并置前
      try {
        trayManager = createTrayManager({
          app,
          settingsStore,
          windowManager,
          petControls,
          dndManager,
          enableClickThroughToggle: !!(windowManager && windowManager.isLinuxWayland),
          openSettings: () => {
            if (settingsWindowController) settingsWindowController.open();
          },
        });
        trayManager.create();
      } catch (err) {
        console.warn(`[Hakimi] 初始化系统托盘失败（不影响桌宠运行）：${err && err.message ? err.message : err}`);
      }

      if (process.platform === 'linux') {
        const gracefulSignalExit = () => {
          try {
            if (windowManager && typeof windowManager.quitSafely === 'function') {
              windowManager.quitSafely();
              return;
            }
          } catch (_) {
            // ignore
          }
          try {
            app.quit();
          } catch (_) {
            process.exit(0);
          }
        };
        process.once('SIGINT', gracefulSignalExit);
        process.once('SIGTERM', gracefulSignalExit);
        process.on('SIGUSR1', () => {
          try {
            if (petControls && typeof petControls.toggleClickThrough === 'function') {
              petControls.toggleClickThrough();
            }
          } catch (err) {
            console.warn(`[Hakimi] SIGUSR1 切换鼠标穿透失败：${err && err.message ? err.message : err}`);
          }
        });
      }

      // 极早期 second-instance 补处理（窗口已创建，ping 会在页面加载后送达）
      if (pendingSecondInstanceCount > 0) {
        const n = pendingSecondInstanceCount;
        pendingSecondInstanceCount = 0;
        for (let i = 0; i < n; i += 1) {
          try {
            windowManager.handleSecondInstance();
          } catch (err) {
            // ignore
          }
        }
      }
    } catch (err) {
      console.error(
        `[Hakimi] 启动失败：${err && err.stack ? err.stack : err}`
      );
      try {
        app.exit(1);
      } catch (exitErr) {
        process.exit(1);
      }
      return;
    }

    let version = '0.0.0';
    try {
      version = app.getVersion();
    } catch (err) {
      // ignore
    }
    console.log(
      `[Hakimi] 桌宠启动 v${version} | 数据目录：${paths.dataDir} | 皮肤目录：${paths.skinDir}`
    );

    if (isSelfTest) {
      runSelfTest().catch((err) => {
        console.error(`[Hakimi] 自检流程异常：${err && err.stack ? err.stack : err}`);
        exitAfterFlush(1);
      });
    }
  }

  // ------------------------------------------------------------------ 自检钩子

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 等待窗口显示 + 页面加载完成 + 渲染层 window.HakimiPet.ready resolve。 */
  async function waitForRendererReady(timeoutMs) {
    const timeout =
      Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Number(timeoutMs)
        : SELF_TEST_READY_TIMEOUT_MS;
    const deadline = Date.now() + timeout;
    if (!windowManager) return false;

    // 先等窗口 ready-to-show（最多到 deadline）
    try {
      const remaining = Math.max(0, deadline - Date.now());
      if (remaining > 0) {
        await Promise.race([
          windowManager.whenReady().catch(() => false),
          delay(remaining),
        ]);
      }
    } catch (err) {
      // ignore
    }

    while (Date.now() < deadline) {
      const win = windowManager.getWindow();
      if (!win || win.isDestroyed()) return false;
      try {
        if (!win.webContents.isLoading()) {
          const ready = await win.webContents.executeJavaScript(
            `(function () {
              try {
                var pet = window.HakimiPet;
                if (!pet) return false;
                if (!pet.ready || typeof pet.ready.then !== 'function') return true;
                return Promise.race([
                  Promise.resolve(pet.ready).then(function () { return true; }, function () { return false; }),
                  new Promise(function (resolve) { setTimeout(function () { resolve(false); }, 400); })
                ]);
              } catch (err) {
                return false;
              }
            })()`,
            true
          );
          if (ready === true) return true;
        }
      } catch (err) {
        // 页面尚未加载完成 / 执行上下文重建中：继续轮询
      }
      await delay(100);
    }
    return false;
  }

  /** 自检退出前尽力保存当前坐标（等价于正常退出时的保存行为）。 */
  function savePositionBestEffort() {
    try {
      if (windowManager) windowManager.saveCurrentPosition();
    } catch (err) {
      // ignore
    }
  }

  async function exitAfterFlush(code) {
    await delay(120);
    try {
      app.exit(code);
    } catch (err) {
      process.exit(code);
    }
  }

  function formatFailure(failure) {
    if (typeof failure === 'string') return failure;
    if (failure && typeof failure === 'object') {
      if (typeof failure.message === 'string' && failure.message) return failure.message;
      if (typeof failure.name === 'string' && typeof failure.error === 'string') {
        return `${failure.name}: ${failure.error}`;
      }
      try {
        return JSON.stringify(failure);
      } catch (err) {
        return String(failure);
      }
    }
    return String(failure);
  }

  async function runSelfTest() {
    if (selfTestRunning) return;
    selfTestRunning = true;

    let selfTest = null;
    try {
      if (!fs.existsSync(SELF_TEST_SCRIPT)) {
        console.error(`[Hakimi] 自检模式：未找到自检脚本 ${SELF_TEST_SCRIPT}，无法执行自检`);
        await exitAfterFlush(1);
        return;
      }
      selfTest = require(SELF_TEST_SCRIPT);
    } catch (err) {
      console.error(
        `[Hakimi] 自检模式：加载自检脚本失败：${err && err.stack ? err.stack : err}`
      );
      await exitAfterFlush(1);
      return;
    }

    let run = null;
    if (selfTest && typeof selfTest.run === 'function') run = selfTest.run;
    else if (typeof selfTest === 'function') run = selfTest;
    if (!run) {
      console.error('[Hakimi] 自检模式：自检脚本未导出 run(ctx) 函数');
      await exitAfterFlush(1);
      return;
    }

    const ctx = {
      app,
      electron,
      windowManager,
      settingsStore,
      skinLoader,
      chatService,
      petControls,
      trayManager,
      settingsWindowController,
      chatWindowController,
      studyPlan,
      dndManager,
      paths: {
        appRoot: paths.appRoot,
        dataDir: paths.dataDir,
        skinDir: paths.skinDir,
        artifactsDir: paths.artifactsDir,
      },
      flags: { isDev, isSelfTest },
      requestState: (state) => windowManager.requestState(state),
      getWindow: () => windowManager.getWindow(),
      waitForRendererReady: (timeoutMs) => waitForRendererReady(timeoutMs),
    };

    console.log(`[Hakimi] 自检模式启动：dataDir=${paths.dataDir} | skinDir=${paths.skinDir}`);

    // 契约 §3.6.c：窗口加载完成且渲染层 window.HakimiPet.ready 后再调用 run(ctx)
    const rendererReady = await waitForRendererReady();
    if (!rendererReady) {
      console.warn('[Hakimi] 自检模式：等待渲染层 ready 超时，继续执行自检（由自检脚本自行兜底等待）');
    }

    let result = null;
    try {
      result = await run(ctx);
    } catch (err) {
      console.error(`[Hakimi] 自检执行抛出异常：${err && err.stack ? err.stack : err}`);
      savePositionBestEffort();
      await exitAfterFlush(1);
      return;
    }

    const ok = !!(result && result.ok === true);
    const failures = result && Array.isArray(result.failures) ? result.failures : [];
    if (ok) {
      console.log('SELF-TEST PASS');
    } else {
      console.error(`SELF-TEST FAIL (${failures.length} 项失败)`);
      for (const failure of failures) {
        console.error(`  - ${formatFailure(failure)}`);
      }
      if (failures.length === 0) {
        console.error('  - 自检脚本未返回 { ok: true } 结果');
      }
    }

    savePositionBestEffort();
    await exitAfterFlush(ok ? 0 : 1);
  }

  app
    .whenReady()
    .then(onReady)
    .catch((err) => {
      console.error(`[Hakimi] app.whenReady 失败：${err && err.stack ? err.stack : err}`);
      try {
        app.exit(1);
      } catch (exitErr) {
        process.exit(1);
      }
    });
}
