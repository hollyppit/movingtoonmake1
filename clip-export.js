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

  /* ---------- 말풍선 벡터: 물체 = 머리 100바이트 + 점(104바이트) × N. 점마다 다음 점까지의 2차 베지어 조절점 하나 (big endian)
     object = { segments: [{ x, y, cx, cy }], line: [r,g,b], fill: [r,g,b], width, dotted } — 점선은 브러시(BrushStyle)로 정해진다 ---------- */
  function balloonData(tpl, objects, dottedBrush) {
    const head = tpl.subarray(0, 100), point = tpl.subarray(100 + 104, 100 + 208), out = [];
    for (const o of objects) {
      const h = head.slice(), hd = view(h), n = o.segments.length, pts = [], pad = Math.ceil(o.width / 2) + 2;
      /* 점선: 점마다 "다음 동그라미까지 남은 거리(px)"를 적어야 간격이 고르다(e.clip 분석: 간격 = 굵기 × 4).
         한 바퀴가 간격의 정수배가 되도록 굵기를 살짝 맞춰, 시작점에서 간격이 어긋나지 않게 한다 */
      let width = o.width, gap = 0, run = 0, lengths = null;
      if (o.dotted) {
        lengths = o.segments.map((s, i) => {
          const e = o.segments[(i + 1) % n]; let len = 0, px = s.x, py = s.y;
          for (let k = 1; k <= 64; k++) { const t = k / 64, u = 1 - t, x = u * u * s.x + 2 * u * t * s.cx + t * t * e.x, y = u * u * s.y + 2 * u * t * s.cy + t * t * e.y; len += Math.hypot(x - px, y - py); px = x; py = y; }
          return len;
        });
        const total = lengths.reduce((a, v) => a + v, 0);
        gap = total / Math.max(1, Math.round(total / (width * 4))); width = gap / 4;
      }
      const box = [Infinity, Infinity, -Infinity, -Infinity];
      o.segments.forEach((s, i) => {
        const nx = o.segments[(i + 1) % n], p = point.slice(), d = view(p);
        const b = [Math.min(s.x, s.cx, nx.x) - pad, Math.min(s.y, s.cy, nx.y) - pad, Math.max(s.x, s.cx, nx.x) + pad, Math.max(s.y, s.cy, nx.y) + pad];
        d.setFloat64(0, s.x); d.setFloat64(8, s.y); b.forEach((v, k) => d.setInt32(16 + k * 4, Math.round(v)));
        d.setFloat64(88, s.cx); d.setFloat64(96, s.cy);
        if (o.dotted) { const left = (gap - run % gap) % gap; d.setFloat32(76, gap - left < 1e-6 ? 0 : left); run += lengths[i]; }
        box[0] = Math.min(box[0], b[0]); box[1] = Math.min(box[1], b[1]); box[2] = Math.max(box[2], b[2]); box[3] = Math.max(box[3], b[3]);
        pts.push(p);
      });
      hd.setUint32(16, n); box.forEach((v, k) => hd.setInt32(24 + k * 4, Math.round(v)));
      o.line.forEach((c, k) => hd.setUint32(40 + k * 4, (c * 0x01010101) >>> 0));
      o.fill.forEach((c, k) => hd.setUint32(52 + k * 4, (c * 0x01010101) >>> 0));
      hd.setFloat64(88, width);
      if (o.dotted) hd.setUint32(80, dottedBrush); // 머리의 브러시 번호
      out.push(h, ...pts);
    }
    return cat(...out);
  }

  /* ---------- 만들기 ----------
     layers(아래 → 위): { type:'raster', name, canvas(전체 크기) }
       | { type:'balloon', name, objects }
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
      const BALLOON = one('select MainId from Layer where VectorNormalBalloonIndex>0').MainId;
      const rasterTpl = row('Layer', RASTER), textTpl = row('Layer', TEXT), balloonTpl = row('Layer', BALLOON);
      const cacheIdOf = layer => view(parseRecords(layer.TextLayerAttributes, 0).find(r => r[0] === 50)[1]).getUint32(0, true);
      const textCacheTpl = cacheIdOf(textTpl);
      const vectorTpl = one('select * from VectorObjectList where LayerId=?', BALLOON);
      const vectorChunk = chunkOf(dec.decode(vectorTpl.VectorData)), vectorBytes = vectorChunk.data.slice(56);
      const dottedBrush = one('select MainId from BrushStyle where AutoIntervalType=0').MainId; // 점 간격을 직접 정한 브러시 = 점선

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
        } else if (layer.type === 'balloon') { // 미리 그린 그림 없이 클립스튜디오가 벡터에서 직접 그린다
          const { L, MM, extra } = cloneLayer(balloonTpl, cacheIdOf(balloonTpl));
          await fillMips(MM, null);
          const point50 = (bytes, from) => { const list = parseRecords(bytes, from); for (const r of list) if (r[0] === 50) view(r[1]).setUint32(0, extra, true); return buildRecords(list, from === 4); };
          const key = newKey(), data = balloonData(vectorBytes, layer.objects, dottedBrush), V = next('VectorObjectList');
          putChunk(key, cat(u64be(40), ascii(key), u64be(data.length), data));
          insert('VectorObjectList', { ...vectorTpl, MainId: V, LayerId: L, VectorData: enc.encode(key) });
          const values = { LayerName: layer.name, VectorNormalBalloonIndex: V, TextLayerAttributes: point50(balloonTpl.TextLayerAttributes, 0) };
          if (balloonTpl.TextLayerAddAttributesV01) values.TextLayerAddAttributesV01 = point50(balloonTpl.TextLayerAddAttributesV01, 4);
          update('Layer', L, values);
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
      chunks = chunks.filter(x => x !== chunkOf(dec.decode(vectorTpl.VectorData)));
      run('delete from ExternalChunk where ExternalID=?', dec.decode(vectorTpl.VectorData));
      run('delete from VectorObjectList where MainId=?', vectorTpl.MainId);
      for (const id of [RASTER, TEXT, BALLOON]) {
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
      for (const o of all('select MainId, VectorData from VectorObjectList')) {
        const old = dec.decode(o.VectorData), key = newKey(), c = chunkOf(old);
        run('update VectorObjectList set VectorData=? where MainId=?', enc.encode(key), o.MainId);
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
/* ---- 앱 말풍선 모양 → 편집 가능한 클립스튜디오 말풍선 (drawShape 와 같은 도형을 2차 베지어 점으로) ----
   조각 = { a(시작), c(조절점), b(끝) }. 좌표는 말풍선 중심 기준 */
