const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const sqlite3 = require("sqlite3");
const createChannels = require("../channels.js");

// channels.js thật trên SQLite trong bộ nhớ. Token "T" = user 1 + máy M1; kênh K2 thuộc máy M2 (không được đụng tới).
async function boot() {
  const db = new sqlite3.Database(":memory:");
  const run = (s, p = []) => new Promise((res, rej) => db.run(s, p, function (e) { e ? rej(e) : res({ changes: this.changes, lastID: this.lastID }); }));
  const get = (s, p = []) => new Promise((res, rej) => db.get(s, p, (e, r) => (e ? rej(e) : res(r))));
  const all = (s, p = []) => new Promise((res, rej) => db.all(s, p, (e, r) => (e ? rej(e) : res(r))));
  await run("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT, display_name TEXT)");
  await run("CREATE TABLE machines (machine_id TEXT PRIMARY KEY, user_id INTEGER, note TEXT, hostname TEXT)");
  await run("CREATE TABLE proxy_providers (id INTEGER PRIMARY KEY, name TEXT, owner_id INTEGER)");
  await run("CREATE TABLE provider_proxies (provider_id INTEGER, addr TEXT, ip TEXT, expires_at TEXT)");
  const app = express(); app.use(express.json());
  const notified = [];
  const mod = createChannels({
    app, run, get, all, authenticate: (q, s, n) => n(), log: { error() {}, warn() {}, info() {} },
    onChanged: (...a) => notified.push(a),
    verifyAppToken: async (t) => (t === "T" ? { ok: true, user: { id: 1, username: "u1" }, machine: { machine_id: "M1" } } : { ok: false, code: 401, reason: "token" }),
  });
  await mod.initDb();
  await run("INSERT INTO users (id, username, display_name) VALUES (1,'u1','U1')");
  await run("INSERT INTO channel_configs (user_id, machine_id, name, created_at, updated_at) VALUES (1,'M1','K1','x','x')");
  await run("INSERT INTO channel_configs (user_id, machine_id, name, created_at, updated_at) VALUES (1,'M2','K2','x','x')");
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = "http://127.0.0.1:" + server.address().port;
  const call = async (m, p, body, token = "T") => { const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  return { run, get, all, call, notified, close: () => { server.close(); db.close(); } };
}

test("app đổi tên kênh: lưu tên mới, chặn trùng tên, không đụng kênh máy khác", async () => {
  const t = await boot();
  try {
    const r = await t.call("PUT", "/api/app/channel-configs/1", { name: "K1_MOI", version: 1 });
    assert.equal(r.status, 200);
    assert.equal(r.data.name, "K1_MOI");
    assert.equal((await t.get("SELECT name FROM channel_configs WHERE id = 1")).name, "K1_MOI");

    // Trùng tên với kênh CÙNG máy -> chặn
    await t.run("INSERT INTO channel_configs (user_id, machine_id, name, created_at, updated_at) VALUES (1,'M1','K3','x','x')");
    const dup = await t.call("PUT", "/api/app/channel-configs/1", { name: "k3", version: 2 });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.code, "name");
    assert.equal((await t.get("SELECT name FROM channel_configs WHERE id = 1")).name, "K1_MOI", "trùng tên thì giữ nguyên");

    // Trùng tên với kênh ở MÁY KHÁC -> được phép (máy này không thấy/xóa được kênh đó)
    const other = await t.call("PUT", "/api/app/channel-configs/1", { name: "K2", version: 2 });
    assert.equal(other.status, 200);
    assert.equal(other.data.name, "K2");

    assert.equal((await t.call("PUT", "/api/app/channel-configs/2", { name: "X" })).status, 404, "kênh máy khác bị chặn");
  } finally { t.close(); }
});

test("app tạo kênh: tên trùng kênh máy khác vẫn tạo được; trùng cùng máy thì 409; xóa rồi tạo lại được", async () => {
  const t = await boot();
  try {
    const a = await t.call("POST", "/api/app/channel-configs", { name: "K2" });
    assert.equal(a.status, 201, "K2 chỉ có ở máy M2 -> M1 tạo được");
    const b = await t.call("POST", "/api/app/channel-configs", { name: "k2" });
    assert.equal(b.status, 409, "trùng tên trong cùng máy M1");
    assert.equal((await t.call("DELETE", "/api/app/channel-configs/" + a.data.id)).status, 200);
    assert.equal((await t.call("POST", "/api/app/channel-configs", { name: "K2" })).status, 201, "xóa rồi tạo lại được");
  } finally { t.close(); }
});

test("app xóa video: theo danh sách id chỉ xóa đúng các video đã chọn, báo web nạp lại", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/app/channels/1/videos", { urls: ["u1", "u2", "u3"] });
    const rows = (await t.call("GET", "/api/app/channels/1/videos")).data.rows;
    const r = await t.call("POST", "/api/app/channels/1/videos/action", { action: "delete", ids: [rows[0].rowIndex, rows[2].rowIndex] });
    assert.equal(r.status, 200); assert.equal(r.data.changed, 2);
    const left = (await t.call("GET", "/api/app/channels/1/videos")).data.rows;
    assert.deepEqual(left.map((x) => x.url), ["u2"]);
    assert.ok(t.notified.length > 0, "phải báo cho web/app khác nạp lại");
  } finally { t.close(); }
});

