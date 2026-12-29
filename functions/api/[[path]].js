/* 신규처 등록평가 — 공유 저장 API (Cloudflare Pages Functions)

   바인딩 (Pages 프로젝트 → 설정 → 바인딩)
   - DB      : D1 데이터베이스 (schema.sql 적용)
   - PHOTOS  : R2 버킷 (사진 파일) — 선택. 없으면 사진을 D1의 photo_blobs 표에 저장
   환경 변수 (Worker → Settings → Variables and Secrets)
   - TEAM_PASSWORD      : 팀 비밀번호 (반드시 Secret 형식으로). 바꾸면 모든 기기가 다시 로그인
   - ACCESS_TEAM_DOMAIN : (선택) Cloudflare Access를 쓸 때. 예) myteam.cloudflareaccess.com
   - ACCESS_AUD         : (선택) Access 애플리케이션의 AUD 태그
   - DEV_NO_AUTH=1      : 로컬 시험 전용. 실제 배포에는 절대 넣지 마세요.

   인증
   - Access 값이 있으면: Access가 붙여 준 Cf-Access-Jwt-Assertion 토큰의 서명·대상·만료를 확인
   - 없으면 팀 비밀번호: /api/login 으로 비밀번호를 확인하고, 서명한 쿠키(30일)를 발급
     같은 IP에서 15분에 10번 틀리면 잠시 막음
   설정이 빠져 있으면 모든 요청을 거부합니다(안전 쪽으로 실패). */

const TRASH_DAYS      = 30;
const VERSION_GAP_MS  = 10 * 60 * 1000;   // 같은 평가의 이력은 10분에 1개까지
const VERSION_KEEP    = 50;               // 평가당 이력 최대 개수
const PAGE_SIZE       = 20;
const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
const MAX_PHOTO_DB    = 1_900_000;        // R2 없이 D1에 저장할 때 한 장 한도(D1 한 줄 약 2MB)
const MAX_RECORD_LEN  = 1_800_000;        // D1 한 줄 한도(약 2MB) 아래로

/* ── 공통 ── */
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});
const fail = (status, error) => json({ error }, status);

/* ── Access 토큰 확인 ── */
let _certs = null, _certsAt = 0;
function b64urlBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64urlJson = s => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

async function accessKeys(team, force) {
  if (!force && _certs && Date.now() - _certsAt < 3600_000) return _certs;
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error('certs ' + res.status);
  _certs = (await res.json()).keys || [];
  _certsAt = Date.now();
  return _certs;
}

