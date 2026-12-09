/* =========================================================
   대시보드 · 새 프로젝트 · 이 브라우저의 여러 프로젝트
   - 지금 여는 프로젝트는 예전처럼 IndexedDB kv/project 에 있다 (index.html 의 저장 흐름 그대로)
   - 다른 프로젝트는 kv/lp:<id> 에 통째로 보관하고, 목록은 kv/lp-index 에 둔다
   - 그림·음성 파일(assets)은 여러 프로젝트가 함께 쓰므로, 보관 중인 프로젝트가 쓰는 파일은 지우지 않는다(lpUsesAsset)
   - 기존 함수(save, flushLocal, migrate, defaultProject, renderAll, cloudOpen…)를 그대로 부른다
   ========================================================= */
const LP = { index: [], shared: new Set(), ready: false, sig: '', touchT: 0, thumbSig: '', thumb: '' };
const LP_INDEX = 'lp-index', lpKey = id => 'lp:' + id;

/* 진행 상황: 실제 데이터로만 센다 */
function projectStats(pr) {
  const panels = pr.panels || [], lines = panels.flatMap(p => p.overlays || []).filter(o => String(o.text || '').trim() && o.kind !== 'caption');
  return {
    cuts: panels.length,
    img: panels.filter(p => p.versions?.[p.cur]?.assetId).length,
    lines: lines.length, voiced: lines.filter(o => o.voice).length,
    clips: panels.filter(p => p.useVideo && p.clips?.[p.clipCur]).length,
    dur: +panels.reduce((a, p) => a + clamp(+p.dur || 4, DUR_MIN, DUR_MAX), 0).toFixed(1),
  };
}
/* 어떤 프로젝트가 쓰는 파일 id (referencedIds 는 지금 프로젝트 P 를 보므로 잠깐 바꿔 끼운다) */
function projectAssetIds(pr) { const keep = P; P = pr; try { return [...referencedIds()]; } finally { P = keep; } }
const lpEntry = id => LP.index.find(e => e.id === id);
function lpRebuildShared() { LP.shared = new Set(LP.index.filter(e => e.id !== P.localId).flatMap(e => e.assets || [])); }
function lpUsesAsset(id) { return LP.ready && LP.shared.has(id); }
function lpSaveIndex() { return DB.put('kv', LP_INDEX, LP.index).catch(() => toast('프로젝트 목록을 저장하지 못했습니다')); }
function lpMeta(pr) { return { title: pr.title || '새 무빙툰', aspect: pr.aspect || '9:16', size: canvasDimensions(pr), stats: projectStats(pr), cloudId: pr.cloudId || null }; }

async function lpLoad() {
  try { LP.index = (await DB.get('kv', LP_INDEX)) || []; } catch (e) { LP.index = []; }
  if (!P.localId) { // 예전부터 있던 프로젝트도 목록에 올린다 (데이터는 그대로)
    P.localId = uid();
    if (HIST.owner === P && HIST.stack.length) HIST.stack[HIST.idx] = projJSON(); // 번호 붙이기는 되돌리기 단계가 아니다: 기록의 출발점을 바꾼다
    flushLocal();
  }
  if (!lpEntry(P.localId)) LP.index.unshift({ id: P.localId, created: Date.now(), updated: Date.now(), ...lpMeta(P) });
  LP.sig = hash(projJSON()).toString(36);
  LP.ready = true; lpRebuildShared(); await lpSaveIndex();
}
/* flushLocal 이 부른다: 내용이 바뀌었을 때만 마지막 수정 시각을 올린다 */
function lpTouch(json) {
  if (!LP.ready || !P.localId) return;
  const sig = hash(json).toString(36); if (sig === LP.sig) return;
  LP.sig = sig; clearTimeout(LP.touchT);
  LP.touchT = setTimeout(() => {
    let e = lpEntry(P.localId); if (!e) { e = { id: P.localId, created: Date.now() }; LP.index.unshift(e); }
    Object.assign(e, lpMeta(P), { updated: Date.now() }); lpSaveIndex(); if (dashOpen()) renderDash();
    renderStepBar(); renderGuide();
  }, 800);
}
async function lpThumbOfActive() {
  const p = P.panels.find(x => curAsset(x)); if (!p) return '';
  const sig = cutSig(p); if (sig === LP.thumbSig) return LP.thumb;
  try { await waitImg(curAsset(p)); const c = await renderCutCanvas(p, { text: true, maxSide: 260 }); LP.thumb = c.toDataURL('image/jpeg', 0.72); LP.thumbSig = sig; } catch (e) { /* 미리보기 없이 */ }
  return LP.thumb;
}
/* 지금 프로젝트를 보관함에 넣는다 (다른 프로젝트로 바꾸기 직전) */
async function lpStashActive() {
  if (!localReady) return;
  flushLocal();
  const json = projJSON(), e = lpEntry(P.localId) || { id: P.localId, created: Date.now(), updated: Date.now() };
  if (!lpEntry(P.localId)) LP.index.unshift(e);
  await DB.put('kv', lpKey(P.localId), json);
  Object.assign(e, lpMeta(P), { assets: projectAssetIds(P), thumb: await lpThumbOfActive() });
  await lpSaveIndex();
}
/* 작업 중이면 프로젝트를 바꾸지 않는다 (진행 중인 결과가 다른 프로젝트에 들어가지 않게) */
function lpBusyReason() {
  if (exporting) return '영상을 내보내는 중입니다';
  if (bulkImg) return '여러 컷 그림을 만드는 중입니다';
  if (typeof WIZ !== 'undefined' && WIZ.stage === 'running') return '자동 편집이 진행 중입니다';
  if (P.panels.some(p => p._busy || p._ebusy || p._lyBusy || p.job?.status === 'submitting')) return '그림·영상을 만드는 중입니다';
  if (P.panels.some(p => p.overlays.some(o => o._abort || o._bubBusy))) return '음성·말풍선을 만드는 중입니다';
  return '';
}
/* 새 프로젝트를 지금 프로젝트로 띄운다 */
function lpActivate(pr) {
  stop(); if (typeof closeInlineEdit === 'function') closeInlineEdit();
  if (selBase) setBase(false, true);
  P = pr; sel = P.panels[0].id; selOv = null; selLayer = null; prSel = null; prPage = 0; thumbSig = '';
  scrubT = panelDur(P.panels[0]); LP.thumbSig = ''; LP.thumb = '';
  if (view === 'print') setView('make');
  LP.sig = hash(projJSON()).toString(36); // 열기만 해서는 수정 시각이 바뀌지 않게
  save(); flushLocal(); renderAll(); updateCost(); lpRebuildShared(); renderStepBar(); renderGuide();
  if (P.panels.some(p => p.job?.status === 'processing')) ensurePolling();
}
function lpAdd(pr) { // 목록에 새 항목
  const e = { id: pr.localId, created: Date.now(), updated: Date.now(), ...lpMeta(pr) };
  LP.index = LP.index.filter(x => x.id !== e.id); LP.index.unshift(e); return e;
}
async function lpCreate({ title, aspect, size }) {
  const busy = lpBusyReason(); if (busy) return toast(busy + '. 끝난 뒤 새로 만들어 주세요', 4000), false;
  await lpStashActive();
  const pr = defaultProject(); pr.title = title || '새 무빙툰'; pr.localId = uid();
  if (aspect === 'custom') { pr.aspect = 'custom'; pr.canvasSize = size; } else pr.aspect = aspect || '9:16';
  lpAdd(pr); lpActivate(pr); await lpSaveIndex();
  return true;
}
async function lpOpen(id) {
  if (id === P.localId) return closeDash(), true;
  const busy = lpBusyReason(); if (busy) return toast(busy + '. 끝난 뒤 바꿔 주세요', 4000), false;
  const json = await DB.get('kv', lpKey(id));
  if (!json) { toast('이 프로젝트의 저장본을 찾지 못했습니다'); return false; }
  let pr; try { pr = migrate(JSON.parse(json)); } catch (e) { toast('불러오기 실패: ' + e.message, 4000); return false; }
  await lpStashActive();
  pr.localId = id;
  lpActivate(pr);
  await DB.del('kv', lpKey(id)); // 이제 kv/project 가 이 프로젝트의 저장 자리
  const e = lpEntry(id); if (e) { e.assets = []; e.updated = e.updated || Date.now(); }
  lpRebuildShared(); await lpSaveIndex();
  return true;
}
/* 백업 파일·클라우드에서 가져온 프로젝트를 새 항목으로 (지금 프로젝트는 보관) */
async function lpAdopt(pr, { reuseCloud = true } = {}) {
  await lpStashActive();
  const same = pr.cloudId && LP.index.find(e => e.id !== P.localId && e.cloudId === pr.cloudId);
  if (same && reuseCloud) { // 같은 클라우드 프로젝트를 다시 받으면 그 자리를 새것으로 바꾼다
    pr.localId = same.id; await DB.del('kv', lpKey(same.id));
  } else {
    if (same) delete pr.cloudId; // 백업 파일이 이미 있는 클라우드 프로젝트와 같으면, 서로 덮어쓰지 않도록 연결을 끊는다
    pr.localId = uid();
  }
  lpAdd(pr); lpActivate(pr); await lpSaveIndex();
}
async function lpDelete(id) {
  const e = lpEntry(id); if (!e || id === P.localId) return;
  if (!confirm('‘' + (e.title || '새 무빙툰') + '’ 을(를) 이 브라우저에서 지울까요? 되돌릴 수 없습니다.' + (e.cloudId ? '\n(클라우드에 저장된 것은 그대로 남습니다)' : '\n먼저 백업 파일로 저장해 두는 것을 권합니다.'))) return;
  await DB.del('kv', lpKey(id));
  const ids = e.assets || [];
  LP.index = LP.index.filter(x => x.id !== id); lpRebuildShared(); await lpSaveIndex();
  ids.forEach(dropAssetIfUnused); // 다른 프로젝트가 쓰지 않는 파일만 지워진다
  renderDash(); toast('지웠습니다');
}
async function lpRename(id, title) {
  title = String(title || '').trim(); if (!title) return;
  if (id === P.localId) { P.title = title; $('#title').value = title; save(); }
  else { const json = await DB.get('kv', lpKey(id)); if (json) { const pr = JSON.parse(json); pr.title = title; await DB.put('kv', lpKey(id), JSON.stringify(pr)); } }
  const e = lpEntry(id); if (e) { e.title = title; await lpSaveIndex(); }
  renderDash();
}
async function lpBackup(id) { // 보관 중인 프로젝트도 백업 파일로
  if (id === P.localId) return exportBackup();
  const json = await DB.get('kv', lpKey(id)); if (!json) return toast('저장본을 찾지 못했습니다');
  const pr = JSON.parse(json), out = { app: 'mantra-movingtoon-studio', v: 1, project: pr, assets: {} };
  toast('백업 파일을 만드는 중…');
  for (const aid of projectAssetIds(migrate(JSON.parse(json)))) { const a = assets.get(aid); if (a) out.assets[aid] = await blobToDataURL(a.blob); }
  download(new Blob([JSON.stringify(out)], { type: 'application/json' }), `${safeName(pr.title || '새 무빙툰')}.mmstudio.json`);
}

