const test = require("node:test");
const assert = require("node:assert/strict");
const { internals } = require("../app-auth");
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
