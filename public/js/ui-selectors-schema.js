/* Selector giao diện YouTube Studio mà app VidMaster dùng (dùng chung cho server và trang admin).
 *
 * Mỗi khóa là một DANH SÁCH selector theo thứ tự ưu tiên: app thử lần lượt, lấy cái đầu tiên khớp (ưu tiên đang hiện).
 * Khi YouTube đổi giao diện: thêm selector mới lên ĐẦU danh sách (giữ cái cũ phía sau để dự phòng).
 *
 * Dạng selector: CSS (mặc định) hoặc XPath với tiền tố "xpath=" (vd xpath=(//a[@id='video-title'])[{n}]).
 * Chỗ trống {tên} được app điền lúc chạy (vd {n} = vị trí video); mỗi khóa ghi rõ các chỗ trống dùng được.
 *
 * section: "upload" = Auto Upload (đăng video sau khi render) | "automation" = Tự động hóa & Mẻ (đổi thumbnail, lên lịch
 * hàng loạt) | "shared" = dùng chung cho cả hai (nút Next, bước Kiếm tiền).
 *
 * DEFAULTS phải khớp với bộ mặc định đóng gói trong app (vid-master/sheet/ui-selectors.js):
 * app không lấy được cấu hình từ server thì vẫn chạy bằng bộ đó.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.UiSelectorsSchema = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MAX_ITEMS = 8;
  const MAX_LEN = 300;

  const SECTIONS = [
    { id: "upload", label: "Auto Upload", hint: "Đăng video tự động sau khi render: nạp file, tiêu đề, thumbnail, lên lịch, bấm Xong, làm tiếp bản nháp." },
    { id: "automation", label: "Tự động hóa / Mẻ", hint: "Menu Tự động hóa và nút Auto đổi Thumbnail / Auto Lên lịch của Mẻ (dùng chung một code): làm hàng loạt trên trang Nội dung." },
    { id: "shared", label: "Dùng chung", hint: "Cả Auto Upload lẫn Tự động hóa / Mẻ đều dùng: nút Next giữa các bước và bước Kiếm tiền của kênh BKT." },
  ];

  // optional: được để trống. vars: chỗ trống app điền lúc chạy.
  const FIELDS = [
    // ───────────── Auto Upload ─────────────
    { section: "upload", key: "createIcon", group: "Mở hộp thoại upload", label: "Nút Tạo (góc phải Studio)", defaults: ["ytcp-button.ytcpAppHeaderCreateIcon"] },
    { section: "upload", key: "uploadMenuItem", group: "Mở hộp thoại upload", label: "Menu “Tải video lên”", defaults: ["#text-item-0"] },
    { section: "upload", key: "selectFilesButton", group: "Mở hộp thoại upload", label: "Nút chọn file video", defaults: ["#select-files-button"] },
    { section: "upload", key: "videoFileInput", group: "Mở hộp thoại upload", label: "Ô input file ẩn của video", defaults: ['input[type="file"]'] },
    { section: "upload", key: "uploadProgressLabel", group: "Mở hộp thoại upload", label: "Nhãn tiến độ upload (chứa “%”)", defaults: [".progress-label"] },

    { section: "upload", key: "title", group: "Bước Chi tiết", label: "Ô tiêu đề", defaults: ["#title-textarea #child-input #textbox"] },
    { section: "upload", key: "description", group: "Bước Chi tiết", label: "Ô mô tả", defaults: ["#description-textarea #child-input #textbox"] },
    { section: "upload", key: "addThumbnail", group: "Bước Chi tiết", label: "Nút tải hình thu nhỏ lên (mở hộp chọn file)", defaults: ["ytcp-thumbnail-editor #add-photo-icon", "#add-photo-icon"] },
    { section: "upload", key: "thumbnailFileInput", group: "Bước Chi tiết", label: "Ô input file ẩn của thumbnail (nạp thẳng, không cần bấm)", defaults: [], optional: true },

    { section: "upload", key: "stepReview", group: "Lên lịch", label: "Bước “Chế độ hiển thị” trên thanh bước", defaults: ['[test-id="REVIEW"]'] },
    { section: "upload", key: "scheduleRadio", group: "Lên lịch", label: "Khối “Lên lịch” ở bước Chế độ hiển thị", defaults: ["#second-container-expand-button"] },
    { section: "upload", key: "timePickerInput", group: "Lên lịch", label: "Ô nhập giờ", defaults: [".ytcp-datetime-picker .tp-yt-paper-input input"] },

    { section: "upload", key: "doneButton", group: "Hoàn tất", label: "Nút Xong / Lên lịch", defaults: ["#done-button"] },
    { section: "upload", key: "prechecksWarningPrimary", group: "Hoàn tất", label: "Nút xác nhận hộp cảnh báo kiểm tra (nếu có)", defaults: ["ytcp-prechecks-warning-dialog #primary-action-button"] },
    { section: "upload", key: "stillProcessingClose", group: "Hoàn tất", label: "Nút đóng hộp “video vẫn đang xử lý”", defaults: [".ytcp-uploads-still-processing-dialog #close-button"] },

    { section: "upload", key: "contentMenu", group: "Làm tiếp bản nháp", label: "Menu “Nội dung” bên trái Studio", defaults: ["#menu-item-1"] },
    { section: "upload", key: "draftDialogOpen", group: "Làm tiếp bản nháp", label: "Dấu hiệu hộp thoại bản nháp đã mở", defaults: ["#next-button", "ytcp-uploads-dialog #step-badge-0"] },

    // ───────────── Tự động hóa / Mẻ ─────────────
    { section: "automation", key: "autoContentMenu", group: "Trang Nội dung & bộ lọc", label: "Menu “Nội dung” bên trái Studio", defaults: ["#menu-item-1"] },
    { section: "automation", key: "autoFilterInput", group: "Trang Nội dung & bộ lọc", label: "Ô Lọc phía trên danh sách video", defaults: ["#text-input"] },
    { section: "automation", key: "autoFilterVisibility", group: "Trang Nội dung & bộ lọc", label: "Mục lọc “Chế độ hiển thị”", defaults: ['tp-yt-paper-item[test-id*="VISIBILITY"]'] },
    { section: "automation", key: "autoFilterScheduled", group: "Trang Nội dung & bộ lọc", label: "Ô tick “Đã lên lịch” (dùng khi đổi thumbnail)", defaults: ["#checkbox-label-4"] },
    { section: "automation", key: "autoFilterDraft", group: "Trang Nội dung & bộ lọc", label: "Ô tick “Bản nháp” (dùng khi lên lịch)", defaults: ["#checkbox-label-2"] },
    { section: "automation", key: "autoFilterApply", group: "Trang Nội dung & bộ lọc", label: "Nút Áp dụng bộ lọc", defaults: ["#apply-button"] },

    { section: "automation", key: "thumbVideoTitle", group: "Auto đổi Thumbnail", label: "Tiêu đề video thứ n trong danh sách", vars: { n: "vị trí video (1, 2, 3…)" }, defaults: ["xpath=(//a[@id='video-title'])[{n}]"] },
    { section: "automation", key: "thumbVideoLink", group: "Auto đổi Thumbnail", label: "Link youtu.be trong trang chỉnh sửa (ghi vào file link)", defaults: ["xpath=//*[@id=\"details\"]//a[@target=\"_blank\" and contains(@href,'https://youtu.be')]"] },
    { section: "automation", key: "thumbFileInput", group: "Auto đổi Thumbnail", label: "Ô input file của thumbnail", defaults: ["xpath=//input[@type='file']"] },
    { section: "automation", key: "thumbImportFromVideo", group: "Auto đổi Thumbnail", label: "Nút “Nhập từ video” (màn hình kết thúc)", defaults: ["#import-from-video-button"] },
    { section: "automation", key: "thumbEndScreenCard", group: "Auto đổi Thumbnail", label: "Mẫu màn hình kết thúc thứ {card}", vars: { card: "mẫu ngẫu nhiên 1–6" }, defaults: ["xpath=//div[@id='cards-row']/div[contains(@class,'card')][{card}]"] },
    { section: "automation", key: "thumbEndScreenSave", group: "Auto đổi Thumbnail", label: "Nút Lưu màn hình kết thúc", defaults: ["#save-button"] },
    { section: "automation", key: "thumbDoneButton", group: "Auto đổi Thumbnail", label: "Nút Xong / Lưu video", defaults: ["#done-button"] },
    { section: "automation", key: "thumbCloseAfterDone", group: "Auto đổi Thumbnail", label: "Nút Đóng hộp thoại sau khi lưu", defaults: ['#close-button[slot="secondary-footer"]'] },

    { section: "automation", key: "schedRows", group: "Auto Lên lịch", label: "Các dòng video nháp (để đếm số video)", defaults: ["xpath=//*[@id=\"row-container\"]/div[3]/div/div"] },
    { section: "automation", key: "schedRowCheckbox", group: "Auto Lên lịch", label: "Ô tick của dòng video thứ {row}", vars: { row: "vị trí dòng video (đi từ cuối lên)" }, defaults: ["xpath=(//*[@id=\"row-container\"]/div[1]/ytcp-checkbox-lit/div)[{row}]"] },
    { section: "automation", key: "schedRowVisibility", group: "Auto Lên lịch", label: "Ô “Chế độ hiển thị” của dòng video thứ {row}", vars: { row: "vị trí dòng video (đi từ cuối lên)" }, defaults: ["xpath=(//*[@id=\"row-container\"]/div[3]/div/div/span)[{row}]"] },
    { section: "automation", key: "schedExpand", group: "Auto Lên lịch", label: "Khối “Lên lịch” của bảng thứ {nth}", vars: { nth: "thứ tự bảng đã mở (1, 2, 3…)" }, defaults: ["xpath=(//*[@id='second-container-expand-button'])[{nth}]"] },
    { section: "automation", key: "schedTimeInput", group: "Auto Lên lịch", label: "Ô nhập giờ", vars: { timeInput: "số của ô giờ (1, 3, 5…)", nth: "thứ tự bảng" }, defaults: ["xpath=//*[@id=\"input-{timeInput}\"]/input"] },
    { section: "automation", key: "schedDateTrigger", group: "Auto Lên lịch", label: "Ô mở lịch chọn ngày của bảng thứ {nth}", vars: { nth: "thứ tự bảng" }, defaults: ["xpath=(//*[@id=\"datepicker-trigger\"]/ytcp-dropdown-trigger)[{nth}]"] },
    { section: "automation", key: "schedDateInput", group: "Auto Lên lịch", label: "Ô nhập ngày", vars: { dateInput: "số của ô ngày (2, 4, 6…)", nth: "thứ tự bảng" }, defaults: ["xpath=//*[@id=\"input-{dateInput}\"]/input"] },
    { section: "automation", key: "schedScheduleButton", group: "Auto Lên lịch", label: "Nút Lên lịch của bảng thứ {nth}", vars: { nth: "thứ tự bảng" }, defaults: ["xpath=(//button[@aria-label=\"Schedule\"])[{nth}]"] },
    { section: "automation", key: "schedBlockingDialog", group: "Auto Lên lịch", label: "Hộp thoại chặn sau khi bấm Lên lịch (để báo lỗi rõ)", defaults: ["ytcp-dialog[opened]", "tp-yt-paper-dialog[opened]"] },

    // ───────────── Dùng chung ─────────────
    { section: "shared", key: "nextButton", group: "Chuyển bước", label: "Nút Tiếp (Next)", defaults: ["#next-button"] },
    { section: "shared", key: "stepBadgeSelected", group: "Chuyển bước", label: "Bước đang chọn (để ghi log tên bước)", defaults: ['[id^="step-badge-"][selected]', '[id^="step-badge-"][aria-selected="true"]'] },

    { section: "shared", key: "monetizationHost", group: "Bước Kiếm tiền (kênh BKT)", label: "Khối Kiếm tiền", defaults: ["ytcp-video-monetization"] },
    { section: "shared", key: "monetizationTrigger", group: "Bước Kiếm tiền (kênh BKT)", label: "Ô mở hộp chọn Bật/Tắt", defaults: ["ytcp-video-monetization #child-input", "ytcp-video-monetization ytcp-icon-button", "ytcp-video-monetization ytcp-dropdown-trigger", "ytcp-video-monetization #edit-button"] },
    { section: "shared", key: "monetizationOff", group: "Bước Kiếm tiền (kênh BKT)", label: "Lựa chọn “Tắt” trong hộp chọn", defaults: ["ytcp-video-monetization-edit-dialog #radio-off"] },
    { section: "shared", key: "monetizationSave", group: "Bước Kiếm tiền (kênh BKT)", label: "Nút Xong của hộp chọn", defaults: ["ytcp-video-monetization-edit-dialog #save-button"] },
    { section: "shared", key: "monetizationCancel", group: "Bước Kiếm tiền (kênh BKT)", label: "Nút Hủy của hộp chọn", defaults: ["ytcp-video-monetization-edit-dialog #cancel-button"] },
  ];

  // Đổi giá trị MẶC ĐỊNH của một khóa sau khi đã lưu cấu hình: server tự áp lên bản đang dùng NẾU khóa đó vẫn đúng
  // mặc định cũ (admin chưa sửa tay). Thêm một dòng mỗi lần đổi mặc định; không xóa dòng cũ.
  const DEFAULT_UPGRADES = [
    { id: "2026-12-09-add-photo-icon-fallback", key: "addThumbnail", from: ["ytcp-thumbnail-editor #add-photo-icon"], to: ["ytcp-thumbnail-editor #add-photo-icon", "#add-photo-icon"] },
  ];

  const BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));
  const KEYS = FIELDS.map((f) => f.key);

  function defaults() {
    const o = {};
    for (const f of FIELDS) o[f.key] = [...f.defaults];
    return o;
  }

  /** XPath hay CSS? (XPath: tiền tố "xpath=", hoặc bắt đầu bằng "//" / "(//"). */
  function isXPath(s) { return /^xpath=/i.test(s) || /^\(?\/\//.test(s); }
  /** Chỗ trống {tên} có trong selector. */
  function placeholders(s) { return [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]); }

  // Một selector hợp lệ về hình thức (server không kiểm được cú pháp; trang admin kiểm thêm bằng trình duyệt).
  function cleanOne(s) {
    if (typeof s !== "string") return null;
    const v = s.trim();
    if (!v || v.length > MAX_LEN || /[\u0000-\u001f]/.test(v)) return null;
    return v;
  }

  /**
   * Kiểm tra cấu hình gửi lên. Trả { ok, value, errors: [{ key, message }] }.
   * Khóa không biết bị bỏ; khóa thiếu thì lấy mặc định. Chỗ trống {x} phải nằm trong danh sách vars của khóa.
   */
  function validate(input) {
    const errors = [];
    const value = defaults();
    if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, value, errors: [{ key: "", message: "Dữ liệu không hợp lệ" }] };
    for (const f of FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(input, f.key)) continue;
      const raw = input[f.key];
      if (!Array.isArray(raw)) { errors.push({ key: f.key, message: `${f.label}: phải là danh sách selector` }); continue; }
      const list = [];
      for (const s of raw) {
        const v = cleanOne(s);
        if (v === null) { errors.push({ key: f.key, message: `${f.label}: có selector rỗng, quá dài (>${MAX_LEN} ký tự) hoặc chứa ký tự lạ` }); break; }
        const badVar = placeholders(v).find((p) => !(f.vars && Object.prototype.hasOwnProperty.call(f.vars, p)));
        if (badVar) { errors.push({ key: f.key, message: `${f.label}: chỗ trống {${badVar}} không dùng được ở đây${f.vars ? ` (chỉ có: ${Object.keys(f.vars).map((x) => `{${x}}`).join(", ")})` : ""}` }); break; }
        if (!list.includes(v)) list.push(v);
      }
      if (list.length > MAX_ITEMS) errors.push({ key: f.key, message: `${f.label}: tối đa ${MAX_ITEMS} selector` });
      if (!list.length && !f.optional) errors.push({ key: f.key, message: `${f.label}: cần ít nhất 1 selector` });
      value[f.key] = list;
    }
    return { ok: errors.length === 0, value, errors };
  }

  /** Bổ sung khóa mới (có trong FIELDS nhưng chưa có trong dữ liệu đã lưu) bằng giá trị mặc định. */
  function withDefaults(saved) {
    const out = defaults();
    if (saved && typeof saved === "object") for (const k of KEYS) if (Array.isArray(saved[k])) out[k] = saved[k].filter((s) => typeof s === "string");
    return out;
  }

  return { SECTIONS, FIELDS, KEYS, BY_KEY, MAX_ITEMS, MAX_LEN, DEFAULT_UPGRADES, defaults, validate, withDefaults, isXPath, placeholders };
});
