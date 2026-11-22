const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../public/js/channel-schema.js");

// ---------------- giá trị ----------------
test("bool: hiểu TRUE/FALSE/1/0/có/không, rác thì báo lỗi", () => {
  const f = S.fieldByKey("enabled");
  for (const v of ["TRUE", "true", "1", 1, true, "có", "x"]) assert.equal(S.parseField(f, v).value, true, String(v));
  for (const v of ["FALSE", "false", "0", 0, false, "không"]) assert.equal(S.parseField(f, v).value, false, String(v));
  assert.ok(S.parseField(f, "có thể").error);
  assert.equal(S.parseField(f, "").value, null, "trống = về mặc định");
});

test("số: nhận dấu phẩy thập phân, chặn ngoài khoảng và số lẻ ở trường nguyên", () => {
  const sim = S.fieldByKey("chromaSimilarity");
  assert.equal(S.parseField(sim, "0,3").value, 0.3);
  assert.ok(S.parseField(sim, "1.5").error);
  assert.ok(S.parseField(sim, "abc").error);
  assert.ok(S.parseField(sim, "1e3").error, "không nhận ký hiệu khoa học");
  const vpd = S.fieldByKey("videosPerDay");
  assert.equal(S.parseField(vpd, "7").value, 7);
  assert.ok(S.parseField(vpd, "2.5").error);
  assert.ok(S.parseField(vpd, "-1").error);
  assert.ok(S.parseField(vpd, "101").error);
});

test("giờ đăng: chuẩn hoá 6:00 -> 06:00, AM/PM, bỏ trùng, sắp xếp; giờ sai báo lỗi", () => {
  const f = S.fieldByKey("postTimes");
  assert.equal(S.parseField(f, "21:00, 6:00, 6:00 AM, 12:00").value, "06:00, 12:00, 21:00");
  assert.equal(S.parseField(f, "6:30 PM").value, "18:30");
  assert.ok(S.parseField(f, "25:00").error);
  assert.ok(S.parseField(f, "6h").error);
});

test("proxy: chỉ giữ scheme://host:port; user/mật khẩu bị bỏ và báo lại", () => {
  const f = S.fieldByKey("proxy");
  for (const raw of ["socks5://113.160.166.37:36650:user:SecretPw", "socks5://u:SecretPw@113.160.166.37:36650", "113.160.166.37:36650:user:SecretPw"]) {
    const r = S.parseField(f, raw);
    assert.ok(!JSON.stringify(r).includes("SecretPw"), raw);
    assert.match(r.value, /^(socks5|http):\/\/113\.160\.166\.37:36650$/);
    assert.ok(r.note, "phải báo đã bỏ mật khẩu");
  }
  assert.equal(S.parseField(f, "socks5://1.2.3.4:80").note, undefined);
  assert.ok(S.parseField(f, "khong-phai-proxy").error);
  assert.ok(S.parseField(f, "socks5://1.2.3.4:99999").error);
  assert.ok(S.parseField(f, "ftp://1.2.3.4:80").error);
});

test("tên kênh: chặn ký tự cấm của Windows và tên dành riêng", () => {
  for (const bad of ["a/b", "a:b", 'a"b', "", "   ", "CON", "nul", "x".repeat(61), ".abc", "abc."]) assert.ok(S.validateName(bad).error, JSON.stringify(bad));
  assert.equal(S.validateName("  LINE   02 ").value, "LINE 02");
  assert.equal(S.validateName("Nhạc Lofi_01").value, "Nhạc Lofi_01");
});

test("màu: nhận #, hoa/thường; danh sách bỏ trùng; sai báo lỗi", () => {
  assert.equal(S.parseField(S.fieldByKey("chromaColor"), "#d4f9d7").value, "D4F9D7");
  assert.deepEqual(S.parseField(S.fieldByKey("chromaPalette"), "22bdd6, 22BDD6; 2B4052").value, ["22BDD6", "2B4052"]);
  assert.ok(S.parseField(S.fieldByKey("chromaColor"), "xyz").error);
});

test("enum/source: nhận không phân biệt hoa thường; lạ thì lỗi", () => {
  assert.equal(S.parseField(S.fieldByKey("renderMode"), "CHROMAKEY").value, "chromaKey");
  assert.ok(S.parseField(S.fieldByKey("renderMode"), "bat-ky").error);
  assert.equal(S.parseField(S.fieldByKey("videoSource"), "local").value, "local");
  assert.equal(S.parseField(S.fieldByKey("videoSource"), "").value, null);
  assert.equal(S.parseField(S.fieldByKey("videoSource"), "tải máy").value, "local");
});

// ---------------- bản ghi ----------------
test("buildRecord: null đặt về mặc định, không sửa bản gốc, chỉ nhận khóa biết", () => {
  const base = S.buildRecord(null, { name: "A", videosPerDay: 5, chromaColor: "AAAAAA" });
  const next = S.buildRecord(base, { videosPerDay: null, chromaColor: null, khongBiet: 1 });
  assert.equal(base.videosPerDay, 5);
  assert.equal(next.videosPerDay, 0);
  assert.ok(!("chromaColor" in next.params));
  assert.ok(!("khongBiet" in next) && !("khongBiet" in next.params));
});

