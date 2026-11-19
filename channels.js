// Cấu hình kênh VidMaster trên web (thay cho tab ⚙config của Google Sheet).
//
// - Mỗi kênh thuộc về MỘT tài khoản (user_id) và được gán cho tối đa MỘT máy chạy (machine_id, có thể chưa gán).
// - Server chỉ lưu phần "nhẹ": thông số render, giờ đăng, GPM Profile ID, proxy dạng scheme://host:port.
//   Tài khoản Gmail, mật khẩu/user của proxy KHÔNG BAO GIỜ được lưu ở đây (xem public/js/channel-schema.js).
// - App kéo cấu hình về qua GET /api/app/channels (xác thực bằng token đăng nhập của app, đúng máy).
//
// Mọi giá trị từ client đều qua channel-schema.js: ép kiểu, kiểm khoảng giá trị, cắt độ dài.

const crypto = require("crypto");
const S = require("./public/js/channel-schema.js");

const MAX_PER_USER = 300;
const MAX_IMPORT_ROWS = 600;
const MAX_CLONE = 50;
const MAX_BULK = 300;
const AUDIT_DAYS = 90;
const DISALLOWED_BULK = new Set(["name", "gpmProfileId", "channelUrl"]); // mỗi kênh một giá trị riêng: không đặt hàng loạt

const nowIso = () => new Date().toISOString();
const toId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const safeJson = (s) => { try { const o = JSON.parse(s); return o && typeof o === "object" && !Array.isArray(o) ? o : {}; } catch { return {}; } };
const isUnique = (e) => e && (e.code === "SQLITE_CONSTRAINT" || /UNIQUE/i.test(String(e.message)));

