'use strict';
const test = require('node:test');
const assert = require('node:assert');
const mcp = require('./mcp');
const calc = require('./itemcalc');

const KST = 9 * 3600 * 1000;
const at = (key, h = 0, mi = 0) => {
  const [y, m, d] = key.split('-').map(Number);
  const ms = Date.UTC(y, m - 1, d, h, mi) - KST;
  return { ms, toMillis: () => ms };
};
const TOKEN = 'mcp-unit-test-token-0123456789';
const NAMES = { mina: '민아', dad: '대희 아빠' };
const FOUND = { spaceId: 's1', uid: 'dad', name: '대희 아빠', names: NAMES };

function fakeRes() {
  const res = { headers: {}, statusCode: 0, body: undefined, ended: false };
  res.set = (k, v) => { res.headers[k.toLowerCase()] = v; return res; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; res.ended = true; return res; };
  res.end = () => { res.ended = true; return res; };
  return res;
}
function req({ method = 'POST', auth = `Bearer ${TOKEN}`, body } = {}) {
  const headers = auth === null ? {} : { authorization: auth };
  return { method, headers, body, query: {}, get: (k) => headers[k.toLowerCase()] };
}
const ev = (title, key, over = {}) => ({
  id: `e_${title}`,
  data: { type: 'event', title, start: at(key, 0), end: null, allDay: true, visibility: 'shared', ownerUid: 'mina', ...over },
});

function setup(over = {}) {
  const state = { finds: 0, loads: 0, added: [], logs: [], docs: [ev('가족 식사', '2026-12-12', { allDay: false, start: at('2026-12-12', 18, 30), end: at('2026-12-12', 20, 0), location: '수원' }), ev('나만 일정', '2026-12-12', { visibility: 'private' })] };
  let t = at('2026-12-12', 9).ms;
  const handler = mcp.createMcpHandler({
    getToken: () => TOKEN,
    findMember: async (m) => { state.finds++; return m === '없는사람' ? { error: 'not_found' } : FOUND; },
    loadSpace: async () => { state.loads++; return { docs: state.docs, categories: [], customDays: [] }; },
    addItem: async (spaceId, data) => { state.added.push({ spaceId, data }); return `new${state.added.length}`; },
    ts: (ms) => ({ ms, toMillis: () => ms }),
    now: () => t,
    log: (m) => state.logs.push(m),
    ...over,
  });
  state.advance = (ms) => { t += ms; };
  const rpc = async (method, params, id = 1) => {
    const res = fakeRes();
    await handler(req({ body: { jsonrpc: '2.0', id, method, params } }), res);
    return res;
  };
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).body.result;
  return { handler, state, rpc, call };
}

test('인증: 토큰이 없거나 다르면 401 이고 아무것도 읽지 않는다', async () => {
  const { handler, state } = setup();
  for (const auth of [null, '', 'Bearer ', 'Bearer wrong', `Bearer ${TOKEN}x`, TOKEN, `Basic ${TOKEN}`]) {
    const res = fakeRes();
    await handler(req({ auth, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }), res);
    assert.equal(res.statusCode, 401, String(auth));
    assert.equal(res.headers['www-authenticate'], 'Bearer');
  }
  assert.equal(state.finds + state.loads + state.added.length, 0);
  const none = setup({ getToken: () => '' });
  const res = fakeRes();
  await none.handler(req({ auth: 'Bearer x', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }), res);
  assert.equal(res.statusCode, 401);
});

test('인증: 로그에 토큰이나 일정 제목이 남지 않는다', async () => {
  const { call, state } = setup();
  await call('add_event', { title: '비밀스런제목', date: '2026-12-20' });
  await call('list_events', { start_date: '2026-12-12' });
  assert.ok(state.logs.length > 0);
  assert.ok(state.logs.every((l) => !l.includes(TOKEN) && !l.includes('비밀스런제목') && !l.includes('가족 식사')));
});

