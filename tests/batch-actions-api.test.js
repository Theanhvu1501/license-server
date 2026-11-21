const test = require("node:test");
const assert = require("node:assert/strict");
const { cleanActionSettings, cleanActionRuns, ACTION_KINDS } = require("../batch-actions.js");

test("ACTION_KINDS đúng ba hành động", () => { assert.deepEqual(ACTION_KINDS, ["render", "thumb", "schedule"]); });

test("cleanActionSettings: giữ đúng khóa của từng hành động, bỏ khóa lạ", () => {
  const out = cleanActionSettings({ thumb: { numVideos: "5" }, schedule: { numDays: "3", startDate: "2026-07-09", postTimes: "8:00, 18:00", numVideos: "9" }, bay: { a: 1 } });
  assert.equal(out.thumb.numVideos, "5"); assert.equal(out.schedule.numDays, "3"); assert.equal(out.schedule.startDate, "2026-07-09"); assert.equal(out.schedule.postTimes, "8:00, 18:00");
  assert.ok(!("numVideos" in out.schedule), "numVideos không thuộc hành động lên lịch"); assert.ok(!("bay" in out));
});

test("cleanActionSettings: ĐƯỜNG DẪN thư mục không bao giờ được lưu lên server (kể cả dữ liệu cũ hoặc app cũ gửi lên)", () => {
  const out = cleanActionSettings({
    render: { overlayFolder: "C:\Users\adm\video", backgroundFolder: "D:/nen", outputFolder: "E:/dich" },
    thumb: { thumbFolder: "D:/anh", numVideos: "4" }, schedule: { overlayFolder: "D:/x", numDays: "2" },
  });
  assert.ok(!out.render, "hành động render không còn trường nào để lưu");
  assert.deepEqual(out.thumb, { numVideos: "4" }); assert.deepEqual(out.schedule, { numDays: "2" });
  const json = JSON.stringify(out); for (const bad of ["Users", "D:/", "E:/", "overlayFolder", "thumbFolder", "outputFolder", "backgroundFolder"]) assert.ok(!json.includes(bad), bad);
});

test("cleanActionSettings: giá trị trông như URL, khóa API, mật khẩu bị loại", () => {
  const out = cleanActionSettings({ schedule: { postTimes: "http://u:p@evil/x", numDays: "AIzaSyA-12345678901234567890123456789012", startDate: "2026-07-09" }, thumb: { numVideos: "https://x.y/z" } });
  assert.ok(!("postTimes" in out.schedule)); assert.ok(!("numDays" in out.schedule)); assert.equal(out.schedule.startDate, "2026-07-09"); assert.ok(!out.thumb || !("numVideos" in out.thumb));
});

test("cleanActionSettings: giá trị quá dài bị cắt, kiểu không phải chuỗi bị bỏ, đầu vào rác trả {}", () => {
  assert.equal(cleanActionSettings({ schedule: { postTimes: "8:00," + "a".repeat(1000) } }).schedule.postTimes.length, 400);
  assert.deepEqual(cleanActionSettings({ thumb: { numVideos: 5 } }).thumb || {}, {});
  for (const bad of [null, undefined, "x", 5, []]) assert.deepEqual(cleanActionSettings(bad), {});
});

test("cleanActionRuns: chỉ nhận trạng thái hợp lệ, thời điểm ISO, thông điệp cắt ngắn; bỏ hành động lạ", () => {
  const at = new Date().toISOString();
  const out = cleanActionRuns({ render: { status: "success", message: "Xong ngày 3", at, day: 3 }, thumb: { status: "HACK", message: "x", at }, schedule: { status: "failed", message: "m".repeat(999), at: "rác" }, xoa: { status: "success" } });
  assert.equal(out.render.status, "success"); assert.equal(out.render.day, 3); assert.equal(out.render.at, at);
  assert.ok(!("thumb" in out), "trạng thái lạ bị bỏ");
  assert.equal(out.schedule.message.length, 300); assert.equal(out.schedule.at, null, "thời điểm rác thành null");
  assert.ok(!("xoa" in out));
  for (const bad of [null, undefined, "x", 5, []]) assert.deepEqual(cleanActionRuns(bad), {});
});

test("cleanActionRuns: mức độ message không chứa đường dẫn tuyệt đối hay email (làm sạch trước khi lên web)", () => {
  const out = cleanActionRuns({ render: { status: "failed", message: "Lỗi ở C:\\Users\\adm\\x\\y.mp4 và adm@gmail.com", at: new Date().toISOString() } });
  assert.ok(!/adm@gmail/.test(out.render.message)); assert.ok(!/Users/.test(out.render.message));
});
