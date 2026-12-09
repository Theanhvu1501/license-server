const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const sqlite3 = require("sqlite3");
const createUiSelectors = require("../ui-selectors.js");
const S = require("../public/js/ui-selectors-schema.js");

// Token web: "ADMIN" = admin, "USER" = người dùng thường. Token app: "APP".
async function boot() {
  const db = new sqlite3.Database(":memory:");
  const run = (s, p = []) => new Promise((res, rej) => db.run(s, p, function (e) { e ? rej(e) : res({ changes: this.changes, lastID: this.lastID }); }));
  const get = (s, p = []) => new Promise((res, rej) => db.get(s, p, (e, r) => (e ? rej(e) : res(r))));
  const all = (s, p = []) => new Promise((res, rej) => db.all(s, p, (e, r) => (e ? rej(e) : res(r))));
  const app = express(); app.use(express.json());
  const authenticate = (req, res, next) => {
    const t = (req.headers.authorization || "").replace("Bearer ", "");
    if (t === "ADMIN") req.user = { id: 1, username: "boss", role: "admin" };
    else if (t === "USER") req.user = { id: 2, username: "u2", role: "user" };
    else return res.status(401).json({ message: "no" });
    next();
  };
  const mod = createUiSelectors({
    app, run, get, all, authenticate, log: { error() {} },
    verifyAppToken: async (t) => (t === "APP" ? { ok: true, user: { id: 2 }, machine: { machine_id: "M1" } } : { ok: false, code: 401, reason: "token" }),
  });
  await mod.initDb();
  await mod.initDb(); // chạy lại không được tạo thêm phiên bản
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = "http://127.0.0.1:" + server.address().port;
  const call = async (m, p, body, token, headers = {}) => {
    const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, etag: r.headers.get("etag"), data: await r.json().catch(() => ({})) };
  };
  return { run, get, all, call, close: () => { server.close(); db.close(); } };
}

test("lần đầu: phiên bản 1 = bộ mặc định; app đọc được, có ETag và 304", async () => {
  const t = await boot();
  try {
    const r = await t.call("GET", "/api/app/ui-selectors", null, "APP");
    assert.equal(r.status, 200);
    assert.equal(r.data.version, 1);
    assert.deepEqual(r.data.selectors, S.defaults());
    assert.deepEqual(r.data.selectors.addThumbnail, ["ytcp-thumbnail-editor #add-photo-icon", "#add-photo-icon"]);
    const again = await t.call("GET", "/api/app/ui-selectors", null, "APP", { "If-None-Match": r.etag });
    assert.equal(again.status, 304);
    assert.equal((await t.call("GET", "/api/app/ui-selectors", null, "BAD")).status, 401);
    assert.equal((await t.get("SELECT COUNT(*) AS c FROM ui_selector_history")).c, 1);
  } finally { t.close(); }
});

test("chỉ admin xem/sửa được trên web", async () => {
  const t = await boot();
  try {
    assert.equal((await t.call("GET", "/api/admin/ui-selectors", null, "USER")).status, 403);
    assert.equal((await t.call("PUT", "/api/admin/ui-selectors", { selectors: {} }, "USER")).status, 403);
    assert.equal((await t.call("POST", "/api/admin/ui-selectors/restore", { version: 1 }, "USER")).status, 403);
    assert.equal((await t.call("GET", "/api/admin/ui-selectors/history", null, "USER")).status, 403);
    // app token không dùng được cho API admin
    assert.equal((await t.call("GET", "/api/admin/ui-selectors", null, "APP")).status, 401);
    const r = await t.call("GET", "/api/admin/ui-selectors", null, "ADMIN");
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.defaults, S.defaults());
  } finally { t.close(); }
});

