/*
 * ppocr.js — 選用的高準確度辨識層
 *
 * PaddleOCR PP-OCRv6 的中文辨識模型，用 ONNX Runtime Web 在瀏覽器裡跑。
 * 一樣零對外連線：runtime 與模型都在 vendor/ppocr/。
 *
 * 為什麼要有這一層：Tesseract 在掃描的密格表上會把粗體金額讀成亂碼。
 * 實測同一份薪資清冊的「實發數」那一列，Tesseract 七格對一格，這支七格全對；
 * 另一份附表的年資欄從 16/26 變成 23/26，整份「不該出現的英文字母」從 79 個
 * 降到 12 個。代價是要多下載約 35 MB，所以做成選用、而且**用到才載**。
 *
 * 只做辨識、不做偵測：格子是我們自己用格線切出來的，比模型的文字偵測準得多
 * （實測改用偵測模型，年資欄反而從 23/26 掉到 10/26——它會把一格切成好幾塊）。
 */
(function (global) {
  'use strict';

  var BASE = 'vendor/ppocr/';
  var MODEL = 'PP-OCRv6_rec_small.onnx';
  var KEYS = 'keys-v6.txt';
  var S2T = 's2t.json';
  var WASM = 'ort-wasm-simd-threaded.wasm';
  var RUNTIME = 'ort.wasm.bundle.min.mjs';

  var IMG_H = 48;          // PP-OCRv6 辨識模型固定吃 48 像素高（ONNX 的 input 就寫死 48）
  var MIN_W = 16;
  var MAX_W = 1600;        // 再寬就是整列黏在一起了，切掉免得記憶體爆掉
  var INK = 170;           // 比這暗就算墨跡

  function abs(p) {
    var base = (global.document && global.document.baseURI) ||
      (global.location && global.location.href) || '';
    return base ? new URL(p, base).href : p;
  }

  var ready = null;        // Promise<{session, chars}>，只初始化一次

  /**
   * 載入 runtime 與模型。第一次呼叫才會下載那 35 MB，
   * 所以絕對不要在頁面載入時就呼叫它。
   */
  function init(onProgress) {
    if (ready) return ready;
    var report = onProgress || function () {};
    ready = Promise.resolve().then(function () {
      report({ phase: 'model', message: '下載高準確度辨識模型（約 35 MB，只有第一次要等）' });
      return import(abs(BASE + RUNTIME));
    }).then(function (mod) {
      var ort = mod.default || mod;
      // 單執行緒：多執行緒要 SharedArrayBuffer，那需要 COOP/COEP 標頭，
      // 而我們是純靜態站，不想為了它動部署設定。
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.simd = true;
      ort.env.wasm.wasmPaths = { wasm: abs(BASE + WASM) };
      ort.env.logLevel = 'error';
      return Promise.all([
        ort.InferenceSession.create(abs(BASE + MODEL), { executionProviders: ['wasm'] }),
        fetch(abs(BASE + KEYS)).then(function (r) {
          if (!r.ok) throw new Error('辨識模型的字典載入失敗（HTTP ' + r.status + '）');
          return r.text();
        }),
        fetch(abs(BASE + S2T)).then(function (r) { return r.ok ? r.json() : {}; },
          function () { return {}; })
      ]);
    }).then(function (parts) {
      var session = parts[0];
      // CTC 的類別順序是固定的：blank、字典、空白。順序錯了會整片解錯字。
      var chars = [''].concat(parts[1].replace(/\r/g, '').split('\n')).concat([' ']);
      return {
        session: session,
        chars: chars,
        s2t: parts[2] || {},
        input: session.inputNames[0],
        output: session.outputNames[0]
      };
    }).catch(function (err) {
      ready = null;        // 失敗就讓下次可以重試
      throw err;
    });
    return ready;
  }

  /** 把整格裁到只剩墨跡（留一點白邊）。整格白底只有一個字時長寬比太極端，模型會讀不到 */
  function inkBox(data, w, h, pad) {
    var x0 = w, x1 = -1, y0 = h, y1 = -1;
    for (var y = 0; y < h; y++) {
      var row = y * w * 4;
      for (var x = 0; x < w; x++) {
        if (data[row + x * 4] >= INK) continue;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    if (x1 < 0) return null;
    return {
      x: Math.max(0, x0 - pad), y: Math.max(0, y0 - pad),
      w: Math.min(w, x1 + 1 + pad) - Math.max(0, x0 - pad),
      h: Math.min(h, y1 + 1 + pad) - Math.max(0, y0 - pad)
    };
  }

  /**
   * 把一張 canvas 轉成模型吃的張量。
   * 規格照 PaddleOCR：高度固定 48、寬度依長寬比、每個通道 (x/255 - 0.5) / 0.5。
   */
  function toTensor(canvas, ort) {
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    var src = ctx.getImageData(0, 0, canvas.width, canvas.height);
    var box = inkBox(src.data, canvas.width, canvas.height, 6);
    if (!box) return null;

    var ratio = box.w / box.h;
    var W = Math.min(MAX_W, Math.max(MIN_W, Math.ceil(IMG_H * ratio)));
    var tmp = document.createElement('canvas');
    tmp.width = W; tmp.height = IMG_H;
    var tctx = tmp.getContext('2d', { willReadFrequently: true });
    tctx.fillStyle = '#fff'; tctx.fillRect(0, 0, W, IMG_H);
    tctx.imageSmoothingQuality = 'high';
    tctx.drawImage(canvas, box.x, box.y, box.w, box.h, 0, 0, W, IMG_H);

    var d = tctx.getImageData(0, 0, W, IMG_H).data;
    var out = new Float32Array(3 * IMG_H * W);
    var plane = IMG_H * W;
    for (var y = 0; y < IMG_H; y++) {
      for (var x = 0; x < W; x++) {
        var i = (y * W + x) * 4, o = y * W + x;
        out[o] = (d[i] / 255 - 0.5) / 0.5;
        out[plane + o] = (d[i + 1] / 255 - 0.5) / 0.5;
        out[2 * plane + o] = (d[i + 2] / 255 - 0.5) / 0.5;
      }
    }
    tmp.width = tmp.height = 0;
    return new ort.Tensor('float32', out, [1, 3, IMG_H, W]);
  }

  /**
   * 簡體轉正體。v4 主要是簡體語料訓練的，公文裡會冒出「实發數」「所得税」這種混用；
   * v6 的字典有 18708 字、正體字齊全，實測 12 組公文常用詞（含「撫卹」「註記」
   * 這兩個 v4 字典裡根本沒有的字）不套這張表也全對。
   *
   * **所以這一層現在是保險，不是主力**——留著的理由是它只可能把簡體換成正體，
   * 沒有下檔風險，而真實掃描件比合成字糊得多，不值得為了省 46 KB 把安全網拆掉。
   *
   * **只轉一對一的字**（3741 個）。像「发」可能是「發」也可能是「髮」，
   * 而「台」「里」「余」「谷」本來就是正體字，那 239 個一對多的一律不動——
   * 在薪資與法規文件上，猜錯一個字比留著一個看得出來的簡體字糟得多。
   */
  function toTraditional(text, map) {
    if (!map) return text;
    var out = '';
    for (var i = 0; i < text.length; i++) {
      var c = text.charAt(i);
      out += (map[c] || c);
    }
    return out;
  }

  /** CTC 貪婪解碼：每個時間點取最大值，連續重複的併掉，blank（0）丟掉 */
  function decode(data, dims, chars) {
    var T = dims[1], C = dims[2];
    var text = '', conf = 0, n = 0, last = -1;
    for (var t = 0; t < T; t++) {
      var base = t * C, best = 0, bestV = -1;
      for (var c = 0; c < C; c++) {
        if (data[base + c] > bestV) { bestV = data[base + c]; best = c; }
      }
      if (best !== 0 && best !== last) {
        text += chars[best] || '';
        conf += bestV; n++;
      }
      last = best;
    }
    return { text: text.trim(), confidence: n ? (conf / n) * 100 : 0 };
  }

  /**
   * 辨識一張 canvas（一格）。回 {text, confidence}。
   * 沒有墨跡就回空字串，不必送進模型。
   */
  function recognize(canvas, onProgress) {
    return init(onProgress).then(function (m) {
      return import(abs(BASE + RUNTIME)).then(function (mod) {
        var ort = mod.default || mod;
        var tensor = toTensor(canvas, ort);
        if (!tensor) return { text: '', confidence: 0 };
        var feeds = {};
        feeds[m.input] = tensor;
        return m.session.run(feeds).then(function (res) {
          var out = res[m.output];
          var got = decode(out.data, out.dims, m.chars);
          got.text = toTraditional(got.text, m.s2t);
          return got;
        });
      });
    });
  }

  global.PPOCR = {
    init: init,
    recognize: recognize,
    // 給測試用
    inkBox: inkBox,
    decode: decode,
    toTraditional: toTraditional
  };
}(typeof globalThis !== 'undefined' ? globalThis : window));
