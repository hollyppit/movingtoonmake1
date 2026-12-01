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
      if (id === 44) set(0, Math.round((spec.dpi || 300) * 1000 / 72));  // 1pt 가 몇 px 인지(×1000). 틀 값은 300dpi 라서, 다른 해상도에서 글자를 고치면 크기가 변했다
      if (id === 34) spec.color.forEach((c, k) => set(k * 4, c * 0x01010101));
      const { left, top, width, height } = spec.box;
      if (id === 42) [left, top, left + width, top + height].forEach((v, k) => seti(k * 4, v));
      if (id === 63) { seti(0, width); seti(4, height); }
      if (id === 64) { const y0 = d.getInt32(4, true); [0, y0, width * 100, y0, width * 100, y0 + height * 100, 0, y0 + height * 100].forEach((v, k) => seti(k * 4, v)); }
      if (id === 50) set(0, cacheId);                                     // 미리 그려 둔 글자 그림(Offscreen 번호)
      if (id === 35) set(0, { left: 0, right: 1, center: 2 }[spec.align || 'center']); // 정렬(g.clip 분석). 세로쓰기에서는 위·아래·가운데
      if (spec.vertical) { // 세로쓰기(g.clip): 33 = 16, 원점이 상자의 오른쪽 위라서 틀과 글자 그림이 왼쪽(-)으로 뻗는다
        if (id === 33) set(0, 16);
        if (id === 64) [1 - width, 0, 1, 0, 1, height, 1 - width, height].forEach((v, k) => seti(k * 4, v * 100));
        if (id === 72) { seti(0, width - 1); seti(4, 0); }
      }
      if (spec.turn) { // 회전(f.clip 분석): 42번은 회전 전 상자(중심 = 보이는 중심) 그대로, 58 = (180+시계각)×10, 64 = 원점 기준으로 돌린 네 꼭짓점, 72 = 글자 그림 위치
        if (id === 58) set(0, Math.round((180 + spec.turn.deg) * 10));
        if (id === 64) spec.turn.quad.forEach((v, k) => seti(k * 4, Math.round(v * 100)));
        if (id === 72) { seti(0, -spec.turn.at.x); seti(4, -spec.turn.at.y); }
      }
    }
    return [buildRecords(main, false), buildRecords(add, true)];
  }
  /* 회전한 글자: 꼭짓점과 돌린 글자 그림을 만든다. y0 = 상자 위 여백(틀의 64번 값). 원점 기준 좌표 */
  function turnText(layer, y0) {
    const a = layer.rot * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), { width, height } = layer.box;
    const corners = [[0, y0], [width, y0], [width, y0 + height], [0, y0 + height]].map(([x, y]) => [x * c - y * s, x * s + y * c]);
    const xs = corners.map(p => p[0]), ys = corners.map(p => p[1]);
    const at = { x: Math.floor(Math.min(...xs)) - 4, y: Math.floor(Math.min(...ys)) - 4 };
    const cache = document.createElement('canvas'); cache.width = Math.ceil(Math.max(...xs)) - at.x + 5; cache.height = Math.ceil(Math.max(...ys)) - at.y + 5;
    const g = cache.getContext('2d'); g.translate(-at.x, -at.y); g.rotate(a); g.imageSmoothingQuality = 'high';
    g.drawImage(layer.cache, 0, y0); // 회전 전 글자 그림의 왼쪽 위는 (0, y0)
    return { deg: layer.rot, quad: corners.flat(), at, cache };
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

  /* 컷 테두리 벡터: 직선 다각형(점 88바이트). 테두리 선과 칸 밖을 가리는 마스크는 클립스튜디오가 이 점에서 직접 만든다 */
  function frameData(tpl, points, color, width) {
    const head = tpl.slice(0, 100), point = tpl.subarray(100, 188), hd = view(head), n = points.length, pad = Math.ceil(width / 2) + 2;
    const xs = points.map(p => p.x), ys = points.map(p => p.y);
    hd.setUint32(16, n);
    [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad].forEach((v, k) => hd.setInt32(24 + k * 4, Math.round(v)));
    color.forEach((c, k) => hd.setUint32(40 + k * 4, (c * 0x01010101) >>> 0));
    hd.setFloat64(88, width);
    return cat(head, ...points.map((p, i) => {
      const q = points[(i + 1) % n], b = point.slice(), d = view(b);
      d.setFloat64(0, p.x); d.setFloat64(8, p.y);
      [Math.min(p.x, q.x) - pad, Math.min(p.y, q.y) - pad, Math.max(p.x, q.x) + pad, Math.max(p.y, q.y) + pad].forEach((v, k) => d.setInt32(16 + k * 4, Math.round(v)));
      d.setFloat32(76, 0);
      return b;
    }));
  }

  /* ---------- 만들기 ----------
     layers(아래 → 위): { type:'raster', name, canvas(전체 크기) 또는 make() }
       | { type:'frame', name, points:[{x,y}], color:[r,g,b], width, children:[layers] }  (컷 테두리 폴더)
       | { type:'balloon', name, objects }
       | { type:'text', name, text(줄바꿈은 \r\n), font:[표시 이름, PostScript], pt, color:[r,g,b], box:{left,top,width,height}, cache(캔버스 width+1 × height+13), edge:{width,color}|null } */
  async function build({ width: W, height: H, layers, preview, dpi = 300 }) {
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
      const BALLOON = one('select MainId from Layer where VectorNormalType=1').MainId, FRAME = one('select MainId from Layer where VectorNormalType=3').MainId;
      const rasterTpl = row('Layer', RASTER), textTpl = row('Layer', TEXT), balloonTpl = row('Layer', BALLOON), frameTpl = row('Layer', FRAME);
      const cacheIdOf = layer => view(parseRecords(layer.TextLayerAttributes, 0).find(r => r[0] === 50)[1]).getUint32(0, true);
      const textCacheTpl = cacheIdOf(textTpl);
      const vectorOf = id => { const r = one('select * from VectorObjectList where LayerId=?', id); return { row: r, bytes: chunkOf(dec.decode(r.VectorData)).data.slice(56) }; };
      const balloonVector = vectorOf(BALLOON), frameVector = vectorOf(FRAME);
      run('update Canvas set CanvasResolution=?', dpi);
      run('update Project set DefaultPageResolution=?', dpi);
      const addVector = (tpl, layerId, data) => {
        const key = newKey(), V = next('VectorObjectList');
        putChunk(key, cat(u64be(40), ascii(key), u64be(data.length), data));
        insert('VectorObjectList', { ...tpl.row, MainId: V, LayerId: layerId, VectorData: enc.encode(key) });
        return V;
      };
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
      await fillMips(row('Layer', one('select CanvasRootFolder v from Canvas').v).LayerRenderMipmap, null); // 최상위 폴더: 빠뜨리면 틀 크기(1080×1920) 밖이 안 그려진다

      /* 틀 레이어 복제: 축소판·썸네일(글자면 글자 그림까지) 항목을 새 번호로 */
      function cloneLayer(tpl, extraOffscreen) {
        const L = next('Layer'), MM = next('Mipmap'), TH = next('LayerThumbnail');
        const cloneOff = oldId => {
          const o = row('Offscreen', oldId), id = next('Offscreen'), key = newKey(), old = chunkOf(dec.decode(o.BlockData));
          insert('Offscreen', { ...o, MainId: id, LayerId: L, BlockData: enc.encode(key) });
          if (old) { const data = old.data.slice(); data.set(ascii(key), 8); putChunk(key, data); }
          return id;
        };
        const cloneMip = (from, to) => {
          const infos = mipChain(from), ids = infos.map(() => next('MipmapInfo'));
          infos.forEach((mi, k) => insert('MipmapInfo', { ...mi, MainId: ids[k], LayerId: L, Offscreen: cloneOff(mi.Offscreen), NextIndex: ids[k + 1] || 0 }));
          insert('Mipmap', { ...row('Mipmap', from), MainId: to, LayerId: L, BaseMipmapInfo: ids[0] });
          return to;
        };
        const cloneThumb = (from, to) => { const th = row('LayerThumbnail', from); insert('LayerThumbnail', { ...th, MainId: to, LayerId: L, ThumbnailOffscreen: cloneOff(th.ThumbnailOffscreen) }); return to; };
        cloneMip(tpl.LayerRenderMipmap, MM);
        cloneThumb(tpl.LayerRenderThumbnail, TH);
        const values = { MainId: L, LayerSelect: 0, LayerNextIndex: 0, LayerUuid: crypto.randomUUID(), LayerRenderMipmap: MM, LayerRenderThumbnail: TH };
        const more = []; // 컷 테두리 폴더: 마스크와 테두리 선의 축소판도 복제
        for (const key of ['LayerLayerMaskMipmap', 'ComicFrameLineMipmap']) if (tpl[key]) { values[key] = cloneMip(tpl[key], next('Mipmap')); more.push(values[key]); }
        if (tpl.LayerLayerMaskThumbnail) values.LayerLayerMaskThumbnail = cloneThumb(tpl.LayerLayerMaskThumbnail, next('LayerThumbnail'));
        const extra = extraOffscreen ? cloneOff(extraOffscreen) : 0;
        insert('Layer', { ...tpl, ...values });
        return { L, MM, extra, more };
      }

      /* 레이어 목록을 아래 → 위 순서로 만든다. 컷 테두리는 안의 레이어를 먼저 만든 뒤 폴더에 잇는다 */
      async function addLayers(list) {
      const order = [];
      for (const layer of list) {
        if (layer.type === 'frame') {
          const { L, MM, more } = cloneLayer(frameTpl);
          for (const mm of [MM, ...more]) await fillMips(mm, null);
          const V = addVector(frameVector, L, frameData(frameVector.bytes, layer.points, layer.color, layer.width));
          const inside = await addLayers(layer.children);
          inside.forEach((id, i) => update('Layer', id, { LayerNextIndex: inside[i + 1] || 0 }));
          update('Layer', L, { LayerName: layer.name, VectorNormalBalloonIndex: V, LayerFirstChildIndex: inside[0] || 0 });
          order.push(L);
        } else if (layer.type === 'raster') {
          const { L, MM } = cloneLayer(rasterTpl);
          await fillMips(MM, layer.canvas || layer.make()); // 큰 페이지는 필요할 때 그려 메모리를 아낀다
          update('Layer', L, { LayerName: layer.name });
          order.push(L);
        } else if (layer.type === 'balloon') { // 미리 그린 그림 없이 클립스튜디오가 벡터에서 직접 그린다
          const { L, MM, extra } = cloneLayer(balloonTpl, cacheIdOf(balloonTpl));
          await fillMips(MM, null);
          const point50 = (bytes, from) => { const list = parseRecords(bytes, from); for (const r of list) if (r[0] === 50) view(r[1]).setUint32(0, extra, true); return buildRecords(list, from === 4); };
          const V = addVector(balloonVector, L, balloonData(balloonVector.bytes, layer.objects, dottedBrush));
          const values = { LayerName: layer.name, VectorNormalBalloonIndex: V, TextLayerAttributes: point50(balloonTpl.TextLayerAttributes, 0) };
          if (balloonTpl.TextLayerAddAttributesV01) values.TextLayerAddAttributesV01 = point50(balloonTpl.TextLayerAddAttributesV01, 4);
          update('Layer', L, values);
          order.push(L);
        } else {
          const { L, MM, extra } = cloneLayer(textTpl, textCacheTpl);
          await fillMips(MM, null);
          const turn = layer.rot ? turnText(layer, view(parseRecords(textTpl.TextLayerAttributes, 0).find(r => r[0] === 64)[1]).getInt32(4, true) / 100) : null;
          const picture = turn ? turn.cache : layer.cache;
          const cache = row('Offscreen', extra), bm = await bitmapChunk(dec.decode(cache.BlockData), picture);
          putChunk(dec.decode(cache.BlockData), bm.data);
          update('Offscreen', extra, { Attribute: offscreenAttr(cache.Attribute, picture.width, picture.height, bm.sizes) });
          const [attrs, addAttrs] = textAttributes(textTpl, { ...layer, turn, dpi }, extra);
          const values = { LayerName: layer.name, TextLayerString: enc.encode(layer.text), TextLayerAttributes: attrs, TextLayerAddAttributesV01: addAttrs };
          for (const k of Object.keys(textTpl)) if (/Effect/.test(k)) values[k] = layer.edge ? textTpl[k] : null;
          if (layer.edge) values.LayerEffectInfo = effectInfo(textTpl.LayerEffectInfo, layer.edge.width, layer.edge.color);
          update('Layer', L, values);
          order.push(L);
        }
      }
      return order;
      }
      const order = await addLayers(layers);

      /* 틀 레이어는 지우고, 용지 위에 만든 순서대로 잇는다 */
      for (const v of [balloonVector.row, frameVector.row]) {
        const key = dec.decode(v.VectorData), c = chunkOf(key);
        chunks = chunks.filter(x => x !== c);
        run('delete from ExternalChunk where ExternalID=?', key);
        run('delete from VectorObjectList where MainId=?', v.MainId);
      }
      for (const id of [RASTER, TEXT, BALLOON, FRAME]) {
        for (const o of all('select BlockData from Offscreen where LayerId=?', id)) {
          const key = dec.decode(o.BlockData), c = chunkOf(key);
          if (c) chunks = chunks.filter(x => x !== c);
          run('delete from ExternalChunk where ExternalID=?', key);
        }
        for (const t of ['Mipmap', 'MipmapInfo', 'Offscreen', 'LayerThumbnail']) run(`delete from ${t} where LayerId=?`, id);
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
/* 가운데 정렬 글자 레이어. 좌표·크기는 결과 캔버스(px) 기준 */
/* align: 'left' | 'center' | 'right' — cx 는 그 정렬의 기준선(왼쪽 끝·가운데·오른쪽 끝), cy 는 항상 가운데.
   vertical: lines 가 세로줄(오른쪽부터). 이때 align 은 위·가운데·아래이고 cx·cy 는 글 덩어리의 가운데 */
async function clipText({ name, lines, font: f, px, color, cx, cy, edge = null, dpi = 300, rot = 0, align = 'center', vertical = false }) {
  const css = `${f.weight} ${px}px ${f.css}`;
  await document.fonts.load(css, lines.join('')).catch(() => {});
  const probe = document.createElement('canvas').getContext('2d'); probe.font = css;
  const list = lines.map(s => s || ' '), pitch = px * (vertical ? 1.25 : 1.2), longest = Math.max(...list.map(s => [...s].length));
  const width = vertical ? Math.ceil(px + (list.length - 1) * pitch) + 1 : Math.ceil(Math.max(...list.map(s => probe.measureText(s).width)) + px * 0.3);
  const height = vertical ? Math.ceil(longest * px) + 1 : Math.ceil(list.length * pitch);
  const cache = document.createElement('canvas'); cache.width = width + 1; cache.height = height + (vertical ? 1 : 13);
  const g = cache.getContext('2d'); g.font = css; g.textAlign = vertical ? 'center' : align; g.textBaseline = 'middle'; g.fillStyle = `rgb(${color})`;
  if (vertical) list.forEach((s, i) => {
    const chars = [...s], free = height - 1 - chars.length * px, top = align === 'left' ? 0 : align === 'right' ? free : free / 2;
    chars.forEach((c, j) => g.fillText(c, width - 1 - px / 2 - i * pitch, top + px * (j + 0.5)));
  });
  else list.forEach((s, i) => g.fillText(s, align === 'left' ? 0 : align === 'right' ? width : width / 2, pitch * (i + 0.5)));
  if (!vertical && align !== 'center') { // 기준선에서 상자 가운데로 (돌린 글은 돌린 방향으로)
    const d = (align === 'left' ? 1 : -1) * width / 2, a = rot * Math.PI / 180;
    cx += Math.cos(a) * d; cy += Math.sin(a) * d;
  }
  return {
    type: 'text', name: name + ' · ' + list.join(' ').slice(0, 24), text: list.join('\r\n'), font: f.font,
    pt: px * 72 / dpi, color, cache, rot, align, vertical,
    box: { left: Math.round(cx - width / 2), top: Math.round(cy - height / 2), width, height }, edge,
  };
}
/* 말풍선 하나의 글자. tf = { x, y, s }: 컷 좌표 → 결과 좌표 */
async function clipTextLayer(o, name, tf = { x: 0, y: 0, s: 1 }, dpi = 300) {
  if (!(o.text || '').trim()) return null;
  const L = layoutOv(document.createElement('canvas').getContext('2d'), o);
  const down = o.size * 0.04, a = ovRad(o); // 앱은 글을 중심에서 살짝 아래에 그린다(회전하면 그 방향도 함께 돈다)
  return clipText({
    name, lines: L.lines, font: clipFont(o), px: o.size * tf.s, color: clipColor(o.color), dpi, rot: +o.rot || 0,
    cx: tf.x + (o.x * W - Math.sin(a) * down) * tf.s, cy: tf.y + (o.y * H + Math.cos(a) * down) * tf.s,
    edge: o.kind === 'caption' ? { width: Math.max(2, (+o.strokeW || 4) * 2.2) / 2 * tf.s, color: clipColor(o.stroke || '#000') } : null,
  });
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
  const turn = q => rotateAbout({ x: cx + q.x, y: cy + q.y }, cx, cy, ovRad(o)); // 회전한 말풍선은 점을 돌려서
  const place = segs => ({ ...style, segments: segs.map(s => { const a = turn(s.a), c = turn(s.c); return { x: a.x, y: a.y, cx: c.x, cy: c.y }; }) });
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
/* 말풍선 하나 → 편집 가능한 물체들 (못 옮기면 objects 가 null) */
function clipBalloonOf(o) {
  const L = layoutOv(document.createElement('canvas').getContext('2d'), o), x = o.x * W, y = o.y * H;
  const tip = o.tail && ROUNDK.includes(o.kind) && !(o.shapeImg && assets.has(o.shapeImg)) ? rotateAbout({ x: o.tail.x * W - x, y: o.tail.y * H - y }, 0, 0, -ovRad(o)) : null; // 회전 전 좌표
  return { o, L, x, y, tip, objects: o.kind === 'caption' ? null : clipBalloon(o, L, tip) };
}
/* 연결 말풍선: 몸통들과 사이를 잇는 다리를 한 말풍선 레이어에 넣으면 클립스튜디오가 겹친 테두리를 합쳐 준다.
   모양·다리 굵기는 joinedBubbleShape 와 같고, 선과 채움은 첫 말풍선을 따른다 */
function clipJoinedObjects(parts) {
  const first = parts[0].o, sw = +first.strokeW || 0;
  const style = { line: clipColor(sw > 0 ? first.stroke || '#111' : first.fill), fill: clipColor(first.fill), width: sw, dotted: false };
  const objects = parts.flatMap(p => p.objects.map(b => ({ ...b, ...style })));
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i - 1], q = parts[i], dx = q.x - p.x, dy = q.y - p.y, len = Math.hypot(dx, dy);
    if (len < 1) continue;
    const half = Math.max(4, Math.min(p.L.rx, p.L.ry, q.L.rx, q.L.ry) * 0.42) / 2, nx = -dy / len * half, ny = dx / len * half;
    const corners = [{ x: p.x + nx, y: p.y + ny }, { x: q.x + nx, y: q.y + ny }, { x: q.x - nx, y: q.y - ny }, { x: p.x - nx, y: p.y - ny }]; // 클립에서 합쳐지는 것을 확인한 순서(test-join)
    objects.push({ ...style, segments: straight(corners).map(g => ({ x: g.a.x, y: g.a.y, cx: g.c.x, cy: g.c.y })) });
  }
  return objects;
}
/* 컷의 말풍선들을 아래 → 위 레이어로. tf: 컷 좌표 → 결과 좌표, size: 결과 캔버스 크기 */
async function clipOverlayLayers(overlays, tf, size, dpi, label = '', count = { n: 0 }) {
  const layers = [];
  const raster = (name, draw) => layers.push({ type: 'raster', name, make: () => { const c = document.createElement('canvas'); c.width = size.width; c.height = size.height; const g = c.getContext('2d'); g.translate(tf.x, tf.y); g.scale(tf.s, tf.s); draw(g); return c; } });
  const balloon = (name, objects) => {
    const px = v => tf.x + v * tf.s, py = v => tf.y + v * tf.s;
    layers.push({ type: 'balloon', name, objects: objects.map(b => ({ ...b, width: b.width * tf.s, segments: b.segments.map(q => ({ x: px(q.x), y: py(q.y), cx: px(q.cx), cy: py(q.cy) })) })) });
  };
  for (const batch of bubbleBatches(overlays.filter(ovShown))) {
    const n = ++count.n; // 말풍선 번호는 컷 안에서 이어 붙인다
    if (batch.length > 1) {
      const parts = batch.map(clipBalloonOf);
      if (parts.every(p => p.objects)) balloon(label + '연결 말풍선 ' + n, clipJoinedObjects(parts));
      else raster(label + '연결 말풍선 ' + n, g => { const c = joinedBubbleShape(batch, 0, { all: true }); if (c) g.drawImage(c, 0, 0); }); // 플래시·반투명이 섞이면 그림으로
    } else {
      const { o, L, x, y, tip, objects } = clipBalloonOf(batch[0]);
      if (objects) {
        balloon(label + '말풍선 ' + n, objects);
        if (o.kind === 'narration' && (+o.strokeW || 0) > 0) raster(label + '내레이션 안쪽 선 ' + n, g => { // 이중 테두리의 안쪽 선은 그림으로
          g.translate(x, y); g.rotate(ovRad(o)); g.globalAlpha = 0.35; g.strokeStyle = o.stroke || '#111'; g.lineWidth = Math.max(1, o.strokeW * 0.6); g.strokeRect(-L.rx + 9, -L.ry + 9, L.rx * 2 - 18, L.ry * 2 - 18);
        });
      } else if (o.kind !== 'caption') raster(label + '말풍선 ' + n, g => { g.translate(x, y); g.rotate(ovRad(o)); drawShape(g, o, L, tip); });
    }
    for (let j = 0; j < batch.length; j++) {
      const t = await clipTextLayer(batch[j], label + '대사 ' + n + (batch.length > 1 ? '-' + (j + 1) : ''), tf, dpi);
      if (t) layers.push(t);
    }
  }
  return layers;
}
async function clipWaitCut(p) {
  for (const id of [curAsset(p), ...(p.layers || []).map(l => l.assetId), ...p.overlays.map(o => o.shapeImg)].filter(Boolean)) if (assets.has(id)) await waitImg(id);
}
/* 컷의 그림 레이어들. place(g): 결과 좌표에서 컷 좌표로 옮기는 변환(필요하면 잘라내기 포함) */
function clipArtLayers(p, size, place, label = '') {
  const raster = (name, draw) => ({ type: 'raster', name, make: () => { const c = document.createElement('canvas'); c.width = size.width; c.height = size.height; const g = c.getContext('2d'); place(g); draw(g); return c; } });
  return [
    raster(label + '컷 그림', g => drawPanel(g, { ...p, layers: [], overlays: [] }, 0, { still: true, overlays: false })),
    ...(p.layers || []).filter(l => l.vis).map((l, i) => raster(label + (l.draw ? '손그림 ' : l.ink ? '효과음 ' : '이미지 ') + (l.name || i + 1), g => drawLayer(g, l, 0, { still: true }))),
  ];
}
/* 컷의 이미지·말풍선·글자를 앱의 겹침 순서(아래 → 위)대로. 말풍선과 대사는 따로 된 레이어가 된다 */
async function clipCutStack(p, tf, size, place, dpi, label = '') {
  const [art, ...images] = clipArtLayers(p, size, place, label), shown = (p.layers || []).filter(l => l.vis), count = { n: 0 }, layers = [art];
  for (const run of stackRuns(p)) {
    if (run.layer) { const i = shown.indexOf(run.layer); if (i >= 0) layers.push(images[i]); }
    else layers.push(...await clipOverlayLayers(run.ovs, tf, size, dpi, label, count));
  }
  return layers;
}
async function clipPreview(canvas) {
  const k = Math.min(1, 1920 / Math.max(canvas.width, canvas.height)), c = document.createElement('canvas');
  c.width = Math.round(canvas.width * k); c.height = Math.round(canvas.height * k); c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
  return { data: new Uint8Array(await (await canvasBlob(c, 'image/png')).arrayBuffer()), width: c.width, height: c.height };
}
async function exportCutClip(p) {
  await loadFontsNow(); await clipWaitCut(p);
  const size = { width: W, height: H };
  const layers = await clipCutStack(p, { x: 0, y: 0, s: 1 }, size, () => {}, 300);
  return ClipExport.build({ ...size, layers, preview: await clipPreview(await renderCutCanvas(p, { text: true })) });
}

/* 인쇄 글상자의 줄 나눔과 놓을 자리 (drawTextItem 과 같은 계산) */
function printTextPlace(it, text, mode, font, px, x, y, w, h) {
  const align = it.align || 'center';
  if (mode === 'v') {
    const perCol = Math.max(1, Math.floor(h / (px * 1.08))), cols = [];
    text.split('\n').forEach(para => { const ch = [...para]; if (!ch.length) cols.push(' '); for (let i = 0; i < ch.length; i += perCol) cols.push(ch.slice(i, i + perCol).join('')); });
    const colW = px * 1.35, free = w - colW * cols.length, shift = free > 0 ? (align === 'left' ? 0 : align === 'right' ? free : free / 2) : 0;
    const bw = px + (cols.length - 1) * px * 1.25, bh = Math.max(...cols.map(c => [...c].length)) * px;
    return { vertical: true, align, lines: cols, cx: x + w - shift - (colW - px) / 2 - bw / 2, cy: align === 'left' ? y + bh / 2 : align === 'right' ? y + h - bh / 2 : y + h / 2 };
  }
  const probe = document.createElement('canvas').getContext('2d'); probe.font = `${font.weight} ${px}px ${font.css}`;
  const lay = mode === 'rot' ? h : w, lines = wrap(probe, text, Math.max(px, lay - px * 0.4));
  const along = align === 'left' ? px * 0.2 : align === 'right' ? lay - px * 0.2 : lay / 2; // 글줄 방향의 기준선
  return mode === 'rot' ? { rot: 90, align, lines, cx: x + w / 2, cy: y + along } : { align, lines, cx: x + along, cy: y + h / 2 };
}

/* ---- 인쇄 배치 → 페이지마다 .clip 한 개 (exportPrintPsd 와 같은 배치 계산). 테두리 있는 칸은 컷 테두리 폴더가 된다 ---- */
async function clipPrintPage(job, dpi) {
  const cfg = PR(), k = dpi / 25.4, [tw, th] = job.mm, M = cropMargin(), off = Math.round(M * k), pw = tw * k, ph = th * k;
  const size = { width: Math.round((tw + M * 2) * k), height: Math.round((th + M * 2) * k) };
  const full = () => { const c = document.createElement('canvas'); c.width = size.width; c.height = size.height; return c; };
  const raster = (name, draw, trim = true) => ({ type: 'raster', name, make: () => { const c = full(), g = c.getContext('2d'); g.translate(off, off); if (M && trim) { g.beginPath(); g.rect(0, 0, pw, ph); g.clip(); } draw(g); return c; } });
  const paper = raster('종이', g => { g.fillStyle = '#fff'; g.fillRect(-off, -off, size.width, size.height); g.fillStyle = job.kind === 'cover' ? cfg.cover.bg : cfg.bg; g.fillRect(-cropBleed() * k, -cropBleed() * k, pw + cropBleed() * k * 2, ph + cropBleed() * k * 2); }, false);
  const layers = [paper];
  let frame = 0;
  for (const it of job.items) {
    if (it.vis === false) continue;
    const f = itemFrac(it, job.kind), rx = f.x * pw, ry = f.y * ph, rw = f.w * pw, rh = f.h * ph, type = it.type || 'cut';
    const clipRect = g => { g.beginPath(); g.rect(rx, ry, rw, rh); g.clip(); };
    if (type === 'text') {
      const px = Math.max(1, (+it.size || 14) * 0.3528 * k), mode = it.mode || 'h', text = String(it.text || '');
      if (it.bg && +it.bgOp > 0) layers.push(raster('글상자 배경', g => drawTextItem(g, { ...it, text: '' }, rx, ry, rw, rh, k)));
      if (text.trim()) {
        const base = clipFont({ font: it.font || 'sans', kind: it.bold ? 'caption' : 'text' });
        const font = it.bold ? base : { ...base, weight: 400, font: [base.font[0].replace(/ \S+$/, ' Regular'), base.font[1].replace(/(ExtraBold|Bold)$/, '')] };
        await document.fonts.load(`${font.weight} ${px}px ${font.css}`, text).catch(() => {});
        layers.push(await clipText({ name: '글상자', font, px, color: clipColor(it.color), dpi, ...printTextPlace(it, text, mode, font, px, off + rx, off + ry, rw, rh) }));
      }
      continue;
    }
    const p = type === 'cut' ? cutOf(it) : null;
    if (type === 'cut' && !p) continue;
    if (p) await clipWaitCut(p); else if (assets.has(it.assetId)) await waitImg(it.assetId);
    const border = itemBorderSpec(it), xf = p || hasOv(it) ? cutXform(it, rx, ry, rw, rh) : null;
    const label = border ? '' : (p ? prCutName(it.cut) : '이미지') + ' ';
    /* 그림: 테두리 폴더 안에서는 마스크가 가려 주므로 칸으로 잘라내지 않는다 → 클립스튜디오에서 칸을 넓히면 더 보인다 */
    const place = g => { g.translate(off, off); if (M) { g.beginPath(); g.rect(0, 0, pw, ph); g.clip(); } if (!border) clipRect(g); g.translate(xf.ox, xf.oy); g.scale(xf.kc, xf.kc); };
    const asCut = p && !hasOv(it); // 인쇄에서 말풍선을 손대지 않은 칸은 컷의 겹침 순서를 그대로 쓴다
    const art = asCut
      ? await clipCutStack(p, { x: off + xf.ox, y: off + xf.oy, s: xf.kc }, size, place, dpi, label)
      : p ? clipArtLayers(p, size, place, label)
      : [raster(it.ink ? '효과음 · ' + (it.name || '') : label + '그림', g => drawItem(g, { ...it, borderOn: false, ov: null, xo: null }, rx, ry, rw, rh, k, () => null, job.kind))];
    /* 말풍선: 옮기지 않은 것은 칸 안(폴더 안), 옮기거나 키운 것은 칸 밖으로 나갈 수 있게 폴더 위에 */
    const inside = [], outside = [];
    if (!asCut && xf && (p || hasOv(it))) {
      const list = ovList(it), at = { x: off + xf.ox, y: off + xf.oy, s: xf.kc }, isMoved = o => ovMoved(it.ov?.[o.id]);
      if (list.some(o => o.bubbleGroup)) (list.some(isMoved) ? outside : inside).push(...await clipOverlayLayers(printBubbleList(list, it.ov), at, size, dpi, label));
      else {
        inside.push(...await clipOverlayLayers(printBubbleList(list.filter(o => !isMoved(o)), it.ov), at, size, dpi, label));
        outside.push(...await clipOverlayLayers(printBubbleList(list.filter(isMoved), it.ov), at, size, dpi, label + '옮긴 '));
      }
    }
    if (border) {
      layers.push({
        type: 'frame', name: (p ? prCutName(it.cut) : '이미지') + ' 칸 ' + (++frame), color: clipColor(border.color), width: border.w * k,
        points: [[rx, ry], [rx + rw, ry], [rx + rw, ry + rh], [rx, ry + rh]].map(([x, y]) => ({ x: off + x, y: off + y })),
        children: [...art, ...inside],
      });
    } else layers.push(...art, ...inside);
    layers.push(...outside);
  }
  if (job.kind === 'body' && cfg.pageNums) {
    const px = 3.4 * k;
    layers.push(await clipText({ name: '쪽 번호', lines: [String(cfg.pages.indexOf(job.page) + 1)], font: { css: '"Nanum Gothic", sans-serif', weight: 400, font: ['나눔고딕 Regular', 'NanumGothic'] }, px, color: clipColor(/^#0|^#1/i.test(cfg.bg) ? '#fff' : '#222'), cx: off + pw / 2, cy: off + ph - Math.max(2.6, cfg.margin * 0.38) * k - px * 0.35, dpi }));
  }
  if (M) layers.push(raster('재단선·도련', g => drawCropMarks(g, job.kind, k, tw, th, false), false));
  /* 파일 탐색기에 보일 미리보기: 인쇄 화면과 같은 그리기 */
  const cuts = new Map();
  for (const it of job.items) { const p = (it.type || 'cut') === 'cut' && cutOf(it); if (p && !cuts.has(p.id)) cuts.set(p.id, await renderCutCanvas(p, { text: true })); }
  const preview = full(), pg = preview.getContext('2d');
  pg.drawImage(paper.make(), 0, 0);
  pg.translate(off, off);
  drawTarget(pg, job.kind, k, id => cuts.get(id), { page: job.page });
  return ClipExport.build({ ...size, layers, dpi, preview: await clipPreview(preview) });
}
async function exportPrintClip() {
  const button = $('#prClip'), st = $('#prExSt'), cfg = PR(), dpi = +$('#prDpi').value || 300, range = $('#prRange').value;
  const jobs = [];
  if (range !== 'body' && cfg.cover.items.length) jobs.push({ kind: 'cover', items: cfg.cover.items, mm: targetMM('cover'), name: '표지' });
  if (range !== 'cover') cfg.pages.forEach((pg, i) => jobs.push({ kind: 'body', items: pg.panels, page: pg, mm: prPageMM(), name: '본문_' + String(i + 1).padStart(2, '0') }));
  if (!jobs.length) return toast('내보낼 내용이 없습니다');
  button.disabled = true; const files = [];
  try {
    await loadFontsNow();
    for (const job of jobs) {
      st.className = 'st'; st.textContent = job.name + ' CLIP 만드는 중… (페이지가 크면 오래 걸립니다)';
      files.push({ name: safeName(P.title) + '_' + job.name + '.clip', blob: await clipPrintPage(job, dpi) });
      await new Promise(r => setTimeout(r, 0));
    }
    download(await makeZip(files), safeName(P.title) + '_인쇄용_CLIP.zip'); st.className = 'st ok'; st.textContent = '✓ CLIP ' + files.length + '장 저장 (' + dpi + 'dpi)';
  } catch (e) { st.className = 'st err'; st.textContent = '실패: ' + e.message; }
  finally { button.disabled = false; }
}
