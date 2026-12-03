/*
 * core.js — 掃描 PDF 轉 Word 的純函式層
 *
 * 這裡只放「輸入什麼就回什麼」的函式：不碰 DOM、不碰 worker、不碰網路。
 * 瀏覽器以 <script src="app/core.js"> 載入後掛在 window.PW，
 * Node 測試則直接 require 這一份（不另存副本，副本會跟站上的碼悄悄走鐘）。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.PW = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------------------------------------------------------------- 文字判別

  var CJK = /[⺀-⻿぀-ヿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ]/;
  // 全形標點（含中文標點），前後不該補空格
  var CJK_PUNCT = /[　-〿！-／：-＠［-｀｛-･]/;

  function isCjk(ch) { return !!ch && CJK.test(ch); }
  function isCjkish(ch) { return !!ch && (CJK.test(ch) || CJK_PUNCT.test(ch)); }

  // ---------------------------------------------------------------- 頁碼範圍

  /**
   * 解析頁碼範圍字串。支援 "1-3,5"、"8-"（到最後一頁）、全形逗號與破折號。
   * 空字串、只有空白、或完全解析不出東西 → 回傳全部頁碼。
   * 超出範圍的頁碼會被夾回 1..total，重複的只留一次，一律遞增排序。
   */
  function parsePageRange(spec, total) {
    var all = [];
    for (var p = 1; p <= total; p++) all.push(p);
    if (total <= 0) return [];
    if (spec === null || spec === undefined) return all;

    var s = String(spec)
      .replace(/[，、]/g, ',')   // ，、 → ,
      .replace(/[‐-―－〜～]/g, '-') // ‐–—－〜～ → -
      .replace(/\s+/g, '');
    if (!s) return all;

    var picked = Object.create(null);
    var got = false;
    s.split(',').forEach(function (part) {
      if (!part) return;
      var m = /^(\d*)-(\d*)$/.exec(part);
      if (m) {
        var a = m[1] ? parseInt(m[1], 10) : 1;
        var b = m[2] ? parseInt(m[2], 10) : total;
        if (a > b) { var t = a; a = b; b = t; }
        a = Math.max(1, a); b = Math.min(total, b);
        for (var i = a; i <= b; i++) { picked[i] = true; got = true; }
        return;
      }
      if (/^\d+$/.test(part)) {
        var n = parseInt(part, 10);
        if (n >= 1 && n <= total) { picked[n] = true; got = true; }
      }
    });
    if (!got) return all;
    return Object.keys(picked).map(Number).sort(function (x, y) { return x - y; });
  }

  // ---------------------------------------------------------- 文字層 → 行

  /**
   * 把 pdf.js getTextContent() 的 items 還原成一行一行的字串。
   * items 只需要 {str, width, height, transform:[a,b,c,d,x,y], hasEOL}。
   * 換行判斷：item.hasEOL 或 y 座標跳動超過半個字高。
   * 同一行內 x 有明顯空隙時補一個半形空格（中日韓字之間的空格稍後會被清掉）。
   */
  function itemsToLines(items, opts) {
    return itemsToRows(items, opts).map(function (r) { return r.text; });
  }

  /**
   * 把文字矩陣的位置投影到「這段文字自己的座標系」：
   * x＝沿著行前進的方向（行內由左到右），y＝跨行的方向。
   *
   * 直排的文字（`tr[4]`／`tr[5]` 剛好對調）不這樣算就會整個錯。實測一份法規附表，
   * 表格底下那四行註記是躺著畫的：畫面上四行左緣切齊，`tr[4]` 卻是
   * 301 → 315 → 329 → 356 一路往右，於是被判成一層比一層深的縮排。
   * 正立的文字算出來就是 `tr[4]`／`tr[5]` 本身，一個位元都不會變。
   */
  function inlinePos(tr) {
    var a = tr[0] || 0, b = tr[1] || 0;
    var len = Math.sqrt(a * a + b * b);
    if (!(len > 0)) return { x: tr[4] || 0, y: tr[5] || 0 };
    var ux = a / len, uy = b / len;
    var e = tr[4] || 0, f = tr[5] || 0;
    return { x: e * ux + f * uy, y: -e * uy + f * ux };
  }

  /**
   * 同上，但每一行連 x 座標與字級一起回傳：`[{text, x, size}]`。
   * 空行以 `{text:''}` 表示。公文的版面（縮排階層、標題）就是靠這兩個值還原的。
   *
   * **空行只在「垂直間距明顯變大」時才產生**。pdf.js 會在每一行開頭送一個
   * `{str:'', hasEOL:true}` 的空標記，照著它 flush 會在每一行後面都吐一個空行，
   * 而空行等於分段——續行就永遠接不回同一段，Word 裡每一行都變成獨立段落。
   */
  function itemsToRows(items, opts) {
    opts = opts || {};
    var gapRatio = opts.gapRatio === undefined ? 0.28 : opts.gapRatio;
    // 行距超過字級這個倍數才算「真的空了一行」。fixture 的 16pt 字、32pt 行距是 2.0，
    // 所以門檻要明顯高於 2；真的空一行會是 4 倍左右。
    var breakRatio = opts.breakRatio === undefined ? 2.6 : opts.breakRatio;
    var rows = [];
    var buf = '', bufX = null, bufSize = 0, touched = false;
    var lastY = null, lastEnd = null, lastSize = 0;

    function flush() {
      var t = buf.replace(/[ \t]+$/, '');
      if (t.trim() !== '') rows.push({ text: t, x: bufX, size: bufSize });
      buf = ''; bufX = null; touched = false;
    }
    function blank() {
      if (rows.length && rows[rows.length - 1].text !== '') rows.push({ text: '', x: null, size: 0 });
    }

    (items || []).forEach(function (it) {
      if (!it || typeof it.str !== 'string') return;
      var tr = it.transform || [1, 0, 0, 1, 0, 0];
      var p = inlinePos(tr);
      var x = p.x, y = p.y;
      var size = Math.abs(it.height || tr[3] || 0) || lastSize || 10;
      var w = typeof it.width === 'number' ? it.width : 0;
      var empty = it.str === '';

      if (lastY !== null && Math.abs(y - lastY) > Math.max(1, size * 0.5)) {
        var gap = Math.abs(y - lastY);
        flush();
        // 門檻用「前後兩行較大的那個字級」。只看這一行的字級時，
        // 夾在段落中間的裝訂線（字級 9、行距照常 26）會被算成空了一行，
        // 於是段落在那裡被切成兩半，續行再也接不回去。
        if (gap > Math.max(size, lastSize || size) * breakRatio) blank();
      } else if (lastEnd !== null && buf !== '') {
        var g = x - lastEnd;
        if (g > size * gapRatio && !/\s$/.test(buf) && !/^\s/.test(it.str)) buf += ' ';
      }

      if (!empty) {
        if (!touched) { bufX = x; bufSize = size; touched = true; }
        buf += it.str;
        lastEnd = x + w;
        lastSize = size;
        lastY = y;
      } else if (lastY === null) {
        // 行首的空標記：只拿它的 y 當基準，不要讓它自己 flush 出一個空行
        lastY = y;
      }
      if (it.hasEOL && touched) { flush(); lastY = null; lastEnd = null; }
    });
    flush();

    while (rows.length && rows[rows.length - 1].text === '') rows.pop();
    return rows;
  }

  /**
   * 從文字層量原稿的行距（pt）：相鄰兩行基線的距離取中位數。
   *
   * 有文字層時基線座標是精確值，不必量影像。分行的判準跟 itemsToLines 一致
   * （y 差超過半個字高就是換行），兩邊才不會對不起來。
   *
   * 大於中位數 3 倍的間距丟掉：那是段落之間的空白或分欄跳回頁首，不是行距。
   */
  function linePitchFromItems(items) {
    var ys = [], lastY = null, lastSize = 0;
    (items || []).forEach(function (it) {
      if (!it || typeof it.str !== 'string' || it.str.trim() === '') return;
      var tr = it.transform || [1, 0, 0, 1, 0, 0];
      var y = inlinePos(tr).y;
      var size = Math.abs(it.height || tr[3] || 0) || lastSize || 10;
      if (lastY === null || Math.abs(y - lastY) > Math.max(1, size * 0.5)) ys.push(y);
      lastY = y; lastSize = size;
    });
    if (ys.length < 3) return null;
    ys.sort(function (a, b) { return b - a; });      // PDF 座標由下往上，由上而下排
    var gaps = [];
    for (var i = 1; i < ys.length; i++) {
      var d = ys[i - 1] - ys[i];
      if (d > 0.5) gaps.push(d);
    }
    if (gaps.length < 2) return null;
    var m = medianOf(gaps);
    if (m === null) return null;
    // 只有兩段間距時濾不掉離群值（中位數就是那兩個的平均），所以改成要求它們本來就一致；
    // 一份只有三行的公文首頁量得出行距是好事，但拿「一段行距＋一段段落間距」的平均去排版是壞事。
    if (gaps.length === 2) {
      var lo = Math.min(gaps[0], gaps[1]), hi = Math.max(gaps[0], gaps[1]);
      return hi <= lo * 1.5 ? m : null;
    }
    var kept = gaps.filter(function (d) { return d <= m * 3; });
    return kept.length >= 3 ? medianOf(kept) : m;
  }

  /** 條列標號：這一行是新的一項，不可能是上一行的續行 */
  var LIST_MARK = /^([一二三四五六七八九十百]+[、\.]|\(?[0-9]+[\)\.、]|[（(][一二三四五六七八九十]+[）)]|[•‧・*※#]|[^\s]{2,3}[：:])/;

  /** 出現最多次的值（取眾數）。並列時取小的，左緣才不會被右側區塊帶走 */
  function modeOf(nums, tol) {
    var a = (nums || []).filter(function (v) { return typeof v === 'number' && isFinite(v); });
    if (!a.length) return null;
    var t = tol === undefined ? 2 : tol;
    var best = null, bestN = 0;
    a.forEach(function (v) {
      var n = 0;
      a.forEach(function (u) { if (Math.abs(u - v) <= t) n++; });
      if (n > bestN || (n === bestN && best !== null && v < best)) { best = v; bestN = n; }
    });
    return best;
  }

  /**
   * 把 itemsToRows 的結果排成「帶縮排的行」，並把續行接回同一行。
   *
   * **判準是 x 座標，不是標點**。原本靠「這一行有沒有以標點結尾」猜，兩邊都會錯：
   * 公文的續行不帶標點（會被漏接），而標題也不帶標點（會被誤接進下一段）。
   * 改成看縮排：**比所屬段落的首行更靠右就是續行**，同層或更靠左就是新的一段。
   * 但開頭是條列標號（一、／（一）／1.／主旨：）的一律另起一段——
   * 「說明：」後面的「一、」比它右，卻絕不是它的續行。
   *
   * **階層是從這一頁自己用到的左緣推出來的，不是拿字寬去除**。
   * 除法在邊界上會抖：同一份公文的「（一）」離左緣 40pt，字級 16.3 算出來是 2.45 層，
   * 字級 16 就變成 2.5 層——四捨五入之後一個是第 2 層、一個是第 3 層，
   * 同樣的版面兩種結果。改成把實際出現的左緣分群、排序，第幾個就是第幾層。
   *
   * 縮排以「每層兩個半形空格」寫在行首，預覽框看得見、也改得動；
   * 版面不另外藏一份看不見的結構。
   */
  function rowsToLines(rows, opts) {
    opts = opts || {};
    var list = (rows || []).filter(function (r) { return r && typeof r.text === 'string'; });
    var xs = [], sizes = [];
    list.forEach(function (r) {
      if (r.text === '') return;
      if (typeof r.x === 'number') xs.push(r.x);
      if (r.size > 0) sizes.push(r.size);
    });
    // 字級的分群容差要相對於字級本身，不能寫死一個 pt 值：
    // 掃描件那條路餵進來的是**算圖的像素**（16pt 在 300 dpi 是 66px），
    // 固定 0.6 在那裡等於完全不分群，眾數就只是「出現最多次的那個 px 值」。
    var midSize = medianOf(sizes) || 12;
    var baseX = modeOf(xs, Math.max(1, midSize * 0.15));
    var bodySize = modeOf(sizes, Math.max(0.6, midSize * 0.04)) || 12;
    var unit = bodySize > 0 ? bodySize : 12;
    var maxLevel = opts.maxLevel === undefined ? 4 : opts.maxLevel;

    /** 這個 x 算不算「內文的縮排」：太左是裝訂線，太右是另一個區塊（右上角的檔號） */
    function inBody(x) {
      if (typeof x !== 'number' || baseX === null) return false;
      return x >= baseX - unit * 0.5 && x <= baseX + unit * 8;
    }

    // 第一趟：濾雜訊、把續行接回去，先不管縮排
    var out = [];
    var curX = null;
    list.forEach(function (r) {
      if (r.text === '') {
        if (out.length && out[out.length - 1].text !== '') out.push({ text: '', x: null });
        curX = null;
        return;
      }
      // 裝訂線的「裝」「訂」「線」與頁碼不是內文。
      // 認字不認「字小又短」：只看後者會誤殺公文右上角的「檔號：」（實測 3 個字、
      // 字級 10.4，內文 16.3 的七成是 11.4，整行就這樣消失了）。而且雙面印的偶數頁
      // 裝訂線在**右邊**（實測第 2 頁 x=549、第 1 頁 x=39），只擋左邊也會漏。
      // 所以判準是「就是那三個字、單獨一行、而且落在內文區塊之外」。
      if (/^[裝訂線]$/.test(r.text) && typeof r.x === 'number' && !inBody(r.x)) return;
      if (/^第\s*\d+\s*頁[，,、\s]*共\s*\d+\s*頁$/.test(r.text)) return;

      // 續行：比所屬段落的首行右，但只右一點點。右到超過六個字寬的是另一個區塊
      // （公文右上角的「電子信箱：」在 x=348、內文在 x=71），不是折行。
      var cont = curX !== null && typeof r.x === 'number' &&
        r.x > curX + unit * 0.5 && r.x <= curX + unit * 6 && !LIST_MARK.test(r.text);
      if (cont && out.length) {
        out[out.length - 1].text += r.text;
        return;
      }
      out.push({ text: r.text, x: r.x });
      curX = r.x;
    });
    while (out.length && out[out.length - 1].text === '') out.pop();

    // 第二趟：真正用到的左緣有哪幾種，排序之後第幾個就是第幾層。
    // **一個縮排階層至少要有兩行用到它**：掃描件的行框左緣本來就有誤差，
    // 只出現一次的左緣多半是量歪的，不是真的多一層——實測一份掃描附表，
    // 註記底下的「1、2、3、」三行各自落在三個相差幾像素的位置上，
    // 不設下限就變成「有的縮一層、有的不縮」，比整片靠左還難看。
    var found = [];
    out.forEach(function (r) {
      if (r.text === '' || !inBody(r.x)) return;
      for (var i = 0; i < found.length; i++) {
        if (Math.abs(found[i].x - r.x) <= unit * 0.4) { found[i].n++; return; }
      }
      found.push({ x: r.x, n: 1 });
    });
    found.sort(function (a, b) { return a.x - b.x; });
    var stops = found.filter(function (s, i) { return i === 0 || s.n >= 2; })
      .map(function (s) { return s.x; });

    // 落在兩個階層之間的行，算它左邊那一層——量歪幾像素不該讓整行掉回最左邊
    function levelOf(x) {
      if (!inBody(x)) return 0;
      var lv = 0;
      for (var i = 0; i < stops.length; i++) {
        if (x >= stops[i] - unit * 0.4) lv = i;
      }
      return Math.min(maxLevel, lv);
    }

    return out.map(function (r) {
      if (r.text === '') return '';
      return new Array(levelOf(r.x) + 1).join('  ') + r.text;
    });
  }

  // ------------------------------------------------------------ 文字清理

  /**
   * 清掉 OCR / 文字層常見的雜訊：
   * 中日韓字之間被塞進去的空格、全形空白、行尾空白、三行以上的空行。
   * 中文與英數之間保留一個半形空格（讀起來才不會黏在一起）。
   */
  function normalizeText(text, opts) {
    if (text === null || text === undefined) return '';
    // keepIndent：留住行首空白。rowsToLines 用「每層兩格」把縮排階層寫在行首，
    // 清到一半再砍掉行首空白，階層就白算了。
    var keepIndent = !!(opts && opts.keepIndent);
    var s = String(text)
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/　/g, ' ');

    // 逐行處理，避免跨行誤刪
    var out = s.split('\n').map(function (line) {
      var indent = '';
      if (keepIndent) {
        var m = /^[ \t]+/.exec(line);
        if (m) { indent = m[0].replace(/\t/g, '  '); line = line.slice(m[0].length); }
      }
      var t = line.replace(/[ \t]+/g, ' ');
      // 中日韓字（含全形標點）之間的空格：刪掉。要跑兩次，"中 文 字" 的空格會互相卡住。
      for (var i = 0; i < 2; i++) {
        t = t.replace(/([⺀-⻿　-〿぀-ヿ㐀-䶿一-鿿豈-﫿！-･]) +(?=[⺀-⻿　-〿぀-ヿ㐀-䶿一-鿿豈-﫿！-･])/g, '$1');
      }
      // OCR 常把千分位逗號後面多讀出一個空格（「14, 260」「304, 395」），
      // 而這種格子多半有「元」「％」之類的中文，不會被數字加強接手，所以在這裡收掉。
      // 限定「逗號後正好三位數、而且後面不再接數字」，不會動到真正的列舉（「1, 2, 3」）。
      // 要跑到不再變動為止：一次替換會吃掉下一組的前導數字，
      // 「1, 234, 567」單跑一次只收得掉前面那個。
      for (var k = 0; k < 4; k++) {
        var before = t;
        t = t.replace(/(\d),[ \t]+(\d{3})(?!\d)/g, '$1,$2');
        if (t === before) break;
      }
      t = t.replace(/[ \t]+$/, '').replace(/^[ \t]+/, '');
      return t === '' ? '' : indent + t;
    }).join('\n');

    return out.replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n+$/, '');
  }

  // ------------------------------------------------------------ 行 → 段落

  var END_PUNCT = /[。．\.！!？?；;：:、，,]$/;

  /**
   * 把「一行一行」併成「一段一段」。
   * 空行＝分段。merge 打開時，中文行若沒有以標點結尾，會和下一行接起來
   * （掃描件的斷行是版面造成的，不是作者的段落）。
   */
  function linesToParagraphs(lines, opts) {
    opts = opts || {};
    var merge = opts.merge !== false;
    // keepAlone(line)：這一行要自己成一段，不跟前後黏在一起。
    // 表格列就是靠這個保住的——接行規則會把 `| 甲 | 乙 |` 黏成一坨，那就不成表了。
    var keepAlone = typeof opts.keepAlone === 'function' ? opts.keepAlone : null;
    // keepIndent：行首空白是縮排階層（見 rowsToLines），保留給 paragraphXml 換成 w:ind
    var keepIndent = !!opts.keepIndent;
    var paras = [];
    var cur = '';

    function push() {
      var t = keepIndent ? cur.replace(/\s+$/, '') : cur.trim();
      if (t.trim() !== '') paras.push(t);
      cur = '';
    }

    (lines || []).forEach(function (raw) {
      var s0 = String(raw === null || raw === undefined ? '' : raw);
      var line = keepIndent ? s0.replace(/\s+$/, '') : s0.trim();
      if (keepIndent && line.trim() === '') line = '';
      if (!keepIndent) line = line.trim();
      if (line === '') { push(); return; }
      if (keepAlone && keepAlone(line)) { push(); paras.push(line); return; }
      if (cur === '') { cur = line; return; }
      if (!merge) { push(); cur = line; return; }
      if (keepAlone && keepAlone(cur)) { push(); cur = line; return; }

      var prevCh = cur.charAt(cur.length - 1);
      var nextCh = line.charAt(0);
      if (END_PUNCT.test(cur)) { push(); cur = line; return; }
      // 條列符號、編號開頭的一行，一律另起一段
      if (/^([一二三四五六七八九十百]+[、\.]|\(?[0-9]+[\)\.、]|[（(][一二三四五六七八九十]+[）)]|[•‧・*※#])/.test(line)) {
        push(); cur = line; return;
      }
      // 接到上一行後面時，這一行的縮排就沒有意義了（縮排屬於段落，不屬於行中間）
      if (keepIndent) { line = line.replace(/^[ \t]+/, ''); nextCh = line.charAt(0); }
      if (isCjkish(prevCh) && isCjkish(nextCh)) cur += line;
      else cur += ' ' + line;
    });
    push();
    return paras;
  }

  // ------------------------------------------------- OCR 逐行信心的過濾

  var LOW_CONF_MARK = '［此行辨識信心低，未轉出］';

  /**
   * 把 tesseract 的 blocks（block → paragraph → line）攤成一行一行，
   * 並把信心低於門檻的行換成標記。
   *
   * 為什麼是「標記」而不是「安靜刪掉」：手寫、蓋章、髒污的地方辨識一定爛，
   * 硬猜出來的字比空白更危險；但整行無聲消失更糟——清冊少一列不會有人發現。
   * minConfidence 給 0（預設）就是不過濾。
   */
  function blocksToLines(blocks, opts) {
    opts = opts || {};
    var min = opts.minConfidence || 0;
    var mark = opts.mark === undefined ? LOW_CONF_MARK : opts.mark;
    var lines = [];
    var dropped = 0;

    (blocks || []).forEach(function (b) {
      ((b && b.paragraphs) || []).forEach(function (p) {
        ((p && p.lines) || []).forEach(function (ln) {
          var text = String((ln && ln.text) || '').replace(/\n+$/, '');
          if (text.trim() === '') return;
          var conf = typeof (ln && ln.confidence) === 'number' ? ln.confidence : 100;
          if (min > 0 && conf < min) {
            dropped++;
            if (mark) lines.push(mark);
            return;
          }
          lines.push(text);
        });
        lines.push('');  // 段與段之間留白行，交給 linesToParagraphs 分段
      });
    });

    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    return { lines: lines, dropped: dropped };
  }

  /**
   * 同上，但帶座標：`[{text, x, size}]`，可以直接餵給 rowsToLines。
   *
   * x 是行框的左緣、size 是行框的高度，兩者同樣是**算圖的像素**——rowsToLines 只比
   * 相對關係，單位是 pt 還是 px 都算得出來，只要兩個值出自同一套座標就好。
   *
   * 座標取自矯正過（轉正、去傾斜）的那張圖，所以同一頁的行才對得齊；
   * 沒有 bbox 的行給 `x: null`，rowsToLines 會當成不縮排、也不接續行。
   *
   * **空行是量出來的，不是照 tesseract 自己分的段**。它的段落切割在公文上會亂切：
   * 實測那份合成公文，「主旨：」與它的續行被分成兩段，照著插一個空行就把
   * 續行的錨點清掉，接不回去了（畫面上是一行孤零零的縮排）。
   *
   * 而且要量**行首到行首的距離（行距）**，不是「上一行底到這一行頂的空隙」：
   * 後者會被夾在中間的裝訂線騙——「裝」的行框只有內文的六成高，於是它到下一行的
   * 空隙看起來特別大，明明是連續的三行卻被判成空了一行。行距不受行框高低影響。
   */
  function blocksToRows(blocks, opts) {
    opts = opts || {};
    var min = opts.minConfidence || 0;
    var mark = opts.mark === undefined ? LOW_CONF_MARK : opts.mark;
    // 行距超過中位數這個倍數才算空了一行（空一行的行距大約是兩倍）
    var breakRatio = opts.breakRatio === undefined ? 1.6 : opts.breakRatio;
    var flat = [];
    var dropped = 0;

    (blocks || []).forEach(function (b) {
      ((b && b.paragraphs) || []).forEach(function (p) {
        ((p && p.lines) || []).forEach(function (ln) {
          var text = String((ln && ln.text) || '').replace(/\n+$/, '');
          if (text.trim() === '') return;
          var conf = typeof (ln && ln.confidence) === 'number' ? ln.confidence : 100;
          if (min > 0 && conf < min) {
            dropped++;
            if (mark) flat.push({ text: mark, x: null, y: null, size: 0 });
            return;
          }
          var bb = ln && ln.bbox;
          var ok = bb && typeof bb.x0 === 'number' &&
            typeof bb.y0 === 'number' && typeof bb.y1 === 'number';
          flat.push({
            text: text,
            x: ok ? bb.x0 : null,
            y: ok ? bb.y0 : null,
            size: ok ? Math.abs(bb.y1 - bb.y0) : 0
          });
        });
      });
    });

    var pitches = [];
    for (var i = 1; i < flat.length; i++) {
      if (flat[i].y !== null && flat[i - 1].y !== null) {
        var d = flat[i].y - flat[i - 1].y;
        if (d > 0) pitches.push(d);
      }
    }
    var midPitch = pitches.length >= 3 ? medianOf(pitches) : null;

    var rows = [];
    flat.forEach(function (r, k) {
      if (k > 0 && midPitch && r.y !== null && flat[k - 1].y !== null) {
        if (r.y - flat[k - 1].y > midPitch * breakRatio &&
            rows.length && rows[rows.length - 1].text !== '') {
          rows.push({ text: '', x: null, size: 0 });
        }
      }
      rows.push({ text: r.text, x: r.x, size: r.size });
    });

    while (rows.length && rows[rows.length - 1].text === '') rows.pop();
    return { rows: rows, dropped: dropped };
  }

  // ------------------------------------------------------------ 頁面方向

  var ORIENTATIONS = [0, 90, 180, 270];

  /**
   * 從「同一頁轉四個方向各辨識一次」的結果裡，挑出正確的方向。
   *
   * 只看信心會選錯，這是實測出來的：一份側躺的清冊，90°（真正立）信心 89，
   * 180°（還是側躺，只是上下顛倒）信心 90——比正立還高。原因是 Tesseract 讀得懂
   * 直排文字，所以文字是對的，但圖仍然是躺的，輸出的可搜尋 PDF 會整頁顛倒。
   *
   * 真正的判準是**文字有沒有水平**：正立時每一行的 bbox 是寬扁的（長寬比中位數 34），
   * 側躺時是窄高的（0.03）。差三個數量級，非常好分。
   * 所以先挑出「行是寬扁的」那些方向，再從中取信心最高的。
   *
   * 也不要用「中文字比例」當依據——辨錯的字也是中文字，四個方向都有八成以上，毫無鑑別力。
   *
   * trials: [{deg, confidence, chars, wideRatio}]，wideRatio 是寬扁行佔的比例（0~1）
   * 回傳 {deg, confidence, confident, horizontal}。
   * confident 為 false 時呼叫端要告訴使用者「這個判斷不保險」，而不是假裝它一定對。
   */
  function pickOrientation(trials, opts) {
    opts = opts || {};
    var minWide = opts.minWide === undefined ? 0.5 : opts.minWide;
    var minConfidence = opts.minConfidence === undefined ? 55 : opts.minConfidence;

    var valid = (trials || []).filter(function (t) {
      return t && typeof t.deg === 'number' && typeof t.confidence === 'number' &&
        (t.chars === undefined || t.chars > 0);
    });
    if (!valid.length) return { deg: 0, confidence: 0, confident: false, horizontal: false };

    function byConfidence(a, b) { return b.confidence - a.confidence; }

    // 先只看「文字是水平的」那些方向。沒有 wideRatio 資料時（呼叫端沒給）就全部視為候選，
    // 退回成純粹比信心，總比整個判斷失效好。
    var horizontal = valid.filter(function (t) {
      return t.wideRatio === undefined || t.wideRatio >= minWide;
    });
    var pool = horizontal.length ? horizontal : valid;
    var best = pool.slice().sort(byConfidence)[0];

    return {
      deg: best.deg,
      confidence: best.confidence,
      horizontal: horizontal.length > 0,
      confident: horizontal.length > 0 && best.confidence >= minConfidence
    };
  }

  /**
   * 0° 試完之後還要試哪幾個方向。
   *
   * 0° 那一趟的行框已經說明文字是橫的還是直的：橫的（寬扁行過半）就只可能是
   * 正立或上下顛倒，再比 180° 就好；直的就只可能是往左或往右躺，比 90° 與 270°。
   * 門檻跟 pickOrientation 的 minWide 是同一個數字，兩邊要一起改。
   * 一行都沒抓到（undefined）無從判斷，照舊另外三個都試。
   */
  function orientationsAfter(wideRatio0) {
    if (typeof wideRatio0 !== 'number' || !isFinite(wideRatio0)) return [90, 180, 270];
    return wideRatio0 >= 0.5 ? [180] : [90, 270];
  }

  /**
   * 逐格辨識要同時開幾個 tesseract worker。
   * 留一顆核心給畫面與數字加強模型；每個 worker 各自載一份辨識模型（一兩百 MB），
   * 所以最多四個，記憶體小的機器（deviceMemory ≤ 4）最多兩個。
   * 瀏覽器不肯講核心數就當成一個，跟原本一樣。
   */
  function poolSize(cores, memGB) {
    var c = Number(cores);
    if (!isFinite(c) || c < 2) return 1;
    var n = Math.min(4, Math.max(1, Math.floor(c) - 1));
    if (Number(memGB) > 0 && Number(memGB) <= 4) n = Math.min(n, 2);
    return n;
  }

  /** 把角度正規化成 0/90/180/270，看不懂的值一律當 0 */
  function normalizeAngle(deg) {
    var n = Number(deg);
    if (!isFinite(n)) return 0;
    n = ((Math.round(n / 90) * 90) % 360 + 360) % 360;
    return n;
  }

  // --------------------------------------------------------- 掃描頁的判定

  /**
   * 這一頁要不要走 OCR。
   * mode: 'auto' 依文字層字數決定、'ocr' 一律 OCR、'text' 一律不 OCR。
   * opts: {threshold 最低字數, areaIn2 頁面面積（平方吋）, imageHeavy 這一頁畫了圖}
   *
   * 門檻不能是一個固定的字數。實測一份掃描的附表，有人在上面補打了 48 個字的標題，
   * 舊的門檻（24 字）就判定「這頁有文字層」，整張表一個字都沒進去，畫面上還顯示成功——
   * 這種失敗使用者不會發現，比整份亂碼還危險。
   *
   * 所以「這一頁畫了圖」（＝可能是掃描件）時，門檻改成隨頁面面積放大：A4 要 290 字。
   * 真的有文字層的 A4 公文動輒四五百字以上，殘留的標題過不了關；
   * 而完全沒有圖的頁面不可能是掃描件，OCR 只會比抽文字層差，門檻就維持原樣。
   * 代價是「有商標圖、字又特別少」的頁面會被拉去 OCR——慢一點，但不會整頁不見。
   */
  function shouldOcr(charCount, mode, opts) {
    if (mode === 'ocr') return true;
    if (mode === 'text') return false;
    var o = (typeof opts === 'number') ? { threshold: opts } : (opts || {});
    var min = o.threshold === undefined ? 24 : o.threshold;
    var area = Number(o.areaIn2);
    if (o.imageHeavy && isFinite(area) && area > 0) min = Math.max(min, Math.round(area * 3));
    return !(charCount > 0 && charCount >= min);
  }

  // ------------------------------------------------------------ 圖檔當來源
  //
  // 使用者手上常常不是 PDF，而是拿手機拍的、或掃描器直接吐出來的 JPG／PNG。
  // 做法是**先把圖包成一頁 PDF，再走原本那條路**：這樣自動判斷、轉正、找格線、
  // 逐格辨識、可搜尋 PDF 全部照舊，一行流程都不必分岔。

  /**
   * 認出 JPEG／PNG，回 `{type, w, h, dpi}`（dpi 沒寫在檔案裡就回 null）。
   * 認不出來回 null——**不要用副檔名判斷**，使用者把 .png 改名成 .jpg 是常有的事。
   */
  function sniffImage(bytes) {
    var b = bytes;
    if (!b || typeof b.length !== 'number' || b.length < 16) return null;

    // PNG：8 位元組簽章 + IHDR（寬高）；密度在選用的 pHYs 區塊裡
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
      var u32 = function (i) { return (b[i] << 24 | b[i + 1] << 16 | b[i + 2] << 8 | b[i + 3]) >>> 0; };
      if (u32(12) !== 0x49484452) return null;                 // 'IHDR'
      var out = { type: 'png', w: u32(16), h: u32(20), dpi: null };
      var p = 8;
      while (p + 8 <= b.length) {
        var len = u32(p), tag = u32(p + 4);
        if (tag === 0x70485973 && p + 8 + 9 <= b.length) {      // 'pHYs'
          // 單位 1＝每公尺幾個像素，其餘（0）是「只有比例、沒有實際尺寸」
          if (b[p + 8 + 8] === 1) out.dpi = u32(p + 8) * 0.0254;
          break;
        }
        if (tag === 0x49444154) break;                          // 到 'IDAT' 就不會再有 pHYs
        p += 12 + len;
        if (!(len >= 0) || p <= 0) break;
      }
      return out.w > 0 && out.h > 0 ? out : null;
    }

    // JPEG：逐段找 SOF（寬高）與 JFIF APP0（密度）
    if (b[0] === 0xff && b[1] === 0xd8) {
      var res = { type: 'jpeg', w: 0, h: 0, dpi: null };
      var i = 2;
      while (i + 3 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }                   // 填充位元組
        var m = b[i + 1];
        if (m === 0xff) { i++; continue; }
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
        if (m === 0xd9 || m === 0xda) break;                    // 影像資料開始，後面不必看
        var seg = (b[i + 2] << 8) | b[i + 3];
        if (seg < 2) break;
        // SOF0-3／5-7／9-11／13-15 都帶寬高；DHT(c4)／DAC(cc) 夾在中間要跳過
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc &&
            i + 9 < b.length) {
          res.h = (b[i + 5] << 8) | b[i + 6];
          res.w = (b[i + 7] << 8) | b[i + 8];
          if (res.dpi !== null) break;
        }
        if (m === 0xe0 && i + 13 < b.length &&
            b[i + 4] === 0x4a && b[i + 5] === 0x46 && b[i + 6] === 0x49 && b[i + 7] === 0x46) {
          var unit = b[i + 11];                                  // 1＝每吋、2＝每公分
          var dx = (b[i + 12] << 8) | b[i + 13];
          if (dx > 0) {
            if (unit === 1) res.dpi = dx;
            else if (unit === 2) res.dpi = dx * 2.54;
          }
        }
        i += 2 + seg;
      }
      return res.w > 0 && res.h > 0 ? res : null;
    }
    return null;
  }

  var A4_W_PT = 595.28, A4_H_PT = 841.89;

  /**
   * 一張圖要放進多大的一頁（pt）。
   *
   * **不能一律「一個像素當一個 pt」**：300 dpi 的 A4 掃描件會變成 2480×3508 pt
   * ≒ A0 那麼大的一頁，看起來還是對的（整頁等比放大），但 Word 的紙張、列印、
   * 併檔全部會出事。這跟 tesseract 產的 PDF 是同一個坑。
   *
   * 有寫密度就照它；沒有（多數手機拍照與截圖都沒有）就整張塞進 A4，
   * 方向跟著長寬比走。回傳的 dpi 給算圖解析度用。
   */
  function imagePageSize(widthPx, heightPx, dpi) {
    var w = Number(widthPx), h = Number(heightPx);
    if (!(isFinite(w) && isFinite(h) && w > 0 && h > 0)) return null;
    var d = Number(dpi);
    if (isFinite(d) && d >= 50 && d <= 1200) {
      var wIn = w / d, hIn = h / d;
      // 算出來是張紙的尺寸才採信。手機拍照常寫著 72 dpi，那會變成 55 吋的一頁
      if (wIn >= 2 && wIn <= 30 && hIn >= 2 && hIn <= 30) {
        return { wPt: wIn * 72, hPt: hIn * 72, dpi: d };
      }
    }
    var pw = w >= h ? A4_H_PT : A4_W_PT;
    var ph = w >= h ? A4_W_PT : A4_H_PT;
    var s = Math.min(pw / w, ph / h);
    return { wPt: w * s, hPt: h * s, dpi: 72 / s };
  }

  // --------------------------------------------------------- 版面（紙張與字級）

  var TWIPS_PER_PT = 20;
  var A4_W_TWIPS = 11906;   // 210 mm
  var A4_H_TWIPS = 16838;   // 297 mm

  /** 常見的公文字級。量出來的字高會就近吸附到這一組 */
  var COMMON_PT = [8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 22, 24];

  function medianOf(nums) {
    var a = (nums || []).filter(function (v) { return typeof v === 'number' && isFinite(v) && v > 0; })
      .sort(function (x, y) { return x - y; });
    if (!a.length) return null;
    var m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }

  /** 吸附到最接近的常見字級。量到 9.6pt 就寫 10pt，不要寫 9.6pt 那種一看就是猜的數字 */
  function snapFontPt(pt) {
    if (!(typeof pt === 'number' && isFinite(pt) && pt > 0)) return null;
    var best = COMMON_PT[0];
    COMMON_PT.forEach(function (c) {
      if (Math.abs(c - pt) < Math.abs(best - pt)) best = c;
    });
    return best;
  }

  /**
   * 從量到的字高反推字級（pt）。
   * samples 是一行一行的「字身高度」，單位已經換算成 pt。
   * emRatio 是「字身高度 ÷ 字級」：OCR 量到的是墨跡的外框，比字級小一點；
   * 文字層讀到的本來就是字級，傳 1。
   *
   * 取中位數而不是平均：標題那種特大的行不該把整份帶歪。
   * 樣本太少就回 null，讓呼叫端退回預設值——猜錯字級比用預設值糟。
   */
  function estimateFontPt(samples, opts) {
    opts = opts || {};
    var minSamples = opts.minSamples === undefined ? 8 : opts.minSamples;
    var emRatio = opts.emRatio === undefined ? 1 : opts.emRatio;
    var lo = opts.min === undefined ? 6 : opts.min;
    var hi = opts.max === undefined ? 24 : opts.max;
    var a = (samples || []).filter(function (v) { return typeof v === 'number' && isFinite(v) && v > 0; });
    if (a.length < minSamples) return null;
    var m = medianOf(a);
    if (m === null || !(emRatio > 0)) return null;
    var pt = m / emRatio;
    if (!(pt >= lo && pt <= hi)) return null;
    return snapFontPt(pt);
  }

  /**
   * 由實測行距決定段落行高（pt）。量不到或不合理就回 null，讓呼叫端退回預設的 1.5 倍。
   *
   * 為什麼要量：原本整份寫死 1.5 倍，跟原稿無關——公文多半是固定行高或單倍，
   * 掃描清冊的說明文字更密，1.5 倍擺在單倍的表格旁邊一眼就看得出兩套規矩。
   *
   * 合理範圍訂在字級的 1～3 倍：比字級還小的一定是量錯（量到同一行的上下兩截墨跡），
   * 超過 3 倍的則是把段落間距當成行距了。寧可退回預設值，也不要照著錯的數字排版。
   */
  function resolveLinePt(pitchPt, sizePt) {
    var p = Number(pitchPt), s = Number(sizePt);
    if (!(isFinite(p) && p > 0 && isFinite(s) && s > 0)) return null;
    if (p < s || p > s * 3) return null;
    return Math.round(p * 10) / 10;
  }

  /**
   * 段落行高的 `<w:spacing>`。
   *
   * 有實測值就用絕對行高，而且是 `atLeast` 不是 `exact`：跟列高同一個道理——
   * 認出來的字若比原稿長，`exact` 會把超出的部分直接切掉看不見，
   * 版面像但內容不見了比版面不像糟得多。
   * 沒有實測值才退回 1.5 倍（360／240 auto）。
   */
  function spacingXml(o) {
    var pt = o && o.linePt;
    if (typeof pt === 'number' && pt > 0) {
      return '<w:spacing w:line="' + Math.round(pt * TWIPS_PER_PT) + '" w:lineRule="atLeast"/>';
    }
    return '<w:spacing w:line="360" w:lineRule="auto"/>';
  }

  /** PDF 的 pt 尺寸換成 Word 的 twips。拿不到就退回 A4 直式 */
  function pageSizeTwips(widthPt, heightPt) {
    var w = Number(widthPt), h = Number(heightPt);
    if (!(isFinite(w) && isFinite(h) && w > 0 && h > 0)) {
      return { w: A4_W_TWIPS, h: A4_H_TWIPS, landscape: false };
    }
    w = Math.round(w * TWIPS_PER_PT);
    h = Math.round(h * TWIPS_PER_PT);
    // Word 的紙張上限是 22 吋（31680 twips）；超出就當量錯了，退回 A4
    if (w < 1440 || h < 1440 || w > 31680 || h > 31680) {
      return { w: A4_W_TWIPS, h: A4_H_TWIPS, landscape: false };
    }
    return { w: w, h: h, landscape: w > h };
  }

  // ------------------------------------------------------------ 檔名處理

  function sanitizeFileName(name) {
    var s = String(name === null || name === undefined ? '' : name)
      .replace(/[\\/:*?"<>|\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '');
    if (!s) s = '轉檔結果';
    return s.length > 120 ? s.slice(0, 120) : s;
  }

  /** 把來源檔名換成指定副檔名，例如 掃描件.pdf → 掃描件.docx */
  function outputName(inputName, ext) {
    // 先去副檔名再清字元：反過來做的話，".pdf" 會被清成 "pdf" 而不是預設名。
    // 來源也可能是圖檔（JPG／PNG），副檔名一樣要換掉，不然會變成 `照片.jpg.docx`
    var raw = String(inputName === null || inputName === undefined ? '' : inputName)
      .replace(/\.(pdf|jpe?g|png)$/i, '');
    var base = sanitizeFileName(raw);
    return base + '.' + String(ext || 'docx').replace(/^\./, '');
  }

  /**
   * 一次轉好幾個檔時，輸出檔名可能撞在一起——不同資料夾拿來的兩份都叫「掃描件.pdf」
   * 是常態，而 `sanitizeFileName` 還會把不同的怪字元清成同一個 `_`。
   * 撞名的第二份起加上「 (2)」「 (3)」。
   *
   * **比對要不分大小寫**：zip 本身分，但 Windows 解開來就覆蓋掉了，
   * 使用者只會看到少一個檔，而且不會知道少了哪一個。
   * 加上序號之後仍可能撞到既有的名字（`a`、`a (2)`、`a` → 第三個不能也叫 `a (2)`），
   * 所以要一直往上找到真的沒人用的號碼。
   */
  function uniqueNames(names) {
    var used = {};
    var out = [];
    for (var i = 0; i < (names || []).length; i++) {
      var name = String(names[i] === null || names[i] === undefined ? '' : names[i]);
      var dot = name.lastIndexOf('.');
      var stem = dot > 0 ? name.slice(0, dot) : name;
      var ext = dot > 0 ? name.slice(dot) : '';
      var pick = name;
      var n = 1;
      while (used[pick.toLowerCase()]) {
        n++;
        pick = stem + ' (' + n + ')' + ext;
      }
      used[pick.toLowerCase()] = true;
      out.push(pick);
    }
    return out;
  }

  // -------------------------------------------------------------- 純文字

  /** pages: [{page:1, paragraphs:[...]}]，輸出一份可直接存 .txt 的字串 */
  function buildPlainText(pages, opts) {
    opts = opts || {};
    var marker = opts.pageMarker;
    return (pages || []).map(function (p) {
      var head = marker ? marker.replace('{n}', String(p.page)) + '\n' : '';
      return head + (p.paragraphs || []).join('\n\n');
    }).join('\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }

  // ---------------------------------------------------------------- 表格
  //
  // 表格在預覽框裡就寫成 `| 甲 | 乙 | 丙 |` 一列一行。
  // 這樣「預覽框是唯一真相」這件事才守得住：使用者看到什麼、改了什麼，
  // 下載的 Word 就是什麼，不需要在旁邊偷偷維護一份看不見的結構。

  var TABLE_ROW_RE = /^\s*\|(.*)\|\s*$/;

  function isTableRow(line) {
    return TABLE_ROW_RE.test(String(line === null || line === undefined ? '' : line));
  }

  /** `| 甲 | 乙 |` → ['甲','乙']。內容裡的 | 要寫成 \| */
  function parseTableRow(line) {
    var m = TABLE_ROW_RE.exec(String(line));
    if (!m) return null;
    return m[1].split(/(?<!\\)\|/).map(function (c) {
      return c.replace(/\\\|/g, '|').trim();
    });
  }

  /** ['甲','乙'] → `| 甲 | 乙 |` */
  function formatTableRow(cells) {
    return '| ' + (cells || []).map(function (c) {
      return String(c === null || c === undefined ? '' : c).replace(/\|/g, '\\|').trim();
    }).join(' | ') + ' |';
  }

  /**
   * 把段落陣列切成「一般段落」與「連續的表格列」兩種區塊。
   * 相鄰的表格列自動併成同一張表；欄數不一致時補空白對齊，
   * 免得 Word 因為列的欄數不同而顯示成破掉的表。
   */
  /**
   * 「純內容」模式：把版面全部拿掉，只留字。
   *
   * 表格那幾列（`| 甲 | 乙 |`）攤平成一行文字，縮排的行首空白去掉，`layout` 不帶過去
   * （欄寬、列高、合併、紙張方向全部作廢）。字級與行距是另外用 `autoLayout: false`
   * 關掉的——那條路 `resolveDocLayout` 本來就有。
   *
   * **這一步讓「所見即所得」鬆掉一級，是刻意的**：預覽框裡看得到 `|`，輸出的 Word 沒有。
   * 字一個都不會少（空格子除外），但形狀不一樣，所以畫面上一定要講出來。
   * 版面本來就不在預覽框裡（欄寬、列高也一樣看不到），這只是把分界線往前挪了一格。
   */
  function plainPages(pages, opts) {
    var o = opts || {};
    // 全形空白：中文行裡看起來像正常的字距，半形在一堆中文中間會糊成一團
    var sep = o.cellSep === undefined ? '\u3000' : String(o.cellSep);
    return (pages || []).map(function (p) {
      var out = [];
      (p && p.paragraphs ? p.paragraphs : []).forEach(function (t) {
        var text = String(t === null || t === undefined ? '' : t);
        if (isTableRow(text)) {
          var cells = (parseTableRow(text) || []).filter(function (c) { return c !== ''; });
          // 整列都是空格子就整列不要，不然攤平之後會留一堆空行
          if (cells.length) out.push(cells.join(sep));
          return;
        }
        // 行首空白是縮排的表示法（每兩格一層），純內容不留
        out.push(text.replace(/^[ \u3000]+/, ''));
      });
      return { page: p && p.page, paragraphs: out };   // 刻意不帶 layout
    });
  }

  function splitBlocks(paragraphs) {
    var blocks = [];
    var rows = null;

    function flush() {
      if (!rows || !rows.length) { rows = null; return; }
      var width = rows.reduce(function (n, r) { return Math.max(n, r.length); }, 0);
      blocks.push({
        type: 'table',
        rows: rows.map(function (r) {
          var out = r.slice();
          while (out.length < width) out.push('');
          return out;
        })
      });
      rows = null;
    }

    (paragraphs || []).forEach(function (p) {
      var text = String(p === null || p === undefined ? '' : p);
      if (isTableRow(text)) {
        if (!rows) rows = [];
        rows.push(parseTableRow(text));
        return;
      }
      flush();
      if (text.trim() !== '') blocks.push({ type: 'para', text: text });
    });
    flush();
    return blocks;
  }

  // ------------------------------------------------------------ 待核對清單
  //
  // **只標記，絕不自動改。** 在薪資與法規文件上，把對的數字換成「看起來合理的
  // 錯數字」，比留下明顯的亂碼危險得多——字元白名單那次就是這樣被打臉的
  // （本來對的 `116,167` 被「救」成 `1168187`）。所以這裡只回報座標與理由，
  // 改不改、怎麼改，一律交給使用者在預覽框裡決定。
  //
  // 三種檢查都是**自我校準**的：先用這張表自己證明「這一欄（列）確實遵守某個規律」，
  // 規律成立才報告例外；表格不遵守就一個字都不報。**寧可漏報，不可誤報**——
  // 待核對清單一旦開始出現假警報，使用者就不看了，那比沒有還糟。

  var CJK_ONE = /[㐀-䶿一-鿿豈-﫿]/g;

  /**
   * 一格當數字讀，讀不出來回 null。容許千分位逗號、結尾的「元」「％」與夾雜的空白
   * （`97, 775` 這種 OCR 多打的空白在這裡要能讀成 97775，格式問題交給 cellShape 抓）。
   */
  function cellNumber(text) {
    var s = String(text === null || text === undefined ? '' : text).trim();
    if (s === '') return null;
    s = s.replace(/[元％%]+$/, '').replace(/[\s　]+/g, '');
    if (!/^-?[\d,]*\d(\.\d+)?$/.test(s)) return null;
    // 逗號只認千分位；`12,3456` 那種不是數字，是 OCR 讀壞的東西
    if (s.indexOf(',') >= 0 && !/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) return null;
    var n = Number(s.replace(/,/g, ''));
    return isFinite(n) ? n : null;
  }

  /**
   * 格式指紋：連續數字換成 `9`、連續英文字母換成 `A`，其餘原樣。
   * 同一欄的金額格式應該一致，對不上的那幾格就是 OCR 讀壞的地方：
   * `14,260 元`→`9,9 元`、`97, 775`→`9, 9`、`1168187`→`9`、`O7 TTh`→`A9 A`、`495%`→`9%`。
   */
  function cellShape(text) {
    return String(text === null || text === undefined ? '' : text).trim()
      .replace(/\d+/g, '9').replace(/[A-Za-z]+/g, 'A');
  }

  function cjkCount(s) {
    var m = String(s || '').match(CJK_ONE);
    return m ? m.length : 0;
  }

  /** 眾數（出現最多次的值）與它的次數 */
  function topCount(values) {
    var map = {}, best = null, bestN = 0;
    values.forEach(function (v) {
      var n = (map[v] = (map[v] || 0) + 1);
      if (n > bestN) { best = v; bestN = n; }
    });
    return { value: best, n: bestN };
  }

  /**
   * 一整排（一列或一欄）的格式離群檢查。
   * 先要求這一排「多數格子長得一樣、而且那個樣子裡有數字、幾乎不含中文」，
   * 證明它確實是一排數字，才把格式不同的那幾格報出來。
   *
   * **沒有數字的格子一律不報**：表頭（「報酬」「任職年數」）本來就跟資料格不同形，
   * 不排除的話整排表頭都會變成假警報。代價是純亂碼（`FAE`）這一類抓不到，
   * 那要靠另外兩種檢查或人工校對。
   */
  function shapeOutliers(cells, opts) {
    opts = opts || {};
    var minSame = opts.minSame === undefined ? 0.7 : opts.minSame;
    var minCells = opts.minCells === undefined ? 4 : opts.minCells;
    var rare = opts.rare || {};
    var idx = [], shapes = [];
    cells.forEach(function (t, i) {
      if (String(t === null || t === undefined ? '' : t).trim() === '') return;
      idx.push(i); shapes.push(cellShape(t));
    });
    if (idx.length < minCells) return [];
    var top = topCount(shapes);
    if (top.value === null || top.value.indexOf('9') < 0) return [];
    // 「每人每日9,9 元」那種夾著文句的欄不算數字欄，格式本來就會差
    if (cjkCount(top.value) > 2 || top.value.length > 14) return [];
    if (top.n / idx.length < minSame) return [];
    var out = [];
    shapes.forEach(function (sh, k) {
      if (sh === top.value) return;
      if (!/\d/.test(String(cells[idx[k]]))) return;   // 沒有數字的格子不報
      if (!suspicious(sh, top.value, rare)) return;
      out.push({ i: idx[k], why: '格式跟同一排的「' + top.value.replace(/9/g, '數字') + '」對不上' });
    });
    return out;
  }

  /**
   * 「形狀不一樣」還不夠，要**不一樣得像是讀壞的**才報。
   *
   * 這是被真實件打臉之後補的：撫卹金基數表一列是
   * `8 11/12 | 8 10/12 | … | 8` ——同一列裡本來就混著帶分數、真分數與整數，
   * 光看「跟多數不同形」整張表 20 格全被點名，**沒有一個是錯的**。
   * 資料本身就會變形狀，所以只認兩種「像是讀壞」的變化：
   *
   * 1. 引入了整張表裡**罕見**的字元——`、64.5%`、`：62.0%`、`63:0%` 都是這種。
   * 2. 頭尾多了雜字，剝掉就跟多數格一模一樣——`.63.0%`、`65.0%.` 是這種。
   *
   * 「少了東西」一律不算（`9/9` 對 `9 9/9`、`9` 對 `9 9/9`），那多半是真的資料。
   */
  function suspicious(shape, dominant, rare) {
    var domChars = {};
    dominant.split('').forEach(function (ch) { if (ch !== '9') domChars[ch] = true; });
    var introduced = shape.split('').filter(function (ch) {
      return ch !== '9' && !domChars[ch];
    });
    for (var i = 0; i < introduced.length; i++) {
      if (rare[introduced[i]]) return true;
    }
    // 頭尾剝掉雜字之後就跟多數一樣＝多讀出來的東西黏在邊上
    var trimmed = shape.replace(/^[^9㐀-鿿]+/, '').replace(/[^9%㐀-鿿]+$/, '');
    return trimmed !== shape && trimmed === dominant;
  }

  /**
   * 整張表裡「哪些字元是罕見的」。出現在一成以下的格子裡才算罕見——
   * 分數的 `/`、金額的 `,`、百分比的 `%` 到處都是，那些是資料的一部分，不是雜訊。
   */
  function rareChars(grid) {
    var total = 0, count = {};
    grid.forEach(function (row) {
      row.forEach(function (t) {
        var s = String(t === null || t === undefined ? '' : t).trim();
        if (s === '') return;
        total++;
        var seen = {};
        cellShape(s).split('').forEach(function (ch) {
          if (ch === '9' || seen[ch]) return;
          seen[ch] = true;
          count[ch] = (count[ch] || 0) + 1;
        });
      });
    });
    var out = {};
    if (!total) return out;
    Object.keys(count).forEach(function (ch) {
      if (count[ch] / total <= 0.1) out[ch] = true;
    });
    return out;
  }

  /**
   * 等差數列的離群檢查。退休所得替代率表每一列就是公差 −1.5% 的等差數列，
   * 上一輪就是拿它當真值抓出 `495%`（應為 49.5%）這種掉小數點的錯。
   *
   * 要求至少 5 個數字、而且多數的相鄰差都一樣（＝這一排真的是等差），
   * 才把「自己接不上、但把它跳過去就接得上」的那一格報出來。
   */
  function stepOutliers(cells, opts) {
    opts = opts || {};
    var minRun = opts.minRun === undefined ? 5 : opts.minRun;
    var idx = [], nums = [];
    cells.forEach(function (t, i) {
      var n = cellNumber(t);
      if (n === null) return;
      idx.push(i); nums.push(n);
    });
    if (nums.length < minRun) return [];
    var diffs = [];
    for (var i = 1; i < nums.length; i++) diffs.push(Math.round((nums[i] - nums[i - 1]) * 1e6) / 1e6);
    var top = topCount(diffs);
    var d = top.value;
    if (d === null || d === 0) return [];
    if (top.n / diffs.length < 0.6) return [];
    var tol = Math.abs(d) * 1e-6;
    var out = [];
    for (var k = 1; k < nums.length - 1; k++) {
      var broken = Math.abs(nums[k] - (nums[k - 1] + d)) > tol ||
        Math.abs(nums[k + 1] - (nums[k] + d)) > tol;
      // 把這一格跳過去就接得回去＝問題出在它身上，不是整排的規律變了
      var skips = Math.abs(nums[k + 1] - (nums[k - 1] + 2 * d)) <= tol;
      if (broken && skips) out.push({ i: idx[k], why: '同一排是等差數列，只有這一格接不上' });
    }
    return out;
  }

  /**
   * 合計欄（列）檢查。先找出「其餘數字加起來剛好等於它」對多數列都成立的那一欄，
   * 證明它真的是合計欄，再把對不起來的列報出來。
   *
   * 自我校準很重要：清冊的「實發數」是應發減扣除、不是相加，年資與百分比欄也不是加項——
   * 那些表找不到成立的合計欄，就一個字都不報。
   */
  function sumOutliers(grid, opts) {
    opts = opts || {};
    var minRows = opts.minRows === undefined ? 3 : opts.minRows;
    var minHit = opts.minHit === undefined ? 0.6 : opts.minHit;
    var nums = grid.map(function (row) { return row.map(cellNumber); });
    var width = nums.reduce(function (n, r) { return Math.max(n, r.length); }, 0);
    var best = null;
    for (var c = 0; c < width; c++) {
      var hit = 0, miss = [], usable = 0;
      nums.forEach(function (row, r) {
        var total = row[c];
        if (total === null) return;
        var parts = 0, sum = 0;
        row.forEach(function (v, j) { if (j !== c && v !== null) { parts++; sum += v; } });
        if (parts < 2) return;
        usable++;
        if (Math.abs(sum - total) <= Math.max(0.01, Math.abs(total) * 1e-9)) hit++;
        else miss.push({ r: r, c: c, sum: sum, total: total });
      });
      if (usable >= minRows && hit / usable >= minHit && hit > 0 &&
          (!best || hit > best.hit)) {
        best = { hit: hit, miss: miss };
      }
    }
    if (!best) return [];
    return best.miss.map(function (m) {
      return { r: m.r, c: m.c, why: '同一列其餘數字加起來是 ' + m.sum + '，跟這格的 ' + m.total + '對不上' };
    });
  }

  /**
   * 一張表的待核對清單：`[{r, c, text, why}]`，座標是這張表自己的列與欄（從 0 起算）。
   * 同一格被多種檢查點名時只留第一個理由。
   */
  function auditTable(rows, opts) {
    var grid = (rows || []).map(function (r) { return (r || []).map(function (c) { return String(c === null || c === undefined ? '' : c); }); });
    if (grid.length < 2) return [];
    var width = grid.reduce(function (n, r) { return Math.max(n, r.length); }, 0);
    var seen = {}, out = [];
    // 罕見字元要看整張表，不是單一排——`/` 在分數表裡到處都是，`、` 在哪裡都不該有
    var o = { rare: rareChars(grid) };
    Object.keys(opts || {}).forEach(function (k) { o[k] = opts[k]; });
    if (opts && opts.rare) o.rare = opts.rare;

    function add(r, c, why) {
      var key = r + ':' + c;
      if (seen[key]) return;
      seen[key] = true;
      out.push({ r: r, c: c, text: (grid[r] || [])[c] || '', why: why });
    }

    // 逐列（跳過第一列：那多半是表頭，格式本來就跟資料不同）
    for (var r = 1; r < grid.length; r++) {
      shapeOutliers(grid[r], o).forEach(function (f) { add(r, f.i, f.why); });
      stepOutliers(grid[r], o).forEach(function (f) { add(r, f.i, f.why); });
    }
    // 逐欄
    for (var c = 0; c < width; c++) {
      var col = [];
      for (var i = 1; i < grid.length; i++) col.push((grid[i] || [])[c] || '');
      shapeOutliers(col, o).forEach(function (f) { add(f.i + 1, c, f.why); });
      stepOutliers(col, o).forEach(function (f) { add(f.i + 1, c, f.why); });
    }
    sumOutliers(grid, o).forEach(function (f) { add(f.r, f.c, f.why); });

    out.sort(function (a, b) { return a.r - b.r || a.c - b.c; });
    return out;
  }

  /**
   * 整份的待核對清單：`[{page, table, r, c, text, why}]`。
   * 吃的是預覽框轉出來的 pages，所以使用者改完字再看，清單會跟著更新——
   * 預覽框仍然是唯一真相，這份清單只是讀它、不動它。
   */
  function auditPages(pages, opts) {
    var out = [];
    (pages || []).forEach(function (p) {
      var t = 0;
      splitBlocks(p && p.paragraphs).forEach(function (b) {
        if (b.type !== 'table') return;
        t++;
        var ti = t;
        auditTable(b.rows, opts).forEach(function (f) {
          out.push({ page: p.page, table: ti, r: f.r, c: f.c, text: f.text, why: f.why });
        });
      });
    });
    return out;
  }

  // -------------------------------------------------- 版面：格線 → 表格

  /**
   * 把「偵測到的線的座標」聚成一條一條的線。
   * 掃描件的線有粗細、也有雜訊，同一條線會佔連續好幾個像素。
   */
  function clusterPositions(positions, gap) {
    var g = gap === undefined ? 6 : gap;
    var sorted = (positions || []).slice().sort(function (a, b) { return a - b; });
    var out = [];
    var cur = [];
    sorted.forEach(function (p) {
      if (cur.length && p - cur[cur.length - 1] > g) {
        out.push(Math.round(cur.reduce(function (s, v) { return s + v; }, 0) / cur.length));
        cur = [];
      }
      cur.push(p);
    });
    if (cur.length) out.push(Math.round(cur.reduce(function (s, v) { return s + v; }, 0) / cur.length));
    return out;
  }

  /**
   * 由橫線與直線的座標組出格子。
   * 太窄或太扁的格子是雜訊（掃描髒點、粗線被拆成兩條），直接丟掉。
   * 回傳 {rows:[[y0,y1]], cols:[[x0,x1]]}；線不夠組不成表格時回 null。
   */
  function buildGrid(hLines, vLines, opts) {
    opts = opts || {};
    var minCell = opts.minCell === undefined ? 12 : opts.minCell;
    // 相對門檻：比「一般格子」窄太多的就是外框畫兩條線造成的假欄位。
    // 實測一份法規附表，外框在右邊多切出一條 0.28 cm 的空欄，Word 裡看起來
    // 就是表格右側多了一條細縫。真正的窄欄（序號那種）不會只有中位數的兩成寬。
    var slimRatio = opts.slimRatio === undefined ? 0.2 : opts.slimRatio;

    function spans(lines) {
      var raw = [];
      for (var i = 0; i < lines.length - 1; i++) {
        if (lines[i + 1] - lines[i] >= minCell) raw.push([lines[i], lines[i + 1]]);
      }
      if (raw.length < 3) return raw;
      var sizes = raw.map(function (s) { return s[1] - s[0]; }).sort(function (a, b) { return a - b; });
      var mid = sizes[Math.floor(sizes.length / 2)];
      var floor = Math.max(minCell, mid * slimRatio);
      var out = raw.filter(function (s) { return s[1] - s[0] >= floor; });
      return out.length >= 2 ? out : raw;
    }
    var rows = spans(clusterPositions(hLines));
    var cols = spans(clusterPositions(vLines));
    if (rows.length < 1 || cols.length < 2) return null;   // 至少要有兩欄才算表格
    return { rows: rows, cols: cols };
  }

  /**
   * 把 OCR 的字依「中心點落在哪一格」填進格子。
   * 用中心點而不是整個 bbox：字偶爾會壓到格線上，用中心點才不會同時算進兩格。
   * words: [{text, bbox:{x0,y0,x1,y1}}]
   */
  /** 這個位置落在哪一格；不在任何一格裡面時，回最近的那一格 */
  function nearestSlot(spans, v) {
    var bestIdx = -1, bestDist = Infinity;
    for (var i = 0; i < spans.length; i++) {
      if (v >= spans[i][0] && v <= spans[i][1]) return i;
      var d = v < spans[i][0] ? spans[i][0] - v : v - spans[i][1];
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    return { index: bestIdx, dist: bestDist };
  }

  function wordsToTable(words, grid, opts) {
    if (!grid) return null;
    opts = opts || {};
    // 容忍多少偏差才算「就近歸位」。OCR 的字框與偵測到的格線本來就不會完全對齊，
    // 落在邊界外一點點就把字丟掉，整欄會憑空消失——那比放錯格更難發現。
    var tol = opts.tolerance === undefined ? 40 : opts.tolerance;

    var cells = grid.rows.map(function () {
      return grid.cols.map(function () { return []; });
    });

    (words || []).forEach(function (wd) {
      if (!wd || !wd.bbox) return;
      // 格線本身常被讀成 | ! l 之類的字，那不是內容
      var text = String(wd.text || '').replace(/[|｜]/g, '').trim();
      if (!text) return;

      var cx = (wd.bbox.x0 + wd.bbox.x1) / 2;
      var cy = (wd.bbox.y0 + wd.bbox.y1) / 2;

      var r = nearestSlot(grid.rows, cy);
      if (typeof r === 'object') { if (r.dist > tol) return; r = r.index; }
      var c = nearestSlot(grid.cols, cx);
      if (typeof c === 'object') { if (c.dist > tol) return; c = c.index; }
      if (r < 0 || c < 0) return;

      cells[r][c].push({ x: cx, text: text });
    });

    return cells.map(function (row) {
      return row.map(function (bucket) {
        bucket.sort(function (a, b) { return a.x - b.x; });
        return normalizeText(bucket.map(function (b) { return b.text; }).join(' '));
      });
    });
  }

  /**
   * 這一頁要用多少 dpi 算圖：**只往上跟原稿，不往下跟**——`max(300, min(原生, 400))`。
   *
   * 往下不跟，是因為實測打臉了「跟著原生走」這個直覺：一份原生 200 dpi 的薪資清冊，
   * 照原生算圖只得到 24 個乾淨金額格，拉到 300 dpi 反而有 34 個。
   * 加了 `cellScale`（裁圖縮回原生）之後，算圖拉高不會傷到表格內容，
   * 而 300 dpi 算圖再縮到 200，字比直接用 200 dpi 算還平滑。
   *
   * 往上要跟，是因為裁圖只會縮小、不會放大：原稿是 600 dpi 卻只算 300，
   * 那些細節就永遠補不回來了。
   *
   * 上限 400 是成本考量：實測 300→400 對三份真實件一格都沒變好，只慢了一成三。
   * 讀不到原生解析度（頁面沒有內嵌影像）就用 300。
   */
  function resolveDpi(nativeDpi, opts) {
    opts = opts || {};
    var lo = opts.min === undefined ? 300 : opts.min;
    var hi = opts.max === undefined ? 400 : opts.max;
    var fallback = opts.fallback === undefined ? 300 : opts.fallback;
    var d = Number(nativeDpi);
    if (!(isFinite(d) && d > 0)) return fallback;
    return Math.max(lo, Math.min(hi, Math.round(d)));
  }

  /**
   * 這一格該不該換高準確度模型再讀一次。
   *
   * 判準是「Tesseract 讀出來的東西**看起來不是中文句子**」，不是「使用者說這份是數字表」。
   * 兩個模型的強弱是逐格的，不是逐份的：
   *   - PP-OCR 對短的數字格明顯較強（實測薪資清冊「實發數」那一列，七格對一格 vs 七格全對）。
   *   - 但它是逐行辨識的模型，一格裡塞一長串中文會被它整段吃掉
   *     （實測「最高給付頭等艙機票，核實報支」變成「最高給機」、「國內交通費」變成「圖內交通」）。
   * 所以只要 Tesseract 讀到中文，就一律不換——換了只有下檔風險沒有上檔空間。
   *
   * 空格子不必再讀一次；太長的字串本來就不是數字格。
   * 讀成 `O7 TTh` 那種亂碼也會進來（沒有中文、又短），那正是最需要救的一格。
   */
  var CJK_CHAR = /[㐀-䶿一-鿿豈-﫿]/;
  // 「乾淨數字」：只有數字與數字會用到的標點，沒有字母也沒有中文。見 acceptAlt。
  var CLEAN_NUM = /^[\s\d.,%:：$＄()（）\-—+\/]+$/;
  /** 只有數字與數字標點、而且真的有數字（`116,167`、`64.5%`、`8 11/12`） */
  function isCleanNumber(text) {
    var t = String(text === null || text === undefined ? '' : text);
    return CLEAN_NUM.test(t) && /\d/.test(t);
  }
  function hasCjk(text) {
    return CJK_CHAR.test(String(text === null || text === undefined ? '' : text));
  }
  function numericCell(text, opts) {
    var t = String(text === null || text === undefined ? '' : text).trim();
    if (t === '') return false;
    var max = (opts && opts.maxLen) || 16;
    if (t.length > max) return false;
    return !CJK_CHAR.test(t);
  }

  /**
   * 同上，但再加一條：**Tesseract 自己沒把握的短中文格也換**。
   *
   * `numericCell` 刻意排除所有含中文的格子，因為 PP-OCR 會毀掉長句子。
   * 但那也把一整類最該救的格子擋在外面：清冊的欄位標題被 Tesseract 讀成
   * 「宇矜數」「六加會計」「廊腳合計」「/公堵住字佃款」，而 PP-OCR 讀得出
   * 「實發數」「應扣合計」「應發合計」「公教住宅貸款」。
   *
   * 三道限制缺一不可，每一道都是實測逼出來的（薪資清冊 858 格、替代率表 324 格）：
   *
   * - **信心要低**（< 80）。低信心跟「已經讀錯了」高度相關，所以改動幾乎不會踩到
   *   本來就對的格子——實測替代率表與顧問費用表改動的 8 格，沒有一格原本是對的。
   * - **要短**（≤ 8 字）。沒有這條，「中華民國一百十三年一月一日至⋯」會被 PP-OCR
   *   讀成 `4001`，整格毀掉。這就是 numericCell 當初排除中文的原因，用長度擋掉即可。
   * - **原本不含數字、而且不是空的**。這條是最重要的安全閥：沒有它，實測清冊有
   *   **25 格的數字被動到**（`2人1776` → `2人1.776`、`4人 5204` → `4人5.204`，
   *   憑空多一個小數點，而且看起來很合理）、**21 格本來空白的被填進臆造的字**
   *   （`""` → `究`／`T`／`0`）。加上這條之後，動到數字的格子從 25 降到 2，空白填字降到 0。
   *   在薪資文件上，把對的數字換成看起來合理的錯數字，比留下明顯的亂碼危險得多。
   */
  function routeCell(text, conf, opts) {
    if (numericCell(text, opts)) return true;
    var t = String(text === null || text === undefined ? '' : text);
    if (t.trim() === '') return false;
    var o = opts || {};
    var maxConf = o.maxConf === undefined ? 80 : o.maxConf;
    var maxCjkLen = o.maxCjkLen === undefined ? 8 : o.maxCjkLen;
    if (typeof conf !== 'number' || !(conf < maxConf)) return false;
    if (t.length > maxCjkLen) return false;
    return !/\d/.test(t);
  }

  /**
   * 送給數字加強模型的那張裁圖要不要補白邊。
   *
   * 兩種內容要的剛好相反，都是俸額表實測出來的：
   * - 數字要「不補」：補了白邊，千分位逗號會被讀成句點（純數字欄 122 → 107 格）。
   * - 單一個中文字要「補」：俸級欄的「一二三四五…」145 格，不補只對 88 格、補了對 114 格。
   * 用 Tesseract 先讀到的東西分：有數字就當數字格，沒有就當文字格。
   */
  function altWantsPad(text) {
    return !/\d/.test(String(text === null || text === undefined ? '' : text));
  }

  /**
   * Tesseract 讀成空白、可是格子裡明明有墨跡——要不要請另一個模型看一眼。
   *
   * 俸額表的俸級欄「一」「二」「三」就是幾條橫線，Tesseract 整格讀成空白（145 格裡 80 格），
   * 使用者拿到的是一格空的而且不會發現。但「空白不換」是薪資清冊逼出來的安全閥
   * （21 格空白被填進 `究`／`T`／`0`），所以這裡只開一條很窄的門：
   * inkRatio 是「扣掉外圈 3px 之後」的墨跡比例——格線殘餘都貼在邊上，真的字在中間；
   * 要 3% 以上才算有字（一條「一」約 9%，髒點遠低於 1%）。
   */
  function routeBlank(inkRatio, opts) {
    var min = opts && opts.minInk !== undefined ? opts.minInk : 0.03;
    return typeof inkRatio === 'number' && inkRatio >= min;
  }

  /**
   * 空白格補字的答案要不要採用：要有把握（信心 ≥ 50），而且至少有一個中文字或數字。
   * 實測俸級欄被擋下的是 `P`(35)、`_`(35)、`1`(32) 這種；放行的最低是「一」(53)。
   * 沒把握就留空白——空白看得出來，臆造的字看不出來。
   */
  function acceptBlankFill(alt, conf, opts) {
    var b = String(alt === null || alt === undefined ? '' : alt).trim();
    if (b === '') return false;
    var min = opts && opts.minConf !== undefined ? opts.minConf : 50;
    if (typeof conf !== 'number' || conf < min) return false;
    return CJK_CHAR.test(b) || /\d/.test(b);
  }

  /**
   * 換模型讀回來的答案要不要採用。
   *
   * 空的不採用（那一格寧可留 Tesseract 讀到的東西）；
   * **原本是中文、答案卻連一個中文字或英文字母都沒有的也不採用**——
   * 那是「整格被讀成數字」的小號版本，實測清冊有兩格（`人` → `0`、`四` → `61`），
   * 跟長標題變成 `4001` 是同一種壞法。加上這條之後，動到數字的格子歸零。
   *
   * **反過來也要擋：原本已經是乾淨數字的，不接受一個數字都沒有的答案**。
   * `routeCell` 的「原本不含數字」安全閥只管低信心中文格那一條，
   * 純數字格走的是 `numericCell`，本來就沒有那道閥——於是清冊「小計」欄那種
   * 整格只有一個 `0` 的格子，會被讀成 `o`／`ol` 換掉。實測薪資清冊 3 頁，
   * Tesseract 讀成 `0` 的有 47 格（對過原圖：46 格真的是 0，1 格其實是 9），
   * 沒有這道閥時 12 格被換掉、其中 11 格換壞，路由在這一類格子上是**淨虧**的。
   * 加上之後 11 格擋下、`0`→`9` 那格照樣放行（它有數字），12/12 全對。
   *
   * 「乾淨數字」限定只有數字與數字標點、沒有字母也沒有中文，這個窄度是必要的：
   * 放寬成「原本含數字就擋」會連 `ba— d=ii=1` → `存款戶帳號` 那種救援一起擋掉；
   * 而 `10.000` → `10,000`（千分位讀成句點）兩邊都有數字，不受影響——
   * 那是換模型最大的收穫，絕不能被這道閥擋住。
   */
  function acceptAlt(text, alt) {
    var b = String(alt === null || alt === undefined ? '' : alt).trim();
    if (b === '') return false;
    var a = String(text === null || text === undefined ? '' : text);
    if (CJK_CHAR.test(a) && !CJK_CHAR.test(b) && !/[A-Za-z]/.test(b)) return false;
    if (CLEAN_NUM.test(a) && /\d/.test(a) && !/\d/.test(b)) return false;
    return true;
  }

  /** 整張表都是空的就別放進結果，那多半是把雜訊當成格線了 */
  function tableHasContent(rows) {
    return (rows || []).some(function (r) {
      return (r || []).some(function (c) { return String(c || '').trim() !== ''; });
    });
  }

  // -------------------------------------------------- 預覽文字 ⇄ 頁面結構

  // 預覽框裡的分頁標記。使用者可以直接在預覽框改字，下載時就照這個標記切頁，
  // 所以標記的格式兩邊必須是同一個來源，不要各寫各的。
  var PAGE_MARK_RE = /^\s*={3,}\s*第\s*(\d+)\s*頁\s*={3,}\s*$/;

  function pageMarkLine(n) { return '===== 第 ' + n + ' 頁 ====='; }

  /** pages → 預覽框裡看到的那串文字（含分頁標記） */
  function pagesToText(pages) {
    return (pages || []).map(function (p) {
      return pageMarkLine(p.page) + '\n\n' + (p.paragraphs || []).join('\n\n');
    }).join('\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }

  /** 預覽框的文字 → pages。沒有分頁標記就當成一頁。 */
  function textToPages(text) {
    var lines = String(text === null || text === undefined ? '' : text).replace(/\r\n?/g, '\n').split('\n');
    var pages = [];
    var cur = null;
    var buf = [];

    function flush() {
      if (!cur) {
        if (!buf.join('').trim()) { buf = []; return; }
        cur = { page: pages.length + 1, paragraphs: [] };
      }
      // keepIndent：預覽框是唯一真相，使用者打在行首的空白就是縮排，要一路帶到 docx
      cur.paragraphs = linesToParagraphs(buf, { merge: false, keepIndent: true });
      pages.push(cur);
      cur = null; buf = [];
    }

    lines.forEach(function (line) {
      var m = PAGE_MARK_RE.exec(line);
      if (m) {
        flush();
        cur = { page: parseInt(m[1], 10), paragraphs: [] };
        return;
      }
      buf.push(line);
    });
    flush();
    return pages.length ? pages : [{ page: 1, paragraphs: [] }];
  }

  // ---------------------------------------------------------------- DOCX

  function escapeXml(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')
      // XML 1.0 不允許的控制字元，留著會讓 Word 直接說檔案毀損
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  }

  var DOCX_MTIME = Date.UTC(1980, 0, 1); // zip 格式的時間下限
  var XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  var W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

  function docxDefaults(opts) {
    opts = opts || {};
    return {
      fontEastAsia: opts.fontEastAsia || '標楷體',
      fontAscii: opts.fontAscii || 'Times New Roman',
      sizePt: opts.sizePt || 14,
      pageBreaks: opts.pageBreaks !== false,
      title: opts.title || '',
      pageMarker: opts.pageMarker || ''
    };
  }

  /**
   * 從各頁量到的版面歸納出「整份文件」的紙張與字級。
   * sectPr 是文件層級的，紙張只能有一種；字級也一律統一——
   * 量出來的值本來就有誤差，一頁一個大小只會看起來更亂。
   * 使用者自己指定的 sizePt 一律優先；autoLayout:false 可以整組關掉。
   */
  function resolveDocLayout(pages, opts) {
    opts = opts || {};
    var fallback = { w: A4_W_TWIPS, h: A4_H_TWIPS, landscape: false };
    var out = {
      pageW: fallback.w, pageH: fallback.h, landscape: false,
      sizePt: opts.sizePt || 14,
      linePt: null
    };
    if (opts.autoLayout === false) return out;

    var box = null, sizes = [], pitches = [];
    (pages || []).forEach(function (p) {
      var L = p && p.layout;
      if (!L) return;
      if (!box && L.pageWPt > 0 && L.pageHPt > 0) box = pageSizeTwips(L.pageWPt, L.pageHPt);
      if (typeof L.sizePt === 'number' && L.sizePt > 0) sizes.push(L.sizePt);
      if (typeof L.linePt === 'number' && L.linePt > 0) pitches.push(L.linePt);
    });
    if (box) { out.pageW = box.w; out.pageH = box.h; out.landscape = box.landscape; }
    if (!opts.sizePt) {
      var m = snapFontPt(medianOf(sizes));
      if (m) out.sizePt = m;
    }
    // 行距跟字級一樣整份統一：sectPr 是文件層級的，一頁一個行距只會看起來更亂。
    // 合理性是拿「最後決定的字級」去驗的，不是各頁自己量到的字級。
    out.linePt = opts.linePt > 0 ? resolveLinePt(opts.linePt, out.sizePt)
      : resolveLinePt(medianOf(pitches), out.sizePt);
    return out;
  }

  function runProps(o) {
    return '<w:rPr><w:rFonts w:ascii="' + escapeXml(o.fontAscii) + '" w:hAnsi="' + escapeXml(o.fontAscii) +
      '" w:eastAsia="' + escapeXml(o.fontEastAsia) + '"/><w:sz w:val="' + Math.round(o.sizePt * 2) +
      '"/><w:szCs w:val="' + Math.round(o.sizePt * 2) + '"/></w:rPr>';
  }

  function paragraphXml(text, o, breakBefore) {
    // 行首空白＝縮排階層（rowsToLines 每層寫兩格）。換成整段的 w:ind 左縮排，
    // 折行才會跟著對齊——用空白字元排縮排只有第一行有效，
    // 「一、」那一段一折行就跑回最左邊，看起來就不像公文了。
    var body = text, indent = '';
    var m = /^[ \t]+/.exec(text || '');
    if (m) { indent = m[0]; body = text.slice(m[0].length); }
    var ind = '';
    if (indent) {
      // 兩個半形空白算一層，一層縮一個字寬
      var lv = Math.round(indent.replace(/\t/g, '  ').length / 2);
      var w = Math.round((o && o.sizePt > 0 ? o.sizePt : 12) * TWIPS_PER_PT) * lv;
      if (w > 0) ind = '<w:ind w:left="' + w + '"/>';
    }
    var pPr = '<w:pPr>' + (breakBefore ? '<w:pageBreakBefore/>' : '') +
      spacingXml(o) + ind + '</w:pPr>';
    if (body === '') return '<w:p>' + pPr + '</w:p>';
    return '<w:p>' + pPr + '<w:r>' + runProps(o) +
      '<w:t xml:space="preserve">' + escapeXml(body) + '</w:t></w:r></w:p>';
  }

  /**
   * 一張 Word 表格。欄寬平均分配（A4 扣掉左右邊界約 9638 twips）——
   * 還原原始欄寬需要格線的實際座標，等真的有人抱怨欄寬不對再說，
   * 先把「內容有沒有落在正確的格子裡」做對比較重要。
   */
  /**
   * 依原稿的格線比例分配欄寬。拿不到比例時平均分。
   * 欄寬對不對很有感：「級別」欄本來就窄、金額欄本來就寬，平均分配一眼就看得出不像。
   */
  function columnWidths(cols, layout, total) {
    var ratios = layout && layout.colWidths;
    if (!ratios || ratios.length !== cols) {
      var each = Math.floor(total / cols);
      var eq = [];
      for (var i = 0; i < cols; i++) eq.push(each);
      return eq;
    }
    var sum = ratios.reduce(function (a, b) { return a + b; }, 0) || 1;
    var out = ratios.map(function (r) { return Math.max(240, Math.round(total * r / sum)); });
    // 四捨五入的誤差全部塞給最後一欄，總寬才會剛好
    var diff = total - out.reduce(function (a, b) { return a + b; }, 0);
    out[out.length - 1] += diff;
    return out;
  }

  /**
   * 列高（twips）。對不上就回 null，讓 Word 自己依內容撐高。
   *
   * 用 `atLeast` 而不是 `exact`：OCR 認出來的字有可能比原稿長，`exact` 會把
   * 超出的字直接切掉看不見——版面像但內容不見了，比版面不像糟得多。
   */
  function rowHeights(rows, layout) {
    var h = layout && layout.rowHeights;
    if (!h || h.length !== rows) return null;
    return h.map(function (v) {
      var n = Math.round(Number(v));
      return (isFinite(n) && n >= 100 && n <= 20000) ? n : 0;
    });
  }

  /**
   * 每一格的水平對齊。清冊的金額靠右、標題置中，全部靠左一眼就看得出不像。
   * 形狀對不上就回 null（全部維持預設的靠左）。
   */
  function alignMap(align, rows, cols) {
    if (!align || align.length !== rows) return null;
    var ok = ['left', 'center', 'right', 'both'];
    return align.map(function (r) {
      r = r || [];
      var out = [];
      for (var c = 0; c < cols; c++) out.push(ok.indexOf(r[c]) === -1 ? 'left' : r[c]);
      return out;
    });
  }

  /** 把合併區域攤成「每一格該怎麼畫」的查表 */
  function mergeMap(merges, rows, cols) {
    var map = {};
    (merges || []).forEach(function (m) {
      if (!m || m.r1 < m.r0 || m.c1 < m.c0) return;
      if (m.r1 >= rows || m.c1 >= cols) return;
      for (var r = m.r0; r <= m.r1; r++) {
        for (var c = m.c0; c <= m.c1; c++) {
          if (c > m.c0) { map[r + ',' + c] = { skip: true }; continue; }
          map[r + ',' + c] = {
            gridSpan: m.c1 - m.c0 + 1,
            vMerge: m.r1 > m.r0 ? (r === m.r0 ? 'restart' : 'continue') : null
          };
        }
      }
    });
    return map;
  }

  function tableXml(rows, o, breakBefore, layout, usableTwips) {
    var cols = rows.reduce(function (n, r) { return Math.max(n, r.length); }, 0) || 1;
    var total = usableTwips || ((layout && layout.landscape) ? 14570 : 9638);
    var widths = columnWidths(cols, layout, total);
    var map = mergeMap(layout && layout.merges, rows.length, cols);
    var heights = rowHeights(rows.length, layout);
    var aligns = alignMap(layout && layout.align, rows.length, cols);

    var grid = '<w:tblGrid>';
    for (var i = 0; i < cols; i++) grid += '<w:gridCol w:w="' + widths[i] + '"/>';
    grid += '</w:tblGrid>';

    var borders = '<w:tblBorders>' +
      ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(function (k) {
        return '<w:' + k + ' w:val="single" w:sz="4" w:space="0" w:color="000000"/>';
      }).join('') + '</w:tblBorders>';

    var xml = '<w:tbl><w:tblPr><w:tblW w:w="' + total + '" w:type="dxa"/>' +
      borders + '<w:tblLayout w:type="fixed"/></w:tblPr>' + grid;

    rows.forEach(function (row, ri) {
      var th = heights && heights[ri];
      xml += '<w:tr>' +
        (th ? '<w:trPr><w:trHeight w:val="' + th + '" w:hRule="atLeast"/></w:trPr>' : '');
      for (var c = 0; c < cols; c++) {
        var info = map[ri + ',' + c];
        if (info && info.skip) continue;          // 被左邊那一格橫向併掉了

        var span = (info && info.gridSpan) || 1;
        var w = 0;
        for (var k = c; k < c + span && k < cols; k++) w += widths[k];

        var text = String(row[c] === undefined || row[c] === null ? '' : row[c]);
        if (info && info.vMerge === 'continue') text = '';   // 續接的列不重複放字

        var tcPr = '<w:tcPr><w:tcW w:w="' + w + '" w:type="dxa"/>' +
          (span > 1 ? '<w:gridSpan w:val="' + span + '"/>' : '') +
          (info && info.vMerge === 'restart' ? '<w:vMerge w:val="restart"/>' : '') +
          (info && info.vMerge === 'continue' ? '<w:vMerge/>' : '') +
          '<w:vAlign w:val="center"/></w:tcPr>';

        var jc = aligns && aligns[ri] && aligns[ri][c];
        // 格子裡固定用單倍，不套用實測行距：列高已經從格線的實際座標還原（trHeight），
        // 那是比「量文字」更準的來源。再把行距塞進去只會跟 trHeight 打架，
        // 把本來剛好的列撐高——量到的行距若比列高大，整張表就整個鬆掉。
        var pPr = '<w:pPr>' +
          (breakBefore && ri === 0 && c === 0 ? '<w:pageBreakBefore/>' : '') +
          '<w:spacing w:line="240" w:lineRule="auto"/>' +
          (jc && jc !== 'left' ? '<w:jc w:val="' + jc + '"/>' : '') +
          '</w:pPr>';
        var run = text === '' ? '' :
          '<w:r>' + runProps(o) + '<w:t xml:space="preserve">' + escapeXml(text) + '</w:t></w:r>';
        xml += '<w:tc>' + tcPr + '<w:p>' + pPr + run + '</w:p></w:tc>';
      }
      xml += '</w:tr>';
    });
    // Word 不接受兩張表格直接相鄰，中間要有一個段落，否則會被併成同一張
    return xml + '</w:tbl>' + '<w:p/>';
  }

  /** pages: [{page:Number, paragraphs:[String]}] → word/document.xml 的字串
   *  paragraphs 裡形如 `| 甲 | 乙 |` 的連續數行會變成一張真正的 Word 表格。 */
  function buildDocumentXml(pages, opts) {
    var doc = resolveDocLayout(pages, opts);
    var o = docxDefaults(opts);
    o.sizePt = doc.sizePt;
    o.linePt = doc.linePt;
    var body = [];
    var first = true;
    var landscape = doc.landscape;
    // 表格總寬＝紙張寬扣掉左右邊界（左右各 1134 twips）。
    // 紙張可能因為「原稿裡躺著一張橫表」而轉成橫式，所以兩種寬度都先算好。
    var usableWide = Math.max(doc.pageW, doc.pageH) - 1134 * 2;
    var usableTall = Math.min(doc.pageW, doc.pageH) - 1134 * 2;
    (pages || []).forEach(function (p) {
      var paras = (p.paragraphs || []).filter(function (t) { return String(t).trim() !== ''; });
      var breakBefore = !first && o.pageBreaks;
      if (o.pageMarker) {
        body.push(paragraphXml(o.pageMarker.replace('{n}', String(p.page)), o, breakBefore));
        breakBefore = false;
      }
      if (!paras.length && !o.pageMarker) {
        body.push(paragraphXml('', o, breakBefore));
      }
      var blocks = splitBlocks(paras);
      // 版面資訊（欄寬比例、合併範圍、紙張方向）是掃描原稿量出來的。
      // 使用者在預覽框改動之後表格形狀可能就對不上了，對不上就退回平均欄寬、不合併——
      // 預覽框仍然是唯一真相，版面只是錦上添花。
      var layout = p.layout || null;
      blocks.forEach(function (b, i) {
        var brk = breakBefore && i === 0;
        if (b.type === 'table') {
          var fits = layout && layout.colWidths &&
            layout.colWidths.length === b.rows.reduce(function (n, r) { return Math.max(n, r.length); }, 0);
          var wide = !!(fits && layout.landscape) || doc.landscape;
          body.push(tableXml(b.rows, o, brk, fits ? layout : null, wide ? usableWide : usableTall));
          if (fits && layout.landscape) landscape = true;
        } else {
          body.push(paragraphXml(b.text, o, brk));
        }
      });
      first = false;
    });
    if (!body.length) body.push(paragraphXml('', o, false));

    // 紙張照原稿的 page box。橫式的表塞進直式紙會擠成一團——
    // 原稿本身是橫的、或原稿是直的但裡面躺著一張橫表（掃描清冊的常態），都要橫過來。
    var pw = doc.pageW, ph = doc.pageH;
    if (landscape && pw < ph) { var swap = pw; pw = ph; ph = swap; }
    var sectPr = '<w:sectPr>' +
      '<w:pgSz w:w="' + pw + '" w:h="' + ph + '"' + (pw > ph ? ' w:orient="landscape"' : '') + '/>' +
      '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="851" w:footer="992" w:gutter="0"/>' +
      // w:type 一定要寫出來。沒寫就吃預設值，而中文版 Word 的「文件格線」設定
      // 會跟段落的 w:snapToGrid 交互作用，同一個檔案在不同人的 Word 裡行距可能不一樣。
      // 明確寫 default（不吸附格線），行距就完全由上面的 w:spacing 說了算。
      '<w:docGrid w:type="default" w:linePitch="' +
      (doc.linePt > 0 ? Math.round(doc.linePt * TWIPS_PER_PT) : 360) + '"/></w:sectPr>';

    return XML_HEAD + '<w:document ' + W_NS + '><w:body>' + body.join('') + sectPr + '</w:body></w:document>';
  }

  function buildStylesXml(opts, sizePt, linePt) {
    var o = docxDefaults(opts);
    if (sizePt > 0) o.sizePt = sizePt;
    if (linePt > 0) o.linePt = linePt;
    return XML_HEAD + '<w:styles ' + W_NS + '><w:docDefaults><w:rPrDefault>' + runProps(o) +
      '</w:rPrDefault><w:pPrDefault><w:pPr>' + spacingXml(o) + '</w:pPr></w:pPrDefault>' +
      '</w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal">' +
      '<w:name w:val="Normal"/><w:qFormat/></w:style></w:styles>';
  }

  function buildCoreXml(opts) {
    var o = docxDefaults(opts);
    var now = (opts && opts.now) || '2000-01-01T00:00:00Z';
    return XML_HEAD + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"' +
      ' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"' +
      ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      '<dc:title>' + escapeXml(o.title) + '</dc:title>' +
      '<dcterms:created xsi:type="dcterms:W3CDTF">' + escapeXml(now) + '</dcterms:created>' +
      '<dcterms:modified xsi:type="dcterms:W3CDTF">' + escapeXml(now) + '</dcterms:modified>' +
      '</cp:coreProperties>';
  }

  var CONTENT_TYPES = XML_HEAD +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '</Types>';

  var ROOT_RELS = XML_HEAD +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    '</Relationships>';

  var DOC_RELS = XML_HEAD +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';

  /** 回傳 docx 壓縮包裡每一個檔案的內容（字串），交給 zip 函式打包 */
  function buildDocxParts(pages, opts) {
    var doc = resolveDocLayout(pages, opts);
    return {
      '[Content_Types].xml': CONTENT_TYPES,
      '_rels/.rels': ROOT_RELS,
      'word/_rels/document.xml.rels': DOC_RELS,
      'word/document.xml': buildDocumentXml(pages, opts),
      'word/styles.xml': buildStylesXml(opts, doc.sizePt, doc.linePt),
      'docProps/core.xml': buildCoreXml(opts)
    };
  }

  /**
   * 打包成 .docx。zipSync 由外面注入（瀏覽器與 Node 都用 vendor/fflate），
   * 這樣 core.js 本身零相依。回傳 Uint8Array。
   */
  function buildDocx(pages, opts, zipSync) {
    if (typeof zipSync !== 'function') throw new Error('buildDocx 需要 zipSync（fflate）');
    var parts = buildDocxParts(pages, opts);
    var enc = new TextEncoder();
    var files = {};
    Object.keys(parts).forEach(function (name) { files[name] = enc.encode(parts[name]); });
    // 固定 mtime，同樣的內容就壓出同樣的位元組（測試好比對）。
    // fflate 只收 1980-2099 的日期，給 0 會直接丟 "date not in range"。
    return zipSync(files, { level: 6, mtime: DOCX_MTIME });
  }

  // ------------------------------------------------------- 可搜尋 PDF

  /**
   * 把各頁併成一份「有文字層的 PDF」。
   *
   * - OCR 過的頁：用 tesseract 產的那一頁（原圖 + 一層看不見的文字）
   * - 本來就有文字層的頁：直接複製原檔那一頁，畫質與檔案大小都比重畫好
   *
   * PDFLib 由外面注入（vendor/pdf-lib），core.js 本身維持零相依。
   * 回傳 Promise<Uint8Array>。
   */
  function buildSearchablePdf(PDFLib, opts) {
    if (!PDFLib || !PDFLib.PDFDocument) {
      return Promise.reject(new Error('buildSearchablePdf 需要 PDFLib（pdf-lib）'));
    }
    opts = opts || {};
    var pages = opts.pages || [];
    if (!pages.length) return Promise.reject(new Error('沒有任何頁面可以輸出'));

    var PDFDocument = PDFLib.PDFDocument;
    var source = null;

    /**
     * 把 OCR 產出的那一頁縮回原稿的紙張尺寸。
     *
     * tesseract 產的 PDF 是「一個像素當一個 pt」，300 dpi 的 A4 掃描件就變成
     * 3508×2480 pt ≒ A0 那麼大的一頁。看起來還是對的（整頁等比例放大），
     * 但列印、併檔、丟進別的工具都會出事。實測我們自己產的清冊是 4810×3400 pt。
     */
    /**
     * 把逐格辨識的隱形文字層疊回頁面上。
     *
     * 整頁辨識（SPARSE_TEXT）抓不齊密格表裡的字——實測一張薪資清冊，整頁只讀回
     * 339 個數字，逐格辨識讀回 603 個。可搜尋 PDF 的用途就是讓比對工具找得到字，
     * 少四成等於不能用，所以把逐格的結果也疊上去。
     * 每一格的那份 PDF 是 pdfTextOnly 產的：只有隱形文字、沒有圖，疊上去幾乎不佔空間。
     * 重疊處會有兩份文字，對「找得到」沒有壞處。
     */
    function stampCells(doc, page, info) {
      var list = info && info.overlays;
      var cw = info && info.canvasW, ch = info && info.canvasH;
      if (!list || !list.length || !(cw > 0) || !(ch > 0)) return Promise.resolve();
      var size = page.getSize();
      var sx = size.width / cw, sy = size.height / ch;
      var chain = Promise.resolve();
      list.forEach(function (o) {
        if (!o || !o.pdf || !o.pdf.length || !(o.w > 0) || !(o.h > 0)) return;
        chain = chain.then(function () {
          return doc.embedPdf(o.pdf, [0]).then(function (emb) {
            page.drawPage(emb[0], {
              x: o.x * sx,
              // PDF 的原點在左下角，canvas 在左上角
              y: size.height - (o.y + o.h) * sy,
              width: o.w * sx,
              height: o.h * sy
            });
          });
        }, function () { /* 單獨一格疊不上去，不該讓整份 PDF 產不出來 */ });
      });
      return chain.catch(function () {});
    }

    function fitToSource(page, info) {
      var L = info && info.layout;
      if (!L || !(L.pageWPt > 0) || !(L.pageHPt > 0)) return;
      // 轉正過的頁面，長短邊會跟原稿的 page box 相反
      var tw = L.pageWPt, th = L.pageHPt;
      var size = page.getSize();
      if (!(size.width > 0 && size.height > 0)) return;
      if ((size.width > size.height) !== (tw > th)) { var t = tw; tw = th; th = t; }
      page.scale(tw / size.width, th / size.height);
    }

    return PDFDocument.create().then(function (out) {
      var chain = Promise.resolve();
      pages.forEach(function (p) {
        chain = chain.then(function () {
          if (p.pdf && p.pdf.length) {
            return PDFDocument.load(p.pdf).then(function (doc) {
              return out.copyPages(doc, [0]);
            }).then(function (copied) {
              fitToSource(copied[0], p);
              return stampCells(out, copied[0], p).then(function () { return copied; });
            });
          }
          if (!opts.originalBytes) {
            throw new Error('第 ' + p.page + ' 頁沒有辨識結果，也拿不到原始 PDF');
          }
          var load = source
            ? Promise.resolve(source)
            : PDFDocument.load(opts.originalBytes, { ignoreEncryption: true })
              .then(function (doc) { source = doc; return doc; });
          return load.then(function (doc) { return out.copyPages(doc, [p.page - 1]); });
        }).then(function (copied) {
          out.addPage(copied[0]);
        });
      });
      return chain.then(function () {
        if (opts.title) out.setTitle(String(opts.title));
        out.setProducer('掃描 PDF 轉 Word');
        return out.save();
      });
    });
  }

  return {
    isCjk: isCjk,
    blocksToLines: blocksToLines,
    blocksToRows: blocksToRows,
    ORIENTATIONS: ORIENTATIONS,
    pickOrientation: pickOrientation,
    hasCjk: hasCjk,
    isCleanNumber: isCleanNumber,
    altWantsPad: altWantsPad,
    routeBlank: routeBlank,
    acceptBlankFill: acceptBlankFill,
    orientationsAfter: orientationsAfter,
    poolSize: poolSize,
    normalizeAngle: normalizeAngle,
    buildSearchablePdf: buildSearchablePdf,
    LOW_CONF_MARK: LOW_CONF_MARK,
    parsePageRange: parsePageRange,
    itemsToLines: itemsToLines,
    itemsToRows: itemsToRows,
    rowsToLines: rowsToLines,
    modeOf: modeOf,
    normalizeText: normalizeText,
    linesToParagraphs: linesToParagraphs,
    shouldOcr: shouldOcr,
    sniffImage: sniffImage,
    imagePageSize: imagePageSize,
    medianOf: medianOf,
    snapFontPt: snapFontPt,
    estimateFontPt: estimateFontPt,
    pageSizeTwips: pageSizeTwips,
    resolveDocLayout: resolveDocLayout,
    sanitizeFileName: sanitizeFileName,
    outputName: outputName,
    plainPages: plainPages,
    uniqueNames: uniqueNames,
    buildPlainText: buildPlainText,
    isTableRow: isTableRow,
    parseTableRow: parseTableRow,
    formatTableRow: formatTableRow,
    splitBlocks: splitBlocks,
    cellNumber: cellNumber,
    cellShape: cellShape,
    auditTable: auditTable,
    auditPages: auditPages,
    linePitchFromItems: linePitchFromItems,
    resolveLinePt: resolveLinePt,
    clusterPositions: clusterPositions,
    buildGrid: buildGrid,
    wordsToTable: wordsToTable,
    resolveDpi: resolveDpi,
    numericCell: numericCell,
    routeCell: routeCell,
    acceptAlt: acceptAlt,
    tableHasContent: tableHasContent,
    columnWidths: columnWidths,
    rowHeights: rowHeights,
    alignMap: alignMap,
    mergeMap: mergeMap,
    pageMarkLine: pageMarkLine,
    pagesToText: pagesToText,
    textToPages: textToPages,
    escapeXml: escapeXml,
    buildDocumentXml: buildDocumentXml,
    buildDocxParts: buildDocxParts,
    buildDocx: buildDocx
  };
}));