test("app xóa video: theo bộ lọc (new) chỉ xóa video chưa xử lý, giữ video đã xong", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/app/channels/1/videos", { urls: ["u1", "u2", "u3"] });
    const rows = (await t.call("GET", "/api/app/channels/1/videos")).data.rows;
    await t.call("POST", "/api/app/videos/status", { updates: [{ id: rows[0].rowIndex, b: "done", at: Date.now() }] });
    const r = await t.call("POST", "/api/app/channels/1/videos/action", { action: "delete", filter: "new" });
    assert.equal(r.data.changed, 2);
    assert.deepEqual((await t.call("GET", "/api/app/channels/1/videos")).data.rows.map((x) => x.url), ["u1"]);
  } finally { t.close(); }
});

test("app xóa video: KHÔNG xóa được video của kênh thuộc máy khác dù biết id", async () => {
  const t = await boot();
  try {
    await t.run("INSERT INTO channel_videos (channel_id, url, status_b, status_c, b_at, c_at, created_at) VALUES (2,'other','','',0,0,1)");
    const id = (await t.get("SELECT id FROM channel_videos WHERE channel_id = 2")).id;
    assert.equal((await t.call("POST", "/api/app/channels/2/videos/action", { action: "delete", ids: [id] })).status, 404, "kênh của máy khác -> 404");
    await t.call("POST", "/api/app/channels/1/videos", { urls: ["mine"] });
    const r = await t.call("POST", "/api/app/channels/1/videos/action", { action: "delete", ids: [id] }); // id của kênh 2 gửi vào kênh 1
    assert.equal(r.data.changed, 0);
    assert.equal((await t.get("SELECT COUNT(*) n FROM channel_videos WHERE channel_id = 2")).n, 1, "video kênh 2 còn nguyên");
  } finally { t.close(); }
});

test("app xóa video: đầu vào sai bị từ chối; chưa đăng nhập bị 401", async () => {
  const t = await boot();
  try {
    assert.equal((await t.call("POST", "/api/app/channels/1/videos/action", { action: "delete" })).status, 400, "không ids, không filter");
    assert.equal((await t.call("POST", "/api/app/channels/1/videos/action", { action: "delete", ids: [] })).status, 400, "ids rỗng");
    assert.equal((await t.call("POST", "/api/app/channels/1/videos/action", { action: "delete", filter: "khong-co" })).status, 400, "bộ lọc lạ");
    assert.equal((await t.call("POST", "/api/app/channels/1/videos/action", { action: "delete", ids: [1] }, "sai")).status, 401);
  } finally { t.close(); }
});

test("app thao tác video: làm lại xóa trạng thái; thao tác lạ bị từ chối", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/app/channels/1/videos", { urls: ["u1", "u2"] });
    const rows = (await t.call("GET", "/api/app/channels/1/videos")).data.rows;
    await t.call("POST", "/api/app/videos/status", { updates: [{ id: rows[0].rowIndex, b: "done", at: Date.now() }] });
    const r = await t.call("POST", "/api/app/channels/1/videos/action", { action: "reset", ids: [rows[0].rowIndex] });
    assert.equal(r.data.changed, 1);
    assert.equal((await t.call("GET", "/api/app/channels/1/videos")).data.rows[0].status, "");
    assert.equal((await t.call("POST", "/api/app/channels/1/videos/action", { action: "drop-table", filter: "all" })).status, 400);
  } finally { t.close(); }
});

test("app nhập Excel: nhận bảng (A link, B/C trạng thái), bỏ dòng tiêu đề, bỏ trùng, giữ trạng thái; kênh máy khác bị chặn", async () => {
  const t = await boot();
  try {
    const rows = [["url", "", ""], ["https://y/1", "done", ""], ["https://y/2", "", "✅ lên lịch 01/01"], ["https://y/1", "", ""], ["", "", ""]];
    const r = await t.call("POST", "/api/app/channels/1/videos/import", { rows });
    assert.equal(r.status, 200); assert.equal(r.data.added, 2); assert.equal(r.data.duplicateInList, 1);
    const got = (await t.call("GET", "/api/app/channels/1/videos")).data.rows;
    assert.deepEqual(got.map((x) => [x.url, x.status, x.uploadStatus]), [["https://y/1", "done", ""], ["https://y/2", "", "✅ lên lịch 01/01"]]);
    assert.equal((await t.call("POST", "/api/app/channels/2/videos/import", { rows })).status, 404);
    assert.equal((await t.call("POST", "/api/app/channels/1/videos/import", {})).status, 400);
  } finally { t.close(); }
});
