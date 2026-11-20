const test = require("node:test");
const assert = require("node:assert/strict");
const E = require("../telegram-engine.js");

const H = 3_600_000;
const T0 = 1_800_000_000_000;
const CFG = { debounceMs: 45_000, cooldownMs: H, hourMs: H };
const S = { minSeverity: "warning", remindHours: 12 };
const alert = (o = {}) => ({ id: "low_videos:M1:k1", severity: "warning", title: "Kênh sắp hết video", detail: "Còn 1.5 ngày", channel: "k1", machineName: "PC1", machineId: "M1", ...o });
const plan = (alerts, states, now, settings = S) => E.plan({ alerts, states, settings, now, cfg: CFG });
// Chạy một lượt: lưu upserts, nếu có gửi thì đánh dấu đã gửi. Trả { states, sent }
function step(states, alerts, now, settings = S) {
  const p = plan(alerts, states, now, settings);
  const map = new Map(states.map((s) => [s.alert_id, s]));
  for (const u of p.upserts) map.set(u.alert_id, u);
  for (const id of p.purge) map.delete(id);
  for (const it of p.toSend) map.set(it.alert.id, E.markSent(p.next.get(it.alert.id), settings, now, CFG));
  return { states: [...map.values()], sent: p.toSend };
}

test("cảnh báo mới: lượt đầu chỉ ghi nhận, CHƯA gửi (debounce); đủ 45s mới gửi", () => {
  let r = step([], [alert()], T0);
  assert.equal(r.sent.length, 0);
  assert.equal(r.states[0].next_send_at, T0 + 45_000);
  r = step(r.states, [alert()], T0 + 30_000); assert.equal(r.sent.length, 0);
  r = step(r.states, [alert()], T0 + 60_000);
  assert.deepEqual(r.sent.map((x) => x.kind), ["new"]);
});

test("báo động giả chớp nhoáng (hết trong vòng debounce) thì không bao giờ gửi", () => {
  let r = step([], [alert()], T0);
  r = step(r.states, [], T0 + 30_000);
  r = step(r.states, [], T0 + 120_000);
  assert.equal(r.sent.length, 0);
  assert.equal(r.states[0].active, 0);
});

test("đã gửi rồi thì KHÔNG gửi lại ở các lượt sau, cho tới khi đến hạn nhắc", () => {
  let r = step([], [alert()], T0); r = step(r.states, [alert()], T0 + 60_000);
  for (let i = 2; i < 30; i++) { const x = step(r.states, [alert()], T0 + 60_000 + i * 60_000); assert.equal(x.sent.length, 0, `lượt ${i}`); r = x; }
  const due = step(r.states, [alert()], T0 + 60_000 + 12 * H);
  assert.deepEqual(due.sent.map((x) => x.kind), ["remind"]);
});

test("remindHours = 0: không bao giờ nhắc lại", () => {
  const st = { minSeverity: "warning", remindHours: 0 };
  let r = step([], [alert()], T0, st); r = step(r.states, [alert()], T0 + 60_000, st);
  assert.equal(r.states[0].next_send_at, null);
  assert.equal(step(r.states, [alert()], T0 + 1000 * H, st).sent.length, 0);
});

test("lọc theo mức: chọn 'chỉ lỗi' thì cảnh báo nhẹ không được gửi, lỗi thì có", () => {
  const st = { minSeverity: "error", remindHours: 12 };
  const w = alert(), e = alert({ id: "upload_error:M1:k1", severity: "error", title: "Upload lỗi" });
  let r = step([], [w, e], T0, st); r = step(r.states, [w, e], T0 + 60_000, st);
  assert.deepEqual(r.sent.map((x) => x.alert.id), ["upload_error:M1:k1"]);
});

test("nâng từ cảnh báo lên lỗi (sắp hết video -> hết video) thì gửi NGAY dù chưa tới hạn nhắc", () => {
  const w = alert(), e = alert({ severity: "error", title: "Kênh hết video" });
  let r = step([], [w], T0); r = step(r.states, [w], T0 + 60_000);
  assert.equal(r.sent.length, 1);
  r = step(r.states, [e], T0 + 120_000);
  assert.deepEqual(r.sent.map((x) => x.kind), ["escalated"]);
  assert.equal(step(r.states, [e], T0 + 180_000).sent.length, 0, "chỉ báo một lần");
});

