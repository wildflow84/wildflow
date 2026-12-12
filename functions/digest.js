'use strict';
// 오늘의 요약(dailyDigest): 순수 로직과 HTTP 처리. Firebase 없이 테스트할 수 있게 데이터 읽기는 주입받는다.
const crypto = require('node:crypto');
const { dayNumber, parseKey, dateKeyOf } = require('./lunar');
const calc = require('./itemcalc');
const { holidayNamesOn } = require('./holidays');

// 앱의 기본 카테고리(lib/models/category.dart)와 구독 카테고리 이름
const DEFAULT_CATEGORY_NAMES = { default: '일반', work: '업무', family: '가족', money: '재테크', travel: '여행', kid: '아이' };
const SUBSCRIPTION_CATEGORY_NAME = '구독 캘린더';

/** 한국시간 기준 오늘 'yyyy-MM-dd' */
function todayKeyKst(nowMs) {
  return dateKeyOf(calc.kstParts(nowMs).dn);
}

function categoryNames(item, categories) {
  if (item.subscriptionId) return [SUBSCRIPTION_CATEGORY_NAME];
  const byId = { ...DEFAULT_CATEGORY_NAMES };
  for (const c of categories) if (c && c.id && c.name) byId[c.id] = c.name;
  const names = item.categories.filter((id) => byId[id]).map((id) => byId[id]);
  if (names.length > 0) return names;
  // 지워진 카테고리뿐이면 앱처럼 첫 카테고리로 보여 준다
  const ordered = [...categories].filter((c) => c && c.name).sort((a, b) => (a.order || 0) - (b.order || 0));
  return [ordered.length > 0 ? ordered[0].name : DEFAULT_CATEGORY_NAMES.default];
}

/** 종일 먼저, 그다음 시각순 */
function bySchedule(a, b) {
  const ka = a._allDay ? -1 : a._minutes;
  const kb = b._allDay ? -1 : b._minutes;
  return ka - kb || a._startMs - b._startMs || a.title.localeCompare(b.title, 'ko');
}

/**
 * 요약을 만든다.
 * @param {object} p
 * @param {string} p.dateKey 'yyyy-MM-dd'
 * @param {number} p.nowMs 지금 시각(ms)
 * @param {string} p.memberUid 대상 구성원 uid
 * @param {string} p.memberName 응답에 쓸 이름
 * @param {Object<string,string>} p.names uid -> 이름표
 * @param {Array<{id:string,data:object}>} p.docs 항목 문서들 (이 함수가 한 번 더 shared 만 남긴다)
 * @param {Array<{id:string,name:string,order?:number}>} p.categories
 * @param {Array<{date:any,name:string,holiday?:boolean}>} p.customDays
 */
function buildDigest({ dateKey, nowMs, memberUid, memberName, names, docs, categories = [], customDays = [] }) {
  const dn = parseKey(dateKey);
  if (dn == null) throw new Error('bad date');
  const today = calc.kstParts(nowMs).dn;
  // 오늘 요약이면 지금 시각 기준으로 마감 지남을 가리고, 다른 날짜면 그날 0시 기준
  const refMs = dn === today ? nowMs : calc.kstMidnightMs(dn);
  const nameOf = (uid) => (uid && names && names[uid]) || null;

  const events = [];
  const todos = [];
  for (const doc of docs) {
    const data = doc.data || {};
    // 프라이버시: 같이 보기(shared) 항목만. 소유자가 대상 구성원이어도 private 은 절대 내보내지 않는다.
    if (data.visibility !== 'shared') continue;
    if (!data.start) continue;
    const item = calc.toItem(doc.id, data);
    if (item.type === 'event') {
      if (!calc.occursOn(item, dn)) continue;
      events.push({
        id: item.id,
        title: item.title,
        allDay: item.allDay,
        time: calc.eventTimeLabel(item),
        location: item.location,
        categories: categoryNames(item, categories),
        ownerName: nameOf(item.ownerUid),
        subscription: item.subscriptionId != null,
        _allDay: item.allDay,
        _minutes: item.start.h * 60 + item.start.mi,
        _startMs: item.startMs,
      });
    } else {
      if (!calc.isMineTo(item, memberUid)) continue;
      const done = calc.isDoneOn(item, dn);
      const overdue = !done && calc.isOverdue(item, refMs);
      if (!calc.occursOn(item, dn) && !overdue) continue;
      const shownDn = item.isRecurring ? dn : item.start.dn;
      todos.push({
        id: item.id,
        title: item.title,
        time: calc.todoTimeLabel(item),
        done,
        overdue,
        assigneeName: nameOf(item.assignee),
        ownerName: nameOf(item.ownerUid),
        checklistLeft: calc.checksLeftOn(item, dn),
        dday: item.dday ? calc.ddayLabel(shownDn, dn) : null,
        categories: categoryNames(item, categories),
        _allDay: item.allDay,
        _minutes: item.start.h * 60 + item.start.mi,
        _startMs: item.startMs,
      });
    }
  }
  events.sort(bySchedule);
  todos.sort(bySchedule);
  const strip = (o) => {
    const out = { ...o };
    delete out._allDay;
    delete out._minutes;
    delete out._startMs;
    return out;
  };

  const custom = customDays
    .map((c) => ({ dn: calc.kstParts(calc.millis(c.date)).dn, name: String(c.name || ''), holiday: c.holiday !== false }))
    .filter((c) => c.name);
  const holidays = [...new Set(holidayNamesOn(dn, custom))];

  return { date: dateKey, member: memberName, holidays, events: events.map(strip), todos: todos.map(strip) };
}

