// SL 런처 서버 v1.1.0 — 외부 패키지 없이 Node.js 18+ 만으로 동작합니다.
// 서버 권위형: 롤·구매·장착·외형 변경은 서버가 검증하고, 방(실시간)은 SSE + POST 로 동기화합니다.
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto"), os = require("os");
const SERVER_VERSION = "1.1.0";
const PORT = process.env.PORT || 3000;
// 계정 저장 위치: DATA_DIR > (이 폴더에 data.json 이 있으면 이 폴더) > 홈 폴더의 sl-launcher-data
const DIR = process.env.DATA_DIR || (fs.existsSync(path.join(__dirname, "data.json")) ? __dirname : path.join(os.homedir(), "sl-launcher-data"));
const FILE = path.join(DIR, "data.json"), PUB = path.join(__dirname, "public");
const DAY = 864e5, SESSION_DAYS = 30, MAX_SESSIONS = 5;
const ADMIN_KEY = process.env.ADMIN_KEY || "";

// ───────── 로그 · 모니터링 ─────────
const LOGS = [], M = { req: 0, err: 0, blocked: 0, start: Date.now() };
function log(level, msg, meta) {
  LOGS.push({ t: new Date().toISOString(), level, msg, ...(meta || {}) }); if (LOGS.length > 500) LOGS.shift();
  console.log("[" + level + "] " + msg + (meta ? " " + JSON.stringify(meta) : ""));
}

// ───────── 게임 규칙 (서버가 기준) ─────────
const DEN = [2, 4, 8, 20, 60, 200, 1000, 5000, 20000, 100000, 1000000];
const SK = ["#f5cd30", "#f5d0b0", "#e0ac82", "#b97c52", "#7a4a2c", "#9fe3a0", "#a8c8f0"];
const CL = ["#e03a3a", "#0d69ac", "#4b974b", "#f5cd30", "#8a5be8", "#e76f9b", "#222222", "#eeeeee", "#e8762c"];
const HC = ["#1d1410", "#6b3f1d", "#d9a441", "#e03a3a", "#8a5be8", "#eeeeee"];
const DU = { skin: SK[0], hs: 0, hair: HC[0], face: 0, shirt: "#0d69ac", pt: 0, sc: "#eeeeee", pants: "#4b974b", ps: 0, hat: 0, hc: "#e03a3a" };
const luck = d => 1 + d.lv * 0.25, cdms = d => Math.max(250, 1500 - d.sp * 150);
const costL = d => Math.round(30 * Math.pow(1.6, d.lv)), costS = d => Math.round(40 * Math.pow(1.7, d.sp));
const pickAura = L => { for (let i = DEN.length - 1; i >= 0; i--) if (crypto.randomInt(1e9) / 1e9 < L / DEN[i]) return i; return 0; };
const int = (v, lo, hi, def) => Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : def;
const pal = (a, v, def) => a.includes(v) ? v : def;
const cleanU = u => { u = u && typeof u === "object" ? u : {}; return {
  skin: pal(SK, u.skin, DU.skin), hs: int(u.hs, 0, 3, 0), hair: pal(HC, u.hair, DU.hair), face: int(u.face, 0, 2, 0),
  shirt: pal(CL, u.shirt, DU.shirt), pt: int(u.pt, 0, 5, 0), sc: pal(CL, u.sc, DU.sc), pants: pal(CL, u.pants, DU.pants),
  ps: int(u.ps, 0, 1, 0), hat: int(u.hat, 0, 3, 0), hc: pal(CL, u.hc, DU.hc) }; };
const newData = () => ({ u: { ...DU }, eq: -1, coins: 0, rolls: 0, lv: 0, sp: 0, auto: false, own: {}, lr: 0 });
function fixD(d) {
  d = d && typeof d === "object" ? d : {}; const own = {};
  for (const k in (d.own || {})) { const i = +k; if (i >= 0 && i < DEN.length && d.own[k] > 0) own[i] = Math.floor(d.own[k]); }
  return { u: cleanU(d.u), eq: (d.eq in own) ? d.eq : -1, coins: Math.max(0, Math.floor(d.coins) || 0), rolls: Math.max(0, Math.floor(d.rolls) || 0),
    lv: int(d.lv, 0, 200, 0), sp: int(d.sp, 0, 7, 0), auto: false, own, lr: 0 };
}
const pub = d => { const { lr, ...x } = d; return x; };

