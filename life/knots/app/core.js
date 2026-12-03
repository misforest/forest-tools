/* 純函式層：搜尋、篩選、資料驗證。不碰 DOM；Node 可 require，瀏覽器掛 window.Knot */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Knot = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const TYPES = ['止結', '結環', '接繩', '套結', '縮短調整'];
  // 用途標籤的受控詞彙表：knots.js 的 tags 只能用這裡列的詞
  const TAGS = ['露營搭帳', '拉繩曬衣', '綑綁物品', '接兩條繩', '固定在柱或樹',
    '固定繩圈', '調整長度', '防止脫出', '救援承重', '繫船'];
  const KINDS = ['rope', 'rope2', 'pole', 'ring'];

  // 全形轉半形（NFKC）＋小寫，比對前兩邊都先過這一道
  const norm = (s) => String(s).normalize('NFKC').toLowerCase().trim();

  // q 以空白切成多個詞，每個詞都要比對到（名稱、英文、別名、標籤、用途）；
  // type 單選；tags 多選取交集
  // ponytail: 每次線性掃過全部資料；幾十個結夠用，上百個再先建好正規化後的索引
  function search(knots, { q = '', type = '', tags = [] } = {}) {
    const words = norm(q).split(/\s+/).filter(Boolean);
    return knots.filter((k) => {
      if (type && k.type !== type) return false;
      if (!tags.every((t) => k.tags.includes(t))) return false;
      const hay = norm([k.name, k.en, ...k.aliases, ...k.tags, k.use].join(' '));
      return words.every((w) => hay.includes(w));
    });
  }

  // 回傳錯誤訊息陣列；空陣列＝資料沒問題
  function validate(knots) {
    const errs = [];
    const ids = new Set();
    for (const k of knots) {
      const at = `[${k.id}]`;
      if (!k.id || ids.has(k.id)) errs.push(`${at} id 缺漏或重複`);
      ids.add(k.id);
      for (const f of ['name', 'en', 'use', 'mistakes']) {
        if (typeof k[f] !== 'string' || !k[f].trim()) errs.push(`${at} 缺 ${f}`);
      }
      if (!Array.isArray(k.aliases)) errs.push(`${at} aliases 要是陣列`);
      if (!TYPES.includes(k.type)) errs.push(`${at} type 不在類型表內：${k.type}`);
      if (!Array.isArray(k.tags) || !k.tags.length) errs.push(`${at} 缺 tags`);
      else k.tags.filter((t) => !TAGS.includes(t)).forEach((t) => errs.push(`${at} tag 不在詞彙表內：${t}`));
      if (![1, 2, 3].includes(k.difficulty)) errs.push(`${at} difficulty 要是 1–3`);
      if (typeof k.safety !== 'boolean') errs.push(`${at} safety 要是 true/false`);
      if (!Array.isArray(k.related)) errs.push(`${at} related 要是陣列`);
      const parts = new Set();
      if (!Array.isArray(k.parts) || !k.parts.length) errs.push(`${at} 缺 parts`);
      else for (const p of k.parts) {
        if (!p.id || parts.has(p.id)) errs.push(`${at} part id 缺漏或重複：${p.id}`);
        parts.add(p.id);
        if (!KINDS.includes(p.kind)) errs.push(`${at} part ${p.id} 的 kind 不對：${p.kind}`);
        if (typeof p.d !== 'string' || !/^M/.test(p.d.trim())) errs.push(`${at} part ${p.id} 缺路徑 d`);
      }
      if (!Array.isArray(k.steps) || !k.steps.length) errs.push(`${at} 缺 steps`);
      else k.steps.forEach((s, i) => {
        if (typeof s.caption !== 'string' || !s.caption.trim()) errs.push(`${at} 第 ${i + 1} 步缺 caption`);
        for (const f of ['show', 'anim']) {
          if (!Array.isArray(s[f])) errs.push(`${at} 第 ${i + 1} 步缺 ${f}`);
          else s[f].filter((id) => !parts.has(id)).forEach((id) => errs.push(`${at} 第 ${i + 1} 步引用不存在的 part：${id}`));
        }
        (s.labels || []).forEach((l) => {
          if (!Array.isArray(l) || typeof l[0] !== 'string' || !isFinite(l[1]) || !isFinite(l[2])) errs.push(`${at} 第 ${i + 1} 步的 labels 格式要是 [文字, x, y]`);
        });
      });
      if (!Number.isInteger(k.thumbStep) || k.thumbStep < 1 || k.thumbStep > (k.steps || []).length) errs.push(`${at} thumbStep 超出步驟範圍`);
    }
    for (const k of knots) {
      (k.related || []).filter((r) => !ids.has(r)).forEach((r) => errs.push(`[${k.id}] related 指向不存在的結：${r}`));
    }
    return errs;
  }

  return { TYPES, TAGS, KINDS, norm, search, validate };
});
