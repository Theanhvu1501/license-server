const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const sqlite3 = require("sqlite3");
const createTelegram = require("../telegram");
const { encryptKey } = require("../secrets");

// telegram.js THẬT trên SQLite trong bộ nhớ, Telegram GIẢ. Token "T<id>:<quyền,...>" -> người dùng id với các quyền đó.
// Telegram giả: mỗi bot (theo token) có hàng đợi tin đến riêng; mọi sendMessage được ghi lại kèm token đã dùng.
const TOK = { shared: "100001:" + "S".repeat(35), a: "200002:" + "A".repeat(35), b: "300003:" + "B".repeat(35) };
const ID_OF = { [TOK.shared]: 100001, [TOK.a]: 200002, [TOK.b]: 300003 };
const USERNAME_OF = { [TOK.shared]: "shared_bot", [TOK.a]: "bot_a", [TOK.b]: "bot_b" };

async function boot({ polling = false } = {}) {
  const db = new sqlite3.Database(":memory:");
  const run = (s, p = []) => new Promise((res, rej) => db.run(s, p, function (e) { e ? rej(e) : res({ changes: this.changes, lastID: this.lastID }); }));
  const get = (s, p = []) => new Promise((res, rej) => db.get(s, p, (e, r) => (e ? rej(e) : res(r))));
  const all = (s, p = []) => new Promise((res, rej) => db.all(s, p, (e, r) => (e ? rej(e) : res(r))));
  await run("PRAGMA foreign_keys = ON");
  await run("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT, status TEXT DEFAULT 'active', expires_at TEXT)");
  await run("CREATE TABLE machines (machine_id TEXT PRIMARY KEY, user_id INTEGER, note TEXT, hostname TEXT)");
  const sent = [], queues = new Map(), badTokens = new Set();
  const fetchImpl = async (url, init) => {
    const m = /\/bot([^/]+)\/(\w+)/.exec(String(url)), token = m[1], method = m[2];
    const body = init?.body ? JSON.parse(init.body) : {};
    const ok = (result) => ({ ok: true, status: 200, json: async () => ({ ok: true, result }) });
    if (badTokens.has(token) || !ID_OF[token]) return { ok: false, status: 401, json: async () => ({ ok: false, error_code: 401, description: "Unauthorized" }) };
    if (method === "getMe") return ok({ id: ID_OF[token], username: USERNAME_OF[token], first_name: USERNAME_OF[token] });
    if (method === "deleteWebhook") return ok(true);
    if (method === "getUpdates") {
      const q = queues.get(token) || [];
      const out = q.filter((u) => u.update_id >= (body.offset || 0)); queues.set(token, q);
      if (!out.length) { await new Promise((r) => setTimeout(r, polling ? 15 : 5)); }
      return ok(out);
    }
    if (method === "sendMessage") { sent.push({ token, chat: body.chat_id, text: body.text }); return ok({}); }
    return ok({});
  };
  const app = express(); app.use(express.json());
  const parse = (req) => { const mm = /^Bearer T(\d+):(.*)$/.exec(req.headers.authorization || ""); return mm ? { id: Number(mm[1]), username: "u" + mm[1], permissions: mm[2] ? mm[2].split(",") : [] } : null; };
  const authenticate = (req, res, next) => { const u = parse(req); if (!u) return res.status(401).json({ message: "no" }); req.user = u; next(); };
  const requirePermission = (p) => (req, res, next) => ((req.user.permissions || []).includes(p) ? next() : res.status(403).json({ message: "no perm" }));
  const PERMS = { user: ["monitor:read:own", "telegram:use", "telegram:own"], admin: ["monitor:read", "monitor:read:own", "telegram:use", "telegram:manage"] };
  const tg = createTelegram({ app, run, get, all, authenticate, requirePermission, loadAlertsFor: async () => [], getPermissions: async (role) => PERMS[role] || [], log: { error() {}, info() {} }, fetchImpl });
  await tg.initDb();
  for (const [id, name, role] of [[1, "a", "user"], [2, "b", "user"], [9, "root", "admin"]]) await run("INSERT INTO users (id, username, role) VALUES (?,?,?)", [id, name, role]);
  for (const [mid, uid] of [["M1", 1], ["M2", 2]]) await run("INSERT INTO machines (machine_id, user_id, note) VALUES (?,?,?)", [mid, uid, "Máy " + mid]);
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = "http://127.0.0.1:" + server.address().port;
  const as = (id, perms) => async (m, p, body) => {
    const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", Authorization: `Bearer T${id}:${perms}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  const say = (token, chatId, text, uid) => { const q = queues.get(token) || []; q.push({ update_id: q.length + 1, message: { text, chat: { id: chatId, type: "private", first_name: "X" } } }); queues.set(token, q); };
  const waitFor = async (cond, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 20)); } return false; };
  return { tg, run, get, all, as, sent, say, badTokens, waitFor, close: () => { tg.stop(); server.close(); db.close(); } };
}
const USER = "telegram:use,telegram:own", ADMIN = "telegram:use,telegram:manage";

