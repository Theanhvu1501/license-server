const test = require("node:test");
const assert = require("node:assert/strict");
const { todayForTz, lastDays, classifyChannels, countStatuses, buildOutput, buildGrowth } = require("../dashboard.js");

test("todayForTz: ngày theo múi giờ người xem, không theo UTC của server", () => {
  const now = new Date("2026-06-15T18:30:00Z"); // 01:30 sáng 16/06 ở Việt Nam
  assert.equal(todayForTz(-420, now), "2026-06-16");
  assert.equal(todayForTz(0, now), "2026-06-15");
  assert.equal(todayForTz(300, now), "2026-06-15"); // New York
});

test("lastDays: n ngày liên tiếp, cũ nhất trước, qua ranh giới tháng và năm", () => {
  assert.deepEqual(lastDays(3, "2026-03-01"), ["2026-02-27", "2026-02-28", "2026-03-01"]);
  assert.deepEqual(lastDays(2, "2026-01-01"), ["2025-12-31", "2026-01-01"]);
  assert.equal(lastDays(30, "2026-06-15").length, 30);
});

const machines = [{ machine_id: "M1", note: "PC1" }, { machine_id: "M2", note: "VPS" }];
const ch = (o = {}) => ({ machine_id: "M1", name: "k", enabled: 1, available: 10, videos_per_day: 2, today_done: 1, proxy_key: null, ...o });
const al = (o) => ({ machineId: "M1", channel: "k", severity: "warning", title: "T", ...o });
const classify = (channels, alerts = [], online = ["M1", "M2"]) => classifyChannels({ machines, channels, alerts, onlineIds: new Set(online) });

test("classifyChannels: không có cảnh b��o -> ok", () => assert.equal(classify([ch()])[0].status, "ok"));

test("classifyChannels: lỗi nặng hơn cảnh báo; có cả hai thì là error", () => {
  assert.equal(classify([ch()], [al({ severity: "warning" })])[0].status, "warning");
  assert.equal(classify([ch()], [al({ severity: "warning" }), al({ severity: "error", title: "E" })])[0].status, "error");
});

test("classifyChannels: kênh tắt luôn là 'off' dù có cảnh báo (người dùng chủ động tạm dừng)", () => {
  assert.equal(classify([ch({ enabled: 0 })], [al({ severity: "error" })])[0].status, "off");
});

test("classifyChannels: máy offline -> 'offline', không khẳng định kênh ok hay lỗi", () => {
  assert.equal(classify([ch()], [], ["M2"])[0].status, "offline");
  assert.equal(classify([ch()], [al({ severity: "error" })], ["M2"])[0].status, "offline");
});

test("classifyChannels: cảnh báo của MÁY KHÁC hoặc KÊNH KHÁC không dính sang", () => {
  assert.equal(classify([ch()], [al({ machineId: "M2" })])[0].status, "ok");
  assert.equal(classify([ch()], [al({ channel: "khac" })])[0].status, "ok");
});

test("classifyChannels: proxy lỗi làm mọi kênh dùng proxy đó bị ảnh hưởng, kênh không dùng thì không", () => {
  const out = classify([ch({ name: "a", proxy_key: "P1" }), ch({ name: "b", proxy_key: "P2" }), ch({ name: "c" })],
    [{ machineId: "M1", proxyKey: "P1", severity: "error", title: "Proxy chết" }]);
  const s = Object.fromEntries(out.map((c) => [c.name, c.status]));
  assert.deepEqual(s, { a: "error", b: "ok", c: "ok" });
  assert.deepEqual(out.find((c) => c.name === "a").reasons, ["Proxy chết"]);
});

test("classifyChannels: sắp xếp kênh cần xử lý lên đầu (error, warning, offline, ok, off)", () => {
  const out = classify([ch({ name: "z-ok" }), ch({ name: "a-off", enabled: 0 }), ch({ name: "m-err" }), ch({ name: "k-warn" })],
    [al({ channel: "m-err", severity: "error" }), al({ channel: "k-warn" })]);
  assert.deepEqual(out.map((c) => c.name), ["m-err", "k-warn", "z-ok", "a-off"]);
});

test("classifyChannels: trả tên máy dễ đọc và số ngày video còn lại", () => {
  const c = classify([ch({ available: 5, videos_per_day: 2 })])[0];
  assert.equal(c.machine_name, "PC1");
  assert.equal(c.days_left, 2.5);
});

test("countStatuses: đếm đủ 5 nhóm, nhóm trống là 0", () => {
  assert.deepEqual(countStatuses([{ status: "ok" }, { status: "ok" }, { status: "error" }]), { ok: 2, warning: 0, error: 1, offline: 0, off: 0 });
});

