'use strict';

/**
 * Hakimi 桌宠 · 系统托盘与右键菜单
 *
 * - 左键单击 / 双击：把桌宠带到最前并刷新菜单；
 * - 右键菜单 5 项：显示/隐藏桌宠（文案随可见性切换）、窗口置顶（checkbox）、
 *   学习监督模式（checkbox）、基础设置、安全退出；
 * - 所有 Electron 调用均防御式包裹：托盘创建失败只告警、绝不阻塞启动；
 * - electron 可通过 options.electron 注入（单测用桩），默认延迟到函数内加载。
 */

const path = require('path');

const TRAY_TOOLTIP = 'Kiminet Pet · 基米奈桌宠';
const TRAY_ICON_RELATIVE = path.join('assets', 'tray-icon.png');

// 内嵌 32x32 RGBA 图标（与 src/main/assets/tray-icon.png 相同）作为 nativeImage 读取失败时的兜底
const FALLBACK_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADTUlEQVR42u1X3UtTYRz2T9hVN3VhlwVR1B/QiAjMYRMkGTOd5ud0zbRlzaZnm5vVMqtVxqgWRhEEWZQQgXQjXSXr06OTTC0V0zxTEc3UJ54tx1gfnrPZVb7wsHPO8/F7zvZyxklJWV//y4Jo1EI0qlYVdrYvtXS2L23jse/sstp3ZnlHokPpZQYHo/doAKLRv9rwbZ3tS58625dO8rzFvSi0uBelq67vikvQQ++L+8/awsPH/MDwFSBY1QbRuOOvJVaOvY6FZq9jAV7HgnTJ/k12CWrpofemZ9zPOw8PH3ABolGQfRfNdfPPW93TuO2eRnPdvHTeNrdqCWqopac14nse3gOROxcUfY0e62zgrmsSoTtB+J0heKyz0rnaObXXuaz1OpeFOGjJUUMtPfQy4+cmVL6XGi0zeHpuFHP3evDeN4Qm2zdcEBZx0f57kKOGWnroZUZCO9hROZXqPDqFjqZhBK4N44p9HufrFmSBWnroZQazFBeoN0nqepMEn20Sntr5hEAvM5iluEBt6YRBMIdw+sRsUmAGs5QXKJsQXJZpuI/PJAVmMEtxAWd1yO+sDmGN4Ff2+5u/qoTKSUmonMQaQWKm7AI207jWZprA2mJcK7uA1TgmWI1jiEfmvltIV1/FsaKPv3C8Ro6a33mZKbtATcmoUFMyiljs330ZmzbswcMHHdBnNSGe37W1PMyPjHxBkf7+LzwzZRewFH0WLEWfEYudPwfsVRdi+5ZsxPObN2qiPLXxPDNlF6gqGBKqCoZAWIsH4SwfgF7TFh2iUV8Pcw0Vg2HwmNfIUUMtPfSu5DBTdgFz3oDWnPcRp4r78dAexBNnMPx55NB7FB58CXLEG19/GCvn5KiJ9TAjwg/I34SmQ/2qipwPUrO5D48dvVE0GvtQkfMhCktBBLHXqIn1MINZzFT0LCjT9fkbSnvxyC5GUZMfRJmu76+gJtbDDGYpfhKWZPemlmT3SJ5yETcsImyHRRQf7JEFaumhlxnMSugvuTCr21CY1Y0kYUhJZuVnvjPkZ75FYniX3PCVlXfgjSE347WUm/EaMiHRs6YvFjmaV6k5moBfnx6Q9OkB/AESNdT+szccXVqXSpfWpdWldQlx4DVVyvpSuH4ASY3r3rKY1RkAAAAASUVORK5CYII=';