// ───────── 저장소 + 마이그레이션(백업 후 적용, 실패 시 원본 유지) ─────────
let DB = { v: 2, acc: {}, ses: {} };
try { DB = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch {}
DB.acc = DB.acc || {}; DB.ses = DB.ses || {};
let dirty = false;
if ((DB.v || 1) < 2) {
  const raw = JSON.stringify(DB), from = DB.v || 1;
  try {
    if (fs.existsSync(FILE)) fs.copyFileSync(FILE, FILE + ".v" + from + ".bak");
    for (const id in DB.acc) DB.acc[id].d = fixD(DB.acc[id].d);
    DB.v = 2; dirty = true; log("info", "데이터 마이그레이션 완료", { from, to: 2, accounts: Object.keys(DB.acc).length });
  } catch (e) { DB = JSON.parse(raw); log("error", "마이그레이션 실패 — 원본 유지", { e: String(e) }); }
}
function flush() {
  if (!dirty) return; dirty = false;
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(FILE + ".tmp", JSON.stringify(DB)); fs.renameSync(FILE + ".tmp", FILE); }
  catch (e) { dirty = true; log("error", "저장 실패", { e: String(e) }); }
}
setInterval(flush, 2000);

// ───────── 인증 · 세션 ─────────
const sha = x => crypto.createHash("sha256").update(x).digest("hex");
const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 64, (e, k) => e ? no(e) : ok(k)));
function newSession(id) {
  const tok = crypto.randomBytes(32).toString("hex");
  const mine = Object.entries(DB.ses).filter(([, s]) => s.id === id).sort((a, b) => a[1].exp - b[1].exp);
  while (mine.length >= MAX_SESSIONS) delete DB.ses[mine.shift()[0]];          // 기기 5대 초과 시 가장 오래된 세션 해제
  DB.ses[sha(tok)] = { id, exp: Date.now() + SESSION_DAYS * DAY }; dirty = true; return tok;
}
function auth(req) {
  const m = /^Bearer (\w{64})$/.exec(req.headers.authorization || ""); if (!m) return null;
  const s = DB.ses[sha(m[1])]; if (!s || s.exp < Date.now() || !DB.acc[s.id]) return null;
  return { id: s.id, key: sha(m[1]) };
}
setInterval(() => { const n = Date.now(); for (const k in DB.ses) if (DB.ses[k].exp < n) { delete DB.ses[k]; dirty = true; } }, 36e5);

// 속도 제한: 로그인 IP 제한 + 사용자별 토큰 버킷
const tries = new Map();
function limited(req) {
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const now = Date.now(), t = tries.get(ip) || { n: 0, r: now + 6e5 };
  if (now > t.r) { t.n = 0; t.r = now + 6e5; } t.n++; tries.set(ip, t); return t.n > 20;
}
const RL = new Map();
function rate(key, perSec, burst) {
  const now = Date.now(); let b = RL.get(key); if (!b) RL.set(key, b = { n: burst, t: now });
  b.n = Math.min(burst, b.n + (now - b.t) / 1000 * perSec); b.t = now; if (b.n < 1) return false; b.n--; return true;
}

// ───────── 버전 관리 · 점진적 배포 ─────────
const sv = v => String(v || "0").split(".").map(n => parseInt(n) || 0);
const cmpv = (a, b) => { a = sv(a); b = sv(b); for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0) ? -1 : 1; return 0; };
let relC = { t: 0, v: null };
function REL() {
  if (Date.now() - relC.t > 5000) {
    let r = {}; try { r = JSON.parse(fs.readFileSync(path.join(__dirname, "release.json"), "utf8")); } catch {}
    relC = { t: Date.now(), v: { latest: r.latest || SERVER_VERSION, min: r.min || "1.1.0", notes: r.notes || "", rollout: r.rollout == null ? 100 : +r.rollout } };
  }
  return relC.v;
}
const bucket = uid => parseInt(sha(uid).slice(0, 6), 16) % 100;

