/* dither.js —— 六色 E6 抖动与 4bpp 打包
 * 与固件契约：800×480，4bpp，每字节 2 像素（高半字节为左侧偶数像素），
 * 行字节数 400，全帧 192000 字节。
 *
 * 六色墨水屏的难点不在于"找最近色"，而在于调色板里没有灰：
 *   1) 中性色只能靠黑+白像素混合表达，必须禁止彩色参与，否则灰会发绿；
 *   2) 误差扩散会把像素值推离原色，色相一漂就会解锁补色，
 *      导致墨绿森林里冒出红蓝噪点。
 * 解法：在抖动之前，按**源像素**的饱和度与色相预计算"允许使用的墨"位掩码，
 * 扩散过程中只在该掩码内选择，色相就再也漂不走了。
 */

var Dither = (function () {
  'use strict';

  /* ================= 扩展抖动算法（HSL + Lab 选色） =================
   * 移植自 FrameFilm 的 convert.js / film_convert.py：FS / Atkinson / Stucki /
   * Jarvis / Gamma 感知 / 4×4 Bayer / 边缘感知 / 智能自适应。
   * 选色走 HSL 匹配 + Lab 中性色校正，与上面的色相掩码是两套独立机制：
   * 原有 fs/sierra/bayer/none 继续用掩码防漂色，扩展算法用原生选色。
   * 输出仍是本项目的 0黑1白2黄3红4蓝5绿 索引，预览照旧用上面的观感色。
   */
  var FF_RGB = [
    [0, 0, 0], [255, 255, 255], [255, 255, 0],
    [255, 0, 0], [0, 0, 255], [41, 204, 20]
  ];

  function clamp255(v) { return v < 0 ? 0 : v > 255 ? 255 : v; }

  function ffHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    var d = mx - mn, h = 0, s = 0, l = (mx + mn) / 2;
    if (d !== 0) {
      s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      if (mx === r) h = ((g - b) / d + (g < b ? 6 : 0));
      else if (mx === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
    }
    return { h: h, s: s, l: l };
  }

  function labF(t) {
    return t > 0.008856 ? Math.pow(t, 1 / 3) : 7.787 * t + 16 / 116;
  }
  function ffLab(r, g, b) {
    var v = function (c) {
      c /= 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    var rr = v(r), gg = v(g), bb = v(b);
    var x = labF((rr * 0.4124 + gg * 0.3576 + bb * 0.1805) / 0.95047);
    var y = labF(rr * 0.2126 + gg * 0.7152 + bb * 0.0722);
    var z = labF((rr * 0.0193 + gg * 0.1192 + bb * 0.9505) / 1.08883);
    return { l: 116 * y - 16, a: 500 * (x - y), b: 200 * (y - z) };
  }
  function labDist(a, b) {
    var dl = a.l - b.l, da = a.a - b.a, db = a.b - b.b;
    return Math.sqrt(dl * dl + da * da + db * db);
  }
  var FF_HSL = FF_RGB.map(function (c) { return ffHsl(c[0], c[1], c[2]); });
  var FF_LAB = FF_RGB.map(function (c) { return ffLab(c[0], c[1], c[2]); });

  function ffClosest(r, g, b) {
    var inH = ffHsl(r, g, b);
    if (inH.s < 0.12) return inH.l > 0.5 ? 1 : 0;
    var best = 0, bd = Infinity;
    for (var i = 2; i < 6; i++) {
      var dh = Math.abs(inH.h - FF_HSL[i].h);
      if (dh > 180) dh = 360 - dh;
      var dist = dh + Math.abs(inH.s - FF_HSL[i].s) * 120 +
                 Math.abs(inH.l - FF_HSL[i].l) * 80;
      if (dist < bd) { bd = dist; best = i; }
    }
    var li = ffLab(r, g, b);
    var db0 = labDist(li, FF_LAB[0]), db1 = labDist(li, FF_LAB[1]);
    var dn = Math.min(db0, db1), neutral = db0 < db1 ? 0 : 1;
    return dn < labDist(li, FF_LAB[best]) * 0.45 ? neutral : best;
  }

  /* 5bit/通道最近色查表：智能自适应的候选试跑要反复量化，逐点算 Lab 太慢 */
  var FF_LUT = null;
  function ffLut() {
    if (FF_LUT) return FF_LUT;
    var lut = new Uint8Array(32768);
    for (var i = 0; i < 32768; i++) {
      lut[i] = ffClosest(((i >> 10) & 31) * 8 + 4,
                         ((i >> 5) & 31) * 8 + 4, (i & 31) * 8 + 4);
    }
    FF_LUT = lut;
    return lut;
  }
  function lutIdx(r, g, b) {
    return (((clamp255(r) >> 3) & 31) << 10) |
           (((clamp255(g) >> 3) & 31) << 5) | ((clamp255(b) >> 3) & 31);
  }

  var FF_KERNELS = {
    'ff-fs':       { o: [[1,0,7],[-1,1,3],[0,1,5],[1,1,1]], div: 16, self: false },
    'ff-atkinson': { o: [[1,0,1],[2,0,1],[-1,1,1],[0,1,1],[1,1,1],[0,2,1]], div: 8, self: true },
    'ff-stucki':   { o: [[1,0,8],[2,0,4],[-2,1,2],[-1,1,4],[0,1,8],[1,1,4],[2,1,2],[-2,2,1],[-1,2,2],[0,2,4],[1,2,2],[2,2,1]], div: 42, self: false },
    'ff-jarvis':   { o: [[1,0,7],[2,0,5],[-2,1,3],[-1,1,5],[0,1,7],[1,1,5],[2,1,3],[-2,2,1],[-1,2,3],[0,2,5],[1,2,3],[2,2,1]], div: 48, self: true }
  };

  function ffDiffuse(buf, w, h, strength, kernel, lut) {
    var px = new Float32Array(w * h * 3);
    px.set(buf);
    var out = new Uint8Array(w * h);
    var fac = kernel.o.map(function (e) { return [e[0], e[1], e[2] / kernel.div]; });
    var self = kernel.self;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var i = y * w + x, j = i * 3;
        var r = px[j], g = px[j + 1], b = px[j + 2];
        var c = lut ? lut[lutIdx(r, g, b)]
                    : ffClosest(clamp255(r) | 0, clamp255(g) | 0, clamp255(b) | 0);
        if (self) out[i] = c;
        var er = (r - FF_RGB[c][0]) * strength;
        var eg = (g - FF_RGB[c][1]) * strength;
        var eb = (b - FF_RGB[c][2]) * strength;
        for (var k = 0; k < fac.length; k++) {
          var nx = x + fac[k][0], ny = y + fac[k][1];
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var nj = (ny * w + nx) * 3, f = fac[k][2];
          px[nj]     = clamp255(px[nj] + er * f);
          px[nj + 1] = clamp255(px[nj + 1] + eg * f);
          px[nj + 2] = clamp255(px[nj + 2] + eb * f);
        }
      }
    }
    if (!self) {
      for (var q = 0; q < w * h; q++) {
        var m = q * 3;
        out[q] = lut ? lut[lutIdx(px[m], px[m + 1], px[m + 2])]
                     : ffClosest(clamp255(px[m]) | 0, clamp255(px[m + 1]) | 0,
                                 clamp255(px[m + 2]) | 0);
      }
    }
    return out;
  }

  /* Gamma 感知：量化按感知色，误差在线性空间累积 */
  var S2L = new Float32Array(256), L2S = new Uint8Array(256);
  (function () {
    for (var i = 0; i < 256; i++) {
      var v = i / 255;
      S2L[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    }
    for (var k = 0; k < 256; k++) {
      var c = k / 255;
      L2S[k] = Math.round((c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055) * 255);
    }
  })();
  function linOf(v) { return S2L[clamp255(v) | 0]; }
  function ffGamma(buf, w, h, strength) {
    var lin = new Float32Array(w * h * 3);
    for (var i = 0; i < lin.length; i++) lin[i] = linOf(buf[i]);
    var out = new Uint8Array(w * h);
    var W = [[1,0,7],[-1,1,3],[0,1,5],[1,1,1]];
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var p = y * w + x, j = p * 3;
        var c = ffClosest(L2S[clamp255(lin[j] * 255) | 0],
                          L2S[clamp255(lin[j + 1] * 255) | 0],
                          L2S[clamp255(lin[j + 2] * 255) | 0]);
        out[p] = c;
        var er = (lin[j] - S2L[FF_RGB[c][0]]) * strength;
        var eg = (lin[j + 1] - S2L[FF_RGB[c][1]]) * strength;
        var eb = (lin[j + 2] - S2L[FF_RGB[c][2]]) * strength;
        for (var k = 0; k < 4; k++) {
          var nx = x + W[k][0], ny = y + W[k][1];
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var nj = (ny * w + nx) * 3, f = W[k][2] / 16;
          lin[nj]     = Math.max(0, lin[nj] + er * f);
          lin[nj + 1] = Math.max(0, lin[nj + 1] + eg * f);
          lin[nj + 2] = Math.max(0, lin[nj + 2] + eb * f);
        }
      }
    }
    return out;
  }

  var BAYER4 = [0,8,2,10, 12,4,14,6, 3,11,1,9, 15,7,13,5];
  function ffBayer(buf, w, h, strength) {
    var out = new Uint8Array(w * h);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var i = y * w + x, j = i * 3;
        var t = (BAYER4[(y & 3) * 4 + (x & 3)] - 8) * strength;
        out[i] = ffClosest(clamp255(buf[j] + t) | 0,
                           clamp255(buf[j + 1] + t) | 0,
                           clamp255(buf[j + 2] + t) | 0);
      }
    }
    return out;
  }

  function sobelGray(g, w, h) {
    var e = new Float32Array(w * h), mx = 0;
    for (var y = 1; y < h - 1; y++) {
      for (var x = 1; x < w - 1; x++) {
        var i = y * w + x;
        var gx = -g[i-w-1] - 2*g[i-1] - g[i+w-1] + g[i-w+1] + 2*g[i+1] + g[i+w+1];
        var gy = -g[i-w-1] - 2*g[i-w] - g[i-w+1] + g[i+w-1] + 2*g[i+w] + g[i+w+1];
        var v = Math.sqrt(gx * gx + gy * gy) / 255;
        e[i] = v; if (v > mx) mx = v;
      }
    }
    if (mx > 0) for (var k = 0; k < e.length; k++) e[k] /= mx;
    return e;
  }
  function grayOfRgb(buf, w, h) {
    var g = new Float32Array(w * h);
    for (var i = 0; i < g.length; i++) {
      g[i] = buf[i*3] * 0.299 + buf[i*3+1] * 0.587 + buf[i*3+2] * 0.114;
    }
    return g;
  }
  function ffAdaptive(buf, w, h, strength) {
    var edge = sobelGray(grayOfRgb(buf, w, h), w, h);
    var px = new Float32Array(w * h * 3); px.set(buf);
    var out = new Uint8Array(w * h);
    var W = [[1,0,7],[-1,1,3],[0,1,5],[1,1,1]];
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var p = y * w + x, j = p * 3;
        var r = px[j], g = px[j+1], b = px[j+2];
        var c = ffClosest(clamp255(r)|0, clamp255(g)|0, clamp255(b)|0);
        out[p] = c;
        var eff = strength * (1 - 0.7 * edge[p]);
        var er = (r - FF_RGB[c][0]) * eff;
        var eg = (g - FF_RGB[c][1]) * eff;
        var eb = (b - FF_RGB[c][2]) * eff;
        for (var k = 0; k < 4; k++) {
          var nx = x + W[k][0], ny = y + W[k][1];
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          var nj = (ny * w + nx) * 3, f = W[k][2] / 16;
          px[nj]   = clamp255(px[nj] + er*f);
          px[nj+1] = clamp255(px[nj+1] + eg*f);
          px[nj+2] = clamp255(px[nj+2] + eb*f);
        }
      }
    }
    return out;
  }

  function ffEvaluate(orig, dith, oEdges, w, h) {
    var n = w * h, labSum = 0;
    for (var i = 0; i < n; i++) {
      var j = i * 3;
      labSum += labDist(ffLab(orig[j], orig[j+1], orig[j+2]), FF_LAB[dith[i]]);
    }
    var g = new Float32Array(n);
    for (var q = 0; q < n; q++) {
      g[q] = FF_RGB[dith[q]][0]*0.299 + FF_RGB[dith[q]][1]*0.587 + FF_RGB[dith[q]][2]*0.114;
    }
    var dEdges = sobelGray(g, w, h);
    var corr = 0, oe = 0, de = 0;
    for (var k = 0; k < n; k++) {
      corr += oEdges[k] * dEdges[k];
      oe += oEdges[k] * oEdges[k];
      de += dEdges[k] * dEdges[k];
    }
    var edgePres = (oe > 0 && de > 0) ? corr / Math.sqrt(oe * de) : 0;
    var cnt = [0,0,0,0,0,0], used = 0;
    for (var m = 0; m < n; m++) cnt[dith[m]]++;
    for (var c = 0; c < 6; c++) if (cnt[c] > 0) used++;
    var entropy = 0;
    for (var c2 = 0; c2 < 6; c2++) {
      if (cnt[c2] > 0) { var p = cnt[c2] / n; entropy -= p * Math.log(p) / Math.LN2; }
    }
    var maxEnt = used > 1 ? Math.log(used) / Math.LN2 : 0;
    var balance = maxEnt > 0 ? entropy / maxEnt : 0;
    return (labSum / n) * 0.4 + (1 - edgePres) * 80 * 0.35 + (1 - balance) * 30 * 0.25;
  }
  function ffSmart(buf, w, h) {
    var ew = Math.max(30, Math.floor(w / 3)), eh = Math.max(30, Math.floor(h / 3));
    while (ew * eh > 12000) { ew = Math.ceil(ew / 2); eh = Math.ceil(eh / 2); }
    ew = Math.max(16, ew); eh = Math.max(16, eh);
    var small = new Float32Array(ew * eh * 3);
    for (var y = 0; y < eh; y++) {
      for (var x = 0; x < ew; x++) {
        var sx = Math.min(w - 1, Math.floor(x * w / ew));
        var sy = Math.min(h - 1, Math.floor(y * h / eh));
        var si = (sy * w + sx) * 3, di = (y * ew + x) * 3;
        small[di] = buf[si]; small[di+1] = buf[si+1]; small[di+2] = buf[si+2];
      }
    }
    var bright = 0, satSum = 0;
    for (var i = 0; i < ew * eh; i++) {
      var r = small[i*3], g = small[i*3+1], b = small[i*3+2];
      bright += r*0.299 + g*0.587 + b*0.114;
      var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      satSum += mx > 0 ? (mx - mn) / mx : 0;
    }
    bright = bright / (ew * eh) / 255; satSum /= ew * eh;
    var oEdges = sobelGray(grayOfRgb(small, ew, eh), ew, eh);
    var edgeCount = 0, edgeSum = 0;
    for (var e = 0; e < oEdges.length; e++) {
      if (oEdges[e] > 0) { edgeSum += oEdges[e]; if (oEdges[e] > 0.078) edgeCount++; }
    }
    var inner = Math.max(1, (ew - 2) * (eh - 2));
    var edgeDensity = edgeCount / inner, avgGradient = edgeSum / inner;
    var strengths;
    if (edgeDensity > 0.2) strengths = [0.6, 0.8, 1.0, 1.2, 1.4, 1.6];
    else if (satSum > 0.3) strengths = [0.7, 0.9, 1.0, 1.2, 1.4, 1.6, 1.8];
    else strengths = [0.6, 0.8, 1.0, 1.2, 1.5, 1.8, 2.0];
    var names = ['ff-fs', 'ff-atkinson', 'ff-stucki', 'ff-jarvis'];
    var lut = ffLut();
    var best = names[0], bestS = 1, bestScore = Infinity;
    for (var a = 0; a < names.length; a++) {
      for (var s = 0; s < strengths.length; s++) {
        var res = ffDiffuse(small, ew, eh, strengths[s], FF_KERNELS[names[a]], lut);
        var score = ffEvaluate(small, res, oEdges, ew, eh);
        if (score < bestScore) { bestScore = score; best = names[a]; bestS = strengths[s]; }
      }
    }
    return ffDiffuse(buf, w, h, bestS, FF_KERNELS[best], null);
  }

  // 颜料实际观感（不是纯 RGB 原色）。既用于选色，也用于预览渲染。
  var RGB = [
    [13, 13, 13],     // 0 黑
    [247, 246, 242],  // 1 白
    [232, 195, 23],   // 2 黄
    [179, 58, 50],    // 3 红
    [52, 80, 110],    // 4 蓝
    [62, 122, 62]     // 5 绿
  ];

  var PALETTE = [
    { key: 'black',  hex: '#0D0D0D' },
    { key: 'white',  hex: '#F7F6F2' },
    { key: 'yellow', hex: '#E8C317' },
    { key: 'red',    hex: '#B33A32' },
    { key: 'blue',   hex: '#34506E' },
    { key: 'green',  hex: '#3E7A3E' }
  ];

  var PAL_HUE = [-1, -1, 47, 4, 211, 120];   // 黑/白为无彩色

  var BAYER8 = [
     0, 32,  8, 40,  2, 34, 10, 42,
    48, 16, 56, 24, 50, 18, 58, 26,
    12, 44,  4, 36, 14, 46,  6, 38,
    60, 28, 52, 20, 62, 30, 54, 22,
     3, 35, 11, 43,  1, 33,  9, 41,
    51, 19, 59, 27, 49, 17, 57, 25,
    15, 47,  7, 39, 13, 45,  5, 37,
    63, 31, 55, 23, 61, 29, 53, 21
  ];

  var WR = 0.30, WG = 0.59, WB = 0.11;

  var NEUTRAL_GATE = 0.12;   // 饱和度低于此值：只准黑白
  var STRONG_SAT = 0.45;     // 高饱和像素：抑制黑白候选
  var HUE_GATE = 62;         // 色相偏离超过此值：不许参与

  // 纯色（如 #0000FF）在 RGB 距离下反而更接近黑，会被整片吞成黑色。
  // 高饱和像素给黑白候选加惩罚，把它逼回同色相的墨，亮度交给误差扩散去补。
  var ACHROMATIC_PENALTY = 3;

  /* ---------- 色彩工具 ---------- */

  function hueOf(r, g, b) {
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (d === 0) return -1;
    var h;
    if (mx === r)      h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else               h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
    return h;
  }

  function hueGap(a, b) {
    var d = Math.abs(a - b);
    return d > 180 ? 360 - d : d;
  }

  var MASK_STRONG = 0x80;

  function maskFor(r, g, b) {
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    var sat = (mx - mn) / 255;
    var m = 0x03;                                    // 黑白永远可用
    if (sat < NEUTRAL_GATE) return m;                // 中性色：只给黑白

    if (sat >= STRONG_SAT) m |= MASK_STRONG;

    var h = hueOf(r, g, b);
    if (h < 0) return m;
    for (var k = 2; k < 6; k++) {
      if (hueGap(h, PAL_HUE[k]) <= HUE_GATE) m |= (1 << k);
    }
    return m;
  }

  function nearestMasked(r, g, b, mask) {
    var strong = (mask & MASK_STRONG) !== 0;
    var best = 1, bd = Infinity;
    for (var k = 0; k < 6; k++) {
      if (!(mask & (1 << k))) continue;
      var c = RGB[k];
      var dr = r - c[0], dg = g - c[1], db = b - c[2];
      var d = WR * dr * dr + WG * dg * dg + WB * db * db;
      if (strong && k < 2) d *= ACHROMATIC_PENALTY;
      if (d < bd) { bd = d; best = k; }
    }
    return best;
  }

  function nearestIndex(r, g, b) {
    return nearestMasked(r, g, b, maskFor(r, g, b));
  }

  /* ---------- 预处理：饱和度/对比度 + 位掩码 ---------- */

  function preprocess(imageData, sat, contrast) {
    var w = imageData.width, h = imageData.height;
    var src = imageData.data;
    var n = w * h;
    var buf = new Float32Array(n * 3);
    var mask = new Uint8Array(n);

    var sMul = 1 + sat / 100;
    var cMul = 1 + contrast / 100;

    for (var i = 0, p = 0; i < n; i++, p += 4) {
      var r = src[p], g = src[p + 1], b = src[p + 2];

      var gray = 0.299 * r + 0.587 * g + 0.114 * b;
      r = gray + (r - gray) * sMul;
      g = gray + (g - gray) * sMul;
      b = gray + (b - gray) * sMul;
      r = (r - 128) * cMul + 128;
      g = (g - 128) * cMul + 128;
      b = (b - 128) * cMul + 128;

      r = r < 0 ? 0 : r > 255 ? 255 : r;
      g = g < 0 ? 0 : g > 255 ? 255 : g;
      b = b < 0 ? 0 : b > 255 ? 255 : b;

      buf[i * 3] = r; buf[i * 3 + 1] = g; buf[i * 3 + 2] = b;
      mask[i] = maskFor(r, g, b);
    }
    return { buf: buf, mask: mask, w: w, h: h };
  }

  /* 扩展算法专用：只做饱和度/对比度，返回裸 Float32Array(n*3)，不生成色相掩码 */
  function ffPre(imageData, sat, contrast) {
    var src = imageData.data, n = imageData.width * imageData.height;
    var buf = new Float32Array(n * 3);
    var sMul = 1 + sat / 100, cMul = 1 + contrast / 100;
    for (var i = 0, p = 0; i < n; i++, p += 4) {
      var r = src[p], g = src[p + 1], b = src[p + 2];
      var gray = 0.299 * r + 0.587 * g + 0.114 * b;
      r = (gray + (r - gray) * sMul - 128) * cMul + 128;
      g = (gray + (g - gray) * sMul - 128) * cMul + 128;
      b = (gray + (b - gray) * sMul - 128) * cMul + 128;
      buf[i*3] = r < 0 ? 0 : r > 255 ? 255 : r;
      buf[i*3+1] = g < 0 ? 0 : g > 255 ? 255 : g;
      buf[i*3+2] = b < 0 ? 0 : b > 255 ? 255 : b;
    }
    return buf;
  }

  /* ---------- 抖动算法 ---------- */

  function diffuse(pp, strength, w1, w2, w3, w4) {
    var w = pp.w, h = pp.h, buf = pp.buf, mask = pp.mask;
    var out = new Uint8Array(w * h);

    function add(x, y, er, eg, eb, f) {
      if (x < 0 || x >= w || y >= h) return;
      var j = (y * w + x) * 3;
      var r = buf[j] + er * f;
      var g = buf[j + 1] + eg * f;
      var b = buf[j + 2] + eb * f;
      buf[j]     = r < 0 ? 0 : r > 255 ? 255 : r;
      buf[j + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      buf[j + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
    }

    for (var y = 0; y < h; y++) {
      var ltr = (y & 1) === 0;
      for (var k = 0; k < w; k++) {
        var x = ltr ? k : w - 1 - k;
        var i = y * w + x;
        var j = i * 3;

        var r = buf[j], g = buf[j + 1], b = buf[j + 2];
        var pi = nearestMasked(r, g, b, mask[i]);
        out[i] = pi;

        var c = RGB[pi];
        var er = (r - c[0]) * strength;
        var eg = (g - c[1]) * strength;
        var eb = (b - c[2]) * strength;
        var dir = ltr ? 1 : -1;

        add(x + dir, y,     er, eg, eb, w1);
        add(x - dir, y + 1, er, eg, eb, w2);
        add(x,       y + 1, er, eg, eb, w3);
        if (w4 > 0) add(x + dir, y + 1, er, eg, eb, w4);
      }
    }
    return out;
  }

  function ordered(pp, spread) {
    var w = pp.w, h = pp.h, buf = pp.buf, mask = pp.mask;
    var out = new Uint8Array(w * h);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var i = y * w + x, j = i * 3;
        var t = (BAYER8[(y & 7) * 8 + (x & 7)] / 64 - 0.5) * spread;
        out[i] = nearestMasked(buf[j] + t, buf[j + 1] + t, buf[j + 2] + t, mask[i]);
      }
    }
    return out;
  }

  function direct(pp) {
    var n = pp.w * pp.h;
    var out = new Uint8Array(n);
    for (var i = 0; i < n; i++) {
      var j = i * 3;
      out[i] = nearestMasked(pp.buf[j], pp.buf[j + 1], pp.buf[j + 2], pp.mask[i]);
    }
    return out;
  }

  /**
   * @param {ImageData} imageData 800×480 源图
   * @param {object} opt {algo, strength, sat, contrast}
   * @returns {Uint8Array} 384000 字节的调色板索引
   */
  function convert(imageData, opt) {
    opt = opt || {};
    var pp = preprocess(imageData, opt.sat || 0, opt.contrast || 0);
    var algo = opt.algo || 'fs';
    var st = (opt.strength === undefined ? 1 : opt.strength);

    if (algo === 'none')   return direct(pp);
    if (algo === 'bayer')  return ordered(pp, 56);
    if (algo === 'sierra') return diffuse(pp, st, 0.5, 0.25, 0.25, 0);

    /* 扩展算法：用原始 src 自己的色值，不走上面的色相掩码 preprocess */
    if (algo === 'ff-fs' || algo === 'ff-atkinson' || algo === 'ff-stucki' ||
        algo === 'ff-jarvis') {
      return ffDiffuse(ffPre(imageData, opt.sat || 0, opt.contrast || 0),
                       imageData.width, imageData.height, st, FF_KERNELS[algo], null);
    }
    if (algo === 'ff-gamma')
      return ffGamma(ffPre(imageData, opt.sat || 0, opt.contrast || 0), imageData.width, imageData.height, st);
    if (algo === 'ff-bayer')
      return ffBayer(ffPre(imageData, opt.sat || 0, opt.contrast || 0), imageData.width, imageData.height, st);
    if (algo === 'ff-adaptive')
      return ffAdaptive(ffPre(imageData, opt.sat || 0, opt.contrast || 0), imageData.width, imageData.height, st);
    if (algo === 'ff-smart')
      return ffSmart(ffPre(imageData, opt.sat || 0, opt.contrast || 0), imageData.width, imageData.height);

    return diffuse(pp, st, 7 / 16, 3 / 16, 5 / 16, 1 / 16);
  }

  /* ---------- 打包 / 解包 ---------- */

  function pack4(idx) {
    var n = idx.length;
    var out = new Uint8Array(n >> 1);
    for (var i = 0; i < n; i += 2) {
      out[i >> 1] = ((idx[i] & 0x0F) << 4) | (idx[i + 1] & 0x0F);
    }
    return out;
  }

  function unpack4(buf, w, h) {
    var n = w * h;
    var out = new Uint8Array(n);
    for (var i = 0; i < n; i++) {
      var byte = buf[i >> 1];
      out[i] = (i & 1) ? (byte & 0x0F) : (byte >> 4);
    }
    return out;
  }

  /* ---------- 渲染 ---------- */

  function toImageData(idx, w, h) {
    var img = new ImageData(w, h);
    var d = img.data;
    for (var i = 0, p = 0; i < idx.length; i++, p += 4) {
      var c = RGB[idx[i]] || RGB[0];
      d[p] = c[0]; d[p + 1] = c[1]; d[p + 2] = c[2]; d[p + 3] = 255;
    }
    return img;
  }

  function hexOf(i) { return PALETTE[i] ? PALETTE[i].hex : '#000'; }

  return {
    PALETTE: PALETTE,
    convert: convert,
    pack4: pack4,
    unpack4: unpack4,
    toImageData: toImageData,
    nearestIndex: nearestIndex,
    hexOf: hexOf
  };
})();