/* ---------------- 화면 ---------------- */
const dashEl = () => document.getElementById('dash');
const dashOpen = () => !!dashEl() && !dashEl().hidden;
const ago = t => {
  if (!t) return '';
  const s = (Date.now() - t) / 1000;
  if (s < 60) return '방금'; if (s < 3600) return Math.floor(s / 60) + '분 전'; if (s < 86400) return Math.floor(s / 3600) + '시간 전';
  if (s < 86400 * 7) return Math.floor(s / 86400) + '일 전';
  return new Date(t).toLocaleDateString('ko-KR', { year: 'numeric', month: 'numeric', day: 'numeric' });
};
const dashMmss = s => Math.floor(s / 60) + ':' + String(Math.round(s % 60)).padStart(2, '0');
function progressHTML(st) {
  if (!st) return '';
  const bar = (label, n, of) => `<div class="dp"><span>${label}</span><b>${of ? n + '/' + of : '—'}</b><i><u style="width:${of ? Math.round(n / of * 100) : 0}%"></u></i></div>`;
  return `<div class="dprog">${bar('그림', st.img, st.cuts)}${bar('음성', st.voiced, st.lines)}${bar('영상', st.clips, st.cuts)}</div>`;
}
const ASPECT_NAME = { '9:16': '세로 9:16', '16:9': '가로 16:9', '1:1': '정사각 1:1', custom: '직접 지정' };
function cardHTML(e, cur) {
  const st = cur ? projectStats(P) : e.stats, size = cur ? canvasDimensions(P) : e.size;
  return `<article class="dcard${cur ? ' cur' : ''}" data-id="${esc(e.id)}">
    <div class="dthumb">${(cur ? LP.thumb : e.thumb) ? `<img src="${esc(cur ? LP.thumb : e.thumb)}" alt="">` : '<span>그림 없음</span>'}${cur ? '<em>지금 작업 중</em>' : ''}</div>
    <div class="dbody">
      <h4 title="${esc(e.title)}">${esc(cur ? P.title || '새 무빙툰' : e.title || '새 무빙툰')}</h4>
      <p class="dmeta">${esc(ASPECT_NAME[cur ? P.aspect : e.aspect] || '')}${size ? ' · ' + size[0] + '×' + size[1] : ''} · 컷 ${st ? st.cuts : 0}개 · ${dashMmss(st ? st.dur : 0)}${e.cloudId || (cur && P.cloudId) ? ' · ☁' : ''}</p>
      ${progressHTML(st)}
      <p class="dmeta">수정 ${esc(ago(e.updated))}</p>
      <div class="drow"><button type="button" class="db primary" data-a="open">${cur ? '이어서 작업하기' : '열기'}</button>
        <button type="button" class="db" data-a="rename" title="이름 바꾸기">이름</button>
        <button type="button" class="db" data-a="backup" title="백업 파일로 저장">백업</button>
        ${cur ? '' : '<button type="button" class="db danger" data-a="del" title="이 브라우저에서 지우기">삭제</button>'}</div>
    </div></article>`;
}
let dashCloud = { at: 0, list: null, err: '' };
async function loadDashCloud(force) {
  if (!isServer()) { dashCloud = { at: 0, list: null, err: '' }; return; }
  if (!force && dashCloud.list && Date.now() - dashCloud.at < 60000) return;
  try { const d = await srv('/api/projects'); dashCloud = { at: Date.now(), list: d.projects || [], err: '' }; }
  catch (e) { dashCloud = { at: Date.now(), list: null, err: e.message }; }
}
function renderDash() {
  const el = dashEl(); if (!el || el.hidden) return;
  const cur = lpEntry(P.localId) || { id: P.localId, title: P.title };
  const others = LP.index.filter(e => e.id !== P.localId).sort((a, b) => (b.updated || 0) - (a.updated || 0));
  $('#dashLocal').innerHTML = cardHTML(cur, true) + others.map(e => cardHTML(e, false)).join('');
  $('#dashLocalNote').textContent = '이 브라우저에 저장된 프로젝트 ' + (others.length + 1) + '개' + (isServer() ? '' : ' · 다른 기기로 옮기려면 백업 파일을 쓰세요');
  const cloud = $('#dashCloud'), box = $('#dashCloudSec');
  box.hidden = !isServer();
  if (isServer()) {
    if (dashCloud.err) cloud.innerHTML = '<p class="dnote">클라우드 목록을 불러오지 못했습니다: ' + esc(dashCloud.err) + '</p>';
    else if (!dashCloud.list) cloud.innerHTML = '<p class="dnote">불러오는 중…</p>';
    else if (!dashCloud.list.length) cloud.innerHTML = '<p class="dnote">클라우드에 저장된 프로젝트가 없습니다. 작업 화면에서 Ctrl+S 또는 파일 메뉴로 저장할 수 있습니다.</p>';
    else cloud.innerHTML = dashCloud.list.map(pr => `<article class="dcard slim" data-cloud="${esc(pr.id)}">
      <div class="dthumb">${pr.thumb ? `<img src="${esc(pr.thumb)}" alt="">` : '<span>그림 없음</span>'}${pr.id === P.cloudId ? '<em>지금 작업 중</em>' : ''}</div>
      <div class="dbody"><h4 title="${esc(pr.title || '')}">${esc(pr.title || '(제목 없음)')}</h4><p class="dmeta">수정 ${esc(ago(Date.parse(pr.updated_at)))}</p>
      <div class="drow"><button type="button" class="db primary" data-a="cloudOpen">${pr.id === P.cloudId ? '저장본 다시 받기' : '불러오기'}</button></div></div></article>`).join('');
  }
  renderDashAuth();
}
function renderDashAuth() {
  const box = $('#dashAuth'); if (!box) return;
  if (!isServer()) { box.innerHTML = '<span class="dnote">이 브라우저에 저장</span>'; return; }
  if (typeof sbClient === 'undefined' || !sbClient) { box.innerHTML = ''; return; }
  if (authInfo) {
    const m = authInfo.user_metadata || {};
    box.innerHTML = `<span class="dwho">${m.avatar_url ? `<img src="${esc(m.avatar_url)}" alt="" referrerpolicy="no-referrer">` : ''}${esc(m.full_name || authInfo.email || '')}</span><button type="button" class="db" id="dashLogout">로그아웃</button>`;
    $('#dashLogout').onclick = () => sbClient.auth.signOut();
  } else {
    box.innerHTML = '<button type="button" class="db" id="dashLogin"><b>G</b> Google로 로그인</button>';
    $('#dashLogin').onclick = () => sbClient.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname } });
  }
}
async function openDash() {
  const el = dashEl(); if (!el) return;
  stop(); if (typeof closeInlineEdit === 'function') closeInlineEdit();
  el.hidden = false; document.body.classList.add('dash-on');
  $('.app').inert = true; $('#printApp').inert = true; $('header.bar').inert = true; if ($('#stepBar')) $('#stepBar').inert = true;
  renderDash(); el.focus({ preventScroll: true });
  const e = lpEntry(P.localId); if (e) { Object.assign(e, lpMeta(P)); }
  lpThumbOfActive().then(t => { if (e && t) { e.thumb = t; lpSaveIndex(); } renderDash(); });
  loadDashCloud(false).then(renderDash);
}
function closeDash() {
  const el = dashEl(); if (!el) return;
  el.hidden = true; document.body.classList.remove('dash-on');
  $('.app').inert = false; $('#printApp').inert = false; $('header.bar').inert = false; if ($('#stepBar')) $('#stepBar').inert = false; renderStepBar();
  if (view === 'make') { fitStage(); requestDraw(); } else renderPrint();
}

