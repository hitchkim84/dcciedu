// 서버 함수(proxy.js) 단위 테스트: Supabase와 Cloudflare를 흉내 낸 가짜(mock)로 돌린다. Run: node --test tests/proxy.test.js
// 주의: 여기의 '권한 없음' 결과는 가짜 DB가 흉내 낸 것이라 실제 RLS·MFA·동시성을 증명하지 않는다.
//   실제 PostgreSQL에서 확인하는 테스트는 tests/db/run.sh, 운영 DB 상태는 sql/check_security.sql로 확인한다.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const Module = require('module');
const path = require('path');

const COURSE_ID = '11111111-1111-4111-8111-111111111111';
const FULL_ID = '22222222-2222-4222-8222-222222222222';

let db;
let outboundCalls;
let viewExists;

function resetDb() {
  db = {
    courses: [
      { id: COURSE_ID, title: '세무회계 실무', capacity: 2, deadline: null, payment_info: '무료|||' },
      { id: FULL_ID, title: '인사노무 실무', capacity: 1, deadline: null, payment_info: '' }
    ],
    education_apply: [
      { id: 'a-full', course_id: FULL_ID, req_id: 'x', name: '기존', company: 'A', email: 'a@a', phone: '010', agree_privacy: true, sync_status: 'success' }
    ],
    admin_access_log: [],
    daily_visits: 0,
    member_companies: []
  };
  visitClientKeys = [];
  visitSources = [];
  visitFromMissing = false;
  outboundCalls = [];
  outboundBodies = [];
  solapiMode = 'ok';
  solapiRequests = [];
  lookupCount = {};
  accessLogFail = false;
  lastRpcClientKey = null;
  lastLookupClientKey = null;
  viewExists = true;
}

// ---- Supabase fake -------------------------------------------------------
// JWT 형태의 가짜 토큰. who=admin/user, aal=aal1(비밀번호만)/aal2(OTP까지)
function fakeJwt(payload) {
  return 'h.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.s';
}
function claimsOf(token) {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); } catch (e) { return {}; }
}
const ADMIN_TOKEN = fakeJwt({ who: 'admin', aal: 'aal2' });
const ADMIN_AAL1_TOKEN = fakeJwt({ who: 'admin', aal: 'aal1' });
const USER_TOKEN = fakeJwt({ who: 'user', aal: 'aal2' });
const STAFF_TOKEN = fakeJwt({ who: 'staff', aal: 'aal2' });
const STAFF_AAL1_TOKEN = fakeJwt({ who: 'staff', aal: 'aal1' });

function roleOf(client) {
  if (client.key === 'service') return 'service';
  const auth = client.headers.Authorization || '';
  const who = claimsOf(auth.replace('Bearer ', '')).who;
  if (who === 'admin') return 'admin';
  if (who === 'staff') return 'staff';
  if (who === 'user') return 'authenticated';
  return 'anon';
}

// sql/12·14 흉내: 명단 조회는 슈퍼관리자·일반관리자, 쓰기는 슈퍼관리자만, 접속 기록은 서버 키만
function canRead(role, table) {
  if (table === 'courses' || table === 'public_courses') return true;
  if (table === 'admin_access_log') return role === 'service';
  if (table === 'member_companies') return role === 'admin'; // sql/16: 슈퍼관리자(aal2)만
  return role === 'admin' || role === 'staff' || role === 'service';
}
function canWrite(role, table) {
  if (table === 'admin_access_log') return role === 'service';
  if (table === 'member_companies') return role === 'admin';
  return role === 'admin' || role === 'service';
}

function makeQuery(client, table) {
  const q = { op: 'select', filters: [], cols: '*', lim: null, single: null, returning: false };
  const role = roleOf(client);
  const api = {
    select(cols, opts) { if (q.op === 'select') { q.cols = cols || '*'; q.count = opts && opts.count; } else q.returning = true; return api; },
    insert(rows) { q.op = 'insert'; q.rows = rows; return api; },
    update(fields) { q.op = 'update'; q.fields = fields; return api; },
    delete() { q.op = 'delete'; return api; },
    eq(k, v) { q.filters.push([k, v]); return api; },
    in(k, vs) { q.filters.push([k, vs, 'in']); return api; },
    order() { return api; },
    limit(n) { q.lim = n; return api; },
    single() { q.single = 'single'; return api; },
    maybeSingle() { q.single = 'maybe'; return api; },
    then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); }
  };
  const match = row => q.filters.every(([k, v, op]) => (op === 'in' ? v.includes(row[k]) : row[k] === v));

  function embed(row) {
    const out = { ...row };
    if (q.cols.includes('education_apply(')) {
      out.education_apply = canRead(role, 'education_apply') ? db.education_apply.filter(a => a.course_id === row.id) : [];
    }
    if (q.cols.includes('courses(')) {
      const c = db.courses.find(c => c.id === row.course_id);
      out.courses = c ? { title: c.title } : null;
    }
    return out;
  }

  function run() {
    if (table === 'public_courses') {
      if (!viewExists) return { data: null, error: { message: 'relation "public_courses" does not exist', code: '42P01' } };
      return { data: db.courses.map(c => ({ ...c, current: db.education_apply.filter(a => a.course_id === c.id).length })), error: null };
    }
    const rows = db[table];
    if (q.op === 'select') {
      let data = canRead(role, table) ? rows.filter(match).map(embed) : [];
      if (q.count) return { data: null, count: data.length, error: null };
      if (q.lim) data = data.slice(0, q.lim);
      if (q.single) return { data: data[0] || null, error: null };
      return { data, error: null };
    }
    if (!canWrite(role, table)) {
      if (q.op === 'insert') return { data: null, error: { message: 'new row violates row-level security policy', code: '42501' } };
      return { data: [], error: null }; // RLS silently filters UPDATE/DELETE
    }
    if (q.op === 'insert') {
      if (table === 'admin_access_log' && accessLogFail) return { data: null, error: { message: 'insert failed', code: '23514' } };
      if (table === 'member_companies' && q.rows.some(r => rows.some(x => x.biz_no === r.biz_no))) {
        return { data: null, error: { message: 'duplicate key', code: '23505' } };
      }
      const inserted = q.rows.map(r => ({ id: 'new-' + rows.length, ...r }));
      rows.push(...inserted);
      return { data: inserted, error: null };
    }
    const hit = rows.filter(match);
    // sql/12: 신청자가 있는 과정은 삭제 불가(ON DELETE RESTRICT)
    if (q.op === 'delete' && table === 'courses' && hit.some(c => db.education_apply.some(a => a.course_id === c.id))) {
      return { data: null, error: { message: 'violates foreign key constraint', code: '23503' } };
    }
    if (q.op === 'update') hit.forEach(r => Object.assign(r, q.fields));
    if (q.op === 'delete') db[table] = rows.filter(r => !match(r));
    return { data: q.returning ? hit.map(r => ({ id: r.id })) : null, error: null };
  }
  return api;
}

function raise(message) {
  return { data: null, error: { message, code: 'P0001' } };
}

let lastRpcParams = null;
let accessLogFail = false; // 시험용: 접속 기록 저장 실패 상황(표 장애 등)

// sql/24 admin_read_applications 흉내: 등급·OTP 확인 → 조회 → 접속 기록. 기록 실패 시 전체 실패(명단 안 나감)
function adminReadApplications(client, p) {
  const role = roleOf(client);
  const claims = claimsOf((client.headers.Authorization || '').replace('Bearer ', ''));
  if (!['view_list', 'download_csv', 'notice_targets'].includes(p.p_action)) return { data: null, error: { code: '22023', message: '잘못된 요청입니다.' } };
  const allowed = (role === 'admin' && claims.aal === 'aal2') || (role === 'staff' && ['view_list', 'download_csv'].includes(p.p_action));
  if (!allowed) return { data: null, error: { code: '42501', message: '권한이 없습니다.' } };
  if (p.p_action === 'download_csv' && !p.p_course_id) return { data: null, error: { code: '22023', message: '잘못된 요청입니다.' } };
  const rows = db.education_apply
    .filter(a => (!p.p_course_id || a.course_id === p.p_course_id) && (!p.p_ids || p.p_ids.includes(a.id)))
    .map(a => ({ ...a }));
  if (accessLogFail) return { data: null, error: { code: '23514', message: 'new row for relation "admin_access_log" violates check constraint' } };
  db.admin_access_log.push({
    user_id: role === 'staff' ? 'u3' : 'u1', user_email: role === 'staff' ? 'staff1@staff.dcciedu.co.kr' : '', user_role: role,
    action: p.p_action, detail: `조회 ${rows.length}건`
  });
  return { data: rows, error: null };
}
let lastRpcClientKey = null;
let lastLookupClientKey = null;
let visitClientKeys = [];
let visitSources = [];
let visitFromMissing = false;
let atomicCourseApplyHook = null; // 시험용: 신청 함수 실패 상황 흉내
function atomicCourseApply(p) {
  lastRpcParams = p;
  const existing = db.education_apply.find(a => a.req_id === p.p_req_id);
  if (existing) {
    if (existing.course_id !== p.p_course_id) return raise('요청 식별자 충돌(Collision). 비정상적인 재시도입니다.');
    return { data: existing.id, error: null };
  }
  const bizDigits = String(p.p_biz_no || '').replace(/\D/g, '');
  if (bizDigits.length !== 10) return raise('사업자등록번호 10자리를 정확히 입력해주세요.');
  const course = db.courses.find(c => c.id === p.p_course_id);
  if (!course) return raise('해당 과정을 찾을 수 없습니다.');
  if (!p.p_agree_privacy) return raise('개인정보 수집 및 이용에 동의해야 합니다.');
  const current = db.education_apply.filter(a => a.course_id === p.p_course_id).length;
  if (course.capacity > 0 && current >= course.capacity) return raise('정원이 초과되었습니다.');
  const id = 'apply-' + (db.education_apply.length + 1);
  db.education_apply.push({
    id, req_id: p.p_req_id, course_id: p.p_course_id, company: p.p_company, name: p.p_name,
    phone: p.p_phone, email: p.p_email, agree_privacy: p.p_agree_privacy, sync_status: 'pending',
    // sql/16 흉내: 회비 납부 회원사 명단에 있으면 회원사 교육비
    fee_type: db.member_companies.some(m => m.biz_no === bizDigits) ? 'member' : 'nonmember',
    applied_fee: db.member_companies.some(m => m.biz_no === bizDigits) ? (course.member_fee ?? null) : (course.nonmember_fee ?? null)
  });
  return { data: id, error: null };
}

