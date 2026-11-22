const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const sqlite3 = require("sqlite3");
const createChannels = require("../channels.js");

// Dựng channels.js thật trên SQLite trong bộ nhớ, token app giả (một người dùng, một máy).
async function boot() {
  const db = new sqlite3.Database(":memory:");
  const run = (s, p = []) => new Promise((res, rej) => db.run(s, p, function (e) { e ? rej(e) : res({ changes: this.changes, lastID: this.lastID }); }));
  const get = (s, p = []) => new Promise((res, rej) => db.get(s, p, (e, r) => (e ? rej(e) : res(r))));
  const all = (s, p = []) => new Promise((res, rej) => db.all(s, p, (e, r) => (e ? rej(e) : res(r))));
  await run("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT)");
  await run("CREATE TABLE machines (machine_id TEXT PRIMARY KEY, user_id INTEGER)");
  const app = express(); app.use(express.json());
  const mod = createChannels({
    app, run, get, all, authenticate: (q, s, n) => n(), log: { error() {}, warn() {}, info() {} },
    verifyAppToken: async (t) => (t === "T" ? { ok: true, user: { id: 1 }, machine: { machine_id: "M1" } } : { ok: false, code: 401, reason: "token" }),
  });
  await mod.initDb();
  await run("INSERT INTO channel_configs (user_id, machine_id, name, created_at, updated_at) VALUES (1,'M1','K1','x','x')");
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = "http://127.0.0.1:" + server.address().port;
  const call = async (m, p, body) => { const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", Authorization: "Bearer T" }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  return { db, run, get, all, call, close: () => { server.close(); db.close(); } };
}

test("rendered_at: đặt lúc video chuyển sang done lần đầu; nhập video mới không có mốc; trả về cho app", async () => {
  const t = await boot();
  try {
    assert.equal((await t.call("POST", "/api/app/channels/1/videos", { urls: ["u1", "u2"] })).status, 200);
    let rows = (await t.call("GET", "/api/app/channels/1/videos")).data.rows;
    assert.equal(rows.length, 2); assert.ok(rows.every((r) => r.renderedAt === 0), "nhập URL mới thì chưa có mốc render");
    const t1 = Date.now() - 1000;
    await t.call("POST", "/api/app/videos/status", { updates: [{ id: rows[0].rowIndex, b: "đã tải", at: t1 - 500 }, { id: rows[0].rowIndex, b: "done", at: t1 }] });
    rows = (await t.call("GET", "/api/app/channels/1/videos")).data.rows;
    assert.equal(rows[0].status, "done"); assert.equal(rows[0].renderedAt, t1, "mốc = lúc app báo render xong");
    assert.equal(rows[1].renderedAt, 0);
    // báo done lần nữa (gửi bù/ghi lại) không làm dịch mốc
    await t.call("POST", "/api/app/videos/status", { updates: [{ id: rows[0].rowIndex, b: "done", at: t1 + 50000 }] });
    assert.equal((await t.call("GET", "/api/app/channels/1/videos")).data.rows[0].renderedAt, t1);
  } finally { t.close(); }
});

test("rendered_at: 'làm lại từ đầu' xóa mốc để video render lại được tính một lần mới", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/app/channels/1/videos", { urls: ["u1"] });
    const id = (await t.call("GET", "/api/app/channels/1/videos")).data.rows[0].rowIndex;
    await t.call("POST", "/api/app/videos/status", { updates: [{ id, b: "done", at: Date.now() - 10 }] });
    assert.ok((await t.get("SELECT rendered_at r FROM channel_videos WHERE id = ?", [id])).r > 0);
    await t.run("UPDATE channel_videos SET status_b = '', status_c = '', rendered_at = 0 WHERE id = ?", [id]);
    await t.call("POST", "/api/app/videos/status", { updates: [{ id, b: "done", at: Date.now() }] });
    assert.ok((await t.get("SELECT rendered_at r FROM channel_videos WHERE id = ?", [id])).r > 0, "render lại thì có mốc mới");
  } finally { t.close(); }
});
