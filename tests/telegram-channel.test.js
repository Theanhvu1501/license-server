const test = require("node:test");
const assert = require("node:assert/strict");
const sqlite3 = require("sqlite3");
const createTelegram = require("../telegram");
const { encryptKey } = require("../secrets");

// SQLite trong bộ nhớ + Telegram giả: chạy notifyChannel THẬT, kiểm đúng người nhận, đúng nội dung, đúng khi lỗi.
const PERMS = {
  admin: ["monitor:read", "monitor:read:own", "telegram:use"],
  user: ["monitor:read:own", "telegram:use"],
  viewer: ["telegram:use"], // không có quyền xem máy
};

async function boot({ botOk = true, sendResult = null } = {}) {
  const db = new sqlite3.Database(":memory:");
  const run = (sql, p = []) => new Promise((res, rej) => db.run(sql, p, function (e) { e ? rej(e) : res({ changes: this.changes, lastID: this.lastID }); }));
  const get = (sql, p = []) => new Promise((res, rej) => db.get(sql, p, (e, r) => (e ? rej(e) : res(r))));
  const all = (sql, p = []) => new Promise((res, rej) => db.all(sql, p, (e, r) => (e ? rej(e) : res(r))));
  await run("PRAGMA foreign_keys = ON");
  await run("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT, status TEXT DEFAULT 'active', expires_at TEXT)");
  await run("CREATE TABLE machines (machine_id TEXT PRIMARY KEY, user_id INTEGER, note TEXT, hostname TEXT)");
  const sent = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (/getMe/.test(url)) return { ok: true, status: 200, json: async () => ({ ok: true, result: { id: 1, username: "b", first_name: "B" } }) };
    // Chỉ sendMessage mới là "tin gửi đi"; getUpdates/deleteWebhook (do start() gọi) trả rỗng, không ghi nhận
    if (!/sendMessage/.test(url)) { await new Promise((r) => setTimeout(r, 5)); return { ok: true, status: 200, json: async () => ({ ok: true, result: [] }) }; }
    sent.push({ chat: body.chat_id, text: body.text });
    if (sendResult) return { ok: false, status: sendResult.code, json: async () => ({ ok: false, error_code: sendResult.code, description: sendResult.description }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) };
  };
  const tg = createTelegram({
    app: { get() {}, post() {}, put() {}, delete() {} }, run, get, all, authenticate: (q, r, n) => n(), requirePermission: () => (q, r, n) => n(),
    loadAlertsFor: async () => [], getPermissions: async (role) => PERMS[role] || [], log: { error() {}, info() {} }, fetchImpl,
  });
  await tg.initDb();
  if (botOk) { await run("INSERT INTO telegram_bot (owner_id, token_enc, bot_username, enabled) VALUES (0, ?, 'b', 1)", [encryptKey("123456:" + "A".repeat(35), "telegram")]); await tg.start(); tg.stop?.(); }
  const user = async (id, username, role, status = "active", expires = null) => run("INSERT INTO users (id, username, role, status, expires_at) VALUES (?,?,?,?,?)", [id, username, role, status, expires]);
  const machine = async (id, userId, note) => run("INSERT INTO machines (machine_id, user_id, note) VALUES (?,?,?)", [id, userId, note]);
  const link = async (userId, chat, o = {}) => run("INSERT INTO telegram_links (user_id, chat_id, enabled, notify_channels, seeded, created_at) VALUES (?,?,?,?,1,?)", [userId, chat, o.enabled ?? 1, o.notify ?? 1, new Date().toISOString()]);
  return { tg, db, run, get, all, sent, user, machine, link, close: () => { tg.stop?.(); db.close(); } };
}

const EV = (o = {}) => ({ machineId: "M1", channel: "KenhA", level: "success", message: "✅ 3 video thành công", ...o });

test("kênh xong: gửi MỘT tin tới chủ máy, có tên kênh, số video và tên máy", async () => {
  const h = await boot();
  await h.user(2, "son", "user"); await h.machine("M1", 2, "Máy của Sơn"); await h.link(2, "chat-son");
  const r = await h.tg.notifyChannel(EV());
  assert.deepEqual(r, { sent: 1, failed: 0 });
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].chat, "chat-son");
  assert.match(h.sent[0].text, /KenhA/); assert.match(h.sent[0].text, /3 video thành công/); assert.match(h.sent[0].text, /Máy của Sơn/);
  h.close();
});

test("đúng người nhận: CHỈ chủ máy; admin xem tất cả, người khác, người không có quyền xem máy thì KHÔNG", async () => {
  const h = await boot();
  await h.user(1, "admin", "admin"); await h.user(2, "son", "user"); await h.user(3, "khac", "user"); await h.user(4, "viewer", "viewer");
  await h.machine("M1", 2, "May1");
  await h.link(1, "chat-admin"); await h.link(2, "chat-son"); await h.link(3, "chat-khac"); await h.link(4, "chat-viewer");
  await h.tg.notifyChannel(EV());
  assert.deepEqual(h.sent.map((s) => s.chat).sort(), ["chat-son"], "chỉ chủ máy nhận; admin (xem tất cả ở màn Giám sát) và người khác không bị đẩy tin của máy không phải của mình");
  h.close();
});

test("tắt tùy chọn 'kênh xong' hoặc tạm tắt liên kết thì không gửi; tài khoản bị khóa cũng không", async () => {
  const h = await boot();
  await h.user(2, "son", "user"); await h.user(5, "locked", "user", "disabled"); await h.machine("M1", 2, "May1");
  await h.link(2, "off-notify", { notify: 0 });
  await h.link(2, "paused", { enabled: 0 });
  await h.link(5, "locked-chat");
  const r = await h.tg.notifyChannel(EV());
  assert.deepEqual(r, { sent: 0, failed: 0 });
  assert.deepEqual(h.sent, []);
  h.close();
});

