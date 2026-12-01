/* CLIP STUDIO PAINT(.clip) 내보내기 — 대사를 클립스튜디오에서 편집 가능한 글자 레이어로 넣는다.
   공개 규격이 없는 형식이라 CLIP STUDIO PAINT 5.1.2 로 저장한 파일을 분석해 맞춘 것이다.
   vendor/clip-template.clip(빈 캔버스 + 이미지 레이어 1 + 글자 레이어 1)을 틀로 읽어 레이어를 복제해 채운다.
   파일 구조: CSFCHUNK 머리말 + CHNKHead + 그림 데이터(CHNKExta, 256px 타일 zlib) + SQLite(CHNKSQLi) + CHNKFoot
   sql.js 1.17.0 (MIT) 는 vendor/ 에 포함. 프로젝트 데이터는 브라우저 밖으로 나가지 않는다. */
'use strict';
const ClipExport = (() => {
  let sqlPromise = null, tplPromise = null;
  function loadSql() {
    if (!sqlPromise) sqlPromise = new Promise((resolve, reject) => {
      const go = () => window.initSqlJs({ locateFile: f => 'vendor/' + f }).then(resolve, reject);
      if (window.initSqlJs) return go();
      const s = document.createElement('script'); s.src = 'vendor/sql-wasm.js';
      s.onload = go; s.onerror = () => { s.remove(); reject(new Error('SQLite 라이브러리를 불러오지 못했습니다')); };
      document.head.append(s);
    }).catch(e => { sqlPromise = null; throw e; });
    return sqlPromise;
  }
  function loadTemplate() {
    if (!tplPromise) tplPromise = fetch('vendor/clip-template.clip').then(r => { if (!r.ok) throw new Error('클립스튜디오 틀 파일을 불러오지 못했습니다'); return r.arrayBuffer(); })
      .then(b => new Uint8Array(b)).catch(e => { tplPromise = null; throw e; });
    return tplPromise;
  }

  /* ---------- 바이트 도구 ---------- */
  const enc = new TextEncoder(), dec = new TextDecoder();
  const latin = (b, from, to) => String.fromCharCode(...b.subarray(from, to));
  const ascii = s => Uint8Array.from(s, c => c.charCodeAt(0));
  const view = b => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const cat = (...parts) => { const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
  const u32be = (...v) => { const b = new Uint8Array(v.length * 4), d = view(b); v.forEach((x, i) => d.setUint32(i * 4, x >>> 0)); return b; };
  const u64be = v => { const b = new Uint8Array(8); view(b).setBigUint64(0, BigInt(v)); return b; };
  const utf16be = s => { const b = new Uint8Array(s.length * 2), d = view(b); for (let i = 0; i < s.length; i++) d.setUint16(i * 2, s.charCodeAt(i)); return b; };
  const name16 = s => cat(u32be(s.length), utf16be(s));
  const indexOf = (hay, needle) => { outer: for (let i = 0; i <= hay.length - needle.length; i++) { for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer; return i; } return -1; };
  const adler32 = b => { let a = 1, c = 0; for (let i = 0; i < b.length;) { const end = Math.min(b.length, i + 3800); for (; i < end; i++) { a += b[i]; c += a; } a %= 65521; c %= 65521; } return ((c << 16) | a) >>> 0; };
  const deflate = async bytes => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const randomHex = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), v => v.toString(16).padStart(2, '0')).join('');
  const newKey = () => 'extrnlid' + randomHex(16).toUpperCase();

  /* ---------- 파일 ↔ 청크 ---------- */
  function readChunks(file) {
    const d = view(file), chunks = [];
    for (let o = 24; o < file.length;) {
      const type = latin(file, o, o + 8), len = Number(d.getBigUint64(o + 8));
      chunks.push({ type, data: file.slice(o + 16, o + 16 + len) }); o += 16 + len;
    }
    return chunks;
  }
  const chunkKey = c => latin(c.data, 8, 8 + Number(view(c.data).getBigUint64(0)));

  /* ---------- 그림 타일 ---------- */
  const TILE = 256, RAW = TILE * TILE * 5; // 알파 평면 + BGRA 평면
  function blockBytes(idx, z) { // BlockDataBeginChunk … BlockDataEndChunk
    const begin = cat(name16('BlockDataBeginChunk'), u32be(idx, RAW, TILE, TILE, 1));
    const le = new Uint8Array(4); view(le).setUint32(0, z.length, true);
    const body = cat(begin, u32be(z.length + 4), le, z, name16('BlockDataEndChunk'));
    return cat(u32be(body.length + 4), body);
  }
  async function bitmapChunk(key, canvas) {
    const w = canvas.width, h = canvas.height, cols = Math.ceil(w / TILE), rows = Math.ceil(h / TILE);
    const g = canvas.getContext('2d', { willReadFrequently: true }), blocks = [], sizes = [], sums = [];
    for (let idx = 0; idx < cols * rows; idx++) {
      const tx = (idx % cols) * TILE, ty = Math.floor(idx / cols) * TILE, tw = Math.min(TILE, w - tx), th = Math.min(TILE, h - ty);
      const px = g.getImageData(tx, ty, tw, th).data, raw = new Uint8Array(RAW);
      for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
        const s = (y * tw + x) * 4, a = px[s + 3]; if (!a) continue;
        const n = y * TILE + x, o = TILE * TILE + n * 4;
        raw[n] = a; raw[o] = px[s + 2]; raw[o + 1] = px[s + 1]; raw[o + 2] = px[s]; raw[o + 3] = 255;
      }
      const z = await deflate(raw), block = blockBytes(idx, z), le = new Uint8Array(4); view(le).setUint32(0, z.length, true);
      blocks.push(block); sizes.push(block.length); sums.push(adler32(cat(le, z)));
    }
    const n = sizes.length;
    const body = cat(...blocks, name16('BlockStatus'), u32be(12, n, 4, ...Array(n).fill(1)), name16('BlockCheckSum'), u32be(12, n, 4, ...sums));
    return { data: cat(u64be(40), ascii(key), u64be(body.length), body), sizes };
  }
  /* Offscreen.Attribute 의 크기(Parameter)와 타일별 데이터 크기(BlockSize)를 바꾼다 */
  function offscreenAttr(attr, w, h, sizes) {
    const cols = Math.ceil(w / TILE), rows = Math.ceil(h / TILE);
    const list = sizes || Array(cols * rows).fill(104); // 데이터가 없는 타일은 104
    const a = attr.slice(), p = indexOf(a, utf16be('Parameter')) + 18, d = view(a);
    d.setUint32(p, w); d.setUint32(p + 4, h); d.setUint32(p + 8, cols); d.setUint32(p + 12, rows);
    const sec = cat(name16('BlockSize'), u32be(12, list.length, 4, ...list));
    const out = cat(a.subarray(0, indexOf(a, name16('BlockSize'))), sec); view(out).setUint32(12, sec.length);
    return out;
  }

  /* ---------- 글자 속성: [u32 번호][u32 길이][내용] 의 나열 (little endian). AddAttributes 는 앞에 전체 길이 4바이트 ---------- */
  function parseRecords(bytes, from) {
    const d = view(bytes), list = [];
    let i = from;
    while (i + 8 <= bytes.length) { const id = d.getUint32(i, true), len = d.getUint32(i + 4, true); list.push([id, bytes.slice(i + 8, i + 8 + len)]); i += 8 + len; }
    if (i !== bytes.length) throw new Error('글자 속성 구조가 예상과 다릅니다');
    return list;
  }
  function buildRecords(list, prefixed) {
    const body = cat(...list.map(([id, data]) => { const h = new Uint8Array(8); view(h).setUint32(0, id, true); view(h).setUint32(4, data.length, true); return cat(h, data); }));
    if (!prefixed) return body;
    const n = new Uint8Array(4); view(n).setUint32(0, body.length, true); return cat(n, body);
  }
  function fontList(display, postscript) { // 속성 57: [개수][길이][표시 이름][길이][PostScript 이름]
    const a = enc.encode(display), b = ascii(postscript), h = v => { const x = new Uint8Array(2); view(x).setUint16(0, v, true); return x; };
    return cat(h(1), h(a.length), a, h(b.length), b);
  }
  function textAttributes(tpl, spec, cacheId) {
    const main = parseRecords(tpl.TextLayerAttributes, 0), add = parseRecords(tpl.TextLayerAddAttributesV01, 4), len = spec.text.length;
    const RUNS = [11, 26, 12, 13, 29, 65, 30, 18]; // 글자 구간 서식: [개수][시작][길이]…
    for (const list of [main, add]) for (const rec of list) {
      const [id, data] = rec, d = view(data), set = (off, v) => d.setUint32(off, v >>> 0, true), seti = (off, v) => d.setInt32(off, v, true);
      if (list === main && RUNS.includes(id)) set(8, len);
      if (id === 39) { set(0, len); set(4, 0); }                       // 커서 위치
      if (id === 31) rec[1] = enc.encode(spec.font[0]);
      if (id === 57) rec[1] = fontList(spec.font[0], spec.font[1]);
      if (id === 32) set(0, Math.round(spec.pt * 100));                  // 글자 크기(pt ×100)
      if (id === 34) spec.color.forEach((c, k) => set(k * 4, c * 0x01010101));
      const { left, top, width, height } = spec.box;
      if (id === 42) [left, top, left + width, top + height].forEach((v, k) => seti(k * 4, v));
      if (id === 63) { seti(0, width); seti(4, height); }
      if (id === 64) { const y0 = d.getInt32(4, true); [0, y0, width * 100, y0, width * 100, y0 + height * 100, 0, y0 + height * 100].forEach((v, k) => seti(k * 4, v)); }
      if (id === 50) set(0, cacheId);                                     // 미리 그려 둔 글자 그림(Offscreen 번호)
    }
    return [buildRecords(main, false), buildRecords(add, true)];
  }
  function effectInfo(base, width, color) { // 경계 효과(테두리): 두께(double)와 색
    const a = base.slice(), p = indexOf(a, utf16be('EffectEdge')) + 20, d = view(a);
    d.setUint32(p, 1); d.setFloat64(p + 4, width); color.forEach((c, k) => d.setUint32(p + 12 + k * 4, (c * 0x01010101) >>> 0));
    return a;
  }

  /* ---------- 만들기 ----------
     layers(아래 → 위): { type:'raster', name, canvas(전체 크기) }
       | { type:'text', name, text(줄바꿈은 \r\n), font:[표시 이름, PostScript], pt, color:[r,g,b], box:{left,top,width,height}, cache(캔버스 width+1 × height+13), edge:{width,color}|null } */
  async function build({ width: W, height: H, layers, preview }) {
    if (!window.CompressionStream) throw new Error('이 브라우저는 압축 기능을 지원하지 않습니다. 최신 Chrome·Edge를 쓰세요');
    const [SQL, file] = await Promise.all([loadSql(), loadTemplate()]);
    let chunks = readChunks(file);
    const db = new SQL.Database(chunks.find(c => c.type === 'CHNKSQLi').data);
    try {
      const all = (sql, ...p) => { const s = db.prepare(sql); s.bind(p); const out = []; while (s.step()) out.push(s.getAsObject()); s.free(); return out; };
      const one = (sql, ...p) => all(sql, ...p)[0];
      const run = (sql, ...p) => db.run(sql, p);
      const row = (t, id) => one(`select * from ${t} where MainId=?`, id);
      const insert = (t, r) => { const keys = Object.keys(r).filter(k => k !== '_PW_ID'); run(`insert into ${t} (${keys.join(',')}) values (${keys.map(() => '?').join(',')})`, ...keys.map(k => r[k])); };
      const update = (t, id, v) => run(`update ${t} set ${Object.keys(v).map(k => k + '=?').join(',')} where MainId=?`, ...Object.values(v), id);
      const next = t => { run('update ElemScheme set MaxIndex=MaxIndex+1 where TableName=?', t); return one('select MaxIndex v from ElemScheme where TableName=?', t).v; };
      const chunkOf = key => chunks.find(c => c.type === 'CHNKExta' && chunkKey(c) === key);
      const putChunk = (key, data) => {
        const c = chunkOf(key); if (c) { c.data = data; return; }
        chunks.splice(chunks.findIndex(x => x.type === 'CHNKSQLi'), 0, { type: 'CHNKExta', data });
        run('insert into ExternalChunk (ExternalID,Offset) values (?,?)', key, 0);
      };

      const RASTER = 3, TEXT = 5, PAPER = 4;
      const rasterTpl = row('Layer', RASTER), textTpl = row('Layer', TEXT);
      const textCacheTpl = (() => { const rec = parseRecords(textTpl.TextLayerAttributes, 0).find(r => r[0] === 50); return view(rec[1]).getUint32(0, true); })();

      /* 캔버스 크기: 레이어의 축소판(100·50·25·12.5·6.25%)까지 맞춘다 */
      run('update Canvas set CanvasWidth=?, CanvasHeight=?', W, H);
      run('update Project set DefaultPageWidth=?, DefaultPageHeight=?', W, H);
      run('update LayerThumbnail set ThumbnailCanvasWidth=?, ThumbnailCanvasHeight=?', W, H);
      const mipChain = mipmapId => { const out = []; for (let i = row('Mipmap', mipmapId).BaseMipmapInfo; i;) { const mi = row('MipmapInfo', i); out.push(mi); i = mi.NextIndex; } return out; };
      const mipSize = scale => [Math.max(1, Math.floor(W * scale / 100)), Math.max(1, Math.floor(H * scale / 100))];
      async function fillMips(mipmapId, canvas) {
        let prev = canvas;
        for (const mi of mipChain(mipmapId)) {
          const [w, h] = mipSize(mi.ThisScale), os = row('Offscreen', mi.Offscreen);
          if (!canvas) { update('Offscreen', mi.Offscreen, { Attribute: offscreenAttr(os.Attribute, w, h) }); continue; }
          let c = prev;
          if (c.width !== w || c.height !== h) { c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(prev, 0, 0, w, h); }
          const bm = await bitmapChunk(dec.decode(os.BlockData), c);
          putChunk(dec.decode(os.BlockData), bm.data);
          update('Offscreen', mi.Offscreen, { Attribute: offscreenAttr(os.Attribute, w, h, bm.sizes) });
          prev = c;
        }
      }
      await fillMips(row('Layer', PAPER).LayerRenderMipmap, null);

      /* 틀 레이어 복제: 축소판·썸네일(글자면 글자 그림까지) 항목을 새 번호로 */
      function cloneLayer(tpl, extraOffscreen) {
        const L = next('Layer'), MM = next('Mipmap'), TH = next('LayerThumbnail');
        const cloneOff = oldId => {
          const o = row('Offscreen', oldId), id = next('Offscreen'), key = newKey(), old = chunkOf(dec.decode(o.BlockData));
          insert('Offscreen', { ...o, MainId: id, LayerId: L, BlockData: enc.encode(key) });
          if (old) { const data = old.data.slice(); data.set(ascii(key), 8); putChunk(key, data); }
          return id;
        };
        const infos = mipChain(tpl.LayerRenderMipmap), ids = infos.map(() => next('MipmapInfo'));
        infos.forEach((mi, k) => insert('MipmapInfo', { ...mi, MainId: ids[k], LayerId: L, Offscreen: cloneOff(mi.Offscreen), NextIndex: ids[k + 1] || 0 }));
        insert('Mipmap', { ...row('Mipmap', tpl.LayerRenderMipmap), MainId: MM, LayerId: L, BaseMipmapInfo: ids[0] });
        const th = row('LayerThumbnail', tpl.LayerRenderThumbnail);
        insert('LayerThumbnail', { ...th, MainId: TH, LayerId: L, ThumbnailOffscreen: cloneOff(th.ThumbnailOffscreen) });
        const extra = extraOffscreen ? cloneOff(extraOffscreen) : 0;
        insert('Layer', { ...tpl, MainId: L, LayerSelect: 0, LayerNextIndex: 0, LayerUuid: crypto.randomUUID(), LayerRenderMipmap: MM, LayerRenderThumbnail: TH });
        return { L, MM, extra };
      }

      const order = [];
      for (const layer of layers) {
        if (layer.type === 'raster') {
          const { L, MM } = cloneLayer(rasterTpl);
          await fillMips(MM, layer.canvas);
          update('Layer', L, { LayerName: layer.name });
          order.push(L);
        } else {
          const { L, MM, extra } = cloneLayer(textTpl, textCacheTpl);
          await fillMips(MM, null);
          const cache = row('Offscreen', extra), bm = await bitmapChunk(dec.decode(cache.BlockData), layer.cache);
          putChunk(dec.decode(cache.BlockData), bm.data);
          update('Offscreen', extra, { Attribute: offscreenAttr(cache.Attribute, layer.cache.width, layer.cache.height, bm.sizes) });
          const [attrs, addAttrs] = textAttributes(textTpl, layer, extra);
          const values = { LayerName: layer.name, TextLayerString: enc.encode(layer.text), TextLayerAttributes: attrs, TextLayerAddAttributesV01: addAttrs };
          for (const k of Object.keys(textTpl)) if (/Effect/.test(k)) values[k] = layer.edge ? textTpl[k] : null;
          if (layer.edge) values.LayerEffectInfo = effectInfo(textTpl.LayerEffectInfo, layer.edge.width, layer.edge.color);
          update('Layer', L, values);
          order.push(L);
        }
      }

      /* 틀 레이어는 지우고, 용지 위에 만든 순서대로 잇는다 */
      for (const id of [RASTER, TEXT]) {
        const l = row('Layer', id);
        for (const o of all('select BlockData from Offscreen where LayerId=?', id)) {
          const key = dec.decode(o.BlockData), c = chunkOf(key);
          if (c) chunks = chunks.filter(x => x !== c);
          run('delete from ExternalChunk where ExternalID=?', key);
        }
        run('delete from Mipmap where MainId=?', l.LayerRenderMipmap);
        for (const t of ['MipmapInfo', 'Offscreen', 'LayerThumbnail']) run(`delete from ${t} where LayerId=?`, id);
        run('delete from Layer where MainId=?', id);
      }
      [PAPER, ...order].forEach((id, i, a) => update('Layer', id, { LayerNextIndex: a[i + 1] || 0 }));
      run('update Canvas set CanvasCurrentLayer=?', order[order.length - 1] || PAPER);
      if (preview) run('update CanvasPreview set ImageData=?, ImageWidth=?, ImageHeight=?', preview.data, preview.width, preview.height);

      /* 고유번호를 매번 새로 발급한다. 같은 번호면 클립스튜디오가 PC에 기억해 둔 옛 그림을 보여 준다 */
      for (const o of all('select _PW_ID id, BlockData from Offscreen')) {
        const old = dec.decode(o.BlockData), key = newKey(), c = chunkOf(old);
        run('update Offscreen set BlockData=? where _PW_ID=?', enc.encode(key), o.id);
        if (c) { c.data.set(ascii(key), 8); run('update ExternalChunk set ExternalID=? where ExternalID=?', key, old); }
      }
      for (const l of all('select MainId from Layer')) update('Layer', l.MainId, { LayerUuid: crypto.randomUUID() });
      chunks.find(c => c.type === 'CHNKHead').data.set(Uint8Array.from(randomHex(16).match(/../g), h => parseInt(h, 16)), 24);

      /* 청크 위치를 계산해 DB와 머리말에 적고 파일로 잇는다 */
      let at = 24;
      for (const c of chunks) {
        if (c.type === 'CHNKSQLi') break;
        if (c.type === 'CHNKExta') run('update ExternalChunk set Offset=? where ExternalID=?', at, chunkKey(c));
        at += 16 + c.data.length;
      }
      view(chunks.find(c => c.type === 'CHNKHead').data).setBigUint64(8, BigInt(at));
      chunks.find(c => c.type === 'CHNKSQLi').data = db.export();
      const parts = [file.slice(0, 24)];
      for (const c of chunks) parts.push(ascii(c.type), u64be(c.data.length), c.data);
      const out = cat(...parts); view(out).setBigUint64(8, BigInt(out.length));
      return new Blob([out], { type: 'application/octet-stream' });
    } finally { db.close(); }
  }
  return { build };
})();