// sql/08_lookup_applications.sql 흉내: 3가지 일치 시 과정명·일시만 반환, 같은 번호 5회 넘으면 거절
let lookupCount = {};
function lookupMyApplications(p) {
  const digits = String(p.p_phone).replace(/\D/g, '');
  lookupCount[digits] = (lookupCount[digits] || 0) + 1;
  if (lookupCount[digits] > 5) return raise('조회 요청이 많습니다. 잠시 후 다시 시도해주세요.');
  const rows = db.education_apply
    .filter(a => a.name === p.p_name && String(a.phone).replace(/\D/g, '') === digits && String(a.email).toLowerCase() === String(p.p_email).toLowerCase())
    .map(a => {
      const c = db.courses.find(c => c.id === a.course_id) || {};
      return { course_title: c.title, course_date: c.date || '', applied_at: '2026-10-01 10:00' };
    });
  return { data: rows, error: null };
}

function createClient(url, key, opts = {}) {
  const client = { key, headers: (opts.global && opts.global.headers) || {} };
  client.from = table => makeQuery(client, table);
  client.rpc = async (name, params) => {
    if (name === 'atomic_course_apply') { lastRpcClientKey = client.key; return atomicCourseApplyHook ? atomicCourseApplyHook(params) : atomicCourseApply(params); }
    if (name === 'replace_member_companies') {
      if (roleOf(client) !== 'admin') return raise('슈퍼관리자(OTP 인증)만 회원사 명단을 바꿀 수 있습니다.');
      const list = [...new Set(params.p_biz_nos.map(x => String(x).replace(/\D/g, '')).filter(x => /^\d{10}$/.test(x)))];
      db.member_companies = list.map(biz_no => ({ biz_no, created_at: '2026-10-12T00:00:00Z' }));
      return { data: list.length, error: null };
    }
    if (name === 'count_visit_from') {
      visitClientKeys.push(client.key);
      if (client.key !== 'service') return raise('permission denied for function count_visit_from');
      if (visitFromMissing) return raise('Could not find the function public.count_visit_from(p_source)');
      db.daily_visits += 1;
      visitSources.push(params.p_source);
      return { data: null, error: null };
    }
    if (name === 'count_visit') {
      visitClientKeys.push(client.key);
      if (client.key !== 'service') return raise('permission denied for function count_visit');
      db.daily_visits += 1;
      return { data: null, error: null };
    }
    if (name === 'lookup_my_applications') { lastLookupClientKey = client.key; return lookupMyApplications(params); }
    if (name === 'admin_read_applications') return adminReadApplications(client, params);
    if (name === 'daily_health_check') { healthCalls.push(client.key); return healthHook(client, params); }
    return raise('unknown rpc');
  };
  client.auth = {
    async getUser(token) {
      const who = claimsOf(token).who;
      if (who === 'admin') return { data: { user: { id: 'u1', app_metadata: { role: 'admin' } } }, error: null };
      if (who === 'user') return { data: { user: { id: 'u2', app_metadata: {} } }, error: null };
      if (who === 'staff') return { data: { user: { id: 'u3', email: 'staff1@staff.dcciedu.co.kr', app_metadata: { role: 'staff' } } }, error: null };
      return { data: { user: null }, error: { message: 'invalid token' } };
    }
  };
  return client;
}

// ---- Loading the handler with the fake -----------------------------------
const PROXY_PATH = path.join(__dirname, '..', 'netlify', 'functions', 'proxy.js');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@supabase/supabase-js') return { createClient };
  return origLoad.apply(this, arguments);
};

function loadHandler(env) {
  for (const k of ['SUPABASE_URL', 'SUPABASE_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'GOOGLE_SCRIPT_URL', 'APPS_SCRIPT_SECRET',
    'TURNSTILE_SECRET', 'TURNSTILE_DISABLED', 'TURNSTILE_HOSTNAMES',
    'SOLAPI_API_KEY', 'SOLAPI_API_SECRET', 'SOLAPI_PFID', 'SOLAPI_TEMPLATE_ID', 'SOLAPI_SENDER',
    'SOLAPI_PAY_TEMPLATE_ID', 'PAYMENT_ACCOUNT', 'SOLAPI_CANCEL_TEMPLATE_ID', 'SOLAPI_CLASS_TEMPLATE_ID', 'SOLAPI_SURVEY_TEMPLATE_ID']) delete process.env[k];
  // 운영과 같이 로봇 확인 키가 있는 상태가 기본. env에 undefined를 주면 그 값은 없는 상태로 테스트한다.
  const merged = { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_KEY: 'anon', TURNSTILE_SECRET: 'ts-secret', ...env };
  for (const [k, v] of Object.entries(merged)) if (v !== undefined) process.env[k] = v;
  delete require.cache[require.resolve(PROXY_PATH)];
  return require(PROXY_PATH).handler;
}

// 신청 정보는 DB에만 저장해야 하므로 외부로 나가는 요청은 모두 기록해 검사한다.
// Turnstile 확인 요청만 허용된다. 토큰별 가짜 응답:
//   good-token: 성공(dcciedu.co.kr, action=apply) / other-host: 다른 사이트에서 발급 / other-action: 다른 화면에서 발급
//   down: 계속 장애 / flaky: 첫 시도만 장애 / 그 밖: 실패
let outboundBodies = [];
// 솔라피(알림톡) 가짜 응답: solapiMode = 'ok' | 'fail'(HTTP 500) | 'throw'(연결 실패)
let solapiMode = 'ok';
let solapiRequests = [];
// 매일 자동 점검(sql/26) 가짜: 테스트마다 healthHook로 결과를 정한다
let healthCalls = [];
let healthHook = () => ({ data: { day: '2026-12-02', first_run_today: true, problems: [] }, error: null });
global.fetch = async (url, init = {}) => {
  outboundCalls.push(String(url));
  if (String(url).startsWith('https://api.solapi.com/')) {
    solapiRequests.push({ headers: init.headers, body: JSON.parse(init.body) });
    if (solapiMode === 'throw') throw new Error('ECONNRESET');
    const status = solapiMode === 'fail' ? 500 : 200;
    return { ok: status === 200, status, json: async () => ({}), text: async () => '{}' };
  }
  const body = init.body ? Object.fromEntries(new URLSearchParams(init.body.toString())) : {};
  outboundBodies.push(body);
  if (body.response === 'down') throw new Error('ECONNRESET');
  if (body.response === 'flaky' && outboundCalls.length === 1) throw new Error('ECONNRESET');
  const ok = ['good-token', 'flaky', 'other-host', 'other-action'].includes(body.response);
  const json = {
    success: ok,
    hostname: body.response === 'other-host' ? 'evil.example' : 'dcciedu.co.kr',
    action: body.response === 'other-action' ? 'login' : 'apply'
  };
  return { ok: true, status: 200, json: async () => json, text: async () => JSON.stringify(json) };
};

function applyForm(overrides = {}) {
  return new URLSearchParams({
    course: '세무회계 실무', course_id: COURSE_ID, bizName: '대구상사', bizNo: '123-45-67890', dept: '총무팀',
    position: '대리', name: '홍길동', phone: '010-1234-5678', email: 'hong@example.com', privacy: '동의함', captcha: 'good-token', ...overrides
  }).toString();
}

function call(handler, { method = 'GET', type = 'public', body, token, query } = {}) {
  return handler({
    httpMethod: method,
    queryStringParameters: query === undefined ? (type ? { type } : {}) : query,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: body || null,
    isBase64Encoded: false
  }).then(res => ({ ...res, json: res.body ? JSON.parse(res.body) : null }));
}

beforeEach(resetDb);

// ---- Public course list ---------------------------------------------------
test('public GET returns courses with applicant counts from public_courses view', async () => {
  const handler = loadHandler();
  const res = await call(handler);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.json[FULL_ID].current, 1);
  assert.strictEqual(res.json[COURSE_ID].current, 0);
  assert.strictEqual(res.json[COURSE_ID].cost, '무료');
  assert.ok(res.headers['Cache-Control']);
});

test('public GET falls back to plain courses when the view is missing', async () => {
  viewExists = false;
  const handler = loadHandler();
  const res = await call(handler);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.json[FULL_ID].current, 0);
});

test('public GET uses service-role counts when the key is configured', async () => {
  viewExists = false;
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const res = await call(handler);
  assert.strictEqual(res.json[FULL_ID].current, 1);
});

test('missing queryStringParameters does not crash (treated as admin -> 401)', async () => {
  const handler = loadHandler();
  const res = await call(handler, { query: null });
  assert.strictEqual(res.statusCode, 401);
});

// ---- Public application ---------------------------------------------------
test('application from index.html without action field is accepted', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm() });
  assert.strictEqual(res.statusCode, 200, res.body);
  assert.strictEqual(res.json.result, 'success');
  const row = db.education_apply.find(a => a.course_id === COURSE_ID);
  assert.ok(row);
  assert.strictEqual(row.agree_privacy, true);
  assert.strictEqual(row.company, '대구상사');
});

test('application with action=apply is accepted', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm({ action: 'apply' }) });
  assert.strictEqual(res.statusCode, 200);
});

test('JSON body is accepted too', async () => {
  const handler = loadHandler();
  const body = JSON.stringify(Object.fromEntries(new URLSearchParams(applyForm())));
  const res = await call(handler, { method: 'POST', body });
  assert.strictEqual(res.statusCode, 200);
});

test('privacy not agreed is rejected', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm({ privacy: '미동의' }) });
  assert.strictEqual(res.statusCode, 400);
  assert.match(res.json.msg, /동의/);
  assert.strictEqual(db.education_apply.length, 1);
});

test('missing required fields / bad phone are rejected without calling the DB', async () => {
  const handler = loadHandler();
  let res = await call(handler, { method: 'POST', body: applyForm({ name: '' }) });
  assert.strictEqual(res.statusCode, 400);
  res = await call(handler, { method: 'POST', body: applyForm({ phone: '12' }) });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(db.education_apply.length, 1);
});

test('course is resolved by course_id, not by title', async () => {
  db.courses.push({ id: '33333333-3333-4333-8333-333333333333', title: '세무회계 실무', capacity: 0 });
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm({ course_id: '33333333-3333-4333-8333-333333333333' }) });
  assert.strictEqual(res.statusCode, 200);
  assert.ok(db.education_apply.find(a => a.course_id === '33333333-3333-4333-8333-333333333333'));
});

test('title fallback still works when course_id is not a uuid', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm({ course_id: 'course_1' }) });
  assert.strictEqual(res.statusCode, 200);
  assert.ok(db.education_apply.find(a => a.course_id === COURSE_ID));
});

test('unknown course returns 404', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm({ course_id: '', course: '없는 과정' }) });
  assert.strictEqual(res.statusCode, 404);
});

test('full course returns the DB business message', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm({ course_id: FULL_ID }) });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(res.json.msg, '정원이 초과되었습니다.');
});

