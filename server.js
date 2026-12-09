require("dotenv").config();
const express = require("express");
const sqlite3 = require("sqlite3").verbose();
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const http = require("http");
const createMonitor = require("./monitor");
const createRealtime = require("./realtime");
const createProviders = require("./providers");
const createTelegram = require("./telegram");
const createAppAuth = require("./app-auth");
const createChannels = require("./channels");
const createUiSelectors = require("./ui-selectors");
const createSteamManage = require("./steammanage");
const { APP_PERMISSION_ENTRIES, APP_DEFAULT_KEYS, migrateAppFeatures } = require("./app-features");
const { parseExpiry, accountState, machineAllowed } = require("./account-expiry");

const app = express();
app.use(cors());
// Các API nhận khối dữ liệu lớn (nhập Excel, danh sách video, ghi trạng thái theo lô) cần giới hạn thân yêu cầu cao hơn mặc định
// 100KB. Chỉ nâng cho đúng các đường dẫn đó VÀ chỉ khi yêu cầu có kèm Bearer token: kẻ chưa đăng nhập vẫn bị giới hạn 100KB
// (việc đăng nhập thật sự được kiểm tra ngay sau đó trong từng route).
const BIG_BODY = /^\/api\/(channel-configs\/(import|\d+\/videos(\/(import|action))?)|app\/(channels\/\d+\/videos|videos\/status|channel-configs(\/\d+)?))$/;
const bigJson = express.json({ limit: "12mb" });
app.use((req, res, next) => (BIG_BODY.test(req.path) && /^Bearer \S+$/.test(req.headers.authorization || "") ? bigJson(req, res, next) : next()));
app.use(express.json());

// ================== CONFIG ==================
const JWT_SECRET = process.env.JWT_SECRET || "vidmaster-secret-key-change-in-production";
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";

// ================== RBAC ==================
// Danh mục quyền cố định trong code (mỗi quyền gắn với một API cụ thể).
// Vai trò và việc vai trò nào có quyền nào được lưu trong DB và chỉnh được trên giao diện.
const PERMISSION_CATALOG = [
  { key: "users:read", label: "Xem danh sách người dùng", group: "Người dùng" },
  { key: "users:create", label: "Tạo người dùng", group: "Người dùng" },
  { key: "users:update", label: "Sửa / khóa người dùng", group: "Người dùng" },
  { key: "users:delete", label: "Xóa người dùng", group: "Người dùng" },

  { key: "machines:read", label: "Xem tất cả máy", group: "Máy & License" },
  { key: "machines:read:own", label: "Xem máy của chính mình", group: "Máy & License" },
  { key: "machines:create", label: "Thêm máy", group: "Máy & License" },
  { key: "machines:update", label: "Sửa máy", group: "Máy & License" },
  { key: "machines:delete", label: "Xóa máy", group: "Máy & License" },
  { key: "machines:assign", label: "Gán máy cho người dùng", group: "Máy & License" },
  { key: "machines:revoke", label: "Thu hồi license", group: "Máy & License" },
  { key: "machines:activate", label: "Kích hoạt lại license", group: "Máy & License" },

  { key: "machines:token", label: "Đặt lại kết nối giám sát của máy", group: "Máy & License" },
  { key: "providers:manage", label: "Quản lý nhà cung cấp proxy dùng chung (API key)", group: "Hệ thống" },
  { key: "providers:own", label: "Tự kết nối nhà cung cấp proxy riêng của tài khoản", group: "Cấu hình kênh" },
  { key: "telegram:manage", label: "Cấu hình bot Telegram dùng chung", group: "Hệ thống" },
  { key: "telegram:own", label: "Tự kết nối bot Telegram riêng của tài khoản", group: "Cấu hình kênh" },
  { key: "youtube:manage", label: "Cấu hình API key YouTube dùng chung", group: "Hệ thống" },
  { key: "youtube:own", label: "Tự đặt API key YouTube riêng của tài khoản", group: "Cấu hình kênh" },
  { key: "telegram:use", label: "Nhận cảnh báo qua Telegram", group: "Giám sát" },

  { key: "monitor:read", label: "Giám sát: xem mọi máy, kênh, cảnh báo", group: "Giám sát" },
  { key: "monitor:read:own", label: "Giám sát: xem máy của chính mình", group: "Giám sát" },

  { key: "channels:read", label: "Cấu hình kênh: xem của mọi người dùng", group: "Cấu hình kênh" },
  { key: "channels:manage", label: "Cấu hình kênh: sửa, nhập file, nhân bản của mọi người dùng", group: "Cấu hình kênh" },
  { key: "channels:read:own", label: "Cấu hình kênh: xem kênh của chính mình", group: "Cấu hình kênh" },
  { key: "channels:manage:own", label: "Cấu hình kênh: sửa, nhập file, nhân bản kênh của chính mình", group: "Cấu hình kênh" },

  { key: "stats:read", label: "Xem thống kê tổng quan", group: "Hệ thống" },
  { key: "roles:read", label: "Xem vai trò & quyền", group: "Hệ thống" },
  { key: "roles:create", label: "Tạo vai trò", group: "Hệ thống" },
  { key: "roles:update", label: "Sửa quyền của vai trò", group: "Hệ thống" },
  { key: "roles:delete", label: "Xóa vai trò", group: "Hệ thống" },

  { key: "steammanage:read", label: "SteamManage: xem danh sách user", group: "SteamManage" },
  { key: "steammanage:manage", label: "SteamManage: tạo/sửa/xóa user", group: "SteamManage" },

  // App Features - Các tab trên app Electron (spread từ app-features.js)
  ...APP_PERMISSION_ENTRIES,
];
const ALL_PERMISSIONS = PERMISSION_CATALOG.map((p) => p.key);
const PERMISSION_KEYS = new Set(ALL_PERMISSIONS);

// Vai trò hệ thống: không xóa được. "admin" luôn có toàn quyền (tính động, không lưu trong DB)
// để không ai tự khóa mình ra khỏi hệ thống. "user" chỉ được seed quyền ở lần tạo đầu tiên.
const SYSTEM_ROLES = [
  { name: "admin", label: "Admin", description: "Toàn quyền hệ thống. Không thể chỉnh quyền.", permissions: [] },
  { name: "user", label: "User", description: "Người dùng thường: xem các máy của mình.", permissions: ["machines:read:own", "monitor:read:own", "telegram:use", "channels:read:own", "channels:manage:own", "youtube:own", "providers:own", "telegram:own", ...APP_DEFAULT_KEYS] },
];

