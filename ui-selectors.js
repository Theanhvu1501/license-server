// Cấu hình selector YouTube Studio cho app VidMaster (xem public/js/ui-selectors-schema.js).
//
// - App đọc: GET /api/app/ui-selectors (token của app). Có ETag theo phiên bản để không tải lại khi không đổi.
// - CHỈ ADMIN được xem/sửa trên web: /api/admin/ui-selectors (+ lịch sử, khôi phục phiên bản cũ).
// - Lần đầu chạy tự tạo phiên bản 1 = bộ mặc định (giống hệt bộ đóng gói trong app).

const S = require("./public/js/ui-selectors-schema.js");

const HISTORY_KEEP = 50;
const nowIso = () => new Date().toISOString();
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

module.exports = function createUiSelectors({ app, run, get, all, authenticate, verifyAppToken, log = console }) {
  let chain = Promise.resolve();
  const locked = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  const guard = (fn, { lock = false } = {}) => (req, res) =>
    (lock ? locked(() => fn(req, res)) : Promise.resolve().then(() => fn(req, res))).catch((e) => {
      log.error("ui-selectors error:", e?.message || e);
      if (!res.headersSent) res.status(500).json({ message: "Có lỗi khi xử lý, thử lại sau" });
    });

  async function initDb() {
    await run(`CREATE TABLE IF NOT EXISTS ui_selector_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      data TEXT NOT NULL, version INTEGER NOT NULL,
      updated_at TEXT NOT NULL, updated_by TEXT NOT NULL)`);
    await run(`CREATE TABLE IF NOT EXISTS ui_selector_history (
      version INTEGER PRIMARY KEY,
      data TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, note TEXT)`);
    await run("CREATE TABLE IF NOT EXISTS ui_selector_upgrades (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL, changed INTEGER NOT NULL)");
    if (!(await get("SELECT id FROM ui_selector_config WHERE id = 1"))) {
      const data = JSON.stringify(S.defaults()), at = nowIso();
      await run("INSERT INTO ui_selector_config (id, data, version, updated_at, updated_by) VALUES (1, ?, 1, ?, 'system')", [data, at]);
      await run("INSERT OR IGNORE INTO ui_selector_history (version, data, updated_at, updated_by, note) VALUES (1, ?, ?, 'system', 'Mặc định ban đầu')", [data, at]);
    }
    await applyDefaultUpgrades();
  }

  // Mặc định mới của một khóa: áp lên bản đang dùng nếu khóa đó vẫn là mặc định cũ (admin chưa sửa tay).
  // Mỗi nâng cấp chỉ chạy MỘT lần (ghi vào ui_selector_upgrades), nên admin đổi về giá trị cũ sau đó thì không bị ghi đè lại.
  async function applyDefaultUpgrades() {
    const done = new Set((await all("SELECT id FROM ui_selector_upgrades")).map((r) => r.id));
    const pending = S.DEFAULT_UPGRADES.filter((u) => !done.has(u.id));
    if (!pending.length) return;
    const cur = await current();
    const next = { ...cur.selectors };
    const applied = [];
    for (const u of pending) {
      const hit = JSON.stringify(next[u.key]) === JSON.stringify(u.from);
      if (hit) { next[u.key] = [...u.to]; applied.push(u); }
      await run("INSERT OR IGNORE INTO ui_selector_upgrades (id, applied_at, changed) VALUES (?, ?, ?)", [u.id, nowIso(), hit ? 1 : 0]);
    }
    if (applied.length) {
      await save(next, "system", `Cập nhật mặc định: ${applied.map((u) => u.key).join(", ")}`);
      log.info?.(`[ui-selectors] đã cập nhật mặc định: ${applied.map((u) => u.key).join(", ")}`);
    }
  }

  async function current() {
    const row = await get("SELECT * FROM ui_selector_config WHERE id = 1");
    return { version: row.version, selectors: S.withDefaults(parse(row.data)), updatedAt: row.updated_at, updatedBy: row.updated_by };
  }

  async function save(selectors, by, note) {
    const cur = await current();
    const version = cur.version + 1, at = nowIso(), data = JSON.stringify(selectors);
    await run("UPDATE ui_selector_config SET data = ?, version = ?, updated_at = ?, updated_by = ? WHERE id = 1", [data, version, at, by]);
    await run("INSERT OR REPLACE INTO ui_selector_history (version, data, updated_at, updated_by, note) VALUES (?, ?, ?, ?, ?)", [version, data, at, by, note || null]);
    await run("DELETE FROM ui_selector_history WHERE version <= ?", [version - HISTORY_KEEP]);
    return current();
  }

  // Chỉ admin. Chạy SAU authenticate (req.user có role).
  const adminOnly = (req, res, next) => (req.user && req.user.role === "admin" ? next() : res.status(403).json({ message: "Chỉ quản trị viên được cấu hình selector" }));
  const who = (req) => String(req.user?.username || req.user?.display_name || req.user?.id || "admin").slice(0, 60);

  // ---------------------------------------------------------------- app
  app.get("/api/app/ui-selectors", guard(async (req, res) => {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1];
    if (!token || !verifyAppToken) return res.status(401).json({ message: "Cần đăng nhập" });
    const a = await verifyAppToken(token);
    if (!a.ok) return res.status(a.code || 401).json({ message: "Phiên đăng nhập không hợp lệ", reason: a.reason });
    const cur = await current();
    const etag = `"uisel-${cur.version}"`;
    res.set("ETag", etag);
    if (req.headers["if-none-match"] === etag) return res.status(304).end();
    res.json({ version: cur.version, selectors: cur.selectors });
  }));

  // ---------------------------------------------------------------- admin
  app.get("/api/admin/ui-selectors", authenticate, adminOnly, guard(async (req, res) => {
    const cur = await current();
    res.json({ ...cur, defaults: S.defaults() });
  }));

  // Lưu toàn bộ. version = phiên bản đang sửa (chặn 2 người sửa đè nhau).
  app.put("/api/admin/ui-selectors", authenticate, adminOnly, guard(async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const cur = await current();
    if (body.version !== undefined && Number(body.version) !== cur.version) {
      return res.status(409).json({ message: "Cấu hình vừa được sửa ở nơi khác. Đã tải lại bản mới, hãy kiểm tra rồi sửa tiếp.", current: { ...cur, defaults: S.defaults() } });
    }
    const v = S.validate(body.selectors);
    if (!v.ok) return res.status(400).json({ message: v.errors[0].message, errors: v.errors });
    if (JSON.stringify(v.value) === JSON.stringify(cur.selectors)) return res.json({ ...cur, defaults: S.defaults(), unchanged: true });
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 200) : "";
    const out = await save(v.value, who(req), note);
    res.json({ ...out, defaults: S.defaults() });
  }, { lock: true }));

  app.get("/api/admin/ui-selectors/history", authenticate, adminOnly, guard(async (req, res) => {
    const rows = await all("SELECT version, data, updated_at, updated_by, note FROM ui_selector_history ORDER BY version DESC LIMIT ?", [HISTORY_KEEP]);
    res.json({ items: rows.map((r) => ({ version: r.version, updatedAt: r.updated_at, updatedBy: r.updated_by, note: r.note || "", selectors: S.withDefaults(parse(r.data)) })) });
  }));

  // Khôi phục một phiên bản cũ = lưu thành phiên bản MỚI có cùng nội dung (lịch sử không bị mất).
  app.post("/api/admin/ui-selectors/restore", authenticate, adminOnly, guard(async (req, res) => {
    const ver = Number(req.body?.version);
    const row = Number.isInteger(ver) ? await get("SELECT data FROM ui_selector_history WHERE version = ?", [ver]) : null;
    if (!row) return res.status(404).json({ message: "Không thấy phiên bản này" });
    const v = S.validate(S.withDefaults(parse(row.data)));
    if (!v.ok) return res.status(400).json({ message: v.errors[0].message });
    const out = await save(v.value, who(req), `Khôi phục phiên bản ${ver}`);
    res.json({ ...out, defaults: S.defaults() });
  }, { lock: true }));

  return { initDb, current };
};
