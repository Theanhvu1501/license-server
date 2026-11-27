const test = require("node:test");
const assert = require("node:assert/strict");
const sqlite3 = require("sqlite3");
const {
  APP_TABS,
  APP_PERMISSION_ENTRIES,
  APP_PERMISSION_KEYS,
  APP_DEFAULT_KEYS,
  appFeaturesOf,
  migrateAppFeatures,
} = require("../app-features");

// ===================== APP_TABS & APP_PERMISSION_ENTRIES =====================

test("APP_TABS có đúng 17 tab với key duy nhất và định dạng app:<tab>", () => {
  assert.equal(APP_TABS.length, 17);
  const keys = APP_TABS.map((t) => t.key);
  assert.equal(new Set(keys).size, 17, "key phải duy nhất");
  for (const t of APP_TABS) {
    assert.ok(t.key.startsWith("app:"), `key ${t.key} phải bắt đầu bằng app:`);
    assert.equal(t.key, `app:${t.tab}`, `key ${t.key} phải = app:<tab>`);
    assert.ok(t.label.startsWith("App: "), `label ${t.label} phải bắt đầu bằng "App: "`);
  }
});

test("APP_PERMISSION_ENTRIES có đúng hình dạng để spread vào PERMISSION_CATALOG", () => {
  assert.equal(APP_PERMISSION_ENTRIES.length, 17);
  for (const e of APP_PERMISSION_ENTRIES) {
    assert.ok(typeof e.key === "string" && e.key.startsWith("app:"));
    assert.ok(typeof e.label === "string");
    assert.equal(e.group, "App Features");
  }
  // Kiểm tra key khớp với APP_PERMISSION_KEYS
  const entryKeys = new Set(APP_PERMISSION_ENTRIES.map((e) => e.key));
  for (const k of APP_PERMISSION_KEYS) {
    assert.ok(entryKeys.has(k), `key ${k} phải có trong APP_PERMISSION_ENTRIES`);
  }
});

test("APP_DEFAULT_KEYS không chứa app:trend-research", () => {
  assert.equal(APP_DEFAULT_KEYS.length, 16);
  assert.ok(!APP_DEFAULT_KEYS.includes("app:trend-research"));
  assert.ok(APP_PERMISSION_KEYS.includes("app:trend-research"));
});

// ===================== appFeaturesOf =====================

test("appFeaturesOf: lọc đúng các quyền app:, loại trùng, giữ thứ tự", () => {
  const input = [
    "users:read",
    "app:render",
    "app:download",
    "app:render", // trùng
    "app:trim",
    "machines:read",
  ];
  const result = appFeaturesOf(input);
  assert.deepEqual(result, ["app:render", "app:download", "app:trim"]);
});

test("appFeaturesOf: loại key app: không hợp lệ (không trong danh sách)", () => {
  const input = ["app:render", "app:invalid-tab", "app:download"];
  const result = appFeaturesOf(input);
  assert.deepEqual(result, ["app:render", "app:download"]);
});

test("appFeaturesOf: đầu vào không phải mảng trả []", () => {
  assert.deepEqual(appFeaturesOf(null), []);
  assert.deepEqual(appFeaturesOf(undefined), []);
  assert.deepEqual(appFeaturesOf("app:render"), []);
  assert.deepEqual(appFeaturesOf({ a: 1 }), []);
  assert.deepEqual(appFeaturesOf(123), []);
});

test("appFeaturesOf: phần tử không phải chuỗi bị bỏ qua", () => {
  const input = ["app:render", 123, null, { key: "app:download" }, "app:trim"];
  const result = appFeaturesOf(input);
  assert.deepEqual(result, ["app:render", "app:trim"]);
});

test("appFeaturesOf: mảng rỗng trả []", () => {
  assert.deepEqual(appFeaturesOf([]), []);
});

test("appFeaturesOf: lọc đúng tất cả 17 key khi đầy đủ", () => {
  const result = appFeaturesOf(APP_PERMISSION_KEYS);
  assert.deepEqual(result, APP_PERMISSION_KEYS);
});

// ===================== migrateAppFeatures =====================

// Helper: tạo DB in-memory với các bảng cần thiết
async function createTestDb() {
  const db = new sqlite3.Database(":memory:");
  const run = (sql, params = []) =>
    new Promise((res, rej) =>
      db.run(sql, params, function (err) {
        if (err) rej(err);
        else res({ changes: this.changes, lastID: this.lastID });
      })
    );
  const get = (sql, params = []) =>
    new Promise((res, rej) =>
      db.get(sql, params, (err, row) => (err ? rej(err) : res(row)))
    );
  const all = (sql, params = []) =>
    new Promise((res, rej) =>
      db.all(sql, params, (err, rows) => (err ? rej(err) : res(rows)))
    );

  await run("CREATE TABLE roles (name TEXT PRIMARY KEY, label TEXT, is_system INTEGER DEFAULT 0)");
  await run("CREATE TABLE role_permissions (role_name TEXT, permission TEXT, PRIMARY KEY (role_name, permission))");
  await run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");

  return { db, run, get, all, close: () => db.close() };
}