/* 새 프로젝트 만들기 */
const NEW_TYPES = [
  { k: '9:16', name: '세로형 무빙툰', sub: '9:16 · 1080×1920 · 쇼츠·릴스·웹툰' },
  { k: '16:9', name: '가로형 영상툰', sub: '16:9 · 1920×1080 · 유튜브' },
  { k: '1:1', name: '정사각형 콘텐츠', sub: '1:1 · 1080×1080 · 인스타그램 피드' },
  { k: 'custom', name: '사용자 지정', sub: '가로·세로를 직접 입력' },
];
function openNewProject() {
  document.querySelectorAll('#dlgNew').forEach(x => x.remove());
  const d = document.createElement('dialog'); d.id = 'dlgNew'; d.className = 'dnew';
  d.innerHTML = `<form method="dialog"><div class="dlg-h"><h3>새 무빙툰 만들기</h3></div><div class="dlg-b">
    <label class="dfield"><span>작품명</span><input id="newTitle" maxlength="200" placeholder="예: 무주태권퀘스트 1화" required></label>
    <fieldset class="dtypes"><legend>제작 유형 · 화면 비율</legend>${NEW_TYPES.map((t, i) => `<label class="dtype"><input type="radio" name="newType" value="${t.k}"${i ? '' : ' checked'}><span class="dshape s${t.k.replace(':', '')}"></span><b>${t.name}</b><small>${t.sub}</small></label>`).join('')}</fieldset>
    <div class="dcustom" id="newCustom" hidden><label class="dfield"><span>가로(px)</span><input type="number" id="newW" min="64" max="8192" value="1080"></label><label class="dfield"><span>세로(px)</span><input type="number" id="newH" min="64" max="8192" value="1920"></label></div>
    <p class="dnote">비율은 나중에 작업 화면 위쪽에서 바꿀 수 있습니다. 지금 작업 중인 프로젝트는 이 브라우저에 그대로 보관됩니다.</p>
    <p class="dnote err" id="newErr" role="alert"></p></div>
    <div class="dlg-f"><button type="button" class="b ghost sm" id="newCancel">취소</button><button type="submit" class="b sm" id="newGo">만들기</button></div></form>`;
  document.body.append(d);
  const custom = () => { $('#newCustom', d).hidden = d.querySelector('[name=newType]:checked').value !== 'custom'; };
  d.querySelectorAll('[name=newType]').forEach(r => (r.onchange = custom));
  $('#newCancel', d).onclick = () => d.close();
  $('form', d).onsubmit = async ev => {
    ev.preventDefault();
    const title = $('#newTitle', d).value.trim(), aspect = d.querySelector('[name=newType]:checked').value, w = +$('#newW', d).value, h = +$('#newH', d).value;
    if (!title) { $('#newErr', d).textContent = '작품명을 입력해 주세요'; $('#newTitle', d).focus(); return; }
    if (aspect === 'custom' && (![w, h].every(v => Number.isInteger(v) && v >= 64 && v <= 8192) || w * h > 32000000)) { $('#newErr', d).textContent = '가로·세로는 64~8192px, 전체 3,200만 픽셀까지입니다'; return; }
    $('#newGo', d).disabled = true;
    const ok = await lpCreate({ title, aspect, size: [w, h] });
    $('#newGo', d).disabled = false;
    if (ok) { d.close(); closeDash(); toast('‘' + title + '’ 을(를) 만들었습니다'); }
  };
  d.addEventListener('close', () => d.remove());
  d.showModal(); $('#newTitle', d).focus();
}