const mid = (p, q) => ({ x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 });
const straight = pts => pts.map((a, i) => { const b = pts[(i + 1) % pts.length]; return { a, c: mid(a, b), b }; });
function ellipseSegments(rx, ry, n = 16) {
  const step = Math.PI * 2 / n, at = (t, k = 1) => ({ x: Math.cos(t) * rx * k, y: Math.sin(t) * ry * k });
  return Array.from({ length: n }, (_, i) => ({ a: at(i * step), c: at((i + 0.5) * step, 1 / Math.cos(step / 2)), b: at((i + 1) * step) }));
}
function roundRectSegments(rx, ry, r) {
  const x = -rx, y = -ry, X = rx, Y = ry, P = (px, py) => ({ x: px, y: py });
  const pts = [P(x + r, y), P(X - r, y), P(X, y + r), P(X, Y - r), P(X - r, Y), P(x + r, Y), P(x, Y - r), P(x, y + r)];
  const corners = { 1: P(X, y), 3: P(X, Y), 5: P(x, Y), 7: P(x, y) };
  return pts.map((a, i) => { const b = pts[(i + 1) % 8]; return { a, c: corners[i] || mid(a, b), b }; });
}
/* 생각 말풍선: 타원 + 둘레 원들의 바깥 윤곽을 각도별로 가장 먼 점으로 구한다 */
function thoughtSegments(L) {
  const base = Math.min(L.rx, L.ry);
  const circles = Array.from({ length: 12 }, (_, i) => { const a = i / 12 * Math.PI * 2 + 0.2; return { x: Math.cos(a) * L.rx * 0.8, y: Math.sin(a) * L.ry * 0.78, r: base * (0.34 + 0.06 * Math.sin(i * 2.3)) }; });
  return straight(Array.from({ length: 96 }, (_, i) => {
    const t = i / 96 * Math.PI * 2, dx = Math.cos(t), dy = Math.sin(t);
    let far = 1 / Math.hypot(dx / (L.rx * 0.9), dy / (L.ry * 0.88));
    for (const c of circles) { const along = dx * c.x + dy * c.y, disc = c.r * c.r - (c.x * c.x + c.y * c.y) + along * along; if (disc >= 0) far = Math.max(far, along + Math.sqrt(disc)); }
    return { x: dx * far, y: dy * far };
  }));
}
/* 꼬리를 윤곽선에 합친다: 꼬리 방향 ±spread 구간을 잘라내고 그 두 끝에서 뾰족한 끝으로 잇는다 */
function addTail(segs, L, tip, spread) {
  const quad = (s, t) => ({ x: (1 - t) * (1 - t) * s.a.x + 2 * (1 - t) * t * s.c.x + t * t * s.b.x, y: (1 - t) * (1 - t) * s.a.y + 2 * (1 - t) * t * s.c.y + t * t * s.b.y });
  const lerp = (p, q, t) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
  const part = (s, t0, t1) => { const a = quad(s, t0), b = quad(s, t1), c = lerp(lerp(s.a, s.c, t0), lerp(s.c, s.b, t0), t1); return { a, c, b }; };
  const wrapA = v => Math.atan2(Math.sin(v), Math.cos(v)), dir = Math.atan2(tip.y / L.ry, tip.x / L.rx);
  const find = want => { let best = null; segs.forEach((s, i) => { for (let k = 0; k < 40; k++) { const p = quad(s, k / 40), d = Math.abs(wrapA(Math.atan2(p.y / L.ry, p.x / L.rx) - want)); if (!best || d < best.d) best = { i, t: k / 40, d }; } }); return best; };
  const from = find(dir - spread), to = find(dir + spread), n = segs.length, out = [];
  // 윤곽은 각도가 커지는 방향: to(꼬리 뒤) → … → from(꼬리 앞) 만 남긴다
  if (to.i === from.i && to.t < from.t) out.push(part(segs[to.i], to.t, from.t));
  else {
    out.push(part(segs[to.i], to.t, 1));
    for (let i = (to.i + 1) % n; i !== from.i; i = (i + 1) % n) out.push(segs[i]);
    if (from.t > 0) out.push(part(segs[from.i], 0, from.t));
  }
  const A = out[out.length - 1].b, B = out[0].a, m = mid(A, tip);
  out.push({ a: A, c: { x: m.x + (B.x - A.x) * 0.18, y: m.y + (B.y - A.y) * 0.18 }, b: tip }, { a: tip, c: mid(tip, B), b: B });
  return out;
}
/* 편집 가능한 말풍선으로 옮길 수 있으면 물체 목록, 아니면(이미지 말풍선·집중 플래시·투명 채움) null → 이미지 레이어로 */
function clipBalloon(o, L, tip) {
  if (o.shapeImg && o.kind !== 'narration' && assets.has(o.shapeImg)) return null;
  if (o.kind === 'flash' || (o.fillA ?? 1) < 0.5) return null;
  const sw = +o.strokeW || 0, cx = o.x * W, cy = o.y * H;
  const dotted = o.kind === 'whisper' && sw > 0; // 속삭임: 점선 브러시. 점이 흐려 보이지 않게 조금 굵게
  const style = { line: clipColor(sw > 0 ? o.stroke || '#111' : o.fill), fill: clipColor(o.fill), width: dotted ? sw * 1.5 : sw, dotted };
  const place = segs => ({ ...style, segments: segs.map(s => ({ x: cx + s.a.x, y: cy + s.a.y, cx: cx + s.c.x, cy: cy + s.c.y })) });
  let segs, spread = 0.12;
  if (o.kind === 'speech' || o.kind === 'whisper') segs = ellipseSegments(L.rx, L.ry);
  else if (o.kind === 'narration') segs = roundRectSegments(L.rx, L.ry, 0.5);
  else if (BOXY.includes(o.kind)) segs = roundRectSegments(L.rx, L.ry, Math.min(L.rx * 2, L.ry * 2) * (o.kind === 'rrect' ? 0.32 : 0.04));
  else if (o.kind === 'wavy') segs = straight(Array.from({ length: 112 }, (_, i) => { const a = i / 112 * Math.PI * 2, r = 1 + 0.045 * Math.sin(a * 14); return { x: Math.cos(a) * L.rx * r, y: Math.sin(a) * L.ry * r }; }));
  else if (o.kind === 'shout') { const seed = hash(o.id); segs = straight(Array.from({ length: 22 }, (_, i) => { const a = i / 22 * Math.PI * 2, r = i % 2 ? 0.92 : 1.16 + rnd(seed + i) * 0.14; return { x: Math.cos(a) * L.rx * r, y: Math.sin(a) * L.ry * r }; })); spread = 0.08; }
  else if (o.kind === 'thought') segs = thoughtSegments(L);
  else return null;
  const objects = [];
  if (tip && o.kind !== 'narration' && o.kind !== 'thought') segs = addTail(segs, L, tip, spread * (+o.tailW || 1));
  objects.push(place(segs));
  if (tip && o.kind === 'thought') { // 생각 꼬리: 작은 원 3개
    const a = Math.atan2(tip.y / L.ry, tip.x / L.rx), ex = Math.cos(a) * L.rx, ey = Math.sin(a) * L.ry;
    for (const [k, r] of [[0.3, 0.42], [0.6, 0.3], [0.88, 0.2]]) objects.push(place(ellipseSegments(o.size * r, o.size * r, 8).map(s => { const move = p => ({ x: p.x + ex + (tip.x - ex) * k, y: p.y + ey + (tip.y - ey) * k }); return { a: move(s.a), c: move(s.c), b: move(s.b) }; })));
  }
  return objects;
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
      const tip = o.tail && ROUNDK.includes(o.kind) && !(o.shapeImg && assets.has(o.shapeImg)) ? { x: o.tail.x * W - x, y: o.tail.y * H - y } : null;
      const objects = o.kind === 'caption' ? null : clipBalloon(o, L, tip);
      if (objects) {
        layers.push({ type: 'balloon', name: '말풍선 ' + n, objects });
        if (o.kind === 'narration' && (+o.strokeW || 0) > 0) raster('내레이션 안쪽 선 ' + n, g => { // 이중 테두리의 안쪽 선은 그림으로
          g.translate(x, y); g.globalAlpha = 0.35; g.strokeStyle = o.stroke || '#111'; g.lineWidth = Math.max(1, o.strokeW * 0.6); g.strokeRect(-L.rx + 9, -L.ry + 9, L.rx * 2 - 18, L.ry * 2 - 18);
        });
      } else raster('말풍선 ' + n, g => { g.translate(x, y); drawShape(g, o, L, tip); });
    }
    for (let j = 0; j < batch.length; j++) {
      const t = await clipTextLayer(batch[j], '대사 ' + n + (batch.length > 1 ? '-' + (j + 1) : ''));
      if (t) layers.push(t);
    }
  }
  const full = await renderCutCanvas(p, { text: true }), preview = new Uint8Array(await (await canvasBlob(full, 'image/png')).arrayBuffer());
  return ClipExport.build({ width: W, height: H, layers, preview: { data: preview, width: W, height: H } });
}