// Quyền mới thêm vào danh mục SAU khi DB đã có vai trò: cấp một lần cho vai trò hệ thống "user".
// Chạy đúng một lần (đánh dấu trong bảng meta) để không ghi đè nếu admin đã chủ động gỡ quyền đó.
const GRANT_ONCE = [
  { id: "monitor-v1", role: "user", permissions: ["monitor:read:own"] },
  { id: "telegram-v1", role: "user", permissions: ["telegram:use"] },
  { id: "channels-v1", role: "user", permissions: ["channels:read:own", "channels:manage:own"] },
  { id: "youtube-own-v1", role: "user", permissions: ["youtube:own"] },
  { id: "providers-own-v1", role: "user", permissions: ["providers:own"] },
  { id: "telegram-own-v1", role: "user", permissions: ["telegram:own"] },
];

// ================== HELPER FUNCTIONS ==================
function hashPassword(password, salt = null) {
  salt = salt || crypto.randomBytes(16).toString("hex");
  const hash = crypto.pbkdf2Sync(password, salt, 1000, 64, "sha512").toString("hex");
  return { salt, hash };
}

function verifyPassword(password, salt, hash) {
  const verify = crypto.pbkdf2Sync(password, salt, 1000, 64, "sha512").toString("hex");
  return verify === hash;
}

function generateJWT(user) {
  const payload = {
    sub: user.id,
    username: user.username,
    role: user.role,
    displayName: user.display_name,
    jti: crypto.randomBytes(8).toString("hex"), // unique ID để blacklist chính xác token này, không ảnh hưởng token khác tạo cùng giây
    // Không nhét permissions vào token: quyền đọc từ DB ở mỗi request nên đổi quyền có hiệu lực ngay
  };
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

function verifyJWT(token) {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return null;
  }
}

// ================== SQLite ==================
const dataDir = path.join(__dirname, "data");
const dbPath = path.join(dataDir, "licenses.db");
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}
const db = new sqlite3.Database(dbPath);

// Promisify db methods
const dbRun = (sql, params = []) => new Promise((resolve, reject) => {
  db.run(sql, params, function(err) {
    if (err) reject(err);
    else resolve(this);
  });
});

const dbGet = (sql, params = []) => new Promise((resolve, reject) => {
  db.get(sql, params, (err, row) => {
    if (err) reject(err);
    else resolve(row);
  });
});

const dbAll = (sql, params = []) => new Promise((resolve, reject) => {
  db.all(sql, params, (err, rows) => {
    if (err) reject(err);
    else resolve(rows);
  });
});