test("mỗi tài khoản nối bot RIÊNG của mình; token không bao giờ trả về; admin không thấy bot của user", async () => {
  const t = await boot();
  try {
    const a = t.as(1, USER), admin = t.as(9, ADMIN);
    let r = await a("PUT", "/api/telegram/bot", { token: TOK.a });
    assert.equal(r.status, 200); assert.equal(r.data.bot.username, "bot_a");
    r = await a("GET", "/api/telegram/bot");
    assert.deepEqual({ configured: r.data.configured, shared: r.data.shared, user: r.data.bot.username }, { configured: true, shared: false, user: "bot_a" });
    assert.ok(!JSON.stringify(r.data).includes("AAAAAAAA"), "không trả token");
    const row = await t.get("SELECT owner_id, token_enc FROM telegram_bot WHERE owner_id = 1");
    assert.ok(row && !row.token_enc.includes("AAAAAAAA"), "token lưu mã hóa");
    assert.equal((await admin("GET", "/api/admin/telegram")).data.configured, false, "bot dùng chung vẫn chưa có (bot của user không lọt sang)");
    assert.equal((await admin("GET", "/api/telegram/bot")).data.configured, false, "admin không thấy bot của user ở nhóm 'của tôi'");
  } finally { t.close(); }
});

test("một bot chỉ nối được ở MỘT tài khoản (tránh hai nơi cùng nhận tin); bot chung không bị chiếm bởi user", async () => {
  const t = await boot();
  try {
    const a = t.as(1, USER), b = t.as(2, USER), admin = t.as(9, ADMIN);
    assert.equal((await a("PUT", "/api/telegram/bot", { token: TOK.a })).status, 200);
    const dup = await b("PUT", "/api/telegram/bot", { token: TOK.a });
    assert.equal(dup.status, 400); assert.match(dup.data.message, /đã được nối/);
    assert.equal((await admin("PUT", "/api/admin/telegram", { token: TOK.a })).status, 400, "bot đã thuộc user thì admin cũng không nối làm bot chung");
    assert.equal((await b("PUT", "/api/telegram/bot", { token: TOK.b })).status, 200, "B nối bot khác thì được");
    assert.equal((await a("PUT", "/api/telegram/bot", { token: TOK.a })).status, 200, "chủ nối lại chính bot của mình thì được");
  } finally { t.close(); }
});

test("QUYỀN: thiếu telegram:own thì không nối bot riêng; user thường không vào nhóm admin; user này không đụng bot của user kia", async () => {
  const t = await boot();
  try {
    const noPerm = t.as(3, "telegram:use"), a = t.as(1, USER), b = t.as(2, USER);
    assert.equal((await noPerm("PUT", "/api/telegram/bot", { token: TOK.a })).status, 403);
    assert.equal((await a("GET", "/api/admin/telegram")).status, 403);
    assert.equal((await a("PUT", "/api/admin/telegram", { token: TOK.b })).status, 403);
    await a("PUT", "/api/telegram/bot", { token: TOK.a });
    assert.equal((await b("GET", "/api/telegram/bot")).data.configured, false, "B không thấy bot của A");
    await b("DELETE", "/api/telegram/bot");
    assert.equal((await a("GET", "/api/telegram/bot")).data.configured, true, "B xóa bot của B không ảnh hưởng bot của A");
  } finally { t.close(); }
});

