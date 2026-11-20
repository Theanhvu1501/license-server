const test = require("node:test");
const assert = require("node:assert/strict");
const { computeAlerts, daysUntil, daysLeftOf } = require("../alerts.js");

const NOW = new Date(2026, 5, 15, 12, 0, 0); // 15/06/2026 12:00 local
const iso = (minAgo) => new Date(NOW.getTime() - minAgo * 60000).toISOString();
const machine = (o = {}) => ({ machine_id: "M1", note: "PC1", status: "active", last_seen_at: iso(0), last_snapshot_at: iso(1), ...o });
const chan = (o = {}) => ({ machine_id: "M1", name: "kenh1", enabled: 1, upload_enabled: 1, has_gpm: 1, post_times: "8:00", videos_per_day: 2, available: 20, urls_total: 30, upload_error: 0, upload_waiting: 0, scheduled_until: null, ...o });
const run = (o) => computeAlerts({ machines: [machine()], channels: [], proxies: [], now: NOW, ...o });
const types = (a) => a.map((x) => x.type);

test("daysUntil: hạn hôm nay còn 0 ngày, hôm qua là -1", () => {
  assert.equal(daysUntil("2026-06-15", NOW), 0);
  assert.equal(daysUntil("2026-06-14", NOW), -1);
  assert.equal(daysUntil("2026-06-20", NOW), 5);
  assert.equal(daysUntil("", NOW), null);
  assert.equal(daysUntil("abc", NOW), null);
});

test("daysLeftOf: video còn / video mỗi ngày; không có quota thì null", () => {
  assert.equal(daysLeftOf({ videos_per_day: 2, available: 5 }), 2.5);
  assert.equal(daysLeftOf({ videos_per_day: 0, available: 5 }), null);
});

test("máy: offline quá 5 phút -> cảnh báo; mới thấy 2 phút thì không; chưa từng kết nối thì không", () => {
  assert.deepEqual(types(run({ machines: [machine({ last_seen_at: iso(10) })] })), ["machine_offline"]);
  assert.deepEqual(run({ machines: [machine({ last_seen_at: iso(2) })] }), []);
  assert.deepEqual(run({ machines: [machine({ last_seen_at: null })] }), []);
  assert.deepEqual(run({ machines: [machine({ status: "revoked", last_seen_at: iso(99) })] }), []);
});

test("proxy: quá hạn = error, còn 3 ngày = warning, còn 10 ngày = im, hôm nay = warning", () => {
  const p = (d) => ({ id: 1, machine_id: "M1", proxy_key: "1.2.3.4:80", expires_at: d, alive: null, in_use: 1 });
  assert.deepEqual(run({ proxies: [p("2026-06-14")] }).map((a) => [a.type, a.severity]), [["proxy_expired", "error"]]);
  assert.deepEqual(run({ proxies: [p("2026-06-18")] }).map((a) => [a.type, a.severity]), [["proxy_expiring", "warning"]]);
  assert.equal(run({ proxies: [p("2026-06-15")] })[0].title, "Proxy hết hạn hôm nay");
  assert.deepEqual(run({ proxies: [p("2026-06-25")] }), []);
  assert.deepEqual(run({ proxies: [p(null)] }), []);
});

test("proxy: chết (alive=0) -> error; chưa kiểm tra (null) thì im; proxy không kênh nào dùng thì im", () => {
  const p = (o) => ({ id: 2, machine_id: "M1", proxy_key: "h:1", expires_at: null, alive: null, in_use: 1, ...o });
  assert.deepEqual(types(run({ proxies: [p({ alive: 0, last_error: "timeout" })] })), ["proxy_dead"]);
  assert.deepEqual(run({ proxies: [p({ alive: null })] }), []);
  assert.deepEqual(run({ proxies: [p({ alive: 0, in_use: 0, expires_at: "2020-01-01" })] }), []);
});

test("kênh: sắp hết video (<3 ngày) warning, hết hẳn error, còn nhiều thì im", () => {
  assert.deepEqual(run({ channels: [chan({ available: 3 })] }).map((a) => [a.type, a.severity]), [["low_videos", "warning"]]);
  assert.deepEqual(run({ channels: [chan({ available: 0 })] }).map((a) => [a.type, a.severity]), [["low_videos", "error"]]);
  assert.deepEqual(run({ channels: [chan({ available: 20 })] }), []);
});