// Initialize database tables (async + tuần tự để seed role xong mới nhận request)
async function initDb() {
  await dbRun(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      role TEXT DEFAULT 'user',
      display_name TEXT,
      email TEXT,
      status TEXT DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS machines (
      machine_id TEXT PRIMARY KEY,
      user_id INTEGER,
      status TEXT DEFAULT 'active',
      note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_check_at DATETIME,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
    )
  `);

  // Số máy tối đa mỗi tài khoản được đăng nhập app (máy tự đăng ký khi đăng nhập, xem app-auth.js) + tên máy do app gửi lên
  for (const [tbl, col, type] of [["users", "max_machines", "INTEGER"], ["users", "expires_at", "TEXT"], ["machines", "hostname", "TEXT"]]) {
    const have = (await dbAll(`SELECT name FROM pragma_table_info('${tbl}')`)).map((r) => r.name);
    if (!have.includes(col)) await dbRun(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${type}`);
  }

  await dbRun(`
    CREATE TABLE IF NOT EXISTS token_blacklist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Vai trò + quyền của vai trò
  await dbRun(`
    CREATE TABLE IF NOT EXISTS roles (
      name TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      description TEXT,
      is_system INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await dbRun(`
    CREATE TABLE IF NOT EXISTS role_permissions (
      role_name TEXT NOT NULL,
      permission TEXT NOT NULL,
      PRIMARY KEY (role_name, permission),
      FOREIGN KEY (role_name) REFERENCES roles(name) ON DELETE CASCADE
    )
  `);
  await dbRun("PRAGMA foreign_keys = ON");
  // WAL + synchronous=NORMAL: mỗi lệnh ghi không còn phải chờ ghi đĩa riêng. Snapshot của app có hàng chục lệnh ghi liên tiếp
  // nên ở chế độ mặc định mất cỡ 1 giây; WAL vẫn an toàn khi tiến trình bị tắt đột ngột (chỉ có thể mất vài giao dịch cuối khi mất điện).
  await dbGet("PRAGMA journal_mode = WAL");
  await dbRun("PRAGMA synchronous = NORMAL");

  // Seed vai trò hệ thống. Chỉ seed quyền khi role MỚI được tạo, để không ghi đè chỉnh sửa của admin.
  for (const r of SYSTEM_ROLES) {
    const ins = await dbRun(
      "INSERT OR IGNORE INTO roles (name, label, description, is_system) VALUES (?, ?, ?, 1)",
      [r.name, r.label, r.description]
    );
    if (ins.changes > 0) {
      for (const p of r.permissions) {
        await dbRun("INSERT OR IGNORE INTO role_permissions (role_name, permission) VALUES (?, ?)", [r.name, p]);
      }
    }
  }

  await dbRun("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
  if (!(await dbGet("SELECT key FROM meta WHERE key = 'migrate:max-machines'"))) {
    await dbRun("UPDATE users SET max_machines = MAX(1, (SELECT COUNT(*) FROM machines WHERE user_id = users.id)) WHERE max_machines IS NULL");
    await dbRun("INSERT INTO meta (key, value) VALUES ('migrate:max-machines', ?)", [new Date().toISOString()]);
  }
  for (const g of GRANT_ONCE) {
    if (await dbGet("SELECT key FROM meta WHERE key = ?", [`grant:${g.id}`])) continue;
    if (await roleExists(g.role)) {
      for (const p of g.permissions) {
        await dbRun("INSERT OR IGNORE INTO role_permissions (role_name, permission) VALUES (?, ?)", [g.role, p]);
      }
    }
    await dbRun("INSERT INTO meta (key, value) VALUES (?, ?)", [`grant:${g.id}`, new Date().toISOString()]);
  }

  // Migration: cấp 16 quyền app (trừ trend-research) cho các role hiện có (trừ admin)
  await migrateAppFeatures({ dbAll, dbRun, dbGet });

  await monitor.initDb();
  await providers.initDb();
  await channels.initDb();
  await uiSelectors.initDb();
  // Dọn khóa YouTube mồ côi (của tài khoản đã bị xóa trước khi có bước dọn này). owner_id = 0 là khóa chung nên giữ lại.
  await dbRun("DELETE FROM yt_keys WHERE owner_id != 0 AND owner_id NOT IN (SELECT id FROM users)");
  await dbRun("DELETE FROM provider_proxies WHERE provider_id IN (SELECT id FROM proxy_providers WHERE owner_id != 0 AND owner_id NOT IN (SELECT id FROM users))");
  await dbRun("DELETE FROM proxy_providers WHERE owner_id != 0 AND owner_id NOT IN (SELECT id FROM users)");
  await telegram.initDb();
  await dbRun("DELETE FROM telegram_bot WHERE owner_id != 0 AND owner_id NOT IN (SELECT id FROM users)");
  // Quyền đã gỡ khỏi danh mục: dọn khỏi DB cho sạch (getRolePermissions vốn đã bỏ qua chúng)
  await dbRun("DELETE FROM role_permissions WHERE permission = 'proxies:update'");

  // Tạo admin mặc định nếu chưa có
  const admin = await dbGet("SELECT id FROM users WHERE username = 'admin'");
  if (!admin) {
    const { salt, hash } = hashPassword(process.env.ADMIN_PASSWORD || "admin123");
    await dbRun(
      "INSERT INTO users (username, password_hash, password_salt, role, display_name) VALUES (?, ?, ?, ?, ?)",
      ["admin", hash, salt, "admin", "Administrator"]
    );
    console.log("✅ Created default admin user (username: admin)");
  }
}

// ================== RBAC HELPERS ==================
// Quyền của một vai trò. "admin" luôn toàn quyền; vai trò không tồn tại thì không có quyền gì.
async function getRolePermissions(roleName) {
  if (roleName === "admin") return [...ALL_PERMISSIONS];
  const rows = await dbAll("SELECT permission FROM role_permissions WHERE role_name = ?", [roleName]);
  // Lọc theo danh mục: quyền cũ đã bị gỡ khỏi code không còn hiệu lực
  return rows.map((r) => r.permission).filter((p) => PERMISSION_KEYS.has(p));
}

async function roleExists(name) {
  return !!(await dbGet("SELECT name FROM roles WHERE name = ?", [name]));
}

// Chặn leo thang đặc quyền: người không phải admin chỉ được trao quyền mà chính họ đang có
function canGrant(reqUser, perms) {
  if (reqUser.role === "admin") return true;
  const mine = new Set(reqUser.permissions);
  return perms.every((p) => mine.has(p));
}

// Số máy tối đa: số nguyên 1..100. Trả null nếu không hợp lệ.
function parseMaxMachines(v) {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
}

// Cleanup expired blacklisted tokens periodically
setInterval(async () => {
  try {
    await dbRun("DELETE FROM token_blacklist WHERE expires_at < datetime('now')");
  } catch (err) {
    console.error("Error cleaning up token blacklist:", err);
  }
}, 60 * 60 * 1000); // Every hour

// ================== AUTHENTICATION MIDDLEWARE ==================
async function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Unauthorized - No token provided" });
  }

  const token = authHeader.replace("Bearer ", "");

  // Check if token is blacklisted
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const blacklisted = await dbGet(
    "SELECT id FROM token_blacklist WHERE token_hash = ?",
    [tokenHash]
  );
  if (blacklisted) {
    return res.status(401).json({ message: "Token has been revoked" });
  }

  // Verify JWT
  const decoded = verifyJWT(token);
  if (!decoded) {
    return res.status(401).json({ message: "Invalid or expired token" });
  }

  // Check if user still exists and is active
  const user = await dbGet(
    "SELECT id, username, role, status, display_name, expires_at FROM users WHERE id = ?",
    [decoded.sub]
  );

  if (!user) {
    return res.status(401).json({ message: "User not found" });
  }

  const state = accountState(user);
  if (state === "disabled") {
    return res.status(401).json({ message: "Account is disabled" });
  }
  if (state === "expired") {
    return res.status(401).json({ message: "Tài khoản đã hết hạn. Liên hệ quản trị viên để gia hạn.", code: "account-expired" });
  }

  // Attach user info and permissions (đọc từ DB mỗi request nên sửa quyền có hiệu lực ngay)
  req.user = {
    id: user.id,
    username: user.username,
    role: user.role,
    displayName: user.display_name,
    permissions: await getRolePermissions(user.role),
  };
  req.token = token;

  next();
}

// ================== RBAC MIDDLEWARE ==================
function requirePermission(...requiredPermissions) {
  return (req, res, next) => {
    const userPermissions = req.user.permissions || [];

    // Check if user has at least one of the required permissions
    const hasPermission = requiredPermissions.some(perm =>
      userPermissions.includes(perm)
    );

    if (!hasPermission) {
      return res.status(403).json({
        message: "Forbidden - Insufficient permissions",
        required: requiredPermissions,
      });
    }

    next();
  };
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        message: "Forbidden - Role not allowed",
        required_roles: roles,
        your_role: req.user.role
      });
    }
    next();
  };
}

// ================== MONITOR (nhận dữ liệu từ app + API giám sát cho web) ==================
// Đăng nhập cho app VidMaster (tài khoản + mật khẩu + mã máy). Phải dựng TRƯỚC monitor vì claim token giám sát cần nó.
const appAuth = createAppAuth({ app, get: dbGet, run: dbRun, all: dbAll, hashPassword, verifyPassword, getRolePermissions, jwtSecret: JWT_SECRET });
const monitor = createMonitor({ app, run: dbRun, get: dbGet, all: dbAll, authenticate, requirePermission, getPermissions: getRolePermissions, verifyAppToken: appAuth.verifyAppToken,
  // telegram được tạo SAU monitor nên gọi trễ: đến lúc có sự kiện thì telegram đã tồn tại
  onChannelDone: (info) => telegram.notifyChannel(info),
  // providers được tạo SAU monitor nên gọi trễ
  onProxiesSaved: (machineId) => providers.applyExpiry(machineId) });