// ───────── 방 · 실시간 (서버 권위형) ─────────
const W = 1800, H = 1200, SX = W / 2, SY = H / 2 + 120, MAXSPD = 220;
const CODE = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const ROOMS = new Map(), USERROOM = new Map(), ONLINE = new Map(), EV = new Map(), INV = new Map(), TK = new Map(), RIDS = new Map();
let EID = 0;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function emit(uid, type, data) {                       // 신뢰 전달: id 부여 + 재접속 시 재전송 버퍼
  const e = { id: ++EID, type, data }; let b = EV.get(uid); if (!b) EV.set(uid, b = []);
  b.push(e); if (b.length > 200) b.shift();
  const c = ONLINE.get(uid); if (c) c.write("id: " + e.id + "\nevent: " + type + "\ndata: " + JSON.stringify(data) + "\n\n");
}
const roomCast = (r, type, data, skip) => { for (const uid of r.p.keys()) if (uid !== skip) emit(uid, type, data); };
const look = uid => ({ u: DB.acc[uid].d.u, eq: DB.acc[uid].d.eq });
const roomFull = r => ({ code: r.code, name: r.name, host: r.host, max: r.max, priv: r.priv,
  players: [...r.p].map(([id, p]) => ({ id, x: p.x, y: p.y, f: p.f, m: p.m ? 1 : 0, conn: p.conn, ...look(id) })) });
function addPlayer(r, uid) {
  r.p.set(uid, { x: SX + (Math.random() - .5) * 120, y: SY + (Math.random() - .5) * 60, f: 1, m: 0, t: Date.now(), conn: ONLINE.has(uid), grace: null });
  USERROOM.set(uid, r.code); r.dirty = true;
}
function leaveRoom(uid, why) {
  const code = USERROOM.get(uid); if (!code) return; USERROOM.delete(uid);
  const r = ROOMS.get(code); if (!r) return;
  const p = r.p.get(uid); if (p && p.grace) clearTimeout(p.grace); r.p.delete(uid);
  if (!r.p.size) { ROOMS.delete(code); log("info", "방 삭제(비어 있음)", { code }); return; }
  if (r.host === uid) { r.host = ([...r.p].find(([, q]) => q.conn) || [...r.p][0])[0]; roomCast(r, "host", { host: r.host, why }); }
  roomCast(r, "leave", { id: uid, why }); r.dirty = true; log("info", "방 퇴장", { code, id: uid, why });
}
setInterval(() => {                                  // 10Hz 위치 스냅샷 (손실돼도 다음 틱이 덮어씀 → id 없음)
  for (const r of ROOMS.values()) {
    if (!r.dirty) continue; r.dirty = false;
    const data = "event: snap\ndata: " + JSON.stringify([...r.p].map(([id, p]) => [id, Math.round(p.x), Math.round(p.y), p.f, p.m ? 1 : 0])) + "\n\n";
    for (const [id, p] of r.p) { const c = ONLINE.get(id); if (c && p.conn) c.write(data); }
  }
}, 100);
setInterval(() => { for (const c of ONLINE.values()) c.write(":\n\n"); }, 15000);   // 연결 유지 신호
setInterval(() => {
  const n = Date.now();
  for (const [k, v] of TK) if (v.exp < n) TK.delete(k);
  for (const [k, v] of RIDS) if (n - v.t > 12e4) RIDS.delete(k);
  for (const [k, v] of RL) if (n - v.t > 6e4) RL.delete(k);
  for (const uid of EV.keys()) if (!ONLINE.has(uid) && !USERROOM.has(uid)) EV.delete(uid);
}, 6e4);
function closeStream(uid) { const c = ONLINE.get(uid); if (c) { ONLINE.delete(uid); try { c.end(); } catch {} } }