test('resubmitting the same application is idempotent', async () => {
  const handler = loadHandler();
  await call(handler, { method: 'POST', body: applyForm() });
  const res = await call(handler, { method: 'POST', body: applyForm() });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(db.education_apply.filter(a => a.course_id === COURSE_ID).length, 1);
});

test('colleagues sharing one company phone number are both registered', async () => {
  const handler = loadHandler();
  await call(handler, { method: 'POST', body: applyForm({ phone: '053-222-3109' }) });
  const res = await call(handler, { method: 'POST', body: applyForm({ phone: '053-222-3109', name: '김철수' }) });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(db.education_apply.filter(a => a.course_id === COURSE_ID).length, 2);
});

test('system DB errors are not exposed to the user', async () => {
  const handler = loadHandler();
  db.courses = null; // makes the course lookup throw inside the fake
  const res = await call(handler, { method: 'POST', body: applyForm() });
  assert.strictEqual(res.statusCode, 500);
  assert.doesNotMatch(res.json.msg, /Cannot|undefined|null/);
});

// ---- Input validation / data minimisation --------------------------------
test('too long input is rejected without calling the DB', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm({ name: '가'.repeat(51) }) });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(db.education_apply.length, 1);
});

test('invalid email is rejected', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm({ email: 'not-an-email' }) });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(db.education_apply.length, 1);
});

test('applications are not copied to an external service (only the captcha check goes out, even with an old sheet URL set)', async () => {
  const handler = loadHandler({ GOOGLE_SCRIPT_URL: 'https://script.example/exec', SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const res = await call(handler, { method: 'POST', body: applyForm() });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(outboundCalls, ['https://challenges.cloudflare.com/turnstile/v0/siteverify']);
});

test('lookup id and password hash are not stored', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm() });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(lastRpcParams.p_lookup_id, null);
  assert.strictEqual(lastRpcParams.p_lookup_password_hash, null);
});

// ---- Bot protection (honeypot + Turnstile) -------------------------------
test('honeypot field filled by a bot is rejected without saving', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm({ website: 'http://spam.example' }) });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(db.education_apply.length, 1);
});

test('without TURNSTILE_SECRET applications are refused (fail-closed) unless explicitly disabled', async () => {
  let handler = loadHandler({ TURNSTILE_SECRET: undefined });
  const res = await call(handler, { method: 'POST', body: applyForm() });
  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(db.education_apply.length, 1);
  handler = loadHandler({ TURNSTILE_SECRET: undefined, TURNSTILE_DISABLED: 'true' });
  assert.strictEqual((await call(handler, { method: 'POST', body: applyForm({ captcha: '' }) })).statusCode, 200);
  assert.deepStrictEqual(outboundCalls, []);
});

test('with TURNSTILE_SECRET: missing or failed captcha is rejected, valid captcha is saved', async () => {
  const handler = loadHandler({ TURNSTILE_SECRET: 'ts-secret' });
  assert.strictEqual((await call(handler, { method: 'POST', body: applyForm({ captcha: '' }) })).statusCode, 400);
  assert.strictEqual((await call(handler, { method: 'POST', body: applyForm({ captcha: 'bad-token' }) })).statusCode, 400);
  assert.strictEqual(db.education_apply.length, 1);
  const ok = await call(handler, { method: 'POST', body: applyForm({ captcha: 'good-token' }) });
  assert.strictEqual(ok.statusCode, 200, ok.body);
  assert.strictEqual(db.education_apply.length, 2);
});

test('captcha check sends only the token (no personal data) to Cloudflare', async () => {
  const handler = loadHandler({ TURNSTILE_SECRET: 'ts-secret' });
  await call(handler, { method: 'POST', body: applyForm({ captcha: 'good-token' }) });
  assert.deepStrictEqual(outboundCalls, ['https://challenges.cloudflare.com/turnstile/v0/siteverify']);
  assert.deepStrictEqual(Object.keys(outboundBodies[0]).sort(), ['response', 'secret']);
  assert.doesNotMatch(JSON.stringify(outboundBodies), /홍길동|010|hong@|대구상사/);
});

test('Cloudflare outage: retried once, then the application is refused (fail-closed)', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm({ captcha: 'down' }) });
  assert.strictEqual(res.statusCode, 503);
  assert.match(res.json.msg, /잠시 후/);
  assert.strictEqual(outboundCalls.length, 2);
  assert.strictEqual(db.education_apply.length, 1);
});

test('a single network blip is absorbed by the retry', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: applyForm({ captcha: 'flaky' }) });
  assert.strictEqual(res.statusCode, 200, res.body);
  assert.strictEqual(outboundCalls.length, 2);
});

test('captcha tokens issued for another hostname or another action are rejected', async () => {
  const handler = loadHandler();
  assert.strictEqual((await call(handler, { method: 'POST', body: applyForm({ captcha: 'other-host' }) })).statusCode, 400);
  assert.strictEqual((await call(handler, { method: 'POST', body: applyForm({ captcha: 'other-action' }) })).statusCode, 400);
  assert.strictEqual(db.education_apply.length, 1);
  const custom = loadHandler({ TURNSTILE_HOSTNAMES: 'evil.example' });
  assert.strictEqual((await call(custom, { method: 'POST', body: applyForm({ captcha: 'other-host' }) })).statusCode, 200);
});

test('applications use the server-only key when it is configured', async () => {
  let handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  await call(handler, { method: 'POST', body: applyForm() });
  assert.strictEqual(lastRpcClientKey, 'service');
  resetDb(); lastRpcClientKey = null;
  handler = loadHandler();
  await call(handler, { method: 'POST', body: applyForm() });
  assert.strictEqual(lastRpcClientKey, 'anon');
});

// ---- Admin: delete one application ---------------------------------------
test('OTP admin can delete one application; others cannot', async () => {
  const handler = loadHandler();
  const body = id => new URLSearchParams({ action: 'delete_application', id }).toString();
  db.education_apply[0].id = '33333333-3333-4333-8333-333333333333';
  const id = db.education_apply[0].id;

  assert.strictEqual((await call(handler, { method: 'POST', body: body(id) })).statusCode, 403); // 공개 경로
  assert.strictEqual((await call(handler, { method: 'POST', type: 'admin', token: USER_TOKEN, body: body(id) })).statusCode, 403);
  assert.strictEqual((await call(handler, { method: 'POST', type: 'admin', token: ADMIN_AAL1_TOKEN, body: body(id) })).statusCode, 403);
  assert.strictEqual((await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: body('not-a-uuid') })).statusCode, 400);
  assert.strictEqual(db.education_apply.length, 1);

  const ok = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: body(id) });
  assert.strictEqual(ok.statusCode, 200, ok.body);
  assert.strictEqual(db.education_apply.length, 0);

  const again = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: body(id) });
  assert.strictEqual(again.statusCode, 403);
});

test('admin applicant list includes the application id for deletion', async () => {
  const handler = loadHandler();
  const res = await call(handler, { type: 'admin', token: ADMIN_TOKEN });
  assert.strictEqual(res.json[FULL_ID].applicants[0].id, 'a-full');
});

// ---- Applicant self lookup ------------------------------------------------
function lookupForm(overrides = {}) {
  return new URLSearchParams({ action: 'lookup', name: '홍길동', phone: '010-1234-5678', email: 'HONG@example.com', ...overrides }).toString();
}

test('lookup returns only course title/date/applied time, never personal data', async () => {
  const handler = loadHandler();
  await call(handler, { method: 'POST', body: applyForm() });
  const before = db.education_apply.length;
  const res = await call(handler, { method: 'POST', body: lookupForm() });
  assert.strictEqual(res.statusCode, 200, res.body);
  assert.strictEqual(res.json.items.length, 1);
  assert.deepStrictEqual(Object.keys(res.json.items[0]).sort(), ['appliedAt', 'courseDate', 'courseTitle']);
  assert.strictEqual(res.json.items[0].courseTitle, '세무회계 실무');
  assert.doesNotMatch(res.body, /010|hong@|대구상사|123-45/i);
  assert.strictEqual(db.education_apply.length, before); // 조회는 신청을 만들지 않음
});

test('lookup with one wrong field returns the same empty answer', async () => {
  const handler = loadHandler();
  await call(handler, { method: 'POST', body: applyForm() });
  for (const o of [{ name: '김철수' }, { phone: '010-9999-9999' }, { email: 'x@example.com' }]) {
    const res = await call(handler, { method: 'POST', body: lookupForm(o) });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.json.items, []);
  }
});

test('lookup input is validated and repeated lookups are limited', async () => {
  const handler = loadHandler();
  assert.strictEqual((await call(handler, { method: 'POST', body: lookupForm({ email: '' }) })).statusCode, 400);
  assert.strictEqual((await call(handler, { method: 'POST', body: lookupForm({ phone: '12' }) })).statusCode, 400);
  assert.strictEqual((await call(handler, { method: 'POST', body: lookupForm({ email: 'bad' }) })).statusCode, 400);
  let last;
  for (let i = 0; i < 6; i++) last = await call(handler, { method: 'POST', body: lookupForm() });
  assert.strictEqual(last.statusCode, 429);
  assert.match(last.json.msg, /잠시 후/);
});

test('lookup uses the server-only key when it is configured (sql/13)', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  await call(handler, { method: 'POST', body: lookupForm() });
  assert.strictEqual(lastLookupClientKey, 'service');
});

test('lookup is only on the public endpoint and does not touch admin data', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', type: 'admin', token: USER_TOKEN, body: lookupForm() });
  assert.strictEqual(res.statusCode, 403);
});

// ---- Admin ---------------------------------------------------------------
test('public endpoint cannot run admin actions', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', body: new URLSearchParams({ action: 'delete_course', id: COURSE_ID }).toString() });
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual(db.courses.length, 2);
});

test('admin endpoints require a valid token', async () => {
  const handler = loadHandler();
  assert.strictEqual((await call(handler, { type: 'admin' })).statusCode, 401);
  assert.strictEqual((await call(handler, { type: 'admin', token: 'bogus' })).statusCode, 401);
});

test('admin with password only (aal1, no OTP) is refused and sees no applicants', async () => {
  const handler = loadHandler();
  const res = await call(handler, { type: 'admin', token: ADMIN_AAL1_TOKEN });
  assert.strictEqual(res.statusCode, 403);
  assert.match(res.json.msg, /2단계/);
  const del = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_AAL1_TOKEN, body: new URLSearchParams({ action: 'delete_course', id: COURSE_ID }).toString() });
  assert.strictEqual(del.statusCode, 403);
  assert.strictEqual(db.courses.length, 2);
});

test('admin GET returns applicants; logged-in non-admin is refused by the server', async () => {
  const handler = loadHandler();
  const admin = await call(handler, { type: 'admin', token: ADMIN_TOKEN });
  assert.strictEqual(admin.json[FULL_ID].applicants.length, 1);
  const user = await call(handler, { type: 'admin', token: USER_TOKEN });
  assert.strictEqual(user.statusCode, 403);
  assert.strictEqual(user.json.applicants, undefined);
});