// Tín hiệu "cấu hình kênh đã đổi" tới trình duyệt (/ws/web) và app (qua kết nối giám sát)
const realtime = createRealtime({
  verifyUserToken: async (token) => {
    const decoded = token && verifyJWT(token);
    if (!decoded) return null;
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    if (await dbGet("SELECT id FROM token_blacklist WHERE token_hash = ?", [hash])) return null;
    const u = await dbGet("SELECT id, role, status, expires_at FROM users WHERE id = ?", [decoded.sub]);
    return accountState(u) === "active" ? { id: u.id, role: u.role } : null;
  },
  canReadAll: async (u) => { const p = await getRolePermissions(u.role); return p.includes("channels:read") || p.includes("channels:manage"); },
  notifyMachine: (machineId) => monitor.notifyMachine(machineId),
});
const channels = createChannels({ app, run: dbRun, get: dbGet, all: dbAll, authenticate, verifyAppToken: appAuth.verifyAppToken, isOnline: (id) => monitor.isOnline(id), lookupExpiry: (addr, o) => providers.findExpiry(addr, o), onChanged: (userId, ...machineIds) => realtime.changed(userId, ...machineIds), onProgress: (userId) => realtime.progress(userId) });
const uiSelectors = createUiSelectors({ app, run: dbRun, get: dbGet, all: dbAll, authenticate, verifyAppToken: appAuth.verifyAppToken });
const telegram = createTelegram({ app, run: dbRun, get: dbGet, all: dbAll, authenticate, requirePermission, loadAlertsFor: (id) => monitor.alertsForUser(id), getPermissions: getRolePermissions });
const providers = createProviders({ app, run: dbRun, get: dbGet, all: dbAll, authenticate, requirePermission });
providers.setOnSynced(() => channels.refreshExpiries());

// SteamManage (SQL Server VPS)
const steammanage = createSteamManage({ dbAll, dbGet, dbRun, requireAuth: authenticate, requirePerm: requirePermission });
steammanage.setupRoutes(app);

// ================== STATIC FRONTEND ==================
app.use(express.static(path.join(__dirname, "public")));

// ================== AUTH API ==================
// Login
app.post("/api/auth/login", async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ message: "Username and password required" });
  }

  try {
    const user = await dbGet("SELECT * FROM users WHERE username = ?", [username]);

    if (!user) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    if (user.status !== "active") {
      return res.status(401).json({ message: "Account is disabled" });
    }

    if (!verifyPassword(password, user.password_salt, user.password_hash)) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    // Chỉ nói rõ "hết hạn" SAU khi mật khẩu đúng (không lộ tài khoản nào tồn tại cho kẻ đoán)
    if (accountState(user) === "expired") {
      return res.status(401).json({ message: "Tài khoản đã hết hạn. Liên hệ quản trị viên để gia hạn.", code: "account-expired" });
    }

    // Generate JWT
    const token = generateJWT(user);
    const decoded = verifyJWT(token);

    res.json({
      message: "OK",
      token,
      expiresAt: new Date(decoded.exp * 1000).toISOString(),
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        displayName: user.display_name,
        permissions: await getRolePermissions(user.role),
      }
    });
  } catch (err) {
    console.error("Login error:", err);
    res.status(500).json({ message: "Login failed" });
  }
});

// Logout (blacklist the token)
app.post("/api/auth/logout", authenticate, async (req, res) => {
  try {
    const tokenHash = crypto.createHash("sha256").update(req.token).digest("hex");
    const decoded = verifyJWT(req.token);
    const expiresAt = new Date(decoded.exp * 1000).toISOString();

    await dbRun(
      "INSERT OR IGNORE INTO token_blacklist (token_hash, expires_at) VALUES (?, ?)",
      [tokenHash, expiresAt]
    );

    res.json({ message: "OK" });
  } catch (err) {
    console.error("Logout error:", err);
    res.status(500).json({ message: "Logout failed" });
  }
});

// Get current user info
app.get("/api/auth/me", authenticate, async (req, res) => {
  try {
    // Kèm tên hiển thị của vai trò để menu avatar không phải hiện mã (vd "support")
    const r = await dbGet("SELECT label FROM roles WHERE name = ?", [req.user.role]);
    res.json({ user: { ...req.user, roleLabel: r?.label || req.user.role }, permissions: req.user.permissions });
  } catch (err) {
    console.error("Me error:", err);
    res.status(500).json({ message: "Failed to load profile" });
  }
});

// Change password
app.post("/api/auth/change-password", authenticate, async (req, res) => {
  const { currentPassword, newPassword } = req.body;

  if (!currentPassword || !newPassword) {
    return res.status(400).json({ message: "Current and new password required" });
  }

  if (newPassword.length < 6) {
    return res.status(400).json({ message: "Password must be at least 6 characters" });
  }

  try {
    const user = await dbGet("SELECT * FROM users WHERE id = ?", [req.user.id]);

    if (!verifyPassword(currentPassword, user.password_salt, user.password_hash)) {
      return res.status(401).json({ message: "Current password is incorrect" });
    }

    const { salt, hash } = hashPassword(newPassword);
    await dbRun(
      "UPDATE users SET password_hash = ?, password_salt = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      [hash, salt, req.user.id]
    );

    // Blacklist current token to force re-login
    const tokenHash = crypto.createHash("sha256").update(req.token).digest("hex");
    const decoded = verifyJWT(req.token);
    const expiresAt = new Date(decoded.exp * 1000).toISOString();
    await dbRun(
      "INSERT OR IGNORE INTO token_blacklist (token_hash, expires_at) VALUES (?, ?)",
      [tokenHash, expiresAt]
    );

    res.json({ message: "Password changed successfully. Please login again." });
  } catch (err) {
    console.error("Change password error:", err);
    res.status(500).json({ message: "Failed to change password" });
  }
});