// 서버 권위형 행동 처리 (롤/구매/장착/외형)
function doAct(uid, d, b) {
  const now = Date.now(), bad = (code, error, x) => ({ code, body: { error, ...x } });
  const roomOf = () => ROOMS.get(USERROOM.get(uid));
  switch (b.type) {
    case "roll": {
      const need = cdms(d) * 0.8; if (now - d.lr < need) return bad(429, "너무 빨라요.", { wait: Math.ceil(need - (now - d.lr)) });
      const i = pickAura(luck(d)), gain = Math.ceil(Math.sqrt(DEN[i]));
      d.lr = now; d.coins += gain; d.rolls++; d.own[i] = (d.own[i] || 0) + 1; dirty = true;
      if (i >= 4) { const r = roomOf(); if (r) roomCast(r, "roll", { id: uid, i }); }
      return { code: 200, body: { d: pub(d), i, gain } };
    }
    case "buy": {
      if (b.what === "luck") { const c = costL(d); if (d.coins < c) return bad(402, "코인이 부족해요."); d.coins -= c; d.lv++; }
      else if (b.what === "spd") { if (d.sp >= 7) return bad(400, "이미 최대예요."); const c = costS(d); if (d.coins < c) return bad(402, "코인이 부족해요."); d.coins -= c; d.sp++; }
      else return bad(400, "알 수 없는 상품이에요.");
      dirty = true; return { code: 200, body: { d: pub(d) } };
    }
    case "equip": {
      const i = b.i; if (i !== -1 && !(Number.isInteger(i) && d.own[i] > 0)) return bad(400, "가지고 있지 않은 오라예요.");
      d.eq = i; dirty = true; const r = roomOf(); if (r) roomCast(r, "look", { id: uid, ...look(uid) });
      return { code: 200, body: { d: pub(d) } };
    }
    case "look": {
      d.u = cleanU(b.u); dirty = true; const r = roomOf(); if (r) roomCast(r, "look", { id: uid, ...look(uid) });
      return { code: 200, body: { d: pub(d) } };
    }
  }
  return bad(400, "알 수 없는 요청이에요.");
}

// ───────── HTTP ─────────
const send = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
function body(req) {
  return new Promise((ok, no) => {
    let b = ""; req.on("data", c => { b += c; if (b.length > 5e4) { no(new Error("too big")); req.destroy(); } });
    req.on("end", () => { try { ok(b ? JSON.parse(b) : {}); } catch { no(new Error("bad json")); } });
  });
}

