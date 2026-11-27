// Đăng nhập cho APP VidMaster: tài khoản + mật khẩu (mã máy do app tự gửi, người dùng không phải nhập).
//
// Chỉ cho vào khi TẤT CẢ đều đúng:
//   1. tài khoản tồn tại và đang hoạt động,
//   2. mật khẩu đúng,
//   3. máy này đã thuộc tài khoản, HOẶC tài khoản còn chỗ trống (số máy tối đa do admin đặt) thì máy được tự đăng ký,
//   4. license của máy còn hiệu lực (active).
//
// Hết chỗ thì từ chối: phải nhờ admin xóa máy cũ (hoặc tăng số máy tối đa) trên web.
//
// Sai tài khoản/mật khẩu trả CÙNG một thông báo chung để kẻ đoán không biết sai ở đâu. Mọi thông báo cụ thể hơn
// (hết chỗ, máy của tài khoản khác, bị khóa, bị thu hồi) chỉ được nói SAU KHI mật khẩu đã đúng.
//
// Token của app là JWT riêng (aud = "vidmaster-app") GẮN CỨNG với machineId và mỗi lần dùng đều kiểm tra lại DB: admin gỡ
// máy, thu hồi license, khóa tài khoản hay đổi mật khẩu thì token ngừng hiệu lực ngay, không phải chờ hết hạn.

const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { appFeaturesOf } = require("./app-features");
const { accountState, daysLeft } = require("./account-expiry");

const APP_AUD = "vidmaster-app";
const APP_TOKEN_TTL = process.env.APP_TOKEN_EXPIRES_IN || "30d";
const GENERIC_FAIL = "Tài khoản hoặc mật khẩu không đúng";
const WINDOW_MS = 15 * 60_000;
const MAX_FAIL_PER_IP = 30;
const MAX_FAIL_PER_ACCOUNT = 8;
const LOCK_MS = 15 * 60_000;
const MACHINE_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");
// Tên máy do app gửi: không tin, bỏ ký tự điều khiển, cắt độ dài (web tự escape khi hiện)
const cleanHostname = (v) => str(v, 200).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

