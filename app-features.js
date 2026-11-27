// App Features: 17 Electron app tabs và các quyền tương ứng.
// Module CommonJS, không phụ thuộc vào server.js hay DB.

/**
 * Danh sách 17 tab của app Electron.
 * Mỗi tab có: tab (id tab), key (mã quyền), label (nhãn hiển thị).
 */
const APP_TABS = Object.freeze([
  { tab: "channel-stats", key: "app:channel-stats", label: "App: Thống kê kênh" },
  { tab: "sheet-watch", key: "app:sheet-watch", label: "App: Kênh" },
  { tab: "batches", key: "app:batches", label: "App: Mẻ" },
  { tab: "veo3-image", key: "app:veo3-image", label: "App: Tạo ảnh Veo3" },
  { tab: "trend-research", key: "app:trend-research", label: "App: Nghiên cứu Trend" },
  { tab: "render", key: "app:render", label: "App: Render Video" },
  { tab: "composer", key: "app:composer", label: "App: Bố cục" },
  { tab: "video-snow", key: "app:video-snow", label: "App: Tạo video từ ảnh" },
  { tab: "bg-video", key: "app:bg-video", label: "App: Tạo video nền" },
  { tab: "download", key: "app:download", label: "App: Tải video" },
  { tab: "stock-download", key: "app:stock-download", label: "App: Pexels & Pixabay" },
  { tab: "get-url", key: "app:get-url", label: "App: Lấy URL" },
  { tab: "trim", key: "app:trim", label: "App: Cắt video" },
  { tab: "cut-bg", key: "app:cut-bg", label: "App: Cắt video nền" },
  { tab: "concat", key: "app:concat", label: "App: Ghép video" },
  { tab: "thumb", key: "app:thumb", label: "App: Tạo ảnh thu nhỏ" },
  { tab: "automation", key: "app:automation", label: "App: Tự động hóa" },
]);

/**
 * Các entry để spread vào PERMISSION_CATALOG của server.js.
 * Mỗi entry có: key, label, group: "App Features".
 */
const APP_PERMISSION_ENTRIES = APP_TABS.map(({ key, label }) => ({
  key,
  label,
  group: "App Features",
}));

/**
 * Mảng 17 key quyền app: ["app:channel-stats", "app:sheet-watch", ...]
 */
const APP_PERMISSION_KEYS = APP_TABS.map((t) => t.key);

/**
 * Tập hợp để kiểm tra nhanh key hợp lệ.
 */
const APP_PERMISSION_SET = new Set(APP_PERMISSION_KEYS);

/**
 * Lọc từ mảng permissions những quyền app: hợp lệ.
 * - Chỉ giữ các key bắt đầu bằng "app:" và có trong APP_PERMISSION_KEYS.
 * - Loại trùng, giữ thứ tự đầu tiên xuất hiện.
 * - Đầu vào không phải mảng → trả [].
 * @param {any} permissions
 * @returns {string[]}
 */
function appFeaturesOf(permissions) {
  if (!Array.isArray(permissions)) return [];
  const seen = new Set();
  const result = [];
  for (const p of permissions) {
    if (typeof p !== "string") continue;
    if (!p.startsWith("app:")) continue;
    if (!APP_PERMISSION_SET.has(p)) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    result.push(p);
  }
  return result;
}

/**
 * 16 key (trừ app:trend-research) để cấp cho các role hiện có khi migration.
 */
const APP_DEFAULT_KEYS = APP_PERMISSION_KEYS.filter((k) => k !== "app:trend-research");

/**
 * Migration: cấp 16 key (trừ trend-research) cho mọi role trừ admin.
 * Chạy một lần duy nhất (đánh dấu trong meta).
 *
 * @param {{ dbAll: Function, dbRun: Function, dbGet: Function }} deps
 * @returns {Promise<{ migrated: boolean, rolesGranted: string[] }>}
 */
async function migrateAppFeatures({ dbAll, dbRun, dbGet }) {
  const MIGRATION_ID = "app-features-v1";
  const metaKey = `grant:${MIGRATION_ID}`;

  // Kiểm tra đã chạy chưa
  const done = await dbGet("SELECT key FROM meta WHERE key = ?", [metaKey]);
  if (done) {
    return { migrated: false, rolesGranted: [] };
  }

  // Lấy tất cả role trừ admin
  const roles = await dbAll("SELECT name FROM roles WHERE name != 'admin'");
  const rolesGranted = [];

  for (const role of roles) {
    for (const perm of APP_DEFAULT_KEYS) {
      await dbRun(
        "INSERT OR IGNORE INTO role_permissions (role_name, permission) VALUES (?, ?)",
        [role.name, perm]
      );
    }
    rolesGranted.push(role.name);
  }

  // Đánh dấu đã chạy
  await dbRun("INSERT INTO meta (key, value) VALUES (?, ?)", [metaKey, new Date().toISOString()]);

  return { migrated: true, rolesGranted };
}

module.exports = {
  APP_TABS,
  APP_PERMISSION_ENTRIES,
  APP_PERMISSION_KEYS,
  APP_DEFAULT_KEYS,
  appFeaturesOf,
  migrateAppFeatures,
};