// Refresh token
app.post("/api/auth/refresh", authenticate, async (req, res) => {
  try {
    const user = await dbGet("SELECT * FROM users WHERE id = ?", [req.user.id]);
    if (accountState(user) !== "active") {
      return res.status(401).json({ message: "User not found, disabled or expired" });
    }

    // Generate new token
    const newToken = generateJWT(user);
    const decoded = verifyJWT(newToken);

    res.json({
      token: newToken,
      expiresAt: new Date(decoded.exp * 1000).toISOString(),
    });
  } catch (err) {
    console.error("Refresh token error:", err);
    res.status(500).json({ message: "Failed to refresh token" });
  }
});

// ================== ADMIN: ROLE MANAGEMENT ==================
const ROLE_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

function cleanPermissions(input) {
  if (!Array.isArray(input)) return null;
  return [...new Set(input.map(String))].filter((p) => PERMISSION_KEYS.has(p));
}

// Danh sách vai trò + số người dùng + quyền; kèm danh mục quyền để vẽ form
app.get("/api/admin/roles", authenticate, requirePermission("roles:read", "users:read"), async (req, res) => {
  try {
    const roles = await dbAll(`
      SELECT r.name, r.label, r.description, r.is_system, r.created_at,
             (SELECT COUNT(*) FROM users u WHERE u.role = r.name) AS user_count
      FROM roles r
      ORDER BY r.is_system DESC, r.created_at ASC
    `);
    for (const r of roles) {
      r.permissions = await getRolePermissions(r.name);
      r.locked = r.name === "admin"; // admin luôn toàn quyền, không chỉnh được
    }
    res.json({ roles, catalog: PERMISSION_CATALOG });
  } catch (err) {
    console.error("List roles error:", err);
    res.status(500).json({ message: "Failed to list roles" });
  }
});

app.post("/api/admin/roles", authenticate, requirePermission("roles:create"), async (req, res) => {
  const name = String(req.body.name || "").trim().toLowerCase();
  const label = String(req.body.label || "").trim();
  const description = String(req.body.description || "").trim();
  const permissions = cleanPermissions(req.body.permissions ?? []);

  if (!ROLE_NAME_RE.test(name)) {
    return res.status(400).json({ message: "Tên vai trò (mã) chỉ gồm chữ thường, số, '-' hoặc '_', dài 2-32 ký tự" });
  }
  if (!label) return res.status(400).json({ message: "Vui lòng nhập tên hiển thị của vai trò" });
  if (permissions === null) return res.status(400).json({ message: "permissions phải là mảng" });
  if (!canGrant(req.user, permissions)) {
    return res.status(403).json({ message: "Bạn không thể trao quyền mà chính bạn không có" });
  }

  try {
    if (await roleExists(name)) return res.status(400).json({ message: "Mã vai trò đã tồn tại" });
    await dbRun("INSERT INTO roles (name, label, description, is_system) VALUES (?, ?, ?, 0)", [name, label, description || null]);
    for (const p of permissions) {
      await dbRun("INSERT INTO role_permissions (role_name, permission) VALUES (?, ?)", [name, p]);
    }
    res.json({ message: "OK", name });
  } catch (err) {
    console.error("Create role error:", err);
    res.status(500).json({ message: "Failed to create role" });
  }
});

app.put("/api/admin/roles/:name", authenticate, requirePermission("roles:update"), async (req, res) => {
  const { name } = req.params;
  try {
    const role = await dbGet("SELECT * FROM roles WHERE name = ?", [name]);
    if (!role) return res.status(404).json({ message: "Role not found" });
    if (name === "admin") return res.status(400).json({ message: "Không thể chỉnh quyền của vai trò Admin" });

    const permissions = req.body.permissions === undefined ? null : cleanPermissions(req.body.permissions);
    if (req.body.permissions !== undefined && permissions === null) {
      return res.status(400).json({ message: "permissions phải là mảng" });
    }

    // Chống leo thang: chỉ được thêm quyền mà mình đang có (quyền đã có sẵn trong role thì giữ nguyên)
    if (permissions) {
      const current = new Set(await getRolePermissions(name));
      const added = permissions.filter((p) => !current.has(p));
      if (!canGrant(req.user, added)) {
        return res.status(403).json({ message: "Bạn không thể trao quyền mà chính bạn không có" });
      }
      // Không cho tự cắt quyền quản lý vai trò của chính vai trò mình đang giữ → tự khóa mình
      if (name === req.user.role && !permissions.includes("roles:update")) {
        return res.status(400).json({ message: "Không thể bỏ quyền 'Sửa quyền của vai trò' khỏi vai trò của chính bạn" });
      }
    }

    const label = req.body.label !== undefined ? String(req.body.label).trim() : role.label;
    if (!label) return res.status(400).json({ message: "Tên hiển thị không được để trống" });
    const description = req.body.description !== undefined ? String(req.body.description).trim() : role.description;

    await dbRun("UPDATE roles SET label = ?, description = ? WHERE name = ?", [label, description || null, name]);
    if (permissions) {
      await dbRun("DELETE FROM role_permissions WHERE role_name = ?", [name]);
      for (const p of permissions) {
        await dbRun("INSERT INTO role_permissions (role_name, permission) VALUES (?, ?)", [name, p]);
      }
    }
    res.json({ message: "OK" });
  } catch (err) {
    console.error("Update role error:", err);
    res.status(500).json({ message: "Failed to update role" });
  }
});

app.delete("/api/admin/roles/:name", authenticate, requirePermission("roles:delete"), async (req, res) => {
  const { name } = req.params;
  try {
    const role = await dbGet("SELECT * FROM roles WHERE name = ?", [name]);
    if (!role) return res.status(404).json({ message: "Role not found" });
    if (role.is_system) return res.status(400).json({ message: "Không thể xóa vai trò hệ thống" });

    const used = await dbGet("SELECT COUNT(*) AS c FROM users WHERE role = ?", [name]);
    if (used.c > 0) {
      return res.status(400).json({ message: `Còn ${used.c} người dùng đang dùng vai trò này. Hãy chuyển họ sang vai trò khác trước.` });
    }
    await dbRun("DELETE FROM role_permissions WHERE role_name = ?", [name]);
    await dbRun("DELETE FROM roles WHERE name = ?", [name]);
    res.json({ message: "OK" });
  } catch (err) {
    console.error("Delete role error:", err);
    res.status(500).json({ message: "Failed to delete role" });
  }
});

