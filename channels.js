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
const { encryptKey, decryptKey } = require("./secrets");
const YT = require("./youtube-source");
const { cleanActionSettings, cleanActionRuns, ACTION_KINDS } = require("./batch-actions");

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

module.exports = function createChannels({ app, run, get, all, authenticate, verifyAppToken, isOnline = () => false, lookupExpiry = async () => null, fetchImpl = (...a) => fetch(...a), onChanged = () => {}, onProgress = () => {}, log = console }) {
  // Báo "cấu hình kênh đã đổi" tới web và app (chỉ là tín hiệu, bên nhận tự nạp lại qua API). Lỗi ở đây không được làm hỏng việc ghi.
  const notify = (userId, ...machineIds) => { try { onChanged(userId, ...machineIds); } catch (e) { log.error("notify cấu hình:", e?.message || e); } };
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
    // User/mật khẩu proxy của kênh: mật khẩu MÃ HÓA (AES-256-GCM), không bao giờ trả về trình duyệt; chỉ giao cho app của đúng máy.
    for (const [col, type] of [["proxy_user", "TEXT"], ["proxy_pass_enc", "TEXT"], ["proxy_exp_at", "TEXT"], ["proxy_exp_prov", "TEXT"]]) {
      const have = (await all("SELECT name FROM pragma_table_info('channel_configs')")).map((r) => r.name);
      if (!have.includes(col)) await run(`ALTER TABLE channel_configs ADD COLUMN ${col} ${type}`);
    }
    // Tên kênh chỉ duy nhất trong MỘT MÁY (app chỉ thấy/xóa kênh của máy mình; kênh trùng tên ở máy khác không được chặn tạo).
    await run("DROP INDEX IF EXISTS uq_chcfg_name");
    await run("CREATE UNIQUE INDEX IF NOT EXISTS uq_chcfg_name_machine ON channel_configs(user_id, COALESCE(machine_id, ''), name COLLATE NOCASE)");
    await run("CREATE INDEX IF NOT EXISTS idx_chcfg_machine ON channel_configs(machine_id)");
    // Danh sách video của kênh + trạng thái (thay cho tab riêng của từng kênh trong Sheet: cột A url, B tải/render, C upload).
    // Trạng thái là CHUỖI giống hệt Sheet cũ vì runner của app quyết định việc cần làm dựa trên chính các chuỗi đó.
    // b_at/c_at: mốc thời gian ghi, để bản ghi cũ gửi bù sau khi mất mạng không đè lên thao tác "làm lại" vừa làm trên web.
    await run(`CREATE TABLE IF NOT EXISTS channel_videos (
      id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id INTEGER NOT NULL, url TEXT NOT NULL,
      status_b TEXT NOT NULL DEFAULT '', status_c TEXT NOT NULL DEFAULT '',
      b_at INTEGER NOT NULL DEFAULT 0, c_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      FOREIGN KEY (channel_id) REFERENCES channel_configs(id) ON DELETE CASCADE)`);
    await run("CREATE UNIQUE INDEX IF NOT EXISTS uq_chvid_url ON channel_videos(channel_id, url)");
    // posted_at: lúc app báo video này vừa được lên lịch/đăng. KHÔNG đặt khi nhập từ Excel (mốc nhập không phải lúc đăng), nên
    // "đã up hôm nay" chỉ đếm những gì máy thật sự làm trong ngày.
    if (!(await all("SELECT name FROM pragma_table_info('channel_videos')")).some((r) => r.name === "posted_at")) await run("ALTER TABLE channel_videos ADD COLUMN posted_at INTEGER");
    // rendered_at: lúc app báo video này render xong (status_b chuyển sang "done" lần đầu). Dùng đếm hạn mức "đã làm hôm nay" của kênh.
    // KHÔNG đặt khi nhập từ Excel/nhập video có sẵn (mốc nhập không phải lúc render) nên một lần nhập hàng loạt không làm kênh "đủ hôm nay".
    if (!(await all("SELECT name FROM pragma_table_info('channel_videos')")).some((r) => r.name === "rendered_at")) {
      await run("ALTER TABLE channel_videos ADD COLUMN rendered_at INTEGER NOT NULL DEFAULT 0");
      // Dữ liệu cũ: video đã "done" mà mốc b_at khác mốc tạo (tức do app render, không phải nhập sẵn trạng thái done) thì lấy b_at làm lúc render.
      await run("UPDATE channel_videos SET rendered_at = b_at WHERE status_b = 'done' AND b_at > 0 AND b_at != created_at AND rendered_at = 0");
    }
    // API key YouTube (mã hóa). owner_id = id người dùng; 0 = khóa chung của hệ thống do admin đặt.
    await run(`CREATE TABLE IF NOT EXISTS yt_keys (owner_id INTEGER PRIMARY KEY, key_enc TEXT NOT NULL, key_hint TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    await run(`CREATE TABLE IF NOT EXISTS channel_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, actor_id INTEGER, actor_name TEXT,
      owner_id INTEGER, action TEXT NOT NULL, channel_name TEXT, detail TEXT)`);
    await run("CREATE INDEX IF NOT EXISTS idx_chaudit_owner ON channel_audit(owner_id, id DESC)");

    // ==================== VÒNG RENDER (chế độ bán thủ công) ====================
    // Dự án chứa các kênh upload tay (render riêng, không qua Sheet). Theo dõi: thay thumb, lên lịch, lịch tới ngày nào.
    await run(`CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      machine_id TEXT,
      name TEXT NOT NULL,
      description TEXT,
      total_days INTEGER NOT NULL DEFAULT 19,
      videos_per_day INTEGER NOT NULL DEFAULT 3,
      warn_days INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (machine_id) REFERENCES machines(machine_id) ON DELETE SET NULL)`);
    await run("CREATE UNIQUE INDEX IF NOT EXISTS uq_project_name ON projects(user_id, name COLLATE NOCASE)");
    // Thêm cột mới nếu chưa có
    for (const [col, type, def] of [["total_days", "INTEGER", "19"], ["videos_per_day", "INTEGER", "3"], ["cycle_days", "INTEGER", "19"]]) {
      const have = (await all("SELECT name FROM pragma_table_info('projects')")).map((r) => r.name);
      if (!have.includes(col)) await run(`ALTER TABLE projects ADD COLUMN ${col} ${type} NOT NULL DEFAULT ${def}`);
    }
    if (!(await all("SELECT name FROM pragma_table_info('projects')")).some((r) => r.name === "current_day")) await run("ALTER TABLE projects ADD COLUMN current_day INTEGER NOT NULL DEFAULT 1");
    if (!(await all("SELECT name FROM pragma_table_info('projects')")).some((r) => r.name === "round_no")) await run("ALTER TABLE projects ADD COLUMN round_no INTEGER NOT NULL DEFAULT 1");
    if (!(await all("SELECT name FROM pragma_table_info('projects')")).some((r) => r.name === "last_render_at")) await run("ALTER TABLE projects ADD COLUMN last_render_at TEXT");
    // Cấu hình render DÙNG CHUNG của mẻ (JSON): kiểu render, độ mờ, chroma key... Đường dẫn/khóa API/proxy KHÔNG bao giờ lưu ở đây.
    if (!(await all("SELECT name FROM pragma_table_info('projects')")).some((r) => r.name === "render_json")) await run("ALTER TABLE projects ADD COLUMN render_json TEXT");
    // Cài đặt riêng của từng hành động (render/thumb/schedule) và kết quả lần chạy gần nhất của mỗi hành động: app là nơi ghi, web chỉ xem
    for (const col of ["actions_json", "runs_json"]) {
      if (!(await all("SELECT name FROM pragma_table_info('projects')")).some((r) => r.name === col)) await run(`ALTER TABLE projects ADD COLUMN ${col} TEXT`);
    }

    // Kênh trong dự án (bán thủ công): chỉ cần tên + GPM profile, không cần config render/URLs
    await run(`CREATE TABLE IF NOT EXISTS project_channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      gpm_profile_id TEXT,
      proxy TEXT,
      scheduled_until TEXT,
      current_day INTEGER,
      last_task TEXT,
      last_task_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE)`);
    await run("CREATE UNIQUE INDEX IF NOT EXISTS uq_projch_name ON project_channels(project_id, name COLLATE NOCASE)");
    // Thêm cột current_day nếu chưa có
    const projChCols = (await all("SELECT name FROM pragma_table_info('project_channels')")).map((r) => r.name);
    if (!projChCols.includes("current_day")) await run("ALTER TABLE project_channels ADD COLUMN current_day INTEGER");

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
  const WEB_EDIT = process.env.WEB_EDIT === "1";
  const needWrite = (req, res, next) => {
    const a = access(req);
    if (!a.manageAll && !a.manageOwn) return res.status(403).json({ message: "Bạn chưa được cấp quyền sửa cấu hình kênh" });
    if (!WEB_EDIT) return res.status(403).json({ message: "Cấu hình kênh và mẻ được sửa trong app trên máy. Web chỉ để theo dõi.", code: "web-readonly" });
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
  // host:port (chữ thường) của một URL proxy, để ghép với kho proxy của nhà cung cấp
  const hostPortOf = (url) => { const p = S.splitProxy(url); return p ? `${p.host}:${p.port}`.toLowerCase() : ""; };
  // Hạn proxy theo từng CHỦ: mỗi người chỉ nhìn thấy kho của nhà cung cấp của chính mình (cộng nhà cung cấp chung dùng làm dự phòng).
  async function expiryMap() {
    const rows = await all(`SELECT pp.addr, pp.ip, pp.expires_at AS e, p.name AS prov, p.owner_id AS owner FROM provider_proxies pp
      JOIN proxy_providers p ON p.id = pp.provider_id WHERE pp.expires_at IS NOT NULL`);
    const cache = new Map();
    const forUser = (userId) => {
      if (cache.has(userId)) return cache.get(userId);
      // riêng trước, chung sau; trong cùng một loại lấy hạn muộn nhất
      const best = new Map(); // addr -> { at, prov, rank, ip }
      for (const r of rows) {
        if (r.owner !== 0 && r.owner !== userId) continue;
        const rank = r.owner === 0 ? 1 : 0, key = String(r.addr).toLowerCase(), cur = best.get(key);
        if (!cur || rank < cur.rank || (rank === cur.rank && r.e > cur.at)) best.set(key, { at: r.e, prov: r.prov, rank, ip: r.ip });
      }
      const byAddr = new Map([...best].map(([k, v]) => [k, { at: v.at, prov: v.prov }]));
      const ipCount = new Map();
      for (const v of best.values()) ipCount.set(v.ip, (ipCount.get(v.ip) || 0) + 1);
      const byIp = new Map([...best.values()].filter((v) => ipCount.get(v.ip) === 1).map((v) => [v.ip, { at: v.at, prov: v.prov }])); // chỉ khi IP không mơ hồ
      const m = { byAddr, byIp }; cache.set(userId, m); return m;
    };
    return { forUser };
  }
  const EMPTY_EXP = { byAddr: new Map(), byIp: new Map() };
  const expiryOf = (exp, hp, userId) => {
    if (!hp) return null;
    const m = exp && exp.forUser ? exp.forUser(userId) : EMPTY_EXP;
    return m.byAddr.get(hp) || m.byIp.get(hp.split(":")[0]) || null;
  };
  // Trạng thái tra hạn trong bộ nhớ: addr -> { state: "searching" | "notfound", at }
  const lookups = new Map();
  const daysLeft = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? Math.ceil((t - Date.now()) / 86400000) : null; };
  const present = (row, dups, exp = null) => {
    const rec = rowToRec(row);
    const warnings = S.checkChannel(rec);
    // Hạn proxy lấy từ nhà cung cấp đã kết nối (ghép theo ip:port), giống cột "hết hạn" của proxy trong Giám sát
    const hp = rec.proxy ? hostPortOf(rec.proxy) : "";
    const live = expiryOf(exp, hp, row.user_id);
    const proxyExpiresAt = live ? live.at : row.proxy_exp_at || null;
    const proxyExpiryProvider = live ? live.prov : row.proxy_exp_prov || "";
    const lk = hp ? lookups.get(`${row.user_id}:${hp}`) : null;
    const proxyExpiryState = !rec.proxy ? "none" : proxyExpiresAt ? "known" : lk && lk.state === "searching" ? "searching" : lk && lk.state === "notfound" ? "notfound" : "unknown";
    const proxyDaysLeft = proxyExpiresAt ? daysLeft(proxyExpiresAt) : null;
    if (rec.proxy && rec.enabled && proxyDaysLeft !== null) {
      if (proxyDaysLeft <= 0) warnings.push({ field: "proxy", message: "Proxy đã hết hạn" });
      else if (proxyDaysLeft <= 3) warnings.push({ field: "proxy", message: `Proxy chỉ còn ${proxyDaysLeft} ngày` });
    }
    if (rec.gpmProfileId && dups.has(`${rec.userId}:${rec.gpmProfileId}`)) warnings.push({ field: "gpmProfileId", message: "Trùng GPM Profile ID với một kênh khác" });
    // today: số video đã up HÔM NAY (giờ Việt Nam); perDay: số video cấu hình mỗi ngày; errors: video đang ở trạng thái lỗi/bỏ qua
    const videoStats = { total: row.v_total | 0, posted: row.v_posted | 0, waiting: row.v_wait | 0, fresh: row.v_new | 0, today: row.v_today | 0, errors: row.v_err | 0, perDay: rec.videosPerDay | 0 };
    return { ...rec, videoStats, proxyExpiryState, proxyExpiryProvider, proxyExpiresAt, proxyDaysLeft, ownerUsername: row.owner_username || "", ownerName: row.owner_name || "", machineNote: row.machine_note || "", machineHostname: row.machine_hostname || "", warnings };
  };
  const SELECT_JOIN = `SELECT c.*, u.username AS owner_username, u.display_name AS owner_name, m.note AS machine_note, m.hostname AS machine_hostname,
      (SELECT COUNT(*) FROM channel_videos v WHERE v.channel_id = c.id) AS v_total,
      (SELECT COUNT(*) FROM channel_videos v WHERE v.channel_id = c.id AND v.status_c LIKE '✅%') AS v_posted,
      (SELECT COUNT(*) FROM channel_videos v WHERE v.channel_id = c.id AND v.status_b = 'done' AND v.status_c = '') AS v_wait,
      (SELECT COUNT(*) FROM channel_videos v WHERE v.channel_id = c.id AND v.status_b = '') AS v_new,
      (SELECT COUNT(*) FROM channel_videos v WHERE v.channel_id = c.id AND v.status_c LIKE '✅%' AND v.posted_at >= (strftime('%s','now','+7 hours','start of day','-7 hours') * 1000)) AS v_today,
      (SELECT COUNT(*) FROM channel_videos v WHERE v.channel_id = c.id AND (v.status_b LIKE 'lỗi%' OR v.status_b LIKE 'bỏ qua%' OR v.status_c LIKE '❌%' OR v.status_c LIKE 'bỏ qua%')) AS v_err
    FROM channel_configs c JOIN users u ON u.id = c.user_id LEFT JOIN machines m ON m.machine_id = c.machine_id`;
  async function one(id) {
    const row = await get(`${SELECT_JOIN} WHERE c.id = ?`, [id]);
    return row ? present(row, await dupSet(), await expiryMap()) : null;
  }

  app.get("/api/channel-configs", authenticate, needRead, guard(async (req, res) => {
    const where = [], params = [];
    if (!req.ch.all) { where.push("c.user_id = ?"); params.push(req.ch.userId); }
    else if (req.query.userId) { const u = toId(req.query.userId); if (!u) return res.status(400).json({ message: "userId không hợp lệ" }); where.push("c.user_id = ?"); params.push(u); }
    if (req.query.machineId === "none") where.push("c.machine_id IS NULL");
    else if (typeof req.query.machineId === "string" && req.query.machineId) { where.push("c.machine_id = ?"); params.push(req.query.machineId.slice(0, 200)); }
    const rows = await all(`${SELECT_JOIN} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY c.name COLLATE NOCASE LIMIT 2000`, params);
    const dups = await dupSet(), exp = await expiryMap();
    const machineRows = await all(req.ch.all
      ? "SELECT machine_id, user_id, note, hostname, status, last_seen_at, app_version FROM machines ORDER BY created_at"
      : "SELECT machine_id, user_id, note, hostname, status, last_seen_at, app_version FROM machines WHERE user_id = ? ORDER BY created_at", req.ch.all ? [] : [req.ch.userId]);
    const machines = machineRows.map((m) => ({ ...m, online: !!isOnline(m.machine_id) }));
    const out = { channels: rows.map((r) => present(r, dups, exp)), machines, limits: { perUser: MAX_PER_USER, importRows: MAX_IMPORT_ROWS, clone: MAX_CLONE } };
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
    if (rec.proxy) triggerLookup(rec.proxy, owner.id);
    await audit(req, "create", owner.id, rec.name, `Tạo kênh (${rec.renderMode})`);
    notify(owner.id, mm.value);
    res.json(await one(id));
  }, { lock: true }));

  // Tra hạn proxy ở nền (không chặn người dùng): lần lượt từng nhà cung cấp đến khi gặp đúng IP.
  async function storeFound(addr, hit, userId) {
    const WHERE = "user_id = ? AND proxy IS NOT NULL AND lower(CASE WHEN instr(proxy, '://') > 0 THEN substr(proxy, instr(proxy, '://') + 3) ELSE proxy END) = ?";
    await run(`UPDATE channel_configs SET proxy_exp_at = ?, proxy_exp_prov = ? WHERE ${WHERE}`, [hit.expiresAt, hit.providerName || null, userId, addr]);
    // Hạn proxy vừa tra xong: báo cho chủ các kênh dùng proxy này để web hiện hạn ngay
    for (const r of await all(`SELECT DISTINCT user_id, machine_id FROM channel_configs WHERE ${WHERE}`, [userId, addr])) notify(r.user_id, r.machine_id);
  }
  // userId: chủ của kênh. Trạng thái tra theo (chủ, địa chỉ): hai người dùng chung một địa chỉ proxy không dùng chung kết quả tra.
  function triggerLookup(proxyUrl, userId, { force = false } = {}) {
    const addr = proxyUrl ? hostPortOf(proxyUrl) : "";
    if (!addr || userId == null) return;
    const lk = `${userId}:${addr}`, cur = lookups.get(lk);
    if (cur && cur.state === "searching") return;
    if (!force && cur && cur.state === "notfound" && Date.now() - cur.at < 10 * 60000) return; // không hỏi lại dồn dập
    lookups.set(lk, { state: "searching", at: Date.now() });
    Promise.resolve().then(() => lookupExpiry(addr, { force, ownerId: userId })).then(async (hit) => {
      if (hit && hit.expiresAt) { await storeFound(addr, hit, userId); lookups.delete(lk); }
      else lookups.set(lk, { state: "notfound", at: Date.now() });
    }).catch((e) => { log.error("tra hạn proxy:", e?.message || e); lookups.set(lk, { state: "notfound", at: Date.now() }); });
  }
  // Sau mỗi lần đồng bộ nhà cung cấp: cập nhật hạn đã biết cho mọi kênh có proxy (kể cả proxy sau đó bị gỡ khỏi kho vì hết hạn)
  async function refreshExpiries() {
    const exp = await expiryMap();
    const rows = await all("SELECT DISTINCT user_id, proxy FROM channel_configs WHERE proxy IS NOT NULL");
    for (const r of rows) { const hp = hostPortOf(r.proxy); const hit = expiryOf(exp, hp, r.user_id); if (hit) await storeFound(hp, { expiresAt: hit.at, providerName: hit.prov }, r.user_id); }
  }

  // Tra lại hạn proxy ngay (nút "Tra lại"): bỏ qua kho đã lưu, hỏi lần lượt từng nhà cung cấp. Chạy nền, giao diện hỏi lại sau.
  app.post("/api/channel-configs/:id/proxy-expiry", authenticate, needWrite, guard(async (req, res) => {
    const row = await findVisible(toId(req.params.id), req.ch);
    if (!row) return res.status(404).json({ message: "Không tìm thấy kênh" });
    if (!row.proxy) return res.status(400).json({ message: "Kênh chưa có proxy" });
    triggerLookup(row.proxy, row.user_id, { force: true });
    res.status(202).json(await one(row.id));
  }));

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

  // Sửa một kênh. DÙNG CHUNG cho web (PUT /api/channel-configs/:id) và app (PUT /api/app/channel-configs/:id) nên hai đầu
  // chạy cùng một bộ kiểm tra: khoảng giá trị, phiên bản (hai nơi sửa cùng lúc thì người lưu sau được báo), user/mật khẩu proxy, lịch sử.
  // actor: { id, username } ghi vào lịch sử. allowMachine=false: app không được đổi máy.
  async function doUpdate(row, body, actor, { allowMachine = true } = {}) {
    if (body.version !== undefined && Number(body.version) !== row.version) {
      return { code: 409, json: { message: "Kênh này vừa được sửa ở nơi khác. Hãy tải lại rồi sửa tiếp.", code: "version", current: await one(row.id) } };
    }
    const n = S.normalizeInput(body);
    if (n.errors.length) return { code: 400, json: { message: n.errors[0].message, errors: n.errors } };
    let machineId = row.machine_id;
    if (allowMachine && Object.prototype.hasOwnProperty.call(body, "machineId")) {
      const mm = await checkMachine(row.user_id, body.machineId);
      if (mm.error) return { code: 400, json: { message: mm.error } };
      machineId = mm.value;
    }
    const before = rowToRec(row), after = S.buildRecord(before, n.value);
    const changes = diffRec(before, after);
    const moved = (machineId || null) !== (row.machine_id || null);
    const proxyChanged = hostPortOf(after.proxy || "") !== hostPortOf(row.proxy || "");
    if (!changes.length && !moved) { if (after.proxy) triggerLookup(after.proxy, row.user_id); return { code: 200, json: await one(row.id) }; }
    try { await updateRec(row.id, machineId, after); }
    catch (e) { if (isUnique(e)) return { code: 409, json: { message: `Tên kênh “${after.name}” đã tồn tại`, code: "name" } }; throw e; }
    if (proxyChanged) { await run("UPDATE channel_configs SET proxy_exp_at = NULL, proxy_exp_prov = NULL WHERE id = ?", [row.id]); }
    if (after.proxy && (proxyChanged || !row.proxy_exp_at)) triggerLookup(after.proxy, row.user_id);
    const parts = changes.slice(0, 8).map((c) => `${c.label}: ${c.from} → ${c.to}`);
    if (changes.length > 8) parts.push(`… +${changes.length - 8} thay đổi`);
    if (moved) parts.push(`Máy: ${row.machine_id || "(chưa gán)"} → ${machineId || "(chưa gán)"}`);
    await audit({ user: actor }, "update", row.user_id, after.name, parts.join("; "));
    notify(row.user_id, row.machine_id, machineId); // cả máy cũ lẫn máy mới khi chuyển máy
    return { code: 200, json: await one(row.id) };
  }

  app.put("/api/channel-configs/:id", authenticate, needWrite, guard(async (req, res) => {
    const row = await findVisible(toId(req.params.id), req.ch);
    if (!row) return res.status(404).json({ message: "Không tìm thấy kênh" });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const r = await doUpdate(row, body, req.user);
    res.status(r.code).json(r.json);
  }, { lock: true }));

  app.delete("/api/channel-configs/:id", authenticate, needWrite, guard(async (req, res) => {
    const row = await findVisible(toId(req.params.id), req.ch);
    if (!row) return res.status(404).json({ message: "Không tìm thấy kênh" });
    await run("DELETE FROM channel_configs WHERE id = ?", [row.id]);
    await audit(req, "delete", row.user_id, row.name, "Xóa cấu hình kênh");
    notify(row.user_id, row.machine_id);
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
      notify(row.user_id, row.machine_id, machineId);
      changed++;
    }
    const what =[...Object.keys(n.value).map(labelOf), ...(hasMachine ? ["Máy"] : [])].join(", ");
    await audit(req, "bulk-update", commonOwner(rows), `${rows.length} kênh`, `Đặt hàng loạt: ${what}`);
    res.json({ changed, total: rows.length });
  }, { lock: true }));

  app.post("/api/channel-configs/bulk-delete", authenticate, needWrite, guard(async (req, res) => {
    const rows = await loadSelected(req, res); if (!rows) return;
    for (const r of rows) await run("DELETE FROM channel_configs WHERE id = ?", [r.id]);
    await audit(req, "bulk-delete", commonOwner(rows), `${rows.length} kênh`, rows.slice(0, 12).map((r) => r.name).join(", "));
    for (const r of rows) notify(r.user_id, r.machine_id);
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
    // Tên chỉ cần không trùng trong CÙNG máy đích.
    const taken = await all("SELECT name FROM channel_configs WHERE user_id = ? AND COALESCE(machine_id, '') = ?", [src.user_id, machineId || ""]);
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
    notify(src.user_id, machineId);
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
    // Tên kênh chỉ duy nhất TRONG MỘT MÁY: có chỉ định máy thì chỉ khớp/xóa kênh của đúng máy đó.
    const scopedRows = machine !== undefined ? existingRows.filter((r) => (r.machine_id || null) === (machine || null)) : existingRows;
    const byName = new Map(scopedRows.map((r) => [r.name.toLowerCase(), r]));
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
        items.push({ ...base, action: changes.length ? "update" : "unchanged", id: ex.id, changes, _rec: after, _row: ex });
      } else {
        const rec = S.buildRecord(null, n.value);
        base.warnings = [...base.warnings, ...S.checkChannel(rec).map((w) => w.message)];
        items.push({ ...base, action: "create", _rec: rec });
      }
    }
    const removals = body.removeMissing === true
      ? scopedRows.filter((r) => !seen.has(r.name.toLowerCase()) && !items.some((i) => i.action === "error" && String(i.name).toLowerCase() === r.name.toLowerCase()))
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
    sanitized: { droppedColumns: p.san.dropped, proxyCredentialsFound: p.san.proxyStripped, proxyUnreadable: p.san.proxyUnreadable },
    items: p.items.map(({ _rec, _row, ...rest }) => rest),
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
    // Nhập file có thể đụng nhiều máy (kể cả kênh vừa bị xóa): báo cho mọi máy đang có kênh của chủ này
    const touched = await all("SELECT DISTINCT machine_id FROM channel_configs WHERE user_id = ?", [ownerId]);
    notify(ownerId, plan.machine, ...touched.map((t) => t.machine_id));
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
    // Web chỉ giữ scheme://host:port của proxy; user/mật khẩu không bao giờ nằm ở đây (app lấy từ GPM profile trên máy)
    const channels = rows.map((r) => ({ ...S.toAppChannel(rowToRec(r)), webId: r.id }));
    const revision = crypto.createHash("sha1").update(JSON.stringify(rows.map((r) => [r.id, r.version]))).digest("hex").slice(0, 16);
    res.set("ETag", `"${revision}"`).set("Cache-Control", "no-cache");
    if (req.headers["if-none-match"] === `"${revision}"`) return res.status(304).end();
    res.json({ revision, machineId: auth.machine.machine_id, channels });
  }));

  // ================================================================ DANH SÁCH VIDEO
  const MAX_VIDEOS = 20000, MAX_VIDEOS_REQ = 5000, MAX_URL = 500, MAX_STATUS = 300, ACTION_IDS = 3000;
  const RETRY_INTENT = "⏸ chờ: đăng lại thủ công"; // đúng chuỗi runner của app dùng để đánh dấu "đăng lại"
  const HEADER_WORDS = /^(url|urls|link|links|video|videos|tên file|ten file|filename|file|nguồn|nguon|source|danh sách)$/i;
  const CTRL = /[\u0000-\u001f\u007f]/g;
  // Trạng thái do app tự sinh có thể chứa lỗi của yt-dlp/ffmpeg (proxy kèm mật khẩu, email): cắt trước khi lưu.
  const scrubStatus = (v) => String(v ?? "").replace(CTRL, " ").replace(/\s+/g, " ").trim()
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/[^\s/@]+@/gi, "$1://***@")
    .replace(/\b((?:\d{1,3}\.){3}\d{1,3}|[a-z0-9-]+(?:\.[a-z0-9-]+)+):(\d{2,5}):[^\s:]+:[^\s:]+/gi, "$1:$2:***:***")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "***@***")
    .slice(0, MAX_STATUS);
  const cleanUrl = (v) => { const s = String(v ?? "").replace(CTRL, " ").trim(); return s && s.length <= MAX_URL ? s : null; };
  const FILTERS = {
    new: "status_b = ''", downloaded: "status_b = 'đã tải'", done: "status_b = 'done'", todo: "status_b = 'done' AND status_c = ''",
    failed: "(status_b LIKE 'lỗi tải:%' OR status_b LIKE 'lỗi render:%')", skipped: "status_b LIKE 'bỏ qua:%'",
    scheduled: "status_c LIKE '✅%'", "upload-error": "status_c LIKE '❌%'", waiting: "status_c LIKE '⏸%'", uploading: "status_c LIKE '⏳%'",
  };
  const filterSql = (key) => (Object.prototype.hasOwnProperty.call(FILTERS, key) ? FILTERS[key] : null);

  // Thêm nhiều video một lượt bằng các câu INSERT nhiều dòng (không dùng giao dịch vì cùng kết nối còn phục vụ việc ghi khác).
  async function insertVideos(channelId, items) {
    const t = Date.now();
    let added = 0;
    for (let i = 0; i < items.length; i += 200) {
      const part = items.slice(i, i + 200);
      const r = await run(
        "INSERT OR IGNORE INTO channel_videos (channel_id, url, status_b, status_c, b_at, c_at, created_at) VALUES " + part.map(() => "(?,?,?,?,?,?,?)").join(","),
        part.flatMap((x) => [channelId, x.url, x.b || "", x.c || "", x.b ? t : 0, x.c ? t : 0, t]));
      added += r.changes;
    }
    return added;
  }
  async function videoSummary(channelId) {
    const cols = Object.entries(FILTERS).map(([k, w]) => "SUM(CASE WHEN " + w + " THEN 1 ELSE 0 END) AS \"" + k + "\"").join(", ");
    const r = await get("SELECT COUNT(*) AS total, " + cols + " FROM channel_videos WHERE channel_id = ?", [channelId]);
    for (const k of Object.keys(r)) r[k] = r[k] | 0;
    return r;
  }
  // Chuẩn bị danh sách mục từ văn bản dán vào hoặc từ bảng: bỏ trống, bỏ trùng, bỏ mục quá dài.
  function prepare(list) {
    const seen = new Set(), items = [];
    let invalid = 0, dup = 0;
    for (const raw of list) {
      const url = cleanUrl(raw.url);
      if (!url) { if (String(raw.url ?? "").trim()) invalid++; continue; }
      if (seen.has(url)) { dup++; continue; }
      seen.add(url); items.push({ url, b: scrubStatus(raw.b), c: scrubStatus(raw.c) });
    }
    return { items, invalid, dup };
  }
  async function guardAdd(channelId, n) {
    if (n > MAX_VIDEOS_REQ) return "Mỗi lần tối đa " + MAX_VIDEOS_REQ + " video";
    const have = (await get("SELECT COUNT(*) AS c FROM channel_videos WHERE channel_id = ?", [channelId])).c;
    if (have + n > MAX_VIDEOS) return "Mỗi kênh tối đa " + MAX_VIDEOS + " video (đang có " + have + ")";
    return null;
  }

  // Thao tác hàng loạt trên video của MỘT kênh (web và app dùng chung): reset | retry-upload | delete, theo ids hoặc theo bộ lọc.
  // Trả { code, json } khi lỗi đầu vào; thành công trả { code: 200, json: { changed }, action, n, label } để bên gọi ghi lịch sử.
  async function videoAction(ch, body) {
    const action = body?.action;
    if (!["reset", "retry-upload", "delete"].includes(action)) return { code: 400, json: { message: "Thao tác không hợp lệ" } };
    const where = ["channel_id = ?"], params = [ch.id];
    let label;
    if (Array.isArray(body.ids)) {
      const ids = [...new Set(body.ids.map(toId).filter(Boolean))];
      if (!ids.length) return { code: 400, json: { message: "Chưa chọn video nào" } };
      if (ids.length > ACTION_IDS) return { code: 400, json: { message: "Mỗi lần tối đa " + ACTION_IDS + " video đã chọn. Hãy dùng bộ lọc để chọn cả nhóm." } };
      where.push("id IN (" + ids.map(() => "?").join(",") + ")"); params.push(...ids); label = ids.length + " video đã chọn";
    } else if (typeof body.filter === "string") {
      const f = body.filter === "all" ? "1=1" : filterSql(body.filter);
      if (!f) return { code: 400, json: { message: "Bộ lọc không hợp lệ" } };
      where.push(f); label = "nhóm “" + body.filter + "”";
    } else return { code: 400, json: { message: "Chưa chọn video" } };
    const w = where.join(" AND "), t = Date.now();
    let n;
    if (action === "delete") n = (await run("DELETE FROM channel_videos WHERE " + w, params)).changes;
    else if (action === "reset") n = (await run("UPDATE channel_videos SET status_b = '', status_c = '', b_at = ?, c_at = ?, rendered_at = 0 WHERE " + w + " AND (status_b != '' OR status_c != '')", [t, t, ...params])).changes;
    else n = (await run("UPDATE channel_videos SET status_c = ?, c_at = ? WHERE " + w + " AND status_b = 'done' AND status_c LIKE '❌%'", [RETRY_INTENT, t, ...params])).changes;
    return { code: 200, json: { changed: n }, action, n, label };
  }
  const ACTION_TEXT = { reset: "Làm lại từ đầu", "retry-upload": "Đăng lại", delete: "Xóa" };

  // Nhập từ bảng (tab Excel của kênh). Dòng đầu là tiêu đề nếu là một từ như "url"/"link". Trả { code, json } (json giống nhau cho web và app).
  async function importRows(ch, rowsIn) {
    let rows = Array.isArray(rowsIn) ? rowsIn : null;
    if (!rows) return { code: 400, json: { message: "Thiếu dữ liệu bảng" } };
    if (rows.length > MAX_VIDEOS_REQ + 1) return { code: 400, json: { message: "Mỗi lần tối đa " + MAX_VIDEOS_REQ + " video" } };
    if (rows.length && Array.isArray(rows[0]) && HEADER_WORDS.test(String(rows[0][0] ?? "").trim())) rows = rows.slice(1);
    const p = prepare(rows.map((r) => (Array.isArray(r) ? { url: r[0], b: r[1], c: r[2] } : { url: r })));
    if (!p.items.length) return { code: 200, json: { added: 0, existing: 0, duplicateInList: p.dup, invalid: p.invalid }, added: 0 };
    const bad = await guardAdd(ch.id, p.items.length); if (bad) return { code: 400, json: { message: bad } };
    const added = await insertVideos(ch.id, p.items);
    return { code: 200, json: { added, existing: p.items.length - added, duplicateInList: p.dup, invalid: p.invalid }, added, existing: p.items.length - added };
  }

  // ---- web: xem
  app.get("/api/channel-configs/:id/videos", authenticate, needRead, guard(async (req, res) => {
    const ch = await findVisible(toId(req.params.id), req.ch);
    if (!ch) return res.status(404).json({ message: "Không tìm thấy kênh" });
    const where = ["channel_id = ?"], params = [ch.id];
    const f = req.query.status ? filterSql(String(req.query.status)) : null;
    if (req.query.status && req.query.status !== "all" && !f) return res.status(400).json({ message: "Bộ lọc không hợp lệ" });
    if (f) where.push(f);
    const q = String(req.query.q || "").trim().slice(0, 200);
    if (q) { where.push("url LIKE ? ESCAPE '\\'"); params.push("%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%"); }
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const total = (await get("SELECT COUNT(*) AS c FROM channel_videos WHERE " + where.join(" AND "), params)).c;
    const rows = await all("SELECT id, url, status_b, status_c FROM channel_videos WHERE " + where.join(" AND ") + " ORDER BY id LIMIT ? OFFSET ?", [...params, limit, offset]);
    res.json({ channel: { id: ch.id, name: ch.name }, summary: await videoSummary(ch.id), total, items: rows.map((r) => ({ id: r.id, url: r.url, status: r.status_b, uploadStatus: r.status_c })) });
  }));

  // ---- web: thêm (dán danh sách)
  app.post("/api/channel-configs/:id/videos", authenticate, needWrite, guard(async (req, res) => {
    const ch = await findVisible(toId(req.params.id), req.ch);
    if (!ch) return res.status(404).json({ message: "Không tìm thấy kênh" });
    const src = Array.isArray(req.body?.urls) ? req.body.urls : typeof req.body?.text === "string" ? req.body.text.split(/\r?\n/) : null;
    if (!src) return res.status(400).json({ message: "Chưa có danh sách video" });
    const p = prepare(src.map((u) => ({ url: u })));
    if (!p.items.length) return res.status(400).json({ message: "Không có video hợp lệ để thêm" });
    const bad = await guardAdd(ch.id, p.items.length); if (bad) return res.status(400).json({ message: bad });
    const added = await insertVideos(ch.id, p.items);
    await audit(req, "videos-add", ch.user_id, ch.name, "Thêm " + added + " video" + (p.items.length - added ? " (" + (p.items.length - added) + " đã có)" : ""));
    notify(ch.user_id, ch.machine_id);
    res.json({ added, existing: p.items.length - added, duplicateInList: p.dup, invalid: p.invalid });
  }, { lock: true }));

  // ---- web: nhập từ bảng (tab của kênh trong Excel). Dòng đầu là tiêu đề nếu là một từ như "url"/"link".
  app.post("/api/channel-configs/:id/videos/import", authenticate, needWrite, guard(async (req, res) => {
    const ch = await findVisible(toId(req.params.id), req.ch);
    if (!ch) return res.status(404).json({ message: "Không tìm thấy kênh" });
    const r = await importRows(ch, req.body?.rows);
    if (r.code === 200 && r.added) {
      await audit(req, "videos-import", ch.user_id, ch.name, "Nhập " + r.added + " video từ file" + (r.existing ? " (" + r.existing + " đã có)" : ""));
      notify(ch.user_id, ch.machine_id);
    }
    res.status(r.code).json(r.json);
  }, { lock: true }));

  // ---- web: thao tác trên video đã chọn hoặc trên cả một nhóm lọc
  app.post("/api/channel-configs/:id/videos/action", authenticate, needWrite, guard(async (req, res) => {
    const ch = await findVisible(toId(req.params.id), req.ch);
    if (!ch) return res.status(404).json({ message: "Không tìm thấy kênh" });
    const r = await videoAction(ch, req.body || {});
    if (r.code !== 200) return res.status(r.code).json(r.json);
    await audit(req, "videos-" + r.action, ch.user_id, ch.name, ACTION_TEXT[r.action] + " " + r.n + " video (" + r.label + ")");
    notify(ch.user_id, ch.machine_id);
    res.json(r.json);
  }, { lock: true }));

  // ---- app (xác thực bằng token đăng nhập của app, chỉ kênh của đúng tài khoản VÀ đúng máy)
  async function appAuth(req, res) {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1];
    if (!token || !verifyAppToken) { res.status(401).json({ message: "Cần đăng nhập" }); return null; }
    const a = await verifyAppToken(token);
    if (!a.ok) { res.status(a.code).json({ message: "Phiên đăng nhập không hợp lệ", reason: a.reason }); return null; }
    return a;
  }
  const appChannel = (a, id) => get("SELECT id, name FROM channel_configs WHERE id = ? AND user_id = ? AND machine_id = ?", [toId(id), a.user.id, a.machine.machine_id]);

  app.get("/api/app/channels/:id/videos", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const ch = await appChannel(a, req.params.id);
    if (!ch) return res.status(404).json({ message: "Kênh không thuộc máy này" });
    // rendered_at nằm trong mã phiên bản: client cũ (đã lưu bản sao chưa có trường này) sẽ nhận bản mới đúng một lần thay vì mãi nhận 304.
    const m = await get("SELECT COUNT(*) AS n, COALESCE(MAX(id),0) AS mid, COALESCE(MAX(b_at),0) AS mb, COALESCE(MAX(c_at),0) AS mc, COALESCE(MAX(rendered_at),0) AS mr, COALESCE(SUM(rendered_at > 0),0) AS nr FROM channel_videos WHERE channel_id = ?", [ch.id]);
    const rev = crypto.createHash("sha1").update([m.n, m.mid, m.mb, m.mc, m.mr, m.nr, "v2"].join(":")).digest("hex").slice(0, 16);
    res.set("ETag", '"' + rev + '"').set("Cache-Control", "no-cache");
    if (req.headers["if-none-match"] === '"' + rev + '"') return res.status(304).end();
    const rows = await all("SELECT id, url, status_b, status_c, rendered_at FROM channel_videos WHERE channel_id = ? ORDER BY id", [ch.id]);
    res.json({ serverTime: Date.now(), revision: rev, rows: rows.map((r) => ({ rowIndex: r.id, url: r.url, status: r.status_b, uploadStatus: r.status_c, renderedAt: r.rendered_at || 0 })) });
  }));

  // Cấu hình kênh dạng đầy đủ (như web) cho màn hình Kênh trong app: chỉ các kênh của đúng tài khoản VÀ đúng máy này.
  app.get("/api/app/channel-configs", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const rows = await all(`${SELECT_JOIN} WHERE c.user_id = ? AND c.machine_id = ? ORDER BY c.name COLLATE NOCASE`, [a.user.id, a.machine.machine_id]);
    const dups = await dupSet(), exp = await expiryMap();
    // Kèm định nghĩa trường để app tự dựng form: máy chủ là nơi duy nhất quyết định có những trường nào (không sao chép sang app nên không lệch)
    const schema = { modes: S.MODES, fields: S.FIELDS.map(({ aliases, ...f }) => f), coreKeys: S.CORE_KEYS };
    res.json({ channels: rows.map((r) => present(r, dups, exp)), machineId: a.machine.machine_id, schema });
  }));

  // Thống kê các kênh của máy này theo ngày (cho tab "Thống kê kênh" trong app). Chỉ kênh của đúng tài khoản VÀ đúng máy.
  // tz = Date.getTimezoneOffset() của người xem (VN = -420): ngày trên biểu đồ theo giờ của người xem, không theo UTC.
  // series[i] = số video đã đăng trong ngày days[i]. Chỉ đếm video app báo đã đăng (posted_at), không đếm video nhập từ file.
  app.get("/api/app/channel-stats", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const daysN = Math.min(Math.max(parseInt(req.query.days, 10) || 14, 1), 90);
    const tzRaw = parseInt(req.query.tz, 10);
    const tz = Number.isInteger(tzRaw) && tzRaw >= -840 && tzRaw <= 840 ? tzRaw : 0;
    const offMs = -tz * 60000;
    const dayOf = (ms) => new Date(ms + offMs).toISOString().slice(0, 10);
    const nowMs = Date.now();
    const days = Array.from({ length: daysN }, (_, i) => dayOf(nowMs - (daysN - 1 - i) * 86400000));
    const fromMs = Date.parse(days[0] + "T00:00:00Z") - offMs; // 00:00 của ngày đầu theo giờ người xem
    const rows = await all(`${SELECT_JOIN} WHERE c.user_id = ? AND c.machine_id = ? ORDER BY c.name COLLATE NOCASE`, [a.user.id, a.machine.machine_id]);
    const dups = await dupSet(), exp = await expiryMap();
    const perDay = await all(
      "SELECT v.channel_id AS cid, strftime('%Y-%m-%d', v.posted_at / 1000 + ?, 'unixepoch') AS d, COUNT(*) AS n FROM channel_videos v JOIN channel_configs c ON c.id = v.channel_id " +
      "WHERE c.user_id = ? AND c.machine_id = ? AND v.status_c LIKE '✅%' AND v.posted_at >= ? GROUP BY v.channel_id, d",
      [Math.round(offMs / 1000), a.user.id, a.machine.machine_id, fromMs]);
    const byCh = new Map();
    for (const r of perDay) { if (!byCh.has(r.cid)) byCh.set(r.cid, new Map()); byCh.get(r.cid).set(r.d, r.n); }
    // Upload lỗi theo kênh + ngày: video đang ở trạng thái "❌…" ở cột upload, tính theo ngày ghi trạng thái lỗi (c_at).
    // Lấy từ trạng thái video (lưu lâu dài) chứ không từ sự kiện vì sự kiện bị dọn định kỳ. Video lỗi rồi đăng lại thành công
    // thì không còn tính là lỗi (đúng với số "Lỗi" trên bảng kênh).
    const errRows = await all(
      "SELECT v.channel_id AS cid, strftime('%Y-%m-%d', v.c_at / 1000 + ?, 'unixepoch') AS d, COUNT(*) AS n FROM channel_videos v JOIN channel_configs c ON c.id = v.channel_id " +
      "WHERE c.user_id = ? AND c.machine_id = ? AND v.status_c LIKE '❌%' AND v.c_at >= ? GROUP BY v.channel_id, d",
      [Math.round(offMs / 1000), a.user.id, a.machine.machine_id, fromMs]);
    const errBy = new Map();
    for (const r of errRows) { if (!errBy.has(r.cid)) errBy.set(r.cid, new Map()); errBy.get(r.cid).set(r.d, r.n); }
    // Lấy scheduled_until từ bảng monitor.channels (snapshot của app) theo machineId + name
    const schedRows = await all("SELECT name, scheduled_until FROM channels WHERE machine_id = ?", [a.machine.machine_id]);
    const schedMap = new Map(schedRows.map((r) => [r.name, r.scheduled_until]));
    const channels = rows.map((r) => {
      const p = present(r, dups, exp), m = byCh.get(r.id), e = errBy.get(r.id);
      const upOk = days.map((d) => (m ? m.get(d) || 0 : 0)), upErr = days.map((d) => (e ? e.get(d) || 0 : 0));
      return {
        id: r.id, name: p.name, enabled: p.enabled, uploadEnabled: p.uploadEnabled, perDay: p.videosPerDay, hasProfile: !!p.gpmProfileId,
        channelUrl: p.channelUrl || "", sourceHandle: p.sourceHandle || "",
        // Chỉ địa chỉ ip:port, không bao giờ có user/mật khẩu
        proxy: p.proxy || "", proxyExpiresAt: p.proxyExpiresAt || null, proxyDaysLeft: p.proxyDaysLeft, proxyProvider: p.proxyExpiryProvider || "", proxyState: p.proxyExpiryState,
        warnings: p.warnings.length, videoStats: p.videoStats,
        series: days.map((d) => (m ? m.get(d) || 0 : 0)),
        uploadOk: upOk, uploadErr: upErr,
        scheduledUntil: schedMap.get(p.name) || null, // ngày kết thúc lịch đăng từ Auto Lên lịch hoặc snapshot
      };
    });
    res.json({ days, serverTime: nowMs, machineId: a.machine.machine_id, channels });
  }));

  // App sửa kênh của máy này. KHÔNG được: đổi máy, đổi chủ, tạo hoặc xóa kênh (làm ở web).
  // Đổi tên được phép (app tự đổi tên thư mục/khoá cục bộ theo tên mới); trùng tên trả 409 như khi tạo.
  app.put("/api/app/channel-configs/:id", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const row = await get("SELECT * FROM channel_configs WHERE id = ? AND user_id = ? AND machine_id = ?", [toId(req.params.id), a.user.id, a.machine.machine_id]);
    if (!row) return res.status(404).json({ message: "Kênh không thuộc máy này" });
    const body = { ...(req.body && typeof req.body === "object" ? req.body : {}) };
    for (const k of ["machineId", "userId", "id"]) delete body[k];
    const r = await doUpdate(row, body, { id: a.user.id, username: `${a.user.username} (app)` }, { allowMachine: false });
    res.status(r.code).json(r.json);
  }, { lock: true }));

  app.post("/api/app/channels/:id/videos", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const ch = await appChannel(a, req.params.id);
    if (!ch) return res.status(404).json({ message: "Kênh không thuộc máy này" });
    const p = prepare((Array.isArray(req.body?.urls) ? req.body.urls : []).map((u) => ({ url: u })));
    if (!p.items.length) return res.json({ added: 0, serverTime: Date.now() });
    const bad = await guardAdd(ch.id, p.items.length); if (bad) return res.status(400).json({ message: bad });
    const addedN = await insertVideos(ch.id, p.items);
    if (addedN) { try { onProgress(a.user.id); } catch (e) { log.error("notify tiến độ:", e?.message || e); } } // chỉ báo web: máy này chính là bên vừa thêm
    res.json({ added: addedN, serverTime: Date.now() });
  }, { lock: true }));

  // Thao tác hàng loạt từ app (Làm lại / Đăng lại / Xóa), cùng logic với web. Chỉ trong kênh của đúng tài khoản VÀ đúng máy này (appChannel).
  app.post("/api/app/channels/:id/videos/action", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const ch = await appChannel(a, req.params.id);
    if (!ch) return res.status(404).json({ message: "Kênh không thuộc máy này" });
    const r = await videoAction(ch, req.body || {});
    if (r.code !== 200) return res.status(r.code).json(r.json);
    await audit({ user: appActor(a) }, "videos-" + r.action, a.user.id, ch.name, ACTION_TEXT[r.action] + " " + r.n + " video (" + r.label + ") trong app");
    if (r.n) notify(a.user.id, a.machine.machine_id);
    res.json(r.json);
  }, { lock: true }));

  // Nhập từ bảng Excel từ app (cột A link, B trạng thái tải/render, C trạng thái upload), cùng logic với web.
  app.post("/api/app/channels/:id/videos/import", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const ch = await appChannel(a, req.params.id);
    if (!ch) return res.status(404).json({ message: "Kênh không thuộc máy này" });
    const r = await importRows(ch, req.body?.rows);
    if (r.code === 200 && r.added) {
      await audit({ user: appActor(a) }, "videos-import", a.user.id, ch.name, "Nhập " + r.added + " video từ file trong app" + (r.existing ? " (" + r.existing + " đã có)" : ""));
      notify(a.user.id, a.machine.machine_id);
    }
    res.status(r.code).json(r.json);
  }, { lock: true }));

  // Ghi trạng thái theo lô (gồm cả lô gửi bù sau khi mất mạng). Mỗi mục: { id, b?, c?, at }.
  // Chỉ ghi khi mốc 'at' không cũ hơn lần ghi gần nhất của cột đó: thao tác "làm lại" trên web (mốc mới hơn) luôn thắng.
  app.post("/api/app/videos/status", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const ups = (Array.isArray(req.body?.updates) ? req.body.updates : []).slice(0, 2000).filter((u) => u && toId(u.id));
    if (!ups.length) return res.json({ applied: 0, stale: 0, rejected: [], serverTime: Date.now() });
    const ids = [...new Set(ups.map((u) => toId(u.id)))];
    const own = new Set((await all(
      "SELECT v.id FROM channel_videos v JOIN channel_configs c ON c.id = v.channel_id WHERE c.user_id = ? AND c.machine_id = ? AND v.id IN (" + ids.map(() => "?").join(",") + ")",
      [a.user.id, a.machine.machine_id, ...ids])).map((r) => r.id));
    const now = Date.now();
    let applied = 0, stale = 0;
    const rejected = [];
    for (const u of ups) {
      const id = toId(u.id);
      if (!own.has(id)) { rejected.push(id); continue; }
      let at = Number(u.at);
      if (!Number.isFinite(at) || at < now - 14 * 86400000 || at > now + 600000) at = now;
      for (const [field, col, atCol] of [["b", "status_b", "b_at"], ["c", "status_c", "c_at"]]) {
        if (typeof u[field] !== "string") continue;
        const val = scrubStatus(u[field]);
        // Lần đầu một video chuyển sang "✅": ghi lại lúc đó (đếm "đã up hôm nay"); đã ✅ sẵn thì giữ mốc cũ
        const r = field === "b" && val === "done"
          ? await run("UPDATE channel_videos SET status_b = ?, b_at = ?, rendered_at = CASE WHEN status_b = 'done' AND rendered_at > 0 THEN rendered_at ELSE ? END WHERE id = ? AND b_at <= ?", [val, at, at, id, at])
          : field === "c" && val.startsWith("✅")
          ? await run("UPDATE channel_videos SET status_c = ?, c_at = ?, posted_at = CASE WHEN status_c LIKE '✅%' THEN posted_at ELSE ? END WHERE id = ? AND c_at <= ?", [val, at, at, id, at])
          : await run("UPDATE channel_videos SET " + col + " = ?, " + atCol + " = ? WHERE id = ? AND " + atCol + " <= ?", [val, at, id, at]);
        if (r.changes) applied++; else stale++;
      }
    }
    if (applied) { try { onProgress(a.user.id); } catch (e) { log.error("notify tiến độ:", e?.message || e); } }
    res.json({ applied, stale, rejected, serverTime: now });
  }, { lock: true }));

  // ================================================================ API KEY YOUTUBE (DÙNG CHUNG) + LẤY URL NGUỒN
  // MỘT khóa dùng chung cho cả hệ thống, do quản trị viên đặt ở tab Cấu hình. Mọi người dùng chỉ việc bấm "Lấy URL nguồn".
  // Khóa không bao giờ rời server: trình duyệt chỉ nhận { set, hint(4 ký tự cuối) }. Lưu mã hóa AES-256-GCM.
  // (owner_id luôn là 0; giữ cột này để không phải đổi cấu trúc bảng.)
  // Mỗi tài khoản có khóa riêng (owner_id = id người dùng). owner_id = 0 là khóa DÙNG CHUNG do quản trị viên đặt, chỉ làm dự phòng
  // cho tài khoản chưa tự đặt khóa (không ai đột ngột mất chức năng). Khóa của người này không bao giờ lộ cho người khác, kể cả admin:
  // giao diện chỉ nhận { set, hint(4 ký tự cuối) }.
  const rowOf = (ownerId) => get("SELECT key_hint, updated_at FROM yt_keys WHERE owner_id = ?", [ownerId]);
  /** Trạng thái khóa của một người dùng: ưu tiên khóa riêng, không có thì xem khóa chung. source: "own" | "shared" | null. */
  async function keyInfo(userId) {
    const own = userId ? await rowOf(userId) : null;
    if (own) return { set: true, source: "own", hint: own.key_hint, updatedAt: own.updated_at };
    const shared = await rowOf(0);
    return shared ? { set: true, source: "shared", hint: shared.key_hint, updatedAt: shared.updated_at } : { set: false, source: null };
  }
  /** Khóa dùng để gọi YouTube thay mặt một người dùng: khóa riêng trước, rồi khóa chung. */
  async function loadKey(userId) {
    for (const owner of [userId, 0]) {
      if (owner == null) continue;
      const r = await get("SELECT key_enc FROM yt_keys WHERE owner_id = ?", [owner]);
      if (!r) continue;
      // Cùng mục đích "youtube" với lúc mã hóa: khóa của mục này không giải mã được khóa của mục khác (nhà cung cấp proxy, Telegram...)
      try { return decryptKey(r.key_enc, "youtube"); } catch { /* đổi SECRETS_KEY làm khóa này hỏng: thử khóa kế tiếp */ }
    }
    return null;
  }
  const perms = (req) => req.user?.permissions || [];
  const canManageShared = (req) => perms(req).includes("youtube:manage");
  const canOwnKey = (req) => canManageShared(req) || perms(req).includes("youtube:own");
  const needOwnKey = (req, res, next) => (canOwnKey(req) ? next() : res.status(403).json({ message: "Bạn chưa được cấp quyền đặt API key YouTube" }));
  const needSharedKey = (req, res, next) => (canManageShared(req) ? next() : res.status(403).json({ message: "Chỉ quản trị viên được cấu hình API key YouTube dùng chung" }));
  const keyView = async (req) => ({
    ...(await keyInfo(req.user.id)), canManage: canOwnKey(req), canManageShared: canManageShared(req),
    shared: canManageShared(req) ? await rowOf(0).then((r) => (r ? { set: true, hint: r.key_hint } : { set: false })) : undefined,
  });

  // Kiểm tra định dạng, thử khóa với YouTube rồi mới lưu: lưu khóa sai chỉ để đến lúc lấy URL mới biết là mất thời gian.
  async function saveKey(req, res, ownerId, label) {
    const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
    if (!YT.validKey(key)) return res.status(400).json({ message: "API key không đúng định dạng (chỉ gồm chữ, số, - và _, dài 20 đến 80 ký tự)" });
    if (req.body?.verify !== false) {
      try { await YT.testKey({ key, fetchImpl }); }
      catch (e) { if (e instanceof YT.YtError && (e.code === "key" || e.code === "forbidden")) return res.status(400).json({ message: e.message }); /* lỗi mạng/quota: vẫn cho lưu */ }
    }
    await run("INSERT INTO yt_keys (owner_id, key_enc, key_hint, updated_at) VALUES (?,?,?,?) ON CONFLICT(owner_id) DO UPDATE SET key_enc=excluded.key_enc, key_hint=excluded.key_hint, updated_at=excluded.updated_at",
      [ownerId, encryptKey(key, "youtube"), key.slice(-4), nowIso()]);
    await audit(req, ownerId ? "youtube-key-set" : "youtube-key-set-shared", ownerId || null, null, "Đặt API key YouTube " + label);
    res.json(await keyView(req));
  }

  // Trạng thái khóa của CHÍNH người đang đăng nhập (kèm khóa chung nếu họ là admin). Ai có quyền xem kênh cũng xem được để biết lấy URL được không.
  app.get("/api/youtube-key", authenticate, guard(async (req, res) => {
    const a = access(req);
    if (!a.readAll && !a.readOwn && !canOwnKey(req)) return res.status(403).json({ message: "Không có quyền" });
    res.json(await keyView(req));
  }));
  // Khóa riêng của tài khoản đang đăng nhập
  app.put("/api/youtube-key", authenticate, needOwnKey, guard((req, res) => saveKey(req, res, req.user.id, "của tài khoản"), { lock: true }));
  app.delete("/api/youtube-key", authenticate, needOwnKey, guard(async (req, res) => {
    await run("DELETE FROM yt_keys WHERE owner_id = ?", [req.user.id]);
    await audit(req, "youtube-key-delete", req.user.id, null, "Xóa API key YouTube của tài khoản");
    res.json(await keyView(req));
  }, { lock: true }));
  // Khóa dùng chung (dự phòng cho tài khoản chưa tự đặt): chỉ quản trị viên
  app.put("/api/youtube-key/shared", authenticate, needSharedKey, guard((req, res) => saveKey(req, res, 0, "dùng chung"), { lock: true }));
  app.delete("/api/youtube-key/shared", authenticate, needSharedKey, guard(async (req, res) => {
    await run("DELETE FROM yt_keys WHERE owner_id = 0");
    await audit(req, "youtube-key-delete-shared", null, null, "Xóa API key YouTube dùng chung");
    res.json(await keyView(req));
  }, { lock: true }));

  // Lấy URL video từ kênh nguồn (@handle của kênh) và thêm vào danh sách của kênh, bỏ video đã có (so theo videoId).
  app.post("/api/channel-configs/:id/source-urls", authenticate, needWrite, guard(async (req, res) => {
    const ch = await findVisible(toId(req.params.id), req.ch);
    if (!ch) return res.status(404).json({ message: "Không tìm thấy kênh" });
    if (ch.video_source === "local") return res.status(400).json({ message: "Kênh này dùng video có sẵn trên máy, không lấy URL từ YouTube." });
    if (!String(ch.source_handle || "").trim()) return res.status(400).json({ message: "Kênh chưa điền “Nguồn kênh chính” (@handle của kênh nguồn)." });
    const sortBy = req.body?.sortBy === "newest" ? "newest" : "views";
    const key = await loadKey(ch.user_id);
    if (!key) return res.status(400).json({ message: NO_KEY_MSG, code: "no-key" });
    let videos;
    try { videos = await YT.fetchSourceVideos({ key, handle: ch.source_handle, sortBy, fetchImpl }); }
    catch (e) {
      if (e instanceof YT.YtError) return res.status(e.status === 429 ? 429 : e.status >= 500 ? 502 : e.status).json({ message: e.message, code: e.code });
      throw e;
    }
    const existing = (await all("SELECT url FROM channel_videos WHERE channel_id = ?", [ch.id])).map((r) => r.url);
    const fresh = YT.pickNewUrls(existing, videos.map((v) => v.url));
    if (fresh.length) {
      const bad = await guardAdd(ch.id, fresh.length); if (bad) return res.status(400).json({ message: bad });
      // Chia lô để một lần lấy kênh rất lớn không vượt giới hạn mỗi lần thêm
      for (let i = 0; i < fresh.length; i += 2000) await insertVideos(ch.id, fresh.slice(i, i + 2000).map((url) => ({ url, b: "", c: "" })));
    }
    await audit(req, "videos-source", ch.user_id, ch.name, "Lấy URL từ " + ch.source_handle + ": thêm " + fresh.length + ", đã có " + (videos.length - fresh.length));
    notify(ch.user_id, ch.machine_id);
    res.json({ added: fresh.length, skipped: videos.length - fresh.length, total: videos.length, });
  }, { lock: true }));

  // ---- app: dùng CHUNG key YouTube trên server (key không bao giờ rời server, app không còn giữ key riêng)
  // Lỗi của YouTube/key được dịch sang thông báo tiếng Việt kèm mã (no-key, key, quota, forbidden...) để app hiện đúng nguyên nhân.
  // Lỗi do YouTube/key dùng mã 424 (Failed Dependency), KHÔNG dùng 401/403/429/5xx: app coi 401/403 là "phiên đăng nhập hết hạn"
  // và 429/5xx là "server bận, thử lại", sẽ hiện sai nguyên nhân. Nguyên nhân thật nằm ở body: { message, code, status }.
  const ytFail = (res, e) => {
    if (e instanceof YT.YtError) return res.status(424).json({ message: e.message, code: e.code, ytStatus: e.status });
    throw e;
  };
  const NO_KEY_MSG = "Tài khoản của bạn chưa có API key YouTube. Hãy thêm ở tab Cài đặt → API key YouTube (hoặc nhờ quản trị viên đặt khóa dùng chung).";
  const NO_KEY = { message: NO_KEY_MSG, code: "no-key" };

  // Số liệu YouTube (sub, view, số video) của các kênh thuộc máy này, dựa vào "Link kênh" của từng kênh.
  app.get("/api/app/youtube-stats", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const key = await loadKey(a.user.id);
    if (!key) return res.status(424).json(NO_KEY);
    const rows = await all("SELECT id, name, channel_url FROM channel_configs WHERE user_id = ? AND machine_id = ? ORDER BY name COLLATE NOCASE", [a.user.id, a.machine.machine_id]);
    const withUrl = rows.filter((r) => String(r.channel_url || "").trim());
    let stats = [];
    try { stats = withUrl.length ? await YT.fetchChannelStats({ key, refs: withUrl.map((r) => r.channel_url), fetchImpl }) : []; }
    catch (e) { return ytFail(res, e); }
    const byId = new Map(withUrl.map((r, i) => [r.id, stats[i]]));
    res.json({
      updatedAt: nowIso(),
      rows: rows.map((r) => {
        const s = byId.get(r.id);
        if (!s) return { id: r.id, name: r.name, noUrl: true };
        if (s.error) return { id: r.id, name: r.name, error: s.error };
        return { id: r.id, name: r.name, subscribers: s.subscribers, views: s.views, videoCount: s.videoCount, hidden: s.hidden };
      }),
    });
  }));

  // Lấy URL từ kênh nguồn cho một kênh của máy này (nút "Lấy URL nguồn" trong app). Cùng quy tắc với bản web.
  app.post("/api/app/channels/:id/source-urls", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const ch = await get("SELECT * FROM channel_configs WHERE id = ? AND user_id = ? AND machine_id = ?", [toId(req.params.id), a.user.id, a.machine.machine_id]);
    if (!ch) return res.status(404).json({ message: "Kênh không thuộc máy này" });
    if (ch.video_source === "local") return res.status(400).json({ message: "Kênh này dùng video có sẵn trên máy, không lấy URL từ YouTube." });
    if (!String(ch.source_handle || "").trim()) return res.status(400).json({ message: "Kênh chưa điền “Nguồn kênh chính” (@handle của kênh nguồn)." });
    const sortBy = req.body?.sortBy === "newest" ? "newest" : "views";
    const key = await loadKey(ch.user_id);
    if (!key) return res.status(424).json(NO_KEY);
    let videos;
    try { videos = await YT.fetchSourceVideos({ key, handle: ch.source_handle, sortBy, fetchImpl }); }
    catch (e) { return ytFail(res, e); }
    const existing = (await all("SELECT url FROM channel_videos WHERE channel_id = ?", [ch.id])).map((r) => r.url);
    const fresh = YT.pickNewUrls(existing, videos.map((v) => v.url));
    if (fresh.length) {
      const bad = await guardAdd(ch.id, fresh.length); if (bad) return res.status(400).json({ message: bad });
      for (let i = 0; i < fresh.length; i += 2000) await insertVideos(ch.id, fresh.slice(i, i + 2000).map((url) => ({ url, b: "", c: "" })));
    }
    await audit({ user: { id: a.user.id, username: `${a.user.username} (app)` } }, "videos-source", ch.user_id, ch.name, "Lấy URL từ " + ch.source_handle + ": thêm " + fresh.length + ", đã có " + (videos.length - fresh.length));
    notify(ch.user_id, ch.machine_id);
    res.json({ added: fresh.length, skipped: videos.length - fresh.length, total: videos.length });
  }, { lock: true }));

  // ==================== API VÒNG RENDER (chế độ bán thủ công) ====================
  // Quyền: dùng lại channels:read / channels:write (không tạo quyền riêng)

  // Danh sách khóa dùng chung phải KHỚP sheet/render-share.js trong app. Server lọc lại để dù app lỗi cũng không lưu đường dẫn/khóa.
  const SHARED_RENDER = new Set(["day", "videos", "videoSpeed", "cycleDays", "renderMode", "opacity", "chromaKeyMode", "chromaKeyColor", "chromaKeySimilarity",
    "keepColorColors", "keepColorCrop", "keepColorHeight", "keepColorYOffset", "keepColorAddDarkLayer", "keepSimilarity", "height", "y_offset", "personEnabled", "personPos", "personScale",
    "bgBlurEnabled", "bgBlur", "mainScale", "mainOpacity", "frameEnabled", "frameScale", "effectEnabled", "effectOpacity", "effectBlend", "effectKeyThreshold",
    "dualFrameMainX", "dualFrameMainY", "dualFrameMainWidth", "dualFrameMainHeight", "dualFrameMainOpacity", "dualFrameSmallX", "dualFrameSmallY", "dualFrameSmallWidth",
    "dualFrameSmallHeight", "dualFrameSmallOpacity", "dualFrameSmallRadius", "dualFrameFrameEnabled", "dualFrameFrameScale"]);
  // Giá trị trông như đường dẫn, URL, khóa Google hoặc JWT thì không lưu (cùng luật với isSecretLooking trong app).
  const secretish = (v) => {
    if (typeof v !== "string") return false;
    const t = v.trim();
    if (!t) return false;
    if (t.includes("://")) return true;                                   // mọi URL (có thể kèm user:pass)
    const sep = String.fromCharCode(92);                                   // dấu gạch ngược
    if (t.charAt(1) === ":" && (t.charAt(2) === sep || t.charAt(2) === "/")) return true; // C:\... hoặc D:/...
    if (t.startsWith(sep + sep) || (t.startsWith("/") && t.indexOf("/", 1) > 0)) return true; // chia sẻ mạng hoặc đường dẫn Unix
    return t.includes("AIza") || t.startsWith("eyJ");                     // khóa Google, JWT
  };
  function cleanRender(input) {
    const out = {};
    if (!input || typeof input !== "object" || Array.isArray(input)) return out;
    for (const [k, v] of Object.entries(input)) {
      if (!SHARED_RENDER.has(k) || secretish(v)) continue;
      if (v === null || typeof v === "boolean" || typeof v === "number") out[k] = v;
      else if (typeof v === "string") out[k] = v.slice(0, 200);
    }
    return out;
  }
  const parseRender = (s) => { try { const o = JSON.parse(s); return o && typeof o === "object" && !Array.isArray(o) ? o : {}; } catch { return {}; } };

  const parseObj = (t) => { try { const o = JSON.parse(t); return o && typeof o === "object" && !Array.isArray(o) ? o : {}; } catch { return {}; } };
  const projectToRec = (r) => ({
    id: r.id, userId: r.user_id, machineId: r.machine_id || null,
    name: r.name, description: r.description || "",
    totalDays: r.total_days ?? 19, videosPerDay: r.videos_per_day ?? 3, cycleDays: r.cycle_days ?? r.total_days ?? 19, warnDays: r.warn_days ?? 1, lastRenderAt: r.last_render_at || null, actions: cleanActionSettings(parseObj(r.actions_json)), runs: parseObj(r.runs_json), currentDay: r.current_day || 1, roundNo: r.round_no || 1, render: parseRender(r.render_json),
    createdAt: r.created_at, updatedAt: r.updated_at,
  });
  const projChToRec = (r) => ({
    id: r.id, projectId: r.project_id, name: r.name,
    gpmProfileId: r.gpm_profile_id || "", proxy: r.proxy || "",
    scheduledUntil: r.scheduled_until || null, currentDay: r.current_day || null,
    lastTask: r.last_task || null, lastTaskAt: r.last_task_at || null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  });

  // --- Máy mà người dùng được chọn khi tạo dự án (đăng ký TRƯỚC /api/projects/:id) ---
  app.get("/api/project-machines", authenticate, needRead, guard(async (req, res) => {
    const rows = await all(req.ch.all
      ? "SELECT machine_id, user_id, note, hostname, status FROM machines ORDER BY created_at"
      : "SELECT machine_id, user_id, note, hostname, status FROM machines WHERE user_id = ? ORDER BY created_at", req.ch.all ? [] : [req.ch.userId]);
    res.json(rows.map((m) => ({ ...m, online: !!isOnline(m.machine_id) })));
  }));

  // --- Danh sách dự án (kèm kênh, để web nhóm theo máy) ---
  app.get("/api/projects", authenticate, needRead, guard(async (req, res) => {
    const where = [], params = [];
    if (!req.ch.all) { where.push("p.user_id = ?"); params.push(req.ch.userId); }
    if (req.query.machineId) { where.push("p.machine_id = ?"); params.push(String(req.query.machineId).slice(0, 200)); }
    const rows = await all(`SELECT p.*, m.note AS machine_note,
        (SELECT COUNT(*) FROM project_channels c WHERE c.project_id = p.id) AS channel_count
      FROM projects p LEFT JOIN machines m ON m.machine_id = p.machine_id
      ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY p.name COLLATE NOCASE`, params);
    const chans = rows.length ? await all(`SELECT * FROM project_channels WHERE project_id IN (${rows.map(() => "?").join(",")}) ORDER BY name COLLATE NOCASE`, rows.map((r) => r.id)) : [];
    const by = new Map();
    for (const c of chans) { if (!by.has(c.project_id)) by.set(c.project_id, []); by.get(c.project_id).push(projChToRec(c)); }
    res.json(rows.map((r) => ({ ...projectToRec(r), machineNote: r.machine_note || "", channelCount: r.channel_count, channels: by.get(r.id) || [] })));
  }));

  // --- Chi tiết một dự án + danh sách kênh ---
  app.get("/api/projects/:id", authenticate, needRead, guard(async (req, res) => {
    const id = toId(req.params.id);
    const where = req.ch.all ? "p.id = ?" : "p.id = ? AND p.user_id = ?";
    const params = req.ch.all ? [id] : [id, req.ch.userId];
    const row = await get(`SELECT p.*, m.note AS machine_note FROM projects p LEFT JOIN machines m ON m.machine_id = p.machine_id WHERE ${where}`, params);
    if (!row) return res.status(404).json({ message: "Không tìm thấy dự án" });
    const channels = await all("SELECT * FROM project_channels WHERE project_id = ? ORDER BY name COLLATE NOCASE", [id]);
    res.json({ ...projectToRec(row), machineNote: row.machine_note || "", channels: channels.map(projChToRec) });
  }));

  // --- Tạo dự án ---
  app.post("/api/projects", authenticate, needWrite, guard(async (req, res) => {
    const name = String(req.body?.name || "").trim().slice(0, 100);
    if (!name) return res.status(400).json({ message: "Tên dự án không được để trống" });
    const machineId = req.body?.machineId ? String(req.body.machineId).slice(0, 200) : null;
    if (!machineId) return res.status(400).json({ message: "Cần chọn máy chạy cho dự án này" });
    // Chủ dự án = chủ của máy (admin tạo dự án cho máy của người khác vẫn đúng chủ); người thường chỉ tạo trên máy của mình
    const mach = await get("SELECT machine_id, user_id FROM machines WHERE machine_id = ?", [machineId]);
    if (!mach || (!req.ch.all && mach.user_id !== req.ch.userId)) return res.status(404).json({ message: "Không tìm thấy máy" });
    if (!mach.user_id) return res.status(400).json({ message: "Máy này chưa gán cho người dùng nào" });
    const userId = mach.user_id;
    const desc = String(req.body?.description || "").slice(0, 500);
    const warnDays = Math.max(0, Math.min(30, parseInt(req.body?.warnDays, 10) || 1));
    const totalDays = Math.max(1, Math.min(365, parseInt(req.body?.totalDays, 10) || 19));
    const perDay = Math.max(1, Math.min(100, parseInt(req.body?.videosPerDay, 10) || 3));
    const ts = nowIso();
    try {
      const r = await run("INSERT INTO projects (user_id, machine_id, name, description, total_days, videos_per_day, warn_days, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
        [userId, machineId, name, desc, totalDays, perDay, warnDays, ts, ts]);
      const row = await get("SELECT * FROM projects WHERE id = ?", [r.lastID]);
      res.status(201).json(projectToRec(row));
    } catch (e) {
      if (isUnique(e)) return res.status(409).json({ message: "Đã có dự án cùng tên" });
      throw e;
    }
  }, { lock: true }));

  // --- Sửa dự án ---
  app.put("/api/projects/:id", authenticate, needWrite, guard(async (req, res) => {
    const id = toId(req.params.id);
    const where = req.ch.all ? "id = ?" : "id = ? AND user_id = ?";
    const params = req.ch.all ? [id] : [id, req.ch.userId];
    const row = await get(`SELECT * FROM projects WHERE ${where}`, params);
    if (!row) return res.status(404).json({ message: "Không tìm thấy dự án" });
    const name = req.body?.name !== undefined ? String(req.body.name).trim().slice(0, 100) : row.name;
    if (!name) return res.status(400).json({ message: "Tên dự án không được để trống" });
    const machineId = req.body?.machineId !== undefined ? (req.body.machineId ? String(req.body.machineId).slice(0, 200) : null) : row.machine_id;
    const desc = req.body?.description !== undefined ? String(req.body.description).slice(0, 500) : row.description;
    if (!machineId) return res.status(400).json({ message: "Cần chọn máy chạy cho dự án này" });
    const warnDays = req.body?.warnDays !== undefined ? Math.max(0, Math.min(30, parseInt(req.body.warnDays, 10) || 1)) : row.warn_days;
    const totalDays = req.body?.totalDays !== undefined ? Math.max(1, Math.min(365, parseInt(req.body.totalDays, 10) || 19)) : row.total_days;
    const perDay = req.body?.videosPerDay !== undefined ? Math.max(1, Math.min(100, parseInt(req.body.videosPerDay, 10) || 3)) : row.videos_per_day;
    try {
      await run("UPDATE projects SET name = ?, machine_id = ?, description = ?, total_days = ?, videos_per_day = ?, warn_days = ?, updated_at = ? WHERE id = ?",
        [name, machineId, desc, totalDays, perDay, warnDays, nowIso(), id]);
      const updated = await get("SELECT * FROM projects WHERE id = ?", [id]);
      res.json(projectToRec(updated));
    } catch (e) {
      if (isUnique(e)) return res.status(409).json({ message: "Đã có dự án cùng tên" });
      throw e;
    }
  }, { lock: true }));

  // --- Xóa dự án ---
  app.delete("/api/projects/:id", authenticate, needWrite, guard(async (req, res) => {
    const id = toId(req.params.id);
    const where = req.ch.all ? "id = ?" : "id = ? AND user_id = ?";
    const params = req.ch.all ? [id] : [id, req.ch.userId];
    const r = await run(`DELETE FROM projects WHERE ${where}`, params);
    if (r.changes === 0) return res.status(404).json({ message: "Không tìm thấy dự án" });
    res.json({ message: "Đã xóa dự án" });
  }, { lock: true }));

  // --- Thêm kênh vào dự án ---
  app.post("/api/projects/:id/channels", authenticate, needWrite, guard(async (req, res) => {
    const projectId = toId(req.params.id);
    const where = req.ch.all ? "id = ?" : "id = ? AND user_id = ?";
    const params = req.ch.all ? [projectId] : [projectId, req.ch.userId];
    const proj = await get(`SELECT * FROM projects WHERE ${where}`, params);
    if (!proj) return res.status(404).json({ message: "Không tìm thấy dự án" });
    const name = String(req.body?.name || "").trim().slice(0, 100);
    if (!name) return res.status(400).json({ message: "Tên kênh không được để trống" });
    const gpmProfileId = String(req.body?.gpmProfileId || "").slice(0, 100);
    const proxy = String(req.body?.proxy || "").slice(0, 200);
    const ts = nowIso();
    try {
      const r = await run("INSERT INTO project_channels (project_id, name, gpm_profile_id, proxy, created_at, updated_at) VALUES (?,?,?,?,?,?)",
        [projectId, name, gpmProfileId || null, proxy || null, ts, ts]);
      const row = await get("SELECT * FROM project_channels WHERE id = ?", [r.lastID]);
      res.status(201).json(projChToRec(row));
    } catch (e) {
      if (isUnique(e)) return res.status(409).json({ message: "Đã có kênh cùng tên trong dự án này" });
      throw e;
    }
  }, { lock: true }));

  // --- Sửa kênh trong dự án ---
  app.put("/api/projects/:projId/channels/:chId", authenticate, needWrite, guard(async (req, res) => {
    const projectId = toId(req.params.projId), chId = toId(req.params.chId);
    const pwhere = req.ch.all ? "id = ?" : "id = ? AND user_id = ?";
    const pparams = req.ch.all ? [projectId] : [projectId, req.ch.userId];
    const proj = await get(`SELECT * FROM projects WHERE ${pwhere}`, pparams);
    if (!proj) return res.status(404).json({ message: "Không tìm thấy dự án" });
    const row = await get("SELECT * FROM project_channels WHERE id = ? AND project_id = ?", [chId, projectId]);
    if (!row) return res.status(404).json({ message: "Không tìm thấy kênh" });
    const name = req.body?.name !== undefined ? String(req.body.name).trim().slice(0, 100) : row.name;
    if (!name) return res.status(400).json({ message: "Tên kênh không được để trống" });
    const gpmProfileId = req.body?.gpmProfileId !== undefined ? String(req.body.gpmProfileId).slice(0, 100) : row.gpm_profile_id;
    const proxy = req.body?.proxy !== undefined ? String(req.body.proxy).slice(0, 200) : row.proxy;
    try {
      await run("UPDATE project_channels SET name = ?, gpm_profile_id = ?, proxy = ?, updated_at = ? WHERE id = ?",
        [name, gpmProfileId || null, proxy || null, nowIso(), chId]);
      const updated = await get("SELECT * FROM project_channels WHERE id = ?", [chId]);
      res.json(projChToRec(updated));
    } catch (e) {
      if (isUnique(e)) return res.status(409).json({ message: "Đã có kênh cùng tên trong dự án này" });
      throw e;
    }
  }, { lock: true }));

  // --- Xóa kênh khỏi dự án ---
  app.delete("/api/projects/:projId/channels/:chId", authenticate, needWrite, guard(async (req, res) => {
    const projectId = toId(req.params.projId), chId = toId(req.params.chId);
    const pwhere = req.ch.all ? "id = ?" : "id = ? AND user_id = ?";
    const pparams = req.ch.all ? [projectId] : [projectId, req.ch.userId];
    const proj = await get(`SELECT * FROM projects WHERE ${pwhere}`, pparams);
    if (!proj) return res.status(404).json({ message: "Không tìm thấy dự án" });
    const r = await run("DELETE FROM project_channels WHERE id = ? AND project_id = ?", [chId, projectId]);
    if (r.changes === 0) return res.status(404).json({ message: "Không tìm thấy kênh" });
    res.json({ message: "Đã xóa kênh" });
  }, { lock: true }));

  // --- App: cập nhật scheduledUntil và lastTask cho kênh dự án (khi chạy Auto lên lịch / thay thumb) ---
  app.post("/api/app/project-channels/update-task", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const channelName = String(req.body?.channelName || "").trim();
    const projectName = String(req.body?.projectName || "").trim();
    if (!channelName) return res.status(400).json({ message: "Thiếu tên kênh" });
    // Tìm kênh trong dự án thuộc user và máy này
    const row = await get(`SELECT c.* FROM project_channels c
      JOIN projects p ON p.id = c.project_id
      WHERE p.user_id = ? AND p.machine_id = ? AND c.name = ? COLLATE NOCASE
      ${projectName ? "AND p.name = ? COLLATE NOCASE" : ""}`,
      projectName ? [a.user.id, a.machine.machine_id, channelName, projectName] : [a.user.id, a.machine.machine_id, channelName]);
    if (!row) return res.json({ found: false }); // Kênh không thuộc dự án nào → bỏ qua (có thể là kênh Sheet)
    const ts = nowIso();
    const scheduledUntil = req.body?.scheduledUntil ? String(req.body.scheduledUntil).slice(0, 30) : null;
    const lastTask = req.body?.lastTask ? String(req.body.lastTask).slice(0, 50) : null;
    // Chỉ cập nhật scheduledUntil nếu mới hơn hiện tại
    if (scheduledUntil) {
      await run(`UPDATE project_channels SET
        scheduled_until = CASE WHEN scheduled_until IS NULL OR scheduled_until < ? THEN ? ELSE scheduled_until END,
        last_task = ?, last_task_at = ?, updated_at = ? WHERE id = ?`,
        [scheduledUntil, scheduledUntil, lastTask, ts, ts, row.id]);
    } else if (lastTask) {
      await run("UPDATE project_channels SET last_task = ?, last_task_at = ?, updated_at = ? WHERE id = ?",
        [lastTask, ts, ts, row.id]);
    }
    res.json({ found: true, updated: true });
  }, { lock: true }));

  // --- App: lấy danh sách dự án + kênh của máy này ---
  app.get("/api/app/projects", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const projects = await all("SELECT * FROM projects WHERE user_id = ? AND machine_id = ? ORDER BY name COLLATE NOCASE", [a.user.id, a.machine.machine_id]);
    const channels = await all(`SELECT c.* FROM project_channels c
      JOIN projects p ON p.id = c.project_id
      WHERE p.user_id = ? AND p.machine_id = ? ORDER BY c.name COLLATE NOCASE`, [a.user.id, a.machine.machine_id]);
    const byProj = new Map();
    for (const c of channels) {
      if (!byProj.has(c.project_id)) byProj.set(c.project_id, []);
      byProj.get(c.project_id).push(projChToRec(c));
    }
    res.json(projects.map((p) => ({ ...projectToRec(p), channels: byProj.get(p.id) || [] })));
  }));

  // ==================== APP LÀ NƠI SỬA CẤU HÌNH ====================
  // App tạo/sửa/xóa kênh Auto và quản lý mẻ qua các API dưới đây (xác thực bằng token của app, chỉ đụng dữ liệu của đúng tài khoản + máy).
  // Web chỉ xem (các API sửa của web đã khóa ở trên).
  const myCount = async (uid) => (await get("SELECT COUNT(*) AS c FROM channel_configs WHERE user_id = ?", [uid])).c;
  const appActor = (a) => ({ id: a.user.id, username: a.user.username + " (app)" });
  const mineCh = (a, id) => get("SELECT * FROM channel_configs WHERE id = ? AND user_id = ? AND machine_id = ?", [toId(id), a.user.id, a.machine.machine_id]);
  const gpmOwner = async (uid, gpm, exceptId = 0) => {
    if (!gpm) return null;
    const ch = await get("SELECT name FROM channel_configs WHERE user_id = ? AND gpm_profile_id = ? AND id <> ?", [uid, gpm, exceptId]);
    if (ch) return { kind: "auto", name: ch.name };
    const bc = await get("SELECT c.name AS cname, p.name AS pname FROM project_channels c JOIN projects p ON p.id = c.project_id WHERE p.user_id = ? AND c.gpm_profile_id = ?", [uid, gpm]);
    return bc ? { kind: "batch", name: bc.pname } : null;
  };

  // Tạo kênh Auto. Một GPM profile chỉ thuộc MỘT nơi (Auto hoặc một mẻ).
  app.post("/api/app/channel-configs", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const n = S.normalizeInput(body, { requireName: true });
    if (n.errors.length) return res.status(400).json({ message: n.errors[0].message, errors: n.errors });
    if ((await myCount(a.user.id)) >= MAX_PER_USER) return res.status(400).json({ message: "Mỗi tài khoản tối đa " + MAX_PER_USER + " kênh" });
    const rec = S.buildRecord(null, n.value);
    const taken = await gpmOwner(a.user.id, rec.gpmProfileId);
    if (taken) return res.status(409).json({ message: taken.kind === "batch" ? "GPM profile này đang ở mẻ “" + taken.name + "”. Một kênh chỉ ở một nơi." : "GPM profile này đang dùng cho kênh “" + taken.name + "”.", code: "gpm-taken" });
    let id;
    try { id = await insertRec(a.user.id, a.machine.machine_id, rec); }
    catch (e) { if (isUnique(e)) return res.status(409).json({ message: "Tên kênh “" + rec.name + "” đã tồn tại" }); throw e; }
    if (rec.proxy) triggerLookup(rec.proxy, a.user.id);
    await audit({ user: appActor(a) }, "create", a.user.id, rec.name, "Tạo kênh trong app (" + rec.renderMode + ")");
    notify(a.user.id, a.machine.machine_id);
    res.status(201).json(await one(id));
  }, { lock: true }));

  // Xóa kênh Auto khỏi máy này (kèm danh sách video của nó)
  app.delete("/api/app/channel-configs/:id", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const row = await mineCh(a, req.params.id);
    if (!row) return res.status(404).json({ message: "Kênh không thuộc máy này" });
    await run("DELETE FROM channel_configs WHERE id = ?", [row.id]);
    await audit({ user: appActor(a) }, "delete", a.user.id, row.name, "Xóa kênh trong app");
    notify(a.user.id, a.machine.machine_id);
    res.json({ message: "OK" });
  }, { lock: true }));

  // Nhập Excel: xem trước (dryRun mặc định) rồi áp dụng. Chỉ vào máy NÀY. Dùng lại đúng bộ kiểm tra và cắt bí mật của bản web.
  app.post("/api/app/channel-configs/import", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const fake = { user: { id: a.user.id, username: a.user.username + " (app)", permissions: [] }, ch: { all: false, userId: a.user.id }, body: { ...(req.body && typeof req.body === "object" ? req.body : {}), userId: a.user.id, machineId: a.machine.machine_id } };
    const dryRun = fake.body.dryRun !== false;
    const plan = await planImport(fake, res);
    if (!plan) return;
    // Không để file Excel cướp GPM profile đang ở mẻ khác
    for (const it of plan.items) {
      if (it.action !== "create" && it.action !== "update") continue;
      const taken = await gpmOwner(a.user.id, it._rec.gpmProfileId, it.id || 0);
      if (taken && taken.kind === "batch") { it.action = "error"; it.errors = ["GPM profile này đang ở mẻ “" + taken.name + "”"]; if (plan.summary.create && !it.id) plan.summary.create--; plan.summary.error++; }
    }
    if (dryRun) return res.json(publicPlan(plan, true));
    for (const it of plan.items) {
      if (it.action === "create") {
        try { it.id = await insertRec(a.user.id, a.machine.machine_id, it._rec); if (it._rec.proxy) triggerLookup(it._rec.proxy, a.user.id); }
        catch (e) { if (isUnique(e)) { it.action = "error"; it.errors = ["Tên kênh đã tồn tại"]; plan.summary.create--; plan.summary.error++; } else throw e; }
      } else if (it.action === "update") await updateRec(it.id, a.machine.machine_id, it._rec);
    }
    for (const r of plan.removals) await run("DELETE FROM channel_configs WHERE id = ? AND machine_id = ?", [r.id, a.machine.machine_id]);
    const sm = plan.summary;
    await audit({ user: appActor(a) }, "import", a.user.id, (sm.create + sm.update + sm.unchanged) + " kênh", "Nhập Excel trong app: " + sm.create + " tạo, " + sm.update + " cập nhật, " + sm.unchanged + " không đổi, " + sm.error + " lỗi, " + sm.remove + " xóa");
    notify(a.user.id, a.machine.machine_id);
    res.json(publicPlan(plan, false));
  }, { lock: true }));

  // ---- Mẻ ----
  const myBatch = (a, id) => get("SELECT * FROM projects WHERE id = ? AND user_id = ? AND machine_id = ?", [toId(id), a.user.id, a.machine.machine_id]);
  const clampN = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const batchOut = async (row) => ({ ...projectToRec(row), channels: (await all("SELECT * FROM project_channels WHERE project_id = ? ORDER BY name COLLATE NOCASE", [row.id])).map(projChToRec) });

  app.get("/api/app/batches", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const rows = await all("SELECT * FROM projects WHERE user_id = ? AND machine_id = ? ORDER BY name COLLATE NOCASE", [a.user.id, a.machine.machine_id]);
    res.json({ batches: await Promise.all(rows.map(batchOut)), machineId: a.machine.machine_id });
  }));

  app.post("/api/app/batches", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const b = req.body && typeof req.body === "object" ? req.body : {};
    const name = String(b.name || "").trim().slice(0, 100);
    if (!name) return res.status(400).json({ message: "Tên mẻ không được để trống" });
    const total = clampN(b.totalDays, 1, 365, 19), ts = nowIso();
    try {
      const r = await run("INSERT INTO projects (user_id, machine_id, name, description, total_days, videos_per_day, cycle_days, warn_days, render_json, actions_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        [a.user.id, a.machine.machine_id, name, String(b.description || "").slice(0, 500), total, clampN(b.videosPerDay, 1, 100, 3), clampN(b.cycleDays, 1, 365, total), clampN(b.warnDays, 0, 30, 1), JSON.stringify(cleanRender(b.render)), JSON.stringify(cleanActionSettings(b.actions)), ts, ts]);
      notify(a.user.id, a.machine.machine_id);
      res.status(201).json(await batchOut(await get("SELECT * FROM projects WHERE id = ?", [r.lastID])));
    } catch (e) { if (isUnique(e)) return res.status(409).json({ message: "Đã có mẻ tên “" + name + "”" }); throw e; }
  }, { lock: true }));

  app.put("/api/app/batches/:id", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const row = await myBatch(a, req.params.id);
    if (!row) return res.status(404).json({ message: "Không tìm thấy mẻ" });
    const b = req.body && typeof req.body === "object" ? req.body : {};
    const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
    const name = has("name") ? String(b.name).trim().slice(0, 100) : row.name;
    if (!name) return res.status(400).json({ message: "Tên mẻ không được để trống" });
    try {
      const curDay = has("currentDay") ? clampN(b.currentDay, 1, has("totalDays") ? clampN(b.totalDays, 1, 365, row.total_days) : row.total_days, row.current_day || 1) : Math.min(row.current_day || 1, has("totalDays") ? clampN(b.totalDays, 1, 365, row.total_days) : row.total_days);
      await run("UPDATE projects SET current_day=?, name=?, description=?, total_days=?, videos_per_day=?, cycle_days=?, warn_days=?, render_json=?, actions_json=?, updated_at=? WHERE id=?",
        [curDay, name, has("description") ? String(b.description || "").slice(0, 500) : row.description, has("totalDays") ? clampN(b.totalDays, 1, 365, row.total_days) : row.total_days,
          has("videosPerDay") ? clampN(b.videosPerDay, 1, 100, row.videos_per_day) : row.videos_per_day, has("cycleDays") ? clampN(b.cycleDays, 1, 365, row.cycle_days) : row.cycle_days,
          has("warnDays") ? clampN(b.warnDays, 0, 30, row.warn_days) : row.warn_days, has("render") ? JSON.stringify(cleanRender(b.render)) : (row.render_json || "{}"),
          has("actions") ? JSON.stringify({ ...parseObj(row.actions_json), ...cleanActionSettings(b.actions) }) : (row.actions_json || "{}"), nowIso(), row.id]);
    } catch (e) { if (isUnique(e)) return res.status(409).json({ message: "Đã có mẻ tên “" + name + "”" }); throw e; }
    notify(a.user.id, a.machine.machine_id);
    res.json(await batchOut(await get("SELECT * FROM projects WHERE id = ?", [row.id])));
  }, { lock: true }));

  app.delete("/api/app/batches/:id", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const row = await myBatch(a, req.params.id);
    if (!row) return res.status(404).json({ message: "Không tìm thấy mẻ" });
    await run("DELETE FROM projects WHERE id = ?", [row.id]);
    notify(a.user.id, a.machine.machine_id);
    res.json({ message: "OK" });
  }, { lock: true }));

  // Thêm kênh vào mẻ theo GPM Profile ID (chọn từ danh sách GPM trong app). Một profile chỉ ở một nơi.
  app.post("/api/app/batches/:id/channels", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const row = await myBatch(a, req.params.id);
    if (!row) return res.status(404).json({ message: "Không tìm thấy mẻ" });
    const gpm = String(req.body?.gpmProfileId || "").trim().slice(0, 100);
    if (!gpm) return res.status(400).json({ message: "Thiếu GPM Profile ID" });
    const taken = await gpmOwner(a.user.id, gpm);
    if (taken) return res.status(409).json({ message: taken.kind === "batch" ? "Kênh này đang ở mẻ “" + taken.name + "”. Xóa khỏi mẻ đó trước." : "Kênh này đang chạy Auto (“" + taken.name + "”). Một kênh chỉ ở một nơi.", code: "gpm-taken" });
    const ts = nowIso();
    await run("INSERT INTO project_channels (project_id, name, gpm_profile_id, created_at, updated_at) VALUES (?,?,?,?,?)", [row.id, String(req.body?.name || gpm).trim().slice(0, 100), gpm, ts, ts]);
    notify(a.user.id, a.machine.machine_id);
    res.status(201).json(await batchOut(row));
  }, { lock: true }));

  // Xóa một kênh khỏi mẻ (mẻ vẫn giữ các kênh còn lại)
  app.delete("/api/app/batches/:id/channels/:gpm", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const row = await myBatch(a, req.params.id);
    if (!row) return res.status(404).json({ message: "Không tìm thấy mẻ" });
    const r = await run("DELETE FROM project_channels WHERE project_id = ? AND gpm_profile_id = ?", [row.id, String(req.params.gpm || "").slice(0, 100)]);
    if (!r.changes) return res.status(404).json({ message: "Kênh không có trong mẻ" });
    notify(a.user.id, a.machine.machine_id);
    res.json(await batchOut(row));
  }, { lock: true }));

  // Ghi mốc "đã render xong" cho mẻ (từ lần render cuối cộng chu kỳ ra hạn render tiếp)
  // App báo trạng thái MỘT hành động của mẻ: running | success | failed | canceled. Web chỉ xem. Mỗi hành động giữ một bản ghi (lần gần nhất).
  app.post("/api/app/batches/:id/action-run", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const row = await myBatch(a, req.params.id);
    if (!row) return res.status(404).json({ message: "Không tìm thấy mẻ" });
    const kind = String(req.body && req.body.kind || "");
    if (!ACTION_KINDS.includes(kind)) return res.status(400).json({ message: "Hành động không hợp lệ" });
    const clean = cleanActionRuns({ [kind]: { status: req.body.status, message: req.body.message, at: req.body.at || nowIso(), day: req.body.day } });
    if (!clean[kind]) return res.status(400).json({ message: "Trạng thái không hợp lệ" });
    const runs = { ...parseObj(row.runs_json), ...clean };
    await run("UPDATE projects SET runs_json = ?, updated_at = ? WHERE id = ?", [JSON.stringify(runs), nowIso(), row.id]);
    notify(a.user.id, a.machine.machine_id);
    res.json(await batchOut(await get("SELECT * FROM projects WHERE id = ?", [row.id])));
  }, { lock: true }));

  app.post("/api/app/batches/:id/rendered", guard(async (req, res) => {
    const a = await appAuth(req, res); if (!a) return;
    const row = await myBatch(a, req.params.id);
    if (!row) return res.status(404).json({ message: "Không tìm thấy mẻ" });
    // Ngày vừa render xong = rendered (nếu app gửi) hoặc current_day hiện tại. Ngày kế tiếp = +1; qua ngày cuối thì về 1 và sang vòng mới.
    const asked = parseInt(req.body && req.body.day, 10);
    const done = Number.isFinite(asked) && asked >= 1 ? Math.min(asked, row.total_days) : (row.current_day || 1);
    const newRound = done >= row.total_days;
    const nextDay = newRound ? 1 : done + 1;
    await run("UPDATE projects SET last_render_at = ?, current_day = ?, round_no = ?, updated_at = ? WHERE id = ?",
      [nowIso(), nextDay, newRound ? (row.round_no || 1) + 1 : (row.round_no || 1), nowIso(), row.id]);
    notify(a.user.id, a.machine.machine_id);
    res.json(await batchOut(await get("SELECT * FROM projects WHERE id = ?", [row.id])));
  }, { lock: true }));

  return { initDb, MAX_PER_USER, refreshExpiries };
};