module.exports = function createChannels({ app, run, get, all, authenticate, verifyAppToken, log = console }) {
  // Các thao tác ghi chạy lần lượt: kiểm tra rồi ghi không bị xen kẽ bởi yêu cầu khác (một kết nối SQLite dùng chung).
  let chain = Promise.resolve();
  const locked = (fn) => { const p = chain.then(() => fn()); chain = p.catch(() => {}); return p; };
  const guard = (fn, { lock = false } = {}) => (req, res) =>
    (lock ? locked(() => fn(req, res)) : Promise.resolve().then(() => fn(req, res))).catch((e) => {
      log.error("channels error:", e?.message || e);
      if (!res.headersSent) res.status(500).json({ message: "Có lỗi khi xử lý, thử lại sau" });
    });

  // ---------------------------------------------------------------- DB
  async function initDb() {
    await run(`CREATE TABLE IF NOT EXISTS channel_configs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      machine_id TEXT,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      upload_enabled INTEGER NOT NULL DEFAULT 1,
      videos_per_day INTEGER NOT NULL DEFAULT 0,
      render_mode TEXT NOT NULL DEFAULT 'topTransparent',
      video_source TEXT NOT NULL DEFAULT 'download',
      source_handle TEXT, channel_url TEXT, post_times TEXT, gpm_profile_id TEXT, proxy TEXT,
      monetized INTEGER NOT NULL DEFAULT 0,
      preset_name TEXT,
      params TEXT NOT NULL DEFAULT '{}',
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (machine_id) REFERENCES machines(machine_id) ON DELETE SET NULL)`);
    await run("CREATE UNIQUE INDEX IF NOT EXISTS uq_chcfg_name ON channel_configs(user_id, name COLLATE NOCASE)");
    await run("CREATE INDEX IF NOT EXISTS idx_chcfg_machine ON channel_configs(machine_id)");
    await run(`CREATE TABLE IF NOT EXISTS channel_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, actor_id INTEGER, actor_name TEXT,
      owner_id INTEGER, action TEXT NOT NULL, channel_name TEXT, detail TEXT)`);
    await run("CREATE INDEX IF NOT EXISTS idx_chaudit_owner ON channel_audit(owner_id, id DESC)");
    await prune();
  }
  async function prune() {
    try { await run("DELETE FROM channel_audit WHERE ts < ?", [new Date(Date.now() - AUDIT_DAYS * 86400000).toISOString()]); } catch { /* không quan trọng */ }
  }
  const pruneTimer = setInterval(prune, 6 * 3600 * 1000); pruneTimer.unref?.();

  async function audit(req, action, ownerId, name, detail) {
    try {
      await run("INSERT INTO channel_audit (ts, actor_id, actor_name, owner_id, action, channel_name, detail) VALUES (?,?,?,?,?,?,?)",
        [nowIso(), req.user?.id ?? null, String(req.user?.username || "").slice(0, 80), ownerId ?? null, action, name ? String(name).slice(0, 80) : null, detail ? String(detail).slice(0, 600) : null]);
    } catch (e) { log.error("audit error:", e?.message); }
  }

  // ---------------------------------------------------------------- hàng <-> bản ghi
  const rowToRec = (r) => ({
    id: r.id, userId: r.user_id, machineId: r.machine_id || null, name: r.name,
    enabled: !!r.enabled, uploadEnabled: !!r.upload_enabled, videosPerDay: r.videos_per_day | 0,
    renderMode: r.render_mode, videoSource: r.video_source, sourceHandle: r.source_handle || "", channelUrl: r.channel_url || "",
    postTimes: r.post_times || "", gpmProfileId: r.gpm_profile_id || "", proxy: r.proxy || "", monetized: !!r.monetized,
    presetName: r.preset_name || "", params: safeJson(r.params), version: r.version, createdAt: r.created_at, updatedAt: r.updated_at,
  });
  const valuesOf = (rec) => [rec.name, rec.enabled ? 1 : 0, rec.uploadEnabled ? 1 : 0, rec.videosPerDay | 0, rec.renderMode, rec.videoSource,
    rec.sourceHandle || null, rec.channelUrl || null, rec.postTimes || null, rec.gpmProfileId || null, rec.proxy || null,
    rec.monetized ? 1 : 0, rec.presetName || null, JSON.stringify(rec.params || {})];

  async function insertRec(userId, machineId, rec) {
    const t = nowIso();
    const r = await run(
      `INSERT INTO channel_configs (user_id, machine_id, name, enabled, upload_enabled, videos_per_day, render_mode, video_source,
         source_handle, channel_url, post_times, gpm_profile_id, proxy, monetized, preset_name, params, version, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`, [userId, machineId, ...valuesOf(rec), t, t]);
    return r.lastID;
  }
  async function updateRec(id, machineId, rec) {
    await run(
      `UPDATE channel_configs SET machine_id=?, name=?, enabled=?, upload_enabled=?, videos_per_day=?, render_mode=?, video_source=?,
         source_handle=?, channel_url=?, post_times=?, gpm_profile_id=?, proxy=?, monetized=?, preset_name=?, params=?,
         version=version+1, updated_at=? WHERE id=?`, [machineId, ...valuesOf(rec), nowIso(), id]);
  }

  // ---------------------------------------------------------------- quyền
  function access(req) {
    const p = req.user?.permissions || [];
    const manageAll = p.includes("channels:manage"), manageOwn = p.includes("channels:manage:own");
    return {
      readAll: manageAll || p.includes("channels:read"), readOwn: manageOwn || p.includes("channels:read:own"),
      manageAll, manageOwn,
    };
  }
  const needRead = (req, res, next) => {
    const a = access(req);
    if (!a.readAll && !a.readOwn) return res.status(403).json({ message: "Bạn chưa được cấp quyền xem cấu hình kênh" });
    req.ch = { all: a.readAll, userId: req.user.id }; next();
  };
  const needWrite = (req, res, next) => {
    const a = access(req);
    if (!a.manageAll && !a.manageOwn) return res.status(403).json({ message: "Bạn chưa được cấp quyền sửa cấu hình kênh" });
    req.ch = { all: a.manageAll, userId: req.user.id }; next();
  };
  const visible = (scope, row) => scope.all || row.user_id === scope.userId;

  async function findVisible(id, scope) {
    const row = id ? await get("SELECT * FROM channel_configs WHERE id = ?", [id]) : null;
    return row && visible(scope, row) ? row : null;
  }
  async function resolveOwner(scope, bodyUserId) {
    if (!scope.all) {
      if (bodyUserId !== undefined && bodyUserId !== null && bodyUserId !== "" && toId(bodyUserId) !== scope.userId) return { status: 403, error: "Bạn chỉ được quản lý kênh của chính mình" };
      return { id: scope.userId };
    }
    const id = toId(bodyUserId);
    if (!id) return { status: 400, error: "Chọn người dùng sở hữu kênh" };
    if (!(await get("SELECT id FROM users WHERE id = ?", [id]))) return { status: 400, error: "Người dùng không tồn tại" };
    return { id };
  }
  // Máy phải thuộc đúng chủ của kênh (không gán kênh của người này cho máy của người khác).
  async function checkMachine(ownerId, machineId) {
    if (machineId === null || machineId === "" || machineId === "none") return { value: null };
    if (typeof machineId !== "string" || machineId.length > 200) return { error: "Máy không hợp lệ" };
    const m = await get("SELECT machine_id, user_id FROM machines WHERE machine_id = ?", [machineId]);
    if (!m || m.user_id !== ownerId) return { error: "Máy không tồn tại hoặc không thuộc người dùng này" };
    return { value: m.machine_id };
  }

  // ---------------------------------------------------------------- đọc
  async function dupSet() {
    const rows = await all("SELECT user_id, gpm_profile_id FROM channel_configs WHERE gpm_profile_id IS NOT NULL GROUP BY user_id, gpm_profile_id HAVING COUNT(*) > 1");
    return new Set(rows.map((r) => `${r.user_id}:${r.gpm_profile_id}`));
  }
  const present = (row, dups) => {
    const rec = rowToRec(row);
    const warnings = S.checkChannel(rec);
    if (rec.gpmProfileId && dups.has(`${rec.userId}:${rec.gpmProfileId}`)) warnings.push({ field: "gpmProfileId", message: "Trùng GPM Profile ID với một kênh khác" });
    return { ...rec, ownerUsername: row.owner_username || "", ownerName: row.owner_name || "", machineNote: row.machine_note || "", machineHostname: row.machine_hostname || "", warnings };
  };
  const SELECT_JOIN = `SELECT c.*, u.username AS owner_username, u.display_name AS owner_name, m.note AS machine_note, m.hostname AS machine_hostname
    FROM channel_configs c JOIN users u ON u.id = c.user_id LEFT JOIN machines m ON m.machine_id = c.machine_id`;
  async function one(id) {
    const row = await get(`${SELECT_JOIN} WHERE c.id = ?`, [id]);
    return row ? present(row, await dupSet()) : null;
  }

  app.get("/api/channel-configs", authenticate, needRead, guard(async (req, res) => {
    const where = [], params = [];
    if (!req.ch.all) { where.push("c.user_id = ?"); params.push(req.ch.userId); }
    else if (req.query.userId) { const u = toId(req.query.userId); if (!u) return res.status(400).json({ message: "userId không hợp lệ" }); where.push("c.user_id = ?"); params.push(u); }
    if (req.query.machineId === "none") where.push("c.machine_id IS NULL");
    else if (typeof req.query.machineId === "string" && req.query.machineId) { where.push("c.machine_id = ?"); params.push(req.query.machineId.slice(0, 200)); }
    const rows = await all(`${SELECT_JOIN} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY c.name COLLATE NOCASE LIMIT 2000`, params);
    const dups = await dupSet();
    const machines = await all(req.ch.all
      ? "SELECT machine_id, user_id, note, hostname, status FROM machines ORDER BY created_at"
      : "SELECT machine_id, user_id, note, hostname, status FROM machines WHERE user_id = ? ORDER BY created_at", req.ch.all ? [] : [req.ch.userId]);
    const out = { channels: rows.map((r) => present(r, dups)), machines, limits: { perUser: MAX_PER_USER, importRows: MAX_IMPORT_ROWS, clone: MAX_CLONE } };
    if (req.ch.all) {
      out.users = await all(`SELECT u.id, u.username, u.display_name, (SELECT COUNT(*) FROM channel_configs c WHERE c.user_id = u.id) AS channel_count
        FROM users u ORDER BY u.username COLLATE NOCASE`);
    }
    res.json(out);
  }));

  app.get("/api/channel-configs/history", authenticate, needRead, guard(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 300);
    const where = [], params = [];
    if (!req.ch.all) { where.push("owner_id = ?"); params.push(req.ch.userId); }
    else if (req.query.userId) { const u = toId(req.query.userId); if (u) { where.push("owner_id = ?"); params.push(u); } }
    const rows = await all(`SELECT id, ts, actor_name, action, channel_name, detail FROM channel_audit ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`, [...params, limit]);
    res.json(rows);
  }));

  // ---------------------------------------------------------------- tạo / sửa / xóa
  app.post("/api/channel-configs", authenticate, needWrite, guard(async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const owner = await resolveOwner(req.ch, body.userId);
    if (owner.error) return res.status(owner.status).json({ message: owner.error });
    const n = S.normalizeInput(body, { requireName: true });
    if (n.errors.length) return res.status(400).json({ message: n.errors[0].message, errors: n.errors });
    const mm = await checkMachine(owner.id, body.machineId ?? null);
    if (mm.error) return res.status(400).json({ message: mm.error });
    const count = (await get("SELECT COUNT(*) AS c FROM channel_configs WHERE user_id = ?", [owner.id])).c;
    if (count >= MAX_PER_USER) return res.status(400).json({ message: `Mỗi tài khoản tối đa ${MAX_PER_USER} kênh` });
    const rec = S.buildRecord(null, n.value);
    let id;
    try { id = await insertRec(owner.id, mm.value, rec); }
    catch (e) { if (isUnique(e)) return res.status(409).json({ message: `Tên kênh “${rec.name}” đã tồn tại` }); throw e; }
    await audit(req, "create", owner.id, rec.name, `Tạo kênh (${rec.renderMode})`);
    res.json(await one(id));
  }, { lock: true }));

  const labelOf = (k) => (S.fieldByKey(k) ? S.fieldByKey(k).label : k);
  const show = (v) => (Array.isArray(v) ? v.join(",") : v === true ? "bật" : v === false ? "tắt" : v === undefined || v === null || v === "" ? "(trống)" : String(v));
  function diffRec(a, b) {
    const out = [];
    for (const f of S.FIELDS) {
      const k = f.key;
      const av = f.section === "core" ? a[k] : a.params?.[k], bv = f.section === "core" ? b[k] : b.params?.[k];
      if (JSON.stringify(av ?? null) !== JSON.stringify(bv ?? null)) out.push({ field: k, label: f.label, from: show(av), to: show(bv) });
    }
    return out;
  }

  app.put("/api/channel-configs/:id", authenticate, needWrite, guard(async (req, res) => {
    const row = await findVisible(toId(req.params.id), req.ch);
    if (!row) return res.status(404).json({ message: "Không tìm thấy kênh" });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (body.version !== undefined && Number(body.version) !== row.version) {
      return res.status(409).json({ message: "Kênh này vừa được sửa ở nơi khác. Hãy tải lại rồi sửa tiếp.", code: "version", current: await one(row.id) });
    }
    const n = S.normalizeInput(body);
    if (n.errors.length) return res.status(400).json({ message: n.errors[0].message, errors: n.errors });
    let machineId = row.machine_id;
    if (Object.prototype.hasOwnProperty.call(body, "machineId")) {
      const mm = await checkMachine(row.user_id, body.machineId);
      if (mm.error) return res.status(400).json({ message: mm.error });
      machineId = mm.value;
    }
    const before = rowToRec(row), after = S.buildRecord(before, n.value);
    const changes = diffRec(before, after);
    const moved = (machineId || null) !== (row.machine_id || null);
    if (!changes.length && !moved) return res.json(await one(row.id));
    try { await updateRec(row.id, machineId, after); }
    catch (e) { if (isUnique(e)) return res.status(409).json({ message: `Tên kênh “${after.name}” đã tồn tại` }); throw e; }
    const parts = changes.slice(0, 8).map((c) => `${c.label}: ${c.from} → ${c.to}`);
    if (changes.length > 8) parts.push(`… +${changes.length - 8} thay đổi`);
    if (moved) parts.push(`Máy: ${row.machine_id || "(chưa gán)"} → ${machineId || "(chưa gán)"}`);
    await audit(req, "update", row.user_id, after.name, parts.join("; "));
    res.json(await one(row.id));
  }, { lock: true }));

  app.delete("/api/channel-configs/:id", authenticate, needWrite, guard(async (req, res) => {
    const row = await findVisible(toId(req.params.id), req.ch);
    if (!row) return res.status(404).json({ message: "Không tìm thấy kênh" });
    await run("DELETE FROM channel_configs WHERE id = ?", [row.id]);
    await audit(req, "delete", row.user_id, row.name, "Xóa cấu hình kênh");
    res.json({ message: "OK" });
  }, { lock: true }));

  // ---------------------------------------------------------------- hàng loạt
  // Chủ sở hữu để ghi lịch sử cho thao tác trên nhiều kênh: người duy nhất sở hữu cả nhóm; nhiều chủ thì để trống (chỉ admin thấy).
  const commonOwner = (rows) => { const o = new Set(rows.map((r) => r.user_id)); return o.size === 1 ? [...o][0] : null; };
  function readIds(body) {
    const ids = Array.isArray(body?.ids) ? [...new Set(body.ids.map(toId).filter(Boolean))] : [];
    return ids;
  }
  async function loadSelected(req, res) {
    const ids = readIds(req.body);
    if (!ids.length) { res.status(400).json({ message: "Chưa chọn kênh nào" }); return null; }
    if (ids.length > MAX_BULK) { res.status(400).json({ message: `Mỗi lần tối đa ${MAX_BULK} kênh` }); return null; }
    const rows = await all(`SELECT * FROM channel_configs WHERE id IN (${ids.map(() => "?").join(",")})`, ids);
    const mine = rows.filter((r) => visible(req.ch, r));
    if (mine.length !== ids.length) { res.status(404).json({ message: "Có kênh không tồn tại hoặc bạn không có quyền" }); return null; }
    return mine;
  }

  app.post("/api/channel-configs/bulk", authenticate, needWrite, guard(async (req, res) => {
    const rows = await loadSelected(req, res); if (!rows) return;
    const set = req.body.set && typeof req.body.set === "object" && !Array.isArray(req.body.set) ? req.body.set : {};
    const hasMachine = Object.prototype.hasOwnProperty.call(req.body, "machineId");
    if (!Object.keys(set).length && !hasMachine) return res.status(400).json({ message: "Chưa chọn thông số nào để đặt" });
    for (const k of Object.keys(set)) {
      if (!S.fieldByKey(k)) return res.status(400).json({ message: `Trường “${k}” không hỗ trợ` });
      if (DISALLOWED_BULK.has(k)) return res.status(400).json({ message: `“${labelOf(k)}” riêng cho từng kênh nên không đặt hàng loạt được` });
    }
    const n = S.normalizeInput(set);
    if (n.errors.length) return res.status(400).json({ message: n.errors[0].message, errors: n.errors });
    const machineByOwner = new Map();
    if (hasMachine) {
      for (const ownerId of new Set(rows.map((r) => r.user_id))) {
        const mm = await checkMachine(ownerId, req.body.machineId);
        if (mm.error) return res.status(400).json({ message: rows.some((r) => r.user_id !== ownerId) ? "Các kênh thuộc nhiều người dùng, không thể chuyển chung một máy" : mm.error });
        machineByOwner.set(ownerId, mm.value);
      }
    }
    let changed = 0;
    for (const row of rows) {
      const before = rowToRec(row), after = S.buildRecord(before, n.value);
      const machineId = hasMachine ? machineByOwner.get(row.user_id) : row.machine_id;
      if (!diffRec(before, after).length && (machineId || null) === (row.machine_id || null)) continue;
      await updateRec(row.id, machineId, after);
      changed++;
    }
    const what = [...Object.keys(n.value).map(labelOf), ...(hasMachine ? ["Máy"] : [])].join(", ");
    await audit(req, "bulk-update", commonOwner(rows), `${rows.length} kênh`, `Đặt hàng loạt: ${what}`);
    res.json({ changed, total: rows.length });
  }, { lock: true }));

  app.post("/api/channel-configs/bulk-delete", authenticate, needWrite, guard(async (req, res) => {
    const rows = await loadSelected(req, res); if (!rows) return;
    for (const r of rows) await run("DELETE FROM channel_configs WHERE id = ?", [r.id]);
    await audit(req, "bulk-delete", commonOwner(rows), `${rows.length} kênh`, rows.slice(0, 12).map((r) => r.name).join(", "));
    res.json({ deleted: rows.length });
  }, { lock: true }));

  // ---------------------------------------------------------------- nhân bản
  app.post("/api/channel-configs/clone", authenticate, needWrite, guard(async (req, res) => {
    const src = await findVisible(toId(req.body?.id), req.ch);
    if (!src) return res.status(404).json({ message: "Không tìm thấy kênh nguồn" });
    const names = Array.isArray(req.body.names) ? req.body.names.map((x) => String(x ?? "")) : [];
    if (!names.length) return res.status(400).json({ message: "Chưa nhập tên cho bản nhân bản" });
    if (names.length > MAX_CLONE) return res.status(400).json({ message: `Mỗi lần nhân bản tối đa ${MAX_CLONE} kênh` });
    const clean = [];
    for (const raw of names) {
      const v = S.validateName(raw);
      if (v.error) return res.status(400).json({ message: `Tên “${raw.slice(0, 30)}”: ${v.error}` });
      clean.push(v.value);
    }
    if (new Set(clean.map((x) => x.toLowerCase())).size !== clean.length) return res.status(400).json({ message: "Có tên bị trùng nhau trong danh sách" });
    let machineId = src.machine_id;
    if (Object.prototype.hasOwnProperty.call(req.body, "machineId")) {
      const mm = await checkMachine(src.user_id, req.body.machineId);
      if (mm.error) return res.status(400).json({ message: mm.error });
      machineId = mm.value;
    }
    const count = (await get("SELECT COUNT(*) AS c FROM channel_configs WHERE user_id = ?", [src.user_id])).c;
    if (count + clean.length > MAX_PER_USER) return res.status(400).json({ message: `Mỗi tài khoản tối đa ${MAX_PER_USER} kênh (đang có ${count})` });
    const taken = await all("SELECT name FROM channel_configs WHERE user_id = ?", [src.user_id]);
    const set = new Set(taken.map((t) => t.name.toLowerCase()));
    const dup = clean.find((x) => set.has(x.toLowerCase()));
    if (dup) return res.status(409).json({ message: `Tên kênh “${dup}” đã tồn tại` });
    // Bản sao giữ nguyên cách render/lịch, nhưng KHÔNG mang theo thứ định danh riêng của kênh nguồn.
    const base = rowToRec(src);
    const ids = [];
    for (const name of clean) {
      const rec = { ...base, name, gpmProfileId: "", proxy: "", channelUrl: "", params: { ...base.params } };
      ids.push(await insertRec(src.user_id, machineId, rec));
    }
    await audit(req, "clone", src.user_id, src.name, `Nhân bản thành: ${clean.slice(0, 10).join(", ")}${clean.length > 10 ? "…" : ""}`);
    const dups = await dupSet();
    const rows = await all(`${SELECT_JOIN} WHERE c.id IN (${ids.map(() => "?").join(",")}) ORDER BY c.name COLLATE NOCASE`, ids);
    res.json({ created: rows.map((r) => present(r, dups)) });
  }, { lock: true }));

  // ---------------------------------------------------------------- import (xem trước + áp dụng)
  function cleanRows(rows) {
    if (!Array.isArray(rows)) return null;
    if (rows.length > MAX_IMPORT_ROWS + 5) return { tooMany: true };
    return rows.map((r) => (Array.isArray(r) ? r.slice(0, 120).map((c) => String(c ?? "").slice(0, 2000)) : []));
  }

  async function planImport(req, res) {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const owner = await resolveOwner(req.ch, body.userId);
    if (owner.error) { res.status(owner.status).json({ message: owner.error }); return null; }
    const rowsIn = cleanRows(body.rows);
    if (!rowsIn) { res.status(400).json({ message: "Thiếu dữ liệu bảng" }); return null; }
    if (rowsIn.tooMany) { res.status(400).json({ message: `File quá lớn: tối đa ${MAX_IMPORT_ROWS} kênh mỗi lần nhập` }); return null; }
    const hasMachine = Object.prototype.hasOwnProperty.call(body, "machineId");
    let machine; // undefined = không đụng tới máy hiện có
    if (hasMachine) {
      const mm = await checkMachine(owner.id, body.machineId);
      if (mm.error) { res.status(400).json({ message: mm.error }); return null; }
      machine = mm.value;
    }
    const mode = body.existing === "skip" ? "skip" : "update";
    // Phòng thủ: dù client đã cắt, server cắt lại cột tài khoản và user/mật khẩu proxy trước khi xử lý bất cứ gì.
    const san = S.sanitizeRows(rowsIn);
    if (!san.ok) { res.status(400).json({ message: "Không thấy cột “Tên kênh” ở đầu bảng. Kiểm tra bạn đã chọn đúng tab (thường là ⚙config)." }); return null; }
    const first = (Number(body.firstRowNo) > 0 ? Math.floor(Number(body.firstRowNo)) : 1) + (san.firstRowNo - 1);
    const parsed = S.rowsToInputs(san.rows, first);
    if (parsed.error) { res.status(400).json({ message: parsed.error }); return null; }
    if (parsed.items.length > MAX_IMPORT_ROWS) { res.status(400).json({ message: `File quá lớn: tối đa ${MAX_IMPORT_ROWS} kênh mỗi lần nhập` }); return null; }

    const existingRows = await all("SELECT * FROM channel_configs WHERE user_id = ?", [owner.id]);
    const byName = new Map(existingRows.map((r) => [r.name.toLowerCase(), r]));
    const seen = new Map();
    const items = [];
    for (const it of parsed.items) {
      const n = S.normalizeInput(it.raw, { requireName: true });
      const nameRaw = String(it.raw.name || "").replace(/\s+/g, " ").trim();
      const base = { rowNo: it.rowNo, name: n.value.name || nameRaw.slice(0, 60), errors: n.errors.map((e) => e.message), warnings: n.warnings.map((w) => w.message) };
      if (n.errors.length) { items.push({ ...base, action: "error" }); continue; }
      const key = n.value.name.toLowerCase();
      if (seen.has(key)) { items.push({ ...base, action: "error", errors: [`Trùng tên với dòng ${seen.get(key)} trong file`] }); continue; }
      seen.set(key, it.rowNo);
      const ex = byName.get(key);
      if (ex) {
        if (mode === "skip") { items.push({ ...base, action: "skip", id: ex.id }); continue; }
        const before = rowToRec(ex), after = S.buildRecord(before, n.value);
        const changes = diffRec(before, after);
        if (machine !== undefined && (machine || null) !== (ex.machine_id || null)) changes.push({ field: "machineId", label: "Máy", from: ex.machine_id || "(chưa gán)", to: machine || "(chưa gán)" });
        base.warnings = [...base.warnings, ...S.checkChannel(after).map((w) => w.message)];
        items.push({ ...base, action: changes.length ? "update" : "unchanged", id: ex.id, changes, _rec: after });
      } else {
        const rec = S.buildRecord(null, n.value);
        base.warnings = [...base.warnings, ...S.checkChannel(rec).map((w) => w.message)];
        items.push({ ...base, action: "create", _rec: rec });
      }
    }
    const removals = body.removeMissing === true
      ? existingRows.filter((r) => !seen.has(r.name.toLowerCase()) && !items.some((i) => i.action === "error" && String(i.name).toLowerCase() === r.name.toLowerCase()))
          .map((r) => ({ id: r.id, name: r.name }))
      : [];
    const creates = items.filter((i) => i.action === "create").length;
    if (existingRows.length + creates - removals.length > MAX_PER_USER) {
      res.status(400).json({ message: `Vượt giới hạn ${MAX_PER_USER} kênh mỗi tài khoản (đang có ${existingRows.length}, thêm ${creates})` }); return null;
    }
    const count = (a) => items.filter((i) => i.action === a).length;
    return {
      owner, machine, hasMachine, items, removals, san, header: parsed.header,
      summary: { create: creates, update: count("update"), unchanged: count("unchanged"), skip: count("skip"), error: count("error"), remove: removals.length },
    };
  }
  const publicPlan = (p, dryRun) => ({
    dryRun, summary: p.summary, header: p.header, removals: p.removals,
    sanitized: { droppedColumns: p.san.dropped, proxyCredentialsStripped: p.san.proxyStripped, proxyUnreadable: p.san.proxyUnreadable },
    items: p.items.map(({ _rec, ...rest }) => rest),
  });

  app.post("/api/channel-configs/import", authenticate, needWrite, guard(async (req, res) => {
    const dryRun = req.body?.dryRun !== false; // mặc định chỉ xem trước: phải nói rõ dryRun:false mới ghi
    const plan = await planImport(req, res);
    if (!plan) return;
    if (dryRun) return res.json(publicPlan(plan, true));
    const ownerId = plan.owner.id;
    for (const it of plan.items) {
      if (it.action === "create") {
        try { it.id = await insertRec(ownerId, plan.machine === undefined ? null : plan.machine, it._rec); }
        catch (e) { if (isUnique(e)) { it.action = "error"; it.errors = ["Tên kênh đã tồn tại"]; plan.summary.create--; plan.summary.error++; } else throw e; }
      } else if (it.action === "update") {
        const cur = await get("SELECT machine_id FROM channel_configs WHERE id = ?", [it.id]);
        await updateRec(it.id, plan.machine === undefined ? cur.machine_id : plan.machine, it._rec);
      }
    }
    for (const r of plan.removals) await run("DELETE FROM channel_configs WHERE id = ?", [r.id]);
    const s = plan.summary;
    await audit(req, "import", ownerId, `${s.create + s.update + s.unchanged} kênh`,
      `Nhập từ file: ${s.create} tạo mới, ${s.update} cập nhật, ${s.unchanged} không đổi, ${s.skip} bỏ qua, ${s.error} lỗi, ${s.remove} xóa`);
    res.json(publicPlan(plan, false));
  }, { lock: true }));

  // ---------------------------------------------------------------- app kéo cấu hình về
  app.get("/api/app/channels", guard(async (req, res) => {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1];
    if (!token || !verifyAppToken) return res.status(401).json({ message: "Cần đăng nhập" });
    const auth = await verifyAppToken(token);
    if (!auth.ok) return res.status(auth.code).json({ message: "Phiên đăng nhập không hợp lệ", reason: auth.reason });
    const rows = await all("SELECT * FROM channel_configs WHERE user_id = ? AND machine_id = ? ORDER BY name COLLATE NOCASE", [auth.user.id, auth.machine.machine_id]);
    const channels = rows.map((r) => S.toAppChannel(rowToRec(r)));
    const revision = crypto.createHash("sha1").update(JSON.stringify(rows.map((r) => [r.id, r.version]))).digest("hex").slice(0, 16);
    res.set("ETag", `"${revision}"`).set("Cache-Control", "no-cache");
    if (req.headers["if-none-match"] === `"${revision}"`) return res.status(304).end();
    res.json({ revision, machineId: auth.machine.machine_id, channels });
  }));

  return { initDb, MAX_PER_USER };
};
