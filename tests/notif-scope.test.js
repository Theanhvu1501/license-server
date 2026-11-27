const test = require("node:test");
const assert = require("node:assert/strict");
const { ownNotifScope } = require("../monitor");

test("thông báo: admin (có monitor:read) cũng chỉ thấy máy của CHÍNH MÌNH", () => {
  assert.deepEqual(ownNotifScope(["monitor:read", "monitor:read:own"], 1), { userId: 1 });
  assert.equal(ownNotifScope(["monitor:read", "monitor:read:own"], 1).all, undefined);
});
test("thông báo: user thường (monitor:read:own) thấy máy của mình", () => {
  assert.deepEqual(ownNotifScope(["monitor:read:own"], 7), { userId: 7 });
});
test("thông báo: không có quyền xem máy nào -> null", () => {
  assert.equal(ownNotifScope(["telegram:use"], 3), null);
  assert.equal(ownNotifScope([], 3), null);
  assert.equal(ownNotifScope(undefined, 3), null);
  assert.equal(ownNotifScope("monitor:read", 3), null, "chuỗi không phải mảng quyền");
});