function buildDash() {
  const el = document.createElement('div'); el.id = 'dash'; el.tabIndex = -1; el.hidden = true;
  el.setAttribute('role', 'region'); el.setAttribute('aria-label', '프로젝트 대시보드');
  el.innerHTML = `<header class="dhead"><div class="dlogo">MANTRA <b>MOVINGTOON STUDIO</b></div><nav class="dnav">
      <button type="button" class="db ghost" id="dashMine">내 프로젝트</button><button type="button" class="db ghost" id="dashHelp">도움말</button><button type="button" class="db ghost" id="dashSet">설정</button><span id="dashAuth"></span></nav></header>
    <main class="dmain">
      <section class="dhero"><div><h2>무빙툰 만들기</h2><p>작품 설정부터 콘티, 그림, 말풍선·더빙, 영상 연출, 내보내기까지 한 곳에서 이어서 작업합니다.</p></div>
        <button type="button" class="db primary big" id="dashNew">＋ 새 무빙툰 만들기</button></section>
      <section class="dsec" id="dashMineSec"><div class="dsec-h"><h3>최근 작업</h3><span class="dnote" id="dashLocalNote"></span></div><div class="dgrid" id="dashLocal"></div></section>
      <section class="dsec" id="dashCloudSec" hidden><div class="dsec-h"><h3>클라우드 프로젝트</h3><button type="button" class="db ghost" id="dashCloudRe">새로고침</button></div><div class="dgrid" id="dashCloud"></div></section>
      <section class="dsec dfoot"><button type="button" class="db" id="dashNew2">새 프로젝트 만들기</button><button type="button" class="db" id="dashCloudMgr" hidden>클라우드 프로젝트 관리</button><button type="button" class="db" id="dashImport">백업 파일 불러오기</button></section>
    </main>`;
  document.body.append(el);
  const go = () => document.getElementById('dashMineSec').scrollIntoView({ behavior: 'smooth' });
  $('#dashNew').onclick = $('#dashNew2').onclick = openNewProject;
  $('#dashMine').onclick = go;
  $('#dashHelp').onclick = () => $('#helpBtn').click();
  $('#dashSet').onclick = () => $('#setBtn').click();
  $('#dashImport').onclick = () => $('#importFile').click();
  $('#dashCloudMgr').hidden = !isServer(); $('#dashCloudMgr').onclick = () => openProjectManager();
  $('#dashCloudRe').onclick = async () => { await loadDashCloud(true); renderDash(); };
  el.addEventListener('click', async e => {
    const b = e.target.closest('[data-a]'); if (!b) return;
    const card = b.closest('[data-id], [data-cloud]'), a = b.dataset.a;
    if (a === 'cloudOpen') { b.disabled = true; const before = P; await cloudOpen(card.dataset.cloud); b.disabled = false; if (P !== before) closeDash(); else renderDash(); return; }
    const id = card.dataset.id;
    if (a === 'open') { b.disabled = true; const ok = await lpOpen(id); b.disabled = false; if (ok) closeDash(); }
    else if (a === 'rename') { const e0 = lpEntry(id), t = prompt('프로젝트 이름', id === P.localId ? P.title : e0?.title || ''); if (t !== null) lpRename(id, t); }
    else if (a === 'backup') lpBackup(id);
    else if (a === 'del') lpDelete(id);
  });
}
/* 대시보드가 떠 있는 동안에는 뒤의 편집 화면 단축키(스페이스 재생, Ctrl+Z 등)가 먹지 않게 한다 */
window.addEventListener('keydown', e => {
  if (!dashOpen() || e.target.closest?.('dialog')) return;
  e.stopImmediatePropagation();
}, true);

async function shellInit() {
  buildDash();
  const home = document.createElement('button');
  home.type = 'button'; home.id = 'homeBtn'; home.className = 'b ghost sm'; home.title = '대시보드 — 프로젝트 목록·새로 만들기'; home.textContent = '⌂ 홈';
  document.querySelector('header.bar .brand').before(home); home.onclick = openDash;
  buildStepBar(); buildGuide(); buildSettingsTabs(); applyStep();
  await lpLoad();
  openDash();
}

/* =========================================================
   단계별 제작 스튜디오: 단계 막대 (5단계)
   - 단계를 고르면 .app[data-step] 으로 그 단계에 필요한 왼쪽 구역·오른쪽 탭만 보인다 (CSS)
   - 버튼·입력은 기존 것 그대로라 기능은 바뀌지 않는다. 전문가 모드는 예전처럼 모든 창·탭을 보여 준다
   - 진행 표시는 프로젝트 데이터로만 센다
   ========================================================= */
const STEPS = [
  { k: 'setup', n: '작품 설정', sk: ['style', 'chars'], tabs: [] },
  { k: 'story', n: '콘티·대본', sk: ['cuts'], tabs: ['img', 'cut'] },
  { k: 'art', n: '그림 제작', sk: ['style', 'cuts'], tabs: ['img', 'fix', 'layer'] },
  { k: 'dub', n: '말풍선·더빙', sk: ['chars', 'cuts'], tabs: ['text', 'cut', 'layer'] },
  { k: 'video', n: '영상 연출', sk: ['cuts'], tabs: ['video', 'cut', 'audio'] },
  { k: 'review', n: '검수·내보내기', sk: ['cuts'], tabs: null }, // 검수 화면은 6단계에서. 지금은 모든 탭
];
const SHELL_KEY = 'mms-shell';
const shellPrefs = (() => {
  let o; try { o = JSON.parse(localStorage.getItem(SHELL_KEY) || 'null') || {}; } catch (e) { o = {}; }
  const level = o.level === 'pro' || o.level === 'easy' ? o.level : (o.all ? 'pro' : 'easy'); // 예전 '모든 도구 보기'를 켜 두었으면 전문가로
  return { step: o.step || 'setup', level };
})();
/* 초보자: 단계에 필요한 창·탭만 + 자세한 안내. 전문가: 모든 창·탭 + 한 줄 안내 (단계 막대는 바로가기) */
const isPro = () => shellPrefs.level === 'pro';
const saveShellPrefs = () => { try { localStorage.setItem(SHELL_KEY, JSON.stringify(shellPrefs)); } catch (e) { /* 기억만 못 함 */ } };
const stepOf = k => STEPS.find(s => s.k === k) || STEPS[0];

