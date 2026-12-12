'use strict';
// 순대희 캘린더 원격 MCP 서버 (claude.ai 커스텀 커넥터용): 일정 조회(기간) + 일정 추가.
// 전송은 Streamable HTTP 의 가장 단순한 형태(POST 한 번에 JSON 한 번, 상태 없음)만 쓴다.
// 인증은 dailyDigest 와 같은 방식(Bearer 토큰)이고 토큰은 별도 시크릿(MCP_TOKEN)이다. 읽기 토큰으로는 쓰기를 못 하게 분리했다.
// 프라이버시: 같이 보기(shared) 항목만 읽고, 쓰는 항목도 항상 shared 다. 자세한 건 docs/CALENDAR_MCP.md
const { ymd, parseKey, dateKeyOf } = require('./lunar');
const calc = require('./itemcalc');
const digest = require('./digest');

const SERVER_INFO = { name: 'soondaehui-calendar', version: '1.0.0' };
const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_RANGE_DAYS = 31;
const MAX_SPAN_DAYS = 60; // 일정 하나가 걸칠 수 있는 최대 일수
const MAX_WRITES_PER_HOUR = 30; // 서버 한 대 기준의 안전장치 (실수로 반복 호출해도 일정이 쏟아지지 않게)
const DOW = ['일', '월', '화', '수', '목', '금', '토'];

const INSTRUCTIONS = [
  '순대희 캘린더(대희 아빠·민아 부부의 공유 일정)를 읽고 쓴다.',
  '같이 보기(shared) 일정/할 일만 보이고, 나만 보기 항목은 어떤 경우에도 나오지 않는다.',
  '날짜는 한국시간(KST), 형식은 yyyy-MM-dd, 시각은 HH:mm(24시간).',
].join(' ');