/* ---------- 컷 → .clip ---------- */
/* 앱 글꼴 → 클립스튜디오에 있는 글꼴. 클립스튜디오는 Noto 가변 글꼴이 목록에 안 뜨는 PC가 있어 나눔 글꼴을 기본으로 한다 */
function clipFont(o) {
  const weight = +(ovFont(o).match(/^\s*(\d+)/)?.[1] || 500), key = o.font || 'sans';
  if (key === 'penscript') return { css: '"Nanum Pen Script"', weight: 400, font: ['나눔손글씨 펜', 'NanumPen'] };
  if (key === 'brush') return { css: '"Nanum Brush Script"', weight: 400, font: ['나눔손글씨 붓', 'NanumBrush'] };
  const serif = ['serif', 'nanummyeongjo', 'gowunbatang', 'hahmlet', 'songmyung'].includes(key);
  const [ko, ps, css] = serif ? ['나눔명조', 'NanumMyeongjo', '"Nanum Myeongjo", serif'] : ['나눔고딕', 'NanumGothic', '"Nanum Gothic", sans-serif'];
  const [dw, label, suffix] = weight >= 800 ? [800, 'ExtraBold', 'ExtraBold'] : weight >= 600 ? [700, 'Bold', 'Bold'] : [400, 'Regular', ''];
  return { css, weight: dw, font: [ko + ' ' + label, ps + suffix] };
}
function clipColor(value) {
  const c = document.createElement('canvas'); c.width = c.height = 1;
  const g = c.getContext('2d', { willReadFrequently: true }); g.fillStyle = '#111'; g.fillStyle = value || '#111'; g.fillRect(0, 0, 1, 1);
  return Array.from(g.getImageData(0, 0, 1, 1).data.slice(0, 3));
}
async function clipTextLayer(o, name) {
  if (!(o.text || '').trim()) return null;
  const probe = document.createElement('canvas').getContext('2d'), L = layoutOv(probe, o), f = clipFont(o), px = o.size;
  const css = `${f.weight} ${px}px ${f.css}`;
  await document.fonts.load(css, o.text).catch(() => {});
  probe.font = css;
  const lines = L.lines.map(s => s || ' '), pitch = px * 1.2;
  const width = Math.ceil(Math.max(...lines.map(s => probe.measureText(s).width)) + px * 0.3), height = Math.ceil(lines.length * pitch);
  const color = clipColor(o.color);
  const cache = document.createElement('canvas'); cache.width = width + 1; cache.height = height + 13;
  const g = cache.getContext('2d'); g.font = css; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = `rgb(${color})`;
  lines.forEach((s, i) => g.fillText(s, width / 2, pitch * (i + 0.5)));
  return {
    type: 'text', name: name + ' · ' + lines.join(' ').slice(0, 24), text: lines.join('\r\n'), font: f.font,
    pt: px * 72 / 300, // 캔버스 300dpi 기준
    color, cache,
    box: { left: Math.round(o.x * W - width / 2), top: Math.round(o.y * H - height / 2 + px * 0.04), width, height },
    edge: o.kind === 'caption' ? { width: Math.max(2, (+o.strokeW || 4) * 2.2) / 2, color: clipColor(o.stroke || '#000') } : null,
  };
}
async function exportCutClip(p) {
  await loadFontsNow();
  for (const id of [curAsset(p), ...(p.layers || []).map(l => l.assetId), ...p.overlays.map(o => o.shapeImg)].filter(Boolean)) if (assets.has(id)) await waitImg(id);
  const layers = [], blank = () => { const c = document.createElement('canvas'); c.width = W; c.height = H; return c; };
  const raster = (name, draw) => {
    const c = blank(), g = c.getContext('2d', { willReadFrequently: true }); draw(g);
    const px = g.getImageData(0, 0, W, H).data;
    for (let i = 3; i < px.length; i += 4) if (px[i]) { layers.push({ type: 'raster', name, canvas: c }); return; } // 빈 레이어는 넣지 않는다
  };
  raster('컷 그림', g => drawPanel(g, { ...p, layers: [], overlays: [] }, 0, { still: true, overlays: false }));
  (p.layers || []).forEach((l, i) => { if (l.vis) raster((l.ink ? '효과음 ' : '이미지 ') + (l.name || i + 1), g => drawLayer(g, l, 0, { still: true })); });
  let n = 0;
  for (const batch of bubbleBatches(p.overlays)) {
    n++;
    if (batch.length > 1) raster('연결 말풍선 ' + n, g => { const c = joinedBubbleShape(batch, 0, { all: true }); if (c) g.drawImage(c, 0, 0); });
    else {
      const o = batch[0], L = layoutOv(document.createElement('canvas').getContext('2d'), o), x = o.x * W, y = o.y * H;
      const tip = o.tail && ['speech', 'thought', 'shout'].includes(o.kind) && !(o.shapeImg && assets.has(o.shapeImg)) ? { x: o.tail.x * W - x, y: o.tail.y * H - y } : null;
      raster('말풍선 ' + n, g => { g.translate(x, y); drawShape(g, o, L, tip); });
    }
    for (let j = 0; j < batch.length; j++) {
      const t = await clipTextLayer(batch[j], '대사 ' + n + (batch.length > 1 ? '-' + (j + 1) : ''));
      if (t) layers.push(t);
    }
  }
  const full = await renderCutCanvas(p, { text: true }), preview = new Uint8Array(await (await canvasBlob(full, 'image/png')).arrayBuffer());
  return ClipExport.build({ width: W, height: H, layers, preview: { data: preview, width: W, height: H } });
}