/** Bộ đếm lần sai: chặn dò mật khẩu theo IP và theo tài khoản (kể cả tài khoản không tồn tại, để không lộ ai tồn tại). */
function createLimiter({ now = () => Date.now(), maxIp = MAX_FAIL_PER_IP, maxAccount = MAX_FAIL_PER_ACCOUNT, windowMs = WINDOW_MS, lockMs = LOCK_MS } = {}) {
  const ip = new Map(), acct = new Map();
  const prune = (m) => { if (m.size > 20_000) m.clear(); };
  const fresh = (arr, t) => arr.filter((x) => t - x < windowMs);
  return {
    // Trả số giây phải chờ (>0) nếu đang bị khóa, 0 nếu được phép thử.
    blockedFor(ipKey, acctKey) {
      const t = now();
      for (const [m, k, max] of [[ip, ipKey, maxIp], [acct, acctKey, maxAccount]]) {
        const hits = fresh(m.get(k) || [], t);
        if (hits.length >= max) {
          const wait = lockMs - (t - hits[hits.length - 1]);
          if (wait > 0) return Math.ceil(wait / 1000);
        }
      }
      return 0;
    },
    fail(ipKey, acctKey) {
      const t = now();
      for (const [m, k] of [[ip, ipKey], [acct, acctKey]]) { m.set(k, [...fresh(m.get(k) || [], t), t]); prune(m); }
    },
    // Đăng nhập đúng thì xóa bộ đếm của TÀI KHOẢN đó (bộ đếm IP giữ nguyên: một IP đăng nhập đúng không được "rửa" tiền sử dò mật khẩu)
    ok(acctKey) { acct.delete(acctKey); },
  };
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

module.exports = function createAppAuth({ app, get, run, all, hashPassword, verifyPassword, getRolePermissions, jwtSecret, log = console, limiter = createLimiter() }) {
  // Hash giả để mất cùng thời gian khi tài khoản không tồn tại: không lộ "tài khoản này có tồn tại không" qua độ trễ.
  const DUMMY = hashPassword("dummy-password-for-timing", "0".repeat(32));

  const sign = (user, machineId) =>
    jwt.sign({ sub: user.id, mid: machineId, pv: user.password_salt.slice(0, 8) }, jwtSecret, { audience: APP_AUD, expiresIn: APP_TOKEN_TTL });

  /** Kiểm tra token app + kiểm tra lại DB. Trả { ok, user, machine } hoặc { ok:false, code, reason }. */
  async function verifyAppToken(token) {
    let p;
    try { p = jwt.verify(token, jwtSecret, { audience: APP_AUD }); } catch { return { ok: false, code: 401, reason: "token" }; }
    const user = await get("SELECT id, username, role, status, display_name, password_salt, expires_at FROM users WHERE id = ?", [p.sub]);
    if (!user) return { ok: false, code: 401, reason: "no-user" };
    const state = accountState(user);
    if (state === "disabled") return { ok: false, code: 403, reason: "disabled" };
    if (state === "expired") return { ok: false, code: 403, reason: "expired" };
    // Đổi mật khẩu làm token cũ vô hiệu (pv = đầu của salt, đổi theo mỗi lần đặt mật khẩu mới)
    if (!timingSafeEqualStr(p.pv || "", user.password_salt.slice(0, 8))) return { ok: false, code: 401, reason: "password-changed" };
    const m = await get("SELECT machine_id, user_id, status FROM machines WHERE machine_id = ?", [p.mid]);
    if (!m || m.user_id !== user.id) return { ok: false, code: 403, reason: "machine-unassigned" };
    if (m.status !== "active") return { ok: false, code: 403, reason: "license-revoked" };
    return { ok: true, user, machine: m };
  }

  const usage = async (userId) => get(
    "SELECT (SELECT COUNT(*) FROM machines WHERE user_id = u.id) AS used, COALESCE(u.max_machines, 1) AS max FROM users u WHERE u.id = ?", [userId]);

  /**
   * Chiếm một chỗ cho máy này, trong MỘT câu lệnh duy nhất (đếm + thêm cùng lúc) nên hai máy đăng nhập cùng lúc
   * khi chỉ còn một chỗ thì chỉ một máy thắng. Trả true nếu máy đã thuộc tài khoản sau lệnh này.
   * @param existing  máy đã có trong DB nhưng chưa gán cho ai (admin thêm sẵn) -> nhận lấy thay vì tạo mới
   */
  async function claimSlot(userId, machineId, hostname, existing) {
    if (existing) {
      const r = await run(
        `UPDATE machines SET user_id = ?, hostname = ? WHERE machine_id = ? AND user_id IS NULL
           AND (SELECT COUNT(*) FROM machines WHERE user_id = ?) < COALESCE((SELECT max_machines FROM users WHERE id = ?), 1)`,
        [userId, hostname, machineId, userId, userId]);
      if (r.changes > 0) return true;
    } else {
      const r = await run(
        `INSERT OR IGNORE INTO machines (machine_id, user_id, note, hostname)
         SELECT ?, u.id, ?, ? FROM users u
          WHERE u.id = ? AND (SELECT COUNT(*) FROM machines WHERE user_id = u.id) < COALESCE(u.max_machines, 1)`,
        [machineId, hostname || null, hostname || null, userId]);
      if (r.changes > 0) return true;
    }
    // Không chèn được: hoặc hết chỗ, hoặc chính máy này vừa được đăng ký bởi yêu cầu song song của cùng tài khoản
    const again = await get("SELECT user_id FROM machines WHERE machine_id = ?", [machineId]);
    return !!again && again.user_id === userId;
  }

  app.post("/api/app/login", async (req, res) => {
    const username = str(req.body?.username, 80).trim();
    const password = typeof req.body?.password === "string" ? req.body.password.slice(0, 200) : "";
    const machineId = str(req.body?.machineId, 200).trim();
    const hostname = cleanHostname(req.body?.hostname);
    const ipKey = req.ip || "?", acctKey = username.toLowerCase() || "?";

    try {
      const wait = limiter.blockedFor(ipKey, acctKey);
      if (wait > 0) {
        res.set("Retry-After", String(wait));
        return res.status(429).json({ message: `Đăng nhập sai quá nhiều lần. Thử lại sau ${Math.ceil(wait / 60)} phút.`, retryAfter: wait });
      }
      if (!username || !password || !MACHINE_ID_RE.test(machineId)) return res.status(400).json({ message: "Thiếu tài khoản, mật khẩu hoặc mã máy" });

      const user = await get("SELECT * FROM users WHERE username = ?", [username]);
      // Luôn tốn một lần băm dù tài khoản có tồn tại hay không
      const passOk = user ? verifyPassword(password, user.password_salt, user.password_hash) : (verifyPassword(password, DUMMY.salt, DUMMY.hash), false);
      if (!user || !passOk) { limiter.fail(ipKey, acctKey); return res.status(401).json({ message: GENERIC_FAIL }); }

      // Mật khẩu đã đúng: từ đây mới được nói rõ lý do. Các lý do này KHÔNG tính vào bộ đếm sai mật khẩu.
      if (user.status !== "active") return res.status(403).json({ message: "Tài khoản đã bị khóa. Liên hệ quản trị viên." });
      if (accountState(user) === "expired") return res.status(403).json({ message: "Tài khoản đã hết hạn. Liên hệ quản trị viên để gia hạn.", code: "account-expired" });

      let m = await get("SELECT machine_id, user_id, status FROM machines WHERE machine_id = ?", [machineId]);
      if (m && m.user_id && m.user_id !== user.id) {
        return res.status(403).json({ message: "Máy này đang được đăng ký cho tài khoản khác. Liên hệ quản trị viên." });
      }
      if (m && m.status !== "active") return res.status(403).json({ message: "License của máy này đã bị thu hồi. Liên hệ quản trị viên." });

      let isNew = false;
      if (!m || !m.user_id) {
        if (!(await claimSlot(user.id, machineId, hostname, !!m))) {
          const u = await usage(user.id);
          return res.status(403).json({
            message: `Tài khoản đã dùng hết số máy được phép (${u.used}/${u.max}). Liên hệ quản trị viên để gỡ máy cũ.`,
            code: "machine-limit", used: u.used, max: u.max,
          });
        }
        isNew = true;
      } else if (hostname) {
        await run("UPDATE machines SET hostname = ? WHERE machine_id = ?", [hostname, machineId]); // đổi tên máy thì cập nhật theo
      }

      limiter.ok(acctKey);
      await run("UPDATE machines SET last_check_at = CURRENT_TIMESTAMP WHERE machine_id = ?", [machineId]);
      const token = sign(user, machineId);
      const decoded = jwt.decode(token);
      const u = await usage(user.id);
      const permissions = await getRolePermissions(user.role);
      res.json({
        message: "OK", token, expiresAt: new Date(decoded.exp * 1000).toISOString(), newMachine: isNew,
        machines: { used: u.used, max: u.max },
        user: { id: user.id, username: user.username, displayName: user.display_name, role: user.role, permissions, appFeatures: appFeaturesOf(permissions), expiresAt: user.role === "admin" ? null : (user.expires_at || null), daysLeft: user.role === "admin" ? null : daysLeft(user.expires_at) },
      });
    } catch (e) { log.error("app login error:", e?.message); res.status(500).json({ message: "Đăng nhập thất bại, thử lại sau" }); }
  });

  // App hỏi lại định kỳ: còn hợp lệ không? (admin gỡ máy / khóa tài khoản / thu hồi license thì trả lời "không")
  app.post("/api/app/session", async (req, res) => {
    try {
      const token = /^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1];
      if (!token) return res.status(401).json({ valid: false, reason: "token" });
      const r = await verifyAppToken(token);
      if (!r.ok) return res.status(r.code).json({ valid: false, reason: r.reason });
      const appFeatures = appFeaturesOf(await getRolePermissions(r.user.role));
      res.json({ valid: true, user: { id: r.user.id, username: r.user.username, displayName: r.user.display_name, role: r.user.role, appFeatures, expiresAt: r.user.role === "admin" ? null : (r.user.expires_at || null), daysLeft: r.user.role === "admin" ? null : daysLeft(r.user.expires_at) } });
    } catch (e) { log.error("app session error:", e?.message); res.status(500).json({ valid: false, reason: "server" }); }
  });

  return { verifyAppToken, limiter };
};

module.exports.internals = { createLimiter, GENERIC_FAIL, APP_AUD, MACHINE_ID_RE, timingSafeEqualStr, cleanHostname };
