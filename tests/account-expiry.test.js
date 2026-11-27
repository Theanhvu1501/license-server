const test = require("node:test");
const assert = require("node:assert/strict");
const { parseExpiry, isExpired, endOfDayMs, daysLeft, accountState } = require("../account-expiry");

// Hạn là NGÀY (YYYY-MM-DD), hết hạn vào CUỐI ngày đó theo giờ Việt Nam (UTC+7).
const vn = (iso) => Date.parse(iso + "+07:00");

test("parseExpiry: nhận YYYY-MM-DD hợp lệ, trống = không giới hạn (null)", () => {
  assert.deepEqual(parseExpiry("2026-12-27"), { ok: true, value: "2026-12-27" });
  assert.deepEqual(parseExpiry(""), { ok: true, value: null });
  assert.deepEqual(parseExpiry(null), { ok: true, value: null });
  assert.deepEqual(parseExpiry(undefined), { ok: true, value: null });
});

test("parseExpiry: từ chối định dạng lạ và ngày không có thật", () => {
  for (const bad of ["27/12/2026", "2026-13-01", "2026-02-30", "2026-1-5", "abc", "2026-12-27T00:00:00Z", 20261227, {}, []]) {
    assert.equal(parseExpiry(bad).ok, false, `phải từ chối: ${JSON.stringify(bad)}`);
  }
  assert.equal(parseExpiry("2024-02-29").ok, true, "năm nhuận hợp lệ");
  assert.equal(parseExpiry("2025-02-29").ok, false, "năm thường không có 29/2");
});

test("endOfDayMs: cuối ngày giờ Việt Nam = 23:59:59.999 UTC+7", () => {
  assert.equal(endOfDayMs("2026-12-27"), vn("2026-12-27T23:59:59.999"));
  assert.equal(endOfDayMs(null), null);
  assert.equal(endOfDayMs("rác"), null);
});

test("isExpired: dùng được suốt ngày hạn, hết hạn từ 00:00 ngày kế tiếp (giờ VN)", () => {
  const exp = "2026-12-27";
  assert.equal(isExpired(exp, vn("2026-12-27T00:00:00.000")), false, "đầu ngày hạn");
  assert.equal(isExpired(exp, vn("2026-12-27T23:59:59.999")), false, "giây cuối của ngày hạn");
  assert.equal(isExpired(exp, vn("2026-12-28T00:00:00.000")), true, "nửa đêm sang ngày sau");
  assert.equal(isExpired(exp, vn("2027-06-01T12:00:00.000")), true);
});

test("isExpired: không có hạn / hạn hỏng thì KHÔNG khóa người dùng", () => {
  assert.equal(isExpired(null, Date.now()), false);
  assert.equal(isExpired("", Date.now()), false);
  assert.equal(isExpired(undefined, Date.now()), false);
  assert.equal(isExpired("không-phải-ngày", Date.now()), false, "dữ liệu hỏng không được khóa nhầm");
});

test("daysLeft: số ngày còn lại tính cả ngày hạn; null nếu không giới hạn", () => {
  assert.equal(daysLeft("2026-12-27", vn("2026-12-27T10:00:00.000")), 1, "đúng ngày hạn còn 1 ngày (hôm nay)");
  assert.equal(daysLeft("2026-12-27", vn("2026-12-20T10:00:00.000")), 8);
  assert.equal(daysLeft("2026-12-27", vn("2026-12-28T00:00:01.000")), 0, "đã hết hạn -> 0");
  assert.equal(daysLeft(null, Date.now()), null);
});

test("accountState: admin KHÔNG BAO GIỜ hết hạn dù có ai lỡ đặt hạn", () => {
  const past = "2020-01-01";
  assert.equal(accountState({ role: "admin", status: "active", expires_at: past }, Date.now()), "active");
  assert.equal(accountState({ role: "user", status: "active", expires_at: past }, Date.now()), "expired");
});

test("accountState: khóa thủ công luôn thắng; còn hạn thì active", () => {
  const now = vn("2026-12-01T10:00:00.000");
  assert.equal(accountState({ role: "user", status: "disabled", expires_at: "2099-01-01" }, now), "disabled");
  assert.equal(accountState({ role: "user", status: "disabled", expires_at: "2020-01-01" }, now), "disabled", "khóa + hết hạn -> báo khóa");
  assert.equal(accountState({ role: "user", status: "active", expires_at: "2026-12-27" }, now), "active");
  assert.equal(accountState({ role: "user", status: "active", expires_at: null }, now), "active");
  assert.equal(accountState(null, now), "missing");
});

// ---- máy kế thừa trạng thái của CHỦ máy ----
const { machineAllowed } = require("../account-expiry");

test("machineAllowed: máy chưa gán chủ thì chỉ xét trạng thái máy (hành vi cũ giữ nguyên)", () => {
  assert.equal(machineAllowed({ status: "active", user_id: null }, null, Date.now()), true);
  assert.equal(machineAllowed({ status: "revoked", user_id: null }, null, Date.now()), false);
});

test("machineAllowed: máy bị thu hồi thì từ chối dù chủ còn hạn", () => {
  const owner = { role: "user", status: "active", expires_at: "2099-01-01" };
  assert.equal(machineAllowed({ status: "revoked", user_id: 2 }, owner, Date.now()), false);
});

test("machineAllowed: chủ máy HẾT HẠN hoặc bị khóa thì máy bị chặn; còn hạn / admin thì cho", () => {
  const m = { status: "active", user_id: 2 };
  assert.equal(machineAllowed(m, { role: "user", status: "active", expires_at: "2020-01-01" }, Date.now()), false, "hết hạn");
  assert.equal(machineAllowed(m, { role: "user", status: "disabled", expires_at: null }, Date.now()), false, "bị khóa");
  assert.equal(machineAllowed(m, { role: "user", status: "active", expires_at: "2099-01-01" }, Date.now()), true, "còn hạn");
  assert.equal(machineAllowed(m, { role: "admin", status: "active", expires_at: "2020-01-01" }, Date.now()), true, "admin không hết hạn");
});

test("machineAllowed: có user_id nhưng không tìm thấy chủ -> chặn (chủ đã bị xóa)", () => {
  assert.equal(machineAllowed({ status: "active", user_id: 9 }, null, Date.now()), false);
});

test("machineAllowed: không có máy -> false", () => {
  assert.equal(machineAllowed(null, null, Date.now()), false);
});
