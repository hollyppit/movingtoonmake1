// Supabase 프로젝트 옮기기: movingtoon → mantrahome1
//   node supabase/migrate-project.mjs --check   읽기만 하고 옮길 양을 보여 준다
//   node supabase/migrate-project.mjs           실제로 복사한다 (원본은 건드리지 않는다. 다시 실행하면 이어서 한다)
// 키는 프로젝트 폴더의 migrate.env 에서만 읽는다 (git 에 올라가지 않는다. 화면에도 찍지 않는다).
//   OLD_SERVICE_KEY=…   (movingtoon 의 service_role 키)
//   NEW_SERVICE_KEY=…   (mantrahome1 의 service_role 키)
// 또는 키 두 개 대신 SUPABASE_ACCESS_TOKEN=sbp_…  (계정 액세스 토큰) 하나만 넣으면 키를 알아서 가져온다.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const env = { ...process.env };
try {
  for (const line of readFileSync(fileURLToPath(new URL('../migrate.env', import.meta.url)), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && m[2]) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (e) { if (e.code !== 'ENOENT') throw e; }

const OLD = { name: '원본(movingtoon)', url: env.OLD_URL || 'https://cgpbqwvwojpthvfhfosi.supabase.co', key: env.OLD_SERVICE_KEY, projects: 'projects', usage: 'usage_log' };
const NEW = { name: '새 DB(mantrahome1)', url: env.NEW_URL || 'https://cxuhyaouqtnnebijuxcp.supabase.co', key: env.NEW_SERVICE_KEY, projects: 'movingtoon_projects', usage: 'movingtoon_usage_log' };
const BUCKET = 'studio', CHECK = process.argv.includes('--check');
for (const db of [OLD, NEW]) { // 액세스 토큰만 있으면 각 프로젝트의 service_role 키를 관리 API 로 가져온다
  if (db.key || !env.SUPABASE_ACCESS_TOKEN) continue;
  const ref = new URL(db.url).hostname.split('.')[0];
  const r = await fetch(`https://api.supabase.com/v1/projects/${ref}/api-keys?reveal=true`, { headers: { Authorization: 'Bearer ' + env.SUPABASE_ACCESS_TOKEN } });
  if (!r.ok) throw new Error(`${db.name} 키를 가져오지 못했습니다 (${r.status}). 액세스 토큰을 확인해 주세요.`);
  db.key = (await r.json()).find(k => k.name === 'service_role')?.api_key;
}
if (!OLD.key || !NEW.key) { console.error('migrate.env 에 SUPABASE_ACCESS_TOKEN (또는 OLD_SERVICE_KEY 와 NEW_SERVICE_KEY) 을 넣어 주세요.'); process.exitCode = 1; throw new Error('키 없음'); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function call(db, path, opt = {}) {
  for (let i = 1; ; i++) {
    let r, why;
    try {
      r = await fetch(db.url + path, { ...opt, headers: { apikey: db.key, Authorization: 'Bearer ' + db.key, ...(opt.headers || {}) } });
      if (r.ok) return r;
      why = r.status + ' ' + (await r.text()).slice(0, 300);
    } catch (e) { why = e.message; }
    if (i >= 4 || (r && r.status < 500 && r.status !== 429)) throw new Error(`${db.name} ${opt.method || 'GET'} ${path.split('?')[0]} → ${why}`);
    await sleep(1000 * i);
  }
}
const jsonPost = (body, headers = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

async function users(db) {
  const out = [];
  for (let page = 1; ; page++) {
    const { users: list } = await (await call(db, `/auth/v1/admin/users?page=${page}&per_page=200`)).json();
    out.push(...list);
    if (list.length < 200) return out;
  }
}
async function rows(db, table, query) {
  const out = [];
  for (let from = 0; ; from += 500) {
    const part = await (await call(db, `/rest/v1/${table}?${query}&limit=500&offset=${from}`)).json();
    out.push(...part);
    if (part.length < 500) return out;
  }
}
async function files(db, prefix = '') {
  const out = new Map();
  for (let offset = 0; ; offset += 1000) {
    const list = await (await call(db, `/storage/v1/object/list/${BUCKET}`, jsonPost({ prefix, limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } }))).json();
    for (const f of list) {
      const path = prefix ? prefix + '/' + f.name : f.name;
      if (f.id === null) for (const [k, v] of await files(db, path)) out.set(k, v);
      else out.set(path, { size: f.metadata?.size ?? -1, type: f.metadata?.mimetype || 'application/octet-stream' });
    }
    if (list.length < 1000) return out;
  }
}

// 1) 사용자 번호 짝짓기 (같은 이메일 — 새 DB 쪽은 이메일이 확인된 Google 계정만. 남이 같은 주소로 만든 미확인 계정에 작품이 넘어가지 않게)
const [oldUsers, newUsers] = await Promise.all([users(OLD), users(NEW)]);
const trusted = u => u.email && u.email_confirmed_at && ((u.identities || []).some(i => i.provider === 'google') || (u.app_metadata?.providers || []).includes('google'));
const byMail = new Map(newUsers.filter(trusted).map(u => [String(u.email || '').toLowerCase(), u.id]));
const uidMap = new Map();
const oldProjects = await rows(OLD, OLD.projects, 'select=*&order=id');
for (const u of oldUsers) {
  const id = byMail.get(String(u.email || '').toLowerCase());
  if (id) uidMap.set(u.id, id);
  else if (oldProjects.some(p => p.owner === u.id)) throw new Error('새 DB에 같은 이메일의 확인된 Google 계정이 없는 사용자의 작품이 있습니다. 새 DB 쪽 사이트에 그 계정으로 한 번 로그인한 뒤 다시 실행해 주세요.');
}
const remap = s => [...uidMap].reduce((t, [a, b]) => t.split(a).join(b), s);

const [oldFiles, newFiles] = await Promise.all([files(OLD), files(NEW)]);
const todo = [...oldFiles].filter(([name, f]) => newFiles.get(remap(name))?.size !== f.size);
const mb = list => (list.reduce((a, [, f]) => a + Math.max(f.size, 0), 0) / 1048576).toFixed(0) + 'MB';
console.log(`작품 ${oldProjects.length}개 · 파일 ${oldFiles.size}개(${mb([...oldFiles])}) · 그중 복사할 파일 ${todo.length}개(${mb(todo)})`);


run: {
// 2) 파일
if (CHECK) { console.log('--check: 아무것도 쓰지 않았습니다.'); break run; }
let done = 0; const failed = [];
async function worker(queue) {
  for (let item; (item = queue.pop());) {
    const [name, f] = item, enc = n => n.split('/').map(encodeURIComponent).join('/');
    try {
      const body = await (await call(OLD, `/storage/v1/object/authenticated/${BUCKET}/${enc(name)}`)).arrayBuffer();
      await call(NEW, `/storage/v1/object/${BUCKET}/${enc(remap(name))}`, { method: 'POST', headers: { 'Content-Type': f.type, 'x-upsert': 'true' }, body });
    } catch (e) { failed.push(name + ' : ' + e.message); }
    if (++done % 100 === 0 || done === todo.length) console.log(`파일 ${done}/${todo.length}`);
  }
}
const queue = [...todo];
await Promise.all(Array.from({ length: 5 }, () => worker(queue)));
if (failed.length) { console.error(`파일 ${failed.length}개 실패. 다시 실행하면 이어서 합니다.\n` + failed.slice(0, 10).join('\n')); process.exitCode = 1; break run; }

// 3) 작품 (새 DB 쪽이 더 새것이면 덮어쓰지 않는다)
const have = new Map((await rows(NEW, NEW.projects, 'select=id,updated_at&order=id')).map(p => [p.id, Date.parse(p.updated_at)]));
let wrote = 0;
for (const p of oldProjects) {
  if (have.has(p.id) && have.get(p.id) >= Date.parse(p.updated_at)) continue;
  await call(NEW, `/rest/v1/${NEW.projects}?on_conflict=id`, { ...jsonPost(JSON.parse(remap(JSON.stringify(p))), { Prefer: 'resolution=merge-duplicates,return=minimal' }) });
  wrote++;
}

// 4) 사용 기록 (이미 옮긴 시각 뒤의 것만)
const last = (await (await call(NEW, `/rest/v1/${NEW.usage}?select=created_at&order=created_at.desc&limit=1`)).json())[0]?.created_at;
const logs = await rows(OLD, OLD.usage, 'select=*&order=id' + (last ? '&created_at=gt.' + encodeURIComponent(last) : ''));
for (let i = 0; i < logs.length; i += 500) {
  const part = logs.slice(i, i + 500).map(({ id, ...r }) => ({ ...r, owner: uidMap.get(r.owner) || r.owner }));
  await call(NEW, `/rest/v1/${NEW.usage}`, jsonPost(part, { Prefer: 'return=minimal' }));
}

// 5) 확인
const [after, newProjects] = await Promise.all([files(NEW), rows(NEW, NEW.projects, 'select=id&order=id')]);
const missing = [...oldFiles].filter(([n, f]) => after.get(remap(n))?.size !== f.size).length;
const lost = oldProjects.filter(p => !newProjects.some(n => n.id === p.id)).length;
console.log(`작품 ${wrote}개 기록, 사용 기록 ${logs.length}건 추가. 빠진 파일 ${missing}개, 빠진 작품 ${lost}개.`);
for (const [a, b] of uidMap) if (a !== b && oldProjects.some(p => p.owner === a)) console.log(`\nCloudflare 에 넣을 값:\nUID_ALIAS=${a}:${b}\nSUPABASE_TABLE_PREFIX=movingtoon_`);
if (missing || lost) process.exitCode = 1;
}