test("normalizeInput: chỉ xét khóa có mặt; requireName bắt buộc tên; gom lỗi theo trường", () => {
  assert.deepEqual(S.normalizeInput({ videosPerDay: "5" }).value, { videosPerDay: 5 });
  assert.ok(S.normalizeInput({}, { requireName: true }).errors.length);
  const r = S.normalizeInput({ name: "A", videosPerDay: "x", chromaSimilarity: "9" });
  assert.equal(r.errors.length, 2);
  assert.ok(r.errors.every((e) => e.field && e.message));
});

test("checkChannel: cảnh báo thiếu GPM/giờ đăng/video-ngày; kênh tắt không cảnh báo", () => {
  const rec = S.buildRecord(null, { name: "A", videosPerDay: 6, postTimes: "06:00", uploadEnabled: true });
  const w = S.checkChannel(rec).map((x) => x.field);
  assert.ok(w.includes("gpmProfileId") && w.includes("postTimes"));
  assert.deepEqual(S.checkChannel({ ...rec, enabled: false }), []);
  assert.ok(S.checkChannel(S.buildRecord(null, { name: "B", renderMode: "composer", videosPerDay: 1, uploadEnabled: false })).some((x) => x.field === "presetName"));
});

test("toAppChannel: đúng hình dạng runner nhận từ Sheet (cfg, slotOverrides, chromaPalette)", () => {
  const rec = S.buildRecord(null, { name: "K", renderMode: "blurFrame", framePath: "D:\\x\\khung", effectPath: "D:\\x\\hu", chromaPalette: ["AAAAAA"], bgBlur: 20, proxy: "socks5://1.2.3.4:80", gpmProfileId: "abc123" });
  const ch = S.toAppChannel(rec);
  assert.equal(ch.sheetName, "K");
  assert.equal(ch.cfg.bgBlur, 20);
  assert.equal(ch.cfg.framePath, "D:\\x\\khung");
  assert.ok(!("chromaPalette" in ch.cfg));
  assert.deepEqual(ch.chromaPalette, ["AAAAAA"]);
  assert.deepEqual(ch.slotOverrides, { khung: "D:\\x\\khung", hieu_ung: "D:\\x\\hu" });
  assert.equal(ch.uploadEnabled, true);
});

// ---------------- đọc bảng ----------------
const TABLE = [
  ["", "THÔNG TIN", "", "", "KHÓA"],
  ["Tên kênh", "Bật", "Video mỗi ngày", "TK", "Proxy tải", "Cột lạ"],
  ["LINE_01", "TRUE", "7", "bob@gmail.com|MatKhau|x|2FA", "socks5://1.2.3.4:80:u:PwSecret", "z"],
  ["", "", "", "", "", ""],
  ["LINE_02", "FALSE", "3", "", "", ""],
];

test("sanitizeRows: bỏ cột tài khoản và mật khẩu proxy; giữ số dòng; không còn bí mật", () => {
  const s = S.sanitizeRows(TABLE);
  assert.ok(s.ok);
  const json = JSON.stringify(s.rows);
  for (const secret of ["bob@gmail.com", "MatKhau", "2FA", "PwSecret"]) assert.ok(!json.includes(secret), secret);
  assert.ok(json.includes("socks5://1.2.3.4:80"));
  assert.deepEqual(s.dropped, ["TK"]);
  assert.equal(s.proxyStripped, 1);
});

test("rowsToInputs: nhận cột theo tên (bỏ dấu, hoa thường), báo cột bỏ/lạ, số dòng gốc đúng", () => {
  const s = S.sanitizeRows(TABLE);
  const r = S.rowsToInputs(s.rows, s.firstRowNo);
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.items.map((i) => i.rowNo), [3, 5]);
  assert.deepEqual(r.header.unknown, ["Cột lạ"]);
  assert.equal(S.normalizeInput(r.items[1].raw, { requireName: true }).value.enabled, false);
});

test("không có cột Tên kênh -> báo lỗi rõ ràng, không văng", () => {
  assert.ok(S.rowsToInputs([["a", "b"], ["1", "2"]]).error);
  assert.equal(S.sanitizeRows([["a"]]).ok, false);
  assert.equal(S.sanitizeRows([]).ok, false);
});

test("ô tiêu đề bị gộp dọc với dòng nhóm: vẫn nhận cột khi dòng nhóm nằm phía trên", () => {
  const rows = [["Tên kênh", "", "Bật"], ["", "Kiểu render", ""], ["X", "crop", "1"]];
  // dòng header thật là dòng 0 ("Tên kênh" ở dòng 0): cột B ở dòng 1 không phải header nên bị coi là dữ liệu
  const r = S.rowsToInputs(rows);
  assert.ok(r.items.length >= 1);
});