/* 단계마다 보여 줄 진행 상황. done 은 실제로 다 됐을 때만 true */
function stepStatus(k) {
  const ps = P.panels, n = ps.length, lines = ps.flatMap(p => p.overlays).filter(o => String(o.text || '').trim() && o.kind !== 'caption');
  if (k === 'setup') return { text: '캐릭터 ' + P.chars.length + ' · 레퍼런스 ' + (P.style.refs || []).length, done: false };
  if (k === 'story') { const d = ps.filter(p => String(p.prompt || '').trim() || hasSketch(p) || curAsset(p)).length; return { text: '컷 ' + n + ' · 장면 ' + d + '/' + n, done: n > 0 && d === n }; }
  if (k === 'art') { const d = ps.filter(p => curAsset(p)).length; return { text: '그림 ' + d + '/' + n, done: n > 0 && d === n }; }
  if (k === 'dub') { const v = lines.filter(o => o.voice).length; return { text: lines.length ? '음성 ' + v + '/' + lines.length : '대사 없음', done: lines.length > 0 && v === lines.length }; }
  if (k === 'video') { const c = ps.filter(p => usesClip(p)).length; return { text: '영상 ' + c + '/' + n, done: n > 0 && c === n }; }
  const t = totalDur(); return { text: '길이 ' + Math.floor(t / 60) + ':' + String(Math.round(t % 60)).padStart(2, '0'), done: false };
}
function renderStepBar() {
  const bar = document.getElementById('stepBar'); if (!bar) return;
  const cur = shellPrefs.step;
  $('#stepList', bar).innerHTML = STEPS.map((s, i) => {
    const st = stepStatus(s.k), on = s.k === cur && view === 'make'; // 인쇄 배치 화면에서는 고른 단계가 없다
    return `<li><button type="button" data-step="${s.k}" aria-current="${on ? 'step' : 'false'}" class="${st.done ? 'done' : ''}">
      <span class="sn">${st.done ? '✓' : i + 1}</span><span class="st"><b>${s.n}</b><small>${esc(st.text)}</small></span></button></li>`;
  }).join('');
  $$('#stepLevel button', bar).forEach(b => b.setAttribute('aria-pressed', String(b.dataset.lv === shellPrefs.level)));
  const curBtn = $('#stepList [aria-current=step]', bar); // 좁은 화면에서 지금 단계가 가려지지 않게
  if (curBtn && bar.scrollWidth > bar.clientWidth) bar.scrollLeft = Math.max(0, curBtn.offsetLeft - 40);
}
function applyStep() {
  const app = $('.app'), s = stepOf(shellPrefs.step);
  if (isPro()) delete app.dataset.step; else app.dataset.step = s.k;
  document.body.dataset.step = s.k; document.body.dataset.level = shellPrefs.level;
  if (!isPro() && s.tabs && s.tabs.length && !s.tabs.includes(tab)) setTab(s.tabs[0]); // 이 단계에서 보이는 탭으로
  renderStepBar(); renderGuide();
  if (view === 'make') { fitStage(); requestDraw(); }
}
function setStep(k) {
  const s = stepOf(k); shellPrefs.step = s.k; saveShellPrefs();
  if (view === 'print') setView('make');
  if (isPro() && s.tabs && s.tabs.length && !s.tabs.includes(tab)) setTab(s.tabs[0]); // 전문가는 창을 숨기지 않고 그 단계의 탭으로 옮겨만 준다
  applyStep();
}
function setLevel(lv) {
  if (lv !== 'easy' && lv !== 'pro' || lv === shellPrefs.level) return;
  shellPrefs.level = lv; saveShellPrefs(); applyStep();
  toast(lv === 'pro' ? '전문가 모드: 모든 창과 탭을 보여 줍니다' : '초보자 모드: 이 단계에 필요한 것만 보여 줍니다');
}
function buildStepBar() {
  const bar = document.createElement('nav'); bar.id = 'stepBar'; bar.setAttribute('aria-label', '제작 단계');
  bar.innerHTML = '<ol id="stepList"></ol><div id="stepLevel" role="group" aria-label="화면 모드">'
    + '<button type="button" data-lv="easy" aria-pressed="true" title="단계마다 필요한 창과 탭만 보이고 안내를 자세히 보여 줍니다">초보자</button>'
    + '<button type="button" data-lv="pro" aria-pressed="false" title="모든 창과 탭을 한 화면에 보여 주고 안내는 한 줄로 줄입니다. 단계 막대는 바로가기로 씁니다">전문가</button></div>'
    + '<button type="button" id="focusBtn" class="b ghost sm" aria-pressed="false" title="양옆 창과 안내를 숨기고 미리보기를 크게 봅니다 (다시 누르면 원래대로)">⛶ 화면 크게</button>';
  document.querySelector('header.bar').after(bar);
  const setFocus = on => { document.body.classList.toggle('focus', on); const f = $('#focusBtn', bar); f.setAttribute('aria-pressed', String(on)); f.textContent = on ? '⛶ 원래대로' : '⛶ 화면 크게'; try { localStorage.setItem('mms-focus', on ? '1' : ''); } catch (e) {} requestAnimationFrame(() => { fitStage(); requestDraw(); }); };
  $('#focusBtn', bar).onclick = () => setFocus(!document.body.classList.contains('focus'));
  try { if (localStorage.getItem('mms-focus')) setFocus(true); } catch (e) {}
  const st = document.querySelector('.stage-tools'), mon = document.getElementById('monitor'); if (st && mon) st.appendChild(mon); // 도구 줄과 미리듣기 줄을 한 줄로
  bar.addEventListener('click', e => {
    const b = e.target.closest('#stepList button[data-step]'); if (b) return setStep(b.dataset.step);
    const lv = e.target.closest('#stepLevel button');
    if (lv) { const other = $(`#stepLevel button:not([data-lv="${lv.dataset.lv}"])`, bar); setLevel(lv.dataset.lv === shellPrefs.level && !other.offsetParent ? other.dataset.lv : lv.dataset.lv); } // 휴대폰은 버튼 하나로 바꾼다
  });
  document.querySelectorAll('.views button').forEach(b => b.addEventListener('click', () => setTimeout(() => { renderStepBar(); renderGuide(); }, 0))); // 제작·인쇄 배치 전환
  if (typeof headerRO !== 'undefined') headerRO.observe(bar); // 편집 화면 높이 계산에 넣는다
}

/* =========================================================
   단계별 안내 카드 · 검수 점검표 (6단계)
   - 버튼은 모두 기존 기능을 그대로 부른다 (bulkImages, bulkVideos, openCast, openFitDialog, exportVideo…)
   - 서버가 필요한 AI 기능은 서버 모드가 아니면 눌리지 않게 하고 그 이유를 적는다
   - 수치는 프로젝트 데이터로만 센다
   ========================================================= */