/**
 * 같은 키의 결과를 ttlMs 동안 기억한다 (Firestore 읽기를 줄이려고).
 * - 동시에 같은 키가 오면 진행 중인 요청 하나를 같이 기다린다 (6번 연속 호출해도 읽기는 한 번).
 * - 실패(throw)는 기억하지 않는다. 키는 최대 maxKeys 개만 두고 오래된 것부터 버린다.
 */
function ttlCache(fn, ttlMs, now = Date.now, maxKeys = 50) {
  if (!(ttlMs > 0)) return fn;
  const store = new Map(); // key -> { at, promise }
  const cached = (key) => {
    const t = now();
    const hit = store.get(key);
    if (hit && t - hit.at < ttlMs) return hit.promise;
    const promise = Promise.resolve().then(() => fn(key));
    const entry = { at: t, promise };
    store.delete(key);
    store.set(key, entry);
    while (store.size > maxKeys) store.delete(store.keys().next().value);
    promise.catch(() => {
      if (store.get(key) === entry) store.delete(key);
    });
    return promise;
  };
  cached.clear = () => store.clear(); // 쓰기 뒤에 바로 새 데이터를 보이게 할 때
  return cached;
}

const DEFAULT_CACHE_MS = 10 * 60 * 1000; // 이 시간 안의 같은 요청은 Firestore 를 다시 읽지 않는다

const MIN_TOKEN_LENGTH = 16; // 서버에 저장된 토큰이 이보다 짧거나 비어 있으면 모든 요청을 거절한다

/** 상수 시간 토큰 비교 (길이가 달라도 같은 시간이 걸리게 해시로 비교) */
function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) return false;
  // 시크릿을 저장할 때 끝에 줄바꿈/공백이 같이 들어가기 쉽다. HTTP 헤더 값은 앞뒤 공백이 잘려 오니 서버 쪽도 같게 맞춘다.
  expected = expected.trim();
  if (expected.length < MIN_TOKEN_LENGTH) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b) === true;
}

function bearerOf(req) {
  const h = typeof req.get === 'function' ? req.get('authorization') : req.headers && req.headers.authorization;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(typeof h === 'string' ? h : '');
  return m ? m[1] : '';
}

/**
 * HTTP 핸들러를 만든다.
 * @param {object} deps
 * @param {() => string} deps.getToken 서버에 저장된 토큰 (비어 있으면 모든 요청을 거절)
 * @param {(member: string) => Promise<{spaceId:string, uid:string, name:string, names:object}|{error:'not_found'|'ambiguous'}>} deps.findMember
 * @param {(spaceId: string) => Promise<{docs:Array, categories:Array, customDays:Array}>} deps.loadSpace
 * @param {() => number} [deps.now]
 * @param {(msg: string) => void} [deps.log] 토큰/헤더는 절대 넘기지 않는다
 * @param {number} [deps.cacheMs] 구성원 찾기/공간 읽기 결과를 기억하는 시간(ms). 0 이면 끈다
 */