test("kênh: tắt (enabled=0) hoặc chưa đếm được URL (null) hoặc snapshot cũ thì KHÔNG báo hết video", () => {
  assert.deepEqual(run({ channels: [chan({ available: 0, enabled: 0 })] }), []);
  assert.deepEqual(run({ channels: [chan({ available: 0, urls_total: null })] }), []);
  assert.deepEqual(run({ machines: [machine({ last_snapshot_at: iso(120) })], channels: [chan({ available: 0 })] }), []);
});

test("kênh: upload lỗi = error, chờ upload = warning; báo kể cả khi kênh tắt hoặc snapshot cũ", () => {
  const a = run({ machines: [machine({ last_snapshot_at: iso(999) })], channels: [chan({ enabled: 0, upload_error: 2, upload_waiting: 1 })] });
  assert.deepEqual(a.map((x) => [x.type, x.severity]), [["upload_error", "error"], ["upload_waiting", "warning"]]);
});

test("lịch đăng: còn <= 1 ngày warning, đã qua error, còn xa thì im; cảnh báo cả kênh upload tay nếu đã có scheduled_until", () => {
  const at = (h) => new Date(NOW.getTime() + h * 3600000).toISOString();
  // Còn 12 giờ (0.5 ngày) -> warning vì <= 1 ngày
  assert.deepEqual(run({ channels: [chan({ scheduled_until: at(12) })] }).map((a) => [a.type, a.severity]), [["schedule_low", "warning"]]);
  // Còn 20 giờ (~0.83 ngày) -> warning vì <= 1 ngày
  assert.deepEqual(run({ channels: [chan({ scheduled_until: at(20) })] }).map((a) => [a.type, a.severity]), [["schedule_low", "warning"]]);
  // Đã qua -> error
  assert.deepEqual(run({ channels: [chan({ scheduled_until: at(-2) })] }).map((a) => [a.type, a.severity]), [["schedule_low", "error"]]);
  // Còn 30 giờ (> 1 ngày) -> im
  assert.deepEqual(run({ channels: [chan({ scheduled_until: at(30) })] }), []);
  // Kênh upload tay (không có GPM, không có post_times) nhưng đã có scheduled_until: vẫn cảnh báo
  assert.deepEqual(run({ channels: [chan({ scheduled_until: at(-2), upload_enabled: 0, has_gpm: 0, post_times: "" })] }).map((a) => a.type), ["schedule_low"]);
  // Chưa có scheduled_until: im
  assert.deepEqual(run({ channels: [chan({ scheduled_until: null })] }), []);
});

test("sắp xếp: error trước warning; id ổn định để web đánh dấu đã xem", () => {
  const a = run({ machines: [machine({ last_seen_at: iso(30) })], channels: [chan({ available: 0 })] });
  assert.deepEqual(a.map((x) => x.severity), ["error", "warning"]);
  assert.equal(a[0].id, "low_videos:M1:kenh1");
});