test("hạ từ lỗi xuống cảnh báo không gửi lại", () => {
  const w = alert(), e = alert({ severity: "error" });
  let r = step([], [e], T0); r = step(r.states, [e], T0 + 60_000);
  assert.equal(step(r.states, [w], T0 + 120_000).sent.length, 0);
});

test("biến mất rồi quay lại trong thời gian cooldown (1 giờ): KHÔNG spam; quá cooldown thì báo lại như mới", () => {
  let r = step([], [alert()], T0); r = step(r.states, [alert()], T0 + 60_000);       // gửi lúc T0+60s
  r = step(r.states, [], T0 + 120_000);                                               // biến mất
  r = step(r.states, [alert()], T0 + 180_000);                                        // quay lại sau 3 phút
  assert.equal(step(r.states, [alert()], T0 + 300_000).sent.length, 0, "đang trong cooldown");
  const late = step(r.states, [alert()], T0 + 60_000 + H + 1000);
  assert.deepEqual(late.sent.map((x) => x.kind), ["new"], "quá cooldown: báo lại, tính là mới");
});

test("cảnh báo chập chờn liên tục không bao giờ gửi quá một tin mỗi cooldown", () => {
  let states = [], sent = 0;
  for (let i = 0; i < 120; i++) { // 2 giờ, mỗi phút bật/tắt xen kẽ
    const r = step(states, i % 2 ? [] : [alert()], T0 + i * 60_000); states = r.states; sent += r.sent.length;
  }
  assert.ok(sent <= 2, `đã gửi ${sent} tin`);
});

test("tắt tiếng: im lặng suốt thời gian tắt, hết hạn mà còn thì gửi lại đúng một lần", () => {
  let r = step([], [alert()], T0); r = step(r.states, [alert()], T0 + 60_000);
  const snoozed = E.applySnooze(r.states[0], alert(), 6, S, T0 + 120_000, CFG);
  assert.equal(snoozed.snoozed_until, T0 + 120_000 + 6 * H);
  let st = [snoozed];
  for (const m of [1, 60, 300]) { const x = step(st, [alert()], T0 + 120_000 + m * 60_000); assert.equal(x.sent.length, 0); st = x.states; }
  const after = step(st, [alert()], T0 + 120_000 + 6 * H + 1000);
  assert.deepEqual(after.sent.map((x) => x.kind), ["remind"]);
  assert.equal(after.states[0].snoozed_until, null);
});

test("tắt tiếng một cảnh báo CHƯA từng gửi: không bao giờ gửi trước khi hết hạn tắt tiếng", () => {
  const s = E.applySnooze(null, alert(), 24, S, T0, CFG);
  assert.equal(step([s], [alert()], T0 + 12 * H).sent.length, 0);
  assert.equal(step([s], [alert()], T0 + 24 * H + 1).sent.length, 1);
});

test("bật lại sau khi tắt tiếng: quay về lịch nhắc cũ, không gửi dồn ngay nếu chưa tới hạn", () => {
  let r = step([], [alert()], T0); r = step(r.states, [alert()], T0 + 60_000);
  const snoozed = E.applySnooze(r.states[0], alert(), 24, S, T0 + 120_000, CFG);
  const back = E.applySnooze(snoozed, alert(), 0, S, T0 + 180_000, CFG);
  assert.equal(back.snoozed_until, null);
  assert.equal(back.next_send_at, T0 + 60_000 + 12 * H, "theo lần gửi cuối + 12 giờ");
  assert.equal(step([back], [alert()], T0 + 240_000).sent.length, 0);
});

test("seed: vừa kết nối thì cảnh báo CŨ được đánh dấu đã biết, không bị dội; cảnh báo MỚI sau đó vẫn báo", () => {
  const old = [alert({ id: "a1" }), alert({ id: "a2", severity: "error" })];
  const seeded = E.seed({ alerts: old, states: [], settings: S, now: T0, cfg: CFG });
  let r = step(seeded, old, T0 + 60_000);
  assert.equal(r.sent.length, 0, "không dội cảnh báo cũ");
  const withNew = [...old, alert({ id: "a3" })];
  r = step(r.states, withNew, T0 + 120_000); r = step(r.states, withNew, T0 + 200_000);
  assert.deepEqual(r.sent.map((x) => x.alert.id), ["a3"]);
});

