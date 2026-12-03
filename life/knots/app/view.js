/* 畫面、路由、SVG 繪製與動畫 */
(function () {
  'use strict';
  const { search, TYPES, TAGS } = window.Knot;
  const KNOTS = window.KNOTS;
  const byId = Object.fromEntries(KNOTS.map((k) => [k.id, k]));
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const LEVEL = ['易', '中', '難'];
  const $ = (s) => document.querySelector(s);

  function h(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [a, v] of Object.entries(attrs)) e.setAttribute(a, v);
    e.append(...kids);
    return e;
  }
  function s(tag, attrs = {}) {
    const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [a, v] of Object.entries(attrs)) e.setAttribute(a, v);
    return e;
  }
  const fade = (e, delay) => e.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 250, delay, fill: 'both' });

  /* ---------- 繪圖 ---------- */

  // 畫出第 i 步（0 起算）。parts 陣列順序＝疊放順序；每段繩子畫外框＋本體兩層，
  // 後畫那段的外框會在交叉處把前面那段「切斷」。animate=false 直接顯示完成狀態。
  // 回傳這一步動畫的總毫秒數。
  function draw(svg, k, i, animate, withLabels = true) {
    const st = k.steps[i];
    const anim = animate ? st.anim : [];
    const vis = new Set([...st.show, ...st.anim]);
    svg.replaceChildren();
    const segs = [];
    k.parts.forEach((p, z) => {
      if (!vis.has(p.id)) return;
      const g = s('g', { class: p.kind });
      svg.append(g);
      if (p.kind === 'pole') return g.append(s('path', { d: p.d, class: 'pole' }));
      const o = s('path', { d: p.d, class: 'o' });
      const b = s('path', { d: p.d, class: 'b' });
      g.append(o, b);
      const len = b.getTotalLength();
      segs.push({ p, z, g, o, b, len, a: b.getPointAtLength(0), e: b.getPointAtLength(len), t0: 0, dur: 0 });
    });
    const seg = Object.fromEntries(segs.map((x) => [x.p.id, x]));
    let t = 0;
    for (const id of anim) {
      const x = seg[id];
      x.t0 = t;
      x.dur = Math.min(1800, 300 + x.len * 4);
      t += x.dur;
      for (const e of [x.o, x.b]) {
        e.setAttribute('pathLength', 1);
        e.setAttribute('stroke-dasharray', '1 2');
        e.animate([{ strokeDashoffset: '1.001' }, { strokeDashoffset: '0' }],
          { duration: x.dur, delay: x.t0, fill: 'both', easing: 'ease-in-out' });
      }
    }
    // 接縫：同一條繩相接的兩段，後畫那段的外框會在先畫那段的本體上壓出一道暗線。
    // 在後畫那段的外框與本體之間，補上另一段靠近接點的 9px 本體蓋掉它。
    // 端點 0＝起點、1＝終點；多數是尾接頭，縮結這種從中間往兩頭畫的會有頭接頭。
    const end = (x, i) => (i ? x.e : x.a);
    segs.forEach((x, i) => segs.slice(i + 1).forEach((y) => {
      if (x.p.kind !== y.p.kind) return;
      for (const ix of [0, 1]) for (const iy of [0, 1]) {
        if (Math.hypot(end(x, ix).x - end(y, iy).x, end(x, ix).y - end(y, iy).y) > 0.5) continue;
        const [top, other, io] = x.z > y.z ? [x, y, iy] : [y, x, ix];
        const patch = s('path', { d: other.p.d, class: 'b patch',
          'stroke-dasharray': io ? `0 ${other.len - 9} 9 99999` : '9 99999' });
        top.g.insertBefore(patch, top.b);
        const when = Math.max(x.t0 + ix * x.dur, y.t0 + iy * y.dur);
        if (when) fade(patch, when - 1);
      }
    }));
    if (withLabels) for (const [txt, lx, ly] of st.labels || []) {
      const e = s('text', { x: lx, y: ly, class: 'lbl' });
      e.textContent = txt;
      svg.append(e);
      if (t) fade(e, t);
    }
    return t;
  }

  /* ---------- 列表 ---------- */

  const typeSel = $('#type');
  TYPES.forEach((t) => typeSel.append(h('option', { value: t }, t)));
  const tagBtns = TAGS.map((t) => h('button', { type: 'button', class: 'chip', 'aria-pressed': 'false', 'data-tag': t }, t));
  $('#tags').append(...tagBtns);

  const cards = KNOTS.map((k) => {
    const svg = s('svg', { viewBox: '0 0 400 300', role: 'img', 'aria-label': `${k.name}示意圖` });
    const li = h('li', { 'data-id': k.id },
      h('a', { href: `#/k/${k.id}`, class: 'kcard' }, svg,
        h('span', { class: 'nm' }, k.name),
        h('span', { class: 'en', lang: 'en' }, k.en),
        h('span', { class: 'meta' }, `${k.type}・難度：${LEVEL[k.difficulty - 1]}`)));
    $('#grid').append(li);
    draw(svg, k, k.thumbStep - 1, false, false);
    return li;
  });

  const readForm = () => ({
    q: $('#q').value,
    type: typeSel.value,
    tags: tagBtns.filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.tag),
  });
  function listHash({ q, type, tags }) {
    const p = new URLSearchParams();
    if (q) p.set('q', q);
    if (type) p.set('type', type);
    if (tags.length) p.set('tags', tags.join(','));
    const qs = p.toString();
    return '#/' + (qs ? '?' + qs : '');
  }
  function readHash() {
    const p = new URLSearchParams(location.hash.split('?')[1] || '');
    return {
      q: p.get('q') || '',
      type: TYPES.includes(p.get('type')) ? p.get('type') : '',
      tags: (p.get('tags') || '').split(',').filter((t) => TAGS.includes(t)),
    };
  }
  function refresh() {
    const f = readForm();
    // 搜尋狀態寫進網址但不新增歷史紀錄：返回鍵從詳細頁回來時能還原
    history.replaceState(null, '', listHash(f));
    const hits = new Set(search(KNOTS, f).map((k) => k.id));
    cards.forEach((li) => { li.hidden = !hits.has(li.dataset.id); });
    $('#count').textContent = `共 ${hits.size} 個繩結`;
    $('#empty').hidden = hits.size > 0;
    $('#clear').hidden = !(f.q || f.type || f.tags.length);
  }
  $('#q').addEventListener('input', refresh);
  typeSel.addEventListener('change', refresh);
  tagBtns.forEach((b) => b.addEventListener('click', () => {
    b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') !== 'true');
    refresh();
  }));
  $('#clear').addEventListener('click', () => {
    $('#q').value = '';
    typeSel.value = '';
    tagBtns.forEach((b) => b.setAttribute('aria-pressed', 'false'));
    refresh();
    $('#q').focus();
  });

  /* ---------- 詳細頁 ---------- */

  let cur = null, step = 0, playing = false, timer = 0;
  const svg = $('#d-svg');

  function go(i, animate = true) {
    step = Math.max(0, Math.min(cur.steps.length - 1, i));
    const st = cur.steps[step], n = cur.steps.length;
    $('#d-stepno').textContent = `第 ${step + 1}／${n} 步`;
    $('#d-caption').textContent = st.caption;
    svg.setAttribute('aria-label', `${cur.name}，第 ${step + 1}／${n} 步：${st.caption}`);
    $('#prev').setAttribute('aria-disabled', step === 0);
    $('#next').setAttribute('aria-disabled', step === n - 1);
    document.querySelectorAll('#d-steps button').forEach((b, j) => {
      if (j === step) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    });
    return draw(svg, cur, step, animate && !reduced.matches);
  }
  function stop() {
    clearTimeout(timer);
    playing = false;
    $('#play').textContent = '播放全部';
  }
  function play() {
    if (playing) return stop();
    if (reduced.matches) return go(cur.steps.length - 1, false); // 不播動畫：直接顯示完成狀態
    playing = true;
    $('#play').textContent = '停止播放';
    const run = (i) => {
      const ms = go(i);
      timer = setTimeout(i < cur.steps.length - 1 ? () => run(i + 1) : stop, ms + 800);
    };
    run(0);
  }
  $('#prev').addEventListener('click', () => { stop(); go(step - 1); });
  $('#next').addEventListener('click', () => { stop(); go(step + 1); });
  $('#replay').addEventListener('click', () => { stop(); go(step); });
  $('#play').addEventListener('click', play);
  document.addEventListener('keydown', (e) => {
    if (!cur || $('#detail-view').hidden || e.altKey || e.ctrlKey || e.metaKey) return;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    if (e.key === 'ArrowLeft' && step > 0) { stop(); go(step - 1); }
    if (e.key === 'ArrowRight' && step < cur.steps.length - 1) { stop(); go(step + 1); }
  });

  function openDetail(k) {
    cur = k;
    document.title = `${k.name}｜童軍繩結圖鑑`;
    $('#d-name').textContent = k.name;
    $('#d-en').textContent = k.en;
    $('#d-alias').textContent = k.aliases.length ? `又稱：${k.aliases.join('、')}` : '';
    $('#d-safety').hidden = !k.safety;
    $('#d-steps').replaceChildren(...k.steps.map((st, j) => {
      const b = h('button', { type: 'button', class: 'steplink' }, st.caption);
      b.addEventListener('click', () => { stop(); go(j); });
      return h('li', {}, b);
    }));
    $('#d-use').textContent = k.use;
    $('#d-meta').textContent = `類型：${k.type}　難度：${LEVEL[k.difficulty - 1]}`;
    $('#d-tags').replaceChildren(...k.tags.map((t) => h('li', {}, t)));
    $('#d-mistakes').textContent = k.mistakes;
    const rel = k.related.map((id) => byId[id]).filter(Boolean);
    $('#d-related-box').hidden = !rel.length;
    $('#d-related').replaceChildren(...rel.map((r) => h('li', {}, h('a', { href: `#/k/${r.id}` }, r.name))));
    go(0);
  }

  /* ---------- 路由（hash） ---------- */

  let view = '', lastList = '#/', lastKnot = '', listScroll = 0, backToList = false;
  function route() {
    const m = location.hash.match(/^#\/k\/([\w-]+)$/);
    const k = m && byId[m[1]];
    stop();
    if (k) {
      backToList = view === 'list';
      if (view === 'list') { lastList = location.hash; listScroll = scrollY; }
      view = 'detail';
      lastKnot = k.id;
      $('#list-view').hidden = true;
      $('#detail-view').hidden = false;
      openDetail(k);
      scrollTo(0, 0);
      $('#d-name').focus();
      return;
    }
    const from = view;
    view = 'list';
    cur = null;
    document.title = '童軍繩結圖鑑';
    $('#detail-view').hidden = true;
    $('#list-view').hidden = false;
    const f = readHash();
    $('#q').value = f.q;
    typeSel.value = f.type;
    tagBtns.forEach((b) => b.setAttribute('aria-pressed', f.tags.includes(b.dataset.tag)));
    refresh();
    if (from === 'detail') {
      scrollTo(0, listScroll);
      const a = $(`#grid [data-id="${lastKnot}"] a`);
      if (a) a.focus({ preventScroll: true });
    }
  }
  // 從列表點進來的就用上一頁回去（和 Android 返回鍵同一條路）；直接開連結進來的就開列表
  $('#back').addEventListener('click', () => (backToList ? history.back() : (location.hash = lastList)));
  addEventListener('hashchange', route);
  route();

  // ponytail: 離線只靠 network-first 的 service worker；要做「有新版可更新」提示時再接 updatefound
  
})();