const GUIDE_TEXT = {
  setup: '작품의 기본을 정합니다. 화풍 설명과 레퍼런스는 모든 컷의 그림체를 맞추는 데 쓰입니다. 캐릭터는 나중에 등록해도 됩니다.',
  story: '컷을 만들고 장면을 적습니다. 대본이 있으면 필요한 만큼 빈 컷을 만든 뒤 ‘대본 자동 분배’로 대사를 컷에 나눠 넣으세요.',
  art: '컷마다 그림을 만듭니다. 장면 설명이 있는 컷만 만들어지며, 이전 그림은 버전으로 남습니다.',
  dub: '대사를 넣고 읽는 사람을 정한 뒤 음성을 만듭니다. 말풍선은 미리보기에서 끌어서 옮기고 크기를 바꿉니다.',
  video: '그림을 움직이는 영상으로 만들고 소리를 입힙니다. 영상화는 선택 사항이라, 그림만 있는 컷도 카메라 움직임으로 내보낼 수 있습니다.',
  review: '빠진 것이 없는지 확인하고 결과물을 내보냅니다. 점검표의 컷 번호를 누르면 그 컷을 고치는 단계로 갑니다.',
};
const guidePrefs = (() => { try { return JSON.parse(localStorage.getItem('mms-guide') || '{}'); } catch (e) { return {}; } })();
const srvOnly = () => (isServer() ? '' : ' disabled title="서버 모드에서만 됩니다 (설정 → 연결)"');
const cutNo = p => P.panels.indexOf(p) + 1;
const dubLinesAll = () => P.panels.flatMap(p => p.overlays.filter(o => String(o.text || '').trim() && o.kind !== 'caption').map(o => ({ p, o })));
/* 점검: 단계마다 무엇이 빠졌나 */
function projectIssues() {
  const ps = P.panels, lines = dubLinesAll();
  return [
    { k: 'noScene', step: 'story', label: '장면 설명이 없는 컷', cuts: ps.filter(p => !String(p.prompt || '').trim() && !hasSketch(p) && !curAsset(p)), must: false },
    { k: 'noImg', step: 'art', label: '그림이 없는 컷', cuts: ps.filter(p => !curAsset(p) && !usesClip(p)), must: true },
    { k: 'busy', step: 'art', label: '그림·영상을 만드는 중인 컷', cuts: ps.filter(p => p._busy || p._ebusy || jobActive(p)), must: true },
    { k: 'noLine', step: 'dub', label: '대사가 없는 컷 (일부러 비운 컷이면 괜찮습니다)', cuts: ps.filter(p => !p.overlays.some(o => String(o.text || '').trim())), must: false },
    { k: 'noVoice', step: 'dub', label: '음성이 없는 대사', cuts: [...new Set(lines.filter(x => !x.o.voice).map(x => x.p))], count: lines.filter(x => !x.o.voice).length, must: true },
    { k: 'stale', step: 'dub', label: '글을 고친 뒤 다시 만들어야 하는 음성', cuts: [...new Set(lines.filter(x => x.o.voice && voiceStale(x.o)).map(x => x.p))], count: lines.filter(x => x.o.voice && voiceStale(x.o)).length, must: true },
    { k: 'noClip', step: 'video', label: '영상화하지 않은 컷 (그림 + 카메라 움직임으로 나갑니다)', cuts: ps.filter(p => curAsset(p) && !usesClip(p)), must: false },
  ].map(x => ({ ...x, n: x.count ?? x.cuts.length }));
}
function goFix(step, id) { if (id) selectPanel(id); setStep(step); }
function chipsHTML(cuts, step) {
  const max = 12, list = cuts.slice(0, max).map(p => `<button type="button" class="gchip" data-go="${step}" data-cut="${p.id}" title="컷 ${cutNo(p)}로 가기">컷 ${cutNo(p)}</button>`).join('');
  return list + (cuts.length > max ? `<span class="gmore">외 ${cuts.length - max}개</span>` : '');
}
function guideBody(k) {
  const ps = P.panels, n = ps.length, iss = Object.fromEntries(projectIssues().map(x => [x.k, x]));
  const [w, h] = canvasDimensions(P);
  if (k === 'setup') return {
    status: `캐릭터 ${P.chars.length}명 · 화풍 레퍼런스 ${(P.style.refs || []).length}장 · ${w}×${h}`,
    acts: `<button type="button" class="db primary" data-g="addChar">＋ 캐릭터 추가</button><button type="button" class="db" data-g="styleUp">화풍 레퍼런스 올리기</button><button type="button" class="db" data-g="size">화면 크기 바꾸기</button>`,
  };
  if (k === 'story') return {
    status: `컷 ${n}개` + (iss.noScene.n ? ` · 장면 설명이 없는 컷 ${iss.noScene.n}개` : ' · 모든 컷에 장면이 있습니다'),
    chips: iss.noScene.n ? chipsHTML(iss.noScene.cuts, 'story') : '',
    acts: `<span class="gadd"><input type="number" id="gAddN" min="1" max="60" value="4" aria-label="추가할 컷 수"><button type="button" class="db primary" data-g="addCuts">빈 컷 추가</button></span><button type="button" class="db" data-g="cutsUp">이미지로 컷 만들기</button><button type="button" class="db" data-g="pad">이 컷 스케치</button><button type="button" class="db" data-g="fill"${srvOnly()}>대본 자동 분배</button><button type="button" class="db" data-g="arc"${srvOnly()}>이야기 흐름</button>`,
  };
  if (k === 'art') {
    const todo = ps.filter(p => !curAsset(p) && !p._busy && String(p.prompt || '').trim());
    return {
      status: `그림 ${n - iss.noImg.n}/${n}` + (iss.busy.n ? ` · 만드는 중 ${iss.busy.n}` : '') + (bulkImg ? ` · 일괄 ${bulkImg.done}/${bulkImg.total}` : ''),
      chips: iss.noImg.n ? chipsHTML(iss.noImg.cuts, 'art') : '',
      acts: `<button type="button" class="db primary" data-g="bulkImg"${todo.length && !bulkImg ? '' : ' disabled'}>그림 없는 컷 ${todo.length}개 만들기</button><button type="button" class="db" data-g="genCur">이 컷 그림 만들기</button><button type="button" class="db" data-g="fit">화면에 맞추기</button><button type="button" class="db" data-g="wizard"${srvOnly()}>자동 편집 마법사</button>`,
      note: iss.noImg.n > todo.length ? '장면 설명이 없는 컷은 일괄 만들기에서 빠집니다. 콘티·대본 단계에서 장면을 적어 주세요.' : '',
    };
  }
  if (k === 'dub') {
    const lines = dubLinesAll(), v = lines.filter(x => x.o.voice).length;
    return {
      status: (lines.length ? `대사 ${lines.length}개 · 음성 ${v}/${lines.length}` : '아직 대사가 없습니다') + (iss.stale.n ? ` · 다시 만들 음성 ${iss.stale.n}` : '') + (iss.noLine.n ? ` · 대사 없는 컷 ${iss.noLine.n}` : ''),
      chips: iss.noVoice.n ? chipsHTML(iss.noVoice.cuts, 'dub') : '',
      acts: `<button type="button" class="db primary" data-g="lines">이 컷에 대사 넣기</button><button type="button" class="db" data-g="cast">읽는 사람 정하기 · 음성 한꺼번에</button><button type="button" class="db" data-g="voiceCur">이 컷 음성 만들기</button>`,
    };
  }
  if (k === 'video') {
    const todo = ps.filter(p => curAsset(p) && !usesClip(p) && !jobActive(p) && !vq.includes(p.id)), c = ps.filter(usesClip).length, j = ps.filter(jobActive).length + vq.length;
    return {
      status: `영상 ${c}/${n}` + (j ? ` · 만드는 중·대기 ${j}` : '') + ` · 전체 길이 ${dashMmss(totalDur())}` + ` · 배경음악·효과음 ${audTracks().length}개`,
      acts: `<button type="button" class="db primary" data-g="playAll">▶ 전체 재생</button><button type="button" class="db" data-g="bulkVid"${todo.length ? '' : ' disabled'}>영상 없는 컷 ${todo.length}개 영상화</button><button type="button" class="db" data-g="bgm">배경음악·효과음 파일 넣기</button><button type="button" class="db" data-g="sfxAI"${srvOnly()}>AI 효과음 추천</button><button type="button" class="db" data-g="score"${srvOnly()}>AI 배경음악</button>`,
    };
  }
  const must = projectIssues().filter(x => x.must && x.n).length;
  return {
    status: must ? `확인할 항목 ${must}개 · 점검표를 보세요` : '꼭 고칠 항목이 없습니다',
    acts: `<button type="button" class="db primary" data-g="exportVideo">영상 내보내기 (MP4)</button><button type="button" class="db" data-g="playAll">▶ 전체 재생</button><button type="button" class="db" data-g="cutExport">컷 이미지 · PSD · 클립</button><button type="button" class="db" data-g="print">인쇄용 페이지</button><button type="button" class="db" data-g="backup">백업 파일</button>`,
  };
}
function guideFolded(k) { return guidePrefs[k] === undefined ? innerHeight < 900 : !!guidePrefs[k]; } // 화면이 낮으면 안내는 처음부터 접어 둔다
function renderGuide() {
  const el = document.getElementById('stepGuide'); if (!el) return;
  const show = view === 'make'; el.hidden = !show; if (!show) return;
  const k = shellPrefs.step, s = stepOf(k), i = STEPS.indexOf(s), b = guideBody(k), folded = guideFolded(k);
  const focused = el.contains(document.activeElement) && document.activeElement.id === 'gAddN' ? document.activeElement.value : null;
  el.className = 'sguide' + (folded ? ' folded' : '') + (isPro() ? ' pro' : '');
  el.innerHTML = `<div class="gh"><b>${i + 1}. ${s.n}</b><span class="gstat">${esc(b.status)}</span>
      <span class="gnav">${i < STEPS.length - 1 ? `<button type="button" class="db ghost" data-g="next">다음: ${STEPS[i + 1].n} →</button>` : ''}<button type="button" class="db ghost gfold" data-g="fold" aria-expanded="${!folded}">${folded ? '안내 펼치기' : '접기'}</button></span></div>
    <div class="gbody"><p>${GUIDE_TEXT[k]}</p>${b.chips ? `<div class="gchips">${b.chips}</div>` : ''}<div class="gacts">${b.acts}</div>${b.note ? `<p class="gnote">${esc(b.note)}</p>` : ''}</div>`;
  if (focused !== null) { const n = $('#gAddN', el); n.value = focused; n.focus(); }
  renderReview();
}
function guideAct(a, btn) {
  const p = selPanel();
  const act = {
    next: () => setStep(STEPS[STEPS.findIndex(s => s.k === shellPrefs.step) + 1].k),
    fold: () => { guidePrefs[shellPrefs.step] = !guideFolded(shellPrefs.step); try { localStorage.setItem('mms-guide', JSON.stringify(guidePrefs)); } catch (e) {} renderGuide(); fitStage(); requestDraw(); },
    addChar: () => $('#addChar').click(),
    styleUp: () => $('#styleUp').click(),
    size: () => openCanvasSize(),
    addCuts: () => { const k = clamp(Math.round(+$('#gAddN').value || 0), 1, 60); for (let i = 0; i < k; i++) $('#addPanel').click(); toast(`빈 컷 ${k}개를 추가했습니다`); },
    cutsUp: () => $('#cutsUp').click(),
    pad: () => openPad(p),
    fill: () => { const el = $('#aiEdit'); if (el.hidden) $('#aiEditBtn').click(); $('#aiFill').open = true; $('#fillScript').focus(); $('#aiFill').scrollIntoView({ block: 'nearest' }); },
    arc: () => openArc(),
    bulkImg: () => { SELECT.clear(); P.panels.filter(x => !curAsset(x) && !x._busy && String(x.prompt || '').trim()).forEach(x => SELECT.add(x.id)); renderPanels(); bulkImages('gen'); },
    genCur: () => { if (tab !== 'img') setTab('img'); const g = $('#genBtn'); if (g && !g.disabled) g.click(); else toast('이미지 탭에서 장면 설명을 적은 뒤 만드세요'); },
    fit: () => openFitDialog(),
    wizard: () => openWizard(),
    lines: () => { if (tab !== 'text') setTab('text'); const t = $('#bulkText'); if (t) { t.focus(); t.scrollIntoView({ block: 'center' }); } },
    cast: () => openCast(),
    voiceCur: () => genVoicesForPanel(p),
    playAll: () => play('all', { from: 0 }),
    bulkVid: () => { SELECT.clear(); P.panels.filter(x => curAsset(x) && !usesClip(x) && !jobActive(x) && !vq.includes(x.id)).forEach(x => SELECT.add(x.id)); renderPanels(); bulkVideos(); },
    bgm: () => $('#bgmFile').click(),
    sfxAI: () => openSfxAI(),
    score: () => openScore(),
    exportVideo: () => exportVideo(),
    cutExport: () => openCutExport(),
    print: () => { setView('print'); renderStepBar(); renderGuide(); },
    backup: () => exportBackup(),
  }[a];
  if (!act) return;
  Promise.resolve(act(btn)).finally(() => setTimeout(() => { renderStepBar(); renderGuide(); }, 0)); // 결과를 바로 반영
}
/* 검수 단계: 오른쪽 창에 점검표 */
function renderReview() {
  const el = document.getElementById('reviewPanel'); if (!el) return;
  const on = shellPrefs.step === 'review' && view === 'make'; el.hidden = !on; if (!on) return;
  const iss = projectIssues(), [w, h] = canvasDimensions(P), dur = totalDur();
  const q = typeof exportQuality === 'function' ? EXPORT_QUALITY[exportQuality()] : null, mb = typeof exportBitrate === 'function' ? exportBitrate() / 8 / 1e6 * dur : 0;
  const row = x => `<li class="${x.n ? (x.must ? 'bad' : 'warn') : 'ok'}"><div class="rh"><span class="ri">${x.n ? (x.must ? '!' : '·') : '✓'}</span><b>${esc(x.label)}</b><em>${x.n ? x.n + (x.k === 'noVoice' || x.k === 'stale' ? '개' : '컷') : '없음'}</em></div>${x.n ? `<div class="gchips">${chipsHTML(x.cuts, x.step)}</div>` : ''}</li>`;
  el.innerHTML = `<h3>검수 점검표</h3><ul class="rlist">${iss.map(row).join('')}</ul>
    <h3>내보낼 결과</h3><dl class="rinfo"><dt>길이</dt><dd>${dashMmss(dur)} (${dur.toFixed(1)}초) · 컷 ${P.panels.length}개</dd><dt>크기</dt><dd>${w}×${h}px · 30fps</dd>
    ${q ? `<dt>화질</dt><dd>${q.name} · 예상 약 ${mb < 1000 ? Math.max(1, Math.round(mb)) + 'MB' : (mb / 1000).toFixed(1) + 'GB'}</dd>` : ''}<dt>소리</dt><dd>대사 음성 ${dubLinesAll().filter(x => x.o.voice).length}개 · 배경음악·효과음 ${audTracks().length}개</dd></dl>
    <p class="dnote">빨간 항목은 영상에서 비거나 소리가 빠지는 부분입니다. 회색 항목은 일부러 그렇게 했다면 그대로 두어도 됩니다.</p>`;
}
function buildGuide() {
  const g = document.createElement('section'); g.id = 'stepGuide'; g.className = 'sguide'; g.setAttribute('aria-label', '이 단계 안내');
  $('main.col.center').prepend(g);
  const r = document.createElement('section'); r.id = 'reviewPanel'; r.hidden = true; r.setAttribute('aria-label', '검수 점검표');
  // 한 줄 화면(980px 이하)에서는 오른쪽 창이 미리보기·타임라인 아래로 내려가므로, 점검표를 안내 카드 바로 밑에 둔다
  const narrow = matchMedia('(max-width: 980px)');
  const place = () => { if (narrow.matches) g.after(r); else $('aside.col.right').prepend(r); };
  place(); narrow.addEventListener('change', place);
  const onClick = e => {
    const chip = e.target.closest('[data-cut]'); if (chip) return goFix(chip.dataset.go, chip.dataset.cut);
    const b = e.target.closest('[data-g]'); if (b && !b.disabled) guideAct(b.dataset.g, b);
  };
  g.addEventListener('click', onClick); r.addEventListener('click', onClick);
  g.addEventListener('keydown', e => { if (e.target.id === 'gAddN' && e.key === 'Enter') { e.preventDefault(); guideAct('addCuts'); } });
}