test('프로토콜: initialize 는 버전을 맞추고, 알림은 202, GET 은 405', async () => {
  const { handler, rpc } = setup();
  const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'claude', version: '1' } });
  assert.equal(init.statusCode, 200);
  assert.equal(init.body.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.body.result.capabilities, { tools: { listChanged: false } });
  assert.equal((await rpc('initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion, '2025-06-18');
  const note = fakeRes();
  await handler(req({ body: { jsonrpc: '2.0', method: 'notifications/initialized' } }), note);
  assert.equal(note.statusCode, 202);
  const get = fakeRes();
  await handler(req({ method: 'GET' }), get);
  assert.equal(get.statusCode, 405);
  assert.equal(get.headers.allow, 'POST');
  assert.deepEqual((await rpc('ping')).body.result, {});
  assert.equal((await rpc('resources/list')).body.error.code, -32601);
  const bad = fakeRes();
  await handler(req({ body: 'x' }), bad);
  assert.equal(bad.statusCode, 400);
});

test('프로토콜: tools/list 는 도구 두 개와 입력 스키마', async () => {
  const { rpc } = setup();
  const tools = (await rpc('tools/list')).body.result.tools;
  assert.deepEqual(tools.map((t) => t.name), ['list_events', 'add_event']);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.ok(t.description.length > 20);
  }
  assert.deepEqual(tools[0].inputSchema.required, ['start_date']);
  assert.deepEqual(tools[1].inputSchema.required, ['title', 'date']);
  assert.equal((await rpc('tools/call', { name: 'nope', arguments: {} })).body.error.code, -32602);
});

test('프로토콜: 배치 요청은 배열로 답한다', async () => {
  const { handler } = setup();
  const res = fakeRes();
  await handler(req({ body: [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }] }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.map((r) => r.id), [1, 2]);
});

