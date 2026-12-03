/*
 * app.js — 載入資料、畫範本列表、切換兩個畫面。
 *
 * 路由用 hash：`#/` 是列表，`#/範本id` 是改字畫面。這樣使用者可以把某一張範本
 * 的網址存起來或傳給同事，重新整理也還在同一張。
 *
 * 縮圖用 IntersectionObserver 延後塞——153 張圖一次全部塞進 DOM，
 * 每張都帶自己的 <style>，第一次開會卡住好幾秒。
 *
 * 圖表範本來源：https://github.com/cathrynlavery/diagram-design （MIT，Cathryn Lavery）
 */
(function (window, document) {
  'use strict';

  var DD = window.DD;
  var GEN = window.DDGen;
  var data = null;
  var byId = {};
  var observer = null;
  var lastScroll = 0;

  function $(id) { return document.getElementById(id); }

  function show(node, msg) {
    if (!node) return;
    node.textContent = msg || '';
    node.classList.toggle('show', !!msg);
  }

  /* ── 載入 ────────────────────────────────────────────────────────── */

  /**
   * 做圖的那幾種完全不需要 data/diagrams.json（它們自己算圖），
   * 所以先把畫面立起來再去拿資料。範本資料載不到時，範本區不能用，
   * 但主要功能照樣運作——不要讓「附帶的東西壞了」把整個站拖下水。
   */
  function boot() {
    try {
      fillMakes();
      bind();
      route();
    } catch (e) {
      show($('galleryErr'), '畫面初始化失敗（' + e.message + '）。' +
        '這是本站的程式問題，不是你的網路。請重新整理；還是一樣的話請回報。');
      return Promise.resolve();
    }
    return load();
  }

  function load() {
    return fetch(new URL('data/diagrams.json', location.href).href)
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (json) {
        data = json;
        json.diagrams.forEach(function (d) { byId[d.id] = d; });
        fillStarters();
        fillTypes();
        /* 資料到了才知道範本存不存在，所以重跑一次路由：
           使用者可能是直接開某一張範本的網址進來的 */
        route();
      })
      .catch(function (e) {
        show($('galleryErr'), '範本資料載不進來（' + e.message + '）。' +
          '上面的做圖入口照常可以用，只有下面的 153 張範本受影響。\n' +
          '這個站要透過網址開啟才會動；如果是把檔案下載下來直接點開（file://），' +
          '瀏覽器會擋住讀取本機檔案，請改用線上網址。');
      });
  }

  /* 快捷入口。範本不在資料裡就跳過那一格，不要留一個點不動的死按鈕。 */
  function fillStarters() {
    var box = $('starters');
    box.innerHTML = '';
    DD.STARTERS.forEach(function (st) {
      if (!byId[st.id]) return;
      var a = document.createElement('a');
      a.className = 'starter';
      a.href = window.DDH(st.id);
      var b = document.createElement('b');
      b.textContent = st.label;
      var note = document.createElement('span');
      note.textContent = st.note;
      a.appendChild(b);
      a.appendChild(note);
      box.appendChild(a);
    });
  }

  /* 做圖入口的縮圖＝產生器拿自己的 example 真的畫一張。
     用範本當縮圖會騙人：使用者看到的是別人排的形狀，填完卻拿到另一種東西。 */
  function fillMakes() {
    var box = $('makes');
    box.innerHTML = '';
    GEN.TYPES.forEach(function (gen) {
      var a = document.createElement('a');
      a.className = 'make';
      a.href = window.DDH('make-' + gen.id);
      a.setAttribute('aria-label', '做一張' + gen.name + '：' + gen.use);

      var shot = document.createElement('div');
      shot.className = 'shot';
      try {
        var meta = (gen.meta || []).reduce(function (m, f) { m[f.key] = f.placeholder || ''; return m; }, {});
        shot.innerHTML = gen.build(gen.example, meta, { title: gen.sampleTitle }).svg;
        var svg = shot.querySelector('svg');
        if (svg) {
          svg.removeAttribute('width');
          svg.removeAttribute('height');
          svg.setAttribute('aria-hidden', 'true');
          svg.setAttribute('focusable', 'false');
        }
      } catch (e) {
        shot.textContent = gen.name;
      }

      var meta2 = document.createElement('div');
      meta2.className = 'meta';
      var t1 = document.createElement('div');
      t1.className = 't1';
      t1.textContent = gen.name;
      var go = document.createElement('span');
      go.className = 'go';
      go.textContent = '填表產生 →';
      t1.appendChild(go);
      var t2 = document.createElement('div');
      t2.className = 't2';
      t2.textContent = gen.use;
      meta2.appendChild(t1);
      meta2.appendChild(t2);

      a.appendChild(shot);
      a.appendChild(meta2);
      box.appendChild(a);
    });
  }

  function fillTypes() {
    var sel = $('typeSel');
    data.types.forEach(function (t) {
      var o = document.createElement('option');
      o.value = t.type;
      o.textContent = t.zh + '（' + t.count + '）';
      sel.appendChild(o);
    });
  }

  /* ── 列表 ────────────────────────────────────────────────────────── */

  function currentQuery() {
    return {
      q: $('ddQ').value,
      type: $('typeSel').value,
      theme: $('themeSel').value,
      common: $('commonChk').checked,
      zhOnly: $('zhOnlyChk').checked
    };
  }

  function renderTiles() {
    var list = DD.filterDiagrams(data.diagrams, currentQuery());
    var tiles = $('tiles');
    if (observer) observer.disconnect();
    tiles.innerHTML = '';

    var zhN = list.filter(function (d) { return d.zhKind === 'sample'; }).length;
    $('countLine').textContent = list.length
      ? '找到 ' + list.length + ' 張範本（其中 ' + zhN + ' 張已寫好整份中文內容・全庫共 ' + data.count + ' 張）'
      : '找不到符合的範本。';
    show($('galleryErr'), list.length ? '' : '換個關鍵字，或把「只看公務常用的類型」取消勾選再試一次。');

    var frag = document.createDocumentFragment();
    list.forEach(function (d) {
      var a = document.createElement('a');
      a.className = 'tile';
      a.href = window.DDH(d.id);
      a.setAttribute('aria-label', d.typeZh + '：' +
        ((d.zhKind === 'sample' && d.zhHeading) || d.heading || d.title));

      var thumb = document.createElement('div');
      thumb.className = 'thumb';
      thumb.dataset.id = d.id;
      var ph = document.createElement('span');
      ph.className = 'ph';
      ph.textContent = '載入中…';
      thumb.appendChild(ph);

      var meta = document.createElement('div');
      meta.className = 'meta';
      var t1 = document.createElement('div');
      t1.className = 't1';
      t1.textContent = d.typeZh;
      var t2 = document.createElement('div');
      t2.className = 't2';
      var b1 = document.createElement('span');
      b1.className = 'badge' + (d.dark ? ' dark' : '');
      b1.textContent = d.variantZh || '標準';
      t2.appendChild(b1);
      if (d.zhKind === 'sample') {
        var b2 = document.createElement('span');
        b2.className = 'badge zh';
        b2.textContent = '中文範本';
        t2.appendChild(b2);
      }
      /* 有整份中文的就顯示中文標題——列表上一眼看得出哪些打開就能用 */
      t2.appendChild(document.createTextNode(
        (d.zhKind === 'sample' && d.zhHeading) || d.heading || d.title || ''));
      var t3 = document.createElement('div');
      t3.className = 't3';
      t3.textContent = d.use || '';

      meta.appendChild(t1);
      meta.appendChild(t2);
      meta.appendChild(t3);
      a.appendChild(thumb);
      a.appendChild(meta);
      frag.appendChild(a);
    });
    tiles.appendChild(frag);
    observeThumbs();
  }

  function fillThumb(node) {
    var d = byId[node.dataset.id];
    if (!d || node.dataset.filled) return;
    node.dataset.filled = '1';
    node.innerHTML = d.svg;
    var svg = node.querySelector('svg');
    if (svg) {
      svg.removeAttribute('width');
      svg.removeAttribute('height');
      svg.setAttribute('focusable', 'false');
      svg.setAttribute('aria-hidden', 'true');
      svg.style.pointerEvents = 'none';
    }
  }

  function observeThumbs() {
    var nodes = document.querySelectorAll('.thumb');
    if (!('IntersectionObserver' in window)) {
      Array.prototype.forEach.call(nodes, fillThumb);
      return;
    }
    observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        fillThumb(en.target);
        observer.unobserve(en.target);
      });
      /* 提前 600px 就開始塞：首頁上面有快捷入口與篩選器，
         清單本來就在第一屏外，抓太緊的話使用者一捲下來會先看到一排「載入中」 */
    }, { rootMargin: '600px' });
    Array.prototype.forEach.call(nodes, function (n) { observer.observe(n); });
  }

  /* ── 路由 ────────────────────────────────────────────────────────── */

  function route() {
    if (!/^#diagram(-|$)/.test(location.hash || '')) { try { window.DDCanvas.close(); window.DDForms.close(); } catch (e) {} return; }
    var id = (location.hash || '').replace(/^#diagram-?/, '');
    var gallery = $('galleryView');
    var editor = $('editorView');

    /* 舊網址 #/flow 是流程圖產生器，還在外面流傳，轉到新的位置 */
    

    if (id === 'board') {
      if (!gallery.hidden) lastScroll = window.scrollY;
      gallery.hidden = true;
      editor.hidden = false;
      window.scrollTo(0, 0);
      
      window.DDForms.close();
      window.DDCanvas.open();
      return;
    }
    window.DDCanvas.close();

    var make = /^make-(.+)$/.exec(id);
    if (make && GEN.byId(make[1])) {
      if (!gallery.hidden) lastScroll = window.scrollY;
      gallery.hidden = true;
      editor.hidden = false;
      window.scrollTo(0, 0);
      
      window.DDForms.open(make[1]);
      return;
    }
    window.DDForms.close();

    if (id && byId[id]) {
      if (!gallery.hidden) lastScroll = window.scrollY;
      gallery.hidden = true;
      editor.hidden = false;
      window.scrollTo(0, 0);
      /* 一定要先把畫面顯示出來再開編輯器：量文字寬度要靠 getComputedTextLength，
         元素在 display:none 底下量出來一律是 0，自動縮字就整個失效。 */
      window.DDEditor.open(byId[id]);
      return;
    }

    editor.hidden = true;
    gallery.hidden = false;
    
    /* 網址指名一張範本，但資料還沒到：等 load() 完成會再跑一次 route() */
    if (id && !data) return;
    if (id) {
      show($('galleryErr'), '找不到編號「' + id + '」的範本，先回到首頁。' +
        '網址可能是舊的，或是打錯了。');
      location.replace(window.DDH(''));
      return;
    }
    if (!data) return;
    if (!$('tiles').children.length) renderTiles();
    setTimeout(function () { window.scrollTo(0, lastScroll); }, 0);
  }

  function bind() {
    ['ddQ', 'typeSel', 'themeSel', 'commonChk', 'zhOnlyChk'].forEach(function (id) {
      var node = $(id);
      node.addEventListener('input', renderTiles);
      node.addEventListener('change', renderTiles);
    });
    window.DDEditor.bind();
    window.DDForms.init();
    window.DDCanvas.init();
    window.addEventListener('hashchange', route);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  window.DDApp = {
    ready: boot,
    _data: function () { return data; },
    _renderTiles: renderTiles
  };
})(window, document);
