/* Hakimi 桌宠 · 对话窗顶部折叠式《今日学习打卡小清单》组件（Task 3.3）
 * - 默认折叠（<details> 无 open 属性），有任务时显示一行精简进度；
 * - 展开后可逐项勾选完成 / 推迟 15 分钟 / 清空今日计划；
 * - 只通过 window.hakimiChat 的 getStudyPlanState / studyPlanAction / onStudyPlanEvent 通信。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HakimiStudyPlanBar = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatClock(ms) {
    var d = new Date(Number(ms) || 0);
    if (isNaN(d.getTime())) return '--:--';
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function countOf(state) {
    var tasks = state && Array.isArray(state.tasks) ? state.tasks : [];
    var done = 0;
    for (var i = 0; i < tasks.length; i += 1) {
      if (tasks[i] && tasks[i].status === 'done') done += 1;
    }
    return { total: tasks.length, done: done };
  }

  function formatSummary(state) {
    var c = countOf(state);
    var text = '📚 今日学习 ' + c.done + '/' + c.total;
    var tasks = state && Array.isArray(state.tasks) ? state.tasks : [];
    var next = null;
    var untimed = 0;
    for (var i = 0; i < tasks.length; i += 1) {
      var t = tasks[i];
      if (!t || t.status === 'done') continue;
      if (t.deadlineAt === null || t.deadlineAt === undefined || !isFinite(Number(t.deadlineAt)) || Number(t.deadlineAt) <= 0) {
        untimed += 1;
        continue;
      }
      if (!next || Number(t.deadlineAt) < Number(next.deadlineAt)) next = t;
    }
    if (next) text += ' · 下一项 ' + formatClock(next.deadlineAt);
    else if (untimed > 0) text += ' · 待打卡 ' + untimed + ' 项';
    return text;
  }

  function statusLabel(status) {
    if (status === 'done') return '已完成';
    if (status === 'overdue') return '已超时';
    if (status === 'reminded') return '到点未汇报';
    return '待完成';
  }

  function createStudyPlanBar(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var doc = opts.doc || (typeof document !== 'undefined' ? document : null);
    var bridge = opts.bridge || null;
    var rootEl = doc ? doc.getElementById('study-plan-bar') : null;
    var summaryEl = doc ? doc.getElementById('study-plan-summary') : null;
    var listEl = doc ? doc.getElementById('study-plan-list') : null;
    var clearEl = doc ? doc.getElementById('study-plan-clear-btn') : null;
    var undoEl = doc ? doc.getElementById('study-plan-undo-btn') : null;
    var lastState = { tasks: [], counts: { total: 0, done: 0, pending: 0, reminded: 0, overdue: 0 } };
    var unsubscribe = null;

    function applyState(state) {
      var st = state && typeof state === 'object' ? state : { tasks: [] };
      if (typeof st.ok !== 'boolean') st = Object.assign({ ok: true }, st);
      lastState = st;
      var tasks = Array.isArray(st.tasks) ? st.tasks : [];
      var active = tasks.length > 0;
      if (rootEl) rootEl.hidden = !active;
      if (summaryEl) summaryEl.textContent = active ? formatSummary(st) : '📚 今日学习 0/0';
      if (clearEl) clearEl.hidden = !active;
      if (undoEl) {
        var depth = Number(st.undoDepth) || 0;
        var canUndo = st.canUndo === true || depth > 0;
        undoEl.disabled = !canUndo;
        undoEl.textContent = depth > 0 ? '↩️ 撤销 (' + depth + ')' : '↩️ 撤销';
        undoEl.hidden = !active && depth === 0;
      }
      if (!listEl) return st;
      while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
      if (!active) return st;
      for (var i = 0; i < tasks.length; i += 1) {
        var task = tasks[i] || {};
        var row = doc.createElement('div');
        row.className = 'study-plan-item is-' + (task.status || 'pending');
        row.setAttribute('data-task-id', task.id || '');
        var main = doc.createElement('div');
        main.className = 'study-plan-item-main';
        var title = doc.createElement('span');
        title.className = 'study-plan-item-title';
        title.textContent = (task.status === 'done' ? '✅ ' : '○ ') + (task.title || '学习任务');
        var meta = doc.createElement('span');
        meta.className = 'study-plan-item-time';
        var untimed = task.deadlineAt === null || task.deadlineAt === undefined || !isFinite(Number(task.deadlineAt)) || Number(task.deadlineAt) <= 0;
        meta.textContent = (untimed ? '不设提醒' : '截止 ' + formatClock(task.deadlineAt)) + ' · ' + statusLabel(task.status);
        main.appendChild(title);
        main.appendChild(meta);
        row.appendChild(main);
        if (task.status !== 'done') {
          var btnDone = doc.createElement('button');
          btnDone.type = 'button';
          btnDone.className = 'study-plan-item-btn is-done';
          btnDone.setAttribute('data-plan-action', 'complete');
          btnDone.setAttribute('data-task-id', task.id || '');
          btnDone.textContent = '完成';
          var btnDelay = doc.createElement('button');
          btnDelay.type = 'button';
          btnDelay.className = 'study-plan-item-btn is-delay';
          btnDelay.setAttribute('data-plan-action', 'delay');
          btnDelay.setAttribute('data-task-id', task.id || '');
          btnDelay.textContent = '推迟15分钟';
          row.appendChild(btnDone);
          row.appendChild(btnDelay);
        }
        listEl.appendChild(row);
      }
      return st;
    }

    function refresh() {
      if (!bridge || typeof bridge.getStudyPlanState !== 'function') return Promise.resolve(lastState);
      var req;
      try {
        req = Promise.resolve(bridge.getStudyPlanState());
      } catch (err) {
        req = Promise.resolve(null);
      }
      return req
        .then(function (res) {
          if (res && typeof res === 'object') return applyState(res);
          return lastState;
        })
        .catch(function () {
          return lastState;
        });
    }

    function findActionEl(node, boundary) {
      var cur = node || null;
      var hops = 0;
      while (cur && hops < 8) {
        if (cur.getAttribute && cur.getAttribute('data-plan-action')) return cur;
        if (cur === boundary) break;
        cur = cur.parentNode || null;
        hops += 1;
      }
      return null;
    }

    function handleActionClick(ev) {
      var target = ev && (ev.target || ev.currentTarget);
      if (!rootEl) return Promise.resolve(null);
      var el = findActionEl(target, rootEl);
      if (!el) return Promise.resolve(null);
      var action = el.getAttribute('data-plan-action');
      if (action !== 'complete' && action !== 'delay' && action !== 'clear' && action !== 'undo') {
        return Promise.resolve(null);
      }
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      else if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      var payload = { action: action };
      if (action !== 'clear' && action !== 'undo') {
        payload.id = el.getAttribute('data-task-id') || '';
        if (action === 'delay') payload.minutes = 15;
      }
      if (!bridge || typeof bridge.studyPlanAction !== 'function') return Promise.resolve(null);
      var req;
      try {
        req = Promise.resolve(bridge.studyPlanAction(payload));
      } catch (err) {
        req = Promise.resolve(null);
      }
      return req
        .then(function (res) {
          if (res && res.state && typeof res.state === 'object') return applyState(res.state);
          return refresh();
        })
        .catch(function () {
          return lastState;
        });
    }

    function bind() {
      if (rootEl) {
        rootEl.addEventListener('click', function (ev) {
          handleActionClick(ev);
        }, false);
      }
      if (bridge && typeof bridge.onStudyPlanEvent === 'function' && !unsubscribe) {
        try {
          unsubscribe = bridge.onStudyPlanEvent(function (payload) {
            if (payload && payload.state && typeof payload.state === 'object') {
              applyState(payload.state);
            } else {
              refresh();
            }
          });
        } catch (err) {
          unsubscribe = null;
        }
      }
    }

    function init() {
      bind();
      return refresh();
    }

    function dispose() {
      if (typeof unsubscribe === 'function') {
        try {
          unsubscribe();
        } catch (err) {
          /* ignore */
        }
      }
      unsubscribe = null;
    }

    return {
      init: init,
      refresh: refresh,
      applyState: applyState,
      handleActionClick: handleActionClick,
      dispose: dispose,
      formatSummary: formatSummary,
      getState: function () {
        return lastState;
      },
    };
  }

  return {
    createStudyPlanBar: createStudyPlanBar,
    formatSummary: formatSummary,
    formatClock: formatClock,
    statusLabel: statusLabel,
  };
});