test('list_events: 기간의 일정/할 일/공휴일을 날짜별로, 나만 보기는 절대 안 나온다', async () => {
  const { call, state } = setup();
  state.docs.push({ id: 't1', data: { type: 'todo', title: '장보기', start: at('2026-12-13'), allDay: true, done: false, visibility: 'shared', ownerUid: 'dad', assignee: '' } });
  state.docs.push({ id: 't2', data: { type: 'todo', title: '지난 할 일', start: at('2026-12-01'), allDay: true, done: false, visibility: 'shared', ownerUid: 'dad', assignee: '' } });
  state.docs.push(ev('크리스마스 파티', '2026-12-25'));
  const r = await call('list_events', { start_date: '2026-12-12', end_date: '2026-12-26' });
  assert.ok(!r.isError);
  const text = r.content[0].text;
  assert.match(text, /## 2026-12-12 \(토\)/);
  assert.match(text, /- \[일정\] 18:30–20:00 가족 식사 @수원 \(일반, 민아\)/);
  assert.match(text, /## 2026-12-13 \(일\)/);
  assert.match(text, /- \[할 일\] 종일 장보기/);
  assert.match(text, /## 2026-12-25 \(금\) — 성탄절/);
  assert.match(text, /크리스마스 파티/);
  assert.ok(!text.includes('나만 일정'));
  // 마감 지난 할 일은 첫 날에만 한 번
  assert.equal((text.match(/지난 할 일/g) || []).length, 1);
  assert.match(text, /지난 할 일 \(담당 대희 아빠, 마감 지남\)/);
  assert.equal(state.logs.some((l) => l.includes('가족 식사')), false);
});

test('list_events: 입력 검사 (형식, 순서, 31일 제한, 없는 구성원)', async () => {
  const { call } = setup();
  for (const args of [{}, { start_date: '2026/12/12' }, { start_date: '2026-13-40' }, { start_date: '2026-12-12', end_date: 'x' }, { start_date: '2026-12-12', end_date: '2026-12-01' }, { start_date: '2026-12-01', end_date: '2027-01-31' }]) {
    const r = await call('list_events', args);
    assert.equal(r.isError, true, JSON.stringify(args));
  }
  assert.equal((await call('list_events', { start_date: '2026-12-01', end_date: '2026-12-31' })).isError, undefined);
  assert.equal((await call('list_events', { start_date: '2026-12-12', member: '없는사람' })).isError, true);
  const empty = await call('list_events', { start_date: '2030-01-02' });
  assert.match(empty.content[0].text, /없어/);
});

test('캐시: 조회를 여러 번 해도 구성원 찾기/공간 읽기는 한 번, 시간이 지나면 다시', async () => {
  const { call, state } = setup({ cacheMs: 10 * 60 * 1000 });
  await Promise.all([1, 2, 3, 4, 5, 6].map(() => call('list_events', { start_date: '2026-12-12' })));
  assert.equal(state.finds, 1);
  assert.equal(state.loads, 1);
  state.advance(11 * 60 * 1000);
  await call('list_events', { start_date: '2026-12-12' });
  assert.equal(state.loads, 2);
});

test('add_event: 종일/시각/여러 날 일정이 앱 형식(shared, KST)으로 저장된다', async () => {
  const { call, state } = setup();
  const a = await call('add_event', { title: '  치과  ', date: '2026-12-20', start_time: '14:30', end_time: '15:30', location: '서울치과', note: '스케일링' });
  assert.ok(!a.isError, a.content[0].text);
  assert.match(a.content[0].text, /치과.*2026-12-20 \(일\) 14:30–15:30.*@서울치과.*대희 아빠/);
  const d = state.added[0].data;
  assert.equal(state.added[0].spaceId, 's1');
  assert.equal(d.type, 'event');
  assert.equal(d.title, '치과');
  assert.equal(d.visibility, 'shared');
  assert.equal(d.ownerUid, 'dad');
  assert.equal(d.allDay, false);
  assert.equal(d.start.ms, Date.UTC(2026, 11, 20, 5, 30)); // 14:30 KST
  assert.equal(d.end.ms, Date.UTC(2026, 11, 20, 6, 30));
  assert.deepEqual([d.categories, d.repeat, d.rule, d.done, d.remindMinutes], [['default'], 'none', null, false, null]);
  assert.equal(d.createdVia, 'mcp');

  const b = await call('add_event', { title: '제주 여행', date: '2026-12-28', end_date: '2026-12-30' });
  assert.ok(!b.isError);
  assert.match(b.content[0].text, /종일 ~ 2026-12-30 \(수\)/);
  const e = state.added[1].data;
  assert.equal(e.allDay, true);
  assert.equal(e.start.ms, Date.UTC(2026, 11, 27, 15, 0)); // 12-28 00:00 KST
  assert.equal(e.end.ms, Date.UTC(2026, 11, 29, 15, 0)); // 12-30 00:00 KST (끝 날짜 포함)

  // 만든 일정은 앱 계산(occursOn)으로 정확히 그 날들에 나타난다
  const item = calc.toItem('x', { ...e, start: e.start, end: e.end });
  const days = [];
  for (let dn = item.start.dn - 1; dn <= item.start.dn + 5; dn++) if (calc.occursOn(item, dn)) days.push(dn - item.start.dn);
  assert.deepEqual(days, [0, 1, 2]);
});

test('add_event: 입력 검사', async () => {
  const { call, state } = setup();
  const bad = [
    {}, { title: '', date: '2026-12-20' }, { title: 'x' }, { title: 'x', date: '12-20' }, { title: 'x', date: '2026-02-31' },
    { title: 'x', date: '2026-12-20', end_date: '2026-12-19' }, { title: 'x', date: '2026-12-20', end_date: '2027-12-20' },
    { title: 'x', date: '2026-12-20', start_time: '25:00' }, { title: 'x', date: '2026-12-20', start_time: '9am' },
    { title: 'x', date: '2026-12-20', end_time: '10:00' },
    { title: 'x', date: '2026-12-20', start_time: '10:00', end_time: '09:00' },
    { title: 'x', date: '2026-12-20', start_time: '10:00', end_time: '10:00' },
  ];
  for (const args of bad) assert.equal((await call('add_event', args)).isError, true, JSON.stringify(args));
  assert.equal((await call('add_event', { title: 'x', date: '2026-12-20', member: '없는사람' })).isError, true);
  assert.equal(state.added.length, 0);
  // 너무 긴 제목/메모는 잘라서 저장, 제목의 줄바꿈은 공백으로
  await call('add_event', { title: `가${'나'.repeat(300)}\n다`, date: '2026-12-20', note: '메'.repeat(5000) });
  assert.equal(state.added[0].data.title.length, 200);
  assert.ok(!state.added[0].data.title.includes('\n'));
  assert.equal(state.added[0].data.note.length, 2000);
});

test('add_event: 같은 일정을 다시 요청하면 만들지 않는다 (재시도 안전)', async () => {
  const { call, state } = setup();
  const args = { title: '병원', date: '2026-12-21', start_time: '10:00' };
  assert.ok(!(await call('add_event', args)).isError);
  const again = await call('add_event', args);
  assert.match(again.content[0].text, /이미 같은 일정/);
  // 이미 있던 일정(가족 식사)과 같은 제목+시작도 막는다
  const existing = await call('add_event', { title: '가족 식사', date: '2026-12-12', start_time: '18:30' });
  assert.match(existing.content[0].text, /이미 같은 일정/);
  assert.equal(state.added.length, 1);
});

test('add_event: 만든 직후 조회에 바로 보이고(캐시 비움), 1시간 쓰기 제한이 있다', async () => {
  let docs = [];
  const { call, state } = setup({
    cacheMs: 10 * 60 * 1000,
    loadSpace: async () => ({ docs: [...docs], categories: [], customDays: [] }),
    addItem: async (_s, data) => { docs.push({ id: `n${docs.length}`, data }); return `n${docs.length}`; },
  });
  assert.doesNotMatch((await call('list_events', { start_date: '2026-12-22' })).content[0].text, /새 일정/);
  await call('add_event', { title: '새 일정', date: '2026-12-22' });
  assert.match((await call('list_events', { start_date: '2026-12-22' })).content[0].text, /새 일정/);
  for (let i = 0; i < mcp.MAX_WRITES_PER_HOUR - 1; i++) assert.ok(!(await call('add_event', { title: `일정${i}`, date: '2026-12-23' })).isError);
  const blocked = await call('add_event', { title: '넘침', date: '2026-12-23' });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /1시간/);
  state.advance(61 * 60 * 1000);
  assert.ok(!(await call('add_event', { title: '넘침', date: '2026-12-23' })).isError);
});

test('add_event: 저장이 실패하면 사용자 오류로 알리고 상세는 로그에만', async () => {
  const { call, state } = setup({ addItem: async () => { throw new Error('firestore down'); } });
  const r = await call('add_event', { title: '실패', date: '2026-12-24' });
  assert.equal(r.isError, true);
  assert.ok(!r.content[0].text.includes('firestore down'));
  assert.ok(state.logs.some((l) => l.includes('error')));
});

test('대표 구성원: 공간이 하나면 첫 구성원, 여러 개면 정하지 않는다', async () => {
  const mk = (docs) => ({ collection: () => ({ limit: () => ({ get: async () => ({ size: docs.length, docs: docs.map((d) => ({ id: d.id, data: () => d })) }) }) }) });
  const one = await mcp.findDefaultMemberInFirestore(mk([{ id: 's1', members: ['dad', 'mina'], names: { dad: '대희 아빠', mina: '민아' } }]));
  assert.deepEqual([one.spaceId, one.uid, one.name], ['s1', 'dad', '대희 아빠']);
  assert.equal((await mcp.findDefaultMemberInFirestore(mk([{ id: 'a', members: ['x'] }, { id: 'b', members: ['y'] }]))).error, 'ambiguous');
  assert.equal((await mcp.findDefaultMemberInFirestore(mk([]))).error, 'not_found');
});
