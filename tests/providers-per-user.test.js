const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const sqlite3 = require("sqlite3");
const createProviders = require("../providers.js");
const createChannels = require("../channels.js");

// providers.js + channels.js thật trên SQLite trong bộ nhớ. Token "T<id>:<quyền,...>" -> người dùng id với các quyền đó.
// Nhà cung cấp giả: key "KEY-<tên>" trả về danh sách proxy do bài test cấu hình (STORE[key] = [{ ip, port, time }]).
const FUTURE = Math.floor(Date.now() / 1000) + 20 * 86400;
const FUTURE2 = Math.floor(Date.now() / 1000) + 60 * 86400;

function fakeProviderFetch(STORE) {
  return async (url, init) => {
    const body = new URLSearchParams(String(init?.body || ""));
    const key = body.get("key"), loai = body.get("loaiproxy");
    const list = STORE[key];
    if (!list) return { ok: true, status: 200, text: async () => JSON.stringify([{ status: 101 }]) };
    // chỉ trả ở loại "Viettel"; các loại khác không có proxy (status 104)
    if (loai !== "Viettel") return { ok: true, status: 200, text: async () => JSON.stringify([{ status: 104 }]) };
    return { ok: true, status: 200, text: async () => JSON.stringify(list.map((x, i) => ({ status: 100, idproxy: `${key}-${i}`, ip: x.ip, port: x.port, user: "u", type: "http", loaiproxy: "Viettel", time: x.time }))) };
  };
}

async function boot(STORE) {
  const db = new sqlite3.Database(":memory:");
  const run = (s, p = []) => new Promise((res, rej) => db.run(s, p, function (e) { e ? rej(e) : res({ changes: this.changes, lastID: this.lastID }); }));
  const get = (s, p = []) => new Promise((res, rej) => db.get(s, p, (e, r) => (e ? rej(e) : res(r))));
  const all = (s, p = []) => new Promise((res, rej) => db.all(s, p, (e, r) => (e ? rej(e) : res(r))));
  await run("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT, display_name TEXT, email TEXT)");
  await run("CREATE TABLE machines (machine_id TEXT PRIMARY KEY, user_id INTEGER, note TEXT, hostname TEXT, status TEXT DEFAULT 'active', last_seen_at TEXT, app_version TEXT, created_at TEXT)");
  await run("CREATE TABLE proxies (id INTEGER PRIMARY KEY AUTOINCREMENT, machine_id TEXT, proxy_key TEXT, host_port TEXT, addr TEXT, expires_at TEXT, expires_source TEXT, in_use INTEGER DEFAULT 1)");
  await run("CREATE TABLE channels (id INTEGER PRIMARY KEY AUTOINCREMENT, machine_id TEXT, name TEXT, proxy_key TEXT)");
  const app = express(); app.use(express.json());
  const parse = (req) => { const m = /^Bearer T(\d+):(.*)$/.exec(req.headers.authorization || ""); return m ? { id: Number(m[1]), username: "u" + m[1], permissions: m[2] ? m[2].split(",") : [] } : null; };
  const authenticate = (req, res, next) => { const u = parse(req); if (!u) return res.status(401).json({ message: "no" }); req.user = u; next(); };
  const requirePermission = (p) => (req, res, next) => ((req.user.permissions || []).includes(p) ? next() : res.status(403).json({ message: "no perm" }));
  const log = { error: (...a) => { if (process.env.DBG) console.log("SRV-ERR", ...a.map((x) => (x && x.message) || x)); }, warn() {}, info() {} };
  const providers = createProviders({ app, run, get, all, authenticate, requirePermission, fetchImpl: fakeProviderFetch(STORE), log, sleepFn: async () => {} });
  const channels = createChannels({
    app, run, get, all, authenticate, log, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "{}" }),
    lookupExpiry: (addr, o) => providers.findExpiry(addr, o),
    verifyAppToken: async (t) => { const m = /^T(\d+):/.exec(t); return m ? { ok: true, user: { id: Number(m[1]), username: "u" + m[1] }, machine: { machine_id: "M" + m[1] } } : { ok: false, code: 401, reason: "token" }; },
  });
  providers.setOnSynced(() => channels.refreshExpiries());
  await providers.initDb(); await channels.initDb();
  for (const id of [1, 2, 9]) { await run("INSERT INTO users (id, username, role) VALUES (?,?,?)", [id, "u" + id, "user"]); await run("INSERT INTO machines (machine_id, user_id) VALUES (?,?)", ["M" + id, id]); }
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = "http://127.0.0.1:" + server.address().port;
  const as = (id, perms) => async (m, p, body) => {
    const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", Authorization: `Bearer T${id}:${perms}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  const waitSync = async (id, call) => { for (let i = 0; i < 100; i++) { const r = await call("GET", "/api/providers"); const p = (r.data.providers || []).find((x) => x.id === id); if (p && p.status && p.status !== "syncing") return p; await new Promise((r2) => setTimeout(r2, 20)); } throw new Error("đồng bộ không xong"); };
  return { run, get, all, as, providers, channels, waitSync, close: () => { server.close(); db.close(); } };
}
const USER = "providers:own,channels:read:own,channels:manage:own";
const ADMIN = "providers:manage,channels:read,channels:manage";
const IP = "10.0.0.5"; // cùng IP:port ở hai nhà cung cấp của hai người khác nhau