// Gán vai trò cho người dùng: vai trò phải tồn tại và người gán không được trao nhiều quyền hơn mình có
async function checkAssignableRole(reqUser, roleName) {
  if (!(await roleExists(roleName))) return "Vai trò không tồn tại";
  if (!canGrant(reqUser, await getRolePermissions(roleName))) return "Bạn không thể gán vai trò có quyền cao hơn quyền của bạn";
  return null;
}

// ================== ADMIN: USER MANAGEMENT ==================
// List all users
app.get("/api/admin/users", authenticate, requirePermission("users:read"), async (req, res) => {
  try {
    const users = await dbAll(`
      SELECT u.id, u.username, u.role, u.display_name, u.email, u.status, u.created_at, u.updated_at,
             (SELECT COUNT(*) FROM machines WHERE user_id = u.id) as machine_count,
             COALESCE(u.max_machines, 1) as max_machines, u.expires_at
      FROM users u
      ORDER BY u.created_at DESC
    `);
    res.json(users);
  } catch (err) {
    console.error("List users error:", err);
    res.status(500).json({ message: "Failed to list users" });
  }
});

// Get single user
app.get("/api/admin/users/:id", authenticate, requirePermission("users:read"), async (req, res) => {
  try {
    const user = await dbGet(`
      SELECT u.id, u.username, u.role, u.display_name, u.email, u.status, u.created_at, u.updated_at,
             (SELECT COUNT(*) FROM machines WHERE user_id = u.id) as machine_count,
             COALESCE(u.max_machines, 1) as max_machines, u.expires_at
      FROM users u WHERE u.id = ?
    `, [req.params.id]);

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json(user);
  } catch (err) {
    console.error("Get user error:", err);
    res.status(500).json({ message: "Failed to get user" });
  }
});

// Create user
app.post("/api/admin/users", authenticate, requirePermission("users:create"), async (req, res) => {
  const { username, password, role, displayName, email, maxMachines, expiresAt } = req.body;

  if (!username || !password) {
    return res.status(400).json({ message: "Username and password required" });
  }

  if (password.length < 6) {
    return res.status(400).json({ message: "Password must be at least 6 characters" });
  }

  const maxM = maxMachines === undefined || maxMachines === "" ? 1 : parseMaxMachines(maxMachines);
  if (maxM === null) return res.status(400).json({ message: "Số máy tối đa phải là số nguyên từ 1 đến 100" });
  const exp = parseExpiry(expiresAt);
  if (!exp.ok) return res.status(400).json({ message: exp.error });

  try {
    if (role) {
      const bad = await checkAssignableRole(req.user, role);
      if (bad) return res.status(role && !(await roleExists(role)) ? 400 : 403).json({ message: bad });
    }
    const existing = await dbGet("SELECT id FROM users WHERE username = ?", [username]);
    if (existing) {
      return res.status(400).json({ message: "Username already exists" });
    }

    const { salt, hash } = hashPassword(password);
    const result = await dbRun(
      "INSERT INTO users (username, password_hash, password_salt, role, display_name, email, max_machines, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [username, hash, salt, role || "user", displayName || username, email || null, maxM, (role || "user") === "admin" ? null : exp.value]
    );

    res.json({ message: "OK", userId: result.lastID });
  } catch (err) {
    console.error("Create user error:", err);
    res.status(500).json({ message: "Failed to create user" });
  }
});

// Update user
app.put("/api/admin/users/:id", authenticate, requirePermission("users:update"), async (req, res) => {
  const { id } = req.params;
  const { displayName, email, role, status, password, maxMachines, expiresAt } = req.body;

  try {
    const user = await dbGet("SELECT * FROM users WHERE id = ?", [id]);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Không được sửa (đặc biệt là đặt lại mật khẩu) tài khoản có quyền cao hơn mình → chống chiếm quyền
    if (!canGrant(req.user, await getRolePermissions(user.role))) {
      return res.status(403).json({ message: "Bạn không thể sửa tài khoản có quyền cao hơn quyền của bạn" });
    }

    // Prevent modifying the last admin
    if (user.role === "admin" && role && role !== "admin") {
      const adminCount = await dbGet("SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND status = 'active'");
      if (adminCount.count <= 1) {
        return res.status(400).json({ message: "Cannot remove the last admin" });
      }
    }

    let updateFields = [];
    let params = [];

    if (displayName !== undefined) {
      updateFields.push("display_name = ?");
      params.push(displayName);
    }
    if (email !== undefined) {
      updateFields.push("email = ?");
      params.push(email);
    }
    if (role !== undefined && role !== user.role) {
      const bad = await checkAssignableRole(req.user, role);
      if (bad) return res.status(!(await roleExists(role)) ? 400 : 403).json({ message: bad });
      updateFields.push("role = ?");
      params.push(role);
    }
    if (status !== undefined && ["active", "disabled"].includes(status)) {
      updateFields.push("status = ?");
      params.push(status);
    }
    if (password && password.length >= 6) {
      const { salt, hash } = hashPassword(password);
      updateFields.push("password_hash = ?, password_salt = ?");
      params.push(hash, salt);
    }

    if (maxMachines !== undefined) {
      const mm = parseMaxMachines(maxMachines);
      if (mm === null) return res.status(400).json({ message: "Số máy tối đa phải là số nguyên từ 1 đến 100" });
      updateFields.push("max_machines = ?");
      params.push(mm);
    }

    if (expiresAt !== undefined) {
      const exp = parseExpiry(expiresAt);
      if (!exp.ok) return res.status(400).json({ message: exp.error });
      const finalRole = role !== undefined ? role : user.role;
      // Admin không bao giờ hết hạn: vai trò admin luôn lưu hạn trống
      updateFields.push("expires_at = ?");
      params.push(finalRole === "admin" ? null : exp.value);
    } else if (role === "admin" && user.role !== "admin") {
      updateFields.push("expires_at = ?");
      params.push(null); // được nâng lên admin thì bỏ hạn
    }

    if (updateFields.length === 0) {
      return res.status(400).json({ message: "No valid fields to update" });
    }

    updateFields.push("updated_at = CURRENT_TIMESTAMP");
    params.push(id);

    await dbRun(`UPDATE users SET ${updateFields.join(", ")} WHERE id = ?`, params);

    res.json({ message: "OK" });
  } catch (err) {
    console.error("Update user error:", err);
    res.status(500).json({ message: "Failed to update user" });
  }
});