test('admin add/update/delete course; non-admin gets 403 or error', async () => {
  const handler = loadHandler();
  const add = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: new URLSearchParams({ action: 'add_course', title: '신규', capacity: '10', cost: '무료', endDate: '2026-12-31' }).toString() });
  assert.strictEqual(add.statusCode, 200);
  db.courses.find(c => c.title === '신규').id = '44444444-4444-4444-8444-444444444444';
  const id = '44444444-4444-4444-8444-444444444444';
  assert.strictEqual(db.courses.find(c => c.id === id).end_date, '2026-12-31');

  const upd = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: new URLSearchParams({ action: 'update_course', id, title: '변경', endDate: '2026-12-31' }).toString() });
  assert.strictEqual(upd.statusCode, 200);
  assert.strictEqual(db.courses.find(c => c.id === id).title, '변경');

  const updUser = await call(handler, { method: 'POST', type: 'admin', token: USER_TOKEN, body: new URLSearchParams({ action: 'update_course', id, title: 'X', endDate: '2026-12-31' }).toString() });
  assert.strictEqual(updUser.statusCode, 403);

  const delUser = await call(handler, { method: 'POST', type: 'admin', token: USER_TOKEN, body: new URLSearchParams({ action: 'delete_course', id }).toString() });
  assert.strictEqual(delUser.statusCode, 403);

  const addUser = await call(handler, { method: 'POST', type: 'admin', token: USER_TOKEN, body: new URLSearchParams({ action: 'add_course', title: 'X', endDate: '2026-12-31' }).toString() });
  assert.strictEqual(addUser.statusCode, 403);
  assert.ok(!db.courses.find(c => c.title === 'X'));

  const del = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: new URLSearchParams({ action: 'delete_course', id }).toString() });
  assert.strictEqual(del.statusCode, 200);
  assert.ok(!db.courses.find(c => c.id === id));
});

test('course without an end date (retention basis) is refused', async () => {
  const handler = loadHandler();
  const add = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: new URLSearchParams({ action: 'add_course', title: '종료일 없음' }).toString() });
  assert.strictEqual(add.statusCode, 400);
  assert.match(add.json.msg, /종료일/);
  const bad = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: new URLSearchParams({ action: 'update_course', id: COURSE_ID, title: 'x', endDate: '12/31' }).toString() });
  assert.strictEqual(bad.statusCode, 400);
  assert.strictEqual(db.courses.length, 2);
});

test('course with applicants cannot be deleted (server check, and DB restrict as backup)', async () => {
  const handler = loadHandler();
  const del = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: new URLSearchParams({ action: 'delete_course', id: FULL_ID }).toString() });
  assert.strictEqual(del.statusCode, 409);
  assert.match(del.json.msg, /신청자가 있는 과정/);
  assert.ok(db.courses.find(c => c.id === FULL_ID));
  assert.strictEqual(db.education_apply.length, 1);
  const badId = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: new URLSearchParams({ action: 'delete_course', id: 'x' }).toString() });
  assert.strictEqual(badId.statusCode, 400);
});

test('retry_sync (old sheet re-send) is no longer accepted', async () => {
  const handler = loadHandler();
  const res = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: new URLSearchParams({ action: 'retry_sync', id: 'a-full' }).toString() });
  assert.strictEqual(res.statusCode, 400);
  assert.deepStrictEqual(outboundCalls, []);
});

test('OPTIONS preflight returns CORS headers', async () => {
  const handler = loadHandler();
  const res = await handler({ httpMethod: 'OPTIONS', queryStringParameters: null, headers: {} });
  assert.strictEqual(res.statusCode, 200);
  assert.match(res.headers['Access-Control-Allow-Headers'], /Authorization/);
});

test('admin GET formats applicant timestamps in Korea time', async () => {
  db.education_apply[0].created_at = '2026-10-01T08:22:05Z';
  const handler = loadHandler();
  const res = await call(handler, { type: 'admin', token: ADMIN_TOKEN });
  assert.strictEqual(res.json[FULL_ID].applicants[0].timestamp, '2026. 10. 01 17:22:05');
});

test('courses expose the end date to the admin page', async () => {
  db.courses[0].end_date = '2026-11-30';
  const handler = loadHandler();
  const res = await call(handler, { type: 'admin', token: ADMIN_TOKEN });
  assert.strictEqual(res.json[COURSE_ID].endDate, '2026-11-30');
});

// ---- 관리자 등급 (sql/14): 슈퍼관리자(admin) / 일반관리자(staff) ---------------
const A = (o) => new URLSearchParams(o).toString();
const IDS = ['55555555-5555-4555-8555-555555555551', '55555555-5555-4555-8555-555555555552', '55555555-5555-4555-8555-555555555553'];
function seedApps() {
  IDS.forEach((id, i) => db.education_apply.push({ id, course_id: COURSE_ID, req_id: 'r' + i, name: '시험' + i, company: 'C', email: 'e@e', phone: '010', agree_privacy: true }));
}

test('staff can view the applicant list without OTP; super admin still needs OTP', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const ok = await call(handler, { type: 'admin', token: STAFF_AAL1_TOKEN });
  assert.strictEqual(ok.statusCode, 200, ok.body);
  assert.strictEqual(ok.json[FULL_ID].applicants.length, 1);
  const admin1 = await call(handler, { type: 'admin', token: ADMIN_AAL1_TOKEN });
  assert.strictEqual(admin1.statusCode, 403);
  const del = await call(handler, { method: 'POST', type: 'admin', token: STAFF_AAL1_TOKEN, body: A({ action: 'delete_application', id: 'a-full' }) });
  assert.strictEqual(del.statusCode, 403);
});

test('staff cannot change anything (courses, deletes, bulk delete)', async () => {
  seedApps();
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const tries = [
    { action: 'add_course', title: 'X', endDate: '2026-12-31' },
    { action: 'update_course', id: COURSE_ID, title: 'X', endDate: '2026-12-31' },
    { action: 'delete_course', id: '44444444-4444-4444-8444-444444444444' },
    { action: 'delete_application', id: IDS[0] },
    { action: 'delete_applications', ids: IDS.join(',') }
  ];
  for (const t of tries) {
    const res = await call(handler, { method: 'POST', type: 'admin', token: STAFF_TOKEN, body: A(t) });
    assert.strictEqual(res.statusCode, 403, t.action);
    assert.match(res.json.msg, /슈퍼관리자/);
  }
  assert.strictEqual(db.education_apply.length, 4);
  assert.ok(!db.courses.find(c => c.title === 'X'));
});

test('super admin bulk delete: removes selected rows, validates ids and the 100 limit', async () => {
  seedApps();
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const bad = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: A({ action: 'delete_applications', ids: IDS[0] + ',not-a-uuid' }) });
  assert.strictEqual(bad.statusCode, 400);
  const many = Array.from({ length: 101 }, (_, i) => '66666666-6666-4666-8666-' + String(i).padStart(12, '0')).join(',');
  assert.strictEqual((await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: A({ action: 'delete_applications', ids: many }) })).statusCode, 400);
  assert.strictEqual((await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: A({ action: 'delete_applications', ids: '' }) })).statusCode, 400);
  assert.strictEqual(db.education_apply.length, 4);

  const ok = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: A({ action: 'delete_applications', ids: IDS.slice(0, 2).join(',') }) });
  assert.strictEqual(ok.statusCode, 200, ok.body);
  assert.strictEqual(ok.json.deleted, 2);
  assert.deepStrictEqual(db.education_apply.map(a => a.id).sort(), ['a-full', IDS[2]].sort());
});

test('bulk delete with password-only (aal1) admin is refused', async () => {
  seedApps();
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const res = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_AAL1_TOKEN, body: A({ action: 'delete_applications', ids: IDS.join(',') }) });
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual(db.education_apply.length, 4);
});

test('access log records who viewed, downloaded and deleted (via server key only)', async () => {
  seedApps();
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  await call(handler, { type: 'admin', token: STAFF_TOKEN });
  const csv = await handler({ httpMethod: 'POST', queryStringParameters: { type: 'admin' }, headers: { authorization: `Bearer ${STAFF_TOKEN}` }, body: A({ action: 'download_csv', course_id: COURSE_ID }), isBase64Encoded: false });
  assert.strictEqual(csv.statusCode, 200, csv.body);
  assert.match(csv.headers['Content-Type'], /text\/csv/);
  await call(handler, { method: 'POST', type: 'admin', token: ADMIN_TOKEN, body: A({ action: 'delete_applications', ids: IDS[0] }) });
  const log = db.admin_access_log;
  assert.deepStrictEqual(log.map(l => [l.user_role, l.action]), [['staff', 'view_list'], ['staff', 'download_csv'], ['admin', 'delete_applications']]);
  assert.strictEqual(log[0].user_email, 'staff1@staff.dcciedu.co.kr');
  assert.doesNotMatch(JSON.stringify(log), /시험0|e@e/); // 신청자 개인정보는 기록하지 않음
});

test('CSV download is refused when the access log cannot be written', async () => {
  seedApps();
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  accessLogFail = true;
  for (const token of [STAFF_TOKEN, ADMIN_TOKEN]) {
    const res = await call(handler, { method: 'POST', type: 'admin', token, body: A({ action: 'download_csv', course_id: COURSE_ID }) });
    assert.strictEqual(res.statusCode, 503);
    assert.match(res.json.msg, /다운로드/);
    assert.doesNotMatch(res.body, /시험0|e@e|check constraint|admin_access_log/); // 개인정보·DB 오류 내용 없음
  }
  assert.strictEqual(db.admin_access_log.length, 0);
});

// 보안 점검(2026-11): 접속 기록을 못 남기면 명단도 돌려주지 않는다(기록 없는 개인정보 조회 차단)
test('applicant list is withheld when the access log cannot be written', async () => {
  seedApps();
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  accessLogFail = true;
  for (const token of [STAFF_TOKEN, ADMIN_TOKEN]) {
    const res = await call(handler, { type: 'admin', token });
    assert.strictEqual(res.statusCode, 503);
    assert.match(res.json.msg, /접속 기록/);
    assert.doesNotMatch(res.body, /시험0|e@e|010-|check constraint|admin_access_log/);
  }
  accessLogFail = false;
  const ok = await call(handler, { type: 'admin', token: STAFF_TOKEN });
  assert.strictEqual(ok.statusCode, 200);
  assert.strictEqual(db.admin_access_log.filter(l => l.action === 'view_list').length, 1);
});

