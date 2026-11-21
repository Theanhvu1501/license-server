// Cài đặt riêng của từng hành động (Render / Thay thumbnail / Lên lịch) của một mẻ, và kết quả lần chạy gần nhất của mỗi hành động.
// Hàm thuần: làm sạch dữ liệu do app gửi lên trước khi lưu. Mọi giá trị đều không tin cậy.
// KHÔNG lưu tài khoản, khóa API, URL hay mật khẩu: chỉ đường dẫn thư mục/số/giờ/ngày. (Đường dẫn thư mục là thông tin người dùng tự
// đặt cho mẻ của chính họ và hiển thị lại cho họ; vẫn bị loại nếu trông như URL hoặc khóa.)

const ACTION_KINDS = ["render", "thumb", "schedule"];
// Chỉ những thiết lập mà web cần xem. ĐƯỜNG DẪN thư mục (nguồn/nền/đích/ảnh thumbnail) CỐ Ý không có ở đây: chúng chỉ có nghĩa trên máy đó,
// thường chứa tên tài khoản Windows, nên app giữ trên máy và không bao giờ gửi lên server. Khóa lạ (kể cả khóa đường dẫn) bị bỏ.
const FIELDS = {
  render: [],
  thumb: ["numVideos"],
  schedule: ["numDays", "startDate", "postTimes"],
};
const STATUSES = new Set(["success", "failed", "canceled", "running"]);
const MAX = 400;

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
// Giá trị trông như URL, khóa Google, JWT, hoặc chứa user:pass@ thì không lưu
const secretish = (t) => /:\/\//.test(t) || /AIza[0-9A-Za-z_-]{20,}/.test(t) || /^eyJ/.test(t) || /[^\s/\\]+:[^\s/\\]+@/.test(t);

function cleanActionSettings(input) {
  const out = {};
  if (!isObj(input)) return out;
  for (const kind of ACTION_KINDS) {
    const src = input[kind];
    if (!isObj(src)) continue;
    const o = {};
    for (const k of FIELDS[kind]) {
      if (typeof src[k] !== "string") continue;
      const v = src[k].trim().slice(0, MAX);
      if (!v) { o[k] = ""; continue; }
      if (secretish(v)) continue;
      o[k] = v;
    }
    if (Object.keys(o).length) out[kind] = o;
  }
  return out;
}

// Thông điệp kết quả có thể chứa đường dẫn máy, email, proxy kèm mật khẩu: làm sạch như phần còn lại của sự kiện app gửi lên
function scrubMessage(s) {
  return String(s ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/[^\s/@]+@/gi, "$1://***@")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "***@***")
    .replace(/\b[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*([^\\/:*?"<>|\r\n\s]*)/g, "…\\$1")
    .replace(/\s+/g, " ").trim().slice(0, 300);
}

function cleanActionRuns(input) {
  const out = {};
  if (!isObj(input)) return out;
  for (const kind of ACTION_KINDS) {
    const r = input[kind];
    if (!isObj(r) || !STATUSES.has(r.status)) continue;
    const t = Date.parse(r.at);
    const day = parseInt(r.day, 10);
    out[kind] = { status: r.status, message: scrubMessage(r.message), at: Number.isFinite(t) ? new Date(t).toISOString() : null, ...(Number.isFinite(day) && day >= 1 && day <= 365 ? { day } : {}) };
  }
  return out;
}

module.exports = { ACTION_KINDS, cleanActionSettings, cleanActionRuns, scrubMessage };