test("mã liên kết gắn với bot sẽ nhận nó: dùng mã ở ĐÚNG bot thì liên kết; đem mã của bot này sang bot kia thì không", async () => {
  const t = await boot({ polling: true });
  try {
    const a = t.as(1, USER), admin = t.as(9, ADMIN);
    await admin("PUT", "/api/admin/telegram", { token: TOK.shared });
    await a("PUT", "/api/telegram/bot", { token: TOK.a });
    await t.tg.start();
    const c = await a("POST", "/api/telegram/code");
    assert.equal(c.status, 200); assert.equal(c.data.bot_username, "bot_a", "user có bot riêng thì mã cấp qua bot riêng");
    t.say(TOK.shared, 555, "/start " + c.data.code); // gửi nhầm mã cho BOT CHUNG
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await t.all("SELECT * FROM telegram_links")).length, 0, "bot chung không nhận mã của bot riêng");
    assert.ok(t.sent.some((x) => x.token === TOK.shared && /không hợp lệ|hết hạn/.test(x.text)), "bot chung báo mã không hợp lệ");
    t.say(TOK.a, 777, "/start " + c.data.code); // đúng bot
    assert.ok(await t.waitFor(async () => (await t.all("SELECT * FROM telegram_links")).length === 1), "liên kết được tạo ở đúng bot");
    const l = (await t.all("SELECT * FROM telegram_links"))[0];
    assert.deepEqual({ user: l.user_id, chat: l.chat_id, via: l.bot_owner_id }, { user: 1, chat: "777", via: 1 });
    assert.ok(t.sent.some((x) => x.token === TOK.a && /Đã liên kết/.test(x.text)), "xác nhận gửi bằng đúng bot riêng");
  } finally { t.close(); }
});

test("tin gửi cho liên kết luôn đi qua ĐÚNG bot của liên kết (riêng / chung), không bao giờ bot của người khác", async () => {
  const t = await boot();
  try {
    const admin = t.as(9, ADMIN), a = t.as(1, USER), b = t.as(2, USER);
    await admin("PUT", "/api/admin/telegram", { token: TOK.shared });
    await a("PUT", "/api/telegram/bot", { token: TOK.a });
    await t.tg.start();
    await t.run("INSERT INTO telegram_links (user_id, chat_id, enabled, notify_channels, seeded, created_at, bot_owner_id) VALUES (1,'chat-a',1,1,1,'x',1)");   // của A qua bot riêng
    await t.run("INSERT INTO telegram_links (user_id, chat_id, enabled, notify_channels, seeded, created_at, bot_owner_id) VALUES (2,'chat-b',1,1,1,'x',0)");   // của B qua bot chung
    t.sent.length = 0;
    await t.tg.notifyChannel({ machineId: "M1", channel: "K1", level: "success", message: "xong" });
    await t.tg.notifyChannel({ machineId: "M2", channel: "K2", level: "success", message: "xong" });
    const byChat = Object.fromEntries(t.sent.map((x) => [x.chat, x.token]));
    assert.equal(byChat["chat-a"], TOK.a, "A nhận qua bot riêng của A");
    assert.equal(byChat["chat-b"], TOK.shared, "B nhận qua bot chung");
    assert.equal(t.sent.length, 2); assert.ok(b && true);
  } finally { t.close(); }
});

test("bot của liên kết bị tắt/xóa thì liên kết im lặng, KHÔNG âm thầm đổi sang bot khác", async () => {
  const t = await boot();
  try {
    const admin = t.as(9, ADMIN), a = t.as(1, USER);
    await admin("PUT", "/api/admin/telegram", { token: TOK.shared });
    await a("PUT", "/api/telegram/bot", { token: TOK.a });
    await t.tg.start();
    await t.run("INSERT INTO telegram_links (user_id, chat_id, enabled, notify_channels, seeded, created_at, bot_owner_id) VALUES (1,'chat-a',1,1,1,'x',1)");
    await a("PUT", "/api/telegram/bot", { enabled: false });
    t.sent.length = 0;
    const r = await t.tg.notifyChannel({ machineId: "M1", channel: "K1", level: "success", message: "xong" });
    assert.equal(t.sent.length, 0, "bot riêng tắt thì không gửi, và không dùng bot chung thay thế");
    assert.equal(r.sent, 0);
    assert.equal((await a("GET", "/api/telegram/me")).data.bot_kind, "shared", "mã mới sẽ đi qua bot chung (người dùng thấy rõ)");
  } finally { t.close(); }
});