test('alimtalk targets are not read (nothing sent) when the access log cannot be written', async () => {
  const handler = loadHandler({ ...PAY_ENV, SOLAPI_CLASS_TEMPLATE_ID: 'TPL_CLASS' });
  const ids = payApps();
  accessLogFail = true;
  const cls = await adminPost(handler, { action: 'send_class_notice', course_id: COURSE_ID });
  assert.strictEqual(cls.statusCode, 503);
  const pay = await adminPost(handler, { action: 'send_pay_notice', ids: ids.join(',') });
  assert.strictEqual(pay.statusCode, 503);
  assert.strictEqual(solapiRequests.length, 0);
});

test('server-built CSV keeps the columns, Korean BOM and neutralises spreadsheet formulas', async () => {
  seedApps();
  db.education_apply.find(a => a.id === IDS[0]).name = '=HYPERLINK("http://evil","x")';
  db.education_apply.find(a => a.id === IDS[1]).company = ' +SUM(1,2)';
  db.education_apply.find(a => a.id === IDS[2]).dept = '＠cmd';
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const res = await handler({ httpMethod: 'POST', queryStringParameters: { type: 'admin' }, headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: A({ action: 'download_csv', course_id: COURSE_ID }), isBase64Encoded: false });
  assert.strictEqual(res.statusCode, 200);
  assert.ok(res.body.startsWith('\uFEFF'));
  const lines = res.body.slice(1).split('\r\n');
  assert.strictEqual(lines[0], ['No', '신청일시', '회사명', '사업자번호', '구분', '교육비', '입금안내', '입금확인', '출석', '교육안내', '만족도조사', '폐강안내', '부서', '직위', '성명', '연락처', '이메일', '개인정보동의'].map(x => `"${x}"`).join(','));
  assert.strictEqual(lines.length, 1 + db.education_apply.filter(a => a.course_id === COURSE_ID).length);
  assert.ok(res.body.includes(`"'=HYPERLINK(""http://evil"",""x"")"`));
  assert.ok(res.body.includes(`"' +SUM(1,2)"`));
  assert.ok(res.body.includes(`"'＠cmd"`));
  assert.doesNotMatch(res.body, /"[=+@]/); // 수식으로 시작하는 칸 없음
  const other = await handler({ httpMethod: 'POST', queryStringParameters: { type: 'admin' }, headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: A({ action: 'download_csv', course_id: 'x' }), isBase64Encoded: false });
  assert.strictEqual(other.statusCode, 400);
});

test('old log_csv action no longer exists and staff cannot call super-admin reads', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const res = await call(handler, { method: 'POST', type: 'admin', token: STAFF_TOKEN, body: A({ action: 'log_csv', course_id: COURSE_ID, count: '1' }) });
  assert.strictEqual(res.statusCode, 403);
  const anon = await call(handler, { method: 'POST', type: 'admin', body: A({ action: 'download_csv', course_id: COURSE_ID }) });
  assert.strictEqual(anon.statusCode, 401);
  const aal1 = await call(handler, { method: 'POST', type: 'admin', token: ADMIN_AAL1_TOKEN, body: A({ action: 'download_csv', course_id: COURSE_ID }) });
  assert.strictEqual(aal1.statusCode, 403);
  const user = await call(handler, { type: 'admin', token: USER_TOKEN });
  assert.strictEqual(user.statusCode, 403);
  assert.strictEqual(db.admin_access_log.length, 0);
});

test('a service key put in SUPABASE_KEY by mistake is never used or sent to the browser', async () => {
  const svcJwt = 'h.' + Buffer.from(JSON.stringify({ role: 'service_role' })).toString('base64url') + '.s';
  for (const bad of [svcJwt, 'sb_secret_abc']) {
    const handler = loadHandler({ SUPABASE_KEY: bad });
    const res = await call(handler);
    assert.strictEqual(res.statusCode, 500);
    process.env.SUPABASE_KEY = bad;
    const cfgPath = path.join(__dirname, '..', 'netlify', 'functions', 'config.js');
    delete require.cache[require.resolve(cfgPath)];
    const cfg = await require(cfgPath).handler({ httpMethod: 'GET' });
    assert.strictEqual(JSON.parse(cfg.body).supabaseKey, '');
  }
  process.env.SUPABASE_KEY = 'anon';
  const cfgPath = path.join(__dirname, '..', 'netlify', 'functions', 'config.js');
  delete require.cache[require.resolve(cfgPath)];
  const ok = await require(cfgPath).handler({ httpMethod: 'GET' });
  assert.strictEqual(JSON.parse(ok.body).supabaseKey, 'anon');
});

// ---- 신청 접수 알림톡 (솔라피) -------------------------------------------
const SOLAPI_ENV = { SUPABASE_SERVICE_ROLE_KEY: 'service', SOLAPI_API_KEY: 'k', SOLAPI_API_SECRET: 's', SOLAPI_PFID: 'pf', SOLAPI_TEMPLATE_ID: 'tpl' };

test('alimtalk: sent once after a new application, with only name/phone/course info', async () => {
  db.courses[0].date = '2026. 12. 23(수) 09:30~12:30';
  db.courses[0].place = '본관 2층';
  const handler = loadHandler(SOLAPI_ENV);
  const res = await call(handler, { method: 'POST', body: applyForm() });
  assert.strictEqual(res.statusCode, 200, res.body);
  assert.strictEqual(solapiRequests.length, 1);
  const m = solapiRequests[0].body.message;
  assert.strictEqual(m.to, '01012345678');
  assert.strictEqual(m.kakaoOptions.pfId, 'pf');
  assert.strictEqual(m.kakaoOptions.templateId, 'tpl');
  assert.strictEqual(m.kakaoOptions.disableSms, true); // 발신번호 없으면 문자 대체 안 함
  assert.deepStrictEqual(m.kakaoOptions.variables, { '#{이름}': '홍길동', '#{과정명}': '세무회계 실무', '#{교육일시}': '2026. 12. 23(수) 09:30~12:30', '#{장소}': '본관 2층' });
  assert.doesNotMatch(JSON.stringify(solapiRequests[0].body), /대구상사|123-45|hong@|총무팀/); // 회사·사업자번호·이메일·부서는 안 보냄
  assert.match(solapiRequests[0].headers.Authorization, /^HMAC-SHA256 apiKey=k, date=.+, salt=[0-9a-f]{32}, signature=[0-9a-f]{64}$/);
});

test('alimtalk: not sent again when the same application is resubmitted', async () => {
  const handler = loadHandler(SOLAPI_ENV);
  await call(handler, { method: 'POST', body: applyForm() });
  const again = await call(handler, { method: 'POST', body: applyForm() });
  assert.strictEqual(again.statusCode, 200);
  assert.strictEqual(solapiRequests.length, 1);
});

test('alimtalk: failures never break the application', async () => {
  for (const mode of ['fail', 'throw']) {
    resetDb(); solapiMode = mode;
    const handler = loadHandler(SOLAPI_ENV);
    const res = await call(handler, { method: 'POST', body: applyForm() });
    assert.strictEqual(res.statusCode, 200, mode);
    assert.strictEqual(db.education_apply.length, 2, mode);
  }
});

test('alimtalk: not sent when keys are missing, or when the application is rejected', async () => {
  let handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  assert.strictEqual((await call(handler, { method: 'POST', body: applyForm() })).statusCode, 200);
  assert.strictEqual(solapiRequests.length, 0);
  handler = loadHandler(SOLAPI_ENV);
  assert.strictEqual((await call(handler, { method: 'POST', body: applyForm({ course_id: FULL_ID }) })).statusCode, 400);
  assert.strictEqual(solapiRequests.length, 0);
});

test('alimtalk: SMS fallback only when a sender number is set', async () => {
  const handler = loadHandler({ ...SOLAPI_ENV, SOLAPI_SENDER: '053-222-3109' });
  await call(handler, { method: 'POST', body: applyForm() });
  const m = solapiRequests[0].body.message;
  assert.strictEqual(m.from, '0532223109');
  assert.strictEqual(m.kakaoOptions.disableSms, false);
});

// 접속 횟수(sql/15): 서버 키로 날짜별 숫자만 올리고, 로봇은 세지 않으며, 실패해도 홈페이지에 영향이 없다.
function visit(handler, ua, extra = {}) {
  return handler({
    httpMethod: 'POST',
    queryStringParameters: { type: 'public' },
    headers: ua === undefined ? {} : { 'user-agent': ua },
    body: new URLSearchParams({ action: 'visit', ...extra }).toString(),
    isBase64Encoded: false
  }).then(res => ({ ...res, json: JSON.parse(res.body) }));
}
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36';
const KAKAO_UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36 KAKAOTALK 10.8.0';

test('visit: counted once per call with the server key, nothing personal stored, no application created', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const before = db.education_apply.length;
  const res = await visit(handler, CHROME_UA);
  await visit(handler, KAKAO_UA);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.json.result, 'success');
  assert.strictEqual(db.daily_visits, 2);
  assert.deepStrictEqual(visitClientKeys, ['service', 'service']);
  assert.strictEqual(db.education_apply.length, before);
  assert.deepStrictEqual(outboundCalls, []);
  assert.strictEqual(res.headers['Cache-Control'], 'no-store');
});

test('visit source: from tag wins, otherwise referrer site type; only short safe names are stored', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const cases = [
    [{ from: 'news' }, CHROME_UA, 'news'],
    [{ from: 'Mail_2026-11' }, CHROME_UA, 'mail_2026-11'],
    [{ from: '<script>', ref: 'search.naver.com' }, CHROME_UA, 'naver'],
    [{ from: 'x'.repeat(21) }, CHROME_UA, 'direct'],
    [{}, CHROME_UA, 'direct'],
    [{}, KAKAO_UA, 'kakaotalk'],
    [{ ref: 'm.search.naver.com' }, CHROME_UA, 'naver'],
    [{ ref: 'www.google.co.kr' }, CHROME_UA, 'google'],
    [{ ref: 'search.daum.net' }, CHROME_UA, 'daum'],
    [{ ref: 'pf.kakao.com' }, CHROME_UA, 'kakao'],
    [{ ref: 'www.dcci.or.kr' }, CHROME_UA, 'dcci'],
    [{ ref: 'bizcampus.korcham.net' }, CHROME_UA, 'korcham'],
    [{ ref: 'dcciedu.co.kr' }, CHROME_UA, 'direct'],
    [{ ref: 'evil.dcci.or.kr.example.com' }, CHROME_UA, 'etc'],
    [{ ref: 'https://x.com/?q=홍길동' }, CHROME_UA, 'etc']
  ];
  for (const [extra, ua] of cases) assert.strictEqual((await visit(handler, ua, extra)).statusCode, 200);
  assert.deepStrictEqual(visitSources, cases.map(c => c[2]));
  assert.strictEqual(db.daily_visits, cases.length);
  assert.ok(visitClientKeys.every(k => k === 'service'));
});