test("mỗi tài khoản có nhà cung cấp riêng: A thêm không hiện ở B; API key không bao giờ trả về; chỉ thấy 4 ký tự cuối", async () => {
  const t = await boot({ "KEY-AAAA1111": [{ ip: IP, port: "8000", time: FUTURE }], "KEY-BBBB2222": [{ ip: IP, port: "8000", time: FUTURE2 }] });
  try {
    const a = t.as(1, USER), b = t.as(2, USER);
    const r = await a("POST", "/api/providers", { kind: "proxyvn", name: "Của A", apiKey: "KEY-AAAA1111" });
    assert.equal(r.status, 200); await t.waitSync(r.data.id, a);
    const la = (await a("GET", "/api/providers")).data.providers, lb = (await b("GET", "/api/providers")).data.providers;
    assert.deepEqual(la.map((p) => p.name), ["Của A"]); assert.deepEqual(lb, [], "B không thấy nhà cung cấp của A");
    assert.equal(la[0].key_hint, "1111"); assert.ok(!JSON.stringify(la).includes("KEY-AAAA"), "không trả key");
    const row = await t.get("SELECT key_enc, owner_id FROM proxy_providers WHERE id = ?", [r.data.id]);
    assert.equal(row.owner_id, 1); assert.ok(!row.key_enc.includes("KEY-AAAA1111"), "key lưu mã hóa");
  } finally { t.close(); }
});

test("CÁCH LY: hai người có cùng ip:port ở hai nhà cung cấp riêng thì mỗi người chỉ nhận hạn của nhà cung cấp CỦA MÌNH", async () => {
  const t = await boot({ "KEY-AAAA1111": [{ ip: IP, port: "8000", time: FUTURE }], "KEY-BBBB2222": [{ ip: IP, port: "8000", time: FUTURE2 }] });
  try {
    const a = t.as(1, USER), b = t.as(2, USER);
    const ra = await a("POST", "/api/providers", { kind: "proxyvn", name: "A", apiKey: "KEY-AAAA1111" }); await t.waitSync(ra.data.id, a);
    const rb = await b("POST", "/api/providers", { kind: "proxyvn", name: "B", apiKey: "KEY-BBBB2222" }); await t.waitSync(rb.data.id, b);
    await t.run("INSERT INTO proxies (machine_id, proxy_key, host_port, addr) VALUES ('M1','k1',?,?)", [`http://${IP}:8000`, `${IP}:8000`]);
    await t.run("INSERT INTO proxies (machine_id, proxy_key, host_port, addr) VALUES ('M2','k2',?,?)", [`http://${IP}:8000`, `${IP}:8000`]);
    await t.providers.applyExpiry();
    const iso = (u) => new Date(u * 1000).toISOString();
    const pa = await t.get("SELECT expires_at FROM proxies WHERE machine_id='M1'"), pb = await t.get("SELECT expires_at FROM proxies WHERE machine_id='M2'");
    assert.equal(pa.expires_at, iso(FUTURE), "proxy của A nhận hạn từ nhà cung cấp của A");
    assert.equal(pb.expires_at, iso(FUTURE2), "proxy của B nhận hạn từ nhà cung cấp của B, không phải của A");
    const lu = await t.providers.findExpiry(`${IP}:8000`, { ownerId: 1 }), lb = await t.providers.findExpiry(`${IP}:8000`, { ownerId: 2 });
    assert.equal(lu.expiresAt, iso(FUTURE)); assert.equal(lb.expiresAt, iso(FUTURE2));
    assert.equal(await t.providers.findExpiry(`${IP}:8000`, { ownerId: 9 }), null, "người không có nhà cung cấp nào thì không tra ra gì");
    assert.equal(await t.providers.findExpiry(`${IP}:8000`), null, "thiếu chủ thì KHÔNG tra (không tra nhầm sang nhà cung cấp người khác)");
  } finally { t.close(); }
});