test("đổi sang bot khác thì liên kết cũ bị tạm tắt (không gửi nhầm), xóa bot thì xóa mã chờ; có thể giữ liên kết khi đổi token cùng bot", async () => {
  const t = await boot();
  try {
    const a = t.as(1, USER);
    await a("PUT", "/api/telegram/bot", { token: TOK.a });
    await t.run("INSERT INTO telegram_links (user_id, chat_id, enabled, notify_channels, seeded, created_at, bot_owner_id) VALUES (1,'chat-a',1,1,1,'x',1)");
    await a("PUT", "/api/telegram/bot", { token: TOK.b });
    assert.equal((await t.get("SELECT enabled FROM telegram_links WHERE chat_id='chat-a'")).enabled, 0, "đổi bot: liên kết cũ tạm tắt");
    await t.run("UPDATE telegram_links SET enabled = 1");
    await a("PUT", "/api/telegram/bot", { token: TOK.b, keepLinks: true });
    assert.equal((await t.get("SELECT enabled FROM telegram_links WHERE chat_id='chat-a'")).enabled, 1, "keepLinks: giữ liên kết");
    await a("POST", "/api/telegram/code");
    await a("DELETE", "/api/telegram/bot");
    assert.equal((await t.all("SELECT * FROM telegram_codes")).length, 0, "xóa bot thì xóa mã đang chờ");
    assert.equal((await t.get("SELECT enabled FROM telegram_links WHERE chat_id='chat-a'")).enabled, 0, "xóa bot thì liên kết ngừng");
  } finally { t.close(); }
});

test("migration: bot cũ (bảng một dòng id=1) thành bot dùng chung; liên kết cũ thuộc bot chung; chạy hai lần không lỗi", async () => {
  const db = new sqlite3.Database(":memory:");
  const run = (s, p = []) => new Promise((res, rej) => db.run(s, p, function (e) { e ? rej(e) : res(this); }));
  const get = (s, p = []) => new Promise((res, rej) => db.get(s, p, (e, r) => (e ? rej(e) : res(r))));
  const all = (s, p = []) => new Promise((res, rej) => db.all(s, p, (e, r) => (e ? rej(e) : res(r))));
  await run("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT, status TEXT DEFAULT 'active', expires_at TEXT)");
  await run("CREATE TABLE telegram_bot (id INTEGER PRIMARY KEY CHECK (id = 1), token_enc TEXT NOT NULL, bot_id TEXT, bot_username TEXT, bot_name TEXT, enabled INTEGER DEFAULT 1, last_status TEXT, last_message TEXT, updated_at TEXT)");
  await run("INSERT INTO telegram_bot (id, token_enc, bot_id, bot_username, bot_name, enabled) VALUES (1,'enc','999','oldbot','Old',1)");
  await run("CREATE TABLE telegram_links (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, chat_id TEXT NOT NULL, thread_id INTEGER, chat_title TEXT, chat_type TEXT, enabled INTEGER DEFAULT 1, min_severity TEXT DEFAULT 'warning', remind_hours INTEGER DEFAULT 12, fail_count INTEGER DEFAULT 0, last_error TEXT, last_sent_at TEXT, seeded INTEGER DEFAULT 0, created_at TEXT NOT NULL, UNIQUE (user_id, chat_id, thread_id))");
  await run("INSERT INTO users (id, username, role) VALUES (1,'u','user')");
  await run("INSERT INTO telegram_links (user_id, chat_id, created_at) VALUES (1,'c1','x')");
  const mk = () => createTelegram({ app: express(), run, get, all, authenticate: (q, s, n) => n(), requirePermission: () => (q, s, n) => n(), loadAlertsFor: async () => [], getPermissions: async () => [], log: { error() {}, info() {} } });
  await mk().initDb(); await mk().initDb();
  assert.deepEqual(await get("SELECT owner_id, bot_username, bot_id FROM telegram_bot"), { owner_id: 0, bot_username: "oldbot", bot_id: "999" });
  assert.equal((await all("SELECT * FROM telegram_bot")).length, 1);
  assert.equal((await get("SELECT bot_owner_id FROM telegram_links WHERE chat_id='c1'")).bot_owner_id, 0, "liên kết cũ thuộc bot chung");
  db.close();
});