test('visit source: before sql/19 the daily total is still counted', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  visitFromMissing = true;
  const res = await visit(handler, CHROME_UA, { from: 'news' });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(db.daily_visits, 1);
  assert.deepStrictEqual(visitSources, []);
});

test('visit: bots and requests without a browser are not counted', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  for (const ua of ['Googlebot/2.1 (+http://www.google.com/bot.html)', 'Mozilla/5.0 (compatible; Yeti/1.1; +http://naver.me/spd)', 'Mozilla/5.0 (compatible; Daum/4.1; +http://cs.daum.net/faq/15/4118.html?faqId=28966) Daumoa', 'curl/8.4.0', 'HeadlessChrome/129', undefined]) {
    const res = await visit(handler, ua);
    assert.strictEqual(res.statusCode, 200);
  }
  assert.strictEqual(db.daily_visits, 0);
});

test('visit: without the server key nothing is counted and the page still works', async () => {
  const handler = loadHandler({});
  const res = await visit(handler, CHROME_UA);
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(visitClientKeys, []);
  assert.strictEqual(db.daily_visits, 0);
});

// ---- 회원사 교육비 (sql/16) ----
function adminPost(handler, params, token = ADMIN_TOKEN) {
  return call(handler, { method: 'POST', type: 'admin', token, body: new URLSearchParams(params).toString() });
}

test('fee: business number is required (10 digits) and nothing is saved without it', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const before = db.education_apply.length;
  for (const bizNo of ['', '123-45-678', '12345678901', 'abc']) {
    const res = await call(handler, { method: 'POST', body: applyForm({ bizNo }) });
    assert.strictEqual(res.statusCode, 400);
    assert.match(res.json.msg, /사업자등록번호/);
  }
  assert.strictEqual(db.education_apply.length, before);
  assert.strictEqual(solapiRequests.length, 0);
});

test('fee: member company gets the member fee, others the non-member fee; only the type is returned', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  Object.assign(db.courses[0], { member_fee: 44000, nonmember_fee: 88000, capacity: 0 });
  db.member_companies.push({ biz_no: '1234567890' });
  const m = await call(handler, { method: 'POST', body: applyForm({ bizNo: '123-45-67890' }) });
  assert.strictEqual(m.statusCode, 200);
  assert.strictEqual(m.json.feeType, 'member');
  assert.deepStrictEqual(Object.keys(m.json).sort(), ['feeType', 'result']);
  const n = await call(handler, { method: 'POST', body: applyForm({ bizNo: '987-65-43210', name: '김철수', phone: '010-9999-8888' }) });
  assert.strictEqual(n.json.feeType, 'nonmember');
  const saved = db.education_apply.filter(a => a.course_id === COURSE_ID);
  assert.deepStrictEqual(saved.map(a => [a.fee_type, a.applied_fee]), [['member', 44000], ['nonmember', 88000]]);
});

test('fee: admin list shows fee type and fee; super admin can correct the type', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  Object.assign(db.courses[1], { member_fee: 55000, nonmember_fee: 110000 });
  const APP_ID = '33333333-3333-4333-8333-333333333333';
  db.education_apply[0].id = APP_ID;
  db.education_apply[0].fee_type = 'nonmember';
  db.education_apply[0].applied_fee = 110000;
  const list = await call(handler, { type: 'admin', token: ADMIN_TOKEN });
  const app = list.json[FULL_ID].applicants[0];
  assert.strictEqual(app.feeType, 'nonmember');
  assert.strictEqual(app.appliedFee, 110000);
  const fix = await adminPost(handler, { action: 'set_fee_type', id: APP_ID, feeType: 'member' });
  assert.strictEqual(fix.statusCode, 200);
  assert.deepStrictEqual([db.education_apply[0].fee_type, db.education_apply[0].applied_fee], ['member', 55000]);
  assert.ok(db.admin_access_log.some(l => l.action === 'set_fee_type'));
  assert.strictEqual((await adminPost(handler, { action: 'set_fee_type', id: APP_ID, feeType: 'vip' })).statusCode, 400);
  const staff = await adminPost(handler, { action: 'set_fee_type', id: APP_ID, feeType: 'nonmember' }, STAFF_TOKEN);
  assert.strictEqual(staff.statusCode, 403);
  assert.strictEqual(db.education_apply[0].fee_type, 'member');
});

test('attended: super admin can mark and unmark attendance; staff cannot; list shows the time', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const APP_ID = '33333333-3333-4333-8333-333333333334';
  db.education_apply[0].id = APP_ID;
  const on = await adminPost(handler, { action: 'set_attended', id: APP_ID, attended: '1' });
  assert.strictEqual(on.statusCode, 200);
  assert.ok(db.education_apply[0].attended_at);
  assert.ok(!db.education_apply[0].paid_at);
  assert.ok(db.admin_access_log.some(l => l.action === 'set_attended'));
  const list = await call(handler, { type: 'admin', token: ADMIN_TOKEN });
  assert.strictEqual(list.json[FULL_ID].applicants[0].attendedAt, on.json.attendedAt);
  for (const token of [STAFF_TOKEN, ADMIN_AAL1_TOKEN]) {
    assert.strictEqual((await adminPost(handler, { action: 'set_attended', id: APP_ID, attended: '0' }, token)).statusCode, 403);
  }
  assert.ok(db.education_apply[0].attended_at);
  assert.strictEqual((await adminPost(handler, { action: 'set_attended', id: APP_ID, attended: 'yes' })).statusCode, 400);
  assert.strictEqual((await adminPost(handler, { action: 'set_attended', id: 'bad', attended: '1' })).statusCode, 400);
  const off = await adminPost(handler, { action: 'set_attended', id: APP_ID, attended: '0' });
  assert.strictEqual(off.statusCode, 200);
  assert.strictEqual(db.education_apply[0].attended_at, null);
});

test('paid: super admin can mark and unmark payment; staff cannot; list shows the time', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const APP_ID = '33333333-3333-4333-8333-333333333334';
  db.education_apply[0].id = APP_ID;
  const on = await adminPost(handler, { action: 'set_paid', id: APP_ID, paid: '1' });
  assert.strictEqual(on.statusCode, 200);
  assert.ok(db.education_apply[0].paid_at);
  assert.ok(on.json.paidAt);
  assert.ok(db.admin_access_log.some(l => l.action === 'set_paid'));
  const list = await call(handler, { type: 'admin', token: ADMIN_TOKEN });
  assert.strictEqual(list.json[FULL_ID].applicants[0].paidAt, on.json.paidAt);
  const staff = await adminPost(handler, { action: 'set_paid', id: APP_ID, paid: '0' }, STAFF_TOKEN);
  assert.strictEqual(staff.statusCode, 403);
  assert.ok(db.education_apply[0].paid_at);
  assert.strictEqual((await adminPost(handler, { action: 'set_paid', id: APP_ID, paid: 'yes' })).statusCode, 400);
  assert.strictEqual((await adminPost(handler, { action: 'set_paid', id: 'bad', paid: '1' })).statusCode, 400);
  const off = await adminPost(handler, { action: 'set_paid', id: APP_ID, paid: '0' });
  assert.strictEqual(off.statusCode, 200);
  assert.strictEqual(db.education_apply[0].paid_at, null);
  assert.strictEqual(off.json.paidAt, '');
});

test('fee: member list replace/add/check/delete is super admin only; logs never hold full numbers', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const rep = await adminPost(handler, { action: 'member_replace', bizNos: '123-45-67890,1112233333,bad,1234567890' });
  assert.strictEqual(rep.statusCode, 200);
  assert.strictEqual(rep.json.count, 2);
  const info = await adminPost(handler, { action: 'member_info' });
  assert.strictEqual(info.json.count, 2);
  assert.strictEqual((await adminPost(handler, { action: 'member_check', bizNo: '111-22-33333' })).json.exists, true);
  assert.strictEqual((await adminPost(handler, { action: 'member_add', bizNo: '555-55-55555' })).statusCode, 200);
  assert.strictEqual((await adminPost(handler, { action: 'member_add', bizNo: '555-55-55555' })).json.already, true);
  assert.strictEqual((await adminPost(handler, { action: 'member_delete', bizNo: '1112233333' })).json.deleted, 1);
  assert.deepStrictEqual(db.member_companies.map(m => m.biz_no).sort(), ['1234567890', '5555555555']);
  assert.strictEqual((await adminPost(handler, { action: 'member_add', bizNo: '123' })).statusCode, 400);
  assert.strictEqual((await adminPost(handler, { action: 'member_replace', bizNos: 'x,y' })).statusCode, 400);
  for (const action of ['member_info', 'member_check', 'member_add', 'member_delete', 'member_replace']) {
    assert.strictEqual((await adminPost(handler, { action, bizNo: '5555555555', bizNos: '9999999999' }, STAFF_TOKEN)).statusCode, 403);
    assert.strictEqual((await adminPost(handler, { action, bizNo: '5555555555', bizNos: '9999999999' }, ADMIN_AAL1_TOKEN)).statusCode, 403);
  }
  assert.deepStrictEqual(db.member_companies.map(m => m.biz_no).sort(), ['1234567890', '5555555555']);
  const logText = JSON.stringify(db.admin_access_log);
  assert.ok(!logText.includes('5555555555') && !logText.includes('1234567890'));
});

test('fee: course fees are saved as numbers; invalid fee text is refused', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const base = { action: 'add_course', title: '새 과정', endDate: '2026-12-31', cost: '', paymentInfo: '' };
  const ok = await adminPost(handler, { ...base, memberFee: '44,000', nonmemberFee: '88000' });
  assert.strictEqual(ok.statusCode, 200);
  const c = db.courses.find(x => x.title === '새 과정');
  assert.deepStrictEqual([c.member_fee, c.nonmember_fee], [44000, 88000]);
  const empty = await adminPost(handler, { ...base, title: '무료 과정', memberFee: '', nonmemberFee: '' });
  assert.strictEqual(empty.statusCode, 200);
  assert.deepStrictEqual([db.courses.find(x => x.title === '무료 과정').member_fee], [null]);
  assert.strictEqual((await adminPost(handler, { ...base, memberFee: '4만원' })).statusCode, 400);
  const pub = await call(handler, {});
  assert.strictEqual(pub.json[c.id].memberFee, 44000);
  assert.strictEqual(pub.json[c.id].nonmemberFee, 88000);
});

// ---- 교육비 입금 안내 알림톡 ----
const PAY_ENV = { SUPABASE_SERVICE_ROLE_KEY: 'service', SOLAPI_API_KEY: 'k', SOLAPI_API_SECRET: 's', SOLAPI_PFID: 'pf',
  SOLAPI_PAY_TEMPLATE_ID: 'TPL_PAY', PAYMENT_ACCOUNT: '대구은행 000-00-000000 대구상공회의소' };