test("migrateAppFeatures: cấp 16 key (không có trend-research) cho role user và custom role, không cho admin", async () => {
  const t = await createTestDb();
  try {
    // Seed roles
    await t.run("INSERT INTO roles (name, label, is_system) VALUES ('admin', 'Admin', 1)");
    await t.run("INSERT INTO roles (name, label, is_system) VALUES ('user', 'User', 1)");
    await t.run("INSERT INTO roles (name, label, is_system) VALUES ('pro', 'Pro User', 0)");

    const result = await migrateAppFeatures({ dbAll: t.all, dbRun: t.run, dbGet: t.get });
    assert.ok(result.migrated);
    assert.deepEqual(result.rolesGranted.sort(), ["pro", "user"]);

    // Kiểm tra user có 16 key
    const userPerms = await t.all("SELECT permission FROM role_permissions WHERE role_name = 'user'");
    const userKeys = userPerms.map((r) => r.permission);
    assert.equal(userKeys.length, 16);
    assert.ok(!userKeys.includes("app:trend-research"));
    for (const k of APP_DEFAULT_KEYS) {
      assert.ok(userKeys.includes(k), `user phải có ${k}`);
    }

    // Kiểm tra pro cũng có 16 key
    const proPerms = await t.all("SELECT permission FROM role_permissions WHERE role_name = 'pro'");
    assert.equal(proPerms.length, 16);

    // Kiểm tra admin KHÔNG có quyền app: nào (admin không lưu trong role_permissions)
    const adminPerms = await t.all("SELECT permission FROM role_permissions WHERE role_name = 'admin'");
    assert.equal(adminPerms.length, 0);
  } finally {
    t.close();
  }
});

test("migrateAppFeatures: chạy một lần duy nhất (lần 2 không làm gì)", async () => {
  const t = await createTestDb();
  try {
    await t.run("INSERT INTO roles (name, label, is_system) VALUES ('user', 'User', 1)");

    const r1 = await migrateAppFeatures({ dbAll: t.all, dbRun: t.run, dbGet: t.get });
    assert.ok(r1.migrated);
    assert.deepEqual(r1.rolesGranted, ["user"]);

    // Xóa một quyền (giả lập admin đã gỡ)
    await t.run("DELETE FROM role_permissions WHERE role_name = 'user' AND permission = 'app:render'");

    // Chạy lại - phải không thêm lại quyền đã xóa
    const r2 = await migrateAppFeatures({ dbAll: t.all, dbRun: t.run, dbGet: t.get });
    assert.ok(!r2.migrated);
    assert.deepEqual(r2.rolesGranted, []);

    const perms = await t.all("SELECT permission FROM role_permissions WHERE role_name = 'user'");
    assert.equal(perms.length, 15, "quyền đã xóa không được thêm lại");
    assert.ok(!perms.map((r) => r.permission).includes("app:render"));
  } finally {
    t.close();
  }
});

test("migrateAppFeatures: không có role nào thì không lỗi, chỉ đánh dấu đã chạy", async () => {
  const t = await createTestDb();
  try {
    const result = await migrateAppFeatures({ dbAll: t.all, dbRun: t.run, dbGet: t.get });
    assert.ok(result.migrated);
    assert.deepEqual(result.rolesGranted, []);

    // Kiểm tra đã đánh dấu
    const mark = await t.get("SELECT key FROM meta WHERE key = 'grant:app-features-v1'");
    assert.ok(mark);
  } finally {
    t.close();
  }
});

test("migrateAppFeatures: INSERT OR IGNORE không lỗi khi role đã có quyền từ trước", async () => {
  const t = await createTestDb();
  try {
    await t.run("INSERT INTO roles (name, label, is_system) VALUES ('user', 'User', 1)");
    // Thêm sẵn một quyền
    await t.run("INSERT INTO role_permissions (role_name, permission) VALUES ('user', 'app:render')");

    const result = await migrateAppFeatures({ dbAll: t.all, dbRun: t.run, dbGet: t.get });
    assert.ok(result.migrated);

    // Vẫn có đủ 16 key, không bị lỗi unique
    const perms = await t.all("SELECT permission FROM role_permissions WHERE role_name = 'user'");
    assert.equal(perms.length, 16);
  } finally {
    t.close();
  }
});