/* ── 팀 비밀번호 로그인 ── */
const SESSION_DAYS  = 30;
const COOKIE        = 'cosmedb_s';
const FAIL_LIMIT    = 10;
const FAIL_WINDOW   = 15 * 60 * 1000;
const enc = new TextEncoder();
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode('cosmedb-session:' + secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a[i] ^ b[i];
  return x === 0;
}
function cleanDevice(s) {
  return String(s || '').replace(/[\u0000-\u001f<>"'&]/g, '').trim().slice(0, 30) || '이름 없는 기기';
}
function readCookie(request, name) {
  const all = request.headers.get('Cookie') || '';
  for (const part of all.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return '';
}
async function verifySession(request, env) {
  const tok = readCookie(request, COOKIE);
  const [body, sig] = tok.split('.');
  if (!body || !sig) return null;
  try {
    const want = await hmac(env.TEAM_PASSWORD, body);
    if (!sameBytes(want, b64urlBytes(sig))) return null;
    const p = b64urlJson(body);
    if (!p.exp || p.exp < Date.now()) return null;
    return { email: cleanDevice(p.d), exp: p.exp };
  } catch (e) { return null; }
}
function sessionCookie(value, maxAge) {
  return `${COOKIE}=${value}; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

async function login(request, env) {
  if (!env.TEAM_PASSWORD) return fail(503, '서버 설정이 끝나지 않았습니다 (TEAM_PASSWORD)');
  if (!env.DB) return fail(503, '서버 설정이 끝나지 않았습니다 (DB 바인딩)');
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS login_attempts (ip TEXT PRIMARY KEY, fails INTEGER NOT NULL, first_ts INTEGER NOT NULL)').run();
  const now = Date.now();
  const row = await env.DB.prepare('SELECT fails, first_ts FROM login_attempts WHERE ip = ?').bind(ip).first();
  if (row && now - row.first_ts < FAIL_WINDOW && row.fails >= FAIL_LIMIT) {
    const min = Math.ceil((FAIL_WINDOW - (now - row.first_ts)) / 60000);
    return json({ error: `비밀번호를 여러 번 틀렸습니다. ${min}분 뒤에 다시 시도하세요.`, auth: 'password' }, 429);
  }
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const given = String(body.password || '');
  // 길이 차이로 정답을 짐작하지 못하게 둘 다 HMAC 값으로 바꿔 비교
  const ok = given.length > 0 && sameBytes(await hmac(env.TEAM_PASSWORD, 'pw:' + given), await hmac(env.TEAM_PASSWORD, 'pw:' + env.TEAM_PASSWORD));
  if (!ok) {
    if (row && now - row.first_ts < FAIL_WINDOW) await env.DB.prepare('UPDATE login_attempts SET fails = fails + 1 WHERE ip = ?').bind(ip).run();
    else await env.DB.prepare('INSERT OR REPLACE INTO login_attempts (ip, fails, first_ts) VALUES (?, 1, ?)').bind(ip, now).run();
    return json({ error: '비밀번호가 맞지 않습니다.', auth: 'password' }, 401);
  }
  if (row) await env.DB.prepare('DELETE FROM login_attempts WHERE ip = ?').bind(ip).run();
  const device = cleanDevice(body.device);
  const res = json({ ok: true, email: device, auth: 'password' });
  await issueSession(res, env, device);
  return res;
}
async function issueSession(res, env, device) {
  const payload = b64url(enc.encode(JSON.stringify({ d: device, exp: Date.now() + SESSION_DAYS * 86400_000 })));
  const sig = b64url(await hmac(env.TEAM_PASSWORD, payload));
  res.headers.append('Set-Cookie', sessionCookie(payload + '.' + sig, SESSION_DAYS * 86400));
}

function useAccess(env) { return !!(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD); }

async function authenticate(request, env) {
  if (env.DEV_NO_AUTH === '1') return { email: 'dev@local' };
  if (useAccess(env)) return verifyAccess(request, env);
  if (env.TEAM_PASSWORD) return verifySession(request, env);
  return { misconfigured: true };
}

async function verifyAccess(request, env) {
  const team = (env.ACCESS_TEAM_DOMAIN || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const aud  = env.ACCESS_AUD || '';
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header  = b64urlJson(parts[0]);
    const payload = b64urlJson(parts[1]);
    if (header.alg !== 'RS256') return null;
    let keys = await accessKeys(team);
    let jwk = keys.find(k => k.kid === header.kid);
    if (!jwk) { keys = await accessKeys(team, true); jwk = keys.find(k => k.kid === header.kid); }
    if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]),
      new TextEncoder().encode(parts[0] + '.' + parts[1]));
    if (!ok) return null;
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    const now = Math.floor(Date.now() / 1000);
    if (!auds.includes(aud)) return null;
    if (payload.exp && payload.exp < now) return null;
    if (payload.nbf && payload.nbf > now + 60) return null;
    if (payload.iss && payload.iss !== `https://${team}`) return null;
    if (!payload.email) return null;
    return { email: String(payload.email).toLowerCase() };
  } catch (e) {
    return null;
  }
}

/* ── 평가 ── */
const ID_RE   = /^[A-Za-z0-9_.:-]{1,80}$/;
const HASH_RE = /^[a-f0-9]{64}$/;

function rowOut(r) {
  return {
    id: r.id,
    data: r.deleted_at ? null : JSON.parse(r.data),
    updatedAt: r.updated_at,
    updatedBy: r.updated_by,
    serverTs: r.server_ts,
    deletedAt: r.deleted_at || null,
  };
}

async function purgeTrash(env) {
  const cut = Date.now() - TRASH_DAYS * 86400_000;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM evaluation_versions WHERE eval_id IN (SELECT id FROM evaluations WHERE deleted_at IS NOT NULL AND deleted_at < ?)').bind(cut),
    env.DB.prepare('DELETE FROM evaluations WHERE deleted_at IS NOT NULL AND deleted_at < ?').bind(cut),
  ]);
}