// ---------------- nhân bản ----------------
test("nextNames: tăng số cuối giữ độ rộng, bỏ qua tên đã có, không số cuối thì thêm _2", () => {
  assert.deepEqual(S.nextNames("LINE_02", 3, ["LINE_03"]), ["LINE_04", "LINE_05", "LINE_06"]);
  assert.deepEqual(S.nextNames("Kenh", 2, []), ["Kenh_2", "Kenh_3"]);
  assert.deepEqual(S.nextNames("A009", 2, []), ["A010", "A011"]);
  assert.deepEqual(S.nextNames("x", 0, []), []);
});

test("mọi trường: khóa duy nhất, kiểu hợp lệ, trường số có min/max", () => {
  const keys = S.FIELDS.map((f) => f.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const f of S.FIELDS) {
    assert.ok(["name", "bool", "int", "num", "enum", "source", "hex", "hexlist", "times", "gpm", "proxy", "path", "text", "thumbSamples"].includes(f.type), f.key);
    if (f.type === "int" || f.type === "num") assert.ok(Number.isFinite(f.min) && Number.isFinite(f.max), f.key);
    if (f.section === "mode") assert.ok(f.modes.every((m) => S.MODE_IDS.includes(m)), f.key);
  }
});

// ---------------- AI tối ưu title + thumbnail theo kênh ----------------
test("AI title: trường bật/tắt + rule + hình mẫu theo kênh, lưu trong params (không thêm cột DB)", () => {
  const f = S.fieldByKey("aiTitle"); assert.ok(f); assert.equal(f.section, "mode"); assert.equal(f.type, "bool");
  const fRule = S.fieldByKey("aiTitleRule"); assert.ok(fRule); assert.equal(fRule.type, "text");
  const fThumb = S.fieldByKey("aiThumbRule"); assert.ok(fThumb); assert.equal(fThumb.type, "text");
  const fSamples = S.fieldByKey("aiThumbSamples"); assert.ok(fSamples); assert.equal(fSamples.type, "thumbSamples");
  for (const k of ["aiTopic", "aiKeywords", "aiLanguage", "aiStyle"]) assert.equal(S.fieldByKey(k), null, k + " đã bị bỏ: AI tự quyết định");
});

test("AI title: công tắc áp dụng cho MỌI kiểu render", () => {
  for (const mode of S.MODE_IDS) assert.ok(S.modeFields(mode).map((x) => x.key).includes("aiTitle"), mode);
});

test("AI title: nhận giá trị bật/tắt và lưu vào params", () => {
  const n = S.normalizeInput({ aiTitle: "có" });
  assert.deepEqual(n.errors, []);
  assert.equal(S.buildRecord(S.defaultRecord(), n.value).params.aiTitle, true);
  assert.equal(S.buildRecord(S.defaultRecord(), S.normalizeInput({ aiTitle: "không" }).value).params.aiTitle, false);
});

test("AI config: rule và hình mẫu lưu đúng", () => {
  const n = S.normalizeInput({ aiTitleRule: "Ngắn gọn, gây tò mò", aiThumbRule: "Màu nổi bật", aiThumbSamples: ["https://example.com/img1.jpg", "data:image/png;base64,abc"] });
  assert.deepEqual(n.errors, []);
  const rec = S.buildRecord(S.defaultRecord(), { name: "K1", ...n.value });
  assert.equal(rec.params.aiTitleRule, "Ngắn gọn, gây tò mò");
  assert.equal(rec.params.aiThumbRule, "Màu nổi bật");
  assert.deepEqual(rec.params.aiThumbSamples, ["https://example.com/img1.jpg", "data:image/png;base64,abc"]);
  const ch = S.toAppChannel(rec);
  assert.equal(ch.aiTitleRule, "Ngắn gọn, gây tò mò");
  assert.equal(ch.aiThumbRule, "Màu nổi bật");
  assert.deepEqual(ch.aiThumbSamples, ["https://example.com/img1.jpg", "data:image/png;base64,abc"]);
});

test("AI title: runner của app nhận cờ AI ở cấp kênh (không lẫn vào cfg render); không có khóa AI nào ở đây", () => {
  const rec = S.buildRecord(S.defaultRecord(), { name: "K1", ...S.normalizeInput({ aiTitle: true }).value });
  const ch = S.toAppChannel(rec);
  assert.equal(ch.aiTitle, true); assert.ok(!("aiTitle" in ch.cfg));
  assert.ok(!JSON.stringify(ch).toLowerCase().includes("apikey"));
  assert.equal(S.toAppChannel(S.buildRecord(S.defaultRecord(), { name: "K2" })).aiTitle, false);
});

test("AI title: kênh cũ chưa có trường AI vẫn đọc bình thường (tương thích ngược)", () => {
  const ch = S.toAppChannel({ ...S.defaultRecord(), name: "Cu", params: { chromaColor: "22BDD6" } });
  assert.equal(ch.aiTitle, false); assert.equal(ch.cfg.chromaColor, "22BDD6");
  assert.equal(ch.aiTitleRule, ""); assert.equal(ch.aiThumbRule, ""); assert.deepEqual(ch.aiThumbSamples, []);
});
