/*
 * convert.js — 轉檔流程層
 *
 * 把 pdf.js（讀 PDF、算圖、抽文字層）與 tesseract.js（OCR）串起來，
 * 純函式的部分一律呼叫 core.js（window.PW），這一層只負責流程與副作用。
 * 全程在瀏覽器裡跑，不送出任何資料。
 */
(function (global) {
  'use strict';

  var PW = global.PW;

  // cMap 與字型是「在 pdf.worker 裡」抓的，相對路徑會以 worker 自己的網址為基準
  // （vendor/pdfjs/ 底下），於是變成 vendor/pdfjs/vendor/pdfjs/... 直接 404。
  // 中文 PDF 沒有 cMap 就整份抽不到字，所以這裡一律換成絕對網址。
  function abs(p) {
    var base = (global.document && global.document.baseURI) ||
      (global.location && global.location.href) || '';
    return base ? new URL(p, base).href : p;
  }

  var PDFJS_WORKER = abs('vendor/pdfjs/pdf.worker.min.js');
  var CMAP_URL = abs('vendor/pdfjs/cmaps/');
  var FONT_URL = abs('vendor/pdfjs/standard_fonts/');
  var TESS_WORKER = abs('vendor/tesseract/worker.min.js');
  var TESS_CORE = abs('vendor/tesseract/');
  var TESS_DATA = abs('vendor/tessdata/');

  // 單頁算圖的像素上限。A4 300dpi 約 2480×3508，留一點餘裕；
  // 再大就吃記憶體吃到分頁當掉，寧可降解析度也不要整包炸掉。
  var MAX_PIXELS = 40e6;
  var MAX_SIDE = 6000;

  function ensureDeps() {
    if (!global.pdfjsLib) throw new Error('pdf.js 沒載入，請確認 vendor/pdfjs/ 檔案齊全');
    if (!global.PW) throw new Error('core.js 沒載入');
    global.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  }

  /** 讀進 PDF。加密（有開啟密碼）的檔案會丟出看得懂的錯誤。 */
  function loadPdf(data) {
    ensureDeps();
    var task = global.pdfjsLib.getDocument({
      data: data,
      cMapUrl: CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: FONT_URL,
      isEvalSupported: false
    });
    return task.promise.catch(function (err) {
      var name = err && err.name;
      if (name === 'PasswordException') throw new Error('這份 PDF 有開啟密碼，請先解密再轉檔');
      if (name === 'InvalidPDFException') throw new Error('這不是有效的 PDF 檔，或檔案已損毀');
      throw err;
    });
  }

  /**
   * 圖檔（JPG／PNG）包成一頁 PDF，接著就完全走原本那條路：
   * 逐頁判斷有沒有文字層（圖一定沒有）→ 轉正 → 找格線 → 逐格辨識 → 可搜尋 PDF。
   * 流程層一行都不必為圖檔分岔，`nativeDpi()` 也照樣讀得到影像的實際像素尺寸。
   */
  function imageToPdf(bytes) {
    var lib = global.PDFLib;
    if (!lib || !lib.PDFDocument) {
      return Promise.reject(new Error('圖檔要先包成 PDF，但 pdf-lib 沒載入'));
    }
    var info = PW.sniffImage(bytes);
    if (!info) return Promise.reject(new Error('這個圖檔認不得，目前只吃 JPG 與 PNG'));
    var size = PW.imagePageSize(info.w, info.h, info.dpi);
    if (!size) return Promise.reject(new Error('這個圖檔讀不出尺寸，請改存成 PDF 再轉'));
    return lib.PDFDocument.create().then(function (doc) {
      return Promise.resolve(
        info.type === 'png' ? doc.embedPng(bytes) : doc.embedJpg(bytes)
      ).then(function (img) {
        doc.addPage([size.wPt, size.hPt])
          .drawImage(img, { x: 0, y: 0, width: size.wPt, height: size.hPt });
        return doc.save();
      });
    });
  }

  /**
   * 抽出某一頁文字層的行，順便量字級。
   * 回 {lines, sizes}：sizes 是每一段文字的字級（pt），pdf.js 的 item.height
   * 本來就是字級，不必再換算。沒有文字層就都是空的。
   */
  function pageTextLines(page) {
    return page.getTextContent().then(function (tc) {
      var items = tc.items || [];
      var sizes = [];
      items.forEach(function (it) {
        if (!it || typeof it.str !== 'string' || it.str.trim() === '') return;
        var tr = it.transform || [];
        var h = Math.abs(it.height || tr[3] || 0);
        if (h > 0) sizes.push(h);
      });
      // 有文字層時行距是基線座標算出來的精確值，不必量影像。
      // 行本身走 itemsToRows → rowsToLines：折行用 x 座標接回去、縮排階層寫在行首，
      // 公文的「主旨／說明／一、／（一）」才排得回原來的樣子。
      return {
        lines: PW.rowsToLines(PW.itemsToRows(items)),
        sizes: sizes,
        pitchPt: PW.linePitchFromItems(items)
      };
    }, function (err) {
      // 抽不到文字層不算致命（自動模式會改走 OCR），但要留下線索，
      // 不然「整份都變成 OCR」的原因會查不出來。
      if (global.console) console.warn('[pdf] 抽文字層失敗，改走 OCR：', err);
      return { lines: [], sizes: [], pitchPt: null };
    });
  }

  /**
   * 這一頁有沒有畫圖。掃描件就是「整頁一張圖」，這是判斷「殘留文字層」的關鍵：
   * 有人在掃描件上補打幾十個字的標題，光看字數會誤判成「這頁有文字層」。
   * 讀不到就回 false，退回原本只看字數的判斷。
   */
  function pageHasImage(page) {
    var OPS = global.pdfjsLib && global.pdfjsLib.OPS;
    if (!OPS) return Promise.resolve(false);
    var paints = [OPS.paintImageXObject, OPS.paintJpegXObject,
      OPS.paintImageMaskXObject, OPS.paintInlineImageXObject]
      .filter(function (v) { return typeof v === 'number'; });
    return page.getOperatorList().then(function (list) {
      var fns = (list && list.fnArray) || [];
      for (var i = 0; i < fns.length; i++) {
        if (paints.indexOf(fns[i]) !== -1) return true;
      }
      return false;
    }, function () { return false; });
  }

  /**
   * 這一頁的掃描原生解析度（dpi）。抓不到就回 0。
   *
   * 為什麼要知道：算圖拉到比原稿高的解析度不會多出任何細節，只是把模糊的像素
   * 放大，反而讓辨識變差。實測一張 200 dpi 的薪資清冊，同一列金額
   * 200 dpi 對 3 個、300 dpi 只對 1 個；整頁「不該出現的英文字母」
   * 從 53 個（200 dpi）變成 110 個（300 dpi）。
   *
   * 影像是畫在「還沒套用 /Rotate」的座標系上，所以要拿沒轉正的頁面尺寸去除。
   * 兩種配對（原圖是直的還是躺的）取比較一致的那一組。
   */
  function nativeDpi(page) {
    var OPS = global.pdfjsLib && global.pdfjsLib.OPS;
    if (!OPS) return Promise.resolve(0);
    var paints = [OPS.paintImageXObject, OPS.paintJpegXObject]
      .filter(function (v) { return typeof v === 'number'; });
    var vp = page.getViewport({ scale: 1, rotation: 0 });
    var wIn = vp.width / 72, hIn = vp.height / 72;
    if (!(wIn > 0 && hIn > 0)) return Promise.resolve(0);

    function spread(pair) {
      return Math.abs(pair[0] - pair[1]) / Math.max(pair[0], pair[1]);
    }

    return page.getOperatorList().then(function (list) {
      var fns = (list && list.fnArray) || [], args = (list && list.argsArray) || [];
      var best = 0, bestPx = 0;
      for (var i = 0; i < fns.length; i++) {
        if (paints.indexOf(fns[i]) === -1) continue;
        var a = args[i] || [];
        var iw = Number(a[1]), ih = Number(a[2]);
        if (!(iw > 0 && ih > 0)) continue;
        if (iw * ih <= bestPx) continue;      // 只看最大的那張圖（＝整頁的掃描）
        var upright = [iw / wIn, ih / hIn];
        var sideways = [iw / hIn, ih / wIn];
        var pick = spread(upright) <= spread(sideways) ? upright : sideways;
        bestPx = iw * ih;
        best = (pick[0] + pick[1]) / 2;
      }
      return best > 0 ? Math.round(best) : 0;
    }, function () { return 0; });
  }

  /**
   * 把 canvas 轉成 JPEG blob，餵給整頁辨識用。
   *
   * tesseract 產可搜尋 PDF 時會把來源影像原封不動塞進去：canvas 進去是 PNG，
   * 一張 300 dpi 的 A4 就 3.8 MB，20 頁的清冊會變成 80 MB 的檔案。
   * 改餵 JPEG，同一頁 3792 KB → 1185 KB，而辨識結果一樣
   * （實測 828 字/330 數字 vs 820 字/336 數字，差異在雜訊範圍內）。
   * 轉不出來就退回原 canvas，寧可檔案大也不要轉不成。
   */
  function toJpeg(canvas, quality) {
    if (!canvas.toBlob) return Promise.resolve(canvas);
    return new Promise(function (resolve) {
      try {
        canvas.toBlob(function (blob) { resolve(blob || canvas); }, 'image/jpeg', quality || 0.85);
      } catch (e) { resolve(canvas); }
    });
  }

  /**
   * 從影像量字身高度（px）：在幾條窄直帶上找「連續有墨的橫帶」，取高度中位數。
   *
   * 為什麼不用 OCR 的行框：實測一張薪資清冊，SPARSE_TEXT 只回 66 個行框，
   * 高度從 3pt 到 15pt 都有（四分位距是中位數的 0.5 倍），量出來 14.5pt，
   * 實際量原圖是 9.8pt。幾何量測跟辨識準不準無關，穩得多。
   *
   * 直帶要窄（約頁寬的 1/16）：太寬的話同一列不同欄的字會連成一片，
   * 量到的就變成整列的高度而不是字高。
   *
   * 順手把**行距**也量回來：同一條直帶上相鄰兩條墨帶的「中心距」就是原稿的行距。
   * 一樣是幾何量測，跟辨識準不準無關。回 {textPx, pitchPx}，量不到的那一項是 null。
   */
  function measureTextHeight(canvas, opts) {
    opts = opts || {};
    var g = toGray(canvas, opts.maxSide || 2400);
    var thr = opts.threshold || 170;
    var strips = opts.strips || 8;
    var sw = Math.max(8, Math.round(g.w / 16));
    var minH = Math.max(3, Math.round(g.h * 0.004));
    var maxH = Math.round(g.h * 0.05);
    var heights = [], gaps = [];

    for (var i = 0; i < strips; i++) {
      var x0 = Math.round((g.w - sw) * (i + 0.5) / strips);
      var need = Math.max(2, Math.round(sw * 0.015));
      var start = -1, lastMid = null;
      for (var y = 0; y < g.h; y++) {
        var row = y * g.w, ink = 0;
        for (var x = x0; x < x0 + sw; x++) if (g.data[row + x] < thr) ink++;
        if (ink > need) { if (start < 0) start = y; }
        else if (start >= 0) {
          var h = y - start;
          if (h >= minH && h <= maxH) {
            heights.push(h / g.scale);
            var mid = start + h / 2;
            // 只收「連著的兩行」：中斷超過 4 倍行高的是換段或跳欄，不是行距
            if (lastMid !== null && mid - lastMid <= maxH * 4) gaps.push((mid - lastMid) / g.scale);
            lastMid = mid;
          } else lastMid = null;
          start = -1;
        }
      }
    }
    return {
      textPx: heights.length >= 10 ? PW.medianOf(heights) : null,
      pitchPx: gaps.length >= 6 ? PW.medianOf(gaps) : null
    };
  }

  /** 把某一頁算成 canvas。dpi 太高會自動降階，回傳實際用到的 scale。 */
  function renderPage(page, dpi) {
    var scale = Math.max(0.5, (dpi || 200) / 72);
    var vp = page.getViewport({ scale: scale });
    var side = Math.max(vp.width, vp.height);
    if (side > MAX_SIDE) { scale *= MAX_SIDE / side; vp = page.getViewport({ scale: scale }); }
    if (vp.width * vp.height > MAX_PIXELS) {
      scale *= Math.sqrt(MAX_PIXELS / (vp.width * vp.height));
      vp = page.getViewport({ scale: scale });
    }
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(vp.width));
    canvas.height = Math.max(1, Math.floor(vp.height));
    var ctx = canvas.getContext('2d', { willReadFrequently: false });
    // 掃描件常常是透明背景，先鋪白，OCR 才不會把底色當成雜訊
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return page.render({ canvasContext: ctx, viewport: vp }).promise.then(function () {
      return { canvas: canvas, scale: scale };
    });
  }

  // ------------------------------------------------------------ 頁面方向

  /** 把 canvas 轉正。0 度直接原封不動回傳，不白花一次記憶體。 */
  function rotateCanvas(src, deg) {
    var d = PW.normalizeAngle(deg);
    if (!d) return src;
    var swap = (d === 90 || d === 270);
    var out = document.createElement('canvas');
    out.width = swap ? src.height : src.width;
    out.height = swap ? src.width : src.height;
    var ctx = out.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate(d * Math.PI / 180);
    ctx.drawImage(src, -src.width / 2, -src.height / 2);
    return out;
  }

  /**
   * 算「寬扁的行」佔多少比例。行是寬扁的＝文字是水平的＝這一頁是正立的。
   * 這是分辨「真的轉正」與「只是上下顛倒的側躺」的關鍵，只看辨識信心會分不出來。
   */
  function lineWideRatio(blocks) {
    var wide = 0, total = 0;
    (blocks || []).forEach(function (b) {
      ((b && b.paragraphs) || []).forEach(function (p) {
        ((p && p.lines) || []).forEach(function (ln) {
          var bb = ln && ln.bbox;
          if (!bb) return;
          var w = bb.x1 - bb.x0, h = bb.y1 - bb.y0;
          if (!(w > 0 && h > 0)) return;
          total++;
          if (w / h > 2) wide++;
        });
      });
    });
    return total ? wide / total : undefined;
  }

  /**
   * 猜這一頁被掃成什麼方向：四個方向各辨識一次，挑真正正立的那個。
   *
   * 橫式的表格被掃成直式 A4 是清冊的常態，而 tesseract 預設假設文字是水平的，
   * 遇到側躺的字只會吐出整頁亂碼——這是「辨識結果很慘」最常見的單一原因。
   *
   * 偵測用的圖刻意畫得很小（預設 150 dpi）：只是要比出哪個方向的行是水平的，
   * 不需要看清楚每一個字，用全解析度跑四次太浪費。
   * 需要 blocks 才拿得到每一行的 bbox——那是判斷「有沒有正立」的關鍵，見 pickOrientation。
   */
  function detectOrientation(worker, page, opts) {
    opts = opts || {};
    var dpi = opts.dpi || 150;
    return renderPage(page, dpi).then(function (r) {
      var trials = [];
      function tryDeg(deg) {
        var c = rotateCanvas(r.canvas, deg);
        return worker.recognize(c, {}, { text: true, blocks: true, hocr: false, tsv: false })
          .then(function (res) {
            var d = (res && res.data) || {};
            var t = {
              deg: deg,
              confidence: typeof d.confidence === 'number' ? d.confidence : 0,
              chars: (d.text || '').replace(/\s/g, '').length,
              wideRatio: lineWideRatio(d.blocks)
            };
            trials.push(t);
            if (c !== r.canvas) { c.width = c.height = 0; }
            return t;
          });
      }
      // 不必四個方向都試。0° 那一趟的行框已經說明了文字是橫的還是直的：
      // 橫的就只剩「正立或上下顛倒」，直的就只剩「往左躺或往右躺」。
      // 側躺的那兩趟最貴（辨識亂碼比辨識正常字慢），省掉它們整段時間少一半以上。
      // 一行都沒抓到時無從判斷，照舊四個都試。
      return tryDeg(0).then(function (first) {
        var rest = PW.orientationsAfter(first.wideRatio);
        var chain = Promise.resolve();
        rest.forEach(function (deg) { chain = chain.then(function () { return tryDeg(deg); }); });
        return chain;
      }).then(function () {
        r.canvas.width = r.canvas.height = 0;
        return PW.pickOrientation(trials);
      });
    });
  }

  // ------------------------------------------------- 傾斜矯正與格線偵測

  /** 取灰階像素。可以指定縮到多大——分析用不到全解析度，縮小快很多也夠準。 */
  /**
   * 「取最暗」的灰階縮圖：輸出的每一個像素取來源那一小塊裡最暗的值。
   *
   * 找格線非用這個不可。`drawImage` 縮圖是平均，一條 1 像素的細線被兩個白鄰居
   * 一稀釋就不見了——這就是「150 dpi 底下向量細線最暗只有 127」那個坑，
   * 當時的解法是把算圖拉到 200 dpi，但 `toGray` 的 maxSide 會再平均一次：
   * A3 300 dpi 原圖約 4960px 寬，縮到 1600 是 1/3，細線照樣被稀釋掉。
   * 取最暗就跟縮多少倍無關了，線一定留得住。
   *
   * 只給找格線用，不給辨識用（辨識要的是原本的灰階層次）。
   * 分段讀來源像素，免得整張 A3 一次 getImageData 吃掉上百 MB。
   */
  function minPoolGray(canvas, w, h) {
    var sw = canvas.width, sh = canvas.height;
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    var out = new Uint8Array(w * h);
    var xs = new Int32Array(w + 1);
    for (var i = 0; i <= w; i++) xs[i] = Math.floor(i * sw / w);
    var CHUNK = 64;
    for (var oy0 = 0; oy0 < h; oy0 += CHUNK) {
      var oy1 = Math.min(h, oy0 + CHUNK);
      var sy0 = Math.floor(oy0 * sh / h);
      var sy1 = Math.max(sy0 + 1, Math.floor(oy1 * sh / h));
      var img = ctx.getImageData(0, sy0, sw, sy1 - sy0).data;
      for (var oy = oy0; oy < oy1; oy++) {
        var a = Math.floor(oy * sh / h) - sy0;
        var b = Math.max(a + 1, Math.floor((oy + 1) * sh / h) - sy0);
        for (var ox = 0; ox < w; ox++) {
          var x0 = xs[ox], x1 = Math.max(x0 + 1, xs[ox + 1]);
          var best = 255;
          for (var y = a; y < b; y++) {
            var row = y * sw * 4;
            for (var x = x0; x < x1; x++) {
              var p = row + x * 4;
              var v = (img[p] * 299 + img[p + 1] * 587 + img[p + 2] * 114) / 1000;
              if (v < best) best = v;
            }
          }
          out[oy * w + ox] = best;
        }
      }
    }
    return { data: out, w: w, h: h, scale: w / sw };
  }

  function toGray(canvas, maxSide, mode) {
    var scale = 1;
    if (maxSide) scale = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
    var w = Math.max(1, Math.round(canvas.width * scale));
    var h = Math.max(1, Math.round(canvas.height * scale));
    if (mode === 'min' && w < canvas.width) return minPoolGray(canvas, w, h);
    var tmp = document.createElement('canvas');
    tmp.width = w; tmp.height = h;
    var ctx = tmp.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, w, h);
    var img = ctx.getImageData(0, 0, w, h).data;
    var gray = new Uint8Array(w * h);
    for (var i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = (img[p] * 299 + img[p + 1] * 587 + img[p + 2] * 114) / 1000;
    }
    tmp.width = tmp.height = 0;
    return { data: gray, w: w, h: h, scale: scale };
  }

  /**
   * 估掃描歪了幾度。
   *
   * 作法是把暗點投影到不同傾角的水平線上，看哪個角度的投影剖面起伏最大——
   * 擺正的時候文字行與行之間的空白最乾淨，剖面的變異數就最大。
   * 只找 ±2 度：掃描件通常只歪一點點，範圍開太大反而容易被表格線帶偏。
   *
   * 為什麼非做不可：實測使用者那份只歪 0.25 度，看起來是直的，但一條橫跨 3000px
   * 的表格線會垂直漂移 13px，單一列像素只能貼著它走 500 多px——不矯正就抓不到格線。
   */
  function estimateSkew(canvas, opts) {
    opts = opts || {};
    var g = toGray(canvas, opts.maxSide || 900);
    var thr = opts.threshold || 180;
    var xs = [], ys = [];
    for (var y = 0; y < g.h; y++) {
      for (var x = 0; x < g.w; x++) {
        if (g.data[y * g.w + x] < thr) { xs.push(x); ys.push(y); }
      }
    }
    if (xs.length < 200) return 0;

    function score(deg) {
      var t = Math.tan(deg * Math.PI / 180);
      var buckets = new Float64Array(g.h + g.w);
      for (var i = 0; i < xs.length; i++) {
        var b = Math.round(ys[i] - xs[i] * t) + g.w;
        if (b >= 0 && b < buckets.length) buckets[b]++;
      }
      var mean = xs.length / buckets.length, varr = 0;
      for (var k = 0; k < buckets.length; k++) {
        var d = buckets[k] - mean; varr += d * d;
      }
      return varr;
    }

    function sweep(from, to, step, seed, seedScore) {
      var b = seed, bs = seedScore;
      for (var deg = from; deg <= to + 1e-9; deg += step) {
        var v = score(deg);
        if (v > bs) { bs = v; b = deg; }
      }
      return { deg: b, score: bs };
    }

    // 先 0.25 度粗掃，再在它附近 0.05 度細掃。
    // 差 0.1 度聽起來沒什麼，但一條跨 2000 像素的直線就飄 3.5 像素，
    // 足以讓「找直線」整條斷掉——實測兩頁清冊就是這樣整張表消失的。
    //
    // 範圍是 ±4 度不是 ±2：手放紙歪 3 度是常有的事，而超出範圍就等於完全沒矯正，
    // 接著就抓不到格線、整張表消失。粗掃多 16 個角度而已，成本可以忽略。
    var coarse = sweep(-4, 4, 0.25, 0, -1);
    var fine = sweep(coarse.deg - 0.25, coarse.deg + 0.25, 0.05, coarse.deg, coarse.score);
    return Math.round(fine.deg * 100) / 100;
  }

  /** 依角度把 canvas 轉正（小角度用，畫布尺寸不變，邊緣補白） */
  function deskewCanvas(src, deg) {
    if (!deg) return src;
    var out = document.createElement('canvas');
    out.width = src.width; out.height = src.height;
    var ctx = out.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate(-deg * Math.PI / 180);
    ctx.drawImage(src, -src.width / 2, -src.height / 2);
    return out;
  }

  /**
   * 找表格的格線：一整列（或一整欄）有夠長的連續暗點，就是一條線。
   * 用「最長連續段」而不是「暗點總數」——一行密密麻麻的字暗點也很多，
   * 但它是斷斷續續的，連續段很短，這樣才分得開文字與線。
   * 座標會換算回原始 canvas 的尺度，好跟 OCR 的 bbox 對得起來。
   */
  function detectRules(canvas, opts) {
    opts = opts || {};
    var g = toGray(canvas, opts.maxSide || 1600, 'min');
    var thr = opts.threshold || 180;
    var minRatio = opts.minRatio === undefined ? 0.25 : opts.minRatio;
    var hMin = Math.round(g.w * minRatio);
    var hRaw = [];

    // 橫線一定要「死盯同一列」掃，不可以像下面找直線那樣追著線走。
    //
    // 這個不對稱不是疏漏，是必要的：橫向掃描是**順著文字基線的方向**跑的，
    // 一列中文字本身就是又長又暗的水平帶，唯一能把它跟格線分開的，就是
    // 「必須在同一個 y 上連續暗好幾千點」——文字在任一單列都有字間空隙。
    // 直線相反，由上往下掃是垂直穿過文字行，行與行之間的空白會自然切斷連續段，
    // 所以那邊追著走沒問題。
    //
    // 曾經為了對稱把橫線也改成追著走，結果在真實的法規附表上整個表頭崩掉：
    // 實測那一頁 150～247 列（98 列）全部通過門檻，clusterPositions 把它們併成
    // 一條線，表頭的 4 條真線（152/183/214/245）就此消失，8 列的表變成 5 列。
    // 死盯同一列則是精準命中 9 條真線，一條不多一條不少。
    for (var y = 0; y < g.h; y++) {
      var run = 0, best = 0, base = y * g.w;
      for (var x = 0; x < g.w; x++) {
        if (g.data[base + x] < thr) { run++; if (run > best) best = run; } else run = 0;
      }
      if (best >= hMin) hRaw.push(y);
    }

    // 把橫線分群，取最密的一群當作「表格所在的帶狀區域」。
    // 頁面別處的底線、簽名線也會被抓成橫線，分群才不會把它們算進表格。
    var clustered = PW.clusterPositions(hRaw);
    // 分群門檻要看「實際線距」，不能用頁高的固定比例算：
    // 列距大的表（一列 260px）會被拆成一條一條，整張表就消失了。
    var gaps = [];
    for (var gi = 1; gi < clustered.length; gi++) gaps.push(clustered[gi] - clustered[gi - 1]);
    gaps.sort(function (a, b) { return a - b; });
    var medianGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : g.h;
    // 4 倍不是 2.5 倍：表頭那一列本來就比資料列高。實測一份法規附表，
    // 表頭列高 76px、資料列 28px，2.5 倍（70px）差 6 個像素就把整個表頭切掉了。
    var bandGap = Math.max(Math.round(g.h * 0.02), Math.round(medianGap * 4));
    var groups = [], cur = [];
    clustered.forEach(function (v) {
      if (cur.length && v - cur[cur.length - 1] > bandGap) { groups.push(cur); cur = []; }
      cur.push(v);
    });
    if (cur.length) groups.push(cur);
    var band = groups.sort(function (a, b) { return b.length - a.length; })[0] || [];
    if (band.length < 2) return { hLines: [], vLines: [], band: null };

    var y0 = band[0], y1 = band[band.length - 1];

    // 直線的長度門檻要相對於「表格自己的高度」，不是整頁高度。
    // 用整頁當分母是錯的：這張表只佔頁高的 20%，欄位分隔線再清楚也過不了門檻，
    // 結果就是只抓到左右外框、組不成任何格子。
    var vMin = Math.max(8, Math.round((y1 - y0) * (opts.vRatio === undefined ? 0.55 : opts.vRatio)));
    var vLines = [];
    // 半截直線：只畫了幾列的細欄（俸額表每個職等底下那條「俸級」欄就是）。
    // 不抓的話，俸級數字跟金額會被切在同一格、中間還夾一條線，兩個模型都讀不好
    // （實測俸額表：職等欄 147 格只有 62 格讀對）。抓進來之後，沒畫線的那幾列
    // findRegions 會自動併成合併儲存格，所以不會把別的列切壞。
    // 門檻是三列高：字的筆畫最多一列高，連續三列都暗的只可能是線。
    var pMin = Math.max(12, Math.round(medianGap * 3), Math.round((y1 - y0) * 0.05));
    var partial = [];
    for (var cx = 0; cx < g.w; cx++) {
      var run2 = 0, best2 = 0, tx = cx;
      for (var cy = y0; cy <= y1; cy++) {
        var row = cy * g.w;
        // 一格一格「追著線走」，而不是死盯同一欄。矯正傾斜之後一定有殘餘，
        // 掃描件本身也會有點波浪；一條上千像素的直線只要總共飄 2 像素，
        // 嚴格的逐欄掃描就會把它切成好幾段。實測同一份薪資清冊，歪 0.25 度那頁
        // 找得到 16 條直線，歪 0.5／0.75 度的另外兩頁「橫線 34 條、直線 0 條」，
        // 整張表直接消失。追著走就跟殘餘角度無關了。
        var hit = -1;
        if (g.data[row + tx] < thr) hit = tx;
        else if (tx > 0 && g.data[row + tx - 1] < thr) hit = tx - 1;
        else if (tx + 1 < g.w && g.data[row + tx + 1] < thr) hit = tx + 1;
        if (hit >= 0) { tx = hit; run2++; if (run2 > best2) best2 = run2; }
        else { run2 = 0; tx = cx; }
      }
      if (best2 >= vMin) vLines.push(cx / g.scale);
      else if (opts.partial !== false && best2 >= pMin) partial.push(cx);
    }

    if (partial.length && vLines.length >= 2) {
      // 縮圖是「取最暗」的，緊貼格線的字在縮圖上可能跟上下列連成一條；
      // 所以候選要回到原圖上再驗一次：原尺寸底下字與格線之間一定有白，真的線才會連續。
      var fctx = canvas.getContext('2d', { willReadFrequently: true });
      var top = Math.max(0, Math.floor(y0 / g.scale)), bot = Math.min(canvas.height, Math.ceil(y1 / g.scale));
      var needPx = pMin / g.scale;
      PW.clusterPositions(partial, 2).forEach(function (pc) {
        var fx = pc / g.scale;
        // 離既有的整條直線太近就是同一條線的邊緣
        for (var k = 0; k < vLines.length; k++) if (Math.abs(vLines[k] - fx) < 12) return;
        var half = Math.ceil(1.5 / g.scale) + 1;
        var sx = Math.max(0, Math.round(fx) - half), sw = Math.min(canvas.width - sx, half * 2 + 1);
        if (sw < 1 || bot <= top) return;
        var d = fctx.getImageData(sx, top, sw, bot - top).data;
        // 縮圖上的位置換回原圖會差一兩個像素，所以這一條窄帶裡每一欄都當起點試一次
        var best = 0;
        for (var c0 = 0; c0 < sw; c0++) {
          var run = 0, tx = c0;
          for (var yy = 0; yy < bot - top; yy++) {
            var hit = -1;
            if (d[(yy * sw + tx) * 4] < 128) hit = tx;
            else if (tx > 0 && d[(yy * sw + tx - 1) * 4] < 128) hit = tx - 1;
            else if (tx + 1 < sw && d[(yy * sw + tx + 1) * 4] < 128) hit = tx + 1;
            if (hit >= 0) { tx = hit; run++; if (run > best) best = run; } else { run = 0; tx = c0; }
          }
        }
        if (best >= needPx) vLines.push(fx);
      });
      vLines.sort(function (a, b) { return a - b; });
    }

    return {
      hLines: band.map(function (v) { return v / g.scale; }),
      vLines: vLines,
      band: { y0: y0 / g.scale, y1: y1 / g.scale }
    };
  }

  /**
   * 逐格裁切、逐格辨識。
   *
   * 為什麼不沿用整頁辨識的結果再把字對回格子：實測那樣會整欄消失。
   * Tesseract 的整頁版面分析會跳過窄欄（那張表的「級別」欄表頭有一條斜線，
   * 整欄就被它忽略了），而且字框與格線本來就對不齊，落在邊界外的字會被丟掉。
   * 一格一張圖送進去，沒有版面分析可以出錯，也不必把字對回格子。
   *
   * 代價是一頁要辨識幾十次，所以空白的格子先用暗點比例濾掉——清冊裡空格很多，
   * 這一道就省掉大半的時間。
   */
  /**
   * 找出合併儲存格：兩格之間如果沒有真的畫線，它們就是同一格。
   *
   * 不處理合併的話，跨列的那一格會被硬切成好幾塊，每一塊都是半個字，
   * 辨識出來全是亂碼（實測「最高給付頭等艙機票，核實報支」被切成
   * 「足音終付彈自從楷」）。用格線本身判斷比猜可靠。
   *
   * 回傳每一格所屬的區域編號，以及各區域的範圍。
   */
  function findRegions(canvas, grid, opts) {
    opts = opts || {};
    // 跟 detectRules 用同一種縮圖，不然「偵測時看得到的線」在這裡會消失，
    // 整片被判成合併儲存格。
    var g = toGray(canvas, opts.maxSide || 1600, 'min');
    var thr = opts.threshold || 180;
    var need = opts.need === undefined ? 0.6 : opts.need;   // 線要覆蓋多少才算存在
    var R = grid.rows.length, C = grid.cols.length;
    var top = Math.round(grid.rows[0][0] * g.scale);
    var bot = Math.round(grid.rows[R - 1][1] * g.scale);

    /**
     * 追著一條直線從表格上緣走到下緣，記下它在每一個 y 的 x 位置。
     *
     * 直線會漂：矯正傾斜之後仍有殘餘，一條跨整張表的線從上到下可以偏十幾個像素。
     * grid.cols 給的 x 是線在「表格上緣」的位置，直接拿它去量下面的列，量到的
     * 是空白——實測一份附表，上半部覆蓋率 1.00、下半部只剩 0.07，於是下半張表
     * 整片被當成合併儲存格，年資欄和第一個數值黏在一起、後面每一格全部往左錯一位。
     * 線真的斷掉的那一段就沿用最後一次看到的位置（假設它筆直繼續）。
     */
    function traceV(x) {
      var px = Math.round(x * g.scale);
      var maxDrift = Math.max(4, Math.round(g.h * 0.02));
      var xs = new Int32Array(g.h);
      for (var i0 = 0; i0 < g.h; i0++) xs[i0] = px;
      if (px < 0 || px >= g.w) return xs;
      // 兩個追蹤點：tx 一路追著線漂（整條線歪掉時靠它），home 守在原位附近。
      // 只畫半截的線（俸額表的俸級細欄）上方沒有線，tx 會先被表頭的字帶走、
      // 之後線真的出現時已經差了好幾個像素接不回來；那時就靠 home 接手。
      var tx = px, home = px;
      for (var y = top; y <= bot && y < g.h; y++) {
        var row = y * g.w, hit = -1;
        if (g.data[row + tx] < thr) hit = tx;
        else if (tx > 0 && g.data[row + tx - 1] < thr) hit = tx - 1;
        else if (tx + 1 < g.w && g.data[row + tx + 1] < thr) hit = tx + 1;
        // 追太遠就是追到字上去了，拉回原位重新找
        if (hit >= 0 && Math.abs(hit - px) <= maxDrift) tx = hit; else hit = -1;

        var hh = -1;
        if (g.data[row + home] < thr) hh = home;
        else if (home > 0 && g.data[row + home - 1] < thr) hh = home - 1;
        else if (home + 1 < g.w && g.data[row + home + 1] < thr) hh = home + 1;
        if (hh >= 0 && Math.abs(hh - px) <= 2) home = hh; else { hh = -1; home = px; }

        xs[y] = hit >= 0 ? tx : (hh >= 0 ? home : tx);
      }
      return xs;
    }

    function darkRatioV(xs, y0, y1) {    // 垂直線段（xs 是 traceV 的結果）
      var a = Math.round(y0 * g.scale), b = Math.round(y1 * g.scale);
      if (b <= a) return 0;
      var dark = 0, n = 0;
      for (var y = a; y <= b && y < g.h; y++) {
        var px = xs[y];
        if (px < 0 || px >= g.w) continue;
        n++;
        // 容忍 ±1 像素：縮圖之後線可能落在隔壁那一欄
        if (g.data[y * g.w + px] < thr ||
            (px > 0 && g.data[y * g.w + px - 1] < thr) ||
            (px + 1 < g.w && g.data[y * g.w + px + 1] < thr)) dark++;
      }
      return n ? dark / n : 0;
    }
    function darkRatioH(y, x0, x1) {     // 水平線段
      var py = Math.round(y * g.scale), a = Math.round(x0 * g.scale), b = Math.round(x1 * g.scale);
      if (py < 0 || py >= g.h || b <= a) return 0;
      var dark = 0, n = 0;
      for (var x = a; x <= b && x < g.w; x++) {
        n++;
        if (g.data[py * g.w + x] < thr ||
            (py > 0 && g.data[(py - 1) * g.w + x] < thr) ||
            (py + 1 < g.h && g.data[(py + 1) * g.w + x] < thr)) dark++;
      }
      return n ? dark / n : 0;
    }

    var parent = [];
    for (var i = 0; i < R * C; i++) parent.push(i);
    function find(a) { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; }
    function union(a, b) { a = find(a); b = find(b); if (a !== b) parent[b] = a; }

    // 每一條直線先追一遍，之後量覆蓋率都用它在該列的實際位置
    var vTrace = [];
    for (var c0 = 0; c0 + 1 < C; c0++) vTrace.push(traceV(grid.cols[c0][1]));

    for (var r = 0; r < R; r++) {
      for (var c = 0; c < C; c++) {
        if (c + 1 < C && darkRatioV(vTrace[c], grid.rows[r][0], grid.rows[r][1]) < need) {
          union(r * C + c, r * C + c + 1);
        }
        if (r + 1 < R && darkRatioH(grid.rows[r][1], grid.cols[c][0], grid.cols[c][1]) < need) {
          union(r * C + c, (r + 1) * C + c);
        }
      }
    }

    var regions = {};
    for (var rr = 0; rr < R; rr++) {
      for (var cc = 0; cc < C; cc++) {
        var root = find(rr * C + cc);
        if (!regions[root]) regions[root] = { r0: rr, r1: rr, c0: cc, c1: cc };
        var g2 = regions[root];
        g2.r0 = Math.min(g2.r0, rr); g2.r1 = Math.max(g2.r1, rr);
        g2.c0 = Math.min(g2.c0, cc); g2.c1 = Math.max(g2.c1, cc);
      }
    }
    return { find: find, regions: regions, cols: C };
  }

  /**
   * 這一格有沒有字，以及字靠哪一邊。
   * 對齊是看「墨跡離左右兩邊各多遠」：清冊的金額靠右、標題置中，
   * 全部輸出成靠左，即使每個字都對，擺在一起也一眼就看得出不像原稿。
   */
  var inkTmp = null;
  function inspectInk(canvas, x0, y0, w, h, minInk) {
    if (!(w > 0 && h > 0)) return { ink: false, align: 'left' };
    if (!inkTmp) inkTmp = document.createElement('canvas');
    var ctx = inkTmp.getContext('2d', { willReadFrequently: true });
    inkTmp.width = w; inkTmp.height = h;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
    ctx.drawImage(canvas, x0, y0, w, h, 0, 0, w, h);
    var d = ctx.getImageData(0, 0, w, h).data;
    var dark = 0, inner = 0, first = -1, last = -1;
    for (var y = 0; y < h; y++) {
      var row = y * w * 4;
      for (var x = 0; x < w; x++) {
        if (d[row + x * 4] >= 170) continue;
        dark++;
        // 外圈 3px 不算：格線的殘餘都貼在邊上，真的字在中間（見 PW.routeBlank）
        if (x >= 3 && y >= 3 && x < w - 3 && y < h - 3) inner++;
        if (first < 0 || x < first) first = x;
        if (x > last) last = x;
      }
    }
    if (dark / (w * h) < minInk || first < 0) return { ink: false, align: 'left' };
    var left = first, right = w - 1 - last;
    // 差距小於格寬的 8% 就算置中；否則哪邊留白多就靠另一邊
    var tol = Math.max(3, w * 0.08);
    // 格子擠不擠：字的上緣或下緣離裁圖邊界只剩 3px 以內就算擠（見 ocrCells 的 PAD）。
    // 整排幾乎全暗的是格線殘餘，不是字，量的時候跳過。
    var lineCol = new Uint8Array(w);
    for (var xc = 0; xc < w; xc++) {
      var nc = 0;
      for (var yc = 0; yc < h; yc++) if (d[(yc * w + xc) * 4] < 170) nc++;
      if (nc >= h * 0.95) lineCol[xc] = 1;
    }
    var topInk = -1, botInk = -1;
    for (var yy = 0; yy < h; yy++) {
      var n = 0, r2 = yy * w * 4;
      for (var xx = 0; xx < w; xx++) if (!lineCol[xx] && d[r2 + xx * 4] < 170) n++;
      if (n === 0 || n >= w * 0.95) continue;
      if (topInk < 0) topInk = yy;
      botInk = yy;
    }
    return {
      ink: true,
      innerRatio: inner / (w * h),
      tight: topInk >= 0 && Math.min(topInk, h - 1 - botInk) <= 3,
      align: Math.abs(left - right) <= tol ? 'center' : (left > right ? 'right' : 'left')
    };
  }

  /**
   * 去掉表格四邊「整排都空」的列或欄，並同步裁掉格線座標與合併範圍。
   *
   * 外框畫兩條線時會多切出一條空列或空欄，在 Word 裡看起來就是表格邊上
   * 多了一條細縫。只在整排一個字都沒有時才裁，所以不可能裁掉真的內容。
   */
  function trimEdges(res, grid) {
    var cells = res.cells || [];
    if (!cells.length || !cells[0].length) return res;
    var nRows = cells.length, nCols = grid.cols.length;

    function blank(v) { return String(v === undefined || v === null ? '' : v).trim() === ''; }
    function rowEmpty(i) { return cells[i].every(blank); }
    function colEmpty(j) {
      return cells.every(function (row) { return blank(row[j]); });
    }

    var top = 0, bottom = nRows - 1, left = 0, right = nCols - 1;
    while (bottom - top >= 1 && rowEmpty(top)) top++;
    while (bottom - top >= 1 && rowEmpty(bottom)) bottom--;
    while (right - left >= 1 && colEmpty(left)) left++;
    while (right - left >= 1 && colEmpty(right)) right--;
    if (top === 0 && left === 0 && bottom === nRows - 1 && right === nCols - 1) return res;

    function cut(arr) {
      return arr.slice(top, bottom + 1).map(function (row) { return row.slice(left, right + 1); });
    }
    res.cells = cut(cells);
    if (res.align) res.align = cut(res.align);
    res.merges = (res.merges || []).map(function (m) {
      return {
        r0: m.r0 - top, r1: m.r1 - top,
        c0: m.c0 - left, c1: m.c1 - left
      };
    }).filter(function (m) {
      return m.r0 >= 0 && m.c0 >= 0 &&
        m.r1 <= bottom - top && m.c1 <= right - left &&
        (m.r1 > m.r0 || m.c1 > m.c0);
    });
    grid.rows = grid.rows.slice(top, bottom + 1);
    grid.cols = grid.cols.slice(left, right + 1);
    return res;
  }

  /**
   * 有文字層的表格：格線從算圖抓（向量線條算出來是乾淨的黑線），
   * 內容直接用文字層的座標放進格子——完全不經過 OCR，所以一個字都不會錯。
   *
   * 這條路以前根本不存在：表格還原只實作在 OCR 那一邊，於是「法規附表」那種
   * 有文字層又有格線的向量 PDF，整張表會被攤平成一堆零散段落；使用者改成強制
   * OCR 反而更糟——把清晰的向量文字光柵化再猜一次，錯字是憑空多出來的。
   */
  function textCells(page, canvas, scale, grid, opts) {
    opts = opts || {};
    var minInk = opts.minInk === undefined ? 0.002 : opts.minInk;
    var inset = opts.inset === undefined ? 2 : opts.inset;
    var rows = grid.rows, cols = grid.cols;
    var merged = findRegions(canvas, grid);
    var vp = page.getViewport({ scale: scale });

    return page.getTextContent().then(function (tc) {
      var buckets = {};      // 合併區域編號 → 落在裡面的文字片段
      var above = [], below = [];
      var top = rows[0][0], bottom = rows[rows.length - 1][1];

      ((tc && tc.items) || []).forEach(function (it) {
        if (!it || typeof it.str !== 'string' || it.str.trim() === '') return;
        var tr = it.transform || [1, 0, 0, 1, 0, 0];
        // 文字層的座標是「還沒套用 /Rotate」的，要用 viewport 轉到畫布座標
        var pt = vp.convertToViewportPoint(tr[4], tr[5]);
        var x = pt[0], y = pt[1], ri = -1, ci = -1, i;
        for (i = 0; i < rows.length; i++) if (y >= rows[i][0] && y <= rows[i][1]) { ri = i; break; }
        for (i = 0; i < cols.length; i++) if (x >= cols[i][0] && x <= cols[i][1]) { ci = i; break; }
        if (ri < 0 || ci < 0) { (y < top ? above : below).push(it); return; }
        var root = merged.find(ri * merged.cols + ci);
        (buckets[root] = buckets[root] || []).push(it);
      });

      var out = [], align = [], spans = [], done = {};
      rows.forEach(function (r, ri) {
        out.push([]); align.push([]);
        cols.forEach(function (c, ci) {
          var idx = out[ri].push('') - 1;
          align[ri].push('left');
          var root = merged.find(ri * merged.cols + ci);
          var reg = merged.regions[root];
          if (done[root] || reg.r0 !== ri || reg.c0 !== ci) return;
          done[root] = true;
          if (reg.r1 > reg.r0 || reg.c1 > reg.c0) spans.push(reg);

          var got = buckets[root];
          if (got && got.length) {
            out[ri][idx] = PW.itemsToLines(got).join(' ').replace(/\s+/g, ' ').trim();
          }
          var x0 = Math.round(cols[reg.c0][0] + inset), y0 = Math.round(rows[reg.r0][0] + inset);
          var w = Math.round(cols[reg.c1][1] - cols[reg.c0][0] - inset * 2);
          var h = Math.round(rows[reg.r1][1] - rows[reg.r0][0] - inset * 2);
          align[ri][idx] = inspectInk(canvas, x0, y0, w, h, minInk).align;
        });
      });

      return {
        cells: out, align: align, merges: spans,
        // 表格外的那幾行也走 x 座標的折行與縮排（附表底下的「註：（一）（二）」就是條列）
        above: PW.rowsToLines(PW.itemsToRows(above)),
        below: PW.rowsToLines(PW.itemsToRows(below))
      };
    });
  }

  function ocrCells(worker, canvas, grid, opts) {
    opts = opts || {};
    var inset = opts.inset === undefined ? 5 : opts.inset;   // 避開格線本身
    var minInk = opts.minInk === undefined ? 0.002 : opts.minInk;
    // 裁圖送進辨識前的縮放。算圖解析度高於原稿時縮回去，免得辨識模糊的放大像素。
    var cellScale = opts.cellScale > 0 ? opts.cellScale : 1;
    // 選用的高準確度辨識器。**不是整份換掉，是逐格決定**：
    // Tesseract 先讀，讀出來沒有中文又短的（數字、百分比、年資，或 `O7 TTh` 那種亂碼）
    // 才送給它再讀一次。兩個模型的強弱是逐格的，不是逐份的——見 PW.numericCell。
    var alt = typeof opts.recognizer === 'function' ? opts.recognizer : null;
    var rows = grid.rows, cols = grid.cols;
    var merged = findRegions(canvas, grid);

    // pad：四周補多少白邊。Tesseract 對「字貼著圖邊」的裁圖很不行——格子很擠的表
    // （俸額表一列 34px、字高 22px）裁下來幾乎沒有留白，實測純數字欄 124 格它只讀對 30 格，
    // 補 12px 白邊變 89 格。再放大沒有用（1.5 倍 87、2 倍 78）。
    // 數字加強模型相反，它自己會裁到墨跡，補了白邊反而把逗號讀成句點（122 → 107），
    // 所以兩個模型各吃各的裁圖。
    //
    // **只有擠的格子才補**（inspectInk 的 tight）。格子寬鬆時裁圖本來就有留白，
    // 再補反而變差：實測附表三的年資欄「二十七」變成「一+七」、「二十六」變成「二十六1」
    // （邊上的格線殘餘原本貼在圖邊被忽略，補了白邊就變成圖中間的一條直線）。
    var PAD = opts.pad === undefined ? 12 : opts.pad;
    function cropCell(x0, y0, w, h, scale, pad) {
      var p = pad || 0;
      var c = document.createElement('canvas');
      var cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
      c.width = cw + p * 2;
      c.height = ch + p * 2;
      var cx = c.getContext('2d');
      cx.fillStyle = '#fff'; cx.fillRect(0, 0, c.width, c.height);
      cx.imageSmoothingQuality = 'high';
      cx.drawImage(canvas, x0, y0, w, h, p, p, cw, ch);
      return c;
    }

    function clean(text) {
      return PW.normalizeText(text || '').replace(/[|｜]/g, '').replace(/\s+/g, ' ').trim();
    }

    // pdfTextOnly＝只要隱形文字層、不要圖。整頁那份已經有圖了，
    // 這裡再帶一份圖進來只會讓檔案大一倍。
    // 不在這裡釋放 canvas：同一張圖可能還要餵給高準確度模型。
    function recognizeCell(wk, cell) {
      return wk.recognize(
        cell,
        opts.pdf ? { pdfTitle: opts.title || '辨識結果', pdfTextOnly: true } : {},
        { text: true, blocks: false, hocr: false, tsv: false, pdf: !!opts.pdf }
      ).then(function (res) { return (res && res.data) || {}; });
    }

    var out = [];        // 每一列的格子文字
    var spans = [];      // 真正跨格的區域，要傳到 Word 去做 gridSpan / vMerge
    var confs = [];
    var align = [];      // 每一格的水平對齊（金額靠右、標題置中）
    var jobs = [];       // 有辨識到東西的格子；隱形文字層靠它
    var done = {};       // 同一個合併區域只辨識一次
    rows.forEach(function () { out.push([]); align.push([]); });

    // 逐格辨識佔密格表大半的時間，而一個 tesseract worker 只吃一顆核心。
    // 多開幾個同時跑：每一格各自獨立、Tesseract 又是確定性的，所以結果逐字相同，
    // 只要照原本的順序（由上到下、由左到右）收回來。
    var pool = [worker].concat(opts.extraWorkers || []);
    // 數字加強模型在主執行緒上只有一個 session，一次只能進一格
    var altLock = Promise.resolve();
    function altOnce(cell) {
      var mine = altLock.then(function () { return alt(cell); });
      altLock = mine.then(function () {}, function () {});
      return mine;
    }

    // 先把要辨識的格子列出來（這一段是同步的，不碰 OCR）
    var tasks = [];
    rows.forEach(function (r, ri) {
      cols.forEach(function (c, ci) {
        var idx = out[ri].push('') - 1;
        align[ri].push('left');
        var root = merged.find(ri * merged.cols + ci);
        var reg = merged.regions[root];
        // 合併的格子只在左上角那一格填字，其餘留白
        if (done[root] || reg.r0 !== ri || reg.c0 !== ci) return;
        done[root] = true;
        if (reg.r1 > reg.r0 || reg.c1 > reg.c0) spans.push(reg);

        var x0 = Math.round(cols[reg.c0][0] + inset), y0 = Math.round(rows[reg.r0][0] + inset);
        var w = Math.round(cols[reg.c1][1] - cols[reg.c0][0] - inset * 2);
        var h = Math.round(rows[reg.r1][1] - rows[reg.r0][0] - inset * 2);
        if (w < 6 || h < 6) return;
        var look = inspectInk(canvas, x0, y0, w, h, minInk);
        if (!look.ink) return;
        tasks.push({ ri: ri, idx: idx, x0: x0, y0: y0, w: w, h: h, look: look, got: null });
      });
    });

    var watch = typeof opts.onCell === 'function' ? opts.onCell : null;
    var next = 0, started = 0;

    function readCell(wk, task) {
      var pad = task.look.tight ? PAD : 0;
      task.pad = pad;
      // 兩張裁圖：raw 沒補白邊（原本的行為），padded 只有擠的格子才有
      var raw = null;
      function getRaw() {
        if (!raw) raw = cropCell(task.x0, task.y0, task.w, task.h, cellScale, 0);
        return raw;
      }
      var padded = pad ? cropCell(task.x0, task.y0, task.w, task.h, cellScale, pad) : null;
      function drop() {
        if (raw) raw.width = raw.height = 0;
        if (padded) padded.width = padded.height = 0;
      }
      // Tesseract 一定要跑：它既是預設的文字來源，也是「這一格該不該換模型」的依據，
      // 而且可搜尋 PDF 的隱形文字層一律取自它。
      return recognizeCell(wk, padded || getRaw()).then(function (d) {
        // 補白邊救的是數字；中文不一定（實測附表三「三十八」變「三+入」，
        // 俸額表的「五」卻是補了才讀對）。所以補了之後讀出來不是乾淨數字的、
        // 或是數字但把握很低的，沒補的那張也讀一次——兩個都是 Tesseract、尺度相同，
        // 信心可以直接比，沒補的把握比較大就用它（那就跟原本的行為一模一樣）。
        if (!padded || (PW.isCleanNumber(clean(d.text)) && d.confidence >= 60)) return d;
        return recognizeCell(wk, getRaw()).then(function (d2) {
          // 補過的已經讀成乾淨數字時，沒補的要「自己很有把握」（≥ 80）才換得掉它：
          // 俸額表有幾格補過的讀對了但信心不到 60，沒補的讀成「和1」「之7」信心反而略高。
          var need = PW.isCleanNumber(clean(d.text)) ? 80 : 0;
          if ((d2.confidence || 0) > (d.confidence || 0) && (d2.confidence || 0) >= need) { task.pad = 0; return d2; }
          return d;
        });
      }).then(function (d) {
        var text = clean(d.text);
        // 量測用的觀測孔（onCell）：要比較不同的路由規則，得先知道「同一格兩個模型各讀成什麼、
        // 各有多少信心」。一次跑完全部記下來，之後掃門檻就不必再跑 OCR。
        // 注意：多個 worker 時呼叫順序不保證是格子順序，要配對請用 r／c。
        var blank = text === '';
        var go = alt && (blank ? PW.routeBlank(task.look.innerRatio) : PW.routeCell(text, d.confidence));
        if (!go) {
          if (watch) watch({ r: task.ri, c: task.idx, tess: text, conf: d.confidence, alt: null });
          return { d: d, text: text, conf: d.confidence };
        }
        // 另一個模型一律先讀沒補白邊的裁圖（數字要這樣讀：補了白邊逗號會變句點）。
        // 擠的格子裡的文字格再讀一次補過的，同一個模型的信心可以直接比，
        // 補過的那張把握比較大才換——見 PW.altWantsPad。平手就留沒補的，那是原本的行為。
        return altOnce(getRaw()).then(function (r1) {
          if (!padded || !PW.altWantsPad(text)) return r1;
          return altOnce(padded).then(function (r2) {
            var c1 = r1 && r1.text ? (r1.confidence || 0) : 0;
            return (r2 && r2.text && (r2.confidence || 0) > c1) ? r2 : r1;
          });
        }).then(function (r) {
          var t2 = clean(r && r.text);
          if (watch) watch({ r: task.ri, c: task.idx, tess: text, conf: d.confidence, alt: t2, altConf: r && r.confidence });
          var ok = blank ? PW.acceptBlankFill(t2, r && r.confidence) : PW.acceptAlt(text, t2);
          // 讀成空白、或把中文格讀成純數字，都不採用——那一格寧可留 Tesseract 讀到的
          if (!ok) return { d: d, text: text, conf: d.confidence };
          return { d: d, text: t2, conf: r && r.confidence };
        }, function () {
          // 高準確度模型出事就退回 Tesseract 的結果，不要整份轉檔失敗
          return { d: d, text: text, conf: d.confidence };
        });
      }).then(function (got) {
        drop();
        task.got = got;
      }, function (err) {
        drop();
        throw err;
      });
    }

    function drain(wk) {
      if (next >= tasks.length) return Promise.resolve();
      // 一頁密格表要跑一分多鐘，取消不能等整頁做完
      if (opts.signal && opts.signal.aborted) return Promise.reject(new Error('已取消'));
      var task = tasks[next++];
      if (typeof opts.onProgress === 'function') opts.onProgress(++started, tasks.length);
      return readCell(wk, task).then(function () { return drain(wk); });
    }

    function setPsm(mode) {
      return Promise.all(pool.map(function (wk) {
        return wk.setParameters({ tessedit_pageseg_mode: mode });
      }));
    }

    // 一格就是一小塊文字，用 SINGLE_BLOCK 比 AUTO 準。跑完（或中途出事）都要還原成 '3'。
    return setPsm('6').then(function () {
      return Promise.all(pool.map(drain));
    }).then(function () {
      return setPsm('3');
    }, function (err) {
      return setPsm('3').then(function () { throw err; }, function () { throw err; });
    }).then(function () {
      tasks.forEach(function (task) {
        var got = task.got, t = got.text;
        out[task.ri][task.idx] = t;
        if (t === '') return;
        align[task.ri][task.idx] = task.look.align;
        if (typeof got.conf === 'number') confs.push(got.conf);
        // 隱形文字層是照「含白邊的那張圖」產的，疊回頁面時範圍要跟著往外擴
        var m = (task.pad || 0) / cellScale;
        jobs.push({
          ri: task.ri, idx: task.idx, x: task.x0 - m, y: task.y0 - m, w: task.w + m * 2, h: task.h + m * 2,
          text: t, pdf: got.d.pdf ? Uint8Array.from(got.d.pdf) : null
        });
      });
      return {
        cells: out,
        align: align,
        merges: spans,
        overlays: jobs.filter(function (j) { return j.pdf && j.text !== ''; })
          .map(function (j) { return { x: j.x, y: j.y, w: j.w, h: j.h, pdf: j.pdf }; }),
        // 整頁辨識用的是 SPARSE_TEXT，它的信心分數天生偏低、也不代表表格內容的品質。
        // 有逐格結果就報逐格的，那才是使用者拿到的東西。
        confidence: confs.length
          ? confs.reduce(function (a, b) { return a + b; }, 0) / confs.length
          : null
      };
    });
  }

  /** 把 tesseract blocks 攤成一顆一顆的字（含座標），給填格子用 */
  function blocksToWords(blocks) {
    var words = [];
    (blocks || []).forEach(function (b) {
      ((b && b.paragraphs) || []).forEach(function (p) {
        ((p && p.lines) || []).forEach(function (ln) {
          ((ln && ln.words) || []).forEach(function (wd) {
            if (wd && wd.bbox && String(wd.text || '').trim()) {
              words.push({ text: wd.text, bbox: wd.bbox });
            }
          });
        });
      });
    });
    return words;
  }

  /** 取出落在表格範圍外的行（表格內的字已經填進格子，不要再重複一次） */
  function linesOutside(blocks, box) {
    var out = [];
    (blocks || []).forEach(function (b) {
      ((b && b.paragraphs) || []).forEach(function (p) {
        var any = false;
        ((p && p.lines) || []).forEach(function (ln) {
          var bb = ln && ln.bbox;
          if (!bb) return;
          var cy = (bb.y0 + bb.y1) / 2, cx = (bb.x0 + bb.x1) / 2;
          var inside = box && cy >= box.y0 && cy <= box.y1 && cx >= box.x0 && cx <= box.x1;
          if (inside) return;
          var text = String(ln.text || '').replace(/\n+$/, '');
          if (text.trim() === '') return;
          // x／size 一起帶出去，表格外那幾行才排得回原稿的縮排（附表底下的「（一）（二）」）
          out.push({ y: cy, text: text, x: bb.x0, size: Math.abs(bb.y1 - bb.y0) });
          any = true;
        });
        if (any) out.push({ y: null, text: '', x: null, size: 0 });   // 段落之間留白行
      });
    });
    return out;
  }

  // ------------------------------------------------------------ OCR worker

  function createOcr(langs, onLog) {
    if (!global.Tesseract) throw new Error('tesseract.js 沒載入，請確認 vendor/tesseract/ 檔案齊全');
    var options = {
      workerPath: TESS_WORKER,
      corePath: TESS_CORE,
      langPath: TESS_DATA,
      gzip: true,
      errorHandler: function (e) { if (global.console) console.error('[ocr]', e); }
    };
    // 只有真的有 logger 才傳。傳 logger: undefined 會蓋掉 tesseract 自己的預設空函式，
    // 進度回報時就會炸出 "b is not a function"。
    if (typeof onLog === 'function') options.logger = onLog;
    return global.Tesseract.createWorker(langs, 1, options).then(function (worker) {
      return worker.setParameters({
        preserve_interword_spaces: '1',
        // tesseract.js 的預設是 SINGLE_BLOCK（把整頁當成一塊文字），不是 Tesseract 官方的 AUTO。
        // 對有表格、有分欄的公文那個預設是錯的：實測一張清冊，SINGLE_BLOCK 只抓回 2/10 個金額
        // 且把不同列的數字併在一起，改成 AUTO 之後 10/10 全中。
        tessedit_pageseg_mode: '3'
      }).then(function () { return worker; });
    });
  }

  /**
   * 辨識一張 canvas。
   * opts: {blocks:Boolean 需要逐行信心, pdf:Boolean 需要可搜尋 PDF 的那一頁,
   *        psm:String 版面模式，跑完會還原成 '3'}
   * hocr／tsv 一律關掉——用不到，開著只是白白多花時間與記憶體。
   */
  function ocrCanvas(worker, canvas, opts) {
    opts = opts || {};
    var wantBlocks = !!opts.blocks;
    var wantPdf = !!opts.pdf;
    var psm = opts.psm;
    var pre = psm ? worker.setParameters({ tessedit_pageseg_mode: String(psm) }) : Promise.resolve();
    return pre.then(function () {
      return worker.recognize(
        canvas,
        wantPdf ? { pdfTitle: opts.title || '辨識結果' } : {},
        { text: true, blocks: wantBlocks, hocr: false, tsv: false, pdf: wantPdf }
      );
    }).then(function (res) {
      return psm ? worker.setParameters({ tessedit_pageseg_mode: '3' }).then(function () { return res; }) : res;
    }, function (err) {
      if (!psm) throw err;
      return worker.setParameters({ tessedit_pageseg_mode: '3' }).then(function () { throw err; });
    }).then(function (res) {
      var d = (res && res.data) || {};
      return {
        text: d.text || '',
        blocks: d.blocks || null,
        confidence: typeof d.confidence === 'number' ? d.confidence : null,
        pdf: d.pdf ? Uint8Array.from(d.pdf) : null
      };
    });
  }

  // -------------------------------------------------------------- 主流程

  /**
   * 轉一份 PDF。
   * opts: {mode:'auto'|'ocr'|'text', langs, dpi, pageSpec, merge,
   *        wantPdf:Boolean 順便產生可搜尋 PDF, minConfidence:Number 略過低信心的行}
   * onProgress({phase, page, index, total, percent, message})
   * signal: {aborted:Boolean}，設成 true 就會在下一頁邊界停下來
   */
  function convert(arrayBuffer, opts, onProgress, signal) {
    opts = opts || {};
    // 數字加強：永遠開著，但**用到才載**。
    //
    // 它只會被 ocrCells 在「Tesseract 讀出來沒有中文又短」的格子上呼叫
    // （PW.numericCell），所以純文字的公文、有文字層的 PDF、沒有表格的掃描件，
    // 一個位元組都不會下載。第一次真的碰到數字格才去抓那 35 MB。
    //
    // 載不起來（離線、被擋）就整趟退回標準辨識——用 altDown 記住，
    // 不然一頁幾十個數字格會各自重試一次。
    var altDown = false;
    var altRec = global.PPOCR ? function (cell) {
      if (altDown) return Promise.reject(new Error('數字加強不可用'));
      return global.PPOCR.init(function (m) {
        report({ phase: 'model', percent: 0, message: m.message });
      }).then(function () {
        return global.PPOCR.recognize(cell);
      }, function (err) {
        altDown = true;
        if (global.console) console.warn('[ppocr] 載入失敗，改用標準辨識：', err);
        report({ phase: 'model', percent: 0, message: '數字加強載入失敗，改用標準辨識' });
        throw err;
      });
    } : null;
    var mode = opts.mode || 'auto';
    var langs = opts.langs || 'chi_tra+eng';
    // 算圖解析度預設跟著原稿的原生解析度走（PW.resolveDpi），畫面上沒有這個選項。
    // opts.dpi 只留給程式呼叫與測試強制指定用。
    var forceDpi = opts.dpi > 0 ? opts.dpi : 0;
    var merge = opts.merge !== false;
    var wantPdf = !!opts.wantPdf;
    var minConfidence = opts.minConfidence || 0;
    var wantTables = opts.tables !== false;
    var report = onProgress || function () {};
    var abort = signal || {};

    // 使用者丟進來的可能是 JPG／PNG。先包成一頁 PDF，後面完全共用同一條路。
    var isImage = !!PW.sniffImage(new Uint8Array(arrayBuffer));
    // pdf.js 會接管（detach）傳進去的 buffer，之後要拿原始位元組來複製「本來就有文字層」
    // 的頁面就拿不到了，所以先留一份（圖檔要留的是包好的那份，不是原圖）。
    var original = null;
    var pdf = null, worker = null, pages = [], usedOcr = false, lowConfLines = 0, tablesFound = 0;

    // 頁面方向。'auto' 表示第一次要 OCR 的時候順便偵測，之後沿用同一個角度——
    // 同一批掃描件方向一致是常態，每頁都偵測一次太慢。
    var rotateMode = opts.rotate === undefined ? 'auto' : opts.rotate;
    var rotation = rotateMode === 'auto' ? null : PW.normalizeAngle(rotateMode);
    var rotationInfo = null;

    function ensureRotation(page) {
      if (rotation !== null) return Promise.resolve(rotation);
      report({ phase: 'orient', percent: 0, message: '判斷頁面方向（側躺的掃描件要先轉正才讀得懂）' });
      return detectOrientation(worker, page).then(function (info) {
        // 沒把握就不要動它。把一張本來就正的頁面轉歪，比什麼都不做糟得多——
        // 實測一張正立的小表格被判成 90°，整張表變成亂碼，而偵測器自己是說「把握不大」的。
        rotation = info.confident ? info.deg : 0;
        rotationInfo = info;
        return rotation;
      });
    }

    // 逐格辨識用的額外 worker。第一次碰到表格才開，沒有表格的文件一個都不會多開。
    var extra = null;
    function ensureExtra() {
      if (extra) return extra;
      var n = opts.workers > 0 ? opts.workers
        : PW.poolSize(global.navigator && global.navigator.hardwareConcurrency,
          global.navigator && global.navigator.deviceMemory);
      var mk = [];
      for (var k = 1; k < n; k++) {
        // 多開失敗（記憶體不夠）就少一個，不要讓整份轉檔跟著失敗
        mk.push(createOcr(langs).then(function (wk) { return wk; }, function () { return null; }));
      }
      extra = Promise.all(mk).then(function (ws) { return ws.filter(Boolean); });
      return extra;
    }

    function cleanup() {
      var jobs = [];
      if (extra) {
        jobs.push(extra.then(function (ws) {
          return Promise.all(ws.map(function (wk) {
            return Promise.resolve(wk.terminate()).catch(function () {});
          }));
        }));
        extra = null;
      }
      if (worker) { jobs.push(Promise.resolve(worker.terminate()).catch(function () {})); worker = null; }
      if (pdf) { try { pdf.destroy(); } catch (e) { /* 已經關掉就算了 */ } pdf = null; }
      return Promise.all(jobs);
    }

    function ensureWorker() {
      if (worker) return Promise.resolve(worker);
      report({ phase: 'ocr-init', percent: 0, message: '載入辨識模型（第一次比較久，之後瀏覽器會自己留著）' });
      return createOcr(langs, function (m) {
        if (m && m.status && /loading|initializ|recognizing/.test(m.status)) {
          report({ phase: 'ocr-init', percent: Math.round((m.progress || 0) * 100), message: m.status });
        }
      }).then(function (w) { worker = w; return w; });
    }

    report({ phase: 'read', percent: 0, message: isImage ? '把圖檔包成一頁 PDF' : '讀取 PDF' });

    return (isImage ? imageToPdf(new Uint8Array(arrayBuffer)) : Promise.resolve(arrayBuffer))
      .then(function (src) {
        if (wantPdf) original = new Uint8Array(src).slice();
        return loadPdf(src);
      }).then(function (doc) {
      pdf = doc;
      var wanted = PW.parsePageRange(opts.pageSpec, pdf.numPages);
      if (!wanted.length) throw new Error('頁碼範圍沒有選到任何一頁');

      var chain = Promise.resolve();
      wanted.forEach(function (pageNo, idx) {
        chain = chain.then(function () {
          if (abort.aborted) throw new Error('已取消');
          report({
            phase: 'page', page: pageNo, index: idx, total: wanted.length,
            percent: Math.round((idx / wanted.length) * 100), message: '處理第 ' + pageNo + ' 頁'
          });
          return pdf.getPage(pageNo).then(function (page) {
            // 1 倍的 viewport 就是這一頁的實際尺寸（pt），而且已經把 /Rotate 算進去。
            // Word 的紙張直接照它走，不要再猜 A4。
            var vp1 = page.getViewport({ scale: 1 });
            var pageWPt = vp1.width, pageHPt = vp1.height;
            var areaIn2 = (pageWPt / 72) * (pageHPt / 72);
            return Promise.all([pageTextLines(page), pageHasImage(page), nativeDpi(page)])
              .then(function (pair) {
              var lines = pair[0].lines, textSizes = pair[0].sizes, hasImage = pair[1];
              // 逐格辨識時要把裁圖縮回原稿本身的解析度：放大模糊的像素不會多出細節，
              // 只會讓辨識變差（實測同一列金額，200 dpi 原生對 3 個、300 dpi 只對 1 個；
              // 整頁「不該出現的英文字母」53 個 vs 110 個）。
              // 但整頁那一趟相反，SPARSE_TEXT 在高解析度下抓得比較齊，所以算圖照使用者選的來。
              var native = pair[2];
              var charCount = lines.join('').replace(/\s/g, '').length;
              if (!PW.shouldOcr(charCount, mode, { areaIn2: areaIn2, imageHeavy: hasImage })) {
                // 這一頁本來就有文字層：可搜尋 PDF 直接沿用原頁，畫質與檔案大小都比重畫好
                var base = {
                  pageWPt: pageWPt, pageHPt: pageHPt,
                  sizePt: PW.estimateFontPt(textSizes, { emRatio: 1 }),
                  linePt: pair[0].pitchPt
                };
                var plain = { lines: lines, source: 'text', confidence: null, pdf: null, layout: base };
                if (!wantTables) return plain;

                // 有文字層也可能有表格（法規附表就是這樣）。格線一樣從算圖抓，
                // 但內容直接用文字層的座標放進格子，完全不經過 OCR。
                // 這張圖只拿來找線、不辨識，但不能太低：150 dpi 底下向量細線
                // 反鋸齒之後最暗只有 127，縮圖再一平均就被判定成「沒有線」，
                // 於是整張表被當成一個大合併格。200 dpi 是實心黑（最暗 0）。
                return renderPage(page, 200).then(function (r) {
                  var rules = detectRules(r.canvas);
                  var grid = (rules && rules.hLines.length >= 2 && rules.vLines.length >= 2)
                    ? PW.buildGrid(rules.hLines, rules.vLines) : null;
                  if (!grid || grid.rows.length < 2 || grid.cols.length < 2) {
                    r.canvas.width = r.canvas.height = 0;
                    return plain;
                  }
                  report({
                    phase: 'table', page: pageNo, index: idx, total: wanted.length,
                    percent: Math.round((idx / wanted.length) * 100),
                    message: '還原第 ' + pageNo + ' 頁的表格（' +
                      grid.rows.length + ' 列 × ' + grid.cols.length + ' 欄）'
                  });
                  return textCells(page, r.canvas, r.scale, grid).then(function (res) {
                    trimEdges(res, grid);
                    if (!PW.tableHasContent(res.cells)) {
                      r.canvas.width = r.canvas.height = 0;
                      return plain;
                    }
                    base.colWidths = grid.cols.map(function (c) { return c[1] - c[0]; });
                    base.rowHeights = grid.rows.map(function (rr) {
                      return Math.round((rr[1] - rr[0]) / r.scale * 20);
                    });
                    base.align = res.align;
                    base.merges = res.merges;
                    base.landscape = r.canvas.width > r.canvas.height;
                    r.canvas.width = r.canvas.height = 0;
                    tablesFound++;
                    return {
                      lines: res.above
                        .concat([''])
                        .concat(res.cells.map(PW.formatTableRow))
                        .concat([''])
                        .concat(res.below),
                      source: 'text', confidence: null, pdf: null, layout: base
                    };
                  });
                }, function () { return plain; });
              }
              return ensureWorker().then(function (w) {
                return ensureRotation(page).then(function () { return w; });
              }).then(function (w) {
                var pageDpi = forceDpi || PW.resolveDpi(native);
                return renderPage(page, pageDpi).then(function (r) {
                  var scale = r.scale;   // 算圖時 1pt 佔幾個 px，量字級與列高都要用
                  report({
                    phase: 'ocr', page: pageNo, index: idx, total: wanted.length,
                    percent: Math.round((idx / wanted.length) * 100), message: '辨識第 ' + pageNo + ' 頁'
                  });
                  var upright = rotateCanvas(r.canvas, rotation);
                  if (upright !== r.canvas) r.canvas.width = r.canvas.height = 0;

                  // 掃描件幾乎都會歪一點點。矯正除了讓 OCR 準一些，更是抓格線的前提：
                  // 只歪 0.25 度，一條橫線跨 3000px 就會漂移 13px，不矯正根本抓不到。
                  var skew = wantTables ? estimateSkew(upright) : 0;
                  var flat = deskewCanvas(upright, skew);
                  if (flat !== upright) upright.width = upright.height = 0;

                  var rules = wantTables ? detectRules(flat) : null;
                  var grid = rules ? PW.buildGrid(rules.hLines, rules.vLines) : null;
                  function readCells() {
                    report({
                      phase: 'table', page: pageNo, index: idx, total: wanted.length,
                      percent: Math.round((idx / wanted.length) * 100),
                      message: '還原第 ' + pageNo + ' 頁的表格（' + grid.rows.length + ' 列 × ' + grid.cols.length + ' 欄）'
                    });
                    return ensureExtra().then(function (xs) {
                      return ocrCells(w, flat, grid, {
                        extraWorkers: xs,
                        pdf: wantPdf, title: opts.title || '辨識結果',
                        recognizer: altRec,
                        onCell: opts.onCell,
                        signal: abort,
                        // 進度條原本只在換頁時動，單頁清冊會停在 0% 一分多鐘，看起來像當機
                        onProgress: function (at, all) {
                          report({
                            phase: 'table', page: pageNo, index: idx, total: wanted.length,
                            percent: Math.round(((idx + at / all) / wanted.length) * 100),
                            message: '還原第 ' + pageNo + ' 頁的表格，第 ' + at + '/' + all + ' 格'
                          });
                        },
                        // 算圖用了 300 dpi、原稿只有 200 dpi 的話，裁圖縮回 2/3 再辨識
                        cellScale: native > 0 ? Math.min(1, native / (scale * 72)) : 1
                      });
                    });
                  }

                  // 試過「不產 PDF 時把表格塗白、整頁那一趟只讀表格外」，省得多但輸出會變，
                  // 沒有採用——見 CLAUDE.md「整頁那一趟不要塗白表格」。
                  return Promise.resolve(null).then(function (cellsRes) {
                    var pageImg = flat;
                    return toJpeg(pageImg).then(function (img) {
                      if (pageImg !== flat) pageImg.width = pageImg.height = 0;
                      return ocrCanvas(w, img, {
                        // blocks 一律要：表格外那幾行要靠座標判斷在表格上面還是下面
                        blocks: true,
                        pdf: wantPdf,
                        title: opts.title || '辨識結果',
                        // 抓得到格線＝這是密格表。AUTO（PSM 3）的整頁版面分析在這種表上會崩：
                        // 實測一張薪資清冊，AUTO 只讀回 195 字／30 個數字，SPARSE_TEXT（11）
                        // 讀回 813 字／344 個數字，帳號與金額也只有它抓得到。
                        // 這份整頁辨識的結果是「可搜尋 PDF 的文字層」與「表格外那幾行」的來源，
                        // 版面亂沒關係，字有沒有抓到才要緊；表格內容另外走逐格辨識。
                        psm: grid ? '11' : '3'
                      });
                    }).then(function (out) {
                      out.rules = rules;
                      out.grid = grid;
                      out.skew = skew;
                      out.pxPerPt = scale;
                      // 字級與行距要在 flat 還在的時候量，下面幾行就把它釋放掉了
                      var m = measureTextHeight(flat);
                      out.textPx = m.textPx;
                      out.pitchPx = m.pitchPx;
                      if (!grid) { flat.width = flat.height = 0; return out; }
                      return (cellsRes ? Promise.resolve(cellsRes) : readCells()).then(function (res) {
                        trimEdges(res, grid);
                        out.cells = res.cells;
                        out.overlays = res.overlays;
                        out.canvasW = flat.width;
                        out.canvasH = flat.height;
                        // 整頁辨識用的是 SPARSE_TEXT，它的信心分數天生偏低、也不代表
                        // 表格內容的品質。有逐格結果就報逐格的，那才是使用者拿到的東西。
                        if (typeof res.confidence === 'number') out.confidence = res.confidence;
                        out.tableLayout = {
                          // 欄寬比例直接取格線之間的距離，Word 那邊再換算成 twips
                          colWidths: grid.cols.map(function (c) { return c[1] - c[0]; }),
                          // 列高要絕對值（twips）：33 列的表全部交給 Word 自動撐高，
                          // 比例就跟原稿完全不同了。px → pt → twips
                          rowHeights: grid.rows.map(function (r) {
                            return Math.round((r[1] - r[0]) / scale * 20);
                          }),
                          align: res.align,
                          merges: res.merges,
                          // 原稿是橫的就讓 Word 也用橫式，不然 7 欄擠進直式 A4 會糊成一團
                          landscape: flat.width > flat.height
                        };
                        flat.width = flat.height = 0;
                        return out;
                      });
                    });
                  });
                }).then(function (out) {
                  usedOcr = true;
                  var lines = null;
                  // 這一頁的行是不是走過「x 座標版面還原」（縮排寫在行首、折行已接好）
                  var laidOut = false;
                  // 紙張與字級跟表格無關，抓不到表格也要帶出去。
                  // emRatio 1＝「OCR 量到的行框高度」就是字級：拿已知 16pt 的測試
                  // fixture 實測，量到 16.08pt（中文字填滿字身框，一行裡總有字碰到上下緣）。
                  var layout = {
                    pageWPt: pageWPt, pageHPt: pageHPt,
                    sizePt: out.textPx > 0 && out.pxPerPt > 0
                      ? PW.snapFontPt(out.textPx / out.pxPerPt)
                      : null,
                    // 行距也照原稿走。合不合理由 core.js 的 resolveLinePt 把關，
                    // 過不了就整份退回 1.5 倍——照著錯的數字排版比用預設值糟。
                    linePt: out.pitchPx > 0 && out.pxPerPt > 0
                      ? out.pitchPx / out.pxPerPt
                      : null
                  };

                  // 先試著把表格還原出來；還原不成就退回原本的純文字流程
                  if (out.grid && out.cells && PW.tableHasContent(out.cells)) {
                    var g2 = out.grid;
                    var box = {
                      x0: g2.cols[0][0], x1: g2.cols[g2.cols.length - 1][1],
                      y0: g2.rows[0][0], y1: g2.rows[g2.rows.length - 1][1]
                    };
                    var outside = linesOutside(out.blocks, box);
                    var above = outside.filter(function (l) { return l.y !== null && l.y < box.y0; });
                    var below = outside.filter(function (l) { return l.y === null || l.y > box.y1; });
                    lines = []
                      .concat(PW.rowsToLines(above))
                      .concat([''])
                      .concat(out.cells.map(PW.formatTableRow))
                      .concat([''])
                      .concat(PW.rowsToLines(below));
                    laidOut = true;
                    if (out.tableLayout) {
                      layout.colWidths = out.tableLayout.colWidths;
                      layout.rowHeights = out.tableLayout.rowHeights;
                      layout.align = out.tableLayout.align;
                      layout.merges = out.tableLayout.merges;
                      layout.landscape = out.tableLayout.landscape;
                    }
                    tablesFound++;
                  }

                  if (!lines) {
                    if (out.blocks) {
                      // 走跟文字層同一條版面還原：行框的左緣就是縮排，折行照 x 接回去。
                      // 座標取自矯正過的那張圖（已轉正、已去傾斜），所以行與行對得齊。
                      var got = PW.blocksToRows(out.blocks, { minConfidence: minConfidence });
                      lowConfLines += got.dropped;
                      lines = PW.rowsToLines(got.rows);
                      laidOut = true;
                    } else {
                      lines = PW.normalizeText(out.text).split('\n');
                    }
                  }

                  return {
                    lines: lines,
                    laidOut: laidOut,
                    source: 'ocr',
                    confidence: out.confidence,
                    rotation: rotation,
                    skew: out.skew,
                    layout: layout,
                    // 逐格辨識的隱形文字層，疊到可搜尋 PDF 上才不會漏掉表格裡的字
                    overlays: out.overlays || null,
                    canvasW: out.canvasW || 0,
                    canvasH: out.canvasH || 0,
                    pdf: out.pdf
                  };
                });
              });
            }).then(function (res) {
              page.cleanup();
              // 走過 x 座標版面還原的頁面：折行已經接好、縮排寫在行首了，
              // 再套一次「沒標點就接下一行」只會把好不容易分對的段落黏回去。
              // 有文字層的頁面座標是精確值，一律不再接；掃描件的行框有誤差，
              // 所以那個勾選框仍然有用，留給使用者決定要不要再接一次。
              var laidOut = res.source === 'text' || res.laidOut;
              var clean = PW.normalizeText(res.lines.join('\n'), { keepIndent: laidOut }).split('\n');
              pages.push({
                page: pageNo,
                // 表格列各自成段：接行規則會把 | 開頭的列黏成一坨，那就不成表了
                paragraphs: PW.linesToParagraphs(clean, {
                  merge: res.source === 'text' ? false : merge,
                  keepIndent: laidOut,
                  keepAlone: PW.isTableRow
                }),
                source: res.source,
                confidence: res.confidence,
                rotation: res.rotation === undefined ? null : res.rotation,
                layout: res.layout || null,
                overlays: res.overlays || null,
                canvasW: res.canvasW || 0,
                canvasH: res.canvasH || 0,
                pdf: res.pdf || null
              });
            });
          });
        });
      });

      return chain.then(function () {
        report({ phase: 'done', percent: 100, total: wanted.length, message: '完成' });
        return {
          pages: pages,
          numPages: pdf.numPages,
          usedOcr: usedOcr,
          lowConfLines: lowConfLines,
          tablesFound: tablesFound,
          rotation: rotation,
          rotationInfo: rotationInfo,
          originalBytes: original
        };
      });
    }).then(function (out) {
      return cleanup().then(function () { return out; });
    }, function (err) {
      return cleanup().then(function () { throw err; });
    });
  }

  global.PWConvert = {
    loadPdf: loadPdf,
    imageToPdf: imageToPdf,
    renderPage: renderPage,
    rotateCanvas: rotateCanvas,
    detectOrientation: detectOrientation,
    estimateSkew: estimateSkew,
    deskewCanvas: deskewCanvas,
    detectRules: detectRules,
    findRegions: findRegions,
    blocksToWords: blocksToWords,
    pageTextLines: pageTextLines,
    pageHasImage: pageHasImage,
    nativeDpi: nativeDpi,
    textCells: textCells,
    trimEdges: trimEdges,
    toJpeg: toJpeg,
    toGray: toGray,
    measureTextHeight: measureTextHeight,
    createOcr: createOcr,
    ocrCanvas: ocrCanvas,
    convert: convert
  };
}(typeof globalThis !== 'undefined' ? globalThis : window));