test("kênh của mỗi người hiện hạn proxy từ nhà cung cấp của chính họ (qua API cấu hình kênh)", async () => {
  const t = await boot({ "KEY-AAAA1111": [{ ip: IP, port: "8000", time: FUTURE }], "KEY-BBBB2222": [{ ip: IP, port: "8000", time: FUTURE2 }] });
  try {
    const a = t.as(1, USER), b = t.as(2, USER);
    const ra = await a("POST", "/api/providers", { kind: "proxyvn", name: "A", apiKey: "KEY-AAAA1111" }); await t.waitSync(ra.data.id, a);
    const rb = await b("POST", "/api/providers", { kind: "proxyvn", name: "B", apiKey: "KEY-BBBB2222" }); await t.waitSync(rb.data.id, b);
    for (const [uid, m] of [[1, "M1"], [2, "M2"]]) await t.run("INSERT INTO channel_configs (user_id, machine_id, name, proxy, created_at, updated_at) VALUES (?,?,?,?,'x','x')", [uid, m, "K" + uid, `http://${IP}:8000`]);
    const ra2 = await a("GET", "/api/app/channel-configs"), rb2 = await b("GET", "/api/app/channel-configs");
    const ca = ra2.data.channels[0], cb = rb2.data.channels[0];
    const day = (iso) => Math.ceil((Date.parse(iso) - Date.now()) / 86400000);
    assert.equal(ca.proxyDaysLeft, day(new Date(FUTURE * 1000).toISOString()), "A thấy hạn của nhà cung cấp A");
    assert.equal(cb.proxyDaysLeft, day(new Date(FUTURE2 * 1000).toISOString()), "B thấy hạn của nhà cung cấp B");
    assert.equal(ca.proxyExpiryProvider, "A"); assert.equal(cb.proxyExpiryProvider, "B");
  } finally { t.close(); }
});

test("nhà cung cấp chung làm dự phòng; nhà cung cấp riêng được ưu tiên; xóa riêng thì quay về chung", async () => {
  const t = await boot({ "KEY-SHARED00": [{ ip: IP, port: "8000", time: FUTURE2 }], "KEY-AAAA1111": [{ ip: IP, port: "8000", time: FUTURE }] });
  try {
    const admin = t.as(9, ADMIN), a = t.as(1, USER);
    const rs = await admin("POST", "/api/admin/providers", { kind: "proxyvn", name: "Chung", apiKey: "KEY-SHARED00" });
    for (let i = 0; i < 100; i++) { const p = (await admin("GET", "/api/admin/providers")).data.providers[0]; if (p && p.status !== "syncing") break; await new Promise((r) => setTimeout(r, 20)); }
    await t.run("INSERT INTO proxies (machine_id, proxy_key, host_port, addr) VALUES ('M1','k1',?,?)", [`http://${IP}:8000`, `${IP}:8000`]);
    await t.providers.applyExpiry();
    const iso = (u) => new Date(u * 1000).toISOString();
    assert.equal((await t.get("SELECT expires_at FROM proxies WHERE machine_id='M1'")).expires_at, iso(FUTURE2), "chưa có nhà cung cấp riêng thì dùng chung");
    const ra = await a("POST", "/api/providers", { kind: "proxyvn", name: "A", apiKey: "KEY-AAAA1111" }); await t.waitSync(ra.data.id, a);
    assert.equal((await t.get("SELECT expires_at FROM proxies WHERE machine_id='M1'")).expires_at, iso(FUTURE), "có nhà cung cấp riêng thì ưu tiên riêng");
    await a("DELETE", `/api/providers/${ra.data.id}`);
    assert.equal((await t.get("SELECT expires_at FROM proxies WHERE machine_id='M1'")).expires_at, iso(FUTURE2), "xóa riêng thì quay về hạn của nhà cung cấp chung");
    assert.equal((await a("GET", "/api/admin/providers")).status, 403, "user thường không vào được nhóm admin");
    assert.equal(rs.status, 200);
  } finally { t.close(); }
});

