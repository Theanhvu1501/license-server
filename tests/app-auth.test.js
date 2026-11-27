const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { internals } = require("../app-auth");
const createAppAuth = require("../app-auth");
const { APP_PERMISSION_KEYS, appFeaturesOf } = require("../app-features");
const { createLimiter, GENERIC_FAIL, APP_AUD, MACHINE_ID_RE, timingSafeEqualStr, cleanHostname } = internals;

// ---------------- rate limiter ----------------
test("limiter: lần đầu luôn cho phép", () => {
  const lim = createLimiter();
  assert.equal(lim.blockedFor("1.2.3.4", "bob"), 0);
});

test("limiter: vượt ngưỡng IP -> khóa dù tài khoản khác nhau", () => {
  let t = 0;
  const lim = createLimiter({ now: () => t, maxIp: 3, windowMs: 60_000, lockMs: 60_000 });
  for (let i = 0; i < 3; i++) { lim.fail("same-ip", `user${i}`); t += 100; }
  const wait = lim.blockedFor("same-ip", "new-user");
  assert.ok(wait > 0 && wait <= 60, `wait=${wait}`);
});

test("limiter: vượt ngưỡng tài khoản -> khóa dù IP khác nhau", () => {
  let t = 0;
  const lim = createLimiter({ now: () => t, maxAccount: 3, windowMs: 60_000, lockMs: 60_000 });
  for (let i = 0; i < 3; i++) { lim.fail(`ip${i}`, "same-user"); t += 100; }
  assert.ok(lim.blockedFor("new-ip", "same-user") > 0);
});

test("limiter: hết thời gian khóa -> mở lại", () => {
  let t = 0;
  const lim = createLimiter({ now: () => t, maxAccount: 2, windowMs: 60_000, lockMs: 10_000 });
  lim.fail("ip", "u"); lim.fail("ip", "u");
  assert.ok(lim.blockedFor("ip", "u") > 0);
  t += 15_000;
  assert.equal(lim.blockedFor("ip", "u"), 0);
});

test("limiter: ok() xóa bộ đếm tài khoản, giữ IP", () => {
  const lim = createLimiter({ maxIp: 5, maxAccount: 2 });
  lim.fail("ip", "u"); lim.fail("ip", "u");
  assert.ok(lim.blockedFor("ip", "u") > 0);
  lim.ok("u");
  assert.equal(lim.blockedFor("ip", "u"), 0, "tài khoản được mở");
  lim.fail("ip", "other"); lim.fail("ip", "other"); lim.fail("ip", "other");
  assert.ok(lim.blockedFor("ip", "another") > 0, "IP vẫn bị đếm");
});

// ---------------- helpers ----------------
test("MACHINE_ID_RE: cho phép các mã máy thực, chặn chuỗi lạ", () => {
  assert.ok(MACHINE_ID_RE.test("A1B2C3D4-E5F6-7890-ABCD-EF1234567890"));
  assert.ok(MACHINE_ID_RE.test("WIN_PC.local:main"));
  assert.ok(!MACHINE_ID_RE.test("abc"));
  assert.ok(!MACHINE_ID_RE.test("a".repeat(200)));
  assert.ok(!MACHINE_ID_RE.test("abc<script>"));
});

test("timingSafeEqualStr: so sánh đúng, không lộ qua thời gian", () => {
  assert.ok(timingSafeEqualStr("abc", "abc"));
  assert.ok(!timingSafeEqualStr("abc", "abd"));
  assert.ok(!timingSafeEqualStr("abc", "abcd"));
});

test("GENERIC_FAIL không chứa từ khóa gợi ý, không nhắc mã máy", () => {
  assert.ok(!/không tồn tại|không đúng mật khẩu|không có máy|mã máy/i.test(GENERIC_FAIL));
});

test("APP_AUD là chuỗi xác định", () => {
  assert.equal(APP_AUD, "vidmaster-app");
});

test("cleanHostname: bỏ ký tự điều khiển, gộp khoảng trắng, cắt 80 ký tự, kiểu lạ -> chuỗi rỗng", () => {
  assert.equal(cleanHostname("  PC-VĂN-PHÒNG \u0007\n  1 "), "PC-VĂN-PHÒNG 1");
  assert.equal(cleanHostname("x".repeat(500)).length, 80);
  assert.equal(cleanHostname(undefined), "");
  assert.equal(cleanHostname({ a: 1 }), "");
  assert.equal(cleanHostname(12345), "");
});

// ---------------- login/session với appFeatures ----------------
// Boot một express app giả với createAppAuth và fake dependencies