test("admin sửa: lên phiên bản mới, app nhận ngay; dữ liệu sai bị từ chối; sửa đè nhau bị chặn", async () => {
  const t = await boot();
  try {
    const sel = { ...S.defaults(), addThumbnail: [" #new-thumb ", "ytcp-thumbnail-editor #add-photo-icon", "#new-thumb"] };
    const r = await t.call("PUT", "/api/admin/ui-selectors", { version: 1, selectors: sel, note: "YT đổi" }, "ADMIN");
    assert.equal(r.status, 200);
    assert.equal(r.data.version, 2);
    assert.deepEqual(r.data.selectors.addThumbnail, ["#new-thumb", "ytcp-thumbnail-editor #add-photo-icon"], "cắt khoảng trắng, bỏ trùng");
    assert.equal(r.data.updatedBy, "boss");

    const app = await t.call("GET", "/api/app/ui-selectors", null, "APP");
    assert.equal(app.data.version, 2);
    assert.deepEqual(app.data.selectors.addThumbnail, ["#new-thumb", "ytcp-thumbnail-editor #add-photo-icon"]);

    const stale = await t.call("PUT", "/api/admin/ui-selectors", { version: 1, selectors: sel }, "ADMIN");
    assert.equal(stale.status, 409, "sửa trên bản cũ");

    const empty = await t.call("PUT", "/api/admin/ui-selectors", { version: 2, selectors: { doneButton: [] } }, "ADMIN");
    assert.equal(empty.status, 400, "khóa bắt buộc không được rỗng");
    const okEmpty = await t.call("PUT", "/api/admin/ui-selectors", { version: 2, selectors: { ...app.data.selectors, thumbnailFileInput: [] } }, "ADMIN");
    assert.equal(okEmpty.status, 200, "khóa tùy chọn được rỗng");
    assert.equal(okEmpty.data.unchanged, true, "không đổi gì thì không lên phiên bản");
    const tooLong = await t.call("PUT", "/api/admin/ui-selectors", { version: 2, selectors: { doneButton: ["x".repeat(301)] } }, "ADMIN");
    assert.equal(tooLong.status, 400);
    const notList = await t.call("PUT", "/api/admin/ui-selectors", { version: 2, selectors: { doneButton: "#done" } }, "ADMIN");
    assert.equal(notList.status, 400);
  } finally { t.close(); }
});

test("khôi phục phiên bản cũ = tạo phiên bản mới cùng nội dung", async () => {
  const t = await boot();
  try {
    await t.call("PUT", "/api/admin/ui-selectors", { version: 1, selectors: { ...S.defaults(), doneButton: ["#x"] } }, "ADMIN");
    const r = await t.call("POST", "/api/admin/ui-selectors/restore", { version: 1 }, "ADMIN");
    assert.equal(r.status, 200);
    assert.equal(r.data.version, 3);
    assert.deepEqual(r.data.selectors, S.defaults());
    const h = await t.call("GET", "/api/admin/ui-selectors/history", null, "ADMIN");
    assert.deepEqual(h.data.items.map((x) => x.version), [3, 2, 1]);
    assert.match(h.data.items[0].note, /Khôi phục phiên bản 1/);
    assert.equal((await t.call("POST", "/api/admin/ui-selectors/restore", { version: 99 }, "ADMIN")).status, 404);
  } finally { t.close(); }
});

test("khóa mới thêm vào schema sau này: bản đã lưu tự được bổ sung mặc định", async () => {
  const t = await boot();
  try {
    await t.run("UPDATE ui_selector_config SET data = ? WHERE id = 1", [JSON.stringify({ doneButton: ["#d"] })]);
    const r = await t.call("GET", "/api/app/ui-selectors", null, "APP");
    assert.deepEqual(r.data.selectors.doneButton, ["#d"]);
    assert.deepEqual(r.data.selectors.addThumbnail, S.defaults().addThumbnail);
  } finally { t.close(); }
});

test("schema: chia 3 mục Auto Upload / Tự động hóa-Mẻ / Dùng chung; khóa nào cũng thuộc 1 mục", () => {
  assert.deepEqual(S.SECTIONS.map((s) => s.id), ["upload", "automation", "shared"]);
  for (const f of S.FIELDS) assert.ok(S.SECTIONS.some((s) => s.id === f.section), f.key);
  assert.equal(S.BY_KEY.get("addThumbnail").section, "upload");
  assert.equal(S.BY_KEY.get("schedScheduleButton").section, "automation");
  assert.equal(S.BY_KEY.get("nextButton").section, "shared");
  // chỗ trống trong mặc định phải được khai báo ở vars của khóa
  for (const f of S.FIELDS) for (const s of f.defaults) for (const p of S.placeholders(s)) assert.ok(f.vars && p in f.vars, `${f.key}: {${p}}`);
});