function payApps() {
  const A = '44444444-4444-4444-8444-00000000000';
  Object.assign(db.courses[0], { date: '2026. 11. 12(목) 09:30~12:30', member_fee: 44000, nonmember_fee: 88000 });
  db.education_apply.push(
    { id: A + '1', course_id: COURSE_ID, name: '회원', phone: '010-1111-2222', fee_type: 'member', applied_fee: 44000 },
    { id: A + '2', course_id: COURSE_ID, name: '비회원', phone: '010-3333-4444', fee_type: 'nonmember', applied_fee: 88000 },
    { id: A + '3', course_id: COURSE_ID, name: '미확인', phone: '010-5555-6666', fee_type: null, applied_fee: null },
    { id: A + '4', course_id: COURSE_ID, name: '보냄', phone: '010-7777-8888', fee_type: 'member', applied_fee: 44000, pay_notice_sent_at: '2026-10-13T00:00:00Z' });
  return [1, 2, 3, 4].map(i => A + i);
}

test('pay notice: sends fee, type, account and due date (day before class); skips unknown fee and already-sent', async () => {
  const handler = loadHandler(PAY_ENV);
  const ids = payApps();
  const res = await adminPost(handler, { action: 'send_pay_notice', ids: ids.join(',') });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual([res.json.sent, res.json.failed, res.json.skipped.noFee, res.json.skipped.already], [2, 0, 1, 1]);
  const msgs = solapiRequests.map(r => r.body.message);
  assert.ok(msgs.every(m => m.kakaoOptions.templateId === 'TPL_PAY'));
  const v = msgs.find(m => m.to === '01011112222').kakaoOptions.variables;
  assert.deepStrictEqual(v, { '#{이름}': '회원', '#{과정명}': '세무회계 실무', '#{교육일시}': '2026. 11. 12(목) 09:30~12:30',
    '#{교육비}': '44,000원', '#{구분}': '회원사', '#{입금계좌}': '대구은행 000-00-000000 대구상공회의소', '#{입금기한}': '2026. 11. 11(수)' });
  assert.strictEqual(msgs.find(m => m.to === '01033334444').kakaoOptions.variables['#{교육비}'], '88,000원');
  assert.ok(db.education_apply.find(a => a.id === ids[0]).pay_notice_sent_at);
  assert.ok(!db.education_apply.find(a => a.id === ids[2]).pay_notice_sent_at);
  const log = db.admin_access_log.find(l => l.action === 'send_pay_notice');
  assert.ok(log && !JSON.stringify(log).includes('010'));
  // 다시 보내기는 force=1일 때만
  solapiRequests = [];
  const again = await adminPost(handler, { action: 'send_pay_notice', ids: ids[0] });
  assert.deepStrictEqual([again.json.sent, again.json.skipped.already], [0, 1]);
  const forced = await adminPost(handler, { action: 'send_pay_notice', ids: ids[0], force: '1' });
  assert.strictEqual(forced.json.sent, 1);
});

test('pay notice: super admin only, needs template and account, failures are reported and not marked', async () => {
  let handler = loadHandler(PAY_ENV);
  const ids = payApps();
  for (const token of [STAFF_TOKEN, ADMIN_AAL1_TOKEN]) {
    assert.strictEqual((await adminPost(handler, { action: 'send_pay_notice', ids: ids[0] }, token)).statusCode, 403);
  }
  assert.strictEqual(solapiRequests.length, 0);
  assert.strictEqual((await adminPost(handler, { action: 'send_pay_notice', ids: 'x' })).statusCode, 400);
  handler = loadHandler({ ...PAY_ENV, PAYMENT_ACCOUNT: undefined });
  assert.strictEqual((await adminPost(handler, { action: 'send_pay_notice', ids: ids[0] })).statusCode, 503);
  handler = loadHandler(PAY_ENV);
  solapiMode = 'fail';
  const res = await adminPost(handler, { action: 'send_pay_notice', ids: ids[1] });
  assert.deepStrictEqual([res.json.sent, res.json.failed], [0, 1]);
  assert.ok(!db.education_apply.find(a => a.id === ids[1]).pay_notice_sent_at);
});

// 폐강 안내(sql/20): 한 과정의 신청자 전원에게 이름·과정명·교육일시만 보낸다. 슈퍼관리자만, 이미 보낸 신청은 force일 때만.
test('cancel notice: sends only name, course and date to every applicant of the course; skips already-sent and bad phones', async () => {
  const handler = loadHandler({ ...PAY_ENV, SOLAPI_CANCEL_TEMPLATE_ID: 'TPL_CANCEL' });
  const ids = payApps();
  db.education_apply.find(a => a.id === ids[0]).cancel_notice_sent_at = '2026-11-04T00:00:00Z';
  db.education_apply.find(a => a.id === ids[2]).phone = '12';
  const total = db.education_apply.filter(a => a.course_id === COURSE_ID).length;
  const res = await adminPost(handler, { action: 'send_cancel_notice', course_id: COURSE_ID });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual([res.json.skipped.already, res.json.skipped.badPhone], [1, 1]);
  assert.strictEqual(res.json.sent, total - 2);
  const msgs = solapiRequests.map(r => r.body.message);
  assert.ok(msgs.every(m => m.kakaoOptions.templateId === 'TPL_CANCEL'));
  const v = msgs.find(m => m.to === '01033334444').kakaoOptions.variables;
  assert.deepStrictEqual(v, { '#{이름}': '비회원', '#{과정명}': '세무회계 실무', '#{교육일시}': '2026. 11. 12(목) 09:30~12:30' });
  assert.ok(db.education_apply.find(a => a.id === ids[1]).cancel_notice_sent_at);
  assert.ok(!db.education_apply.find(a => a.id === ids[2]).cancel_notice_sent_at);
  assert.ok(db.education_apply.filter(a => a.course_id !== COURSE_ID).every(a => !a.cancel_notice_sent_at));
  const log = db.admin_access_log.find(l => l.action === 'send_cancel_notice');
  assert.ok(log && !JSON.stringify(log).includes('010'));
  solapiRequests = [];
  const again = await adminPost(handler, { action: 'send_cancel_notice', course_id: COURSE_ID });
  assert.strictEqual(again.json.sent, 0);
  const forced = await adminPost(handler, { action: 'send_cancel_notice', course_id: COURSE_ID, force: '1' });
  assert.strictEqual(forced.json.sent, total - 1);
});

test('cancel notice: super admin only, needs the template, bad course id rejected', async () => {
  let handler = loadHandler({ ...PAY_ENV, SOLAPI_CANCEL_TEMPLATE_ID: 'TPL_CANCEL' });
  payApps();
  for (const token of [STAFF_TOKEN, ADMIN_AAL1_TOKEN]) {
    assert.strictEqual((await adminPost(handler, { action: 'send_cancel_notice', course_id: COURSE_ID }, token)).statusCode, 403);
  }
  assert.strictEqual(solapiRequests.length, 0);
  assert.strictEqual((await adminPost(handler, { action: 'send_cancel_notice', course_id: 'x' })).statusCode, 400);
  handler = loadHandler({ ...PAY_ENV, SOLAPI_CANCEL_TEMPLATE_ID: undefined });
  assert.strictEqual((await adminPost(handler, { action: 'send_cancel_notice', course_id: COURSE_ID })).statusCode, 503);
  assert.strictEqual(solapiRequests.length, 0);
});

// 교육 안내(sql/21): 이름·과정명·교육일시·장소만, 폐강 안내 받은 신청은 빼고, 슈퍼관리자만
test('class notice: sends name, course, date and place; skips cancelled and already-sent applicants; super admin only', async () => {
  const handler = loadHandler({ ...PAY_ENV, SOLAPI_CLASS_TEMPLATE_ID: 'TPL_CLASS' });
  const ids = payApps();
  db.courses[0].place = '대구상공회의소 4층 중회의실3';
  db.education_apply.find(a => a.id === ids[0]).cancel_notice_sent_at = '2026-11-04T00:00:00Z';
  db.education_apply.find(a => a.id === ids[1]).class_notice_sent_at = '2026-11-09T00:00:00Z';
  const total = db.education_apply.filter(a => a.course_id === COURSE_ID).length;
  for (const token of [STAFF_TOKEN, ADMIN_AAL1_TOKEN]) {
    assert.strictEqual((await adminPost(handler, { action: 'send_class_notice', course_id: COURSE_ID }, token)).statusCode, 403);
  }
  assert.strictEqual(solapiRequests.length, 0);
  const res = await adminPost(handler, { action: 'send_class_notice', course_id: COURSE_ID });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual([res.json.skipped.cancelled, res.json.skipped.already, res.json.sent], [1, 1, total - 2]);
  const msgs = solapiRequests.map(r => r.body.message);
  assert.ok(msgs.every(m => m.kakaoOptions.templateId === 'TPL_CLASS'));
  assert.ok(!msgs.some(m => m.to === '01011112222'));
  assert.deepStrictEqual(msgs.find(m => m.to === '01055556666').kakaoOptions.variables,
    { '#{이름}': '미확인', '#{과정명}': '세무회계 실무', '#{교육일시}': '2026. 11. 12(목) 09:30~12:30', '#{장소}': '대구상공회의소 4층 중회의실3' });
  assert.ok(db.education_apply.find(a => a.id === ids[2]).class_notice_sent_at);
  assert.ok(!db.education_apply.find(a => a.id === ids[0]).class_notice_sent_at);
  assert.ok(db.admin_access_log.some(l => l.action === 'send_class_notice'));
  const noTpl = loadHandler({ ...PAY_ENV, SOLAPI_CLASS_TEMPLATE_ID: undefined });
  assert.strictEqual((await adminPost(noTpl, { action: 'send_class_notice', course_id: COURSE_ID })).statusCode, 503);
});