async function api(req, res, route, url) {
  const E = (c, m, x) => send(res, c, { error: m, ...x }), O = o => send(res, 200, o);
  if (route === "ping" || route === "health") return O({ ok: true, version: SERVER_VERSION, uptime: Math.round((Date.now() - M.start) / 1000) });
  if (route === "version") {
    const rel = REL(), u = auth(req), elig = rel.rollout >= 100 || (u ? bucket(u.id) < rel.rollout : false);
    return O({ server: SERVER_VERSION, latest: rel.latest, min: rel.min, notes: rel.notes, eligible: elig });
  }
  if (route === "admin/status") {
    if (!ADMIN_KEY || (req.headers["x-admin-key"] || url.searchParams.get("key")) !== ADMIN_KEY) return E(403, "관리자 키가 필요해요. (서버 환경변수 ADMIN_KEY)");
    const lv = url.searchParams.get("level");
    return O({ version: SERVER_VERSION, uptimeSec: Math.round((Date.now() - M.start) / 1000), memMB: Math.round(process.memoryUsage().rss / 1048576), release: REL(),
      counts: { accounts: Object.keys(DB.acc).length, sessions: Object.keys(DB.ses).length, rooms: ROOMS.size, inRooms: USERROOM.size, streams: ONLINE.size },
      metrics: M, logs: LOGS.filter(l => !lv || l.level === lv).slice(-100) });
  }
  if (route === "stream") {                                                  // 실시간 연결(SSE) — 1회용 티켓으로 인증
    const t = TK.get(url.searchParams.get("ticket") || ""); TK.delete(url.searchParams.get("ticket") || "");
    if (!t || t.exp < Date.now() || !DB.acc[t.id]) { res.writeHead(401); return res.end(); }
    const uid = t.id; closeStream(uid);
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no" });
    req.socket.setNoDelay(true); req.socket.setTimeout(0); res.write("retry: 3000\n\n");
    ONLINE.set(uid, res);
    const code = USERROOM.get(uid), r = code && ROOMS.get(code), p = r && r.p.get(uid);
    if (p) { clearTimeout(p.grace); p.grace = null; if (!p.conn) { p.conn = true; roomCast(r, "conn", { id: uid, conn: true }, uid); r.dirty = true; } }
    const last = parseInt(req.headers["last-event-id"] || url.searchParams.get("last") || "0") || 0;
    if (last > 0) for (const e of EV.get(uid) || []) if (e.id > last) res.write("id: " + e.id + "\nevent: " + e.type + "\ndata: " + JSON.stringify(e.data) + "\n\n");
    const invites = (INV.get(uid) || []).filter(x => x.exp > Date.now() && ROOMS.has(x.room));
    res.write("event: hello\ndata: " + JSON.stringify({ room: r ? roomFull(r) : null, invites, server: SERVER_VERSION, now: Date.now() }) + "\n\n");
    log("info", "실시간 연결", { id: uid, replay: last > 0 });
    req.on("close", () => {
      if (ONLINE.get(uid) !== res) return; ONLINE.delete(uid);
      const c2 = USERROOM.get(uid), r2 = c2 && ROOMS.get(c2), p2 = r2 && r2.p.get(uid);
      if (p2) { p2.conn = false; p2.m = 0; roomCast(r2, "conn", { id: uid, conn: false }, uid); r2.dirty = true;
        p2.grace = setTimeout(() => leaveRoom(uid, "timeout"), 30000); }               // 30초 안에 재접속하면 자리 유지
    });
    return;
  }

  // 클라이언트 버전 호환성 검사
  const cv = req.headers["x-client-version"] || "0.0.0";
  if (cmpv(cv, REL().min) < 0) { M.blocked++; return E(426, "새 버전이 필요해요. 페이지를 새로고침해 주세요.", { update: true, latest: REL().latest }); }

  if (route === "signup" || route === "login") {
    if (req.method !== "POST") return E(405, "허용되지 않는 요청이에요.");
    if (limited(req)) return E(429, "시도가 너무 많아요. 잠시 후 다시 해주세요.");
    const b = await body(req), id = String(b.id || "").toLowerCase(), pw = String(b.pw || "");
    if (!/^[a-z0-9]{3,12}$/.test(id)) return E(400, "아이디는 영문·숫자 3~12자여야 해요.");
    if (pw.length < 4 || pw.length > 100) return E(400, "비밀번호는 4자 이상이어야 해요.");
    if (route === "signup") {
      if (DB.acc[id]) return E(409, "이미 있는 아이디예요.");
      const salt = crypto.randomBytes(16).toString("hex"), d = newData();
      DB.acc[id] = { salt, hash: (await scrypt(pw, salt)).toString("hex"), d, ts: Date.now() };
      dirty = true; log("info", "가입", { id }); return O({ token: newSession(id), id, d: pub(d) });
    }
    const a = DB.acc[id];
    if (!a) return E(401, "이 서버에 그런 사용자명이 없어요. 계정 만들기를 해주세요.");
    const h = await scrypt(pw, a.salt);
    if (!crypto.timingSafeEqual(h, Buffer.from(a.hash, "hex"))) { log("warn", "로그인 실패", { id }); return E(401, "비밀번호가 틀렸어요."); }
    return O({ token: newSession(id), id, d: pub(a.d) });
  }
  if (route === "find" || route === "reset") {            // 계정 찾기: 사용자명만 알면 됨 (보안 검증 없음)
    if (req.method !== "POST") return E(405, "허용되지 않는 요청이에요.");
    if (limited(req)) return E(429, "시도가 너무 많아요. 잠시 후 다시 해주세요.");
    const b = await body(req), id = String(b.id || "").toLowerCase(), a = DB.acc[id];
    if (!a) return E(404, "그런 사용자명이 없어요.");
    if (route === "find") return O({ id, d: { u: a.d.u, eq: a.d.eq, rolls: a.d.rolls, coins: a.d.coins, own: a.d.own } });
    const pw = String(b.pw || ""); if (pw.length < 4 || pw.length > 100) return E(400, "비밀번호는 4자 이상이어야 해요.");
    a.salt = crypto.randomBytes(16).toString("hex"); a.hash = (await scrypt(pw, a.salt)).toString("hex");
    for (const k in DB.ses) if (DB.ses[k].id === id) delete DB.ses[k];
    dirty = true; log("warn", "비밀번호 재설정", { id }); return O({ token: newSession(id), id, d: pub(a.d) });
  }

  const u = auth(req); if (!u) return E(401, "로그인이 필요해요.");
  const me = u.id, a = DB.acc[me], inRoom = () => ROOMS.get(USERROOM.get(me));
  switch (route) {
    case "me": return O({ id: me, d: pub(a.d) });
    case "ticket": { const tk = crypto.randomBytes(24).toString("hex"); TK.set(tk, { id: me, exp: Date.now() + 3e4 }); return O({ ticket: tk }); }
    case "act": {
      const b = await body(req), rid = String(b.rid || "");
      if (rid.length < 8 || rid.length > 40) return E(400, "잘못된 요청이에요.");
      const key = me + ":" + rid, hit = RIDS.get(key); if (hit) return send(res, hit.code, hit.body);    // 중복 요청 방지(멱등)
      const out = doAct(me, a.d, b); RIDS.set(key, { t: Date.now(), ...out }); return send(res, out.code, out.body);
    }
    case "logout": { const r = inRoom(); if (r) leaveRoom(me, "logout"); closeStream(me); delete DB.ses[u.key]; dirty = true; return O({ ok: true }); }
    case "logout-all": { leaveRoom(me, "logout"); closeStream(me); for (const k in DB.ses) if (DB.ses[k].id === me) delete DB.ses[k]; dirty = true; log("info", "모든 기기 로그아웃", { id: me }); return O({ ok: true }); }
    case "delete": {
      leaveRoom(me, "delete"); closeStream(me); delete DB.acc[me]; INV.delete(me);
      for (const k in DB.ses) if (DB.ses[k].id === me) delete DB.ses[k]; dirty = true; log("info", "계정 삭제", { id: me }); return O({ ok: true });
    }
    case "room/list": return O({ rooms: [...ROOMS.values()].filter(r => !r.priv).slice(0, 50).map(r => ({ code: r.code, name: r.name, host: r.host, n: r.p.size, max: r.max })) });
    case "room/state": { const r = inRoom(); return O({ room: r ? roomFull(r) : null }); }
    case "room/create": {
      if (USERROOM.has(me)) return E(409, "먼저 지금 방을 나가주세요.");
      if (ROOMS.size >= 2000) return E(503, "방이 너무 많아요. 잠시 후 다시 해주세요.");
      const b = await body(req), name = String(b.name || "").trim().slice(0, 20) || me + "의 방";
      let code; do { code = Array.from({ length: 6 }, () => CODE[crypto.randomInt(CODE.length)]).join(""); } while (ROOMS.has(code));
      const r = { code, name, host: me, max: clamp(parseInt(b.max) || 8, 2, 12), priv: !!b.priv, p: new Map(), dirty: true, created: Date.now() };
      ROOMS.set(code, r); addPlayer(r, me); log("info", "방 생성", { code, host: me }); return O({ room: roomFull(r) });
    }
    case "room/join": {
      const b = await body(req), code = String(b.code || "").toUpperCase().trim(), r = ROOMS.get(code);
      if (!r) return E(404, "그런 방이 없어요.");
      if (USERROOM.get(me) === code) return O({ room: roomFull(r) });                       // 같은 요청 반복 → 같은 결과
      if (USERROOM.has(me)) return E(409, "먼저 지금 방을 나가주세요.");
      if (r.p.size >= r.max) return E(409, "방이 가득 찼어요.");
      addPlayer(r, me); roomCast(r, "join", { id: me, ...look(me) }, me); log("info", "방 입장", { code, id: me }); return O({ room: roomFull(r) });
    }
    case "room/leave": leaveRoom(me, "leave"); return O({ ok: true });
    case "room/kick": case "room/transfer": {
      const r = inRoom(); if (!r) return E(404, "방에 있지 않아요.");
      if (r.host !== me) return E(403, "방장만 할 수 있어요.");
      const to = String((await body(req)).id || "").toLowerCase();
      if (!r.p.has(to) || to === me) return E(400, "대상을 확인해 주세요.");
      if (route === "room/kick") { leaveRoom(to, "kick"); emit(to, "kicked", { room: r.code }); log("info", "강퇴", { code: r.code, by: me, id: to }); }
      else { r.host = to; roomCast(r, "host", { host: to, why: "transfer" }); }
      return O({ ok: true });
    }
    case "room/set": {
      const r = inRoom(); if (!r) return E(404, "방에 있지 않아요."); if (r.host !== me) return E(403, "방장만 할 수 있어요.");
      const b = await body(req);
      if (typeof b.name === "string" && b.name.trim()) r.name = b.name.trim().slice(0, 20);
      if (typeof b.priv === "boolean") r.priv = b.priv;
      if (b.max != null) r.max = clamp(parseInt(b.max) || r.max, Math.max(2, r.p.size), 12);
      roomCast(r, "room", { name: r.name, priv: r.priv, max: r.max }); return O({ ok: true });
    }
    case "room/chat": {
      const r = inRoom(); if (!r) return E(404, "방에 있지 않아요.");
      if (!rate("ch:" + me, 1, 3)) return E(429, "너무 빨리 보내고 있어요.");
      const text = String((await body(req)).text || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 120);
      if (!text) return E(400, "빈 메시지예요."); roomCast(r, "chat", { id: me, text, t: Date.now() }); return O({ ok: true });
    }
    case "room/invite": {
      const r = inRoom(); if (!r) return E(404, "방에 있지 않아요.");
      if (r.priv && r.host !== me) return E(403, "비공개 방은 방장만 초대할 수 있어요.");
      if (!rate("iv:" + me, .5, 3)) return E(429, "초대를 너무 많이 보내고 있어요.");
      const to = String((await body(req)).to || "").toLowerCase();
      if (!DB.acc[to]) return E(404, "그런 사용자명이 없어요."); if (to === me) return E(400, "자기 자신은 초대할 수 없어요.");
      if (USERROOM.get(to) === r.code) return E(409, "이미 방에 있어요.");
      const iv = { room: r.code, from: me, name: r.name, exp: Date.now() + 6e5 };
      INV.set(to, [...(INV.get(to) || []).filter(x => x.exp > Date.now() && !(x.room === iv.room && x.from === me)), iv].slice(-10));
      emit(to, "invite", iv); return O({ ok: true, online: ONLINE.has(to) });
    }
    case "room/move": {
      const r = inRoom(); if (!r) return O({ ok: false }); if (!rate("mv:" + me, 15, 20)) return O({ ok: true });
      const b = await body(req), p = r.p.get(me), now = Date.now();
      let x = +b.x, y = +b.y; if (!isFinite(x) || !isFinite(y)) return E(400, "잘못된 위치예요.");
      x = clamp(x, 20, W - 20); y = clamp(y, 70, H - 10);
      const dt = clamp((now - p.t) / 1000, .02, 1.5), max = MAXSPD * dt + 40, dx = x - p.x, dy = y - p.y, d = Math.hypot(dx, dy); let fix = null;
      if (d > max) { x = p.x + dx / d * max; y = p.y + dy / d * max; fix = { x, y }; log("warn", "이동 속도 초과", { id: me, d: Math.round(d), max: Math.round(max) }); }
      p.x = x; p.y = y; p.f = b.f < 0 ? -1 : 1; p.m = !!b.m; p.t = now; r.dirty = true; return O(fix ? { fix } : { ok: true });
    }
  }
  return E(404, "없는 경로예요.");
}