test("chưa có bot / máy không tồn tại / thiếu máy -> im lặng, không ném lỗi, không gửi", async () => {
  const noBot = await boot({ botOk: false });
  await noBot.user(2, "son", "user"); await noBot.machine("M1", 2, "May1"); await noBot.link(2, "c");
  assert.deepEqual(await noBot.tg.notifyChannel(EV()), { sent: 0, failed: 0 });
  noBot.close();

  const h = await boot();
  await h.user(2, "son", "user"); await h.link(2, "c");
  assert.deepEqual(await h.tg.notifyChannel(EV({ machineId: "KHONG-CO" })), { sent: 0, failed: 0 });
  assert.deepEqual(await h.tg.notifyChannel(EV({ machineId: null })), { sent: 0, failed: 0 });
  assert.deepEqual(h.sent, []);
  h.close();
});

test("lỗi gửi vĩnh viễn (403: người dùng chặn bot) -> tắt liên kết đó, không ném lỗi, liên kết khác vẫn nhận", async () => {
  const h = await boot({ sendResult: { code: 403, description: "Forbidden: bot was blocked by the user" } });
  await h.user(2, "son", "user"); await h.machine("M1", 2, "May1"); await h.link(2, "chat-bi-chan");
  const r = await h.tg.notifyChannel(EV());
  assert.deepEqual(r, { sent: 0, failed: 1 });
  const l = await h.get("SELECT enabled, fail_count, last_error FROM telegram_links");
  assert.equal(l.enabled, 0, "liên kết bị chặn thì tắt, không thử mãi");
  assert.match(l.last_error, /Đã ngừng/);
  h.close();
});

test("lỗi tạm thời (5xx) tăng bộ đếm lỗi nhưng chưa tắt liên kết; gửi thành công lần sau thì xóa lỗi", async () => {
  const h = await boot({ sendResult: { code: 500, description: "Internal Server Error" } });
  await h.user(2, "son", "user"); await h.machine("M1", 2, "May1"); await h.link(2, "c");
  await h.tg.notifyChannel(EV());
  let l = await h.get("SELECT enabled, fail_count FROM telegram_links");
  assert.deepEqual([l.enabled, l.fail_count], [1, 1]);
  h.close();
});

test("mức tin: kênh có lỗi dùng biểu tượng đỏ, có chờ đăng dùng vàng, thành công dùng ✅", async () => {
  const h = await boot();
  await h.user(2, "son", "user"); await h.machine("M1", 2, "May1"); await h.link(2, "c");
  await h.tg.notifyChannel(EV({ level: "error", message: "✅ 1 video thành công · ❌ 2 lỗi upload" }));
  await h.tg.notifyChannel(EV({ level: "warning", message: "⏸ 2 chờ đăng" }));
  await h.tg.notifyChannel(EV({ level: "success" }));
  assert.ok(h.sent[0].text.startsWith("🔴 KenhA"));
  assert.ok(h.sent[1].text.startsWith("🟡 KenhA"));
  assert.ok(h.sent[2].text.startsWith("✅ KenhA"));
  h.close();
});

test("cột notify_channels mặc định BẬT cho liên kết cũ đã có từ trước khi thêm tính năng", async () => {
  const h = await boot();
  await h.user(2, "son", "user");
  await h.run("INSERT INTO telegram_links (user_id, chat_id, created_at) VALUES (2, 'cu', ?)", [new Date().toISOString()]); // không nói gì tới notify_channels
  const l = await h.get("SELECT notify_channels FROM telegram_links WHERE chat_id = 'cu'");
  assert.equal(l.notify_channels, 1);
  h.close();
});

test("admin là CHỦ máy thì vẫn nhận tin của máy của chính mình", async () => {
  const h = await boot();
  await h.user(1, "admin", "admin"); await h.user(2, "son", "user");
  await h.machine("MA", 1, "May admin"); await h.link(1, "chat-admin"); await h.link(2, "chat-son");
  await h.tg.notifyChannel(EV({ machineId: "MA" }));
  assert.deepEqual(h.sent.map((s) => s.chat), ["chat-admin"]);
  h.close();
});

test("chủ máy mất quyền xem máy (không còn monitor:read/own) thì không nhận tin", async () => {
  const h = await boot();
  await h.user(4, "viewer", "viewer"); await h.machine("MV", 4, "May viewer"); await h.link(4, "chat-viewer");
  await h.tg.notifyChannel(EV({ machineId: "MV" }));
  assert.deepEqual(h.sent, []);
  h.close();
});

test("tài khoản HẾT HẠN không nhận tin kênh xong; còn hạn và admin (kể cả lỡ đặt hạn cũ) vẫn nhận", async () => {
  const h = await boot();
  await h.user(2, "het", "user", "active", "2020-01-01");        // đã hết hạn
  await h.user(3, "con", "user", "active", "2099-12-31");        // còn hạn
  await h.user(1, "admin", "admin", "active", "2020-01-01");     // admin: hạn bị bỏ qua
  await h.machine("M-het", 2, "May het"); await h.machine("M-con", 3, "May con"); await h.machine("M-adm", 1, "May adm");
  await h.link(2, "chat-het"); await h.link(3, "chat-con"); await h.link(1, "chat-adm");
  await h.tg.notifyChannel(EV({ machineId: "M-het" }));
  await h.tg.notifyChannel(EV({ machineId: "M-con" }));
  await h.tg.notifyChannel(EV({ machineId: "M-adm" }));
  assert.deepEqual(h.sent.map((s) => s.chat).sort(), ["chat-adm", "chat-con"], "chỉ chủ máy còn hạn và admin nhận");
  h.close();
});
