/*
 * Hakimi 桌宠 · 内置 6 态矢量美术（原创 Q 版娘化 Gemini 星猫）
 * ------------------------------------------------------------------
 * 契约：window.HakimiArt = { STATES, render(state) }
 *   render(state) 对非法 state 归一化到 'idle'，返回完整 <svg class="pet-svg" viewBox="0 0 320 380"> 字符串。
 * 说明：
 *   - 纯字符串拼接，不依赖任何外部资源 / 字体 / 图片 / foreignObject / 内联 script。
 *   - 角色主体（头发、身体、服饰、尾巴、猫耳、手持道具）全部在 <g data-hit="body"> 内；
 *     星屑、气泡、爱心、怒气符号、音符、虚线、阴影等装饰位于 data-hit 之外（可穿透）。
 *   - 动效全部写在 art.css，按 #pet-root[data-state="..."] 限定。
 *   - 角色设定：蓝紫星空长卷发（侧丸子）、猫耳、异色瞳（粉/金）、四角星发饰+垂星链、
 *     深蓝星空礼服 + 白色袖口/裙边 + 紫色飘带与星饰、猫尾、双子星（胸针/双星点缀）。
 *     明确不穿女仆装（无围裙、无蕾丝发箍、无女仆头饰）。
 */
(function (global) {
  'use strict';

  var STATES = Object.freeze(['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind']);
  var STATE_LABELS = {
    idle: '待机',
    chatting: '思考回话',
    focus: '监督专注',
    praise: '开心夸夸',
    hiss: '炸毛哈气',
    remind: '闹钟提醒'
  };
  var ART_VERSION = '1.1.0';
  var seq = 0;

  /* ------------------------------------------------------------------ *
   * 基础工具
   * ------------------------------------------------------------------ */

  function normalizeState(state) {
    return typeof state === 'string' && STATES.indexOf(state) !== -1 ? state : 'idle';
  }

  function r(n) {
    return Math.round(n * 100) / 100;
  }

  // 四角星（内凹曲线边，中心在 0,0）
  function star4(R) {
    var k = R * 0.16;
    return (
      'M 0 ' + r(-R) +
      ' Q ' + r(k) + ' ' + r(-k) + ' ' + r(R) + ' 0' +
      ' Q ' + r(k) + ' ' + r(k) + ' 0 ' + r(R) +
      ' Q ' + r(-k) + ' ' + r(k) + ' ' + r(-R) + ' 0' +
      ' Q ' + r(-k) + ' ' + r(-k) + ' 0 ' + r(-R) + ' Z'
    );
  }

  function sparkleShape(cx, cy, R, fill, o) {
    o = o || {};
    var attrs = '';
    if (o.stroke) attrs += ' stroke="' + o.stroke + '" stroke-width="' + (o.strokeWidth || 1.5) + '" stroke-linejoin="round"';
    if (o.opacity != null) attrs += ' opacity="' + o.opacity + '"';
    if (o.rot) attrs += ' transform="translate(' + cx + ' ' + cy + ') rotate(' + o.rot + ')"';
    else attrs += ' transform="translate(' + cx + ' ' + cy + ')"';
    return '<path d="' + star4(R) + '"' + attrs + ' fill="' + fill + '"/>';
  }

  function heartPath() {
    return 'M 0 6.4 C -2.2 4.2 -9 0.8 -9 -4.4 C -9 -8.4 -4.8 -10.4 -1.8 -9 Q 0 -8.2 0 -6.2 Q 0 -8.2 1.8 -9 C 4.8 -10.4 9 -8.4 9 -4.4 C 9 0.8 2.2 4.2 0 6.4 Z';
  }

  // 裙边扇贝波浪：从 (x0,y) 到 (x1,y)，n 个向下鼓包
  function scallops(x0, x1, y, n, amp) {
    var d = '';
    var step = (x1 - x0) / n;
    for (var i = 0; i < n; i++) {
      var xa = x0 + step * i;
      d += ' Q ' + r(xa + step / 2) + ' ' + r(y + amp) + ' ' + r(xa + step) + ' ' + r(y);
    }
    return d;
  }

  // 圆头描边“管状”肢体：先画深色粗描边，再画填充
  function tube(d, w, color, outline, outlineW) {
    outline = outline || '#2b2462';
    outlineW = outlineW == null ? 2.2 : outlineW;
    return (
      '<path d="' + d + '" fill="none" stroke="' + outline + '" stroke-width="' + r(w + outlineW * 2) + '" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="' + r(w) + '" stroke-linecap="round" stroke-linejoin="round"/>'
    );
  }

  /* ------------------------------------------------------------------ *
   * 渐变 / defs
   * ------------------------------------------------------------------ */

  function defs(uid) {
    return (
      '<defs>' +
      '<linearGradient id="' + uid + 'hairBack" gradientUnits="userSpaceOnUse" x1="160" y1="40" x2="160" y2="340">' +
        '<stop offset="0" stop-color="#5559dc"/><stop offset=".32" stop-color="#6f68f0"/>' +
        '<stop offset=".62" stop-color="#9a74f5"/><stop offset=".84" stop-color="#c88fff"/><stop offset="1" stop-color="#ecbcff"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'hairFront" gradientUnits="userSpaceOnUse" x1="160" y1="50" x2="160" y2="320">' +
        '<stop offset="0" stop-color="#7d80f8"/><stop offset=".38" stop-color="#8c7efa"/>' +
        '<stop offset=".7" stop-color="#b78cfb"/><stop offset="1" stop-color="#ecb8ff"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'skin" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0" stop-color="#fff1ea"/><stop offset="1" stop-color="#ffe2da"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'earInner" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0" stop-color="#ffc4db"/><stop offset="1" stop-color="#ff8fb8"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'eyePink" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0" stop-color="#9c2670"/><stop offset=".36" stop-color="#e04c9c"/>' +
        '<stop offset=".72" stop-color="#ff8fc9"/><stop offset="1" stop-color="#ffd4ee"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'eyeGold" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0" stop-color="#9a5410"/><stop offset=".36" stop-color="#de8822"/>' +
        '<stop offset=".72" stop-color="#f8bd45"/><stop offset="1" stop-color="#ffedb0"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'white" x1="0" y1="0" x2=".3" y2="1">' +
        '<stop offset="0" stop-color="#ffffff"/><stop offset=".55" stop-color="#f4efff"/><stop offset="1" stop-color="#d6caf7"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'bodice" gradientUnits="userSpaceOnUse" x1="160" y1="220" x2="160" y2="272">' +
        '<stop offset="0" stop-color="#3a3696"/><stop offset=".45" stop-color="#262271"/><stop offset="1" stop-color="#191650"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'skirt" gradientUnits="userSpaceOnUse" x1="160" y1="262" x2="160" y2="332">' +
        '<stop offset="0" stop-color="#332f8a"/><stop offset=".42" stop-color="#262276"/><stop offset="1" stop-color="#1a1758"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'skirtPurple" gradientUnits="userSpaceOnUse" x1="160" y1="262" x2="160" y2="330">' +
        '<stop offset="0" stop-color="#a47bf5"/><stop offset=".45" stop-color="#7a4fe4"/><stop offset="1" stop-color="#4a2cae"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'ribbon" x1="0" y1="0" x2=".4" y2="1">' +
        '<stop offset="0" stop-color="#e6bdff"/><stop offset=".42" stop-color="#b483ff"/><stop offset="1" stop-color="#7a48dc"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'gold" x1="0" y1="0" x2=".3" y2="1">' +
        '<stop offset="0" stop-color="#fff5c2"/><stop offset=".5" stop-color="#ffd166"/><stop offset="1" stop-color="#e59a2c"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'ice" x1="0" y1="0" x2=".6" y2="1">' +
        '<stop offset="0" stop-color="#f2ffff"/><stop offset=".4" stop-color="#9fe8ff"/>' +
        '<stop offset=".74" stop-color="#8f9bff"/><stop offset="1" stop-color="#d9a4ff"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'pinkStar" x1="0" y1="0" x2=".4" y2="1">' +
        '<stop offset="0" stop-color="#fff2fa"/><stop offset=".45" stop-color="#ffb3de"/><stop offset="1" stop-color="#e862ab"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'tail" gradientUnits="userSpaceOnUse" x1="214" y1="304" x2="288" y2="222">' +
        '<stop offset="0" stop-color="#5f63e8"/><stop offset=".45" stop-color="#8c6ff4"/>' +
        '<stop offset=".78" stop-color="#c48fff"/><stop offset="1" stop-color="#f2bcff"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + 'tailWarn" gradientUnits="userSpaceOnUse" x1="214" y1="304" x2="288" y2="222">' +
        '<stop offset="0" stop-color="#ff7db6"/><stop offset=".5" stop-color="#d46ff0"/><stop offset="1" stop-color="#9c66f5"/>' +
      '</linearGradient>' +
      '<radialGradient id="' + uid + 'blush" cx=".5" cy=".5" r=".5">' +
        '<stop offset="0" stop-color="#ff8fae" stop-opacity=".82"/><stop offset=".55" stop-color="#ff9bb6" stop-opacity=".42"/>' +
        '<stop offset="1" stop-color="#ffb3c4" stop-opacity="0"/>' +
      '</radialGradient>' +
      '<radialGradient id="' + uid + 'shadow" cx=".5" cy=".5" r=".5">' +
        '<stop offset="0" stop-color="#221547" stop-opacity=".3"/><stop offset=".55" stop-color="#221547" stop-opacity=".15"/>' +
        '<stop offset="1" stop-color="#221547" stop-opacity="0"/>' +
      '</radialGradient>' +
      '</defs>'
    );
  }

  /* ------------------------------------------------------------------ *
   * 后发（在身体、尾巴之后，头部之前）
   * ------------------------------------------------------------------ */

  function backHair(uid) {
    var o = 'stroke="#2b2462" stroke-width="2.6" stroke-linejoin="round"';
    var f = 'fill="url(#' + uid + 'hairBack)"';
    var s = '<g class="hk-hair-back">';
    // 左侧外长发束
    s += '<path d="M 122 70 C 92 80 68 102 60 132 C 52 162 60 188 48 216 C 35 247 28 279 40 302 C 49 323 68 336 90 332 C 78 320 72 304 74 287 C 78 266 91 250 99 229 C 107 204 105 176 111 150 C 115 124 124 96 122 70 Z" ' + f + ' ' + o + '/>';
    // 左侧内层发束（贴近身体）
    s += '<path d="M 108 112 C 90 138 88 166 94 194 C 100 222 90 250 92 278 C 94 300 102 318 116 330 C 124 336 138 338 150 336 L 150 300 C 132 298 116 288 112 268 C 108 244 118 220 116 196 C 114 168 118 138 120 116 Z" ' + f + ' ' + o + '/>';
    // 右侧外长发束
    s += '<path d="M 198 70 C 228 80 252 102 260 132 C 268 162 260 188 272 216 C 285 247 292 279 280 302 C 271 323 252 336 230 332 C 242 320 248 304 246 287 C 242 266 229 250 221 229 C 213 204 215 176 209 150 C 205 124 196 96 198 70 Z" ' + f + ' ' + o + '/>';
    // 右侧内层发束
    s += '<path d="M 212 112 C 230 138 232 166 226 194 C 220 222 230 250 228 278 C 226 300 218 318 204 330 C 196 336 182 338 170 336 L 170 300 C 188 298 204 288 208 268 C 212 244 202 220 204 196 C 206 168 202 138 200 116 Z" ' + f + ' ' + o + '/>';
    // 高光（青白挑染发丝）
    s += '<g fill="none" stroke="#c9f2ff" stroke-linecap="round" opacity=".42">';
    s += '<path d="M 112 88 C 86 102 70 124 64 152" stroke-width="5"/>';
    s += '<path d="M 58 190 C 48 214 40 240 38 268" stroke-width="4"/>';
    s += '<path d="M 210 86 C 238 100 254 124 260 152" stroke-width="5"/>';
    s += '<path d="M 274 196 C 282 222 288 248 284 276" stroke-width="4"/>';
    s += '</g>';
    // 深色发丝暗部
    s += '<g fill="none" stroke="#3a3598" stroke-linecap="round" opacity=".5">';
    s += '<path d="M 100 150 C 92 180 100 204 92 232 C 86 254 88 276 94 294" stroke-width="2.4"/>';
    s += '<path d="M 220 150 C 228 180 220 204 228 232 C 234 254 232 276 226 294" stroke-width="2.4"/>';
    s += '</g>';
    s += '</g>';
    return s;
  }

  /* ------------------------------------------------------------------ *
   * 猫尾（在身体之后；各态姿态不同；hiss 为炸毛款）
   * ------------------------------------------------------------------ */

  function tail(state, uid) {
    var warn = state === 'hiss';
    var grad = 'url(#' + uid + (warn ? 'tailWarn' : 'tail') + ')';
    var paths = {
      idle: 'M 214 290 C 238 304 264 304 280 286 C 292 270 288 248 274 236',
      chatting: 'M 214 290 C 236 302 262 302 278 286 C 290 273 290 254 278 242',
      focus: 'M 214 290 C 240 304 266 304 281 288 C 291 277 290 262 283 252',
      praise: 'M 214 288 C 240 302 268 300 286 276 C 300 256 296 228 280 212',
      hiss: 'M 214 288 C 240 304 270 302 286 282 C 294 266 292 242 284 228',
      remind: 'M 214 288 C 242 300 270 292 284 270 C 294 254 290 232 276 220'
    };
    var tips = {
      idle: [274, 236, -28], chatting: [278, 242, -20], focus: [283, 252, -35],
      praise: [280, 212, -40], hiss: [284, 228, 12], remind: [276, 220, -15]
    };
    var d = paths[state] || paths.idle;
    var t = tips[state] || tips.idle;
    var s = '<g class="hk-tail">';
    if (warn) {
      // 炸毛：沿尾巴外缘的尖刺（先画，根部被尾巴本体盖住）
      var spikes = [
        [238, 300, 80, 17, 5], [256, 300, 68, 17, 5.2], [274, 293, 44, 16, 5.2],
        [289, 273, 14, 14, 4.8], [291, 254, -10, 11, 4.6], [287, 239, -44, 11, 4.6]
      ];
      for (var i = 0; i < spikes.length; i++) {
        var sp = spikes[i];
        s += '<path d="M -3 ' + r(-sp[4]) + ' L ' + sp[3] + ' 0 L -3 ' + sp[4] + ' Z" transform="translate(' + sp[0] + ' ' + sp[1] + ') rotate(' + sp[2] + ')" fill="' + grad + '" stroke="#2b2462" stroke-width="2.2" stroke-linejoin="round"/>';
      }
    }
    s += '<path d="' + d + '" fill="none" stroke="#2b2462" stroke-width="20" stroke-linecap="round"/>';
    s += '<path d="' + d + '" fill="none" stroke="' + grad + '" stroke-width="15.5" stroke-linecap="round"/>';
    s += '<path d="' + d + '" fill="none" stroke="#f0f9ff" stroke-width="2.6" stroke-linecap="round" opacity=".42" transform="translate(-1.5 -2.5)"/>';
    // 尾尖毛簇
    s += '<g transform="translate(' + t[0] + ' ' + t[1] + ') rotate(' + t[2] + ')">' +
      '<path d="M -7 7 C -13 1 -14 -8 -9 -15 C -7 -10 -4 -9 -2 -14 C 0 -8 4 -8 6 -14 C 10 -9 11 -2 8 4 C 5 10 -3 11 -7 7 Z" fill="' + grad + '" stroke="#2b2462" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M -4 2 C -7 -1 -8 -5 -7 -9" fill="none" stroke="#fff3ff" stroke-width="2" stroke-linecap="round" opacity=".6"/>' +
      '</g>';
    s += '</g>';
    return s;
  }

  /* ------------------------------------------------------------------ *
   * 腿 + 白袜 + 小皮鞋
   * ------------------------------------------------------------------ */

  function legs(uid) {
    var o = 'stroke="#4a2e4f" stroke-width="2.1" stroke-linejoin="round"';
    var shoeO = 'stroke="#211a4e" stroke-width="2.4" stroke-linejoin="round"';
    var gold = 'url(#' + uid + 'gold)';
    var s = '<g class="hk-legs">';
    // 大腿（裙下）
    s += '<path d="M 135 308 L 151 308 L 150 331 L 136 331 Z" fill="#ffe8e0" ' + o + '/>';
    s += '<path d="M 169 308 L 185 308 L 184 331 L 170 331 Z" fill="#ffe8e0" ' + o + '/>';
    // 白袜
    s += '<path d="M 133 325 Q 142 321 152 325 L 150 343 L 136 343 Z" fill="url(#' + uid + 'white)" ' + o + '/>';
    s += '<path d="M 168 325 Q 178 321 187 325 L 184 343 L 170 343 Z" fill="url(#' + uid + 'white)" ' + o + '/>';
    s += '<path d="M 134 328 Q 142 324 151 328" fill="none" stroke="#a07cf5" stroke-width="2.4" stroke-linecap="round"/>';
    s += '<path d="M 169 328 Q 178 324 186 328" fill="none" stroke="#a07cf5" stroke-width="2.4" stroke-linecap="round"/>';
    // 小皮鞋（圆头，带白色踝边与星星）
    s += '<path d="M 130 344 C 129 338 134 335 143 335 C 152 335 157 339 157 345 C 157 351 151 355 143 355 C 134 355 130 350 130 344 Z" fill="url(#' + uid + 'skirt)" ' + shoeO + '/>';
    s += '<path d="M 163 344 C 163 339 168 335 177 335 C 186 335 191 338 190 344 C 190 350 186 355 177 355 C 169 355 163 351 163 344 Z" fill="url(#' + uid + 'skirt)" ' + shoeO + '/>';
    s += '<path d="M 133 339 Q 143 334.5 154 339" fill="none" stroke="#fbf8ff" stroke-width="3" stroke-linecap="round"/>';
    s += '<path d="M 166 339 Q 177 334.5 188 339" fill="none" stroke="#fbf8ff" stroke-width="3" stroke-linecap="round"/>';
    s += '<path d="M 132 350 Q 143 356 155 350" fill="none" stroke="#0d0b32" stroke-width="2" stroke-linecap="round" opacity=".55"/>';
    s += '<path d="M 165 350 Q 177 356 189 350" fill="none" stroke="#0d0b32" stroke-width="2" stroke-linecap="round" opacity=".55"/>';
    s += '<g transform="translate(143 346)">' + sparkleShape(0, 0, 3.6, gold, { stroke: '#8a5a18', strokeWidth: 1.1 }) + '</g>';
    s += '<g transform="translate(177 346)">' + sparkleShape(0, 0, 3.6, gold, { stroke: '#8a5a18', strokeWidth: 1.1 }) + '</g>';
    s += '<path d="M 132 342 Q 137 337 144 336" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" opacity=".35"/>';
    s += '<path d="M 165 342 Q 170 337 178 336" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" opacity=".35"/>';
    s += '</g>';
    return s;
  }

  /* ------------------------------------------------------------------ *
   * 裙子：白荷叶边衬裙 + 深蓝星空裙 + 紫色拼片 + 金链星饰
   * ------------------------------------------------------------------ */

  function skirt(uid) {
    var gold = 'url(#' + uid + 'gold)';
    var s = '<g class="hk-skirt">';
    // 白色荷叶边衬裙
    var ruffle = 'M 116 298 C 106 306 100 314 99 320' + scallops(99, 221, 320, 7, 9) + ' C 220 314 214 306 204 298 Z';
    s += '<path d="' + ruffle + '" fill="url(#' + uid + 'white)" stroke="#3a3070" stroke-width="2.3" stroke-linejoin="round"/>';
    s += '<g fill="none" stroke="#c9bdf2" stroke-width="1.8" stroke-linecap="round" opacity=".9">';
    s += '<path d="M 128 313 C 127 319 127 323 129 326"/><path d="M 160 316 C 159 321 159 326 160 329"/><path d="M 192 313 C 193 319 193 323 191 326"/>';
    s += '</g>';
    // 深蓝主裙
    s += '<path d="M 128 262 C 119 280 109 295 99 309 C 117 316 138 319 160 319 C 182 319 203 316 221 309 C 211 295 201 280 192 262 Z" fill="url(#' + uid + 'skirt)" stroke="#221b52" stroke-width="2.6" stroke-linejoin="round"/>';
    // 两侧紫色拼片
    s += '<path d="M 127 264 C 118 280 108 296 99 309 C 107 313 113 314 119 314 C 125 298 133 280 140 266 Z" fill="url(#' + uid + 'skirtPurple)" stroke="#2a1f66" stroke-width="2" stroke-linejoin="round"/>';
    s += '<path d="M 193 264 C 202 280 212 296 221 309 C 213 313 207 314 201 314 C 195 298 187 280 180 266 Z" fill="url(#' + uid + 'skirtPurple)" stroke="#2a1f66" stroke-width="2" stroke-linejoin="round"/>';
    // 中央紫色裙片
    s += '<path d="M 147 265 C 144 282 140 300 134 315 C 146 318 174 318 186 315 C 180 300 176 282 173 265 Z" fill="url(#' + uid + 'skirtPurple)" stroke="#2a1f66" stroke-width="2" stroke-linejoin="round"/>';
    // 金色裙摆滚边
    s += '<path d="M 101 307 C 118 314 139 317 160 317 C 181 317 202 314 219 307" fill="none" stroke="' + gold + '" stroke-width="2.4" stroke-linecap="round"/>';
    s += '<path d="M 137 312 C 147 315 173 315 183 312" fill="none" stroke="#fff0c0" stroke-width="1.4" stroke-linecap="round" opacity=".55"/>';
    // 金色星链垂饰
    s += '<path d="M 136 278 Q 160 303 184 278" fill="none" stroke="#8a5a18" stroke-width="3.2" stroke-linecap="round"/>';
    s += '<path d="M 136 278 Q 160 303 184 278" fill="none" stroke="' + gold + '" stroke-width="1.7" stroke-linecap="round"/>';
    s += '<g transform="translate(148 288)">' + sparkleShape(0, 0, 3.8, 'url(#' + uid + 'ice)', { stroke: '#c98a2e', strokeWidth: 1.2 }) + '</g>';
    s += '<g transform="translate(160 298)">' + sparkleShape(0, 0, 4.6, 'url(#' + uid + 'gold)', { stroke: '#8a5a18', strokeWidth: 1.2 }) + '</g>';
    s += '<g transform="translate(172 288)">' + sparkleShape(0, 0, 3.8, 'url(#' + uid + 'pinkStar)', { stroke: '#c98a2e', strokeWidth: 1.2 }) + '</g>';
    // 裙面星屑小点
    var tiny = [
      [120, 293, 3.4, 'ice'], [139, 306, 2.6, 'gold'], [182, 305, 2.6, 'ice'], [200, 292, 3.2, 'gold'],
      [152, 281, 2.2, 'pink'], [171, 282, 2.2, 'ice']
    ];
    for (var i = 0; i < tiny.length; i++) {
      var t = tiny[i];
      var fill = t[3] === 'ice' ? 'url(#' + uid + 'ice)' : t[3] === 'gold' ? gold : 'url(#' + uid + 'pinkStar)';
      s += '<g transform="translate(' + t[0] + ' ' + t[1] + ')">' + sparkleShape(0, 0, t[2], fill, { opacity: 0.95 }) + '</g>';
    }
    s += '</g>';
    return s;
  }

  /* ------------------------------------------------------------------ *
   * 躯干：脖颈、胸口、深蓝礼服上身、流光飘带、腰封、双子星胸针
   * ------------------------------------------------------------------ */

  function torso(uid) {
    var gold = 'url(#' + uid + 'gold)';
    var s = '<g class="hk-torso">';
    // 脖子
    s += '<path d="M 151 180 L 169 180 L 170 204 Q 160 210 150 204 Z" fill="#ffe8e0" stroke="#4a2e4f" stroke-width="2.2" stroke-linejoin="round"/>';
    s += '<path d="M 151 190 Q 160 198 169 190 L 169 199 Q 160 205 151 199 Z" fill="#eda9b5" opacity=".6"/>';
    // 肩与上胸（露肩礼服）
    s += '<path d="M 151 201 C 138 204 126 212 122 224 C 120 231 124 238 132 240 L 188 240 C 196 238 200 231 198 224 C 194 212 182 204 169 201 Z" fill="#ffe8e0" stroke="#4a2e4f" stroke-width="2.2" stroke-linejoin="round"/>';
    s += '<path d="M 143 213 Q 148 216 154 213 M 166 213 Q 172 216 177 213" fill="none" stroke="#eda9b5" stroke-width="1.6" stroke-linecap="round" opacity=".8"/>';
    // 星形吊坠项链
    s += '<path d="M 150 206 Q 146 215 152 220 Q 160 226 168 220 Q 174 215 170 206" fill="none" stroke="#8a5a18" stroke-width="3.2" stroke-linecap="round"/>';
    s += '<path d="M 150 206 Q 146 215 152 220 Q 160 226 168 220 Q 174 215 170 206" fill="none" stroke="' + gold + '" stroke-width="1.8" stroke-linecap="round"/>';
    s += '<g transform="translate(160 230)"><path d="' + star4(10) + '" fill="' + gold + '" opacity=".4"/><path d="' + star4(6.8) + '" fill="url(#' + uid + 'ice)" stroke="#c98a2e" stroke-width="1.8" stroke-linejoin="round"/></g>';
    // 礼服上身（心形领口）
    s += '<path d="M 129 228 C 137 222 146 221 152 227 C 156 231 158 236 160 236 C 162 236 164 231 168 227 C 174 221 183 222 191 228 C 196 240 196 252 192 262 C 182 268 138 268 128 262 C 124 252 124 240 129 228 Z" fill="url(#' + uid + 'bodice)" stroke="#221b52" stroke-width="2.6" stroke-linejoin="round"/>';
    s += '<path d="M 130 229 C 137 223 146 222 152 228 C 156 232 158 237 160 237 C 162 237 164 232 168 228 C 174 222 183 223 190 229" fill="none" stroke="' + gold + '" stroke-width="2.3" stroke-linecap="round"/>';
    s += '<path d="M 144 239 L 142 261 M 176 239 L 178 261" fill="none" stroke="#5b55c8" stroke-width="1.6" stroke-linecap="round" opacity=".8"/>';
    s += sparkleShape(147, 247, 3.0, 'url(#' + uid + 'ice)', { stroke: '#8a5a18', strokeWidth: 1 });
    s += sparkleShape(173, 251, 2.6, gold, { stroke: '#8a5a18', strokeWidth: 1 });
    // 紫色飘带（从腰侧垂落）
    s += '<path d="M 132 266 C 118 280 106 298 100 318 C 97 328 98 336 104 342 L 112 331 L 120 340 C 114 328 114 314 120 300 C 126 286 136 276 146 270 Z" fill="url(#' + uid + 'ribbon)" stroke="#34205e" stroke-width="2.2" stroke-linejoin="round"/>';
    s += '<path d="M 128 273 C 116 285 106 301 102 317 C 100 326 101 333 105 338" fill="none" stroke="' + gold + '" stroke-width="1.6" stroke-linecap="round" opacity=".85"/>';
    s += '<path d="M 188 266 C 202 280 214 298 220 318 C 223 328 222 336 216 342 L 208 331 L 200 340 C 206 328 206 314 200 300 C 194 286 184 276 174 270 Z" fill="url(#' + uid + 'ribbon)" stroke="#34205e" stroke-width="2.2" stroke-linejoin="round"/>';
    s += '<path d="M 192 273 C 204 285 214 301 218 317 C 220 326 219 333 215 338" fill="none" stroke="' + gold + '" stroke-width="1.6" stroke-linecap="round" opacity=".85"/>';
    // 腰封
    s += '<path d="M 126 258 Q 160 269 194 258 L 193 270 Q 160 281 127 270 Z" fill="url(#' + uid + 'ribbon)" stroke="#34205e" stroke-width="2.2" stroke-linejoin="round"/>';
    s += '<path d="M 127 260 Q 160 271 193 260" fill="none" stroke="' + gold + '" stroke-width="1.8" stroke-linecap="round"/>';
    s += '<path d="M 127 269 Q 160 280 193 269" fill="none" stroke="#fff0c0" stroke-width="1.4" stroke-linecap="round" opacity=".6"/>';
    // 双子星胸针（冰蓝 + 粉金）
    s += '<ellipse cx="160" cy="265.5" rx="14" ry="6.4" fill="none" stroke="#ffd77a" stroke-width="1.6" opacity=".95" transform="rotate(-10 160 265.5)"/>';
    s += '<g transform="translate(154 264) rotate(-8)"><path d="' + star4(9.6) + '" fill="' + gold + '" opacity=".45"/><path d="' + star4(6.8) + '" fill="url(#' + uid + 'ice)" stroke="#c98a2e" stroke-width="1.8" stroke-linejoin="round"/></g>';
    s += '<g transform="translate(166 264) rotate(10)"><path d="' + star4(8.6) + '" fill="' + gold + '" opacity=".4"/><path d="' + star4(6) + '" fill="url(#' + uid + 'pinkStar)" stroke="#c98a2e" stroke-width="1.8" stroke-linejoin="round"/></g>';
    s += '</g>';
    return s;
  }

  /* ------------------------------------------------------------------ *
   * 头部：猫耳 / 侧丸子 / 脸 / 刘海 / 侧发 / 呆毛 / 眉 / 眼 / 嘴 / 发饰
   * ------------------------------------------------------------------ */

  function earsNormal(uid) {
    var o = 'stroke="#2b2462" stroke-width="2.6" stroke-linejoin="round"';
    var f = 'fill="url(#' + uid + 'hairFront)"';
    var s = '<g class="hk-ears">';
    // 左耳
    s += '<path d="M 104 84 C 94 70 84 52 80 34 C 96 39 122 52 144 68 Z" ' + f + ' ' + o + '/>';
    s += '<path d="M 104 76 C 97 64 91 52 88 42 C 100 45 115 54 130 64 Z" fill="url(#' + uid + 'earInner)" ' + o + ' stroke-width="2"/>';
    s += '<path d="M 99 75 Q 104 65 108 69 Q 112 59 118 65 Q 122 59 128 66 L 128 72 Q 115 77 103 79 Z" fill="#fff6ff" stroke="#d3b6ee" stroke-width="1.4" stroke-linejoin="round"/>';
    // 右耳
    s += '<path d="M 216 84 C 226 70 236 52 240 34 C 224 39 198 52 176 68 Z" ' + f + ' ' + o + '/>';
    s += '<path d="M 216 76 C 223 64 229 52 232 42 C 220 45 205 54 190 64 Z" fill="url(#' + uid + 'earInner)" ' + o + ' stroke-width="2"/>';
    s += '<path d="M 221 75 Q 216 65 212 69 Q 208 59 202 65 Q 198 59 192 66 L 192 72 Q 205 77 217 79 Z" fill="#fff6ff" stroke="#d3b6ee" stroke-width="1.4" stroke-linejoin="round"/>';
    s += '</g>';
    return s;
  }

  function earsFlat(uid) {
    var o = 'stroke="#2b2462" stroke-width="2.6" stroke-linejoin="round"';
    var f = 'fill="url(#' + uid + 'hairFront)"';
    var s = '<g class="hk-ears hk-ears-flat">';
    // 左耳压平后倾（横向外指）
    s += '<path d="M 108 86 C 94 70 68 54 38 46 C 54 70 78 92 102 100 C 122 106 142 96 152 80 Z" ' + f + ' ' + o + '/>';
    s += '<path d="M 108 78 C 97 66 76 55 55 50 C 68 65 86 79 104 84 C 118 88 132 80 140 70 Z" fill="url(#' + uid + 'earInner)" ' + o + ' stroke-width="2"/>';
    s += '<path d="M 99 76 Q 100 66 105 68 Q 108 60 114 64 Q 118 58 124 63 Q 128 60 132 65 L 132 71 Q 116 78 103 81 Z" fill="#fff6ff" stroke="#d3b6ee" stroke-width="1.4" stroke-linejoin="round"/>';
    // 右耳压平后倾
    s += '<path d="M 212 86 C 226 70 252 54 282 46 C 266 70 242 92 218 100 C 198 106 178 96 168 80 Z" ' + f + ' ' + o + '/>';
    s += '<path d="M 212 78 C 223 66 244 55 265 50 C 252 65 234 79 216 84 C 202 88 188 80 180 70 Z" fill="url(#' + uid + 'earInner)" ' + o + ' stroke-width="2"/>';
    s += '<path d="M 221 76 Q 220 66 215 68 Q 212 60 206 64 Q 202 58 196 63 Q 192 60 188 65 L 188 71 Q 204 78 217 81 Z" fill="#fff6ff" stroke="#d3b6ee" stroke-width="1.4" stroke-linejoin="round"/>';
    s += '</g>';
    return s;
  }

  function buns(uid) {
    var o = 'stroke="#2b2462" stroke-width="2.5" stroke-linejoin="round"';
    var s = '<g class="hk-buns">';
    // 左丸子
    s += '<circle cx="76" cy="126" r="19" fill="url(#' + uid + 'hairFront)" ' + o + '/>';
    s += '<path d="M 64 118 C 70 110 82 108 89 116 M 63 132 C 70 140 84 140 91 130 M 72 124 C 76 116 86 116 89 124" fill="none" stroke="#3b3496" stroke-width="2" stroke-linecap="round" opacity=".75"/>';
    s += '<path d="M 64 122 C 66 114 73 110 80 110" fill="none" stroke="#d9f4ff" stroke-width="3" stroke-linecap="round" opacity=".7"/>';
    // 右丸子
    s += '<circle cx="244" cy="122" r="19" fill="url(#' + uid + 'hairFront)" ' + o + '/>';
    s += '<path d="M 232 114 C 238 106 250 104 257 112 M 231 128 C 238 136 252 136 259 126 M 240 120 C 244 112 254 112 257 120" fill="none" stroke="#3b3496" stroke-width="2" stroke-linecap="round" opacity=".75"/>';
    s += '<path d="M 232 118 C 234 110 241 106 248 106" fill="none" stroke="#d9f4ff" stroke-width="3" stroke-linecap="round" opacity=".7"/>';
    // 左丸子小金星发夹
    s += '<g transform="translate(62 114) rotate(-14)">' + sparkleShape(0, 0, 5.2, 'url(#' + uid + 'gold)', { stroke: '#c98a2e', strokeWidth: 1.5 }) + '</g>';
    s += '</g>';
    return s;
  }

  function bangs(uid) {
    var f = 'fill="url(#' + uid + 'hairFront)" stroke="#2b2462" stroke-width="2.5" stroke-linejoin="round"';
    var s = '<g class="hk-bangs">';
    // 头顶发盖
    s += '<path d="M 84 132 C 72 90 106 50 160 50 C 214 50 248 90 236 132 C 228 110 210 100 190 96 C 170 92 150 92 130 96 C 110 100 92 110 84 132 Z" ' + f + '/>';
    // 鬓角外翻小发束
    s += '<path d="M 104 76 C 84 88 74 108 76 132 C 84 116 94 104 108 96 Z" ' + f + '/>';
    s += '<path d="M 216 76 C 236 88 246 108 244 132 C 236 116 226 104 212 96 Z" ' + f + '/>';
    // 左中刘海
    s += '<path d="M 146 58 C 124 62 106 80 102 99 C 99 110 103 119 114 124 C 113 113 118 102 127 94 C 136 86 148 76 158 66 Z" ' + f + '/>';
    // 右中刘海
    s += '<path d="M 174 58 C 196 62 214 80 218 99 C 221 110 217 119 206 124 C 207 113 202 102 193 94 C 184 86 172 76 162 66 Z" ' + f + '/>';
    // 中央左刘海（垂在两眼之间）
    s += '<path d="M 160 58 C 143 62 129 82 129 101 C 129 113 136 124 149 131 C 150 118 152 106 156 96 C 160 84 165 74 171 66 Z" ' + f + '/>';
    // 中央右刘海
    s += '<path d="M 160 58 C 177 62 191 82 191 101 C 191 113 184 124 170 131 C 170 118 168 106 164 96 C 160 84 155 74 149 66 Z" ' + f + '/>';
    // 刘海高光
    s += '<g fill="none" stroke="#d9f4ff" stroke-linecap="round" opacity=".65">';
    s += '<path d="M 104 98 C 118 78 136 66 158 60" stroke-width="4.6"/>';
    s += '<path d="M 186 62 C 204 70 218 84 226 102" stroke-width="4.2"/>';
    s += '</g>';
    s += '<g fill="none" stroke="#3a3598" stroke-linecap="round" opacity=".45">';
    s += '<path d="M 136 72 C 126 84 122 96 122 108" stroke-width="2"/>';
    s += '<path d="M 184 72 C 194 84 198 96 198 108" stroke-width="2"/>';
    s += '</g>';
    s += '</g>';
    return s;
  }

  function sideLocks(uid) {
    var f = 'fill="url(#' + uid + 'hairFront)" stroke="#2b2462" stroke-width="2.6" stroke-linejoin="round"';
    var s = '<g class="hk-side-locks">';
    s += '<path d="M 94 104 C 82 122 78 144 80 164 C 82 186 72 208 66 230 C 60 252 58 276 66 296 C 72 312 86 324 102 326 C 90 314 84 298 86 282 C 88 262 98 246 100 226 C 102 204 98 186 100 164 C 102 142 106 122 110 108 Z" ' + f + '/>';
    s += '<path d="M 226 104 C 238 122 242 144 240 164 C 238 186 248 208 254 230 C 260 252 262 276 254 296 C 248 312 234 324 218 326 C 230 314 236 298 236 282 C 234 262 224 246 220 226 C 218 204 222 186 220 164 C 218 142 214 122 210 108 Z" ' + f + '/>';
    s += '<g fill="none" stroke="#e4f7ff" stroke-linecap="round" opacity=".6">';
    s += '<path d="M 88 132 C 80 158 80 184 74 208 C 68 232 66 258 72 282" stroke-width="3.6"/>';
    s += '<path d="M 232 132 C 240 158 240 184 246 208 C 252 232 254 258 248 282" stroke-width="3.6"/>';
    s += '</g>';
    s += '<g fill="none" stroke="#3a3598" stroke-linecap="round" opacity=".55">';
    s += '<path d="M 96 170 C 94 198 98 222 94 248 C 92 270 96 290 100 304" stroke-width="2.2"/>';
    s += '<path d="M 224 170 C 226 198 222 222 226 248 C 228 270 224 290 220 304" stroke-width="2.2"/>';
    s += '</g>';
    s += '</g>';
    return s;
  }

  function ahoge(uid) {
    var d = 'M 164 64 C 154 48 162 30 180 27 C 194 25 200 38 190 46';
    var s = '<g class="hk-ahoge">';
    s += '<path d="' + d + '" fill="none" stroke="#2b2462" stroke-width="10" stroke-linecap="round"/>';
    s += '<path d="' + d + '" fill="none" stroke="url(#' + uid + 'hairFront)" stroke-width="5.8" stroke-linecap="round"/>';
    s += '<path d="M 166 52 C 162 42 168 33 178 30" fill="none" stroke="#e4f7ff" stroke-width="2" stroke-linecap="round" opacity=".7"/>';
    s += '</g>';
    return s;
  }

  var BROW_PATHS = {
    idle: ['M 114 121 Q 128 113 143 118', 'M 177 118 Q 192 113 206 121'],
    chatting: ['M 113 116 Q 128 105 143 111', 'M 177 113 Q 191 108 206 117'],
    focus: ['M 112 111 Q 129 114 145 123', 'M 175 123 Q 191 114 208 111'],
    praise: ['M 115 112 Q 129 102 144 108', 'M 176 108 Q 191 102 205 112'],
    hiss: ['M 111 107 Q 127 112 144 124', 'M 176 124 Q 193 112 209 107'],
    remind: ['M 114 109 Q 129 100 144 105', 'M 176 105 Q 191 100 206 109']
  };

  function brows(state) {
    var pair = BROW_PATHS[state] || BROW_PATHS.idle;
    var w = state === 'hiss' ? 4.4 : state === 'focus' ? 4 : 3.6;
    return '<g class="hk-brows" fill="none" stroke="#352a6e" stroke-width="' + w + '" stroke-linecap="round" stroke-linejoin="round"><path d="' + pair[0] + '"/><path d="' + pair[1] + '"/></g>';
  }

  // 睁眼。局部坐标：外眼角在 +x；左眼通过 scale(-1,1) 镜像。
  function openEye(uid, cx, cy, iris, o) {
    o = o || {};
    var side = o.side || 1;
    var rx = o.rx == null ? 17.5 : o.rx;
    var ry = o.ry == null ? 20 : o.ry;
    var top = o.top == null ? -21.5 : o.top;
    var lx = (o.lookX || 0) * side;
    var ly = o.lookY || 0;
    var irisRX = o.irisRX == null ? 14.2 : o.irisRX;
    var irisRY = o.irisRY == null ? 16.8 : o.irisRY;
    var pupilRX = o.pupilRX == null ? 4.8 : o.pupilRX;
    var pupilRY = o.pupilRY == null ? 7.2 : o.pupilRY;
    var bigR = o.bigR == null ? 4.8 : o.bigR;
    var smallR = o.smallR == null ? 2.2 : o.smallR;
    var isGold = iris === 'gold';
    var irisFill = 'url(#' + uid + 'eye' + (isGold ? 'Gold' : 'Pink') + ')';
    var glow = isGold ? '#fff3b8' : '#ffd6ec';
    var pupil = isGold ? '#5a2a0c' : '#5c1746';
    var rim = isGold ? '#8a4610' : '#82205a';
    var flip = side === -1 ? ' scale(-1 1)' : '';
    var clipId = uid + 'ey' + cx;
    var s = '<g class="hk-eye" transform="translate(' + cx + ' ' + cy + ')' + flip + '">';
    s += '<clipPath id="' + clipId + '"><ellipse cx="0" cy="0" rx="' + rx + '" ry="' + ry + '"/></clipPath>';
    s += '<g clip-path="url(#' + clipId + ')">';
    // 眼白 + 上眼睑阴影
    s += '<ellipse cx="0" cy="0" rx="' + rx + '" ry="' + ry + '" fill="#fffbfd"/>';
    s += '<path d="M ' + r(-rx) + ' ' + r(-ry * 0.25) + ' Q 0 ' + r(-ry - 5) + ' ' + r(rx) + ' ' + r(-ry * 0.25) + ' L ' + r(rx) + ' ' + r(-ry) + ' L ' + r(-rx) + ' ' + r(-ry) + ' Z" fill="#c3b0e8" opacity=".6"/>';
    // 虹膜
    s += '<g transform="translate(' + r(lx) + ' ' + r(ly) + ')">';
    s += '<ellipse cx="0" cy="0" rx="' + irisRX + '" ry="' + irisRY + '" fill="' + irisFill + '" stroke="' + rim + '" stroke-width="1.7"/>';
    s += '<ellipse cx="0" cy="' + r(irisRY * 0.34) + '" rx="' + r(irisRX * 0.62) + '" ry="' + r(irisRY * 0.42) + '" fill="' + glow + '" opacity=".78"/>';
    s += '<ellipse cx="0" cy="0" rx="' + pupilRX + '" ry="' + pupilRY + '" fill="' + pupil + '"/>';
    s += '<circle cx="' + r(-irisRX * 0.36) + '" cy="' + r(-irisRY * 0.42) + '" r="' + bigR + '" fill="#ffffff"/>';
    s += '<circle cx="' + r(irisRX * 0.44) + '" cy="' + r(irisRY * 0.44) + '" r="' + smallR + '" fill="#ffffff" opacity=".92"/>';
    if (o.starSparkle) {
      s += '<path d="' + star4(o.starSparkle) + '" transform="translate(' + r(irisRX * 0.42) + ' ' + r(-irisRY * 0.52) + ')" fill="#ffffff" opacity=".95"/>';
    }
    s += '</g>';
    s += '</g>';
    // 上睫毛
    s += '<path d="M ' + r(rx + 1) + ' -3 C ' + r(rx) + ' ' + r(top + 6.5) + ' ' + r(rx * 0.57) + ' ' + r(top) + ' 0 ' + r(top) + ' C ' + r(-rx * 0.51) + ' ' + r(top) + ' ' + r(-rx * 0.91) + ' ' + r(top + 5.5) + ' ' + r(-rx - 1) + ' -5.5" fill="none" stroke="#30235f" stroke-width="' + (o.lash || 5.4) + '" stroke-linecap="round" stroke-linejoin="round"/>';
    // 外眼角睫毛
    s += '<path d="M ' + r(rx - 0.5) + ' -9 C ' + r(rx + 3.5) + ' -12.5 ' + r(rx + 7) + ' -14 ' + r(rx + 10.5) + ' -13.5" fill="none" stroke="#30235f" stroke-width="3.2" stroke-linecap="round"/>';
    // 下眼线
    var b = ry * 1.04;
    s += '<path d="M ' + r(-rx * 0.86) + ' ' + r(ry * 0.58) + ' C ' + r(-rx * 0.74) + ' ' + r(ry * 0.9) + ' ' + r(-rx * 0.4) + ' ' + r(b) + ' ' + r(rx * 0.05) + ' ' + r(b) + ' C ' + r(rx * 0.46) + ' ' + r(b) + ' ' + r(rx * 0.78) + ' ' + r(ry * 0.88) + ' ' + r(rx * 0.94) + ' ' + r(ry * 0.58) + '" fill="none" stroke="#5a479a" stroke-width="2" stroke-linecap="round" opacity=".65"/>';
    if (o.serious) {
      s += '<path d="M ' + r(-rx * 0.9) + ' ' + r(ry * 0.42) + ' C ' + r(-rx * 0.7) + ' ' + r(ry * 0.78) + ' ' + r(-rx * 0.2) + ' ' + r(ry * 0.9) + ' ' + r(rx * 0.2) + ' ' + r(ry * 0.86) + '" fill="none" stroke="#5a479a" stroke-width="2.2" stroke-linecap="round" opacity=".8"/>';
    }
    s += '</g>';
    return s;
  }

  // 弯弯笑眼（praise）
  function closedEye(cx, cy, side) {
    var flip = side === -1 ? ' scale(-1 1)' : '';
    var s = '<g class="hk-eye hk-eye-happy" transform="translate(' + cx + ' ' + cy + ')' + flip + '">';
    s += '<path d="M -18 4 C -13 -8 -5 -13 2 -13 C 9 -13 14 -8 18 4" fill="none" stroke="#30235f" stroke-width="6.2" stroke-linecap="round" stroke-linejoin="round"/>';
    s += '<path d="M 18 4 C 22 2.2 25 1.2 28.5 2" fill="none" stroke="#30235f" stroke-width="3.4" stroke-linecap="round"/>';
    s += '<path d="M -13 12 Q 0 18 13 12" fill="none" stroke="#5a479a" stroke-width="2.2" stroke-linecap="round" opacity=".6"/>';
    s += '</g>';
    return s;
  }

  function eyes(state, uid) {
    var s = '<g class="hk-eyes">';
    if (state === 'praise') {
      s += closedEye(129, 143, -1) + closedEye(191, 143, 1);
    } else if (state === 'chatting') {
      s += openEye(uid, 129, 143, 'pink', { side: -1, lookX: -4, lookY: -5, starSparkle: 3.2 });
      s += openEye(uid, 191, 143, 'gold', { side: 1, lookX: -4, lookY: -5, starSparkle: 3.2 });
    } else if (state === 'focus') {
      s += openEye(uid, 129, 144, 'pink', { side: -1, rx: 17.5, ry: 18.2, top: -19.2, irisRX: 13.6, irisRY: 15.8, lookX: 1.5, lookY: 0.5, bigR: 3.6, smallR: 1.7, serious: true });
      s += openEye(uid, 191, 144, 'gold', { side: 1, rx: 17.5, ry: 18.2, top: -19.2, irisRX: 13.6, irisRY: 15.8, lookX: 1.5, lookY: 0.5, bigR: 3.6, smallR: 1.7, serious: true });
    } else if (state === 'hiss') {
      s += openEye(uid, 129, 142, 'pink', { side: -1, rx: 18.6, ry: 21.6, top: -23, irisRX: 13.2, irisRY: 16.2, lookX: 0, lookY: 1, pupilRX: 2.6, pupilRY: 9.6, bigR: 3.2, smallR: 1.5 });
      s += openEye(uid, 191, 142, 'gold', { side: 1, rx: 18.6, ry: 21.6, top: -23, irisRX: 13.2, irisRY: 16.2, lookX: 0, lookY: 1, pupilRX: 2.6, pupilRY: 9.6, bigR: 3.2, smallR: 1.5 });
    } else if (state === 'remind') {
      s += openEye(uid, 129, 143, 'pink', { side: -1, rx: 18.6, ry: 22.4, top: -24.2, irisRX: 15.4, irisRY: 18.2, bigR: 5.6, smallR: 2.7, starSparkle: 4.6 });
      s += openEye(uid, 191, 143, 'gold', { side: 1, rx: 18.6, ry: 22.4, top: -24.2, irisRX: 15.4, irisRY: 18.2, bigR: 5.6, smallR: 2.7, starSparkle: 4.6 });
    } else {
      s += openEye(uid, 129, 143, 'pink', { side: -1 });
      s += openEye(uid, 191, 143, 'gold', { side: 1 });
    }
    s += '</g>';
    return s;
  }

  function blush(uid, level, hatch) {
    var s = '<g class="hk-blush">';
    s += '<ellipse cx="108" cy="164" rx="14.5" ry="7.5" fill="url(#' + uid + 'blush)" opacity="' + level + '"/>';
    s += '<ellipse cx="212" cy="164" rx="14.5" ry="7.5" fill="url(#' + uid + 'blush)" opacity="' + level + '"/>';
    if (hatch) {
      var one = function (x) {
        return '<path d="M ' + (x - 5) + ' 160 L ' + (x - 2.5) + ' 168 M ' + x + ' 159.4 L ' + (x + 2.5) + ' 167.4 M ' + (x + 5) + ' 160 L ' + (x + 7.5) + ' 168" fill="none" stroke="#ff6f96" stroke-width="1.9" stroke-linecap="round" opacity=".8"/>';
      };
      s += one(107) + one(211);
    }
    s += '</g>';
    return s;
  }

  function mouth(state) {
    var line = 'fill="none" stroke="#a2455c" stroke-width="2.8" stroke-linecap="round"';
    if (state === 'chatting') {
      return '<g class="hk-mouth">' +
        '<path d="M 151 169 Q 160 166 169 169 Q 168 179 160 181 Q 152 179 151 169 Z" fill="#8e3050" stroke="#7a2a46" stroke-width="2" stroke-linejoin="round"/>' +
        '<path d="M 154 177 Q 160 174 166 177 Q 164 181 160 181 Q 156 181 154 177 Z" fill="#ff9db2"/>' +
        '<path d="M 154 169.6 Q 160 168 166 169.6 L 165.2 172 Q 160 170.6 154.8 172 Z" fill="#fff" opacity=".95"/>' +
        '</g>';
    }
    if (state === 'focus') {
      return '<g class="hk-mouth">' +
        '<path d="M 150 172 Q 160 177 170 173" ' + line + '/>' +
        '<path d="M 166.6 172.8 L 170.8 172.2 L 169.6 176.6 Z" fill="#fff" stroke="#7a2a46" stroke-width="1.2" stroke-linejoin="round"/>' +
        '<path d="M 155 182 Q 160 184 165 182" fill="none" stroke="#e6a2ab" stroke-width="1.8" stroke-linecap="round" opacity=".8"/>' +
        '</g>';
    }
    if (state === 'praise') {
      return '<g class="hk-mouth">' +
        '<path d="M 145 167 Q 160 163 175 167 Q 175 184 160 187 Q 145 184 145 167 Z" fill="#8e3050" stroke="#7a2a46" stroke-width="2" stroke-linejoin="round"/>' +
        '<path d="M 151 180 Q 160 176 169 180 Q 167 187 160 187 Q 153 187 151 180 Z" fill="#ff9db2"/>' +
        '<path d="M 148 168.2 Q 160 165 172 168.2 L 171.2 171 Q 160 168.2 148.8 171 Z" fill="#fff" opacity=".95"/>' +
        '</g>';
    }
    if (state === 'hiss') {
      return '<g class="hk-mouth">' +
        '<path d="M 148 168 Q 154 164.6 160 169.6 Q 166 164.6 172 168 Q 173 177 168 182 Q 160 186 152 182 Q 147 177 148 168 Z" fill="#8e3050" stroke="#7a2a46" stroke-width="2" stroke-linejoin="round"/>' +
        '<path d="M 152 177 Q 160 174 168 177 Q 166 184 160 185 Q 154 184 152 177 Z" fill="#ff9db2"/>' +
        '<path d="M 149.6 169.4 L 154.6 170.4 L 152 176.2 Z" fill="#fff" stroke="#7a2a46" stroke-width="1.3" stroke-linejoin="round"/>' +
        '<path d="M 170.4 169.4 L 165.4 170.4 L 168 176.2 Z" fill="#fff" stroke="#7a2a46" stroke-width="1.3" stroke-linejoin="round"/>' +
        '</g>';
    }
    if (state === 'remind') {
      return '<g class="hk-mouth">' +
        '<path d="M 150 168 Q 160 164 170 168 Q 172 179 160 183 Q 148 179 150 168 Z" fill="#8e3050" stroke="#7a2a46" stroke-width="2" stroke-linejoin="round"/>' +
        '<path d="M 153 177 Q 160 174 167 177 Q 166 182 160 183 Q 154 182 153 177 Z" fill="#ff9db2"/>' +
        '<path d="M 153 169 Q 160 167 167 169 L 166.2 171.6 Q 160 169.8 153.8 171.6 Z" fill="#fff" opacity=".95"/>' +
        '</g>';
    }
    // idle：柔和微笑 + 小下唇高光
    return '<g class="hk-mouth">' +
      '<path d="M 149 171 Q 160 179 171 171" ' + line + '/>' +
      '<path d="M 155 181 Q 160 183 165 181" fill="none" stroke="#e6a2ab" stroke-width="1.8" stroke-linecap="round" opacity=".75"/>' +
      '</g>';
  }

  // 四角星水晶发饰 + 垂星链（角色左耳旁 / 画面右侧）
  function ornament(uid) {
    var gold = 'url(#' + uid + 'gold)';
    var ice = 'url(#' + uid + 'ice)';
    var s = '<g class="hk-ornament">';
    // 垂链
    s += '<path d="M 249 108 Q 253 114 251 122" fill="none" stroke="#8a5a18" stroke-width="3.2" stroke-linecap="round"/>';
    s += '<path d="M 249 108 Q 253 114 251 122" fill="none" stroke="' + gold + '" stroke-width="1.7" stroke-linecap="round"/>';
    s += '<path d="M 252 127 L 254 136" fill="none" stroke="#8a5a18" stroke-width="2.8" stroke-linecap="round"/>';
    s += '<path d="M 252 127 L 254 136" fill="none" stroke="' + gold + '" stroke-width="1.4" stroke-linecap="round"/>';
    s += '<g transform="translate(251 122)"><path d="' + star4(9) + '" fill="' + gold + '" opacity=".4"/><path d="' + star4(5.4) + '" fill="' + ice + '" stroke="#c98a2e" stroke-width="1.8" stroke-linejoin="round"/></g>';
    s += '<g transform="translate(255 138)"><path d="' + star4(7.4) + '" fill="' + gold + '" opacity=".35"/><path d="' + star4(4.4) + '" fill="' + ice + '" stroke="#c98a2e" stroke-width="1.6" stroke-linejoin="round"/></g>';
    // 主星（四角切面水晶）
    var R = 23, w = 6.8, k = w * 0.7071;
    var starD = 'M 0 ' + r(-R) + ' L ' + r(k) + ' ' + r(-k) + ' L ' + R + ' 0 L ' + r(k) + ' ' + r(k) + ' L 0 ' + R + ' L ' + r(-k) + ' ' + r(k) + ' L ' + r(-R) + ' 0 L ' + r(-k) + ' ' + r(-k) + ' Z';
    s += '<g transform="translate(248 88) rotate(-8)">';
    s += '<path d="' + starD + '" fill="' + ice + '" stroke="#f2b33d" stroke-width="3" stroke-linejoin="round"/>';
    s += '<path d="M 0 0 L 0 ' + r(-R) + ' L ' + r(k) + ' ' + r(-k) + ' Z" fill="#ffffff" opacity=".58"/>';
    s += '<path d="M 0 0 L ' + R + ' 0 L ' + r(k) + ' ' + r(-k) + ' Z" fill="#ffffff" opacity=".22"/>';
    s += '<path d="M 0 0 L ' + R + ' 0 L ' + r(k) + ' ' + r(k) + ' Z" fill="#6a3fd0" opacity=".22"/>';
    s += '<path d="M 0 0 L 0 ' + R + ' L ' + r(k) + ' ' + r(k) + ' Z" fill="#ffffff" opacity=".34"/>';
    s += '<path d="M 0 0 L 0 ' + R + ' L ' + r(-k) + ' ' + r(k) + ' Z" fill="#6a3fd0" opacity=".2"/>';
    s += '<path d="M 0 0 L ' + r(-R) + ' 0 L ' + r(-k) + ' ' + r(k) + ' Z" fill="#ffffff" opacity=".22"/>';
    s += '<path d="M 0 0 L ' + r(-R) + ' 0 L ' + r(-k) + ' ' + r(-k) + ' Z" fill="#ffffff" opacity=".44"/>';
    s += '<path d="M 0 0 L 0 ' + r(-R) + ' L ' + r(-k) + ' ' + r(-k) + ' Z" fill="#ffffff" opacity=".28"/>';
    s += '<path d="' + star4(13) + '" fill="none" stroke="#fff8d8" stroke-width="1.6" stroke-linejoin="round" opacity=".8"/>';
    s += '<circle r="2.6" fill="#fff"/>';
    s += '</g>';
    // 伴星
    s += '<g transform="translate(228 104) rotate(12)"><path d="' + star4(6.6) + '" fill="' + gold + '" stroke="#c98a2e" stroke-width="1.6" stroke-linejoin="round"/></g>';
    s += '<g transform="translate(268 108) rotate(-14)"><path d="' + star4(7) + '" fill="' + ice + '" stroke="#c98a2e" stroke-width="1.6" stroke-linejoin="round"/></g>';
    s += '</g>';
    return s;
  }

  function head(state, uid) {
    var isHiss = state === 'hiss';
    var s = '<g class="hk-head">';
    s += isHiss ? earsFlat(uid) : earsNormal(uid);
    s += buns(uid);
    // 脸
    s += '<g class="hk-face">';
    s += '<path d="M 160 76 C 201 76 228 100 228 136 C 228 168 202 190 160 190 C 118 190 92 168 92 136 C 92 100 119 76 160 76 Z" fill="url(#' + uid + 'skin)" stroke="#4a2e4f" stroke-width="2.7" stroke-linejoin="round"/>';
    s += '<path d="M 104 120 C 112 104 130 94 160 94 C 190 94 208 104 216 120 C 200 110 180 106 160 106 C 140 106 120 110 104 120 Z" fill="#f3b9c4" opacity=".32"/>';
    s += '</g>';
    // 腮红
    var blushLevel = state === 'praise' ? 0.95 : state === 'hiss' ? 0.85 : state === 'remind' ? 0.65 : state === 'focus' ? 0.35 : 0.52;
    s += blush(uid, blushLevel, state === 'praise' || state === 'hiss');
    s += bangs(uid);
    s += sideLocks(uid);
    s += ahoge(uid);
    s += brows(state);
    s += eyes(state, uid);
    // 鼻子
    s += '<path d="M 157 158 Q 160 161 163 158" fill="none" stroke="#d18793" stroke-width="2" stroke-linecap="round" opacity=".9"/>';
    s += mouth(state);
    s += ornament(uid);
    s += '</g>';
    return s;
  }

  /* ------------------------------------------------------------------ *
   * 手部与道具
   * ------------------------------------------------------------------ */

  function ruffleCuff(uid, x, y, rot, scale) {
    scale = scale || 1;
    return '<g class="hk-cuff" transform="translate(' + x + ' ' + y + ') rotate(' + rot + ') scale(' + scale + ')">' +
      '<path d="M -12 -5 Q -14.5 0 -12 5 Q -8 8.5 -4 6.2 Q 0 9.2 4 6.2 Q 8 8.5 12 5 Q 14.5 0 12 -5 Q 8 -8.5 4 -6.2 Q 0 -9.2 -4 -6.2 Q -8 -8.5 -12 -5 Z" fill="url(#' + uid + 'white)" stroke="#3a3070" stroke-width="2.2" stroke-linejoin="round"/>' +
      '<path d="M -9.5 1.6 Q 0 5.6 9.5 1.6" fill="none" stroke="#c9bdf2" stroke-width="1.7" stroke-linecap="round"/>' +
      '<path d="M -10.5 -3.2 Q 0 0.6 10.5 -3.2" fill="none" stroke="#ffd77a" stroke-width="1.8" stroke-linecap="round"/>' +
      '</g>';
  }

  function puff(uid, x, y) {
    return '<g class="hk-puff" transform="translate(' + x + ' ' + y + ')">' +
      '<path d="M -13 -3 C -15.5 -10 -9 -15.5 -1 -14.5 C 8 -15.5 15 -10 13 -3 C 15.5 3 11 9 5 8.5 C 2 12.5 -5 11.5 -8 8 C -14 8 -15.5 2 -13 -3 Z" fill="url(#' + uid + 'white)" stroke="#3a3070" stroke-width="2.3" stroke-linejoin="round"/>' +
      '<path d="M -8 2.5 Q 0 7.5 8 2.5" fill="none" stroke="#c9bdf2" stroke-width="1.9" stroke-linecap="round"/>' +
      '<path d="M -7 6.5 Q 0 10 7 6.5" fill="none" stroke="#c9bdf2" stroke-width="1.6" stroke-linecap="round" opacity=".8"/>' +
      '</g>';
  }

  // 张开的手（挥手 / 托腮 / 猫爪）；fingers 指向局部 -y，手腕在 (0,9)
  function handOpen(x, y, rot, s) {
    s = s == null ? 1 : s;
    var fill = '#ffe8e0';
    var out = '#4a2e4f';
    var fingers = [
      [-6.6, -5, -8.0, -12.2, 4.2],
      [-2.4, -7, -2.8, -15.4, 4.5],
      [2.2, -7, 2.6, -16.2, 4.7],
      [6.4, -5.4, 7.9, -13.4, 4.5]
    ];
    var under = '';
    var over = '';
    for (var i = 0; i < fingers.length; i++) {
      var f = fingers[i];
      under += '<path d="M ' + f[0] + ' ' + f[1] + ' L ' + f[2] + ' ' + f[3] + '" stroke="' + out + '" stroke-width="' + (f[4] + 4.2) + '" stroke-linecap="round"/>';
      over += '<path d="M ' + f[0] + ' ' + f[1] + ' L ' + f[2] + ' ' + f[3] + '" stroke="' + fill + '" stroke-width="' + f[4] + '" stroke-linecap="round"/>';
    }
    var palm = 'M -8.4 6 C -10.2 1.5 -9.8 -4 -6.6 -7.2 C -3.8 -9.8 3.8 -9.8 6.6 -7.2 C 9.8 -4 10.2 1.5 8.4 6 C 6 10.6 -6 10.6 -8.4 6 Z';
    return '<g class="hk-hand" transform="translate(' + x + ' ' + y + ') rotate(' + rot + ') scale(' + s + ')">' +
      '<g fill="none">' + under + '</g>' +
      '<g fill="none">' + over + '</g>' +
      '<path d="' + palm + '" fill="' + fill + '" stroke="' + out + '" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M -7.6 1.4 C -11.4 2.2 -13.2 -1 -11.4 -4.2 C -10 -6 -7.4 -5.6 -6.2 -3.6" fill="' + fill + '" stroke="' + out + '" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M -3.4 3.6 Q 0 5.4 3.6 3.4" fill="none" stroke="#e0a0a6" stroke-width="1.5" stroke-linecap="round"/>' +
      '</g>';
  }

  // 竖起食指（思考抬手指）
  function handPoint(x, y, rot, s) {
    s = s == null ? 1 : s;
    var fill = '#ffe8e0';
    var out = '#4a2e4f';
    return '<g class="hk-hand" transform="translate(' + x + ' ' + y + ') rotate(' + rot + ') scale(' + s + ')">' +
      '<path d="M 1.6 -4 L 2.4 -17.6" stroke="' + out + '" stroke-width="9.6" stroke-linecap="round"/>' +
      '<path d="M 1.6 -4 L 2.4 -17.6" stroke="' + fill + '" stroke-width="5.6" stroke-linecap="round"/>' +
      '<path d="M -8.8 5.4 C -10.4 1 -9.8 -4.4 -6.4 -7.4 C -3.8 -9.6 4.6 -9.4 7.2 -6.6 C 9.8 -3.8 9.8 1.8 8.2 5.6 C 5.6 10.4 -6.2 10.4 -8.8 5.4 Z" fill="' + fill + '" stroke="' + out + '" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M -3.6 -6.8 Q -2.2 -3.4 -3.8 -0.8 M 2.6 -6.4 Q 3.6 -3.4 2.6 -0.8 M 7.0 -4.4 Q 8.4 -2.2 7.6 0.4" fill="none" stroke="' + out + '" stroke-width="1.9" stroke-linecap="round" opacity=".9"/>' +
      '<path d="M -7.4 1.4 C -11.2 2.2 -13 -1 -11.2 -4.2 C -9.8 -6 -7.2 -5.6 -6 -3.6" fill="' + fill + '" stroke="' + out + '" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M -3.2 3.8 Q 0 5.6 3.8 3.6" fill="none" stroke="#e0a0a6" stroke-width="1.5" stroke-linecap="round"/>' +
      '</g>';
  }

  // 握持的手（握教鞭 / 小本子 / 闹钟边 / 铃铛）
  function handGrip(x, y, rot, s) {
    s = s == null ? 1 : s;
    var fill = '#ffe8e0';
    var out = '#4a2e4f';
    return '<g class="hk-hand" transform="translate(' + x + ' ' + y + ') rotate(' + rot + ') scale(' + s + ')">' +
      '<path d="M -8.6 5.4 C -10.6 0.6 -9.8 -4.6 -6.2 -7.4 C -3.4 -9.6 4.2 -9.6 7.0 -7.0 C 9.8 -4.2 10.2 1.6 8.2 5.8 C 5.6 10.6 -6 10.6 -8.6 5.4 Z" fill="' + fill + '" stroke="' + out + '" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M -5.6 -3.2 Q -1.4 -5.6 2.8 -4.0 M -5.4 0.4 Q -1.2 -1.6 3.4 0.2" fill="none" stroke="' + out + '" stroke-width="1.8" stroke-linecap="round" opacity=".85"/>' +
      '<path d="M -7.6 2.6 C -11.4 3.6 -13.6 0.6 -12.2 -2.6 C -11 -5.0 -8.2 -4.8 -6.8 -2.6" fill="' + fill + '" stroke="' + out + '" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M -3.4 4.4 Q 0 6.2 3.8 4.2" fill="none" stroke="#e0a0a6" stroke-width="1.5" stroke-linecap="round"/>' +
      '</g>';
  }

  // 星光教鞭（focus）
  function wand(uid) {
    var gold = 'url(#' + uid + 'gold)';
    var ice = 'url(#' + uid + 'ice)';
    return '<g class="hk-wand">' +
      '<path d="M 222 248 L 268 176" fill="none" stroke="#2b2462" stroke-width="8.4" stroke-linecap="round"/>' +
      '<path d="M 222 248 L 268 176" fill="none" stroke="' + gold + '" stroke-width="5.2" stroke-linecap="round"/>' +
      '<path d="M 230 236 L 236 227" fill="none" stroke="#fff6cf" stroke-width="2" stroke-linecap="round" opacity=".85"/>' +
      '<circle cx="268" cy="176" r="6.4" fill="' + gold + '" stroke="#7a4a14" stroke-width="2.2"/>' +
      '<g class="hk-wand-star"><g transform="translate(275 163) rotate(8)">' +
        '<path d="' + star4(21) + '" fill="' + ice + '" opacity=".35"/>' +
        '<path d="' + star4(14) + '" fill="' + ice + '" stroke="#f2b33d" stroke-width="2.8" stroke-linejoin="round"/>' +
        '<path d="' + star4(7) + '" fill="#ffffff" opacity=".85"/>' +
        '<circle r="2.4" fill="#fff"/>' +
      '</g></g>' +
      '</g>';
  }

  // 星空小本子（focus）
  function notebook(uid) {
    var gold = 'url(#' + uid + 'gold)';
    var ice = 'url(#' + uid + 'ice)';
    return '<g class="hk-notebook"><g transform="translate(99 268) rotate(-10)">' +
      '<rect x="-18" y="-24" width="38" height="48" rx="5" fill="#fff8ee" stroke="#2a2156" stroke-width="2.4"/>' +
      '<rect x="-23" y="-25" width="38" height="48" rx="5" fill="url(#' + uid + 'skirt)" stroke="#2a2156" stroke-width="2.6"/>' +
      '<rect x="-19.5" y="-21" width="31" height="40" rx="3" fill="none" stroke="' + gold + '" stroke-width="1.6"/>' +
      '<path d="M -15 -12 L -6 -12 M -15 -7 L -6 -7 M -15 -2 L -10 -2" fill="none" stroke="#8f88d8" stroke-width="1.9" stroke-linecap="round" opacity=".9"/>' +
      '<g transform="translate(-4 10)"><path d="' + star4(9) + '" fill="' + ice + '" opacity=".35"/><path d="' + star4(6.4) + '" fill="' + ice + '" stroke="#ffd77a" stroke-width="1.8" stroke-linejoin="round"/></g>' +
      '<path d="M -9 24 L -9 32 L -6 29 L -3 32 L -3 24 Z" fill="#ff9fd4" stroke="#c74a92" stroke-width="1.4" stroke-linejoin="round"/>' +
      '<circle cx="-21" cy="-23" r="2.4" fill="#ffd77a"/>' +
      '</g></g>';
  }

  // 小闹钟（remind）
  function alarmClock(uid) {
    var gold = 'url(#' + uid + 'gold)';
    return '<g class="hk-clock"><g transform="translate(102 270)">' +
      // 小脚
      '<path d="M -16 24 L -21 33 L -12 33 Z" fill="' + gold + '" stroke="#7a4a14" stroke-width="2.2" stroke-linejoin="round"/>' +
      '<path d="M 16 24 L 21 33 L 12 33 Z" fill="' + gold + '" stroke="#7a4a14" stroke-width="2.2" stroke-linejoin="round"/>' +
      // 双铃
      '<path d="M -27 -18 Q -27 -30 -18 -31 Q -9 -30 -9 -18 Z" fill="' + gold + '" stroke="#7a4a14" stroke-width="2.2" stroke-linejoin="round"/>' +
      '<path d="M 9 -18 Q 9 -30 18 -31 Q 27 -30 27 -18 Z" fill="' + gold + '" stroke="#7a4a14" stroke-width="2.2" stroke-linejoin="round"/>' +
      '<circle cx="0" cy="-34" r="3.4" fill="' + gold + '" stroke="#7a4a14" stroke-width="1.8"/>' +
      '<path d="M 0 -31 L 0 -26" fill="none" stroke="#7a4a14" stroke-width="2.6"/>' +
      '<path d="M -23 -24 Q -21 -29 -17 -29 M 23 -24 Q 21 -29 17 -29" fill="none" stroke="#fff3c4" stroke-width="2" stroke-linecap="round" opacity=".85"/>' +
      // 表身
      '<circle r="27" fill="' + gold + '" stroke="#7a4a14" stroke-width="2.6"/>' +
      '<circle r="21" fill="#fff8ef" stroke="#c9993f" stroke-width="1.6"/>' +
      // 刻度
      '<path d="M 0 -18 L 0 -15 M 18 0 L 15 0 M 0 18 L 0 15 M -18 0 L -15 0" fill="none" stroke="#6a4a8a" stroke-width="2.2" stroke-linecap="round"/>' +
      '<path d="M 12 -12 L 10 -10 M 12 12 L 10 10 M -12 12 L -10 10 M -12 -12 L -10 -10" fill="none" stroke="#6a4a8a" stroke-width="1.6" stroke-linecap="round" opacity=".7"/>' +
      // 指针（约 7:00 => 提醒起床）
      '<path d="M 0 0 L -7.5 8.5" fill="none" stroke="#33295f" stroke-width="3.6" stroke-linecap="round"/>' +
      '<path d="M 0 0 L 0 -11.5" fill="none" stroke="#33295f" stroke-width="2.8" stroke-linecap="round"/>' +
      '<circle r="3.2" fill="#ff8fc4" stroke="#7a4a14" stroke-width="1.6"/>' +
      '<path d="M -15 -13 Q -11 -18 -6 -19" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" opacity=".65"/>' +
      '</g></g>';
  }

  // 金色小铃铛（remind 举起摇铃）
  function handBell(uid) {
    var gold = 'url(#' + uid + 'gold)';
    return '<g class="hk-bell">' +
      '<path d="M 246 170 Q 250 159 257 166" fill="none" stroke="#7a4a14" stroke-width="5" stroke-linecap="round"/>' +
      '<path d="M 246 170 Q 250 159 257 166" fill="none" stroke="' + gold + '" stroke-width="2.8" stroke-linecap="round"/>' +
      '<path d="M 240 190 Q 240 174 254 172 Q 268 174 268 190 Q 268 194 264 194 L 244 194 Q 240 194 240 190 Z" fill="' + gold + '" stroke="#7a4a14" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M 245 186 Q 247 178 253 176" fill="none" stroke="#fff3c4" stroke-width="2.4" stroke-linecap="round" opacity=".85"/>' +
      '<path d="M 242 193 Q 254 198 266 193" fill="none" stroke="#b37414" stroke-width="2" stroke-linecap="round" opacity=".8"/>' +
      '<circle cx="254" cy="198" r="4.4" fill="' + gold + '" stroke="#7a4a14" stroke-width="2"/>' +
      '</g>';
  }

  /* ------------------------------------------------------------------ *
   * 手臂 + 手持道具（画在头部之后，抬起的手在头发前面）
   * ------------------------------------------------------------------ */

  function arms(state, uid) {
    var s = '';
    var SK = '#ffe8e0';
    var skinArm = function (d) { return tube(d, 11.2, SK, '#4a2e4f', 2.0); };
    var sleeve = function (d) { return tube(d, 12.8, '#2b267c', '#221b52', 2.2); };

    if (state === 'chatting') {
      // 画面左：托腮手
      s += skinArm('M 124 226 Q 110 236 103 247');
      s += sleeve('M 103 247 Q 99 228 97 204');
      s += ruffleCuff(uid, 97, 201, 6, 0.96);
      s += handOpen(99, 186, -3, 0.98);
      s += puff(uid, 125, 222);
      // 画面右：抬手指（食指朝上）
      s += skinArm('M 196 226 Q 209 234 216 246');
      s += sleeve('M 216 246 Q 216 231 212 215');
      s += ruffleCuff(uid, 212, 213, -8, 0.96);
      s += handPoint(211, 201, -8, 1.0);
      s += puff(uid, 195, 222);
    } else if (state === 'focus') {
      // 画面左：托着小本子
      s += skinArm('M 124 226 Q 108 234 100 250');
      s += sleeve('M 100 250 Q 101 258 108 265');
      s += ruffleCuff(uid, 109, 266, -40, 0.92);
      s += notebook(uid);
      s += handGrip(117, 271, 8, 0.96);
      s += puff(uid, 125, 222);
      // 画面右：握星光教鞭
      s += skinArm('M 196 226 Q 212 234 222 247');
      s += sleeve('M 222 247 Q 231 238 236 228');
      s += ruffleCuff(uid, 237, 227, 38, 0.92);
      s += wand(uid);
      s += handGrip(241, 219, 28, 0.98);
      s += puff(uid, 195, 222);
    } else if (state === 'praise') {
      // 双手高举欢呼
      s += skinArm('M 124 226 Q 108 226 96 218');
      s += sleeve('M 96 218 Q 88 208 84 199');
      s += ruffleCuff(uid, 84, 199, -34, 0.95);
      s += handOpen(79, 187, -22, 1.06);
      s += puff(uid, 125, 222);
      s += skinArm('M 196 226 Q 212 226 226 218');
      s += sleeve('M 226 218 Q 234 208 240 199');
      s += ruffleCuff(uid, 240, 199, 34, 0.95);
      s += handOpen(246, 187, 22, 1.06);
      s += puff(uid, 195, 222);
    } else if (state === 'hiss') {
      // 双手举爪
      s += skinArm('M 124 226 Q 106 228 93 230');
      s += sleeve('M 93 230 Q 85 222 80 211');
      s += ruffleCuff(uid, 80, 211, -34, 0.95);
      s += handOpen(74, 199, -30, 1.04);
      s += puff(uid, 125, 222);
      s += skinArm('M 196 226 Q 214 228 227 230');
      s += sleeve('M 227 230 Q 235 222 240 211');
      s += ruffleCuff(uid, 240, 211, 34, 0.95);
      s += handOpen(246, 199, 30, 1.04);
      s += puff(uid, 195, 222);
    } else if (state === 'remind') {
      // 画面左：抱着小闹钟
      s += skinArm('M 124 226 Q 108 234 100 250');
      s += sleeve('M 100 250 Q 106 258 116 266');
      s += ruffleCuff(uid, 117, 266, -42, 0.9);
      s += alarmClock(uid);
      s += handGrip(128, 273, 6, 0.98);
      s += puff(uid, 125, 222);
      // 画面右：举铃摇响
      s += skinArm('M 196 226 Q 214 218 226 206');
      s += sleeve('M 226 206 Q 233 196 238 185');
      s += ruffleCuff(uid, 239, 183, 34, 0.95);
      s += handBell(uid);
      s += handGrip(242, 170, 16, 1.0);
      s += puff(uid, 195, 222);
    } else {
      // idle：自然垂放
      s += skinArm('M 124 226 Q 112 238 108 256');
      s += sleeve('M 108 256 Q 104 266 102 281');
      s += ruffleCuff(uid, 102, 281, -8, 0.96);
      s += handOpen(100, 292, 176, 0.98);
      s += puff(uid, 125, 222);
      s += skinArm('M 196 226 Q 208 238 212 256');
      s += sleeve('M 212 256 Q 216 266 218 281');
      s += ruffleCuff(uid, 218, 281, 8, 0.96);
      s += handOpen(220, 292, 184, 0.98);
      s += puff(uid, 195, 222);
    }
    return '<g class="hk-arms">' + s + '</g>';
  }

  /* ------------------------------------------------------------------ *
   * 装饰：星屑 / 爱心 / 思考泡泡 / 怒气 / 音符 / 提醒线（全部在 data-hit 之外）
   * 每个装饰以 <g class="hk-decor-item" data-probe="x,y;..."> 包裹，便于命中自测。
   * ------------------------------------------------------------------ */

  function starDecor(uid, cx, cy, R, kind, delayCls) {
    var fill = kind === 'gold' ? 'url(#' + uid + 'gold)' : kind === 'pink' ? 'url(#' + uid + 'pinkStar)' : 'url(#' + uid + 'ice)';
    var stroke = kind === 'gold' ? '#c98a2e' : kind === 'pink' ? '#d8579f' : '#5b8be0';
    return '<g class="hk-decor-item hk-sparkle ' + (delayCls || '') + '" data-probe="' + cx + ',' + cy + '">' +
      '<g transform="translate(' + cx + ' ' + cy + ')">' +
      '<path d="' + star4(r(R * 1.65)) + '" fill="' + fill + '" opacity=".26"/>' +
      '<path d="' + star4(R) + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="1.7" stroke-linejoin="round"/>' +
      '<circle r="' + r(R * 0.17) + '" fill="#ffffff" opacity=".9"/>' +
      '</g></g>';
  }

  function heartDecor(uid, cx, cy, s, delayCls) {
    return '<g class="hk-decor-item hk-heart ' + (delayCls || '') + '" data-probe="' + cx + ',' + cy + '">' +
      '<g transform="translate(' + cx + ' ' + cy + ') scale(' + s + ')">' +
      '<path d="' + heartPath() + '" fill="url(#' + uid + 'pinkStar)" stroke="#d8579f" stroke-width="' + r(2.1 / s) + '" stroke-linejoin="round"/>' +
      '<path d="M -4.8 -5.4 Q -3.6 -8.4 -1.2 -8.2" fill="none" stroke="#fff" stroke-width="' + r(1.9 / s) + '" stroke-linecap="round" opacity=".9"/>' +
      '</g></g>';
  }

  function exclaimDecor(uid, cx, cy, s, kind, delayCls) {
    var fill = kind === 'gold' ? 'url(#' + uid + 'gold)' : kind === 'ice' ? 'url(#' + uid + 'ice)' : 'url(#' + uid + 'pinkStar)';
    var stroke = kind === 'gold' ? '#b37414' : kind === 'ice' ? '#4f7fd8' : '#c74a92';
    var bar = 'M -3.4 -13.6 Q -3.4 -16.4 0 -16.4 Q 3.4 -16.4 3.4 -13.6 L 2.3 1.2 Q 2.2 4.2 0 4.2 Q -2.2 4.2 -2.3 1.2 Z';
    var by = r(cy - 6.1 * s);
    var dy = r(cy + 9.8 * s);
    return '<g class="hk-decor-item hk-bang ' + (delayCls || '') + '" data-probe="' + cx + ',' + by + ';' + cx + ',' + dy + '">' +
      '<g transform="translate(' + cx + ' ' + cy + ') scale(' + s + ')">' +
      '<path d="' + bar + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="2.6" stroke-linejoin="round"/>' +
      '<circle cx="0" cy="9.8" r="3.3" fill="' + fill + '" stroke="' + stroke + '" stroke-width="2.4"/>' +
      '</g></g>';
  }

  function noteDecor(uid, cx, cy, s, kind, rot, delayCls) {
    var fill = kind === 'gold' ? 'url(#' + uid + 'gold)' : 'url(#' + uid + 'pinkStar)';
    var stroke = kind === 'gold' ? '#b37414' : '#c74a92';
    return '<g class="hk-decor-item hk-note ' + (delayCls || '') + '" data-probe="' + cx + ',' + cy + '">' +
      '<g transform="translate(' + cx + ' ' + cy + ') rotate(' + rot + ') scale(' + s + ')">' +
      '<path d="M 4 -2 L 4 -17 C 10 -16.5 13.5 -11.5 12.4 -5.5 C 10.4 -9.5 7.2 -11 4 -11 Z" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + r(2.2 / s) + '" stroke-linejoin="round"/>' +
      '<ellipse cx="0" cy="0" rx="5.2" ry="3.9" transform="rotate(-22)" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + r(2.2 / s) + '"/>' +
      '<path d="M 0.5 -5 Q 2.6 -7.4 5.2 -7" fill="none" stroke="#fff" stroke-width="' + r(1.6 / s) + '" stroke-linecap="round" opacity=".85"/>' +
      '</g></g>';
  }

  function dashDecor(x1, y1, x2, y2, kind, delayCls) {
    var color = kind === 'gold' ? '#ffd166' : '#9fe8ff';
    var mx = r((x1 + x2) / 2), my = r((y1 + y2) / 2);
    return '<g class="hk-decor-item hk-focus-line ' + (delayCls || '') + '" data-probe="' + mx + ',' + my + '">' +
      '<path d="M ' + x1 + ' ' + y1 + ' L ' + x2 + ' ' + y2 + '" fill="none" stroke="#2b2462" stroke-width="6.4" stroke-linecap="round" opacity=".55"/>' +
      '<path d="M ' + x1 + ' ' + y1 + ' L ' + x2 + ' ' + y2 + '" fill="none" stroke="' + color + '" stroke-width="3.2" stroke-linecap="round"/>' +
      '</g>';
  }

  function arcDecor(d, probe, delayCls) {
    return '<g class="hk-decor-item hk-arc ' + (delayCls || '') + '" data-probe="' + probe + '">' +
      '<path d="' + d + '" fill="none" stroke="#2b2462" stroke-width="6.4" stroke-linecap="round" opacity=".5"/>' +
      '<path d="' + d + '" fill="none" stroke="#ffe08a" stroke-width="3.2" stroke-linecap="round"/>' +
      '</g>';
  }

  function cloudDecor(uid, cx, cy, s) {
    var blobs = [[-20, 2, 15], [-6, -8, 18], [12, -4, 16], [22, 8, 11], [-4, 10, 15]];
    var circles = '';
    for (var i = 0; i < blobs.length; i++) {
      circles += '<circle cx="' + blobs[i][0] + '" cy="' + blobs[i][1] + '" r="' + blobs[i][2] + '"/>';
    }
    var probe = cx + ',' + cy + ';' + r(cx - 10 * s) + ',' + r(cy + 1 * s) + ';' + r(cx + 10 * s) + ',' + r(cy + 1 * s);
    return '<g class="hk-decor-item hk-bubble" data-probe="' + probe + '">' +
      '<g transform="translate(' + cx + ' ' + cy + ') scale(' + s + ')">' +
      '<g fill="#3a3070" stroke="#3a3070" stroke-width="6">' + circles + '</g>' +
      '<g fill="#fbf8ff">' + circles + '</g>' +
      '<g fill="#ffd9ee" opacity=".7"><circle cx="-8" cy="8" r="9"/><circle cx="10" cy="4" r="7"/></g>' +
      '<g class="hk-think-dots" fill="#6a5bd8">' +
        '<circle class="hk-think-dot hk-d1" cx="-11" cy="1" r="3.4"/>' +
        '<circle class="hk-think-dot hk-d2" cx="0" cy="1" r="3.4"/>' +
        '<circle class="hk-think-dot hk-d3" cx="11" cy="1" r="3.4"/>' +
      '</g>' +
      '</g></g>';
  }

  function angerDecor(cx, cy, s) {
    var arms = ['M -3 -3 Q -10 -3 -10 -10', 'M 3 -3 Q 10 -3 10 -10', 'M -3 3 Q -10 3 -10 10', 'M 3 3 Q 10 3 10 10'];
    var inner = '';
    var under = '';
    for (var i = 0; i < arms.length; i++) {
      inner += '<path d="' + arms[i] + '"/>';
      under += '<path d="' + arms[i] + '"/>';
    }
    var probe = [r(cx - 8.25 * s) + ',' + r(cy - 4.75 * s), r(cx + 8.25 * s) + ',' + r(cy - 4.75 * s), r(cx - 8.25 * s) + ',' + r(cy + 4.75 * s), r(cx + 8.25 * s) + ',' + r(cy + 4.75 * s)].join(';');
    return '<g class="hk-decor-item hk-anger" data-probe="' + probe + '">' +
      '<g transform="translate(' + cx + ' ' + cy + ') scale(' + s + ')">' +
      '<g fill="none" stroke="#7a1f4f" stroke-width="6.6" stroke-linecap="round">' + under + '</g>' +
      '<g fill="none" stroke="#ff5c96" stroke-width="3.2" stroke-linecap="round">' + inner + '</g>' +
      '<circle r="1.7" fill="#ff5c96"/>' +
      '</g></g>';
  }

  function decorFront(state, uid) {
    var s = '';
    if (state === 'idle') {
      // 双子星（金 + 冰蓝）与零星星屑
      s += starDecor(uid, 40, 82, 6.6, 'gold', 'hk-d1');
      s += starDecor(uid, 294, 80, 6.2, 'ice', 'hk-d2');
      s += starDecor(uid, 34, 198, 4.8, 'pink', 'hk-d3');
      s += starDecor(uid, 292, 300, 5.2, 'gold', 'hk-d2');
      s += starDecor(uid, 114, 22, 4.4, 'ice', 'hk-d4');
      s += starDecor(uid, 238, 20, 3.8, 'pink', 'hk-d1');
    } else if (state === 'chatting') {
      s += cloudDecor(uid, 44, 54, 0.92);
      s += '<g class="hk-decor-item hk-bubble-trail hk-d1" data-probe="68,84;77,94"><circle cx="68" cy="84" r="4.8" fill="#fbf8ff" stroke="#3a3070" stroke-width="2.2"/><circle cx="77" cy="94" r="3.3" fill="#fbf8ff" stroke="#3a3070" stroke-width="2"/></g>';
      s += starDecor(uid, 30, 118, 4.8, 'gold', 'hk-d2');
      s += starDecor(uid, 286, 168, 5.6, 'pink', 'hk-d3');
      s += starDecor(uid, 296, 118, 4.4, 'ice', 'hk-d1');
    } else if (state === 'focus') {
      s += dashDecor(34, 130, 52, 124, 'gold', 'hk-d1');
      s += dashDecor(30, 150, 46, 148, 'ice', 'hk-d2');
      s += dashDecor(34, 170, 48, 172, 'gold', 'hk-d3');
      s += dashDecor(288, 204, 298, 208, 'gold', 'hk-d2');
      s += dashDecor(286, 220, 296, 224, 'ice', 'hk-d3');
      s += starDecor(uid, 44, 100, 5.6, 'ice', 'hk-d1');
      s += starDecor(uid, 296, 142, 5.0, 'gold', 'hk-d2');
      s += starDecor(uid, 24, 284, 4.6, 'pink', 'hk-d4');
    } else if (state === 'praise') {
      s += heartDecor(uid, 48, 124, 1.22, 'hk-d1');
      s += heartDecor(uid, 272, 106, 1.06, 'hk-d2');
      s += heartDecor(uid, 292, 180, 0.86, 'hk-d3');
      s += heartDecor(uid, 38, 216, 0.8, 'hk-d4');
      s += starDecor(uid, 32, 78, 6.2, 'gold', 'hk-d1');
      s += starDecor(uid, 292, 140, 5.8, 'ice', 'hk-d2');
      s += starDecor(uid, 26, 282, 4.6, 'pink', 'hk-d3');
      s += starDecor(uid, 296, 312, 4.8, 'gold', 'hk-d4');
      s += starDecor(uid, 116, 22, 5.0, 'gold', 'hk-d2');
      s += starDecor(uid, 206, 20, 4.2, 'pink', 'hk-d3');
    } else if (state === 'hiss') {
      s += angerDecor(44, 138, 1.15);
      s += exclaimDecor(uid, 272, 108, 1.15, 'pink', 'hk-d1');
      s += exclaimDecor(uid, 285, 104, 1.08, 'pink', 'hk-d2');
      s += exclaimDecor(uid, 28, 200, 0.95, 'pink', 'hk-d3');
      s += starDecor(uid, 296, 162, 6.2, 'pink', 'hk-d1');
      s += starDecor(uid, 26, 316, 5.0, 'ice', 'hk-d2');
    } else if (state === 'remind') {
      s += exclaimDecor(uid, 280, 62, 1.35, 'gold', 'hk-d1');
      s += exclaimDecor(uid, 40, 86, 1.05, 'gold', 'hk-d2');
      s += noteDecor(uid, 40, 152, 1.06, 'gold', -8, 'hk-d1');
      s += noteDecor(uid, 286, 146, 1.0, 'pink', 8, 'hk-d2');
      s += arcDecor('M 270 162 Q 278 172 275 184', '276,172', 'hk-d1');
      s += arcDecor('M 278 156 Q 290 170 284 188', '285.5,171', 'hk-d2');
      s += starDecor(uid, 34, 200, 4.6, 'gold', 'hk-d3');
      s += starDecor(uid, 298, 300, 5.0, 'pink', 'hk-d4');
      s += starDecor(uid, 298, 190, 4.2, 'ice', 'hk-d1');
      s += starDecor(uid, 114, 22, 4.6, 'ice', 'hk-d2');
    }
    return '<g class="hk-decor" data-decor="front">' + s + '</g>';
  }

  /* ------------------------------------------------------------------ *
   * 渲染入口
   * ------------------------------------------------------------------ */

  function render(state) {
    var s = normalizeState(state);
    var uid = 'hk' + (++seq) + '-';
    return [
      '<svg class="pet-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 380" width="100%" height="100%" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Hakimi 桌宠 · ' + STATE_LABELS[s] + '" data-state="' + s + '" data-art="hakimi" focusable="false">',
      defs(uid),
      '<g class="hk-decor hk-decor-back" data-decor="back" data-probe="160,358"><ellipse class="hk-shadow" cx="160" cy="358" rx="66" ry="8.5" fill="url(#' + uid + 'shadow)"/></g>',
      '<g class="hk-char" data-hit="body">',
      backHair(uid),
      tail(s, uid),
      legs(uid),
      skirt(uid),
      torso(uid),
      head(s, uid),
      arms(s, uid),
      '</g>',
      decorFront(s, uid),
      '</svg>'
    ].join('');
  }

  var api = {
    version: ART_VERSION,
    STATES: STATES,
    STATE_LABELS: STATE_LABELS,
    render: render,
    normalizeState: normalizeState
  };

  if (global) {
    global.HakimiArt = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this);