const MENU_LABELS = Object.freeze({
  hide: '隐藏桌宠',
  show: '显示桌宠',
  alwaysOnTop: '窗口置顶',
  studyMode: '学习监督模式',
  clickThrough: '鼠标穿透模式',
  dnd: '🌙 免打扰模式',
  settings: '基础设置',
  quit: '安全退出',
});

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(err) {
  if (err && typeof err.message === 'string' && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return 'unknown-error';
}

/**
 * @param {{app?: object, settingsStore?: object, windowManager?: object, petControls?: object, openSettings?: Function, electron?: object}} options
 */
function createTrayManager(options) {
  const opts = isPlainObject(options) ? options : {};
  const app = opts.app || null;
  const settingsStore = opts.settingsStore || {};
  const petControls = opts.petControls || {};
  const openSettings = typeof opts.openSettings === 'function' ? opts.openSettings : null;
  const dndManager = opts.dndManager && typeof opts.dndManager.getState === 'function' ? opts.dndManager : null;
  const enableClickThroughToggle = opts.enableClickThroughToggle === true;

  let injectedElectron = isPlainObject(opts.electron) || (opts.electron && typeof opts.electron === 'object') ? opts.electron : null;
  let tray = null;
  let menu = null;
  let currentTemplate = [];

  /** 延迟取 electron（注入优先；否则函数内加载，纯 Node 下返回 null 不抛）。 */
  function resolveElectron() {
    if (injectedElectron) return injectedElectron;
    try {
      // eslint-disable-next-line global-require
      const electron = require('electron');
      if (electron && typeof electron === 'object' && typeof electron.Tray === 'function') {
        injectedElectron = electron;
        return electron;
      }
    } catch (err) {
      // 纯 Node 单测环境：无 Electron
    }
    return null;
  }

  /** 读取当前状态（petControls 优先，缺失时回退 settingsStore / 默认值）。 */
  function readState() {
    const fallback = { alwaysOnTop: true, studyMode: false, visible: true, currentState: 'idle' };
    if (typeof petControls.getState === 'function') {
      try {
        const s = petControls.getState();
        if (isPlainObject(s)) {
          return {
            alwaysOnTop: typeof s.alwaysOnTop === 'boolean' ? s.alwaysOnTop : fallback.alwaysOnTop,
            studyMode: typeof s.studyMode === 'boolean' ? s.studyMode : fallback.studyMode,
            visible: typeof s.visible === 'boolean' ? s.visible : fallback.visible,
            currentState: typeof s.currentState === 'string' && s.currentState ? s.currentState : fallback.currentState,
          };
        }
      } catch (err) {
        // 回退
      }
    }
    let alwaysOnTop = fallback.alwaysOnTop;
    let studyMode = fallback.studyMode;
    try {
      if (typeof settingsStore.getUserSettings === 'function') {
        const u = settingsStore.getUserSettings();
        if (isPlainObject(u)) {
          if (typeof u.alwaysOnTop === 'boolean') alwaysOnTop = u.alwaysOnTop;
          if (typeof u.studyMode === 'boolean') studyMode = u.studyMode;
        }
      } else if (typeof settingsStore.getSettings === 'function') {
        const s = settingsStore.getSettings();
        if (isPlainObject(s) && isPlainObject(s.window) && typeof s.window.alwaysOnTop === 'boolean') {
          alwaysOnTop = s.window.alwaysOnTop;
        }
      }
    } catch (err) {
      // 使用默认值
    }
    return { alwaysOnTop, studyMode, visible: true, currentState: 'idle' };
  }

  function safePetCall(method, arg) {
    if (typeof petControls[method] !== 'function') return undefined;
    try {
      return petControls[method](arg);
    } catch (err) {
      console.warn(`[Hakimi] 托盘操作 ${method} 失败：${errorMessage(err)}`);
      return undefined;
    }
  }

  /** 构建当前右键菜单模板（每次刷新都重新读取状态，保证 label / checked 实时）。 */
  function buildMenuTemplate() {
    const state = readState();

    const toggleItem = {
      label: state.visible ? MENU_LABELS.hide : MENU_LABELS.show,
      type: 'normal',
      checked: false,
      click: () => {
        if (!state.visible && dndManager && typeof dndManager.isActive === 'function' && dndManager.isActive()) {
          // 免打扰隐身期间用户主动点「显示桌宠」：同步结束免打扰并回放积压提醒，避免半隐身状态穿帮
          try {
            if (typeof dndManager.stopDnd === 'function') dndManager.stopDnd();
          } catch (err) {
            console.warn(`[Hakimi] 显示桌宠时结束免打扰失败：${errorMessage(err)}`);
          }
        }
        safePetCall('toggleVisibility');
        refresh();
      },
    };

    const alwaysOnTopItem = {
      label: MENU_LABELS.alwaysOnTop,
      type: 'checkbox',
      checked: !!state.alwaysOnTop,
      click: (menuItem) => {
        const next = !!(menuItem && menuItem.checked);
        safePetCall('setAlwaysOnTop', next);
        refresh();
      },
    };

    const studyModeItem = {
      label: MENU_LABELS.studyMode,
      type: 'checkbox',
      checked: !!state.studyMode,
      click: (menuItem) => {
        const next = !!(menuItem && menuItem.checked);
        safePetCall('setStudyMode', next);
        refresh();
      },
    };

    const clickThroughChecked =
      typeof petControls.isClickThrough === 'function' ? !!petControls.isClickThrough() : false;
    const clickThroughItem = enableClickThroughToggle
      ? {
          label: MENU_LABELS.clickThrough,
          type: 'checkbox',
          checked: clickThroughChecked,
          click: (menuItem) => {
            const next = !!(menuItem && menuItem.checked);
            safePetCall('setClickThrough', next);
            refresh();
          },
        }
      : null;

    const dndItem = buildDndItem();

    const settingsItem = {
      label: MENU_LABELS.settings,
      type: 'normal',
      checked: false,
      click: () => {
        if (openSettings) {
          try {
            openSettings();
          } catch (err) {
            console.warn(`[Hakimi] 打开基础设置失败：${errorMessage(err)}`);
          }
        }
        refresh();
      },
    };

    const quitItem = {
      label: MENU_LABELS.quit,
      type: 'normal',
      checked: false,
      click: () => {
        let result = undefined;
        try {
          result = typeof petControls.quit === 'function' ? petControls.quit() : undefined;
        } catch (err) {
          console.warn(`[Hakimi] 托盘退出失败：${errorMessage(err)}`);
          result = { ok: false };
        }
        if (result && result.ok === false) {
          // petControls.quit 不可用时兜底退出（正常路径不会走到这里）
          try {
            if (app && typeof app.quit === 'function') app.quit();
          } catch (err) {
            // ignore
          }
        }
      },
    };

    const items = [toggleItem, alwaysOnTopItem, studyModeItem];
    if (clickThroughItem) items.push(clickThroughItem);
    items.push(dndItem, settingsItem, quitItem);
    return items;
  }

  /** 构建「🌙 免打扰模式」子菜单：未开启时列出 0.5/1/2/4 小时，开启中显示提前结束与剩余分钟。 */
  function buildDndItem() {
    let dndState = null;
    if (dndManager) {
      try {
        dndState = dndManager.getState();
      } catch (err) {
        dndState = null;
      }
    }
    const active = !!(dndState && dndState.active);
    let submenu;
    if (active) {
      const remaining =
        Number(dndState.remainingMinutes) > 0
          ? Math.ceil(Number(dndState.remainingMinutes))
          : Math.max(1, Math.ceil((Number(dndState.remainingMs) || 0) / 60000));
      submenu = [
        {
          label: `提前结束免打扰（剩余 ${remaining} 分钟）`,
          type: 'normal',
          click: () => {
            try {
              if (dndManager && typeof dndManager.stopDnd === 'function') dndManager.stopDnd();
            } catch (err) {
              console.warn(`[Hakimi] 托盘提前结束免打扰失败：${errorMessage(err)}`);
            }
            refresh();
          },
        },
      ];
    } else {
      const quickHours = Array.isArray(dndState && dndState.quickHours) && dndState.quickHours.length
        ? dndState.quickHours
        : [0.5, 1, 2, 4];
      submenu = quickHours.map((hours) => ({
        label: `${hours} 小时`,
        type: 'normal',
        click: () => {
          try {
            if (dndManager && typeof dndManager.startDnd === 'function') dndManager.startDnd(hours);
          } catch (err) {
            console.warn(`[Hakimi] 托盘开启免打扰失败：${errorMessage(err)}`);
          }
          refresh();
        },
      }));
    }
    return {
      label: MENU_LABELS.dnd,
      type: 'normal',
      checked: false,
      submenu,
      click: () => {
        refresh();
      },
    };
  }

  /** 重新构建模板并应用到托盘（托盘不存在时仅更新模板，便于单测/自检）。 */
  function refresh() {
    currentTemplate = buildMenuTemplate();
    if (!tray) return currentTemplate;
    const electron = resolveElectron();
    const Menu = electron && electron.Menu;
    try {
      if (Menu && typeof Menu.buildFromTemplate === 'function') {
        menu = Menu.buildFromTemplate(currentTemplate);
        tray.setContextMenu(menu);
      }
    } catch (err) {
      console.warn(`[Hakimi] 刷新托盘菜单失败：${errorMessage(err)}`);
    }
    return currentTemplate;
  }

  /** 获取托盘图标：文件 → dataURL 兜底 → createEmpty。 */
  function loadTrayIcon(nativeImage) {
    if (!nativeImage) return null;
    const iconPath = path.join(__dirname, TRAY_ICON_RELATIVE);
    try {
      if (typeof nativeImage.createFromPath === 'function') {
        const img = nativeImage.createFromPath(iconPath);
        if (img && !(typeof img.isEmpty === 'function' && img.isEmpty())) return img;
      }
    } catch (err) {
      console.warn(`[Hakimi] 读取托盘图标文件失败：${errorMessage(err)}`);
    }
    try {
      if (typeof nativeImage.createFromDataURL === 'function') {
        const img = nativeImage.createFromDataURL(FALLBACK_ICON_DATA_URL);
        if (img && !(typeof img.isEmpty === 'function' && img.isEmpty())) return img;
      }
    } catch (err) {
      console.warn(`[Hakimi] 解析内嵌托盘图标失败：${errorMessage(err)}`);
    }
    try {
      if (typeof nativeImage.createEmpty === 'function') return nativeImage.createEmpty();
    } catch (err) {
      // ignore
    }
    return null;
  }

  /** 创建托盘（幂等）。失败只告警并返回 false，绝不抛出。 */
  function create() {
    if (tray) return true;
    const electron = resolveElectron();
    if (!electron || typeof electron.Tray !== 'function') {
      console.warn('[Hakimi] 系统托盘不可用（缺少 Tray），已跳过托盘创建');
      return false;
    }
    try {
      const icon = loadTrayIcon(electron.nativeImage);
      let instance;
      if (icon) {
        instance = new electron.Tray(icon);
      } else {
        // 无可用图标也继续（Electron 可能抛错，由外层捕获）
        instance = new electron.Tray(FALLBACK_ICON_DATA_URL);
      }
      tray = instance;
    } catch (err) {
      tray = null;
      console.warn(`[Hakimi] 创建系统托盘失败：${errorMessage(err)}`);
      return false;
    }

    try {
      if (typeof tray.setToolTip === 'function') tray.setToolTip(TRAY_TOOLTIP);
    } catch (err) {
      console.warn(`[Hakimi] 设置托盘提示失败：${errorMessage(err)}`);
    }

    refresh();

    try {
      if (typeof tray.on === 'function') {
        let lastHoverRefreshAt = 0;
        const isDndActiveNow = () => {
          try {
            return !!(dndManager && typeof dndManager.isActive === 'function' && dndManager.isActive());
          } catch (err) {
            return false;
          }
        };
        const activate = () => {
          // 免打扰生效期间左键点托盘不偷拉出桌宠主窗，保持免打扰隐身契约一致
          if (!isDndActiveNow()) {
            safePetCall('bringToFront');
          }
          refresh();
        };
        const refreshIfDndCountdown = () => {
          if (!isDndActiveNow()) return;
          const now = Date.now();
          if (now - lastHoverRefreshAt >= 15000) {
            lastHoverRefreshAt = now;
            refresh();
          }
        };
        tray.on('click', activate);
        tray.on('double-click', activate);
        tray.on('right-click', refreshIfDndCountdown);
        tray.on('mouse-move', refreshIfDndCountdown);
      }
    } catch (err) {
      console.warn(`[Hakimi] 绑定托盘点击事件失败：${errorMessage(err)}`);
    }

    return true;
  }

  /** 销毁托盘（幂等，异常吞掉）。 */
  function destroy() {
    if (!tray) return;
    const instance = tray;
    tray = null;
    menu = null;
    try {
      if (typeof instance.destroy === 'function') instance.destroy();
    } catch (err) {
      // ignore
    }
  }

  function getTray() {
    return tray;
  }

  function getMenuTemplate() {
    if (currentTemplate.length === 0) {
      currentTemplate = buildMenuTemplate();
    }
    return currentTemplate.slice();
  }

  function getDebugInfo() {
    const template = getMenuTemplate();
    const labels = template.map((item) => item.label);
    const topItem = template.find((item) => item && item.type === 'checkbox' && item.label === MENU_LABELS.alwaysOnTop);
    const studyItem = template.find((item) => item && item.type === 'checkbox' && item.label === MENU_LABELS.studyMode);
    return {
      exists: !!tray,
      tooltip: TRAY_TOOLTIP,
      labels,
      checked: {
        alwaysOnTop: !!(topItem && topItem.checked),
        studyMode: !!(studyItem && studyItem.checked),
      },
    };
  }

  return {
    TRAY_TOOLTIP,
    create,
    refresh,
    destroy,
    getTray,
    getMenuTemplate,
    getDebugInfo,
  };
}

module.exports = {
  createTrayManager,
  TRAY_TOOLTIP,
  MENU_LABELS,
  FALLBACK_ICON_DATA_URL,
};