// 만족도 조사 안내(sql/22): 이름·과정명만, 폐강 안내 받은 신청은 빼고, 슈퍼관리자만
test('survey notice: sends only name and course; skips cancelled and already-sent applicants; super admin only', async () => {
  const handler = loadHandler({ ...PAY_ENV, SOLAPI_SURVEY_TEMPLATE_ID: 'TPL_SURVEY' });
  const ids = payApps();
  db.education_apply.find(a => a.id === ids[0]).cancel_notice_sent_at = '2026-11-04T00:00:00Z';
  db.education_apply.find(a => a.id === ids[1]).survey_notice_sent_at = '2026-11-12T03:00:00Z';
  const total = db.education_apply.filter(a => a.course_id === COURSE_ID).length;
  for (const token of [STAFF_TOKEN, ADMIN_AAL1_TOKEN]) {
    assert.strictEqual((await adminPost(handler, { action: 'send_survey_notice', course_id: COURSE_ID }, token)).statusCode, 403);
  }
  assert.strictEqual(solapiRequests.length, 0);
  assert.strictEqual((await adminPost(handler, { action: 'send_survey_notice', course_id: 'x' })).statusCode, 400);
  // 체크한 신청(ids)만: 없거나, 다른 과정 신청이 섞이면 거절
  assert.strictEqual((await adminPost(handler, { action: 'send_survey_notice', course_id: COURSE_ID })).statusCode, 400);
  const other = db.education_apply.find(a => a.course_id !== COURSE_ID);
  if (other) assert.strictEqual((await adminPost(handler, { action: 'send_survey_notice', course_id: COURSE_ID, ids: [ids[2], other.id].join(',') })).statusCode, 400);
  assert.strictEqual(solapiRequests.length, 0);
  const courseIds = db.education_apply.filter(a => a.course_id === COURSE_ID).map(a => a.id);
  const one = await adminPost(handler, { action: 'send_survey_notice', course_id: COURSE_ID, ids: ids[2] });
  assert.strictEqual(one.json.sent, 1);
  assert.strictEqual(solapiRequests.length, 1);
  db.education_apply.find(a => a.id === ids[2]).survey_notice_sent_at = null;
  solapiRequests = [];
  const res = await adminPost(handler, { action: 'send_survey_notice', course_id: COURSE_ID, ids: courseIds.join(',') });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual([res.json.skipped.cancelled, res.json.skipped.already, res.json.sent], [1, 1, total - 2]);
  const msgs = solapiRequests.map(r => r.body.message);
  assert.ok(msgs.every(m => m.kakaoOptions.templateId === 'TPL_SURVEY'));
  assert.ok(!msgs.some(m => m.to === '01011112222'));
  assert.deepStrictEqual(msgs.find(m => m.to === '01055556666').kakaoOptions.variables, { '#{이름}': '미확인', '#{과정명}': '세무회계 실무' });
  assert.ok(db.education_apply.find(a => a.id === ids[2]).survey_notice_sent_at);
  assert.ok(!db.education_apply.find(a => a.id === ids[0]).survey_notice_sent_at);
  assert.ok(db.admin_access_log.some(l => l.action === 'send_survey_notice'));
  const list = await call(handler, { type: 'admin', token: ADMIN_TOKEN });
  const listed = Object.values(list.json).flatMap(c => c.applicants || []);
  assert.ok(listed.some(a => a.surveyNoticeAt));
  solapiRequests = [];
  const forced = await adminPost(handler, { action: 'send_survey_notice', course_id: COURSE_ID, force: '1', ids: courseIds.join(',') });
  assert.strictEqual(forced.json.sent, total - 1);
  assert.ok(!solapiRequests.some(r => r.body.message.to === '01011112222'));
  const noTpl = loadHandler({ ...PAY_ENV, SOLAPI_SURVEY_TEMPLATE_ID: undefined });
  assert.strictEqual((await adminPost(noTpl, { action: 'send_survey_notice', course_id: COURSE_ID, ids: ids[2] })).statusCode, 503);
});

test('course supplies: saved, shown on the public list, and limited to 300 characters', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const id = db.courses[0].id;
  const base = { action: 'update_course', id, title: '세무회계 실무', endDate: '2026-11-12', supplies: '노트북, 계산기' };
  assert.strictEqual((await adminPost(handler, base)).statusCode, 200);
  assert.strictEqual(db.courses[0].supplies, '노트북, 계산기');
  const pub = await call(handler, { query: { type: 'public' } });
  assert.strictEqual(pub.json[id].supplies, '노트북, 계산기');
  assert.strictEqual((await adminPost(handler, { ...base, supplies: 'x'.repeat(301) })).statusCode, 400);
});

// ---- 정밀점검(2026-10-13) 보강 ----
test('logs: DB error details (which can hold the failing row) are never written to server logs', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const origRpc = createClient('u', 'service').rpc; // 참고용(가짜 클라이언트는 호출마다 새로 만듦)
  const logs = [];
  const origErr = console.error;
  console.error = (...a) => logs.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '));
  try {
    db.courses[0].capacity = 0;
    // 신청 함수가 제약 위반으로 실패한 상황: details에 신청자 행이 들어 있음
    const orig = atomicCourseApplyHook;
    atomicCourseApplyHook = () => ({ data: null, error: { code: '23514', message: 'new row violates check constraint', details: 'Failing row contains (홍길동, 010-1234-5678, hong@example.com)' } });
    const res = await call(handler, { method: 'POST', body: applyForm() });
    atomicCourseApplyHook = orig;
    assert.strictEqual(res.statusCode, 500);
    assert.ok(!JSON.stringify(res.json).includes('010-1234-5678'));
  } finally { console.error = origErr; }
  const all = logs.join('\n');
  assert.ok(all.includes('23514'), all);
  assert.ok(!all.includes('010-1234-5678') && !all.includes('hong@example.com'), all);
  void origRpc;
});

test('public course list: cache key uses only the type parameter (Netlify-Vary)', async () => {
  const handler = loadHandler({ SUPABASE_SERVICE_ROLE_KEY: 'service' });
  const res = await call(handler, { query: { type: 'public', bust: String(Math.random()) } });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.headers['Netlify-Vary'], 'query=type');
  assert.match(res.headers['Cache-Control'], /s-maxage=30/);
  const admin = await call(handler, { type: 'admin', token: ADMIN_TOKEN });
  assert.strictEqual(admin.headers['Cache-Control'], 'no-store');
});


// ---- 매일 자동 점검(netlify/functions/daily-check.js) ------------------------
// 실제 DB 점검 내용은 tests/db/run.sh(sql/26)에서 확인하고, 여기서는 문자 발송 판단만 확인한다.
const DAILY_PATH = path.join(__dirname, '..', 'netlify', 'functions', 'daily-check.js');
const SMS_ENV = { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service', SOLAPI_API_KEY: 'k', SOLAPI_API_SECRET: 's', ALERT_SENDER: '053-222-0000', ALERT_PHONE: '010-1234-5678' };
function loadDaily(env = SMS_ENV) {
  for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SOLAPI_API_KEY', 'SOLAPI_API_SECRET', 'SOLAPI_SENDER', 'ALERT_SENDER', 'ALERT_PHONE']) delete process.env[k];
  for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
  delete require.cache[require.resolve(DAILY_PATH)];
  healthCalls = [];
  return require(DAILY_PATH)._test;
}
const AT_9_05 = new Date('2026-12-02T00:05:00Z'); // 한국시간 12/2 09:05
const AT_1ST = new Date('2026-12-01T00:05:00Z');  // 한국시간 12/1 09:05
const AT_NOON = new Date('2026-12-02T03:00:00Z'); // 한국시간 12/2 12:00
const problemsResult = (first = true) => () => ({ data: { day: '2026-12-02', first_run_today: first, problems: [
  { item: '이상 행동', detail: '24시간 엑셀 다운로드 12회' }, { item: '자동 작업', detail: '개인정보 자동 파기(매월): 마지막 실행 failed' }] }, error: null });

test('daily check sends one SMS per alert phone when problems are found (server key, no personal data)', async () => {
  const d = loadDaily({ ...SMS_ENV, ALERT_PHONE: '010-1234-5678, 010-9999-0000' });
  healthHook = problemsResult(true);
  const r = await d.main(AT_9_05);
  assert.deepStrictEqual(healthCalls, ['service']);
  assert.strictEqual(r.problems, 2);
  assert.strictEqual(solapiRequests.length, 2);
  const m = solapiRequests[0].body.message;
  assert.strictEqual(m.to, '01012345678');
  assert.strictEqual(m.from, '0532220000');
  assert.strictEqual(solapiRequests[1].body.message.to, '01099990000');
  assert.match(m.text, /확인 필요 2건/);
  assert.match(m.text, /엑셀 다운로드 12회/);
  assert.match(m.text, /자동 파기/);
  assert.ok(!m.kakaoOptions, '알림톡이 아니라 일반 문자');
  assert.match(solapiRequests[0].headers.Authorization, /^HMAC-SHA256 apiKey=k, date=.+, salt=[0-9a-f]{32}, signature=[0-9a-f]{64}$/);
});

test('daily check does nothing outside the 09:00-09:29 window (cannot be triggered early or spammed by URL)', async () => {
  const d = loadDaily();
  healthHook = problemsResult(true);
  const r = await d.main(AT_NOON);
  assert.strictEqual(r.skipped, true);
  assert.strictEqual(healthCalls.length, 0);
  assert.strictEqual(solapiRequests.length, 0);
  const handlerRes = await require(DAILY_PATH).handler({ httpMethod: 'GET', headers: {} });
  assert.strictEqual(handlerRes.statusCode, 200);
  assert.doesNotMatch(handlerRes.body, /엑셀|자동/); // 점검 결과를 응답으로 돌려주지 않음
});

test('daily check sends nothing on a second run the same day, and nothing when all is well (except the 1st)', async () => {
  const d = loadDaily();
  healthHook = problemsResult(false);
  await d.main(AT_9_05);
  assert.strictEqual(solapiRequests.length, 0);
  healthHook = () => ({ data: { day: '2026-12-02', first_run_today: true, problems: [] }, error: null });
  await d.main(AT_9_05);
  assert.strictEqual(solapiRequests.length, 0);
  await d.main(AT_1ST);
  assert.strictEqual(solapiRequests.length, 1);
  assert.match(solapiRequests[0].body.message.text, /이상 없음/);
});

test('daily check reports its own failure once, without leaking DB error text', async () => {
  const d = loadDaily();
  d.resetErrorFlag();
  healthHook = () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.daily_health_check' } });
  await d.main(AT_9_05);
  assert.strictEqual(solapiRequests.length, 1);
  assert.match(solapiRequests[0].body.message.text, /점검 실행 실패/);
  assert.match(solapiRequests[0].body.message.text, /PGRST202/);
  assert.doesNotMatch(solapiRequests[0].body.message.text, /Could not find/);
  await d.main(AT_9_05);
  assert.strictEqual(solapiRequests.length, 1, '실패 문자는 반복해서 보내지 않음');
});

test('daily check without SMS settings does not throw and sends nothing; long reports are cut', async () => {
  const d = loadDaily({ ...SMS_ENV, ALERT_PHONE: undefined });
  healthHook = problemsResult(true);
  await d.main(AT_9_05);
  assert.strictEqual(solapiRequests.length, 0);
  const many = { first_run_today: true, problems: Array.from({ length: 60 }, (_, i) => ({ item: '보안 규칙', detail: `항목 ${i} 설명이 아주 길게 들어간 경우` })) };
  assert.ok(d.buildText(many, AT_9_05).length <= 900);
});