test("buildOutput: điền 0 cho ngày không có dữ liệu, cộng đúng tổng, bỏ qua ngày ngoài khoảng", () => {
  const days = ["2026-06-13", "2026-06-14", "2026-06-15"];
  const out = buildOutput({
    days,
    renderRows: [{ day: "2026-06-14", n: 5 }, { day: "2026-06-15", n: 2 }, { day: "2026-01-01", n: 99 }],
    eventRows: [{ day: "2026-06-14", level: "success", n: 4 }, { day: "2026-06-14", level: "error", n: 1 }, { day: "2026-06-15", level: "warning", n: 7 }],
  });
  assert.deepEqual(out.days.map((d) => [d.render, d.upload_ok, d.upload_err]), [[0, 0, 0], [5, 4, 1], [2, 0, 0]]);
  assert.deepEqual(out.totals, { render: 7, upload_ok: 4, upload_err: 1 });
});

const D = ["2026-06-13", "2026-06-14", "2026-06-15"];
const pt = (name, day, v, s = 0, m = "M1") => ({ machine_id: m, name, day, total_views: v, subscribers: s });

test("buildGrowth: tăng trưởng = chênh lệch so với điểm đầu của CHÍNH kênh đó", () => {
  const g = buildGrowth({ days: D, rows: [pt("a", "2026-06-13", 100, 10), pt("a", "2026-06-14", 150, 12), pt("a", "2026-06-15", 180, 15)], current: [{ machine_id: "M1", name: "a", total_views: 180, subscribers: 15 }] });
  assert.deepEqual(g.series.map((s) => s.views), [0, 50, 80]);
  assert.equal(g.views_gain, 80);
  assert.equal(g.subs_gain, 5);
  assert.equal(g.has_history, true);
});

test("buildGrowth: kênh mới thêm giữa chừng (đã có sẵn 1 triệu view) KHÔNG tạo cú nhảy giả", () => {
  const rows = [pt("a", "2026-06-13", 100), pt("a", "2026-06-14", 110), pt("a", "2026-06-15", 120), pt("moi", "2026-06-15", 1_000_000)];
  const g = buildGrowth({ days: D, rows, current: [{ machine_id: "M1", name: "a", total_views: 120 }, { machine_id: "M1", name: "moi", total_views: 1_000_000 }] });
  assert.deepEqual(g.series.map((s) => s.views), [0, 10, 20]);
  assert.equal(g.views_gain, 20);
});

test("buildGrowth: ngày thiếu dữ liệu thì giữ giá trị gần nhất trước đó", () => {
  const g = buildGrowth({ days: D, rows: [pt("a", "2026-06-13", 100), pt("a", "2026-06-15", 160)], current: [{ machine_id: "M1", name: "a", total_views: 160 }] });
  assert.deepEqual(g.series.map((s) => s.views), [0, 0, 60]);
});

test("buildGrowth: hai kênh trùng tên ở hai máy khác nhau không bị gộp", () => {
  const rows = [pt("a", "2026-06-13", 100, 0, "M1"), pt("a", "2026-06-15", 130, 0, "M1"), pt("a", "2026-06-13", 500, 0, "M2"), pt("a", "2026-06-15", 520, 0, "M2")];
  const g = buildGrowth({ days: D, rows, current: [{ machine_id: "M1", name: "a", total_views: 130 }, { machine_id: "M2", name: "a", total_views: 520 }] });
  assert.equal(g.views_gain, 50);
  assert.equal(g.top.length, 2);
});

test("buildGrowth: chưa có lịch sử -> không bịa số tăng trưởng, xếp theo tổng view", () => {
  const g = buildGrowth({ days: D, rows: [], current: [{ machine_id: "M1", name: "nho", total_views: 10 }, { machine_id: "M1", name: "lon", total_views: 900 }] });
  assert.equal(g.has_history, false);
  assert.equal(g.views_gain, null);
  assert.equal(g.has_views, true);
  assert.deepEqual(g.top.map((t) => t.name), ["lon", "nho"]);
  assert.ok(g.series.every((s) => s.views === 0));
});

test("buildGrowth: chỉ có MỘT điểm dữ liệu cho kênh thì chưa tính tăng trưởng", () => {
  const g = buildGrowth({ days: D, rows: [pt("a", "2026-06-15", 100)], current: [{ machine_id: "M1", name: "a", total_views: 100 }] });
  assert.equal(g.has_history, false);
  assert.equal(g.views_gain, null);
});

test("buildGrowth: kênh ẩn số view (null) bị bỏ qua, không làm hỏng tổng", () => {
  const g = buildGrowth({ days: D, rows: [], current: [{ machine_id: "M1", name: "an", total_views: null }, { machine_id: "M1", name: "ok", total_views: 50 }] });
  assert.equal(g.views_total, 50);
  assert.equal(g.top.length, 1);
});

test("buildGrowth: xếp hạng theo mức tăng khi đã có lịch sử; kênh chưa có lịch sử xếp sau", () => {
  const rows = [pt("a", "2026-06-13", 100), pt("a", "2026-06-15", 110), pt("b", "2026-06-13", 100), pt("b", "2026-06-15", 400)];
  const g = buildGrowth({ days: D, rows, current: [{ machine_id: "M1", name: "a", total_views: 110 }, { machine_id: "M1", name: "b", total_views: 400 }, { machine_id: "M1", name: "c", total_views: 99999 }] });
  assert.deepEqual(g.top.map((t) => t.name), ["b", "a", "c"]);
});