test("QUYỀN: không đọc/sửa/xóa/đồng bộ/xem kho nhà cung cấp của người khác (kể cả admin qua nhóm riêng); thiếu quyền thì bị chặn", async () => {
  const t = await boot({ "KEY-AAAA1111": [{ ip: IP, port: "8000", time: FUTURE }] });
  try {
    const a = t.as(1, USER), b = t.as(2, USER), noPerm = t.as(3, "channels:read:own"), admin = t.as(9, ADMIN);
    const ra = await a("POST", "/api/providers", { kind: "proxyvn", name: "A", apiKey: "KEY-AAAA1111" }); await t.waitSync(ra.data.id, a);
    const id = ra.data.id;
    for (const [m, p, body] of [["PUT", `/api/providers/${id}`, { name: "hack" }], ["DELETE", `/api/providers/${id}`], ["POST", `/api/providers/${id}/sync`], ["GET", `/api/providers/${id}/proxies`]]) {
      assert.equal((await b(m, p, body)).status, 404, `B không được ${m} ${p}`);
      assert.equal((await admin(m, p, body)).status, 404, `admin qua nhóm riêng cũng không đụng được nhà cung cấp của A (${m})`);
      assert.equal((await admin(m, p.replace("/api/providers", "/api/admin/providers"), body)).status, 404, `nhóm admin chỉ thấy nhà cung cấp chung (${m})`);
    }
    assert.equal((await noPerm("GET", "/api/providers")).status, 403); assert.equal((await noPerm("POST", "/api/providers", { kind: "proxyvn", apiKey: "KEY-AAAA1111" })).status, 403);
    assert.equal((await a("GET", `/api/providers/${id}/proxies`)).status, 200, "chủ thì xem được kho của mình");
    assert.equal((await t.get("SELECT name FROM proxy_providers WHERE id = ?", [id])).name, "A", "không bị sửa");
  } finally { t.close(); }
});

test("kho proxy của nhà cung cấp riêng chỉ liệt kê máy/kênh của chính chủ", async () => {
  const t = await boot({ "KEY-AAAA1111": [{ ip: IP, port: "8000", time: FUTURE }] });
  try {
    const a = t.as(1, USER);
    const ra = await a("POST", "/api/providers", { kind: "proxyvn", name: "A", apiKey: "KEY-AAAA1111" }); await t.waitSync(ra.data.id, a);
    await t.run("INSERT INTO proxies (machine_id, proxy_key, host_port, addr, in_use) VALUES ('M1','k1',?,?,1)", [`http://${IP}:8000`, `${IP}:8000`]);
    await t.run("INSERT INTO proxies (machine_id, proxy_key, host_port, addr, in_use) VALUES ('M2','k2',?,?,1)", [`http://${IP}:8000`, `${IP}:8000`]);
    await t.run("INSERT INTO channels (machine_id, name, proxy_key) VALUES ('M1','KENH_CUA_A','k1'), ('M2','KENH_CUA_B','k2')");
    const rows = (await a("GET", `/api/providers/${ra.data.id}/proxies`)).data;
    assert.equal(rows.length, 1); assert.deepEqual(rows[0].channels, ["KENH_CUA_A"], "không lộ tên kênh của người khác");
    assert.ok(!JSON.stringify(rows).includes("KENH_CUA_B") && !JSON.stringify(rows).includes("M2"));
  } finally { t.close(); }
});

test("migration: nhà cung cấp cũ (trước khi có owner_id) trở thành nhà cung cấp dùng chung, không mất dữ liệu", async () => {
  const db = new sqlite3.Database(":memory:");
  const run = (s, p = []) => new Promise((res, rej) => db.run(s, p, function (e) { e ? rej(e) : res(this); }));
  const get = (s, p = []) => new Promise((res, rej) => db.get(s, p, (e, r) => (e ? rej(e) : res(r))));
  const all = (s, p = []) => new Promise((res, rej) => db.all(s, p, (e, r) => (e ? rej(e) : res(r))));
  await run("CREATE TABLE proxy_providers (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL, key_enc TEXT NOT NULL, key_hint TEXT, enabled INTEGER DEFAULT 1, last_sync_at TEXT, last_status TEXT, last_message TEXT, created_at TEXT NOT NULL)");
  await run("INSERT INTO proxy_providers (kind, name, key_enc, key_hint, created_at) VALUES ('proxyvn','Cũ','enc','abcd','2026-01-01')");
  const p = createProviders({ app: express(), run, get, all, authenticate: (q, s, n) => n(), requirePermission: () => (q, s, n) => n(), log: { error() {} } });
  await p.initDb(); await p.initDb(); // chạy hai lần: không lỗi
  const r = await get("SELECT name, owner_id FROM proxy_providers");
  assert.deepEqual(r, { name: "Cũ", owner_id: 0 });
  db.close();
});
