/* Selector giao diện YouTube Studio mà app VidMaster dùng khi upload (dùng chung cho server và trang admin).
 *
 * Mỗi khóa là một DANH SÁCH selector CSS theo thứ tự ưu tiên: app thử lần lượt, lấy cái đầu tiên đang hiện.
 * Khi YouTube đổi giao diện: thêm selector mới lên ĐẦU danh sách (giữ cái cũ phía sau để dự phòng).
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

  // optional: được để trống (app bỏ qua cách đó và dùng cách khác).
  const FIELDS = [
    { key: "createIcon", group: "Mở hộp thoại upload", label: "Nút Tạo (góc phải Studio)", defaults: ["ytcp-button.ytcpAppHeaderCreateIcon"] },
    { key: "uploadMenuItem", group: "Mở hộp thoại upload", label: "Menu “Tải video lên”", defaults: ["#text-item-0"] },
    { key: "selectFilesButton", group: "Mở hộp thoại upload", label: "Nút chọn file video", defaults: ["#select-files-button"] },
    { key: "videoFileInput", group: "Mở hộp thoại upload", label: "Ô input file ẩn của video", defaults: ['input[type="file"]'] },
    { key: "uploadProgressLabel", group: "Mở hộp thoại upload", label: "Nhãn tiến độ upload (chứa “%”)", defaults: [".progress-label"] },

    { key: "title", group: "Bước Chi tiết", label: "Ô tiêu đề", defaults: ["#title-textarea #child-input #textbox"] },
    { key: "description", group: "Bước Chi tiết", label: "Ô mô tả", defaults: ["#description-textarea #child-input #textbox"] },
    { key: "addThumbnail", group: "Bước Chi tiết", label: "Nút tải hình thu nhỏ lên (mở hộp chọn file)", defaults: ["ytcp-thumbnail-editor #add-photo-icon"] },
    { key: "thumbnailFileInput", group: "Bước Chi tiết", label: "Ô input file ẩn của thumbnail (nạp thẳng, không cần bấm)", defaults: [], optional: true },

    { key: "nextButton", group: "Chuyển bước", label: "Nút Tiếp (Next)", defaults: ["#next-button"] },
    { key: "stepReview", group: "Chuyển bước", label: "Bước “Chế độ hiển thị” trên thanh bước", defaults: ['[test-id="REVIEW"]'] },
    { key: "stepBadgeSelected", group: "Chuyển bước", label: "Bước đang chọn (để ghi log tên bước)", defaults: ['[id^="step-badge-"][selected]', '[id^="step-badge-"][aria-selected="true"]'] },

    { key: "monetizationHost", group: "Bước Kiếm tiền (kênh BKT)", label: "Khối Kiếm tiền", defaults: ["ytcp-video-monetization"] },
    { key: "monetizationTrigger", group: "Bước Kiếm tiền (kênh BKT)", label: "Ô mở hộp chọn Bật/Tắt", defaults: ["ytcp-video-monetization #child-input", "ytcp-video-monetization ytcp-icon-button", "ytcp-video-monetization ytcp-dropdown-trigger", "ytcp-video-monetization #edit-button"] },
    { key: "monetizationOff", group: "Bước Kiếm tiền (kênh BKT)", label: "Lựa chọn “Tắt” trong hộp chọn", defaults: ["ytcp-video-monetization-edit-dialog #radio-off"] },
    { key: "monetizationSave", group: "Bước Kiếm tiền (kênh BKT)", label: "Nút Xong của hộp chọn", defaults: ["ytcp-video-monetization-edit-dialog #save-button"] },
    { key: "monetizationCancel", group: "Bước Kiếm tiền (kênh BKT)", label: "Nút Hủy của hộp chọn", defaults: ["ytcp-video-monetization-edit-dialog #cancel-button"] },

    { key: "scheduleRadio", group: "Lên lịch", label: "Khối “Lên lịch” ở bước Chế độ hiển thị", defaults: ["#second-container-expand-button"] },
    { key: "timePickerInput", group: "Lên lịch", label: "Ô nhập giờ", defaults: [".ytcp-datetime-picker .tp-yt-paper-input input"] },

    { key: "doneButton", group: "Hoàn tất", label: "Nút Xong / Lên lịch", defaults: ["#done-button"] },
    { key: "prechecksWarningPrimary", group: "Hoàn tất", label: "Nút xác nhận hộp cảnh báo kiểm tra (nếu có)", defaults: ["ytcp-prechecks-warning-dialog #primary-action-button"] },
    { key: "stillProcessingClose", group: "Hoàn tất", label: "Nút đóng hộp “video vẫn đang xử lý”", defaults: [".ytcp-uploads-still-processing-dialog #close-button"] },

    { key: "contentMenu", group: "Làm tiếp bản nháp", label: "Menu “Nội dung” bên trái Studio", defaults: ["#menu-item-1"] },
    { key: "draftDialogOpen", group: "Làm tiếp bản nháp", label: "Dấu hiệu hộp thoại bản nháp đã mở", defaults: ["#next-button", "ytcp-uploads-dialog #step-badge-0"] },
  ];

  const BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));
  const KEYS = FIELDS.map((f) => f.key);

  function defaults() {
    const o = {};
    for (const f of FIELDS) o[f.key] = [...f.defaults];
    return o;
  }

  // Một selector hợp lệ về hình thức (server không kiểm được cú pháp CSS; trang admin kiểm thêm bằng trình duyệt).
  function cleanOne(s) {
    if (typeof s !== "string") return null;
    const v = s.trim();
    if (!v || v.length > MAX_LEN || /[\u0000-\u001f]/.test(v)) return null;
    return v;
  }

  /**
   * Kiểm tra cấu hình gửi lên. Trả { ok, value, errors: [{ key, message }] }.
   * Khóa không biết bị bỏ; khóa thiếu thì lấy mặc định.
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

  return { FIELDS, KEYS, BY_KEY, MAX_ITEMS, MAX_LEN, defaults, validate, withDefaults };
});