test("chỗ trống {x}: chỉ cho dùng chỗ trống của đúng khóa; XPath được chấp nhận", async () => {
  const t = await boot();
  try {
    const ok = await t.call("PUT", "/api/admin/ui-selectors", { version: 1, selectors: { ...S.defaults(), thumbVideoTitle: ["xpath=(//ytcp-video-row//a)[{n}]", "(//a[@id='video-title'])[{n}]"] } }, "ADMIN");
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.data.selectors.thumbVideoTitle, ["xpath=(//ytcp-video-row//a)[{n}]", "(//a[@id='video-title'])[{n}]"]);
    const bad = await t.call("PUT", "/api/admin/ui-selectors", { version: 2, selectors: { thumbVideoTitle: ["(//a)[{row}]"] } }, "ADMIN");
    assert.equal(bad.status, 400);
    assert.match(bad.data.message, /\{row\}/);
    const noVars = await t.call("PUT", "/api/admin/ui-selectors", { version: 2, selectors: { doneButton: ["#done-{n}"] } }, "ADMIN");
    assert.equal(noVars.status, 400, "khóa không có chỗ trống thì không được dùng {x}");
  } finally { t.close(); }
});

// Mô phỏng DB đã có cấu hình từ TRƯỚC khi đổi mặc định (addThumbnail chỉ có 1 dòng).
async function bootWithSaved(saved, { upgradesDone = false } = {}) {
  const sqlite = new sqlite3.Database(":memory:");
  const run = (s, p = []) => new Promise((res, rej) => sqlite.run(s, p, function (e) { e ? rej(e) : res(this); }));
  const get = (s, p = []) => new Promise((res, rej) => sqlite.get(s, p, (e, r) => (e ? rej(e) : res(r))));
  const all = (s, p = []) => new Promise((res, rej) => sqlite.all(s, p, (e, r) => (e ? rej(e) : res(r))));
  await run("CREATE TABLE ui_selector_config (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL)");
  await run("CREATE TABLE ui_selector_history (version INTEGER PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, note TEXT)");
  await run("INSERT INTO ui_selector_config VALUES (1, ?, 1, 'x', 'system')", [JSON.stringify(saved)]);
  await run("INSERT INTO ui_selector_history VALUES (1, ?, 'x', 'system', 'Mặc định ban đầu')", [JSON.stringify(saved)]);
  if (upgradesDone) {
    await run("CREATE TABLE ui_selector_upgrades (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL, changed INTEGER NOT NULL)");
    for (const u of S.DEFAULT_UPGRADES) await run("INSERT INTO ui_selector_upgrades VALUES (?, 'x', 1)", [u.id]);
  }
  const mod = createUiSelectors({ app: express(), run, get, all, authenticate: () => {}, verifyAppToken: async () => ({ ok: false }), log: { error() {}, info() {} } });
  await mod.initDb();
  return { mod, get, all, close: () => sqlite.close() };
}

test("nâng mặc định: khóa còn mặc định cũ -> tự lên phiên bản mới với mặc định mới; chỉ chạy 1 lần", async () => {
  const old = { ...S.defaults(), addThumbnail: ["ytcp-thumbnail-editor #add-photo-icon"] };
  const t = await bootWithSaved(old);
  try {
    const cur = await t.mod.current();
    assert.equal(cur.version, 2);
    assert.deepEqual(cur.selectors.addThumbnail, ["ytcp-thumbnail-editor #add-photo-icon", "#add-photo-icon"]);
    assert.match((await t.get("SELECT note FROM ui_selector_history WHERE version = 2")).note, /addThumbnail/);
    await t.mod.initDb(); // khởi động lại server: không lên thêm phiên bản
    assert.equal((await t.mod.current()).version, 2);
  } finally { t.close(); }
});

test("nâng mặc định: admin đã sửa tay khóa đó -> giữ nguyên, không lên phiên bản", async () => {
  const t = await bootWithSaved({ ...S.defaults(), addThumbnail: ["#admin-chon"] });
  try {
    const cur = await t.mod.current();
    assert.equal(cur.version, 1);
    assert.deepEqual(cur.selectors.addThumbnail, ["#admin-chon"]);
    assert.equal((await t.get("SELECT changed FROM ui_selector_upgrades WHERE id = ?", [S.DEFAULT_UPGRADES[0].id])).changed, 0);
  } finally { t.close(); }
});

test("nâng mặc định: đã chạy rồi thì admin đổi về giá trị cũ cũng không bị ghi đè lại", async () => {
  const t = await bootWithSaved({ ...S.defaults(), addThumbnail: ["ytcp-thumbnail-editor #add-photo-icon"] }, { upgradesDone: true });
  try {
    const cur = await t.mod.current();
    assert.equal(cur.version, 1);
    assert.deepEqual(cur.selectors.addThumbnail, ["ytcp-thumbnail-editor #add-photo-icon"]);
  } finally { t.close(); }
});