function createDigestHandler({ getToken, findMember: findMemberRaw, loadSpace: loadSpaceRaw, now = Date.now, log = () => {}, cacheMs = 0 }) {
  // 구성원 찾기와 공간 읽기는 cacheMs 동안 기억한다 (공간 데이터는 같이 보기 항목만 담겨 있어서 프라이버시는 그대로다).
  const findMember = ttlCache(findMemberRaw, cacheMs, now);
  const loadSpace = ttlCache(loadSpaceRaw, cacheMs, now);
  const send = (res, status, body) => {
    res.set('Cache-Control', 'no-store');
    res.status(status).json(body);
  };
  return async function dailyDigestHandler(req, res) {
    if (req.method !== 'GET') {
      res.set('Allow', 'GET');
      return send(res, 405, { error: 'GET만 쓸 수 있어' });
    }
    // 인증: 서버 토큰이 설정돼 있고, 요청의 Bearer 토큰이 같아야 한다. 그 외에는 모두 거절(닫힌 쪽으로 실패).
    const expected = getToken();
    const provided = bearerOf(req);
    const authorized = tokenMatches(provided, expected) === true;
    // 값은 절대 남기지 않고, 상태만 남긴다 (서버 토큰 설정 여부 / 헤더 유무 / 결과)
    log(`dailyDigest auth=${authorized ? 'ok' : 'denied'} serverToken=${typeof expected === 'string' && expected.trim().length >= MIN_TOKEN_LENGTH ? 'set' : 'missing'} header=${provided ? 'present' : 'absent'}`);
    if (!authorized) {
      res.set('WWW-Authenticate', 'Bearer');
      return send(res, 401, { error: '인증이 필요해' });
    }
    const q = req.query || {};
    const member = typeof q.member === 'string' ? q.member.trim() : '';
    if (!member || member.length > 128) return send(res, 400, { error: 'member 가 필요해' });
    const nowMs = now();
    let dateKey = todayKeyKst(nowMs);
    if (q.date !== undefined) {
      if (typeof q.date !== 'string' || parseKey(q.date) == null) return send(res, 400, { error: 'date 는 yyyy-MM-dd 형식이야' });
      dateKey = q.date;
    }
    try {
      const found = await findMember(member);
      if (found.error === 'not_found') return send(res, 404, { error: '구성원을 찾을 수 없어' });
      if (found.error) return send(res, 400, { error: '구성원이 여러 공간/이름에 걸쳐 있어서 uid 로 지정해 줘' });
      const data = await loadSpace(found.spaceId);
      const body = buildDigest({
        dateKey, nowMs, memberUid: found.uid, memberName: found.name, names: found.names,
        docs: data.docs, categories: data.categories, customDays: data.customDays,
      });
      log(`dailyDigest ok date=${dateKey} events=${body.events.length} todos=${body.todos.length}`);
      return send(res, 200, body);
    } catch (e) {
      log(`dailyDigest error ${e && e.message ? e.message : 'unknown'}`);
      return send(res, 500, { error: '요약을 만들지 못했어' });
    }
  };
}

/** Firestore 에서 구성원이 속한 공간 찾기: uid 로 먼저, 없으면 이름표로. */
async function findMemberInFirestore(db, member) {
  const hits = new Map(); // `${spaceId}/${uid}` -> info
  const consider = (snap) => {
    const sp = snap.data() || {};
    const members = Array.isArray(sp.members) ? sp.members : [];
    const names = sp.names && typeof sp.names === 'object' ? sp.names : {};
    for (const uid of members) {
      if (uid === member || names[uid] === member) {
        hits.set(`${snap.id}/${uid}`, { spaceId: snap.id, uid, name: names[uid] || member, names });
      }
    }
  };
  const byUid = await db.collection('spaces').where('members', 'array-contains', member).get();
  byUid.forEach(consider);
  if (hits.size === 0) {
    const all = await db.collection('spaces').get();
    all.forEach(consider);
  }
  if (hits.size === 0) return { error: 'not_found' };
  if (hits.size > 1) return { error: 'ambiguous' };
  return [...hits.values()][0];
}

/** 공간 데이터 읽기. 항목은 쿼리에서도 shared 만 가져온다 (buildDigest 가 한 번 더 거른다). */
async function loadSpaceFromFirestore(db, spaceId) {
  const base = db.collection('spaces').doc(spaceId);
  const [items, cats, hols] = await Promise.all([
    base.collection('items').where('visibility', '==', 'shared').get(),
    base.collection('categories').get(),
    base.collection('holidays').get(),
  ]);
  return {
    docs: items.docs.map((d) => ({ id: d.id, data: d.data() })),
    categories: cats.docs.map((d) => ({ id: d.id, name: d.data().name, order: d.data().order })),
    customDays: hols.docs.map((d) => d.data()),
  };
}

module.exports = {
  buildDigest, createDigestHandler, ttlCache, bearerOf, DEFAULT_CACHE_MS, tokenMatches, todayKeyKst, MIN_TOKEN_LENGTH,
  findMemberInFirestore, loadSpaceFromFirestore, DEFAULT_CATEGORY_NAMES, SUBSCRIPTION_CATEGORY_NAME,
};
