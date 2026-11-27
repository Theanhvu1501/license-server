// Hạn sử dụng của TÀI KHOẢN (users.expires_at).
//
// Quy ước:
//  - Hạn là NGÀY dạng "YYYY-MM-DD" (admin chọn ngày), trống/null = không giới hạn.
//  - Tài khoản dùng được TRỌN ngày hạn; hết hạn từ 00:00 ngày kế tiếp theo giờ Việt Nam (UTC+7),
//    nên "hạn 27/12" không bị cắt lúc nửa đêm đầu ngày.
//  - Vai trò admin KHÔNG BAO GIỜ hết hạn (tránh tự khóa mình ra khỏi hệ thống).
//  - Hết hạn không đổi status, không xóa dữ liệu: gia hạn chỉ cần đổi lại ngày.
//  - Dữ liệu hạn bị hỏng (không phải ngày) thì KHÔNG khóa người dùng: coi như không có hạn.
//
// File này thuần (không đụng DB/mạng) để test được.

const VN_OFFSET = "+07:00";
const DAY_MS = 24 * 3600 * 1000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Ép đầu vào của admin thành { ok:true, value:"YYYY-MM-DD"|null } hoặc { ok:false, error }. */
function parseExpiry(input) {
  if (input === undefined || input === null || input === "") return { ok: true, value: null };
  if (typeof input !== "string") return { ok: false, error: "Hạn phải là ngày dạng YYYY-MM-DD" };
  const m = DATE_RE.exec(input);
  if (!m) return { ok: false, error: "Hạn phải là ngày dạng YYYY-MM-DD" };
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  // Date tự "tràn" ngày không có thật (30/2 -> 2/3): so lại để từ chối.
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    return { ok: false, error: "Ngày hết hạn không có thật" };
  }
  return { ok: true, value: input };
}

/** Mốc ms của 23:59:59.999 (giờ VN) ngày hạn; null nếu không có hạn hợp lệ. */
function endOfDayMs(expiresAt) {
  if (typeof expiresAt !== "string" || !parseExpiry(expiresAt).value) return null;
  const t = Date.parse(`${expiresAt}T23:59:59.999${VN_OFFSET}`);
  return Number.isFinite(t) ? t : null;
}

function isExpired(expiresAt, nowMs = Date.now()) {
  const end = endOfDayMs(expiresAt);
  return end !== null && nowMs > end;
}

/** Số ngày còn dùng được, tính cả ngày hạn (đúng ngày hạn = 1). Hết hạn = 0. null = không giới hạn. */
function daysLeft(expiresAt, nowMs = Date.now()) {
  const end = endOfDayMs(expiresAt);
  if (end === null) return null;
  if (nowMs > end) return 0;
  return Math.ceil((end - nowMs) / DAY_MS);
}

/** "missing" | "disabled" | "expired" | "active". Khóa thủ công thắng hết hạn; admin không hết hạn. */
function accountState(user, nowMs = Date.now()) {
  if (!user) return "missing";
  if (user.status !== "active") return "disabled";
  if (user.role !== "admin" && isExpired(user.expires_at, nowMs)) return "expired";
  return "active";
}

/**
 * Máy có được dùng không: máy phải còn hiệu lực VÀ chủ máy (nếu có) phải còn "active" (không khóa, không hết hạn).
 * Máy chưa gán chủ chỉ xét trạng thái máy (hành vi cũ). Có user_id mà không tìm thấy chủ (đã xóa) thì chặn.
 */
function machineAllowed(machine, owner, nowMs = Date.now()) {
  if (!machine || machine.status !== "active") return false;
  if (machine.user_id === null || machine.user_id === undefined) return true;
  return accountState(owner, nowMs) === "active";
}

module.exports = { parseExpiry, endOfDayMs, isExpired, daysLeft, accountState, machineAllowed };