test("seed giữ nguyên trạng thái tắt tiếng đã đặt", () => {
  let r = step([], [alert()], T0); r = step(r.states, [alert()], T0 + 60_000);
  const sn = E.applySnooze(r.states[0], alert(), 24, S, T0 + 100_000, CFG);
  const s2 = E.seed({ alerts: [alert()], states: [sn], settings: S, now: T0 + 200_000, cfg: CFG });
  assert.equal(s2[0].snoozed_until, sn.snoozed_until);
  assert.equal(s2[0].next_send_at, sn.snoozed_until);
});

test("trạng thái của cảnh báo đã hết được dọn sau 7 ngày, không phình mãi", () => {
  let r = step([], [alert()], T0); r = step(r.states, [alert()], T0 + 60_000); r = step(r.states, [], T0 + 120_000);
  assert.equal(r.states.length, 1);
  r = step(r.states, [], T0 + 120_000 + 6 * 86_400_000); assert.equal(r.states.length, 1);
  r = step(r.states, [], T0 + 120_000 + 8 * 86_400_000); assert.equal(r.states.length, 0);
});

test("chỉ ghi DB khi có thay đổi: lượt không có gì mới thì upserts rỗng", () => {
  let r = step([], [alert()], T0); r = step(r.states, [alert()], T0 + 60_000);
  assert.equal(plan([alert()], r.states, T0 + 120_000).upserts.length, 0);
});

test("trùng id trong cùng một lượt chỉ tính một lần", () => {
  const r = step([], [alert(), alert()], T0);
  assert.equal(r.states.length, 1);
});

// ---------------- nội dung tin ----------------
const item = (o = {}, kind = "new") => ({ alert: alert(o), kind });

test("tin đơn: có biểu tượng, tên kênh + máy, chi tiết; lỗi dùng 🔴, cảnh báo dùng 🟡", () => {
  const { text } = E.formatMessage({ items: [item({ severity: "error", title: "Kênh hết video" })] });
  assert.match(text, /^🔴 Kênh hết video\nKênh: k1 · Máy: PC1\nCòn 1.5 ngày/);
  assert.match(E.formatMessage({ items: [item()] }).text, /^🟡/);
});

test("tin đơn đánh dấu nhắc lại / tăng mức", () => {
  assert.match(E.formatMessage({ items: [item({}, "remind")] }).text, /🔁 Nhắc lại/);
  assert.match(E.formatMessage({ items: [item({}, "escalated")] }).text, /⬆️ Tăng mức/);
});

test("nhiều cảnh báo gộp thành MỘT tin, lỗi xếp trước cảnh báo", () => {
  const items = [item({ id: "a" }), item({ id: "b", severity: "error", title: "Upload lỗi" }), item({ id: "c" }, "remind")];
  const { text, included } = E.formatMessage({ items });
  assert.equal(included.length, 3);
  assert.match(text, /3 cảnh báo \(2 mới, 1 nhắc lại\)/);
  assert.ok(text.indexOf("Upload lỗi") < text.indexOf("Kênh sắp hết video"));
});

test("tin quá dài bị cắt đúng giới hạn 4096, phần chưa gửi được báo rõ và KHÔNG bị đánh dấu đã gửi", () => {
  const items = Array.from({ length: 200 }, (_, i) => item({ id: "x" + i, title: "Cảnh báo số " + i, detail: "d".repeat(140) }));
  const { text, included } = E.formatMessage({ items });
  assert.ok(text.length <= 4096, `độ dài ${text.length}`);
  assert.ok(included.length < 200 && included.length > 5);
  assert.match(text, new RegExp(`và ${200 - included.length} cảnh báo khác`));
});

test("văn bản thuần: tên kênh có HTML/Markdown được giữ nguyên, không có parse_mode nên không thể chèn định dạng", () => {
  const { text } = E.formatMessage({ items: [item({ channel: "<b>x</b> [a](http://evil) *y*", machineName: "<i>m</i>" })] });
  assert.ok(text.includes("<b>x</b> [a](http://evil) *y*"));
});

test("có publicUrl thì thêm liên kết ở cuối", () => {
  assert.match(E.formatMessage({ items: [item()], publicUrl: "https://vm.example.com" }).text, /Xem chi tiết: https:\/\/vm\.example\.com$/);
});

