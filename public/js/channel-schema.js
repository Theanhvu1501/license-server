/* Định nghĩa cấu hình kênh VidMaster: MỘT nguồn duy nhất cho server (require), trình duyệt (<script>) và test.
 *
 * Thay cho 59 cột của tab ⚙config trong Google Sheet: cùng tên cột, cùng cách hiểu giá trị (để file Excel cũ nhập được
 * nguyên xi), nhưng kiểm tra chặt hơn và báo lỗi theo từng ô.
 *
 * Nguyên tắc bí mật: user/mật khẩu proxy và cột tài khoản (tk) KHÔNG BAO GIỜ được lưu trên server. sanitizeRows() cắt chúng
 * ngay ở máy người dùng trước khi gửi; server cũng cắt lại một lần nữa (phòng thủ), và chỉ lưu "scheme://host:port".
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ChannelSchema = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  // Chuẩn hoá tên cột: bỏ dấu, đ -> d, hạ chữ thường, gộp khoảng trắng (giống app).
  const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d").replace(/Đ/g, "d").trim().toLowerCase().replace(/\s+/g, " ");

  // ---------------------------------------------------------------- kiểu render
  const MODES = [
    { id: "topTransparent", label: "Overlay trong suốt", help: "Overlay phủ full khung, làm mờ theo Độ mờ." },
    { id: "chromaKey", label: "Xóa phông màu", help: "Xóa phông màu (green screen) theo Màu phông rồi ghép overlay xuống đáy." },
    { id: "chromaKeyAuto", label: "Xóa phông tự dò màu", help: "Như Xóa phông màu nhưng tự chọn màu cho từng video từ Bảng màu tự dò." },
    { id: "keepColor", label: "Giữ màu", help: "Chỉ giữ lại các màu trong Màu giữ lại (vd chữ vàng), xóa phần còn lại." },
    { id: "crop", label: "Cắt dải", help: "Cắt một dải overlay rồi ghép; tùy chọn chèn ảnh người sát mép trên dải." },
    { id: "blurFrame", label: "Nền mờ + khung", help: "Nền phủ full khung (tùy chọn làm mờ), video gốc thu nhỏ ở giữa, ảnh khung và hiệu ứng phủ lên." },
    { id: "dualFrame", label: "Khung đôi", help: "Ảnh nền, khung to (video overlay), khung viền tùy chọn, khung nhỏ (video gốc) nổi trên cùng." },
    { id: "composer", label: "Composer (preset)", help: "Dùng preset dựng ở tab Composer trong app. Ghi đè ảnh khung/ảnh người/hiệu ứng theo từng kênh." },
  ];
  const MODE_IDS = MODES.map((m) => m.id);

  // ---------------------------------------------------------------- trường
  // section: core (cột riêng trong DB) | mode (tham số render, lưu JSON). modes: kiểu render dùng tham số này.
  const F = (key, label, type, o = {}) => ({ key, label, type, aliases: [], ...o });
  const FIELDS = [
    F("name", "Tên kênh", "name", { section: "core", aliases: ["tên kênh"], help: "Cũng là tên thư mục của kênh trên máy. Không chứa \\ / : * ? \" < > |" }),
    F("enabled", "Bật", "bool", { section: "core", aliases: ["bật", "kích hoạt"], help: "Tắt thì app bỏ qua kênh này." }),
    F("uploadEnabled", "Upload", "bool", { section: "core", aliases: ["upload", "up youtube", "up yt", "đăng youtube", "đăng yt", "tự động đăng"], help: "Tự upload lên YouTube bằng GPM. Tắt thì chỉ render." }),
    F("videosPerDay", "Video mỗi ngày", "int", { section: "core", min: 0, max: 100, aliases: ["video mỗi ngày", "số video mỗi ngày"] }),
    F("renderMode", "Kiểu render", "enum", { section: "core", options: MODE_IDS, aliases: ["kiểu render", "chế độ render"] }),
    F("videoSource", "Nguồn video", "source", { section: "core", aliases: ["nguồn video", "kiểu nguồn"], help: "Tải về từ kênh nguồn, hoặc dùng video có sẵn trên máy." }),
    F("sourceHandle", "Nguồn kênh chính", "text", { section: "core", max: 100, aliases: ["@handle nguồn", "handle nguồn", "kênh nguồn", "nguồn kênh chính", "nguồn kênh"], placeholder: "@kenh_nguon" }),
    F("channelUrl", "Link kênh", "text", { section: "core", max: 300, aliases: ["link kênh", "url kênh"], placeholder: "https://www.youtube.com/channel/UC..." }),
    F("postTimes", "Giờ đăng", "times", { section: "core", aliases: ["giờ đăng", "lịch đăng", "post times", "giờ post"], help: "Các khung giờ đăng trong ngày (giờ máy)." }),
    F("gpmProfileId", "GPM Profile ID", "gpm", { section: "core", aliases: ["gpm profile id", "gpm", "profile gpm"], help: "Profile GPM đã đăng nhập kênh này." }),
    F("proxy", "Proxy tải", "proxy", { section: "core", aliases: ["proxy tải", "proxy"], help: "Chỉ lưu địa chỉ ip:port để tra hạn proxy. Thường không cần nhập: app tự điền khi bạn chọn GPM Profile. User và mật khẩu proxy nằm trong GPM trên máy, không lưu ở web.", placeholder: "socks5://113.160.1.2:1080" }),
    F("monetized", "Kênh BKT", "bool", { section: "core", aliases: ["kênh bkt", "bkt", "bật kiếm tiền", "đã bật kiếm tiền", "kiếm tiền", "monetized"], help: "Kênh đã bật kiếm tiền: hộp thoại upload có thêm bước." }),
    F("presetName", "Preset", "text", { section: "core", max: 80, aliases: ["preset", "bố cục"], modes: ["composer"], placeholder: "Tên preset trong tab Composer" }),

    F("opacity", "Độ mờ", "num", { section: "mode", modes: ["topTransparent"], min: 0, max: 1, aliases: ["độ mờ"] }),
    F("chromaPalette", "Bảng màu tự dò", "hexlist", { section: "mode", modes: ["chromaKeyAuto"], aliases: ["bảng màu tự dò", "palette"], placeholder: "22BDD6, 2B4052" }),
    F("chromaColor", "Màu phông", "hex", { section: "mode", modes: ["chromaKey", "chromaKeyAuto"], aliases: ["màu phông", "màu chroma"], placeholder: "D4F9D7" }),
    F("chromaSimilarity", "Độ nhạy chroma", "num", { section: "mode", modes: ["chromaKey", "chromaKeyAuto"], min: 0, max: 1, aliases: ["độ nhạy chroma"] }),
    F("keepColors", "Màu giữ lại", "hexlist", { section: "mode", modes: ["keepColor"], aliases: ["màu giữ lại"], placeholder: "FBFF02" }),
    F("keepCrop", "Bật cắt (giữ màu)", "bool", { section: "mode", modes: ["keepColor"], aliases: ["bật cắt (giữ màu)", "cắt (giữ màu)"] }),
    F("keepHeight", "Chiều cao cắt (giữ màu)", "int", { section: "mode", modes: ["keepColor"], min: 0, max: 4000, aliases: ["chiều cao cắt (giữ màu)"] }),
    F("keepYOffset", "Vị trí Y (giữ màu)", "int", { section: "mode", modes: ["keepColor"], min: -4000, max: 4000, aliases: ["vị trí y (giữ màu)"] }),
    F("keepSimilarity", "Độ nhạy giữ màu", "num", { section: "mode", modes: ["keepColor"], min: 0, max: 1, aliases: ["độ nhạy giữ màu"] }),
    F("keepAddDarkLayer", "Lớp nền tối", "bool", { section: "mode", modes: ["keepColor"], aliases: ["lớp nền tối"] }),
    F("cropHeight", "Chiều cao cắt", "int", { section: "mode", modes: ["crop"], min: 0, max: 4000, aliases: ["chiều cao cắt"] }),
    F("cropYOffset", "Vị trí Y cắt", "int", { section: "mode", modes: ["crop"], min: -4000, max: 4000, aliases: ["vị trí y cắt"] }),
    F("personEnabled", "Dùng ảnh người", "bool", { section: "mode", modes: ["crop"], aliases: ["dùng ảnh người", "bật ảnh người"] }),
    F("personPath", "Ảnh người", "path", { section: "mode", modes: ["crop", "composer"], aliases: ["ảnh người", "đường dẫn ảnh người"] }),
    F("personPos", "Vị trí ảnh người", "enum", { section: "mode", modes: ["crop"], options: ["left", "center", "right", "random"], aliases: ["vị trí ảnh người"] }),
    F("personScale", "Phóng ảnh người", "num", { section: "mode", modes: ["crop"], min: 0.05, max: 5, aliases: ["phóng ảnh người", "tỉ lệ ảnh người"] }),
    F("bgBlurEnabled", "Làm mờ nền", "bool", { section: "mode", modes: ["blurFrame"], aliases: ["làm mờ nền", "bật làm mờ nền"] }),
    F("bgBlur", "Độ mờ nền", "num", { section: "mode", modes: ["blurFrame"], min: 0, max: 200, aliases: ["độ mờ nền"] }),
    F("mainScale", "Tỉ lệ video", "num", { section: "mode", modes: ["blurFrame"], min: 0.05, max: 3, aliases: ["tỉ lệ video", "tỷ lệ video"] }),
    F("mainOpacity", "Độ đục video", "num", { section: "mode", modes: ["blurFrame"], min: 0, max: 1, aliases: ["độ đục video"] }),
    F("frameEnabled", "Dùng khung", "bool", { section: "mode", modes: ["blurFrame"], aliases: ["dùng khung", "bật khung"] }),
    F("framePath", "Khung", "path", { section: "mode", modes: ["blurFrame", "composer"], aliases: ["khung", "đường dẫn khung"] }),
    F("frameScale", "Phóng khung", "num", { section: "mode", modes: ["blurFrame"], min: 0.05, max: 5, aliases: ["phóng khung", "hệ số khung"] }),
    F("effectEnabled", "Dùng hiệu ứng", "bool", { section: "mode", modes: ["blurFrame"], aliases: ["dùng hiệu ứng", "bật hiệu ứng"] }),
    F("effectPath", "Hiệu ứng", "path", { section: "mode", modes: ["blurFrame", "composer"], aliases: ["hiệu ứng", "đường dẫn hiệu ứng"] }),
    F("effectOpacity", "Độ mạnh hiệu ứng", "num", { section: "mode", modes: ["blurFrame"], min: 0, max: 1, aliases: ["độ mạnh hiệu ứng"] }),
    F("effectBlend", "Cách ghép hiệu ứng", "enum", { section: "mode", modes: ["blurFrame"], options: ["normal", "screen", "lumakey"], aliases: ["cách ghép hiệu ứng", "blend hiệu ứng"] }),
    F("effectKeyThreshold", "Ngưỡng khử nền tối", "num", { section: "mode", modes: ["blurFrame"], min: 0, max: 1, aliases: ["ngưỡng khử nền tối", "ngưỡng khử nền đen"] }),
    F("dualFrameBgPath", "Ảnh nền khung đôi", "path", { section: "mode", modes: ["dualFrame"], aliases: ["ảnh nền khung đôi", "nền khung đôi"] }),
    F("dualFrameMainX", "Khung to X", "int", { section: "mode", modes: ["dualFrame"], min: -8000, max: 8000, aliases: ["khung to x"] }),
    F("dualFrameMainY", "Khung to Y", "int", { section: "mode", modes: ["dualFrame"], min: -8000, max: 8000, aliases: ["khung to y"] }),
    F("dualFrameMainWidth", "Khung to rộng", "int", { section: "mode", modes: ["dualFrame"], min: 1, max: 8000, aliases: ["khung to rộng", "khung to chiều rộng"] }),
    F("dualFrameMainHeight", "Khung to cao", "int", { section: "mode", modes: ["dualFrame"], min: 1, max: 8000, aliases: ["khung to cao", "khung to chiều cao"] }),
    F("dualFrameMainOpacity", "Độ đục khung to", "num", { section: "mode", modes: ["dualFrame"], min: 0, max: 1, aliases: ["độ đục khung to"] }),
    F("dualFrameSmallX", "Khung nhỏ X", "int", { section: "mode", modes: ["dualFrame"], min: -8000, max: 8000, aliases: ["khung nhỏ x"] }),
    F("dualFrameSmallY", "Khung nhỏ Y", "int", { section: "mode", modes: ["dualFrame"], min: -8000, max: 8000, aliases: ["khung nhỏ y"] }),
    F("dualFrameSmallWidth", "Khung nhỏ rộng", "int", { section: "mode", modes: ["dualFrame"], min: 1, max: 8000, aliases: ["khung nhỏ rộng", "khung nhỏ chiều rộng"] }),
    F("dualFrameSmallHeight", "Khung nhỏ cao", "int", { section: "mode", modes: ["dualFrame"], min: 1, max: 8000, aliases: ["khung nhỏ cao", "khung nhỏ chiều cao"] }),
    F("dualFrameSmallOpacity", "Độ đục khung nhỏ", "num", { section: "mode", modes: ["dualFrame"], min: 0, max: 1, aliases: ["độ đục khung nhỏ"] }),
    F("dualFrameSmallRadius", "Độ bo viền khung nhỏ", "int", { section: "mode", modes: ["dualFrame"], min: 0, max: 2000, aliases: ["độ bo viền khung nhỏ", "bo viền khung nhỏ"] }),
    F("dualFrameFrameEnabled", "Dùng khung viền", "bool", { section: "mode", modes: ["dualFrame"], aliases: ["dùng khung viền", "bật khung viền"] }),
    F("dualFrameFramePath", "Khung viền", "path", { section: "mode", modes: ["dualFrame"], aliases: ["khung viền", "đường dẫn khung viền"] }),
    F("dualFrameFrameScale", "Phóng khung viền", "num", { section: "mode", modes: ["dualFrame"], min: 0.05, max: 5, aliases: ["phóng khung viền", "hệ số khung viền"] }),
  ];
  // AI tối ưu title + thumbnail theo từng kênh. Khóa AI không nằm ở đây và không bao giờ do người dùng nhập.
  // - aiTitle: bật/tắt tính năng
  // - aiTitleRule: rule viết title (để trống = AI tự quyết định)
  // - aiThumbRule: rule vẽ thumbnail (để trống = AI tự quyết định)
  // - aiThumbSamples: mảng URL/base64 hình mẫu thumbnail đã có CTR tốt (tối đa 3)
  FIELDS.push(
    F("aiTitle", "AI tối ưu title + thumbnail", "bool", { section: "mode", modes: MODE_IDS, aliases: ["ai viết title", "ai title", "viết title bằng ai", "ai tối ưu title", "ai tối ưu title + thumbnail"], help: "Bật thì sau khi tải xong, AI đọc title và mô tả cũ để viết title mới chuẩn SEO, thu hút hơn, rồi vẽ lại thumbnail theo cùng phong cách với title mới. Lỗi thì dùng title và thumbnail gốc, upload không bị chặn." }),
    F("aiTitleRule", "Rule viết title", "text", { section: "mode", modes: MODE_IDS, max: 500, aliases: ["rule title", "quy tắc title", "rule viết title"], help: "Mô tả cách viết title bạn muốn AI làm theo. Để trống = AI tự quyết định." }),
    F("aiThumbRule", "Rule vẽ thumbnail", "text", { section: "mode", modes: MODE_IDS, max: 500, aliases: ["rule thumbnail", "quy tắc thumbnail", "rule vẽ thumbnail"], help: "Mô tả phong cách thumbnail bạn muốn AI vẽ theo. Để trống = AI tự quyết định." }),
    F("aiThumbSamples", "Hình mẫu thumbnail", "thumbSamples", { section: "mode", modes: MODE_IDS, max: 3, aliases: ["hình mẫu", "ảnh mẫu", "thumbnail mẫu"], help: "Tải lên tối đa 3 hình thumbnail đã có CTR tốt. AI sẽ vẽ thumbnail mới theo phong cách tương tự." }),
  );
  const BY_KEY = Object.fromEntries(FIELDS.map((f) => [f.key, f]));
  const fieldByKey = (k) => (has(BY_KEY, k) ? BY_KEY[k] : null);
  const CORE_KEYS = FIELDS.filter((f) => f.section === "core" && f.key !== "name").map((f) => f.key);
  const modeFields = (modeId) => FIELDS.filter((f) => f.section === "mode" && f.modes.includes(modeId));

  // Cột của Sheet cũ mà hệ thống mới KHÔNG nhận. Phân loại để báo cho người dùng biết vì sao bị bỏ qua.
  const IGNORED = [
    { kind: "secret", names: ["tk", "tài khoản", "proxy profile", "proxy gpm", "proxy trình duyệt"] },
    { kind: "app", names: ["tạo profile", "tự tạo profile", "auto profile", "tạo channel", "tự tạo channel", "tạo kênh", "auto channel",
      "trạng thái tự động hóa", "trạng thái tự động hoá", "trạng thái auto", "tên hiển thị", "tên kênh hiển thị", "channel title",
      "mô tả kênh", "channel description", "mô tả video", "mô tả video mặc định", "tag", "tags", "thẻ tag", "handle kênh", "handle",
      "link channel", "phiên bản chrome", "chrome version", "version chrome", "bản chrome"] },
    { kind: "stats", names: ["sub", "subs", "người đăng ký", "tổng view", "tổng lượt xem", "số video", "cập nhật lúc"] },
  ];
  const KIND_TEXT = {
    secret: "chứa tài khoản/mật khẩu: chỉ nhập trong app, không lên web",
    app: "tự động hóa tài khoản: làm trực tiếp trong app",
    stats: "số liệu do app tự ghi",
  };

  const ALIAS = new Map(); // norm(tên cột) -> { key } | { ignored: kind }
  for (const f of FIELDS) for (const a of [f.label, ...f.aliases]) { const n = norm(a); if (!ALIAS.has(n)) ALIAS.set(n, { key: f.key }); }
  for (const g of IGNORED) for (const a of g.names) { const n = norm(a); if (!ALIAS.has(n)) ALIAS.set(n, { ignored: g.kind }); }

  const DEFAULTS = Object.freeze({
    enabled: true, uploadEnabled: true, videosPerDay: 0, renderMode: "topTransparent", videoSource: "download",
    sourceHandle: "", channelUrl: "", postTimes: "", gpmProfileId: "", proxy: "", monetized: false, presetName: "",
  });
  const defaultRecord = () => ({ name: "", ...DEFAULTS, params: {} });

  // ---------------------------------------------------------------- phân tích giá trị
  const TRUE_WORDS = new Set(["true", "1", "yes", "y", "co", "x", "on", "bat", "✓", "✔", "☑"]);
  const FALSE_WORDS = new Set(["false", "0", "no", "n", "khong", "off", "tat", "-"]);
  function parseBool(raw) {
    if (typeof raw === "boolean") return raw;
    if (typeof raw === "number") return raw === 1 ? true : raw === 0 ? false : undefined;
    const s = norm(raw);
    if (TRUE_WORDS.has(s)) return true;
    if (FALSE_WORDS.has(s)) return false;
    return undefined;
  }

  function parseNumber(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
    const s = String(raw).trim().replace(/^(-?\d+),(\d+)$/, "$1.$2"); // "0,9" -> "0.9"
    if (!/^-?\d+(\.\d+)?$/.test(s)) return NaN;
    return Number(s);
  }

  function normalizeTime(t) {
    const m = String(t ?? "").trim().match(/^(\d{1,2}):(\d{2})(?:\s*([AaPp][Mm]))?$/);
    if (!m) return null;
    let h = Number(m[1]);
    const min = Number(m[2]);
    if (min > 59) return null;
    if (m[3]) {
      if (h < 1 || h > 12) return null;
      h = (h % 12) + (/p/i.test(m[3]) ? 12 : 0);
    } else if (h > 23) return null;
    return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  }

  // Tách proxy mọi dạng: scheme://user:pass@host:port, scheme://host:port:user:pass (kiểu GPM), host:port, host:port:user:pass.
  // Chỉ trả host/port/scheme; hasAuth cho biết đầu vào có user/mật khẩu (sẽ bị bỏ).
  function splitProxy(raw) {
    let s = String(raw ?? "").trim();
    if (!s || s.length > 400) return null;
    let scheme = "http";
    const m = s.match(/^([a-z][a-z0-9+.-]*):\/\/(.*)$/i);
    if (m) { scheme = m[1].toLowerCase(); s = m[2]; }
    let hasAuth = false, host, port, user = "", pass = "";
    const at = s.lastIndexOf("@");
    if (at >= 0) {
      hasAuth = true;
      const auth = s.slice(0, at), i = auth.indexOf(":");
      const dec = (x) => { try { return decodeURIComponent(x); } catch { return x; } };
      user = dec(i < 0 ? auth : auth.slice(0, i)); pass = i < 0 ? "" : dec(auth.slice(i + 1));
      s = s.slice(at + 1);
    }
    const p = s.split(":");
    if (p.length < 2 || p.length > 4) return null;
    host = p[0]; port = p[1];
    if (p.length > 2) { hasAuth = true; user = p[2] || ""; pass = p.slice(3).join(":"); }
    if (!/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host)) return null;
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
    if (!/^(http|https|socks4|socks5|socks5h)$/.test(scheme)) return null;
    return { scheme, host, port, hasAuth, user, pass, url: `${scheme}://${host}:${port}` };
  }

  const BAD_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/;
  function validateName(raw) {
    const s = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (!s) return { error: "chưa nhập tên" };
    if (s.length > 60) return { error: "tối đa 60 ký tự" };
    if (BAD_NAME_CHARS.test(s)) return { error: "không được chứa \\ / : * ? \" < > |" };
    if (/^[. ]|[. ]$/.test(s)) return { error: "không được bắt đầu hoặc kết thúc bằng dấu chấm/khoảng trắng" };
    if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) return { error: "là tên dành riêng của Windows" };
    return { value: s };
  }

  const isEmpty = (raw) => raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "") || (Array.isArray(raw) && raw.length === 0);

  /** Phân tích MỘT giá trị. Trả { value } (null = đặt về mặc định) hoặc { error }. Có thể kèm { note }. */
  function parseField(fd, raw) {
    if (fd.type === "name") { const r = validateName(raw); return r.error ? { error: r.error } : { value: r.value }; }
    if (isEmpty(raw)) return { value: null };
    switch (fd.type) {
      case "bool": { const b = parseBool(raw); return b === undefined ? { error: `“${String(raw).slice(0, 20)}” không phải bật/tắt (dùng TRUE hoặc FALSE)` } : { value: b }; }
      case "int": case "num": {
        const n = parseNumber(raw);
        if (Number.isNaN(n)) return { error: `“${String(raw).slice(0, 20)}” không phải số` };
        if (fd.type === "int" && !Number.isInteger(n)) return { error: `phải là số nguyên (đang là ${n})` };
        if (n < fd.min || n > fd.max) return { error: `phải từ ${fd.min} đến ${fd.max} (đang là ${n})` };
        return { value: n };
      }
      case "enum": {
        const v = norm(raw);
        const hit = fd.options.find((o) => norm(o) === v);
        return hit ? { value: hit } : { error: `“${String(raw).slice(0, 24)}” không hợp lệ (chọn: ${fd.options.join(", ")})` };
      }
      case "source": {
        const v = norm(raw);
        return { value: ["tai may", "local", "may", "file"].includes(v) ? "local" : "download" };
      }
      case "hex": {
        const v = String(raw).trim().replace(/^#/, "").toUpperCase();
        return /^[0-9A-F]{6}$/.test(v) ? { value: v } : { error: `“${String(raw).slice(0, 12)}” không phải mã màu 6 ký tự (vd D4F9D7)` };
      }
      case "hexlist": {
        const items = (Array.isArray(raw) ? raw : String(raw).split(/[,;\s]+/)).map((x) => String(x).trim().replace(/^#/, "").toUpperCase()).filter(Boolean);
        if (items.length > 30) return { error: "tối đa 30 màu" };
        const bad = items.find((x) => !/^[0-9A-F]{6}$/.test(x));
        if (bad) return { error: `“${bad.slice(0, 12)}” không phải mã màu 6 ký tự` };
        return { value: [...new Set(items)] };
      }
      case "times": {
        const tokens = Array.isArray(raw) ? raw.map(String) : String(raw).split(/[,;]/);
        const out = [], bad = [];
        for (const t of tokens.map((x) => x.trim()).filter(Boolean)) { const n = normalizeTime(t); if (n) out.push(n); else bad.push(t); }
        if (bad.length) return { error: `giờ không đọc được: ${bad.slice(0, 3).join(", ")} (dạng 06:00 hoặc 6:00 PM)` };
        if (out.length > 48) return { error: "tối đa 48 khung giờ" };
        return { value: [...new Set(out)].sort().join(", ") };
      }
      case "gpm": {
        const v = String(raw).trim();
        return /^[A-Za-z0-9-]{6,64}$/.test(v) ? { value: v } : { error: "chỉ gồm chữ, số, dấu gạch ngang (6-64 ký tự)" };
      }
      case "proxy": {
        const p = splitProxy(raw);
        if (!p) return { error: "không đọc được (dạng socks5://host:port)" };
        return p.hasAuth ? { value: p.url, note: "đã bỏ user/mật khẩu proxy, web chỉ lưu địa chỉ" } : { value: p.url };
      }
      case "path": case "text": {
        const v = String(raw).trim();
        if (/[\u0000-\u001f]/.test(v)) return { error: "chứa ký tự không hợp lệ" };
        const max = fd.type === "path" ? 400 : (fd.max || 200);
        if (v.length > max) return { error: `tối đa ${max} ký tự` };
        return { value: v };
      }
      case "thumbSamples": {
        // Mảng URL/base64 hình mẫu thumbnail (tối đa 3). Mỗi phần tử là chuỗi URL hoặc data:image/...;base64,...
        const arr = Array.isArray(raw) ? raw : [];
        const max = fd.max || 3;
        const valid = arr.filter((x) => typeof x === "string" && x.trim()).slice(0, max).map((x) => x.trim());
        // Kiểm tra định dạng: phải là URL hợp lệ hoặc data URI
        for (const v of valid) {
          if (!v.startsWith("data:image/") && !v.startsWith("http://") && !v.startsWith("https://")) {
            return { error: "hình mẫu phải là URL hoặc data:image" };
          }
          if (v.length > 500000) return { error: "hình mẫu quá lớn (tối đa ~375KB mỗi ảnh)" };
        }
        return { value: valid };
      }
      default: return { error: "kiểu trường không hỗ trợ" };
    }
  }

  /** Kiểm tra một đối tượng { khóa: giá trị thô }. Chỉ xét các khóa CÓ MẶT (cập nhật từng phần). */
  function normalizeInput(raw, opts = {}) {
    const value = {}, errors = [], warnings = [];
    const src = raw && typeof raw === "object" ? raw : {};
    for (const fd of FIELDS) {
      if (!has(src, fd.key)) continue;
      const r = parseField(fd, src[fd.key]);
      if (r.error) errors.push({ field: fd.key, message: `${fd.label}: ${r.error}` });
      else { value[fd.key] = r.value; if (r.note) warnings.push({ field: fd.key, message: `${fd.label}: ${r.note}` }); }
    }
    if (opts.requireName && !has(value, "name")) errors.push({ field: "name", message: "Tên kênh: chưa nhập tên" });
    return { value, errors, warnings };
  }

  /** Áp một giá trị đã chuẩn hoá lên bản ghi (null = về mặc định). Không sửa bản ghi gốc. */
  function buildRecord(base, value) {
    const rec = { ...defaultRecord(), ...(base || {}), params: { ...((base && base.params) || {}) } };
    for (const [k, v] of Object.entries(value || {})) {
      const fd = fieldByKey(k);
      if (!fd) continue;
      if (k === "name") rec.name = v;
      else if (fd.section === "core") rec[k] = v === null ? DEFAULTS[k] : v;
      else if (v === null) delete rec.params[k];
      else rec.params[k] = v;
    }
    return rec;
  }

  /** Cảnh báo cấu hình (không chặn lưu): những thứ khiến kênh chạy sai hoặc không chạy. */
  function checkChannel(rec) {
    const w = [];
    if (!rec.enabled) return w;
    if (rec.uploadEnabled) {
      if (!rec.gpmProfileId) w.push({ field: "gpmProfileId", message: "Chưa có GPM Profile ID nên không tự upload được" });
      const times = String(rec.postTimes || "").split(",").map((x) => x.trim()).filter(Boolean);
      if (!times.length) w.push({ field: "postTimes", message: "Chưa có giờ đăng" });
      else if (rec.videosPerDay > times.length) w.push({ field: "postTimes", message: `${rec.videosPerDay} video/ngày nhưng chỉ có ${times.length} giờ đăng` });
    }
    if (!rec.videosPerDay) w.push({ field: "videosPerDay", message: "Video mỗi ngày đang là 0 nên kênh không làm gì" });
    if (rec.renderMode === "composer" && !rec.presetName) w.push({ field: "presetName", message: "Kiểu Composer cần chọn Preset" });
    return w;
  }

  /** Bản ghi -> đối tượng kênh đúng hình dạng mà runner của app đang nhận từ parseConfigRows. */
  function toAppChannel(rec) {
    const p = rec.params || {};
    const cfg = {};
    const AI_KEYS = new Set(["aiTitle", "aiTitleRule", "aiThumbRule", "aiThumbSamples"]);
    for (const fd of FIELDS) if (fd.section === "mode" && fd.key !== "chromaPalette" && !AI_KEYS.has(fd.key) && has(p, fd.key)) cfg[fd.key] = p[fd.key];
    const slotOverrides = {};
    if (p.framePath) slotOverrides.khung = p.framePath;
    if (p.personPath) slotOverrides.anh_nguoi = p.personPath;
    if (p.effectPath) slotOverrides.hieu_ung = p.effectPath;
    const ch = {
      sheetName: rec.name, enabled: !!rec.enabled, uploadEnabled: !!rec.uploadEnabled, videosPerDay: rec.videosPerDay || 0,
      renderMode: rec.renderMode || "topTransparent", cfg, proxy: rec.proxy || "", gpmProfileId: rec.gpmProfileId || "",
      postTimes: rec.postTimes || "", monetized: !!rec.monetized, channelUrl: rec.channelUrl || "", sourceHandle: rec.sourceHandle || "",
      videoSource: rec.videoSource || "download", presetName: rec.presetName || "", slotOverrides,
      aiTitle: p.aiTitle === true,
      aiTitleRule: p.aiTitleRule || "",
      aiThumbRule: p.aiThumbRule || "",
      aiThumbSamples: Array.isArray(p.aiThumbSamples) ? p.aiThumbSamples : [],
    };
    if (Array.isArray(p.chromaPalette) && p.chromaPalette.length) ch.chromaPalette = p.chromaPalette;
    return ch;
  }

  // ---------------------------------------------------------------- đọc bảng (Excel/Sheet)
  const NAME_NORMS = new Set(["tên kênh"].map(norm));
  function findHeaderRow(rows) {
    const lim = Math.min(rows.length, 30);
    for (let i = 0; i < lim; i++) if (Array.isArray(rows[i]) && rows[i].some((c) => NAME_NORMS.has(norm(c)))) return i;
    return -1;
  }

  /** Ánh xạ cột -> trường. Ô tiêu đề bị gộp dọc với dòng nhóm phía trên thì tra thêm dòng trên (nếu khớp tên đã biết). */
  function mapColumns(rows, hIdx) {
    const head = rows[hIdx] || [], above = hIdx > 0 ? rows[hIdx - 1] || [] : [];
    const width = Math.max(head.length, above.length);
    const cols = {}, ignored = [], unknown = [];
    for (let ci = 0; ci < width; ci++) {
      let name = String(head[ci] ?? "").trim(), hit = name ? ALIAS.get(norm(name)) : null;
      if (!name) { const a = String(above[ci] ?? "").trim(); const h2 = a ? ALIAS.get(norm(a)) : null; if (h2) { name = a; hit = h2; } }
      if (!name) continue;
      if (!hit) { unknown.push(name); continue; }
      if (hit.ignored) { ignored.push({ name, kind: hit.ignored, ci }); continue; }
      if (!has(cols, hit.key)) cols[hit.key] = ci;
    }
    return { cols, ignored, unknown };
  }

  const cellStr = (v) => String(v ?? "");

  /** Cắt bí mật khỏi bảng TRƯỚC khi gửi lên server: bỏ cột tài khoản, bỏ user/mật khẩu proxy. Giữ nguyên số dòng. */
  function sanitizeRows(rows, opts = {}) {
    const hIdx = findHeaderRow(rows);
    if (hIdx < 0) return { ok: false, rows: [], firstRowNo: 1, dropped: [], proxyStripped: 0, proxyUnreadable: 0 };
    const map = mapColumns(rows, hIdx);
    const secret = new Set(map.ignored.filter((x) => x.kind === "secret").map((x) => x.ci));
    const dropped = [...new Set(map.ignored.filter((x) => x.kind === "secret").map((x) => x.name))];
    const proxyCol = has(map.cols, "proxy") ? map.cols.proxy : -1;
    const start = Math.max(0, hIdx - 1);
    let stripped = 0, unreadable = 0;
    const auth = new Map(); // chỉ số dòng trong `rows` trả về -> { user, pass }
    const out = [];
    for (let r = start; r < rows.length; r++) {
      const src = Array.isArray(rows[r]) ? rows[r] : [];
      const row = src.map(cellStr);
      for (const ci of secret) if (ci < row.length) row[ci] = "";
      if (proxyCol >= 0 && r > hIdx && row[proxyCol] && row[proxyCol].trim()) {
        const p = splitProxy(row[proxyCol]);
        if (!p) { row[proxyCol] = ""; unreadable++; }
        else {
          if (p.hasAuth && p.user) { stripped++; auth.set(out.length, { user: p.user, pass: p.pass }); }
          row[proxyCol] = p.url; // luôn cắt user/mật khẩu ngay trên máy người dùng, không gửi lên server
        }
      }
      while (row.length && row[row.length - 1].trim() === "") row.pop();
      out.push(row);
    }
    while (out.length && out[out.length - 1].length === 0) out.pop();
    return { ok: true, rows: out, firstRowNo: start + 1, dropped, proxyStripped: stripped, proxyUnreadable: unreadable, auth };
  }

  /** Bảng -> danh sách { rowNo, raw } (chỉ các khóa có cột). firstRowNo = số dòng gốc của rows[0] (để báo lỗi đúng dòng). */
  function rowsToInputs(rows, firstRowNo = 1) {
    const hIdx = findHeaderRow(rows);
    if (hIdx < 0) return { error: "Không thấy cột “Tên kênh” ở đầu bảng. Kiểm tra bạn đã chọn đúng tab (thường là ⚙config)." };
    const map = mapColumns(rows, hIdx);
    const items = [];
    for (let r = hIdx + 1; r < rows.length; r++) {
      const row = Array.isArray(rows[r]) ? rows[r] : [];
      const raw = {};
      for (const [key, ci] of Object.entries(map.cols)) raw[key] = cellStr(row[ci]);
      if (!String(raw.name || "").trim()) continue;
      items.push({ rowNo: firstRowNo + r, raw });
    }
    const labels = Object.keys(map.cols).map((k) => BY_KEY[k].label);
    return {
      header: {
        mapped: labels,
        ignored: map.ignored.map((x) => ({ name: x.name, kind: x.kind, why: KIND_TEXT[x.kind] })),
        unknown: map.unknown,
      },
      items,
    };
  }

  /** Gợi ý tên cho bản nhân bản: LINE_02 -> LINE_03, LINE_04; không có số cuối thì thêm _2, _3. Bỏ qua tên đã có. */
  function nextNames(base, count, taken) {
    const used = new Set([...(taken || [])].map((x) => String(x).toLowerCase()));
    const m = String(base).match(/^(.*?)(\d+)$/);
    const out = [];
    let n = m ? Number(m[2]) : 1;
    const prefix = m ? m[1] : `${base}_`;
    const width = m ? m[2].length : 1;
    let guard = 0;
    while (out.length < count && guard++ < 5000) {
      n++;
      const name = prefix + String(n).padStart(width, "0");
      if (!used.has(name.toLowerCase())) { out.push(name); used.add(name.toLowerCase()); }
    }
    return out;
  }

  return {
    MODES, MODE_IDS, FIELDS, CORE_KEYS, DEFAULTS, KIND_TEXT, norm, has, fieldByKey, modeFields, defaultRecord,
    parseField, normalizeInput, buildRecord, checkChannel, toAppChannel, splitProxy, normalizeTime, validateName,
    findHeaderRow, mapColumns, sanitizeRows, rowsToInputs, nextNames,
  };
});
