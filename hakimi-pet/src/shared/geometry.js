/* Hakimi 桌宠 · 窗口坐标与多屏几何纯函数（UMD） */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HakimiShared = root.HakimiShared || {};
    root.HakimiShared.geometry = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function isFiniteNumber(n) {
    return typeof n === 'number' && isFinite(n);
  }

  function normalizeRect(rect) {
    if (!rect || typeof rect !== 'object') return null;
    var x = Number(rect.x);
    var y = Number(rect.y);
    var width = Number(rect.width);
    var height = Number(rect.height);
    if (![x, y, width, height].every(isFiniteNumber)) return null;
    if (width <= 0 || height <= 0) return null;
    return { x: x, y: y, width: width, height: height };
  }

  function normalizePoint(point) {
    if (!point || typeof point !== 'object') return null;
    var x = Number(point.x);
    var y = Number(point.y);
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return null;
    return { x: x, y: y };
  }

  function normalizeDisplays(displays) {
    if (!Array.isArray(displays)) return [];
    var out = [];
    for (var i = 0; i < displays.length; i++) {
      var d = displays[i];
      if (!d || typeof d !== 'object') continue;
      var workArea = normalizeRect(d.workArea);
      var bounds = normalizeRect(d.bounds) || workArea;
      if (!workArea || !bounds) continue;
      out.push({
        id: d.id === undefined ? null : d.id,
        bounds: bounds,
        workArea: workArea,
        primary: d.primary === true,
      });
    }
    return out;
  }

  function rectIntersectionArea(a, b) {
    var ra = normalizeRect(a);
    var rb = normalizeRect(b);
    if (!ra || !rb) return 0;
    var left = Math.max(ra.x, rb.x);
    var right = Math.min(ra.x + ra.width, rb.x + rb.width);
    var top = Math.max(ra.y, rb.y);
    var bottom = Math.min(ra.y + ra.height, rb.y + rb.height);
    if (right <= left || bottom <= top) return 0;
    return (right - left) * (bottom - top);
  }

  function rectDistance(a, b) {
    var ra = normalizeRect(a);
    var rb = normalizeRect(b);
    if (!ra || !rb) return Infinity;
    var dx = 0;
    var dy = 0;
    if (ra.x + ra.width < rb.x) dx = rb.x - (ra.x + ra.width);
    else if (rb.x + rb.width < ra.x) dx = ra.x - (rb.x + rb.width);
    if (ra.y + ra.height < rb.y) dy = rb.y - (ra.y + ra.height);
    else if (rb.y + rb.height < ra.y) dy = ra.y - (rb.y + rb.height);
    return Math.sqrt(dx * dx + dy * dy);
  }

  function pointInRect(point, rect) {
    var p = normalizePoint(point);
    var r = normalizeRect(rect);
    if (!p || !r) return false;
    return p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
  }

  function centerOfRect(rect) {
    var r = normalizeRect(rect);
    if (!r) return { x: 0, y: 0 };
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }

  function chooseDisplayForRect(rect, displays) {
    var list = normalizeDisplays(displays);
    var r = normalizeRect(rect);
    if (!list.length) return null;
    if (!r) return list[0];
    var best = null;
    var bestArea = 0;
    var bestDist = Infinity;
    for (var i = 0; i < list.length; i++) {
      var d = list[i];
      var area = rectIntersectionArea(r, d.workArea);
      var dist = rectDistance(r, d.workArea);
      if (area > bestArea || (area === bestArea && area > 0 && dist < bestDist)) {
        best = d;
        bestArea = area;
        bestDist = dist;
      }
    }
    if (best && bestArea > 0) return best;
    // 与任何屏幕都不相交：选择距离窗口最近的屏幕
    var center = centerOfRect(r);
    var nearest = list[0];
    var nearestDist = Infinity;
    for (var j = 0; j < list.length; j++) {
      var dj = rectDistance(r, list[j].workArea);
      var cj = centerOfRect(list[j].workArea);
      var cdist = Math.sqrt(
        (center.x - cj.x) * (center.x - cj.x) + (center.y - cj.y) * (center.y - cj.y)
      );
      var score = dj * 100000 + cdist;
      if (score < nearestDist) {
        nearestDist = score;
        nearest = list[j];
      }
    }
    return nearest;
  }

  function chooseDisplayForPoint(point, displays) {
    var list = normalizeDisplays(displays);
    var p = normalizePoint(point);
    if (!list.length) return null;
    if (!p) return list[0];
    var i;
    for (i = 0; i < list.length; i++) {
      if (pointInRect(p, list[i].workArea)) return list[i];
    }
    for (i = 0; i < list.length; i++) {
      if (pointInRect(p, list[i].bounds)) return list[i];
    }
    var nearest = list[0];
    var nearestDist = Infinity;
    for (i = 0; i < list.length; i++) {
      var wa = list[i].workArea;
      var dx = 0;
      var dy = 0;
      if (p.x < wa.x) dx = wa.x - p.x;
      else if (p.x > wa.x + wa.width) dx = p.x - (wa.x + wa.width);
      if (p.y < wa.y) dy = wa.y - p.y;
      else if (p.y > wa.y + wa.height) dy = p.y - (wa.y + wa.height);
      var dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = list[i];
      }
    }
    return nearest;
  }

  function clampRectIntoWorkArea(rect, workArea) {
    var r = normalizeRect(rect);
    var wa = normalizeRect(workArea);
    if (!r || !wa) {
      var fallback = normalizeRect(rect) || { x: 0, y: 0, width: 0, height: 0 };
      return { x: Math.round(fallback.x), y: Math.round(fallback.y) };
    }
    var maxX = wa.x + wa.width - r.width;
    var maxY = wa.y + wa.height - r.height;
    var x = r.width >= wa.width ? wa.x : Math.min(Math.max(r.x, wa.x), maxX);
    var y = r.height >= wa.height ? wa.y : Math.min(Math.max(r.y, wa.y), maxY);
    return { x: Math.round(x), y: Math.round(y) };
  }

  function normalizeSize(size) {
    if (!size || typeof size !== 'object') return null;
    var width = Number(size.width);
    var height = Number(size.height);
    if (!isFiniteNumber(width) || !isFiniteNumber(height) || width <= 0 || height <= 0) return null;
    return { width: width, height: height };
  }

  /**
   * 恢复上次窗口位置：整窗夹紧进最相关显示器的工作区；若与任何屏幕都不相交，自动回正。
   */
  function ensureWindowVisible(pos, size, displays) {
    var p = normalizePoint(pos) || { x: 0, y: 0 };
    var s = normalizeSize(size);
    var list = normalizeDisplays(displays);
    if (!list.length) {
      return { x: Math.round(p.x), y: Math.round(p.y), displayId: null, clamped: false };
    }
    if (!s) {
      var d0 = chooseDisplayForPoint(p, list);
      var wa0 = d0.workArea;
      var c0 = { x: Math.min(Math.max(p.x, wa0.x), wa0.x + wa0.width), y: Math.min(Math.max(p.y, wa0.y), wa0.y + wa0.height) };
      return {
        x: Math.round(c0.x),
        y: Math.round(c0.y),
        displayId: d0.id,
        clamped: Math.round(c0.x) !== Math.round(p.x) || Math.round(c0.y) !== Math.round(p.y),
      };
    }
    var rect = { x: p.x, y: p.y, width: s.width, height: s.height };
    var display = chooseDisplayForRect(rect, list);
    var clamped = clampRectIntoWorkArea(rect, display.workArea);
    return {
      x: clamped.x,
      y: clamped.y,
      displayId: display.id,
      clamped: clamped.x !== Math.round(p.x) || clamped.y !== Math.round(p.y),
    };
  }

  function defaultWindowPosition(size, displays, margin) {
    var s = normalizeSize(size) || { width: 320, height: 380 };
    var m = isFiniteNumber(margin) ? Math.max(0, margin) : 24;
    var list = normalizeDisplays(displays);
    if (!list.length) return { x: 0, y: 0, displayId: null };
    var primary = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].primary) {
        primary = list[i];
        break;
      }
    }
    if (!primary) primary = list[0];
    var wa = primary.workArea;
    var desired = {
      x: wa.x + wa.width - s.width - m,
      y: wa.y + wa.height - s.height - m,
      width: s.width,
      height: s.height,
    };
    var clamped = clampRectIntoWorkArea(desired, wa);
    return { x: clamped.x, y: clamped.y, displayId: primary.id };
  }

  /**
   * 拖拽时：把窗口夹紧在光标所在显示器的工作区内。
   */
  function clampWindowToDisplayAtPoint(pos, size, displays, point) {
    var p = normalizePoint(pos) || { x: 0, y: 0 };
    var s = normalizeSize(size);
    var list = normalizeDisplays(displays);
    if (!list.length) {
      return { x: Math.round(p.x), y: Math.round(p.y), displayId: null, clamped: false };
    }
    var display = chooseDisplayForPoint(point || p, list);
    var wa = display.workArea;
    var rect = s ? { x: p.x, y: p.y, width: s.width, height: s.height } : { x: p.x, y: p.y, width: 0, height: 0 };
    var clamped;
    if (s) {
      clamped = clampRectIntoWorkArea(rect, wa);
    } else {
      clamped = {
        x: Math.round(Math.min(Math.max(p.x, wa.x), wa.x + wa.width)),
        y: Math.round(Math.min(Math.max(p.y, wa.y), wa.y + wa.height)),
      };
    }
    return {
      x: clamped.x,
      y: clamped.y,
      displayId: display.id,
      clamped: clamped.x !== Math.round(p.x) || clamped.y !== Math.round(p.y),
    };
  }

  return {
    rectIntersectionArea: rectIntersectionArea,
    rectDistance: rectDistance,
    pointInRect: pointInRect,
    normalizeDisplays: normalizeDisplays,
    chooseDisplayForRect: chooseDisplayForRect,
    chooseDisplayForPoint: chooseDisplayForPoint,
    clampRectIntoWorkArea: clampRectIntoWorkArea,
    ensureWindowVisible: ensureWindowVisible,
    defaultWindowPosition: defaultWindowPosition,
    clampWindowToDisplayAtPoint: clampWindowToDisplayAtPoint,
  };
});