// ---- Cảnh báo của MẺ đi qua engine Telegram bằng đúng dữ liệu computeAlerts sinh ra (không dùng cảnh báo giả)
const { computeAlerts } = require("../alerts.js");
const NOWD = new Date(2026, 5, 15, 12, 0, 0);
const batchAlerts = (leftDays, extra = {}) => computeAlerts({
  machines: [{ machine_id: "M1", note: "PC-Son", status: "active", last_seen_at: NOWD.toISOString(), last_snapshot_at: NOWD.toISOString() }], channels: [], proxies: [], now: NOWD,
  batches: [{ id: 3, machine_id: "M1", name: "Lofi đợt 1", warn_days: 1, cycle_days: 19, last_render_at: null, channels: [{ gpm_profile_id: "P1", name: "LOFI_01", scheduled_until: new Date(NOWD.getTime() + leftDays * 86400000).toISOString() }], ...extra }],
});

test("mẻ: kênh sắp hết lịch được gửi Telegram sau debounce, kèm tên kênh, mẻ và máy; không gửi lặp ở lượt kế", () => {
  const al = batchAlerts(0.5);
  assert.equal(al.length, 1);
  let r = step([], al, T0); assert.equal(r.sent.length, 0, "lượt đầu chỉ ghi nhận");
  r = step(r.states, al, T0 + 60_000); assert.deepEqual(r.sent.map((x) => x.kind), ["new"]);
  const text = E.formatMessage({ items: r.sent }).text;
  assert.match(text, /LOFI_01/); assert.match(text, /PC-Son/); assert.match(text, /Lofi đợt 1/);
  r = step(r.states, al, T0 + 120_000); assert.equal(r.sent.length, 0, "đã gửi rồi thì không gửi lại ngay");
});

test("mẻ: từ 'sắp hết lịch' lên 'đã hết lịch' thì gửi NGAY (escalated) dù đang trong thời gian chờ nhắc lại", () => {
  let r = step([], batchAlerts(0.5), T0); r = step(r.states, batchAlerts(0.5), T0 + 60_000); assert.equal(r.sent.length, 1);
  r = step(r.states, batchAlerts(-0.1), T0 + 2 * H);
  assert.deepEqual(r.sent.map((x) => x.kind), ["escalated"]);
  assert.equal(r.sent[0].alert.severity, "error");
});

test("mẻ: lên lịch mẻ mới (cảnh báo biến mất) rồi hết lại sau cooldown thì được báo lại; chưa quá cooldown thì chưa", () => {
  let r = step([], batchAlerts(0.5), T0); r = step(r.states, batchAlerts(0.5), T0 + 60_000); assert.equal(r.sent.length, 1);
  r = step(r.states, batchAlerts(10), T0 + 10 * 60_000);          // đã lên lịch tiếp: cảnh báo hết
  assert.equal(r.sent.length, 0);
  r = step(r.states, batchAlerts(0.5), T0 + 20 * 60_000); r = step(r.states, batchAlerts(0.5), T0 + 25 * 60_000);
  assert.equal(r.sent.length, 0, "mới 25 phút kể từ lần gửi, chưa hết cooldown 1 giờ");
  r = step(r.states, batchAlerts(10), T0 + 30 * 60_000);
  r = step(r.states, batchAlerts(0.5), T0 + 2 * H); r = step(r.states, batchAlerts(0.5), T0 + 2 * H + 60_000);
  assert.equal(r.sent.length, 1, "quá cooldown thì báo lại");
});

test("mẻ: người chỉ muốn nhận mức 'error' không bị làm phiền bởi cảnh báo 'sắp hết lịch'", () => {
  const only = { minSeverity: "error", remindHours: 12 };
  let r = step([], batchAlerts(0.5), T0, only); r = step(r.states, batchAlerts(0.5), T0 + 60_000, only);
  assert.equal(r.sent.length, 0);
  r = step(r.states, batchAlerts(-1), T0 + 2 * H, only);
  assert.equal(r.sent.length, 1, "hết lịch hẳn (error) thì báo ngay lượt đầu thấy mức error");
  r = step(r.states, batchAlerts(-1), T0 + 2 * H + 60_000, only); assert.equal(r.sent.length, 0, "không gửi lặp");
});