const TOOLS = [
  {
    name: 'list_events',
    description:
      '기간을 정해 순대희 캘린더의 같이 보기 일정·할 일·공휴일을 조회한다. ' +
      '날짜별로 일정(시간, 제목, 장소, 만든 사람)과 할 일(담당, 완료/지남)을 돌려준다. 최대 31일. 오늘 일정이면 start_date 만 주면 된다.',
    inputSchema: {
      type: 'object',
      properties: {
        start_date: { type: 'string', description: '시작 날짜 yyyy-MM-dd (한국시간). 예: 2026-12-12' },
        end_date: { type: 'string', description: '끝 날짜 yyyy-MM-dd (포함). 없으면 start_date 하루만.' },
        member: { type: 'string', description: '할 일을 볼 구성원의 이름표(또는 uid). 없으면 공간의 대표 구성원. 일정은 구성원과 상관없이 같이 보기 전체.' },
      },
      required: ['start_date'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'add_event',
    description:
      '순대희 캘린더에 같이 보기 일정 하나를 추가한다 (상대에게도 보인다). 시각을 주지 않으면 종일 일정이다. ' +
      '며칠에 걸치면 end_date 를 준다. 같은 제목·같은 시작이 이미 있으면 새로 만들지 않고 알려준다. 반복 일정, 알림, 나만 보기는 지원하지 않는다.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '일정 제목 (최대 200자)' },
        date: { type: 'string', description: '시작 날짜 yyyy-MM-dd (한국시간)' },
        end_date: { type: 'string', description: '끝 날짜 yyyy-MM-dd (며칠에 걸칠 때만, 최대 60일)' },
        start_time: { type: 'string', description: '시작 시각 HH:mm. 없으면 종일 일정' },
        end_time: { type: 'string', description: '끝 시각 HH:mm (start_time 이 있을 때만)' },
        location: { type: 'string', description: '장소 (최대 200자)' },
        note: { type: 'string', description: '메모 (최대 2000자)' },
        member: { type: 'string', description: '만든 사람으로 기록할 구성원의 이름표(또는 uid). 없으면 공간의 대표 구성원.' },
      },
      required: ['title', 'date'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

// ---------- 순수 로직 ----------

/** dn(일 번호) -> 'yyyy-MM-dd (요일)' */
function dayLabel(dn) {
  const { y, m, d } = ymd(dn);
  const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${dateKeyOf(dn)} (${DOW[w]})`;
}

/** 응답에 쓰는 일정 문구: '2026-12-12 (토) 14:30–16:00', 종일이면 '… 종일', 여러 날이면 '… ~ 2026-12-14 (월)' */
function eventLabel({ dn, endDn, startMs, endMs, allDay }) {
  const hm = (ms) => {
    const p = calc.kstParts(ms);
    return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`;
  };
  let out = dayLabel(dn);
  if (allDay) out += ' 종일';
  else out += ` ${hm(startMs)}${endMs !== null && endDn === dn ? `–${hm(endMs)}` : ''}`;
  if (endDn > dn) out += ` ~ ${dayLabel(endDn)}${!allDay && endMs !== null && endMs !== calc.kstMidnightMs(endDn) ? ` ${hm(endMs)}` : ''}`;
  return out;
}

function userError(text) {
  return { content: [{ type: 'text', text }], isError: true };
}
function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

const clean = (v, max) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');
const oneLine = (v) => String(v || '').replace(/\s*\n\s*/g, ' ').replace(/\|/g, '/').trim();

function parseTime(v) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(typeof v === 'string' ? v.trim() : '');
  return m ? { h: Number(m[1]), mi: Number(m[2]) } : null;
}

/** list_events 본문 */
function formatRange({ startDn, endDn, nowMs, found, data }) {
  const lines = [];
  let total = 0;
  for (let dn = startDn; dn <= endDn; dn++) {
    const day = digest.buildDigest({
      dateKey: dateKeyOf(dn), nowMs, memberUid: found.uid, memberName: found.name, names: found.names,
      docs: data.docs, categories: data.categories, customDays: data.customDays,
    });
    // 마감이 지난 미완료 할 일은 기간의 첫 날에만 보여 준다 (매일 반복해서 나오지 않게)
    const todos = dn === startDn ? day.todos : day.todos.filter((t) => !t.overdue);
    if (day.holidays.length === 0 && day.events.length === 0 && todos.length === 0) continue;
    lines.push(`## ${dayLabel(dn)}${day.holidays.length ? ` — ${day.holidays.join(', ')}` : ''}`);
    for (const e of day.events) {
      const parts = [e.time || '종일', oneLine(e.title)];
      if (e.location) parts.push(`@${oneLine(e.location)}`);
      const meta = [e.categories.join('/'), e.ownerName, e.subscription ? '구독' : ''].filter(Boolean).join(', ');
      lines.push(`- [일정] ${parts.join(' ')}${meta ? ` (${meta})` : ''}`);
      total++;
    }
    for (const t of todos) {
      const state = t.done ? '완료' : t.overdue ? '마감 지남' : '';
      const who = t.assigneeName || t.ownerName;
      const meta = [who ? `담당 ${who}` : '', state, t.dday || '', t.checklistLeft ? `체크리스트 ${t.checklistLeft}개 남음` : ''].filter(Boolean).join(', ');
      lines.push(`- [할 일] ${t.time || '종일'} ${oneLine(t.title)}${meta ? ` (${meta})` : ''}`);
      total++;
    }
  }
  const head = `기간 ${dateKeyOf(startDn)} ~ ${dateKeyOf(endDn)} · 할 일 기준 ${found.name} · 같이 보기 항목 ${total}개`;
  return lines.length ? `${head}\n\n${lines.join('\n')}` : `${head}\n\n(이 기간에는 같이 보기 일정/할 일/공휴일이 없어)`;
}

/** add_event 입력 -> 저장할 문서(시각은 ts(ms) 로 변환). 잘못된 입력이면 { error } */
function buildEventDoc(args, { ownerUid, ts }) {
  const title = clean(args.title, 200).replace(/\s*\n\s*/g, ' ');
  if (!title) return { error: 'title 이 필요해' };
  const dn = parseKey(typeof args.date === 'string' ? args.date.trim() : '');
  if (dn == null) return { error: 'date 는 yyyy-MM-dd 형식이어야 해 (예: 2026-12-12)' };
  let endDn = dn;
  if (args.end_date !== undefined && args.end_date !== null && args.end_date !== '') {
    endDn = parseKey(String(args.end_date).trim());
    if (endDn == null) return { error: 'end_date 는 yyyy-MM-dd 형식이어야 해' };
    if (endDn < dn) return { error: 'end_date 는 date 보다 앞일 수 없어' };
    if (endDn - dn > MAX_SPAN_DAYS) return { error: `일정은 최대 ${MAX_SPAN_DAYS}일까지만 걸칠 수 있어` };
  }
  const hasStart = args.start_time !== undefined && args.start_time !== null && args.start_time !== '';
  const hasEnd = args.end_time !== undefined && args.end_time !== null && args.end_time !== '';
  let startMs = calc.kstMidnightMs(dn);
  let endMs = null;
  let allDay = true;
  if (hasStart) {
    const t = parseTime(args.start_time);
    if (!t) return { error: 'start_time 은 HH:mm 형식이어야 해 (예: 14:30)' };
    allDay = false;
    startMs += (t.h * 60 + t.mi) * 60000;
    if (hasEnd) {
      const e = parseTime(args.end_time);
      if (!e) return { error: 'end_time 은 HH:mm 형식이어야 해' };
      endMs = calc.kstMidnightMs(endDn) + (e.h * 60 + e.mi) * 60000;
      if (endMs <= startMs) return { error: '끝 시각이 시작 시각보다 늦어야 해' };
    } else if (endDn > dn) {
      endMs = calc.kstMidnightMs(endDn); // 며칠에 걸친 시각 일정: 끝 날짜의 0시 (앱에서 끝 날짜로만 표시된다)
    }
  } else {
    if (hasEnd) return { error: 'end_time 은 start_time 과 같이 줘야 해' };
    if (endDn > dn) endMs = calc.kstMidnightMs(endDn);
  }
  const doc = {
    type: 'event',
    title,
    note: clean(args.note, 2000),
    location: clean(args.location, 200).replace(/\s*\n\s*/g, ' '),
    lat: null,
    lng: null,
    overseas: false,
    photoUrl: null,
    start: ts(startMs),
    end: endMs === null ? null : ts(endMs),
    allDay,
    done: false,
    doneDates: [],
    category: 'default',
    categories: ['default'],
    color: null,
    visibility: 'shared',
    ownerUid,
    repeat: 'none',
    rule: null,
    repeatUntil: null,
    exceptions: [],
    lastDoneBy: null,
    lastDoneAt: null,
    checklist: [],
    checksByDate: {},
    assignee: '',
    dday: false,
    departAlert: false,
    departMode: 'car',
    departFrom: null,
    annivYear: null,
    subscriptionId: null,
    remindMinutes: null,
    remindAt: null,
    remindTimes: [],
    createdVia: 'mcp',
  };
  return { doc, startMs, endMs, dn, endDn, title, allDay };
}

// ---------- HTTP / JSON-RPC ----------

/**
 * @param {object} deps
 * @param {() => string} deps.getToken MCP_TOKEN
 * @param {(member: string) => Promise<{spaceId:string, uid:string, name:string, names:object}|{error:string}>} deps.findMember member 가 '' 이면 공간의 대표 구성원
 * @param {(spaceId: string) => Promise<{docs:Array, categories:Array, customDays:Array}>} deps.loadSpace
 * @param {(spaceId: string, data: object) => Promise<string>} deps.addItem 만든 문서의 id
 * @param {(ms: number) => any} deps.ts Timestamp 만들기
 * @param {() => number} [deps.now]
 * @param {(msg: string) => void} [deps.log] 인자(제목 등)와 토큰은 절대 넘기지 않는다
 * @param {number} [deps.cacheMs]
 */
function createMcpHandler({ getToken, findMember: findRaw, loadSpace: loadRaw, addItem, ts, now = Date.now, log = () => {}, cacheMs = 0 }) {
  const findMember = digest.ttlCache(findRaw, cacheMs, now);
  const loadSpace = digest.ttlCache(loadRaw, cacheMs, now);
  const recent = new Map(); // `${spaceId}|${title}|${startMs}` -> { at, id }  (재시도 때 같은 일정을 두 번 만들지 않게)
  let writes = []; // 최근 1시간의 쓰기 시각

  const send = (res, status, body) => {
    res.set('Cache-Control', 'no-store');
    if (body === undefined) return res.status(status).end();
    return res.status(status).json(body);
  };
  const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });

  async function listEvents(args) {
    const startDn = parseKey(typeof args.start_date === 'string' ? args.start_date.trim() : '');
    if (startDn == null) return userError('start_date 는 yyyy-MM-dd 형식이어야 해 (예: 2026-12-12)');
    let endDn = startDn;
    if (args.end_date !== undefined && args.end_date !== null && args.end_date !== '') {
      endDn = parseKey(String(args.end_date).trim());
      if (endDn == null) return userError('end_date 는 yyyy-MM-dd 형식이어야 해');
    }
    if (endDn < startDn) return userError('end_date 는 start_date 보다 앞일 수 없어');
    if (endDn - startDn + 1 > MAX_RANGE_DAYS) return userError(`한 번에 최대 ${MAX_RANGE_DAYS}일까지만 볼 수 있어. 기간을 나눠서 불러줘.`);
    const member = typeof args.member === 'string' ? args.member.trim() : '';
    const found = await findMember(member);
    if (found.error === 'not_found') return userError('구성원을 찾을 수 없어. member 를 빼면 대표 구성원 기준으로 보여줘.');
    if (found.error) return userError('구성원을 정할 수 없어 (여러 공간/이름). member 에 이름표나 uid 를 줘.');
    const data = await loadSpace(found.spaceId);
    return textResult(formatRange({ startDn, endDn, nowMs: now(), found, data }));
  }

  async function addEvent(args) {
    const member = typeof args.member === 'string' ? args.member.trim() : '';
    const found = await findMember(member);
    if (found.error === 'not_found') return userError('구성원을 찾을 수 없어. member 를 빼면 대표 구성원으로 기록해.');
    if (found.error) return userError('구성원을 정할 수 없어 (여러 공간/이름). member 에 이름표나 uid 를 줘.');
    const built = buildEventDoc(args, { ownerUid: found.uid, ts });
    if (built.error) return userError(built.error);
    const label = eventLabel(built);
    const t = now();
    const key = `${found.spaceId}|${built.title}|${built.startMs}`;
    // 같은 제목+같은 시작이 이미 있으면(방금 만든 것 포함) 새로 만들지 않는다
    for (const [k, v] of recent) if (t - v.at > 10 * 60 * 1000) recent.delete(k);
    const data = await loadSpace(found.spaceId);
    const dup = recent.get(key) || data.docs.find((d) => d.data && d.data.type === 'event' && d.data.visibility === 'shared' && d.data.title === built.title && calc.millis(d.data.start) === built.startMs);
    if (dup) return textResult(`이미 같은 일정이 있어서 새로 만들지 않았어: "${built.title}" ${label}`);
    writes = writes.filter((w) => t - w < 3600 * 1000);
    if (writes.length >= MAX_WRITES_PER_HOUR) return userError('1시간에 만들 수 있는 일정 수를 넘었어. 잠시 뒤에 다시 해줘.');
    const id = await addItem(found.spaceId, built.doc);
    writes.push(t);
    recent.set(key, { at: t, id });
    if (typeof loadSpace.clear === 'function') loadSpace.clear(); // 방금 만든 일정이 바로 조회되게
    return textResult(`일정을 추가했어: "${built.title}" ${label}${built.doc.location ? ` @${built.doc.location}` : ''} · 만든 사람 ${found.name} · 같이 보기 (id ${id})`);
  }

  async function callTool(params) {
    const name = params && params.name;
    const args = params && typeof params.arguments === 'object' && params.arguments ? params.arguments : {};
    if (name === 'list_events') return listEvents(args);
    if (name === 'add_event') return addEvent(args);
    return null;
  }

  /** JSON-RPC 요청 하나 -> 응답(알림이면 undefined) */
  async function dispatch(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg && msg.id, -32600, 'Invalid Request');
    const isNote = msg.id === undefined || msg.id === null;
    const { method, params } = msg;
    if (isNote) return undefined; // notifications/initialized, notifications/cancelled ... 는 받기만 한다
    switch (method) {
      case 'initialize': {
        const asked = params && params.protocolVersion;
        const version = SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[1];
        return { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS } };
      }
      case 'ping':
        return { jsonrpc: '2.0', id: msg.id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } };
      case 'tools/call': {
        try {
          const result = await callTool(params);
          if (result === null) return rpcError(msg.id, -32602, `Unknown tool: ${params && params.name}`);
          log(`calendarMcp tool=${params.name} ${result.isError ? 'user-error' : 'ok'}`);
          return { jsonrpc: '2.0', id: msg.id, result };
        } catch (e) {
          log(`calendarMcp tool=${params && params.name} error ${e && e.message ? e.message : 'unknown'}`);
          return { jsonrpc: '2.0', id: msg.id, result: userError('서버에서 처리하지 못했어. 잠시 뒤에 다시 해줘.') };
        }
      }
      default:
        return rpcError(msg.id, -32601, `Method not found: ${method}`);
    }
  }

  return async function calendarMcpHandler(req, res) {
    // 인증: dailyDigest 와 같은 규칙 (토큰이 없거나 달라도, 서버 토큰이 비어 있어도 모두 거절)
    const expected = getToken();
    const provided = digest.bearerOf(req);
    const authorized = digest.tokenMatches(provided, expected) === true;
    log(`calendarMcp auth=${authorized ? 'ok' : 'denied'} serverToken=${typeof expected === 'string' && expected.trim().length >= digest.MIN_TOKEN_LENGTH ? 'set' : 'missing'} header=${provided ? 'present' : 'absent'} method=${req.method}`);
    if (!authorized) {
      res.set('WWW-Authenticate', 'Bearer');
      return send(res, 401, { error: 'unauthorized' });
    }
    if (req.method !== 'POST') {
      res.set('Allow', 'POST'); // 서버가 먼저 보내는 스트림(GET)과 세션 종료(DELETE)는 쓰지 않는다
      return send(res, 405, { error: 'POST only' });
    }
    const body = req.body;
    if (body === undefined || body === null || typeof body !== 'object') return send(res, 400, rpcError(null, -32700, 'Parse error'));
    try {
      if (Array.isArray(body)) {
        if (body.length === 0 || body.length > 20) return send(res, 400, rpcError(null, -32600, 'Invalid Request'));
        const out = (await Promise.all(body.map(dispatch))).filter((r) => r !== undefined);
        return out.length ? send(res, 200, out) : send(res, 202);
      }
      const out = await dispatch(body);
      return out === undefined ? send(res, 202) : send(res, 200, out);
    } catch (e) {
      log(`calendarMcp error ${e && e.message ? e.message : 'unknown'}`);
      return send(res, 500, rpcError(null, -32603, 'Internal error'));
    }
  };
}

/** member 를 안 줬을 때의 대표 구성원: 공간이 하나뿐이면 그 공간의 첫 구성원(방 만든 사람) */
async function findDefaultMemberInFirestore(db) {
  const snap = await db.collection('spaces').limit(2).get();
  if (snap.size !== 1) return { error: snap.size === 0 ? 'not_found' : 'ambiguous' };
  const doc = snap.docs[0];
  const sp = doc.data() || {};
  const members = Array.isArray(sp.members) ? sp.members : [];
  if (members.length === 0) return { error: 'not_found' };
  const names = sp.names && typeof sp.names === 'object' ? sp.names : {};
  return { spaceId: doc.id, uid: members[0], name: names[members[0]] || members[0], names };
}

module.exports = {
  createMcpHandler, findDefaultMemberInFirestore, buildEventDoc, formatRange, dayLabel, eventLabel,
  TOOLS, SUPPORTED_VERSIONS, MAX_RANGE_DAYS, MAX_WRITES_PER_HOUR,
};