const MIME = { html: "text/html; charset=utf-8", png: "image/png", webmanifest: "application/manifest+json" };
const STATIC = { "/": "index.html", "/index.html": "index.html", "/prev": "index.prev.html", "/manifest.webmanifest": "manifest.webmanifest", "/icon-192.png": "icon-192.png", "/icon-512.png": "icon-512.png" };
http.createServer(async (req, res) => {
  M.req++;
  res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Referrer-Policy", "no-referrer");
  try {
    const url = new URL(req.url, "http://x");
    if (url.pathname.startsWith("/api/")) return await api(req, res, url.pathname.slice(5), url);
    let f = STATIC[url.pathname];
    if (f) {
      let fp = path.join(PUB, f); if (!fs.existsSync(fp) && f === "index.prev.html") fp = path.join(PUB, "index.html");   // 롤백본이 없으면 현재본
      if (fs.existsSync(fp)) {
        res.writeHead(200, { "Content-Type": MIME[fp.split(".").pop()] || "application/octet-stream", "Cache-Control": f.endsWith(".png") ? "public, max-age=86400" : "no-cache" });
        return res.end(fs.readFileSync(fp));
      }
    }
    res.writeHead(404); res.end("Not found");
  } catch (e) { M.err++; log("error", "요청 처리 오류", { url: req.url, e: String(e && e.message || e) }); if (!res.headersSent) send(res, 500, { error: "서버 오류" }); }
}).listen(PORT, () => {
  log("info", "SL 런처 서버 시작", { version: SERVER_VERSION, port: +PORT, data: FILE });
  console.log("SL 런처 서버 실행 중: http://localhost:" + PORT); console.log("계정 저장 위치: " + FILE);
});
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { log("info", "서버 종료", { signal: s }); flush(); process.exit(0); });
process.on("uncaughtException", e => log("error", "예기치 못한 오류", { e: String(e && e.stack || e).slice(0, 400) }));