async function bootAppAuth({ rolePermissions = {} } = {}) {
  const app = express();
  app.use(express.json());

  // Fake password hashing
  const hashPassword = (pw, salt = "0".repeat(32)) => ({ salt, hash: `hash:${pw}:${salt}` });
  const verifyPassword = (pw, salt, hash) => hash === `hash:${pw}:${salt}`;

  // Fake DB
  const users = new Map();
  const machines = new Map();
  users.set("alice", { id: 1, username: "alice", role: "user", display_name: "Alice", status: "active", password_salt: "salt1234salt1234", password_hash: hashPassword("pass123", "salt1234salt1234").hash, max_machines: 2 });
  users.set("bob", { id: 2, username: "bob", role: "pro", display_name: "Bob", status: "active", password_salt: "salt5678salt5678", password_hash: hashPassword("bobpass", "salt5678salt5678").hash, max_machines: 1 });
  users.set("admin", { id: 3, username: "admin", role: "admin", display_name: "Admin", status: "active", password_salt: "saltadminsaltadm", password_hash: hashPassword("adminpw", "saltadminsaltadm").hash, max_machines: 10 });
  users.set("norole", { id: 4, username: "norole", role: "empty", display_name: "No Role", status: "active", password_salt: "saltnoro12345678", password_hash: hashPassword("nopass", "saltnoro12345678").hash, max_machines: 1 });

  const get = async (sql, params) => {
    if (sql.includes("FROM users WHERE username")) return users.get(params[0]);
    if (sql.includes("FROM users WHERE id")) return [...users.values()].find((u) => u.id === params[0]);
    if (sql.includes("FROM machines WHERE machine_id")) return machines.get(params[0]);
    if (sql.includes("SELECT (SELECT COUNT")) {
      const uid = params[0];
      const used = [...machines.values()].filter((m) => m.user_id === uid).length;
      const user = [...users.values()].find((u) => u.id === uid);
      return { used, max: user?.max_machines || 1 };
    }
    return null;
  };
  const run = async (sql, params) => {
    if (sql.includes("INSERT") && sql.includes("machines")) {
      // params: [machineId, hostname, hostname, userId]
      const uid = params[3];
      machines.set(params[0], { machine_id: params[0], user_id: uid, status: "active" });
      return { changes: 1 };
    }
    if (sql.includes("UPDATE machines SET last_check_at")) return { changes: 1 };
    if (sql.includes("UPDATE machines SET hostname")) return { changes: 1 };
    return { changes: 0 };
  };
  const all = async () => [];

  // Role permissions: admin gets all, others from rolePermissions map
  const getRolePermissions = async (roleName) => {
    if (roleName === "admin") return [...APP_PERMISSION_KEYS, "users:read", "machines:read"];
    return rolePermissions[roleName] || [];
  };

  const jwtSecret = "test-secret-123";
  const { verifyAppToken, limiter } = createAppAuth({
    app,
    get,
    run,
    all,
    hashPassword,
    verifyPassword,
    getRolePermissions,
    jwtSecret,
    log: { error() {} },
  });

  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s));
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const call = async (method, path, body, token) => {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = await fetch(base + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };

  return { call, server, base, limiter, close: () => server.close() };
}

test("login: response.user có appFeatures là mảng các quyền app: của role", async () => {
  const rolePermissions = {
    user: ["app:render", "app:download", "app:trim", "machines:read:own"],
    pro: ["app:render", "app:trend-research"],
  };
  const t = await bootAppAuth({ rolePermissions });
  try {
    // Alice (role user) đăng nhập
    const r1 = await t.call("POST", "/api/app/login", {
      username: "alice",
      password: "pass123",
      machineId: "MACHINE-ALICE-001",
    });
    assert.equal(r1.status, 200);
    assert.ok(r1.data.user);
    assert.ok(Array.isArray(r1.data.user.appFeatures), "appFeatures phải là mảng");
    assert.deepEqual(r1.data.user.appFeatures, ["app:render", "app:download", "app:trim"]);
    // permissions vẫn có đầy đủ
    assert.ok(r1.data.user.permissions.includes("machines:read:own"));

    // Bob (role pro) đăng nhập
    const r2 = await t.call("POST", "/api/app/login", {
      username: "bob",
      password: "bobpass",
      machineId: "MACHINE-BOB-0001",
    });
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.data.user.appFeatures, ["app:render", "app:trend-research"]);
  } finally {
    t.close();
  }
});

test("login: admin có appFeatures = tất cả 17 key app:", async () => {
  const t = await bootAppAuth();
  try {
    const r = await t.call("POST", "/api/app/login", {
      username: "admin",
      password: "adminpw",
      machineId: "MACHINE-ADMIN-01",
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.user.appFeatures.length, 17);
    assert.deepEqual(r.data.user.appFeatures, APP_PERMISSION_KEYS);
  } finally {
    t.close();
  }
});

test("login: role không có quyền app: nào thì appFeatures = []", async () => {
  const rolePermissions = { empty: ["machines:read:own"] };
  const t = await bootAppAuth({ rolePermissions });
  try {
    const r = await t.call("POST", "/api/app/login", {
      username: "norole",
      password: "nopass",
      machineId: "MACHINE-NOROL-01",
    });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.data.user.appFeatures));
    assert.deepEqual(r.data.user.appFeatures, []);
  } finally {
    t.close();
  }
});

test("session: response.user có appFeatures giống login", async () => {
  const rolePermissions = {
    user: ["app:render", "app:download", "app:automation"],
  };
  const t = await bootAppAuth({ rolePermissions });
  try {
    // Đăng nhập để lấy token
    const login = await t.call("POST", "/api/app/login", {
      username: "alice",
      password: "pass123",
      machineId: "MACHINE-ALICE-002",
    });
    assert.equal(login.status, 200);
    const token = login.data.token;

    // Gọi session
    const session = await t.call("POST", "/api/app/session", null, token);
    assert.equal(session.status, 200);
    assert.ok(session.data.valid);
    assert.ok(Array.isArray(session.data.user.appFeatures));
    assert.deepEqual(session.data.user.appFeatures, ["app:render", "app:download", "app:automation"]);
  } finally {
    t.close();
  }
});

test("session: role không có quyền app: thì appFeatures = [] (không phải undefined)", async () => {
  const rolePermissions = { user: ["machines:read:own"] };
  const t = await bootAppAuth({ rolePermissions });
  try {
    const login = await t.call("POST", "/api/app/login", {
      username: "alice",
      password: "pass123",
      machineId: "MACHINE-ALICE-003",
    });
    const session = await t.call("POST", "/api/app/session", null, login.data.token);
    assert.equal(session.status, 200);
    assert.deepEqual(session.data.user.appFeatures, []);
  } finally {
    t.close();
  }
});