test("cảnh báo proxy hiện địa chỉ ip:port thật, không hiện mã băm nội bộ", () => {
  const p = { id: 1, machine_id: "M1", proxy_key: "a1b2c3d4e5f60718", host_port: "socks5://10.0.0.1:8001", expires_at: "2026-06-14", alive: null, in_use: 1 };
  const a = run({ proxies: [p] })[0];
  assert.match(a.detail, /10\.0\.0\.1:8001/);
  assert.doesNotMatch(a.detail, /a1b2c3d4e5f60718/);
  assert.doesNotMatch(a.detail, /socks5:\/\//, "không kèm scheme cho gọn");
  const b = run({ proxies: [{ ...p, label: "Proxy VN 1" }] })[0];
  assert.match(b.detail, /Proxy VN 1 \(10\.0\.0\.1:8001\)/);
  const c = run({ proxies: [{ ...p, host_port: null }] })[0];
  assert.match(c.detail, /a1b2c3d4e5f60718/, "thiếu địa chỉ thì vẫn có gì đó để nhận diện");
});

// ---- Mẻ (làm theo mẻ): kênh trong mẻ sắp hết lịch, và mẻ tới hạn render vòng mới
const batch = (o = {}) => ({ id: 7, machine_id: "M1", name: "Mẻ A", warn_days: 1, cycle_days: 19, last_render_at: null, channels: [], ...o });
const bch = (o = {}) => ({ gpm_profile_id: "P1", name: "KenhA", scheduled_until: null, ...o });
const inDays = (d) => new Date(NOW.getTime() + d * 86400000).toISOString();
const runB = (batches, o = {}) => computeAlerts({ machines: [machine()], channels: [], proxies: [], batches, now: NOW, ...o });

test("mẻ: kênh còn lịch xa thì im; chưa có lịch thì im (chưa từng lên lịch thì không phải 'hết lịch')", () => {
  assert.deepEqual(runB([batch({ channels: [bch({ scheduled_until: inDays(5) })] })]), []);
  assert.deepEqual(runB([batch({ channels: [bch({ scheduled_until: null })] })]), []);
});

test("mẻ: kênh còn <= ngưỡng của MẺ thì warning, đã hết thì error; ngưỡng đọc từ mẻ chứ không phải cài đặt chung", () => {
  const a = runB([batch({ warn_days: 2, channels: [bch({ scheduled_until: inDays(1.5) })] })]);
  assert.deepEqual(a.map((x) => [x.type, x.severity]), [["schedule_low", "warning"]]);
  assert.deepEqual(runB([batch({ warn_days: 2, channels: [bch({ scheduled_until: inDays(2.5) })] })]), [], "còn 2.5 ngày, ngưỡng 2 thì chưa báo");
  assert.deepEqual(runB([batch({ channels: [bch({ scheduled_until: inDays(-0.5) })] })]).map((x) => [x.type, x.severity]), [["schedule_low", "error"]]);
  assert.deepEqual(runB([batch({ warn_days: 0, channels: [bch({ scheduled_until: inDays(0.2) })] })]), [], "ngưỡng 0 chỉ báo khi đã hết");
});

test("mẻ: cảnh báo nêu rõ tên kênh, tên mẻ, tên máy và còn bao lâu; id ổn định theo mẻ + profile", () => {
  const [x] = runB([batch({ channels: [bch({ scheduled_until: inDays(0.5) })] })]);
  assert.equal(x.channel, "KenhA"); assert.equal(x.machineId, "M1"); assert.equal(x.machineName, "PC1");
  assert.match(x.detail, /Mẻ A/); assert.match(x.detail, /giờ|ngày/);
  assert.equal(x.id, "batch_schedule:7:P1");
  const [y] = runB([batch({ channels: [bch({ scheduled_until: inDays(0.5) })] })]);
  assert.equal(y.id, x.id, "cùng dữ liệu thì cùng id để Telegram không gửi lặp");
});

test("mẻ: nhiều kênh nhiều mẻ cho nhiều cảnh báo riêng; sắp xếp error trước warning", () => {
  const a = runB([batch({ id: 1, channels: [bch({ gpm_profile_id: "P1", name: "K1", scheduled_until: inDays(0.4) }), bch({ gpm_profile_id: "P2", name: "K2", scheduled_until: inDays(-1) })] }),
    batch({ id: 2, name: "Mẻ B", channels: [bch({ gpm_profile_id: "P3", name: "K3", scheduled_until: inDays(0.3) })] })]);
  assert.deepEqual(a.map((x) => x.channel + ":" + x.severity), ["K2:error", "K1:warning", "K3:warning"].sort((p, q) => (p.endsWith("error") ? -1 : q.endsWith("error") ? 1 : 0)));
  assert.equal(new Set(a.map((x) => x.id)).size, 3);
});

test("mẻ: hạn render vòng mới — chưa render lần nào thì im; còn xa im; sắp tới hạn warning; quá hạn error", () => {
  const due = (lastDays, cycle, warn = 1) => runB([batch({ cycle_days: cycle, warn_days: warn, last_render_at: inDays(-lastDays) })]).filter((x) => x.type === "batch_render_due");
  assert.deepEqual(runB([batch({ last_render_at: null })]), []);
  assert.deepEqual(due(5, 19), []);
  assert.deepEqual(due(18.2, 19).map((x) => x.severity), ["warning"], "còn ~0.8 ngày, ngưỡng 1");
  assert.deepEqual(due(20, 19).map((x) => x.severity), ["error"], "quá hạn");
  const [x] = due(20, 19); assert.equal(x.id, "batch_render_due:7"); assert.match(x.title, /render/i); assert.match(x.detail, /Mẻ A/);
});

test("mẻ: dữ liệu rác không làm hỏng và không sinh cảnh báo giả", () => {
  for (const bad of [undefined, null, [], [null], [{}], [batch({ channels: null })], [batch({ channels: [bch({ scheduled_until: "rác" })] })], [batch({ last_render_at: "rác" })]]) {
    assert.deepEqual(runB(bad), []);
  }
  assert.deepEqual(computeAlerts({ machines: [machine()], channels: [], proxies: [], now: NOW }), [], "không truyền batches vẫn chạy như cũ");
});

test("mẻ: máy không còn trong danh sách thì dùng mã máy làm tên, không ném lỗi", () => {
  const [x] = runB([batch({ machine_id: "KHAC", channels: [bch({ scheduled_until: inDays(0.5) })] })]);
  assert.equal(x.machineName, "KHAC");
});
