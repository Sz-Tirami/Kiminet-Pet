/* Hakimi 桌宠 · 皮肤文件名解析（UMD） */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HakimiShared = root.HakimiShared || {};
    root.HakimiShared.skinResolver = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var PET_STATES = ['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind'];
  var SKIN_EXTENSIONS = Object.freeze(['png', 'gif']);
  var MIME_BY_EXT = Object.freeze({ png: 'image/png', gif: 'image/gif' });
  var MAX_SKIN_BYTES = 25 * 1024 * 1024;

  function extOf(filename) {
    if (typeof filename !== 'string') return '';
    var clean = filename.split(/[?#]/)[0];
    var idx = clean.lastIndexOf('.');
    if (idx <= 0 || idx === clean.length - 1) return '';
    return clean.slice(idx + 1).toLowerCase();
  }

  function baseNameOf(entry) {
    if (typeof entry !== 'string') return '';
    var parts = entry.split(/[\\/]/);
    return parts[parts.length - 1] || '';
  }

  function isImageFile(name) {
    var ext = extOf(name);
    return ext === 'png' || ext === 'gif';
  }

  /**
   * 将目录文件名解析为 6 态皮肤映射。
   * 规则：大小写不敏感；同名 png 优先于 gif；忽略隐藏文件与无关文件；重复仅取首个。
   */
  function resolveSkinEntries(entries) {
    var list = Array.isArray(entries) ? entries : [];
    var available = Object.create(null);
    var i;
    for (i = 0; i < list.length; i++) {
      var base = baseNameOf(list[i]);
      if (!base) continue;
      if (base.charAt(0) === '.' || base.charAt(0) === '~') continue;
      var lower = base.toLowerCase();
      if (!(lower in available)) available[lower] = base;
    }

    var skins = {};
    var chosenLower = Object.create(null);
    var overridden = [];
    var ignored = [];

    for (i = 0; i < PET_STATES.length; i++) {
      var state = PET_STATES[i];
      var picked = null;
      for (var j = 0; j < SKIN_EXTENSIONS.length; j++) {
        var ext = SKIN_EXTENSIONS[j];
        var lowerName = state + '.' + ext;
        if (lowerName in available) {
          if (!picked) {
            picked = {
              state: state,
              filename: available[lowerName],
              ext: ext,
              mime: MIME_BY_EXT[ext],
            };
            chosenLower[lowerName] = true;
          } else {
            overridden.push(available[lowerName]);
            chosenLower[lowerName] = true;
          }
        }
      }
      skins[state] = picked;
    }

    for (i = 0; i < list.length; i++) {
      var rawBase = baseNameOf(list[i]);
      if (!rawBase) continue;
      var lowerBase = rawBase.toLowerCase();
      if (!isImageFile(rawBase)) continue;
      if (chosenLower[lowerBase]) continue;
      if (Object.prototype.hasOwnProperty.call(available, lowerBase)) {
        // 仅保留未匹配到的图片文件一次
        if (ignored.indexOf(rawBase) === -1) ignored.push(rawBase);
      }
    }

    return { skins: skins, ignored: ignored, overridden: overridden };
  }

  return {
    PET_STATES: PET_STATES,
    SKIN_EXTENSIONS: SKIN_EXTENSIONS,
    MIME_BY_EXT: MIME_BY_EXT,
    MAX_SKIN_BYTES: MAX_SKIN_BYTES,
    extOf: extOf,
    baseNameOf: baseNameOf,
    isImageFile: isImageFile,
    resolveSkinEntries: resolveSkinEntries,
  };
});
