const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const sqlite3 = require("sqlite3");
const createChannels = require("../channels.js");

// channels.js thật trên SQLite trong bộ nhớ. Token "T<id>:<quyền,quyền>" -> người dùng id với các quyền đó.
async function boot(fetchImpl) {
  const db = new sqlite3.Database(":memory:");
  const run = (s, p = []) => new Promise((res, rej) => db.run(s, p, function (e) { e ? rej(e) : res({ changes: this.changes, lastID: this.lastID }); }));
  const get = (s, p = []) => new Promise((res, rej) => db.get(s, p, (e, r) => (e ? rej(e) : res(r))));
  const all = (s, p = []) => new Promise((res, rej) => db.all(s, p, (e, r) => (e ? rej(e) : res(r))));
  await run("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT)");
  await run("CREATE TABLE machines (machine_id TEXT PRIMARY KEY, user_id INTEGER)");
  const app = express(); app.use(express.json());
  const parse = (req) => { const m = /^Bearer T(\d+):(.*)$/.exec(req.headers.authorization || ""); return m ? { id: Number(m[1]), username: "u" + m[1], permissions: m[2] ? m[2].split(",") : [] } : null; };
  const authenticate = (req, res, next) => { const u = parse(req); if (!u) return res.status(401).json({ message: "no" }); req.user = u; next(); };
  const mod = createChannels({
    app, run, get, all, authenticate, fetchImpl, log: { error() {}, warn() {}, info() {} },
    verifyAppToken: async (t) => { const m = /^T(\d+):/.exec(t); return m ? { ok: true, user: { id: Number(m[1]), username: "u" + m[1] }, machine: { machine_id: "M" + m[1] } } : { ok: false, code: 401, reason: "token" }; },
  });
  await mod.initDb();
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = "http://127.0.0.1:" + server.address().port;
  const as = (id, perms) => async (m, p, body) => {
    const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", Authorization: `Bearer T${id}:${perms}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  return { run, get, all, as, close: () => { server.close(); db.close(); } };
}

const OK_FETCH = async () => ({ ok: true, status: 200, json: async () => ({ items: [] }), text: async () => "{}" });
const KEY_A = "AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1", KEY_B = "AIzaSyBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2", KEY_SHARED = "AIzaSySSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSS3";
const USER = "youtube:own,channels:read:own,channels:manage:own";
const ADMIN = "youtube:manage,channels:read,channels:manage";

test("mỗi tài khoản có khóa riêng: A đặt không ảnh hưởng B; chỉ thấy 4 ký tự cuối; khóa lưu dạng mã hóa", async () => {
  const t = await boot(OK_FETCH);
  try {
    const a = t.as(1, USER), b = t.as(2, USER);
    let r = await a("PUT", "/api/youtube-key", { key: KEY_A, verify: false });
    assert.equal(r.status, 200);
    assert.deepEqual({ set: r.data.set, source: r.data.source, hint: r.data.hint }, { set: true, source: "own", hint: KEY_A.slice(-4) });
    r = await b("GET", "/api/youtube-key");
    assert.deepEqual({ set: r.data.set, source: r.data.source }, { set: false, source: null }, "B chưa có khóa dù A đã đặt");
    await b("PUT", "/api/youtube-key", { key: KEY_B, verify: false });
    assert.equal((await a("GET", "/api/youtube-key")).data.hint, KEY_A.slice(-4));
    assert.equal((await b("GET", "/api/youtube-key")).data.hint, KEY_B.slice(-4));
    const rows = await t.all("SELECT owner_id, key_enc FROM yt_keys ORDER BY owner_id");
    assert.deepEqual(rows.map((x) => x.owner_id), [1, 2]);
    assert.ok(!JSON.stringify(rows).includes(KEY_A) && !JSON.stringify(rows).includes(KEY_B), "khóa phải lưu dạng mã hóa");
    for (const res of [await a("GET", "/api/youtube-key"), await b("GET", "/api/youtube-key")]) assert.ok(!JSON.stringify(res.data).includes("AIzaSy"), "không trả khóa về giao diện");
  } finally { t.close(); }
});

test("khóa chung làm dự phòng; có khóa riêng thì ưu tiên khóa riêng; xóa khóa riêng thì quay về khóa chung", async () => {
  const t = await boot(OK_FETCH);
  try {
    const admin = t.as(9, ADMIN), a = t.as(1, USER);
    assert.equal((await admin("PUT", "/api/youtube-key/shared", { key: KEY_SHARED, verify: false })).status, 200);
    let r = await a("GET", "/api/youtube-key");
    assert.deepEqual({ set: r.data.set, source: r.data.source }, { set: true, source: "shared" });
    assert.equal(r.data.shared, undefined, "người thường không được biết chi tiết khóa chung");
    await a("PUT", "/api/youtube-key", { key: KEY_A, verify: false });
    assert.equal((await a("GET", "/api/youtube-key")).data.source, "own");
    r = await a("DELETE", "/api/youtube-key");
    assert.equal(r.data.source, "shared", "xóa khóa riêng thì dùng lại khóa chung");
  } finally { t.close(); }
});

test("quyền: thiếu youtube:own thì không đặt được; chỉ admin đặt/xóa khóa chung; admin không đọc được khóa riêng của user", async () => {
  const t = await boot(OK_FETCH);
  try {
    const noPerm = t.as(3, "channels:read:own"), user = t.as(1, USER), admin = t.as(9, ADMIN);
    assert.equal((await noPerm("PUT", "/api/youtube-key", { key: KEY_A, verify: false })).status, 403);
    assert.equal((await user("PUT", "/api/youtube-key/shared", { key: KEY_SHARED, verify: false })).status, 403);
    assert.equal((await user("DELETE", "/api/youtube-key/shared")).status, 403);
    await user("PUT", "/api/youtube-key", { key: KEY_A, verify: false });
    await admin("DELETE", "/api/youtube-key/shared");
    assert.equal((await user("GET", "/api/youtube-key")).data.source, "own", "admin xóa khóa chung không chạm khóa riêng của user");
    assert.equal((await admin("GET", "/api/youtube-key")).data.set, false, "admin chỉ thấy khóa của chính admin, không thấy khóa của user");
    assert.equal((await admin("GET", "/api/youtube-key")).data.canManageShared, true);
    assert.equal((await user("GET", "/api/youtube-key")).data.canManageShared, false);
  } finally { t.close(); }
});

test("định dạng sai bị từ chối; khóa bị YouTube từ chối thì không lưu", async () => {
  const bad = async () => ({ ok: false, status: 400, json: async () => ({ error: { message: "API key not valid", errors: [{ reason: "keyInvalid" }] } }), text: async () => "{}" });
  const t = await boot(bad);
  try {
    const a = t.as(1, USER);
    assert.equal((await a("PUT", "/api/youtube-key", { key: "ngan", verify: false })).status, 400);
    assert.equal((await a("PUT", "/api/youtube-key", { key: "co khoang trang AIzaSyAAAAAAAAAAAAAAAAAAAA", verify: false })).status, 400);
    const r = await a("PUT", "/api/youtube-key", { key: KEY_A });
    assert.equal(r.status, 400);
    assert.equal((await t.all("SELECT * FROM yt_keys")).length, 0, "khóa sai không được lưu");
  } finally { t.close(); }
});

test("lấy URL nguồn qua app: chưa có khóa thì báo no-key; có khóa thì chỉ dùng khóa của chủ kênh, không bao giờ khóa người khác; đường web vẫn chỉ xem", async () => {
  const seen = [];
  const spy = async (url, init) => { seen.push(String(url) + " " + JSON.stringify((init && init.headers) || {})); return { ok: true, status: 200, json: async () => ({ items: [] }), text: async () => "{}" }; };
  const t = await boot(spy);
  try {
    const a = t.as(1, USER);
    await t.run("INSERT INTO channel_configs (user_id, machine_id, name, source_handle, created_at, updated_at) VALUES (1,'M1','K1','@nguon','x','x')");
    assert.equal((await a("POST", "/api/channel-configs/1/source-urls", {})).data.code, "web-readonly", "đường web vẫn bị chặn (web chỉ xem)");
    let r = await a("POST", "/api/app/channels/1/source-urls", {});
    assert.equal(r.status, 424); assert.equal(r.data.code, "no-key", "chưa có khóa nào");
    await a("PUT", "/api/youtube-key", { key: KEY_A, verify: false });
    await t.as(2, USER)("PUT", "/api/youtube-key", { key: KEY_B, verify: false });
    seen.length = 0;
    await a("POST", "/api/app/channels/1/source-urls", {}).catch(() => {});
    assert.ok(seen.length > 0, "đã gọi YouTube");
    assert.ok(seen.every((x) => !x.includes(KEY_B)), "không dùng khóa của người khác");
    assert.ok(seen.some((x) => x.includes(KEY_A)), "dùng khóa của chủ kênh");
    // số liệu kênh cũng theo khóa của chính người dùng
    seen.length = 0; await a("GET", "/api/app/youtube-stats").catch(() => {});
    assert.ok(seen.every((x) => !x.includes(KEY_B)));
  } finally { t.close(); }
});