// Delete user
app.delete("/api/admin/users/:id", authenticate, requirePermission("users:delete"), async (req, res) => {
  const { id } = req.params;

  try {
    const user = await dbGet("SELECT * FROM users WHERE id = ?", [id]);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    if (!canGrant(req.user, await getRolePermissions(user.role))) {
      return res.status(403).json({ message: "Bạn không thể xóa tài khoản có quyền cao hơn quyền của bạn" });
    }

    // Prevent deleting yourself
    if (parseInt(id) === req.user.id) {
      return res.status(400).json({ message: "Cannot delete yourself" });
    }

    // Prevent deleting the last admin
    if (user.role === "admin") {
      const adminCount = await dbGet("SELECT COUNT(*) as count FROM users WHERE role = 'admin'");
      if (adminCount.count <= 1) {
        return res.status(400).json({ message: "Cannot delete the last admin" });
      }
    }

    await dbRun("DELETE FROM users WHERE id = ?", [id]);
    // Khóa YouTube riêng của tài khoản không có khóa ngoại tới users (owner_id 0 là khóa chung): phải xóa tay, không thì khóa còn nằm lại mãi.
    await dbRun("DELETE FROM yt_keys WHERE owner_id = ? AND owner_id != 0", [user.id]);
    // Nhà cung cấp proxy riêng của tài khoản (cùng kho proxy đã đồng bộ và API key mã hóa của họ) cũng không được ở lại.
    await dbRun("DELETE FROM provider_proxies WHERE provider_id IN (SELECT id FROM proxy_providers WHERE owner_id = ? AND owner_id != 0)", [user.id]);
    await dbRun("DELETE FROM proxy_providers WHERE owner_id = ? AND owner_id != 0", [user.id]);
    // Bot Telegram riêng của tài khoản (token mã hóa) và mã liên kết đang chờ cũng không được ở lại. Liên kết của họ tự xóa theo khóa ngoại tới users.
    await dbRun("DELETE FROM telegram_bot WHERE owner_id = ? AND owner_id != 0", [user.id]);
    await dbRun("DELETE FROM telegram_codes WHERE bot_owner_id = ? AND bot_owner_id != 0", [user.id]);
    try { await telegram.reload(user.id); } catch { /* bot đã gỡ: không còn vòng nhận tin */ }

    res.json({ message: "OK" });
  } catch (err) {
    console.error("Delete user error:", err);
    res.status(500).json({ message: "Failed to delete user" });
  }
});

// ================== ADMIN: MACHINE MANAGEMENT ==================
// List all machines (admin sees all)
app.get("/api/admin/machines", authenticate, requirePermission("machines:read"), async (req, res) => {
  try {
    // Liệt kê cột tường minh (không dùng m.*) để không bao giờ lộ agent_token_hash ra web
    const machines = await dbAll(`
      SELECT m.machine_id, m.user_id, m.status, m.note, m.created_at, m.last_check_at,
             m.last_seen_at, m.app_version, m.agent_token_hint, m.hostname,
             u.username as owner_username, u.display_name as owner_name
      FROM machines m
      LEFT JOIN users u ON m.user_id = u.id
      ORDER BY m.created_at DESC
    `);
    res.json(machines.map((m) => ({ ...m, online: monitor.isOnline(m.machine_id), has_token: !!m.agent_token_hint })));
  } catch (err) {
    console.error("List machines error:", err);
    res.status(500).json({ message: "Failed to list machines" });
  }
});

// Add machine
app.post("/api/admin/add-machine", authenticate, requirePermission("machines:create"), async (req, res) => {
  const { machineId, note, userId } = req.body;

  if (!machineId) {
    return res.status(400).json({ message: "machineId required" });
  }

  try {
    if (userId) {
      if (!req.user.permissions.includes("machines:assign")) {
        return res.status(403).json({ message: "Bạn không có quyền gán máy cho người dùng" });
      }
      if (!(await dbGet("SELECT id FROM users WHERE id = ?", [userId]))) {
        return res.status(400).json({ message: "Người dùng không tồn tại" });
      }
    }
    // Không dùng INSERT OR REPLACE: thêm trùng ID sẽ âm thầm reset license đã thu hồi về active
    if (await dbGet("SELECT machine_id FROM machines WHERE machine_id = ?", [machineId])) {
      return res.status(400).json({ message: "Machine ID đã tồn tại" });
    }
    await dbRun(
      "INSERT INTO machines (machine_id, note, user_id) VALUES (?, ?, ?)",
      [machineId, note || null, userId || null]
    );
    res.json({ message: "OK" });
  } catch (err) {
    console.error("Add machine error:", err);
    res.status(500).json({ message: "Failed to add machine" });
  }
});

// Update machine
app.put("/api/admin/update-machine", authenticate, requirePermission("machines:update"), async (req, res) => {
  const { machineId, note, userId } = req.body;

  if (!machineId) {
    return res.status(400).json({ message: "machineId required" });
  }

  try {
    const m = await dbGet("SELECT * FROM machines WHERE machine_id = ?", [machineId]);
    if (!m) return res.status(404).json({ message: "Machine not found" });

    // Chỉ đổi chủ máy khi client gửi userId VÀ giá trị thực sự khác; đổi chủ cần quyền machines:assign
    let owner = m.user_id;
    if (userId !== undefined) {
      const next = userId || null;
      if (String(next ?? "") !== String(m.user_id ?? "")) {
        if (!req.user.permissions.includes("machines:assign")) {
          return res.status(403).json({ message: "Bạn không có quyền gán máy cho người dùng" });
        }
        if (next && !(await dbGet("SELECT id FROM users WHERE id = ?", [next]))) {
          return res.status(400).json({ message: "Người dùng không tồn tại" });
        }
        owner = next;
      }
    }

    await dbRun(
      "UPDATE machines SET note = ?, user_id = ? WHERE machine_id = ?",
      [note !== undefined ? note || null : m.note, owner, machineId]
    );
    res.json({ message: "OK" });
  } catch (err) {
    console.error("Update machine error:", err);
    res.status(500).json({ message: "Failed to update machine" });
  }
});