async function saveVersion(env, evalId, data, updatedAt, updatedBy, reason, force) {
  if (!force) {
    const last = await env.DB.prepare('SELECT saved_ts, updated_by FROM evaluation_versions WHERE eval_id = ? ORDER BY saved_ts DESC LIMIT 1').bind(evalId).first();
    if (last && Date.now() - last.saved_ts < VERSION_GAP_MS && last.updated_by === updatedBy) return;
  }
  await env.DB.batch([
    env.DB.prepare('INSERT INTO evaluation_versions (eval_id, data, updated_at, updated_by, saved_ts, reason) VALUES (?,?,?,?,?,?)')
      .bind(evalId, data, updatedAt, updatedBy, Date.now(), reason),
    env.DB.prepare('DELETE FROM evaluation_versions WHERE eval_id = ? AND vid NOT IN (SELECT vid FROM evaluation_versions WHERE eval_id = ? ORDER BY saved_ts DESC LIMIT ?)')
      .bind(evalId, evalId, VERSION_KEEP),
  ]);
}

async function listRecords(env, url) {
  const since = Number(url.searchParams.get('since')) || 0;
  const { results } = await env.DB.prepare(
    'SELECT * FROM evaluations WHERE server_ts > ? ORDER BY server_ts ASC LIMIT ?'
  ).bind(since, PAGE_SIZE + 1).all();
  const more = results.length > PAGE_SIZE;
  const page = results.slice(0, PAGE_SIZE);
  // 무료 요금제 CPU 한도(요청당 약 10ms)를 넘지 않게, 저장된 JSON 문자열을 다시 파싱하지 않고 그대로 이어 붙인다
  const parts = page.map(r => '{"id":' + JSON.stringify(r.id)
    + ',"data":' + (r.deleted_at ? 'null' : r.data)
    + ',"updatedAt":' + JSON.stringify(r.updated_at) + ',"updatedBy":' + JSON.stringify(r.updated_by)
    + ',"serverTs":' + Number(r.server_ts) + ',"deletedAt":' + (r.deleted_at ? Number(r.deleted_at) : 'null') + '}');
  const next = page.length ? Number(page[page.length - 1].server_ts) : since;
  return new Response('{"records":[' + parts.join(',') + '],"more":' + more + ',"next":' + next + '}', {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

async function putRecord(env, id, request, user) {
  let body;
  try { body = await request.json(); } catch (e) { return fail(400, 'JSON 형식 오류'); }
  const data = body && body.data;
  const updatedAt = String((body && body.updatedAt) || '');
  if (!data || typeof data !== 'object' || data.id !== id) return fail(400, '평가 데이터가 올바르지 않습니다');
  if (!updatedAt || isNaN(Date.parse(updatedAt))) return fail(400, 'updatedAt 누락');
  const text = JSON.stringify(data);
  if (text.length > MAX_RECORD_LEN) return fail(413, '평가 데이터가 너무 큽니다');

  const cur = await env.DB.prepare('SELECT * FROM evaluations WHERE id = ?').bind(id).first();
  // 서버에 더 최근 저장본이 있으면 덮어쓰지 않고, 보낸 내용은 이력에 남긴다
  if (cur && !cur.deleted_at && Date.parse(cur.updated_at) > Date.parse(updatedAt)) {
    await saveVersion(env, id, text, updatedAt, user.email, 'conflict', true);
    return json({ ok: false, conflict: true, record: rowOut(cur) });
  }
  // 다른 기기에서 삭제한 뒤에 도착한, 삭제 이전의 수정분 → 되살리지 않고 이력에만 남긴다
  if (cur && cur.deleted_at && Date.parse(updatedAt) < cur.deleted_at) {
    await saveVersion(env, id, text, updatedAt, user.email, 'conflict', true);
    return json({ ok: false, deleted: true, record: rowOut(cur) });
  }
  if (cur && !cur.deleted_at && cur.updated_at === updatedAt) {
    return json({ ok: true, record: rowOut(cur) });   // 같은 내용 재전송
  }
  if (cur && !cur.deleted_at) await saveVersion(env, id, cur.data, cur.updated_at, cur.updated_by, 'save', false);

  const ts = Date.now();
  await env.DB.prepare(
    `INSERT INTO evaluations (id, company, visit_date, data, updated_at, updated_by, server_ts, deleted_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL)
     ON CONFLICT(id) DO UPDATE SET company=?2, visit_date=?3, data=?4, updated_at=?5, updated_by=?6, server_ts=?7, deleted_at=NULL`
  ).bind(id, String(data.companyName || ''), String(data.visitDate || ''), text, updatedAt, user.email, ts).run();
  return json({ ok: true, record: { id, updatedAt, updatedBy: user.email, serverTs: ts, deletedAt: null } });
}

async function deleteRecord(env, id, user) {
  const cur = await env.DB.prepare('SELECT id, data, updated_at, updated_by, deleted_at FROM evaluations WHERE id = ?').bind(id).first();
  if (!cur) return json({ ok: true });
  if (cur.deleted_at) return json({ ok: true });
  const ts = Date.now();
  await saveVersion(env, id, cur.data, cur.updated_at, cur.updated_by, 'delete', true);
  await env.DB.prepare('UPDATE evaluations SET deleted_at = ?, server_ts = ?, updated_by = ? WHERE id = ?')
    .bind(ts, ts, user.email, id).run();
  return json({ ok: true });
}

async function restoreRecord(env, id, user) {
  const ts = Date.now();
  const r = await env.DB.prepare('UPDATE evaluations SET deleted_at = NULL, server_ts = ?, updated_by = ? WHERE id = ? AND deleted_at IS NOT NULL')
    .bind(ts, user.email, id).run();
  return json({ ok: true, restored: (r.meta && r.meta.changes) || 0 });
}

async function listTrash(env) {
  await purgeTrash(env);
  const { results } = await env.DB.prepare(
    'SELECT id, company, visit_date, updated_by, deleted_at FROM evaluations WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC'
  ).all();
  return json({ items: results.map(r => ({
    id: r.id, companyName: r.company, visitDate: r.visit_date, deletedBy: r.updated_by,
    deletedAt: r.deleted_at, purgeAt: r.deleted_at + TRASH_DAYS * 86400_000,
  })) });
}

async function listVersions(env, id) {
  const { results } = await env.DB.prepare(
    'SELECT vid, updated_at, updated_by, saved_ts, reason FROM evaluation_versions WHERE eval_id = ? ORDER BY saved_ts DESC'
  ).bind(id).all();
  return json({ items: results.map(r => ({ vid: r.vid, updatedAt: r.updated_at, updatedBy: r.updated_by, savedTs: r.saved_ts, reason: r.reason })) });
}

async function getVersion(env, vid) {
  const r = await env.DB.prepare('SELECT * FROM evaluation_versions WHERE vid = ?').bind(vid).first();
  if (!r) return fail(404, '이력이 없습니다');
  return json({ vid: r.vid, evalId: r.eval_id, data: JSON.parse(r.data), updatedAt: r.updated_at, updatedBy: r.updated_by, savedTs: r.saved_ts });
}

/* ── 사진 (R2) ── */
async function sha256Hex(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
}

async function putPhoto(env, hash, request, user) {
  const type = (request.headers.get('Content-Type') || '').split(';')[0].trim();
  if (!/^image\/(jpeg|png|webp|gif)$/.test(type)) return fail(415, '이미지 형식만 저장할 수 있습니다');
  const r2 = !!env.PHOTOS;
  const exists = r2 ? await env.PHOTOS.head(hash)
                    : await env.DB.prepare('SELECT 1 AS x FROM photo_blobs WHERE key = ?').bind(hash).first();
  if (exists) return json({ ok: true, existed: true });
  const buf = await request.arrayBuffer();
  if (!buf.byteLength || buf.byteLength > (r2 ? MAX_PHOTO_BYTES : MAX_PHOTO_DB)) return fail(413, '사진 크기가 올바르지 않습니다');
  if (await sha256Hex(buf) !== hash) return fail(400, '사진 확인값이 맞지 않습니다');
  if (r2) await env.PHOTOS.put(hash, buf, { httpMetadata: { contentType: type } });
  else await env.DB.prepare('INSERT OR IGNORE INTO photo_blobs (key, content_type, data) VALUES (?,?,?)').bind(hash, type, buf).run();
  await env.DB.prepare('INSERT OR IGNORE INTO photos (key, size, content_type, created_by, created_ts) VALUES (?,?,?,?,?)')
    .bind(hash, buf.byteLength, type, user.email, Date.now()).run();
  return json({ ok: true });
}

// 여러 사진이 이미 올라와 있는지 한 번에 확인 (D1 한 질의의 값 한도 100개 아래로)
async function checkPhotos(env, request) {
  let body = null;
  try { body = await request.json(); } catch (e) {}
  const hashes = body && Array.isArray(body.hashes) ? body.hashes : null;
  if (!hashes || !hashes.length || hashes.length > 90 || !hashes.every(h => typeof h === 'string' && HASH_RE.test(h))) return fail(400, '잘못된 사진 목록');
  const { results } = await env.DB.prepare(`SELECT key FROM photo${env.PHOTOS ? 's' : '_blobs'} WHERE key IN (${hashes.map(() => '?').join(',')})`).bind(...hashes).all();
  return json({ have: results.map(r => r.key) });
}

async function getPhoto(env, hash) {
  const cache = 'private, max-age=31536000, immutable';
  if (env.PHOTOS) {
    const obj = await env.PHOTOS.get(hash);
    if (obj) return new Response(obj.body, { headers: {
      'Content-Type': (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream', 'Cache-Control': cache } });
  }
  // R2가 없거나(또는 R2 도입 전에 D1에 저장된 사진) → D1에서 찾기
  const row = await env.DB.prepare('SELECT content_type, data FROM photo_blobs WHERE key = ?').bind(hash).first();
  if (!row) return fail(404, '사진이 없습니다');
  return new Response(new Uint8Array(row.data), { headers: { 'Content-Type': row.content_type || 'application/octet-stream', 'Cache-Control': cache } });
}

/* ── 라우터 ── */
export async function onRequest(context) {
  const { request, env, params } = context;
  const url  = new URL(request.url);
  const seg  = Array.isArray(params.path) ? params.path : (params.path ? [params.path] : []);
  const m    = request.method;

  const auth = useAccess(env) ? 'access' : 'password';

  // 다른 사이트에서 로그인 쿠키를 이용해 쓰기 요청을 보내지 못하게 막는다
  if (m !== 'GET' && m !== 'HEAD') {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return fail(403, '허용되지 않은 출처');
  }
  if (seg[0] === 'login' && m === 'POST' && auth === 'password') {
    try { return await login(request, env); } catch (e) { return fail(500, '서버 오류: ' + (e && e.message ? e.message : e)); }
  }
  if (seg[0] === 'logout' && m === 'POST') {
    const res = json({ ok: true });
    res.headers.append('Set-Cookie', sessionCookie('', 0));
    return res;
  }

  const user = await authenticate(request, env);
  if (user && user.misconfigured) return fail(503, '서버 설정이 끝나지 않았습니다 (TEAM_PASSWORD)');
  if (!user) return json({ error: '로그인이 필요합니다', auth }, 401);
  if (!env.DB) return fail(503, '서버 설정이 끝나지 않았습니다 (DB 바인딩)');

  try {
    const [a, b, c] = seg;
    if (a === 'me' && m === 'GET') {
      const res = json({ email: user.email, auth, trashDays: TRASH_DAYS });
      // 계속 쓰는 기기는 다시 로그인하지 않게, 발급 후 하루가 지났으면 30일을 새로 준다
      if (auth === 'password' && user.exp && user.exp - Date.now() < (SESSION_DAYS - 1) * 86400_000) await issueSession(res, env, user.email);
      return res;
    }

    if (a === 'records') {
      if (!b && m === 'GET') return listRecords(env, url);
      if (b && !ID_RE.test(b)) return fail(400, '잘못된 id');
      if (b && !c && m === 'PUT')    return putRecord(env, b, request, user);
      if (b && !c && m === 'DELETE') return deleteRecord(env, b, user);
      if (b && c === 'restore'  && m === 'POST') return restoreRecord(env, b, user);
      if (b && c === 'versions' && m === 'GET')  return listVersions(env, b);
    }
    if (a === 'versions' && b && m === 'GET') {
      const vid = Number(b);
      if (!Number.isInteger(vid) || vid <= 0) return fail(400, '잘못된 이력 번호');
      return getVersion(env, vid);
    }
    if (a === 'trash' && m === 'GET') return listTrash(env);
    if (a === 'photos' && b === 'check' && m === 'POST') return checkPhotos(env, request);
    if (a === 'photos' && b) {
      if (!HASH_RE.test(b)) return fail(400, '잘못된 사진 키');
      if (m === 'PUT') return putPhoto(env, b, request, user);
      if (m === 'GET') return getPhoto(env, b);
      if (m === 'HEAD') {   // 이미 올라간 사진인지 확인 (다시 보내지 않으려고)
        const has = env.PHOTOS ? await env.PHOTOS.head(b)
          : await env.DB.prepare('SELECT 1 AS x FROM photo_blobs WHERE key = ?').bind(b).first();
        return new Response(null, { status: has ? 200 : 404, headers: { 'Cache-Control': 'no-store' } });
      }
    }
    return fail(404, '없는 경로');
  } catch (e) {
    return fail(500, '서버 오류: ' + (e && e.message ? e.message : e));
  }
}