/* =========================================================
   설정 화면: 기본 / 고급 (7단계)
   - 입력칸은 옮기지 않고 data-lv 표시만 붙인다. data-s 키·id·저장 방식(fillSettings/readSettings)은 그대로
   - 고급: API 키·모델·서버 주소·단가·연결 확인. 기본: 연결 방식·엔진 순서·음성 기본값
   ========================================================= */
const SET_ADV = ['apiBase', 'maxRefs', 'oaKey', 'oaModel', 'oaSize', 'oaQuality', 'gmKey', 'gmModel', 'gmAspect', 'klAK', 'klSK', 'klBase', 'klModel', 'klFetchProxy',
  'elVoice', 'tcVoice', 'tcModel', 'gcVoice', 'gmVoice', 'gmTtsModel', 'ttsModel', 'elModel', 'cDirect', 'directQuality', 'cTts', 'stsModel', 'stsDenoise', 'cSts', 'cSfx', 'cMusic', 'cOa', 'cGm', 'cKlStd', 'cKlPro'];
function setSettingsTab(t) {
  const d = document.getElementById('dlgSet'); if (!d) return;
  d.dataset.tab = t;
  $$('#setTabs button', d).forEach(b => b.setAttribute('aria-selected', String(b.dataset.st === t)));
  setDirectHint();
}
/* 직접 모드인데 기본 화면이면 키를 어디에 넣는지 알려 준다 */
function setDirectHint() {
  const d = document.getElementById('dlgSet'), h = document.getElementById('setKeyHint'); if (!d || !h) return;
  h.hidden = !(d.dataset.tab === 'basic' && $('[data-s="mode"]', d).value === 'direct');
}
function buildSettingsTabs() {
  const d = document.getElementById('dlgSet'); if (!d) return;
  const body = $('.dlg-b', d), lab = k => $(`[data-s="${k}"]`, d)?.closest('label');
  SET_ADV.forEach(k => { const l = lab(k); if (l) l.dataset.lv = 'adv'; });
  // 통째로 고급인 묶음
  $$('fieldset', d).forEach(fs => { const lg = fs.querySelector('legend')?.textContent || ''; if (/^(OpenAI|Gemini|Kling|비용 추정)/.test(lg)) fs.dataset.lv = 'adv'; });
  const g2 = lab('stsModel')?.parentElement; if (g2) g2.dataset.lv = 'adv'; // 목소리 변환·효과음·음악 단가 줄
  // 기본 화면에 남길 것
  ['mode', 'provider', 'ttsEngine', 'ttsVoice', 'autoEmo', 'directHint', 'ttsSpeed', 'ttsInstr'].forEach(k => { const l = lab(k); if (l) l.dataset.lv = 'basic'; });
  const pw = $('#pwIn', d)?.closest('label'); if (pw) pw.dataset.lv = 'basic';
  $$('fieldset > p.note', d).forEach(p => { if (!p.closest('[data-lv="adv"]')) p.dataset.lv = 'basic'; });
  $$('[data-test]', d).forEach(b => { b.dataset.lv = b.dataset.test === 'server' ? 'basic' : 'adv'; });
  const tabs = document.createElement('div'); tabs.id = 'setTabs'; tabs.setAttribute('role', 'tablist');
  tabs.innerHTML = '<button type="button" role="tab" data-st="basic">기본 설정</button><button type="button" role="tab" data-st="adv">고급 설정 <small>API 키 · 모델 · 단가</small></button>';
  body.prepend(tabs);
  const hint = document.createElement('p'); hint.id = 'setKeyHint'; hint.className = 'note warn'; hint.hidden = true;
  hint.innerHTML = '직접 모드: 키가 이 브라우저에 저장되고 각 API로 직접 전송됩니다. 혼자 테스트할 때만 쓰세요. <button type="button" class="b ghost sm" data-st="adv">고급 설정에서 API 키 넣기 →</button>';
  const warn = $('#directWarn', d); warn.dataset.lv = 'adv'; warn.before(hint); // 기본 화면에서는 이 안내 하나로
  d.addEventListener('click', e => { const b = e.target.closest('[data-st]'); if (b) { e.preventDefault(); setSettingsTab(b.dataset.st); } });
  $('[data-s="mode"]', d).addEventListener('change', setDirectHint);
  // 열 때 초보자는 기본부터, 전문가는 고급부터 (fillSettings 다음에 돈다)
  $('#setBtn').addEventListener('click', () => setSettingsTab(isPro() ? 'adv' : 'basic'));
  setSettingsTab('basic');
}