// Assign machine to user
app.post("/api/admin/assign-machine", authenticate, requirePermission("machines:assign"), async (req, res) => {
  const { machineId, userId } = req.body;

  if (!machineId) {
    return res.status(400).json({ message: "machineId required" });
  }

  try {
    const result = await dbRun(
      "UPDATE machines SET user_id = ? WHERE machine_id = ?",
      [userId || null, machineId]
    );

    if (result.changes === 0) {
      return res.status(404).json({ message: "Machine not found" });
    }

    res.json({ message: "OK" });
  } catch (err) {
    console.error("Assign machine error:", err);
    res.status(500).json({ message: "Failed to assign machine" });
  }
});

// Revoke machine
app.post("/api/admin/revoke", authenticate, requirePermission("machines:revoke"), async (req, res) => {
  const { machineId } = req.body;

  try {
    await dbRun("UPDATE machines SET status = 'revoked' WHERE machine_id = ?", [machineId]);
    monitor.disconnect(machineId, "license revoked");
    res.json({ message: "REVOKED" });
  } catch (err) {
    res.status(500).json({ message: "Failed to revoke" });
  }
});

// Activate machine
app.post("/api/admin/activate", authenticate, requirePermission("machines:activate"), async (req, res) => {
  const { machineId } = req.body;

  try {
    await dbRun("UPDATE machines SET status = 'active' WHERE machine_id = ?", [machineId]);
    res.json({ message: "ACTIVATED" });
  } catch (err) {
    res.status(500).json({ message: "Failed to activate" });
  }
});

// Delete machine
app.delete("/api/admin/delete-machine", authenticate, requirePermission("machines:delete"), async (req, res) => {
  const { machineId } = req.body;

  if (!machineId) {
    return res.status(400).json({ message: "machineId required" });
  }

  try {
    monitor.disconnect(machineId, "machine deleted");
    const result = await dbRun("DELETE FROM machines WHERE machine_id = ?", [machineId]);

    if (result.changes === 0) {
      return res.status(404).json({ message: "Machine not found" });
    }

    res.json({ message: "DELETED" });
  } catch (err) {
    console.error("Delete machine error:", err);
    res.status(500).json({ message: "Failed to delete machine" });
  }
});

// ================== USER: VIEW OWN MACHINES ==================
app.get("/api/user/machines", authenticate, requirePermission("machines:read:own"), async (req, res) => {
  try {
    const machines = await dbAll(
      "SELECT machine_id, status, note, created_at, last_check_at FROM machines WHERE user_id = ? ORDER BY created_at DESC",
      [req.user.id]
    );
    res.json(machines);
  } catch (err) {
    console.error("List user machines error:", err);
    res.status(500).json({ message: "Failed to list machines" });
  }
});

// ================== PUBLIC: CHECK LICENSE ==================
app.post("/api/check-license", (req, res) => {
  const { machineId } = req.body;

  if (!machineId) {
    return res.json({ registered: false });
  }

  db.get("SELECT * FROM machines WHERE machine_id = ?", [machineId], (err, row) => {
    if (err) {
      console.error("DB error:", err);
      return res.json({ registered: false });
    }

    if (!row) {
      return res.json({ registered: false });
    }

    const respond = (owner) => {
      if (!machineAllowed(row, owner)) return res.json({ registered: false });
      db.run(
        "UPDATE machines SET last_check_at = CURRENT_TIMESTAMP WHERE machine_id = ?",
        [machineId]
      );
      return res.json({ registered: true });
    };
    if (row.user_id === null || row.user_id === undefined) return respond(null);
    db.get("SELECT role, status, expires_at FROM users WHERE id = ?", [row.user_id], (e2, owner) => {
      if (e2) { console.error("DB error:", e2); return res.json({ registered: false }); }
      respond(owner || null);
    });
  });
});

// ================== DASHBOARD STATS ==================
app.get("/api/admin/stats", authenticate, requirePermission("stats:read"), async (req, res) => {
  try {
    const totalUsers = await dbGet("SELECT COUNT(*) as count FROM users");
    const activeUsers = await dbGet("SELECT COUNT(*) as count FROM users WHERE status = 'active'");
    const totalMachines = await dbGet("SELECT COUNT(*) as count FROM machines");
    const activeMachines = await dbGet("SELECT COUNT(*) as count FROM machines WHERE status = 'active'");
    const unassignedMachines = await dbGet("SELECT COUNT(*) as count FROM machines WHERE user_id IS NULL");

    res.json({
      totalUsers: totalUsers.count,
      activeUsers: activeUsers.count,
      totalMachines: totalMachines.count,
      activeMachines: activeMachines.count,
      unassignedMachines: unassignedMachines.count
    });
  } catch (err) {
    console.error("Stats error:", err);
    res.status(500).json({ message: "Failed to get stats" });
  }
});

// ================== START ==================
const PORT = process.env.PORT || 3000;
initDb()
  .then(() => {
    const server = http.createServer(app);
    monitor.attach(server);
    realtime.attach(server);
    providers.start();
    telegram.start().catch((e) => console.error("telegram start:", e?.message));
    setInterval(() => monitor.pruneEvents().catch((e) => console.error("prune events:", e)), 6 * 60 * 60 * 1000).unref();
    server.listen(PORT, () => {
      console.log(`🚀 License server running at http://localhost:${PORT}`);
      console.log(`🔐 JWT expires in: ${JWT_EXPIRES_IN}`);
      if (!process.env.JWT_SECRET) console.warn("⚠️  JWT_SECRET chưa đặt trong .env, đang dùng secret mặc định!");
      if (!process.env.ADMIN_PASSWORD) console.warn("⚠️  ADMIN_PASSWORD chưa đặt trong .env, admin mặc định dùng mật khẩu mặc định!");
    });
  })
  .catch((err) => {
    console.error("❌ Không khởi tạo được database:", err);
    process.exit(1);
  });
