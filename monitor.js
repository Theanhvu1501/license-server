// Giám sát: nhận dữ liệu từ app VidMaster (WebSocket, một chiều app -> server) và cung cấp API cho web.
// Web CHỈ xem. Không có lệnh điều khiển nào đi xuống app.
//
// Dữ liệu từ app được coi là KHÔNG tin cậy: mọi trường đều bị ép kiểu và cắt độ dài trước khi lưu.

const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const { computeAlerts, daysLeftOf } = require("./alerts");
const { accountState, machineAllowed } = require("./account-expiry");
const { todayForTz, lastDays, classifyChannels, countStatuses, buildOutput, buildGrowth } = require("./dashboard");

const HEARTBEAT_SEC = 20;
const SNAPSHOT_MIN_SEC = 120;
const MAX_CHANNELS = 500;
const EVENT_KEEP_DAYS = 30;
const EVENT_KEEP_PER_MACHINE = 5000;
const HISTORY_KEEP_DAYS = 90;
const HISTORY_BUCKET_MS = 6 * 3600 * 1000; // mỗi kênh giữ tối đa 1 điểm / 6 giờ: đủ vẽ xu hướng mà DB không phình
const ACTIVITY_KEEP_DAYS = 3;
const ACTIVITY_KEEP_PER_MACHINE = 200;
const STALE_SEC = 90 * 60; // đang chạy mà không có cập nhật quá lâu -> coi là không còn theo dõi được
const LEVELS = new Set(["success", "error", "warning", "info"]);
const NOTIF_LEVELS = ["error", "warning", "success"]; // info (vd "xong một lượt") không đáng làm phiền
const STAGES = ["download", "render", "upload", "thumb", "schedule", "done"];
const STATES = new Set(["active", "waiting", "done", "error"]);
const TASK_OUTCOMES = new Set(["ok", "partial", "error", "skipped"]);
const TASK_KEEP_DAYS = 3;
const TASK_KEEP_PER_MACHINE = 100;
const TASK_GRACE_MS = 45_000; // task đang chạy mà heartbeat không còn liệt kê: chờ chừng này rồi mới coi là gián đoạn (tránh chạy đua với tin start)

// ---------- ép kiểu dữ liệu từ app ----------
const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");
const int = (v) => {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(1e9, Math.trunc(n))) : null;
};
const flag = (v) => (v ? 1 : 0);
const isoOrNull = (v) => {
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
// "socks5://1.2.3.4:1080" -> "1.2.3.4:1080" (chữ thường). Không rút ra được thì null.
const addrOfHostPort = (hp) => {
  const m = /^[a-z0-9]+:\/\/([^/@\s]+:\d{1,5})$/i.exec(String(hp || ""));
  return m ? m[1].toLowerCase() : null;
};
const hashToken = (t) => crypto.createHash("sha256").update(t).digest("hex");
const nowIso = () => new Date().toISOString();
const secSince = (iso, now = Date.now()) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 1000)) : null;
};

module.exports = function createMonitor({ app, run, get, all, authenticate, requirePermission, getPermissions, verifyAppToken, onChannelDone = null, onProxiesSaved = null, log = console }) {
  const conns = new Map(); // machine_id -> ws đang kết nối (nguồn sự thật cho "online")

  // ======================= DB =======================
  async function columns(table) {
    return (await all(`PRAGMA table_info(${table})`)).map((c) => c.name);
  }
  async function addColumns(table, defs) {
    const have = await columns(table);
    for (const [name, type] of defs) if (!have.includes(name)) await run(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }

  async function initDb() {
    await addColumns("machines", [
      ["agent_token_hash", "TEXT"], ["agent_token_hint", "TEXT"], ["agent_token_at", "TEXT"],
      ["last_seen_at", "TEXT"], ["last_snapshot_at", "TEXT"], ["app_version", "TEXT"], ["agent_state", "TEXT"],
      ["agent_session", "TEXT"],
    ]);
    await run("CREATE INDEX IF NOT EXISTS idx_machines_token ON machines(agent_token_hash)");
    await addColumns("users", [["notif_seen_event_id", "INTEGER"]]);

    await run(`CREATE TABLE IF NOT EXISTS channels (
      machine_id TEXT NOT NULL, name TEXT NOT NULL,
      enabled INTEGER, upload_enabled INTEGER, has_gpm INTEGER, post_times TEXT, videos_per_day INTEGER,
      render_mode TEXT, video_source TEXT, source_handle TEXT, channel_url TEXT, proxy_key TEXT,
      urls_total INTEGER, available INTEGER, rendered INTEGER, failed INTEGER, skipped INTEGER,
      scheduled INTEGER, upload_error INTEGER, upload_waiting INTEGER, today_done INTEGER, scheduled_until TEXT,
      subscribers INTEGER, total_views INTEGER, video_count INTEGER, stats_updated_at TEXT,
      last_status TEXT, last_status_at TEXT, updated_at TEXT,
      PRIMARY KEY (machine_id, name),
      FOREIGN KEY (machine_id) REFERENCES machines(machine_id) ON DELETE CASCADE)`);
    await addColumns("channels", [["auto_upload", "INTEGER"]]);

    // Lịch sử lượt xem / sub theo kênh để vẽ biểu đồ tăng trưởng (ảnh chụp của bảng channels chỉ có giá trị mới nhất).
    await run(`CREATE TABLE IF NOT EXISTS channel_history (
      machine_id TEXT NOT NULL, name TEXT NOT NULL, bucket INTEGER NOT NULL, at TEXT NOT NULL,
      total_views INTEGER, subscribers INTEGER,
      PRIMARY KEY (machine_id, name, bucket),
      FOREIGN KEY (machine_id) REFERENCES machines(machine_id) ON DELETE CASCADE)`);
    await run("CREATE INDEX IF NOT EXISTS idx_history_at ON channel_history(at)");

    // expires_at do nhà cung cấp proxy cập nhật (sẽ nối API của bên thứ ba sau); hiện chưa có nguồn nào ghi vào.
    await run(`CREATE TABLE IF NOT EXISTS proxies (
      id INTEGER PRIMARY KEY AUTOINCREMENT, machine_id TEXT NOT NULL, proxy_key TEXT NOT NULL,
      host_port TEXT, proxy_user TEXT, label TEXT, expires_at TEXT, in_use INTEGER DEFAULT 1,
      alive INTEGER, last_error TEXT, last_ip TEXT, last_ms INTEGER, last_checked_at TEXT,
      UNIQUE (machine_id, proxy_key),
      FOREIGN KEY (machine_id) REFERENCES machines(machine_id) ON DELETE CASCADE)`);

    await run(`CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, machine_id TEXT NOT NULL, channel TEXT, level TEXT NOT NULL,
      kind TEXT, message TEXT, created_at TEXT NOT NULL,
      FOREIGN KEY (machine_id) REFERENCES machines(machine_id) ON DELETE CASCADE)`);
    await run("CREATE INDEX IF NOT EXISTS idx_events_machine ON events(machine_id, id DESC)");
    // addr = "ip:port" rút từ host_port, dùng để ghép với kho proxy của nhà cung cấp (app không gửi mật khẩu proxy lên nên không có cách ghép nào khác)
    await addColumns("proxies", [["addr", "TEXT"], ["expires_source", "TEXT"]]);
    await run("CREATE INDEX IF NOT EXISTS idx_proxies_addr ON proxies(addr)");
    await run("UPDATE proxies SET addr = lower(substr(host_port, instr(host_port, '://') + 3)) WHERE addr IS NULL AND host_port LIKE '%://%'");
    // Hạn đã nhập tay ở phiên bản trước (nếu có) được đánh dấu là nhập tay để nhà cung cấp không ghi đè khi chưa biết proxy đó
    await run("UPDATE proxies SET expires_source = 'manual' WHERE expires_at IS NOT NULL AND expires_source IS NULL");

    // Tiến trình từng video: mỗi dòng là một video đang đi qua các bước tải -> render -> upload -> thumbnail -> lịch.
    await run(`CREATE TABLE IF NOT EXISTS activity (
      machine_id TEXT NOT NULL, channel TEXT NOT NULL, key TEXT NOT NULL,
      title TEXT, stage TEXT NOT NULL, state TEXT NOT NULL, detail TEXT, upload INTEGER DEFAULT 1,
      created_at TEXT NOT NULL, stage_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (machine_id, channel, key),
      FOREIGN KEY (machine_id) REFERENCES machines(machine_id) ON DELETE CASCADE)`);
    await run("CREATE INDEX IF NOT EXISTS idx_activity_machine ON activity(machine_id, updated_at DESC)");

    // Tác vụ chạy tay (render, tải, đổi thumbnail, lên lịch...): theo CẢ LƯỢT / theo kênh, không theo từng video.
    await run(`CREATE TABLE IF NOT EXISTS machine_tasks (
      machine_id TEXT NOT NULL, task_id TEXT NOT NULL, key TEXT, label TEXT, started_at TEXT NOT NULL, ended_at TEXT,
      done INTEGER, total INTEGER, channel TEXT, outcome TEXT NOT NULL DEFAULT 'running', summary TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY (machine_id, task_id),
      FOREIGN KEY (machine_id) REFERENCES machines(machine_id) ON DELETE CASCADE)`);
    await run("CREATE INDEX IF NOT EXISTS idx_tasks_machine ON machine_tasks(machine_id, started_at DESC)");
  }

  async function pruneEvents() {
    await run("DELETE FROM events WHERE created_at < ?", [new Date(Date.now() - EVENT_KEEP_DAYS * 86400000).toISOString()]);
    const over = await all("SELECT machine_id FROM events GROUP BY machine_id HAVING COUNT(*) > ?", [EVENT_KEEP_PER_MACHINE]);
    for (const { machine_id } of over) {
      await run("DELETE FROM events WHERE id IN (SELECT id FROM events WHERE machine_id = ? ORDER BY id DESC LIMIT -1 OFFSET ?)", [machine_id, EVENT_KEEP_PER_MACHINE]);
    }
    await run("DELETE FROM channel_history WHERE at < ?", [new Date(Date.now() - HISTORY_KEEP_DAYS * 86400000).toISOString()]);
    await run("DELETE FROM machine_tasks WHERE outcome != 'running' AND updated_at < ?", [new Date(Date.now() - TASK_KEEP_DAYS * 86400000).toISOString()]);
    const manyT = await all("SELECT machine_id FROM machine_tasks GROUP BY machine_id HAVING COUNT(*) > ?", [TASK_KEEP_PER_MACHINE]);
    for (const { machine_id } of manyT) {
      await run("DELETE FROM machine_tasks WHERE rowid IN (SELECT rowid FROM machine_tasks WHERE machine_id = ? ORDER BY started_at DESC LIMIT -1 OFFSET ?)", [machine_id, TASK_KEEP_PER_MACHINE]);
    }
    await run("DELETE FROM activity WHERE updated_at < ?", [new Date(Date.now() - ACTIVITY_KEEP_DAYS * 86400000).toISOString()]);
    const many = await all("SELECT machine_id FROM activity GROUP BY machine_id HAVING COUNT(*) > ?", [ACTIVITY_KEEP_PER_MACHINE]);
    for (const { machine_id } of many) {
      await run(
        "DELETE FROM activity WHERE rowid IN (SELECT rowid FROM activity WHERE machine_id = ? ORDER BY updated_at DESC LIMIT -1 OFFSET ?)",
        [machine_id, ACTIVITY_KEEP_PER_MACHINE]
      );
    }
  }

  // ======================= Nhận dữ liệu từ app =======================
  async function touch(machineId, extra = {}) {
    const sets = ["last_seen_at = ?"], params = [nowIso()];
    for (const [k, v] of Object.entries(extra)) { sets.push(`${k} = ?`); params.push(v); }
    await run(`UPDATE machines SET ${sets.join(", ")} WHERE machine_id = ?`, [...params, machineId]);
  }

  async function applySnapshot(machineId, snap) {
    const list = Array.isArray(snap?.channels) ? snap.channels.slice(0, MAX_CHANNELS) : null;
    if (!list) return;
    const ts = nowIso();
    const names = [];
    const proxySeen = new Map();

    for (const c of list) {
      const name = str(c?.name, 120).trim();
      if (!name || names.includes(name)) continue;
      names.push(name);
      const proxyKey = str(c.proxyKey, 200) || null;
      if (proxyKey) proxySeen.set(proxyKey, { hostPort: str(c.proxyHostPort, 120), user: str(c.proxyUser, 80) });
      const views = int(c.totalViews);
      if (views !== null) {
        await run(
          "INSERT OR REPLACE INTO channel_history (machine_id, name, bucket, at, total_views, subscribers) VALUES (?,?,?,?,?,?)",
          [machineId, name, Math.floor(Date.now() / HISTORY_BUCKET_MS), ts, views, int(c.subscribers)]
        );
      }
      await run(
        `INSERT INTO channels (machine_id, name, enabled, upload_enabled, has_gpm, auto_upload, post_times, videos_per_day, render_mode,
           video_source, source_handle, channel_url, proxy_key, urls_total, available, rendered, failed, skipped, scheduled,
           upload_error, upload_waiting, today_done, scheduled_until, subscribers, total_views, video_count, stats_updated_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(machine_id, name) DO UPDATE SET
           enabled=excluded.enabled, upload_enabled=excluded.upload_enabled, has_gpm=excluded.has_gpm, auto_upload=excluded.auto_upload,
           post_times=excluded.post_times, videos_per_day=excluded.videos_per_day, render_mode=excluded.render_mode,
           video_source=excluded.video_source, source_handle=excluded.source_handle, channel_url=excluded.channel_url,
           proxy_key=excluded.proxy_key, urls_total=excluded.urls_total, available=excluded.available, rendered=excluded.rendered,
           failed=excluded.failed, skipped=excluded.skipped, scheduled=excluded.scheduled, upload_error=excluded.upload_error,
           upload_waiting=excluded.upload_waiting, today_done=excluded.today_done, scheduled_until=excluded.scheduled_until,
           subscribers=excluded.subscribers, total_views=excluded.total_views, video_count=excluded.video_count,
           stats_updated_at=excluded.stats_updated_at, updated_at=excluded.updated_at`,
        [machineId, name, flag(c.enabled), flag(c.uploadEnabled), flag(c.hasGpm), c.autoUpload === undefined ? null : flag(c.autoUpload),
          str(c.postTimes, 120), int(c.videosPerDay) ?? 0, str(c.renderMode, 40), str(c.videoSource, 20), str(c.sourceHandle, 120),
          str(c.channelUrl, 300), proxyKey, int(c.urlsTotal), int(c.available), int(c.rendered) ?? 0, int(c.failed) ?? 0,
          int(c.skipped) ?? 0, int(c.scheduled) ?? 0, int(c.uploadError) ?? 0, int(c.uploadWaiting) ?? 0, int(c.todayDone) ?? 0,
          isoOrNull(c.scheduledUntil), int(c.subscribers), int(c.totalViews), int(c.videoCount), str(c.statsUpdatedAt, 40) || null, ts]
      );
    }

    // Kênh đã bị xóa khỏi Sheet thì xóa khỏi web
    const keep = names.length ? `AND name NOT IN (${names.map(() => "?").join(",")})` : "";
    await run(`DELETE FROM channels WHERE machine_id = ? ${keep}`, [machineId, ...names]);
    await run(`DELETE FROM channel_history WHERE machine_id = ? ${keep}`, [machineId, ...names]);

    for (const [key, p] of proxySeen) {
      await run(
        `INSERT INTO proxies (machine_id, proxy_key, host_port, proxy_user, addr, in_use) VALUES (?,?,?,?,?,1)
         ON CONFLICT(machine_id, proxy_key) DO UPDATE SET in_use=1, host_port=excluded.host_port, proxy_user=excluded.proxy_user, addr=excluded.addr`,
        [machineId, key, p.hostPort, p.user, addrOfHostPort(p.hostPort)]
      );
    }
    const keys = [...proxySeen.keys()];
    await run(`UPDATE proxies SET in_use = 0 WHERE machine_id = ? ${keys.length ? `AND proxy_key NOT IN (${keys.map(() => "?").join(",")})` : ""}`, [machineId, ...keys]);
    // Proxy mới/đổi: gán hạn từ kho nhà cung cấp ngay, không đợi lần đồng bộ định kỳ (30 phút)
    if (onProxiesSaved && proxySeen.size) {
      try { await onProxiesSaved(machineId); }
      catch (err) { log.error("onProxiesSaved:", err?.message || err); }
    }

    if (snap.proxyHealth && typeof snap.proxyHealth === "object") {
      for (const [key, h] of Object.entries(snap.proxyHealth).slice(0, MAX_CHANNELS)) {
        if (!proxySeen.has(key) || !h || typeof h !== "object") continue;
        await run(
          "UPDATE proxies SET alive = ?, last_error = ?, last_ip = ?, last_ms = ?, last_checked_at = ? WHERE machine_id = ? AND proxy_key = ?",
          [h.ok ? 1 : 0, h.ok ? null : str(h.error, 200) || "lỗi không rõ", str(h.ip, 45) || null, int(h.ms), isoOrNull(h.at) || ts, machineId, key]
        );
      }
    }
    await touch(machineId, { last_snapshot_at: ts });
  }

  async function addEvent(machineId, e) {
    const message = str(e?.message, 500).trim();
    if (!message) return;
    const level = LEVELS.has(e.level) ? e.level : "info";
    const t = Date.parse(e.at);
    const ok = Number.isFinite(t) && t > Date.now() - 7 * 86400000 && t < Date.now() + 5 * 60000;
    await run(
      "INSERT INTO events (machine_id, channel, level, kind, message, created_at) VALUES (?,?,?,?,?,?)",
      [machineId, str(e.channel, 120) || null, level, str(e.kind, 40) || null, message, ok ? new Date(t).toISOString() : nowIso()]
    );
    // Nếu event có scheduledUntil (từ Auto Lên lịch): cập nhật kênh, lấy giá trị mới nhất (so với snapshot-derived)
    const schedIso = isoOrNull(e.scheduledUntil);
    if (schedIso && str(e.channel, 120)) {
      await run(
        `UPDATE channels SET scheduled_until = CASE
           WHEN scheduled_until IS NULL OR scheduled_until < ? THEN ? ELSE scheduled_until END
         WHERE machine_id = ? AND name = ?`,
        [schedIso, schedIso, machineId, str(e.channel, 120)]
      );
    }
    // Kênh nằm trong một dự án theo mẻ của máy này: ghi lịch tới + tác vụ cuối. Ghép theo Profile ID GPM trước (chắc chắn),
    // không có ID hoặc không khớp thì mới ghép theo tên. Bảng do channels.js tạo; lỗi ở đây không được làm mất sự kiện.
    if (str(e.kind, 40) === "task" && (str(e.channel, 120) || str(e.profileId, 80))) {
      try {
        const label = message.split(":")[0].slice(0, 50), ts2 = nowIso(), pid = str(e.profileId, 80).trim(), nm = str(e.channel, 120);
        const inMachine = "project_id IN (SELECT id FROM projects WHERE machine_id = ?)";
        const set = `UPDATE project_channels SET
             scheduled_until = CASE WHEN ? IS NOT NULL AND (scheduled_until IS NULL OR scheduled_until < ?) THEN ? ELSE scheduled_until END,
             last_task = ?, last_task_at = ?, updated_at = ?`;
        const vals = [schedIso, schedIso, schedIso, level === "error" ? `${label} (lỗi)` : label, ts2, ts2];
        let r = { changes: 0 };
        if (pid) r = await run(`${set} WHERE gpm_profile_id = ? AND ${inMachine}`, [...vals, pid, machineId]);
        if (!r.changes && nm) r = await run(`${set} WHERE name = ? COLLATE NOCASE AND ${inMachine}`, [...vals, nm, machineId]);
      } catch (err) { log.error("project_channels update:", err?.message || err); }
    }
    // "Kênh xong" (tổng kết một kênh): báo thêm cho Telegram. Lỗi ở đây không được làm mất việc ghi sự kiện.
    if (onChannelDone && str(e.kind, 40) === "channel") {
      try { await onChannelDone({ machineId, channel: str(e.channel, 120) || null, level, message }); }
      catch (err) { log.error("onChannelDone:", err?.message || err); }
    }
  }

  // Một video vừa chuyển bước / đổi trạng thái. Tin đến tuần tự trên mỗi kết nối nên đọc-rồi-ghi không bị đua.
  async function applyProgress(machineId, msg) {
    const channel = str(msg.channel, 120).trim();
    const key = str(msg.key, 300).trim() || str(msg.title, 300).trim();
    if (!channel || !key) return;
    const stage = STAGES.includes(msg.stage) ? msg.stage : null; // null = giữ bước hiện tại
    const state = STATES.has(msg.state) ? msg.state : "active";
    const detail = str(msg.detail, 300);
    const title = str(msg.title, 300);
    const ts = nowIso();
    const row = await get("SELECT * FROM activity WHERE machine_id = ? AND channel = ? AND key = ?", [machineId, channel, key]);

    if (!row) {
      await run(
        "INSERT INTO activity (machine_id, channel, key, title, stage, state, detail, upload, created_at, stage_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        [machineId, channel, key, title, stage || "download", state, detail, msg.upload === false ? 0 : 1, ts, ts, ts]
      );
      return;
    }
    // Video đã xong/lỗi mà lại bắt đầu chạy -> lượt mới
    const restart = (row.state === "done" || row.state === "error" || row.state === "interrupted") && (state === "active" || state === "waiting");
    const nextStage = stage || row.stage;
    await run(
      "UPDATE activity SET title = ?, stage = ?, state = ?, detail = ?, upload = ?, created_at = ?, stage_at = ?, updated_at = ? WHERE machine_id = ? AND channel = ? AND key = ?",
      [title || row.title, nextStage, state, detail, msg.upload === undefined ? row.upload : msg.upload === false ? 0 : 1,
        restart ? ts : row.created_at, restart || nextStage !== row.stage ? ts : row.stage_at, ts, machineId, channel, key]
    );
  }

  // Một tin "task" từ app. Mọi trường đều không tin cậy: ép kiểu, cắt độ dài.
  async function applyTask(machineId, msg) {
    const id = str(msg.id, 80).trim();
    if (!id) return;
    const ts = nowIso();
    const total = int(msg.total), done = int(msg.done);
    if (msg.phase === "start") {
      const started = isoOrNull(msg.startedAt);
      const ok = started && Date.parse(started) > Date.now() - 7 * 86400000 && Date.parse(started) < Date.now() + 5 * 60000;
      await run(
        `INSERT INTO machine_tasks (machine_id, task_id, key, label, started_at, done, total, outcome, updated_at) VALUES (?,?,?,?,?,0,?,'running',?)
         ON CONFLICT(machine_id, task_id) DO UPDATE SET label = excluded.label, total = excluded.total, updated_at = excluded.updated_at`,
        [machineId, id, str(msg.key, 60), str(msg.label, 60) || str(msg.key, 60), ok ? started : ts, total, ts]);
    } else if (msg.phase === "progress") {
      await run("UPDATE machine_tasks SET done = COALESCE(?, done), total = COALESCE(?, total), channel = ?, updated_at = ? WHERE machine_id = ? AND task_id = ? AND outcome = 'running'",
        [done, total, str(msg.channel, 120) || null, ts, machineId, id]);
    } else if (msg.phase === "end") {
      const outcome = TASK_OUTCOMES.has(msg.outcome) ? msg.outcome : "error";
      const counts = msg.counts && typeof msg.counts === "object" ? msg.counts : null;
      await run(
        `UPDATE machine_tasks SET outcome = ?, summary = ?, ended_at = ?, updated_at = ?, done = COALESCE(?, done), total = COALESCE(?, total)
         WHERE machine_id = ? AND task_id = ?`,
        [outcome, str(msg.summary, 300), ts, ts, counts ? int(counts.ok) : null, counts ? int(counts.total) : null, machineId, id]);
    }
  }

  // Heartbeat liệt kê các task app còn đang chạy: cái nào server nghĩ đang chạy mà app không còn kể thì coi là gián đoạn
  // (app bị tắt/treo giữa chừng, hoặc tin "end" bị mất). Chỉ làm khi app có gửi danh sách (bản app cũ không gửi thì bỏ qua).
  async function reconcileTasks(machineId, list) {
    if (!Array.isArray(list)) return;
    const live = new Set(list.map((t) => str(t?.id, 80)).filter(Boolean));
    const running = await all("SELECT task_id, updated_at FROM machine_tasks WHERE machine_id = ? AND outcome = 'running'", [machineId]);
    const cutoff = Date.now() - TASK_GRACE_MS;
    for (const t of running) {
      if (live.has(t.task_id)) { await run("UPDATE machine_tasks SET updated_at = ? WHERE machine_id = ? AND task_id = ?", [nowIso(), machineId, t.task_id]); continue; }
      if (Date.parse(t.updated_at) < cutoff) {
        await run("UPDATE machine_tasks SET outcome = 'interrupted', summary = 'Bị gián đoạn giữa chừng', ended_at = ?, updated_at = ? WHERE machine_id = ? AND task_id = ?", [nowIso(), nowIso(), machineId, t.task_id]);
      }
    }
  }

  async function handleMessage(machineId, msg) {
    switch (msg.type) {
      case "status": {
        const s = msg.state && typeof msg.state === "object" ? msg.state : {};
        await touch(machineId, { agent_state: JSON.stringify({ running: !!s.running, watching: !!s.watching, gpm: s.gpm === undefined ? null : !!s.gpm }) });
        await reconcileTasks(machineId, s.tasks);
        break;
      }
      case "task": await applyTask(machineId, msg); await touch(machineId); break;
      case "snapshot": await applySnapshot(machineId, msg); break;
      case "event": await addEvent(machineId, msg); await touch(machineId); break;
      case "progress": await applyProgress(machineId, msg); await touch(machineId); break;
      case "channel_status":
        await run("UPDATE channels SET last_status = ?, last_status_at = ? WHERE machine_id = ? AND name = ?",
          [str(msg.status, 120), nowIso(), machineId, str(msg.channel, 120)]);
        break;
      default: break; // loại lạ: bỏ qua
    }
  }

  // ======================= Đăng ký kết nối (app tự nhận token, không cần nhập tay) =======================
  // Máy chỉ nhận được token khi: đã có license còn hiệu lực VÀ chưa từng nhận token. Mất token (cài lại app)
  // thì admin bấm "Đặt lại kết nối" trên web để máy nhận lại.
  const claimHits = new Map();
  const claimLimited = (ip) => {
    const now = Date.now();
    const hits = (claimHits.get(ip) || []).filter((t) => now - t < 10 * 60000);
    hits.push(now);
    claimHits.set(ip, hits);
    if (claimHits.size > 5000) claimHits.clear();
    return hits.length > 30;
  };

  app.post("/api/agent/claim", async (req, res) => {
    try {
      if (claimLimited(req.ip)) return res.status(429).json({ message: "Too many requests" });
      const machineId = str(req.body?.machineId, 200);
      if (!machineId) return res.status(400).json({ message: "machineId required" });
      // Phải kèm token đăng nhập của app, và token đó phải thuộc đúng máy này. Có mã máy thôi là KHÔNG đủ.
      const appToken = /^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1];
      if (!appToken || !verifyAppToken) return res.status(401).json({ message: "Cần đăng nhập" });
      const auth = await verifyAppToken(appToken);
      if (!auth.ok) return res.status(auth.code).json({ message: "Phiên đăng nhập không hợp lệ", reason: auth.reason });
      if (auth.machine.machine_id !== machineId) return res.status(403).json({ message: "Token không thuộc máy này" });
      const m = await get("SELECT machine_id, status, agent_token_hash FROM machines WHERE machine_id = ?", [machineId]);
      if (!m) return res.status(404).json({ message: "Machine not registered" });
      if (m.status !== "active") return res.status(403).json({ message: "License revoked" });
      if (m.agent_token_hash) return res.status(409).json({ message: "Already connected before" });

      const token = `vmt_${crypto.randomBytes(32).toString("hex")}`;
      // Điều kiện IS NULL làm phép gán nguyên tử: hai yêu cầu cùng lúc chỉ một bên thắng
      const r = await run(
        "UPDATE machines SET agent_token_hash = ?, agent_token_hint = ?, agent_token_at = ? WHERE machine_id = ? AND agent_token_hash IS NULL",
        [hashToken(token), token.slice(-4), nowIso(), machineId]
      );
      if (r.changes === 0) return res.status(409).json({ message: "Already connected before" });
      res.json({ token });
    } catch (e) { log.error("claim error:", e); res.status(500).json({ message: "Claim failed" }); }
  });

  // ======================= WebSocket =======================
  function attach(httpServer) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

    httpServer.on("upgrade", async (req, socket, head) => {
      const reject = (code, text) => { try { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`); } catch {} socket.destroy(); };
      try {
        const pathname = new URL(req.url, "http://x").pathname;
        if (pathname === "/ws/web") return; // kết nối của trình duyệt: realtime.js xử lý
        if (pathname !== "/ws/agent") return reject(404, "Not Found");
        const m = /^Bearer (\S{20,200})$/.exec(req.headers.authorization || "");
        if (!m) return reject(401, "Unauthorized");
        const machine = await get("SELECT machine_id, status, user_id FROM machines WHERE agent_token_hash = ?", [hashToken(m[1])]);
        if (!machine) return reject(401, "Unauthorized");
        const owner = machine.user_id != null ? await get("SELECT role, status, expires_at FROM users WHERE id = ?", [machine.user_id]) : null;
        if (!machineAllowed(machine, owner)) return reject(403, "Forbidden");
        wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, machine.machine_id));
      } catch (e) {
        log.error("ws upgrade error:", e);
        reject(500, "Server Error");
      }
    });

    function onConnection(ws, machineId) {
      let ready = false;
      const helloTimer = setTimeout(() => { if (!ready) ws.close(4002, "hello timeout"); }, 10000);
      ws.isAlive = true;
      ws.on("pong", () => { ws.isAlive = true; });

      // Một token = một kết nối: kết nối mới thay kết nối cũ
      const prev = conns.get(machineId);
      if (prev && prev !== ws) prev.close(4005, "replaced");
      conns.set(machineId, ws);

      let chain = Promise.resolve();
      ws.on("message", (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return ws.close(4006, "bad json"); }
        if (!msg || typeof msg !== "object") return;
        chain = chain.then(async () => {
          if (!ready) {
            if (msg.type !== "hello") return ws.close(4002, "hello required");
            // Token gắn với đúng một máy: copy token sang máy khác sẽ bị từ chối
            if (msg.machineId !== machineId) return ws.close(4003, "machine mismatch");
            ready = true; clearTimeout(helloTimer);
            // App khởi động lại (phiên mới) thì mọi video đang dở của phiên cũ không còn được xử lý nữa.
            // Chỉ đứt mạng rồi nối lại (cùng phiên) thì giữ nguyên.
            const session = str(msg.sessionId, 64);
            const cur = await get("SELECT agent_session FROM machines WHERE machine_id = ?", [machineId]);
            if (session && cur?.agent_session !== session) {
              await run("UPDATE activity SET state = 'interrupted', detail = 'App đã khởi động lại giữa chừng', updated_at = ? WHERE machine_id = ? AND state IN ('active','waiting')", [nowIso(), machineId]);
              await run("UPDATE machine_tasks SET outcome = 'interrupted', summary = 'App đã khởi động lại giữa chừng', ended_at = ?, updated_at = ? WHERE machine_id = ? AND outcome = 'running'", [nowIso(), nowIso(), machineId]);
            }
            await touch(machineId, { app_version: str(msg.appVersion, 40) || null, agent_session: session || null });
            ws.send(JSON.stringify({ type: "welcome", heartbeatSec: HEARTBEAT_SEC, snapshotMinSec: SNAPSHOT_MIN_SEC, serverTime: nowIso() }));
            return;
          }
          await handleMessage(machineId, msg);
        }).catch((e) => log.error(`ws message error [${machineId}]:`, e));
      });

      ws.on("close", () => {
        clearTimeout(helloTimer);
        if (conns.get(machineId) === ws) conns.delete(machineId);
      });
      ws.on("error", () => {});
    }

    const pinger = setInterval(() => {
      for (const ws of wss.clients) {
        if (!ws.isAlive) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch {}
      }
    }, 30000);
    pinger.unref();
    httpServer.on("close", () => { clearInterval(pinger); wss.close(); });
    return wss;
  }

  // ======================= API cho web =======================
  const MACHINE_SELECT = `SELECT m.machine_id, m.note, m.status, m.user_id, m.created_at, m.last_check_at, m.last_seen_at,
      m.last_snapshot_at, m.app_version, m.agent_state, m.agent_token_hint,
      u.username AS owner_username, u.display_name AS owner_name
    FROM machines m LEFT JOIN users u ON m.user_id = u.id`;

  // Phạm vi xem: monitor:read = mọi máy, monitor:read:own = chỉ máy của mình
  function scopeOf(req) {
    const p = req.user.permissions;
    if (p.includes("monitor:read")) return { all: true };
    if (p.includes("monitor:read:own")) return { userId: req.user.id };
    return null;
  }
  function needScope(req, res, next) {
    req.scope = scopeOf(req);
    if (!req.scope) return res.status(403).json({ message: "Forbidden - Insufficient permissions", required: ["monitor:read", "monitor:read:own"] });
    next();
  }
  // Phạm vi cho CHUÔNG THÔNG BÁO (web) và cảnh báo Telegram: luôn chỉ máy của chính người đăng nhập.
  // Admin có monitor:read vẫn xem toàn hệ thống ở màn Giám sát, nhưng không bị đẩy thông báo/tin nhắn của máy người khác.
  // null = không có quyền xem máy nào.
  function ownNotifScope(perms, userId) {
    const p = Array.isArray(perms) ? perms : [];
    return p.includes("monitor:read") || p.includes("monitor:read:own") ? { userId } : null;
  }
  function needOwnScope(req, res, next) {
    req.scope = ownNotifScope(req.user.permissions, req.user.id);
    if (!req.scope) return res.status(403).json({ message: "Forbidden - Insufficient permissions", required: ["monitor:read", "monitor:read:own"] });
    next();
  }
  const scopeSql = (scope, alias = "m") => (scope.all ? ["1=1", []] : [`${alias}.user_id = ?`, [scope.userId]]);

  async function loadData(scope, machineId = null) {
    const [w, p] = scopeSql(scope);
    const mw = machineId ? ` AND m.machine_id = ?` : "";
    const mp = machineId ? [machineId] : [];
    const machines = await all(`${MACHINE_SELECT} WHERE ${w}${mw} ORDER BY m.created_at DESC`, [...p, ...mp]);
    const channels = await all(
      `SELECT c.* FROM channels c JOIN machines m ON m.machine_id = c.machine_id WHERE ${w}${mw} ORDER BY c.name COLLATE NOCASE`, [...p, ...mp]);
    const proxies = await all(
      `SELECT x.* FROM proxies x JOIN machines m ON m.machine_id = x.machine_id WHERE ${w}${mw} ORDER BY x.in_use DESC, x.host_port`, [...p, ...mp]);
    // Lấy ngưỡng cảnh báo từ meta table (admin có thể đặt)
    const warnDaysRow = await get("SELECT value FROM meta WHERE key = 'scheduleWarnDays'");
    const scheduleWarnDays = warnDaysRow?.value ? Number(warnDaysRow.value) : undefined;
    const alertOptions = Number.isFinite(scheduleWarnDays) && scheduleWarnDays >= 0 ? { scheduleWarnDays } : {};
    let batches = [];
    try {
      const rows = await all(
        `SELECT p.id, p.machine_id, p.name, p.warn_days, p.cycle_days, p.last_render_at FROM projects p JOIN machines m ON m.machine_id = p.machine_id WHERE ${w}${mw}`, [...p, ...mp]);
      if (rows.length) {
        const chs = await all(`SELECT project_id, gpm_profile_id, name, scheduled_until FROM project_channels WHERE project_id IN (${rows.map(() => "?").join(",")})`, rows.map((r) => r.id));
        const by = new Map();
        for (const c of chs) { if (!by.has(c.project_id)) by.set(c.project_id, []); by.get(c.project_id).push(c); }
        batches = rows.map((r) => ({ ...r, channels: by.get(r.id) || [] }));
      }
    } catch { /* chưa có bảng mẻ: bỏ qua */ }
    const alerts = computeAlerts({ machines, channels, proxies, batches, options: alertOptions });
    return { machines, channels, proxies, batches, alerts };
  }

  // Tiến trình của các máy trong phạm vi. `live` = đang thật sự chạy (máy online + có cập nhật gần đây).
  async function loadActivity(scope, { machineId = null, limit = 60, onlyLive = false } = {}) {
    const [w, p] = scopeSql(scope);
    const where = [w], params = [...p];
    if (machineId) { where.push("a.machine_id = ?"); params.push(machineId); }
    if (onlyLive) where.push("a.state IN ('active','waiting')");
    const rows = await all(
      `SELECT a.* FROM activity a JOIN machines m ON m.machine_id = a.machine_id WHERE ${where.join(" AND ")}
       ORDER BY CASE WHEN a.state IN ('active','waiting') THEN 0 ELSE 1 END, a.updated_at DESC LIMIT ?`, [...params, limit]);
    const now = Date.now();
    return rows.map((a) => {
      const idle = secSince(a.updated_at, now);
      const running = a.state === "active" || a.state === "waiting";
      return {
        machine_id: a.machine_id, channel: a.channel, key: a.key, title: a.title, stage: a.stage, state: a.state, detail: a.detail,
        upload: a.upload === 0 ? 0 : 1, created_at: a.created_at, stage_at: a.stage_at, updated_at: a.updated_at,
        total_sec: secSince(a.created_at, now), stage_sec: secSince(a.stage_at, now), idle_sec: idle,
        live: running && conns.has(a.machine_id) && idle !== null && idle < STALE_SEC,
      };
    });
  }

  // Task đang chạy chỉ tính là "đang chạy" khi máy còn online và có cập nhật gần đây (heartbeat làm mới updated_at mỗi 20 giây).
  async function loadTasks(scope, { machineId = null, limit = 40 } = {}) {
    const [w, p] = scopeSql(scope);
    const where = [w], params = [...p];
    if (machineId) { where.push("t.machine_id = ?"); params.push(machineId); }
    const rows = await all(
      `SELECT t.* FROM machine_tasks t JOIN machines m ON m.machine_id = t.machine_id WHERE ${where.join(" AND ")}
       ORDER BY CASE WHEN t.outcome = 'running' THEN 0 ELSE 1 END, t.started_at DESC LIMIT ?`, [...params, limit]);
    const now = Date.now();
    return rows.map((t) => ({
      machine_id: t.machine_id, id: t.task_id, key: t.key, label: t.label, outcome: t.outcome, summary: t.summary, channel: t.channel,
      done: t.done, total: t.total, started_at: t.started_at, ended_at: t.ended_at,
      run_sec: secSince(t.started_at, now),
      live: t.outcome === "running" && conns.has(t.machine_id) && (secSince(t.updated_at, now) ?? 1e9) < STALE_SEC,
    }));
  }

  app.get("/api/monitor/tasks", authenticate, needScope, async (req, res) => {
    try { res.json(await loadTasks(req.scope, { machineId: req.query.machineId || null })); }
    catch (e) { log.error("tasks error:", e); res.status(500).json({ message: "Failed to load tasks" }); }
  });

  const parseState = (s) => { try { return JSON.parse(s) || {}; } catch { return {}; } };

  app.get("/api/monitor/overview", authenticate, needScope, async (req, res) => {
    try {
      const { machines, channels, alerts } = await loadData(req.scope);
      const acts = await loadActivity(req.scope, { onlyLive: true, limit: 300 });
      const liveTasks = (await loadTasks(req.scope, { limit: 300 })).filter((t) => t.live);
      const batchRows = await all(`SELECT p.id, p.machine_id, p.name, p.total_days, p.current_day, p.round_no, p.cycle_days, p.warn_days, p.last_render_at, p.runs_json
        FROM projects p JOIN machines m ON m.machine_id = p.machine_id WHERE ${scopeSql(req.scope)[0]}`, scopeSql(req.scope)[1]).catch(() => []);
      const batchChs = batchRows.length ? await all(`SELECT project_id, scheduled_until FROM project_channels WHERE project_id IN (${batchRows.map(() => "?").join(",")})`, batchRows.map((r) => r.id)).catch(() => []) : [];
      const parseRuns = (t) => { try { const o = JSON.parse(t); return o && typeof o === "object" && !Array.isArray(o) ? o : {}; } catch { return {}; } };
      const cfgRows = await all(`SELECT c.machine_id, COUNT(*) AS n FROM channel_configs c JOIN machines m ON m.machine_id = c.machine_id WHERE ${scopeSql(req.scope)[0]} GROUP BY c.machine_id`, scopeSql(req.scope)[1]).catch(() => []);
      const cfgCount = new Map(cfgRows.map((r) => [r.machine_id, r.n]));
      const out = machines.map((m) => {
        const myBatches = batchRows.filter((b) => b.machine_id === m.machine_id).map((b) => {
          const chs = batchChs.filter((c) => c.project_id === b.id), warn = Number.isFinite(Number(b.warn_days)) ? Number(b.warn_days) : 1, now = Date.now();
          const left = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? (t - now) / 86400000 : null; };
          const lefts = chs.map((c) => left(c.scheduled_until)).filter((x) => x !== null);
          const runs = parseRuns(b.runs_json), running = Object.entries(runs).filter(([, r]) => r && r.status === "running").map(([k]) => k);
          return { id: b.id, name: b.name, channels: chs.length, current_day: b.current_day || 1, total_days: b.total_days, round_no: b.round_no || 1, running,
            out: lefts.filter((x) => x <= 0).length, soon: lefts.filter((x) => x > 0 && x <= warn).length, min_left: lefts.length ? Math.min(...lefts) : null };
        });
        const mine = channels.filter((c) => c.machine_id === m.machine_id);
        const on = mine.filter((c) => c.enabled);
        const al = alerts.filter((a) => a.machineId === m.machine_id);
        const st = parseState(m.agent_state);
        const live = acts.filter((a) => a.machine_id === m.machine_id && a.live);
        return {
          machine_id: m.machine_id, note: m.note, license: m.status, owner_name: m.owner_name, owner_username: m.owner_username,
          online: conns.has(m.machine_id), connected_before: !!m.last_seen_at, last_seen_at: m.last_seen_at,
          last_snapshot_at: m.last_snapshot_at, app_version: m.app_version, has_token: !!m.agent_token_hint,
          running: !!st.running, watching: !!st.watching, gpm: st.gpm ?? null,
          channels: mine.length, channels_enabled: on.length, batches: myBatches,
          mode: myBatches.length && (mine.length || cfgCount.get(m.machine_id)) ? "both" : myBatches.length ? "batch" : (mine.length || cfgCount.get(m.machine_id)) ? "auto" : "none",
          today_done: on.reduce((s, c) => s + (c.today_done || 0), 0),
          today_target: on.reduce((s, c) => s + (c.videos_per_day || 0), 0),
          alerts: { error: al.filter((a) => a.severity === "error").length, warning: al.filter((a) => a.severity === "warning").length },
          live_count: live.length,
          tasks: liveTasks.filter((t) => t.machine_id === m.machine_id).slice(0, 3).map(({ id, key, label, done, total, channel, run_sec }) => ({ id, key, label, done, total, channel, run_sec })),
          tasks_count: liveTasks.filter((t) => t.machine_id === m.machine_id).length,
          current: live.slice(0, 3).map(({ channel, title, stage, state, detail, upload, stage_sec, total_sec }) => ({ channel, title, stage, state, detail, upload, stage_sec, total_sec })),
        };
      });
      res.json({
        machines: out,
        totals: {
          machines: out.length, online: out.filter((m) => m.online).length, channels: channels.length,
          running: out.filter((m) => m.live_count > 0 || m.tasks_count > 0).length,
          alerts_error: alerts.filter((a) => a.severity === "error").length,
          alerts_warning: alerts.filter((a) => a.severity === "warning").length,
        },
      });
    } catch (e) { log.error("overview error:", e); res.status(500).json({ message: "Failed to load overview" }); }
  });

  app.get("/api/monitor/activity", authenticate, needScope, async (req, res) => {
    try { res.json(await loadActivity(req.scope, { machineId: req.query.machineId || null, limit: 60 })); }
    catch (e) { log.error("activity error:", e); res.status(500).json({ message: "Failed to load activity" }); }
  });

  app.get("/api/monitor/channels", authenticate, needScope, async (req, res) => {
    try {
      const { machines, channels, proxies, alerts } = await loadData(req.scope, req.query.machineId || null);
      const mById = new Map(machines.map((m) => [m.machine_id, m]));
      const pByKey = new Map(proxies.map((p) => [`${p.machine_id}|${p.proxy_key}`, p]));
      res.json(channels.map((c) => {
        const p = c.proxy_key ? pByKey.get(`${c.machine_id}|${c.proxy_key}`) : null;
        const m = mById.get(c.machine_id);
        return {
          ...c, machine_name: m?.note || c.machine_id, days_left: daysLeftOf(c),
          proxy: p ? { id: p.id, host_port: p.host_port, expires_at: p.expires_at, alive: p.alive } : null,
          alerts: alerts.filter((a) => a.machineId === c.machine_id && a.channel === c.name).map((a) => ({ type: a.type, severity: a.severity })),
        };
      }));
    } catch (e) { log.error("channels error:", e); res.status(500).json({ message: "Failed to load channels" }); }
  });

  app.get("/api/monitor/alerts", authenticate, needScope, async (req, res) => {
    try { res.json((await loadData(req.scope, req.query.machineId || null)).alerts); }
    catch (e) { log.error("alerts error:", e); res.status(500).json({ message: "Failed to load alerts" }); }
  });

  // API lấy/đặt ngưỡng cảnh báo lịch đăng (scheduleWarnDays: số ngày còn lại để cảnh báo, mặc định 1)
  app.get("/api/monitor/settings", authenticate, needScope, async (req, res) => {
    try {
      const warnDaysRow = await get("SELECT value FROM meta WHERE key = 'scheduleWarnDays'");
      const scheduleWarnDays = warnDaysRow?.value ? Number(warnDaysRow.value) : 1; // mặc định 1 ngày
      res.json({ scheduleWarnDays });
    } catch (e) { log.error("settings error:", e); res.status(500).json({ message: "Failed to load settings" }); }
  });
  app.put("/api/monitor/settings", authenticate, requirePermission("monitor:read"), async (req, res) => {
    try {
      const val = Number(req.body?.scheduleWarnDays);
      if (!Number.isFinite(val) || val < 0 || val > 30) return res.status(400).json({ message: "scheduleWarnDays phải từ 0 đến 30" });
      await run("INSERT INTO meta (key, value) VALUES ('scheduleWarnDays', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [String(val)]);
      res.json({ scheduleWarnDays: val });
    } catch (e) { log.error("settings put error:", e); res.status(500).json({ message: "Failed to save settings" }); }
  });

  app.get("/api/monitor/proxies", authenticate, needScope, async (req, res) => {
    try {
      const { machines, channels, proxies } = await loadData(req.scope, req.query.machineId || null);
      const name = new Map(machines.map((m) => [m.machine_id, m.note || m.machine_id]));
      res.json(proxies.map((p) => ({
        id: p.id, machine_id: p.machine_id, machine_name: name.get(p.machine_id), host_port: p.host_port, proxy_user: p.proxy_user,
        expires_at: p.expires_at, expires_source: p.expires_source || null, in_use: p.in_use, alive: p.alive, last_error: p.last_error, last_ip: p.last_ip,
        last_ms: p.last_ms, last_checked_at: p.last_checked_at,
        channels: channels.filter((c) => c.machine_id === p.machine_id && c.proxy_key === p.proxy_key).map((c) => c.name),
      })));
    } catch (e) { log.error("proxies error:", e); res.status(500).json({ message: "Failed to load proxies" }); }
  });

  function eventFilter(req) {
    const [w, p] = scopeSql(req.scope);
    const where = [w], params = [...p];
    if (req.query.machineId) { where.push("e.machine_id = ?"); params.push(String(req.query.machineId)); }
    if (req.query.channel) { where.push("e.channel = ?"); params.push(String(req.query.channel)); }
    const before = Number(req.query.before);
    if (Number.isInteger(before) && before > 0) { where.push("e.id < ?"); params.push(before); }
    return { where, params };
  }
  const EVENT_COLS = `e.id, e.machine_id, COALESCE(m.note, e.machine_id) AS machine_name, e.channel, e.level, e.kind, e.message, e.created_at`;
  const clampLimit = (v, def = 50, max = 100) => Math.min(Math.max(parseInt(v, 10) || def, 1), max);

  app.get("/api/monitor/events", authenticate, needScope, async (req, res) => {
    try {
      const { where, params } = eventFilter(req);
      if (LEVELS.has(req.query.level)) { where.push("e.level = ?"); params.push(req.query.level); }
      const rows = await all(
        `SELECT ${EVENT_COLS} FROM events e JOIN machines m ON m.machine_id = e.machine_id
         WHERE ${where.join(" AND ")} ORDER BY e.id DESC LIMIT ?`, [...params, clampLimit(req.query.limit)]);
      res.json(rows);
    } catch (e) { log.error("events error:", e); res.status(500).json({ message: "Failed to load events" }); }
  });

  // ---- Dashboard tổng quan ----
  // tz = Date.getTimezoneOffset() của trình duyệt (VN = -420): ngày trên biểu đồ phải theo giờ của người xem, không theo UTC của server.
  app.get("/api/monitor/dashboard", authenticate, needScope, async (req, res) => {
    try {
      const nDays = [7, 14, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
      const tzRaw = parseInt(req.query.tz, 10);
      const tz = Number.isInteger(tzRaw) && tzRaw >= -840 && tzRaw <= 840 ? tzRaw : 0;
      const off = -tz; // phút cần cộng vào UTC để ra giờ địa phương
      const modifier = `${off >= 0 ? "+" : "-"}${Math.abs(off)} minutes`;
      const today = todayForTz(tz);
      const days = lastDays(nDays, today);
      const [y, m, d] = days[0].split("-").map(Number);
      const fromIso = new Date(Date.UTC(y, m - 1, d) + tz * 60000).toISOString(); // 00:00 của ngày đầu theo giờ người xem

      const { machines, channels, alerts } = await loadData(req.scope);
      const [w, p] = scopeSql(req.scope);
      const onlineIds = new Set([...conns.keys()]);

      const renderRows = await all(
        `SELECT strftime('%Y-%m-%d', e.created_at, ?) AS day, COUNT(*) AS n FROM events e JOIN machines m ON m.machine_id = e.machine_id
         WHERE ${w} AND e.kind = 'render' AND e.level = 'success' AND e.created_at >= ? GROUP BY day`, [modifier, ...p, fromIso]);
      const eventRows = await all(
        `SELECT strftime('%Y-%m-%d', e.created_at, ?) AS day, e.level AS level, COUNT(*) AS n FROM events e JOIN machines m ON m.machine_id = e.machine_id
         WHERE ${w} AND e.kind = 'upload' AND e.level IN ('success','error') AND e.created_at >= ? GROUP BY day, e.level`, [modifier, ...p, fromIso]);
      const histRows = await all(
        `SELECT h.machine_id, h.name, strftime('%Y-%m-%d', h.at, ?) AS day, h.total_views, h.subscribers FROM channel_history h
         JOIN machines m ON m.machine_id = h.machine_id WHERE ${w} AND h.at >= ? ORDER BY h.at`, [modifier, ...p, fromIso]);

      const classified = classifyChannels({ machines, channels, alerts, onlineIds });
      const statusCounts = countStatuses(classified);
      const enabled = channels.filter((c) => c.enabled);
      const machineName = new Map(machines.map((x) => [x.machine_id, x.note || x.machine_id]));
      const acts = await loadActivity(req.scope, { onlyLive: true, limit: 300 });
      const growth = buildGrowth({
        days, rows: histRows,
        current: channels.map((c) => ({ machine_id: c.machine_id, name: c.name, total_views: c.total_views, subscribers: c.subscribers })),
      });
      const nameOf = new Map(classified.map((c) => [`${c.machine_id}\u0000${c.name}`, c.machine_name]));
      growth.top = growth.top.map((t) => ({ ...t, machine_name: nameOf.get(`${t.machine_id}\u0000${t.name}`) || t.machine_id }));

      res.json({
        range: { days: nDays, from: days[0], to: today, tz },
        kpi: {
          machines: { total: machines.length, online: machines.filter((x) => onlineIds.has(x.machine_id)).length, running: new Set(acts.filter((a) => a.live).map((a) => a.machine_id)).size },
          channels: { total: channels.length, ...statusCounts },
          today: { done: enabled.reduce((s, c) => s + (c.today_done || 0), 0), target: enabled.reduce((s, c) => s + (c.videos_per_day || 0), 0) },
          alerts: { error: alerts.filter((a) => a.severity === "error").length, warning: alerts.filter((a) => a.severity === "warning").length },
        },
        attention: alerts.slice(0, 30).map((a) => ({ ...a, machineName: a.machineName || machineName.get(a.machineId) })),
        attention_total: alerts.length,
        channels: classified,
        output: buildOutput({ days, renderRows, eventRows }),
        growth,
      });
    } catch (e) { log.error("dashboard error:", e); res.status(500).json({ message: "Failed to load dashboard" }); }
  });

  // ---- Thông báo (chuông) ----
  const levelIn = `e.level IN (${NOTIF_LEVELS.map(() => "?").join(",")})`;

  // Lần đầu một người dùng mở chuông: coi mọi sự kiện đã có là đã đọc, để khỏi báo "5000 thông báo mới".
  async function seenIdFor(userId) {
    const u = await get("SELECT notif_seen_event_id AS s FROM users WHERE id = ?", [userId]);
    if (u && (u.s === null || u.s === undefined)) {
      const { id } = await get("SELECT COALESCE(MAX(id), 0) AS id FROM events");
      await run("UPDATE users SET notif_seen_event_id = ? WHERE id = ?", [id, userId]);
      return id;
    }
    return u?.s ?? 0;
  }

  app.get("/api/monitor/notifications", authenticate, needOwnScope, async (req, res) => {
    try {
      const { where, params } = eventFilter(req);
      where.push(levelIn);
      const limit = clampLimit(req.query.limit, 30, 50);
      const items = await all(
        `SELECT ${EVENT_COLS} FROM events e JOIN machines m ON m.machine_id = e.machine_id
         WHERE ${where.join(" AND ")} ORDER BY e.id DESC LIMIT ?`, [...params, ...NOTIF_LEVELS, limit]);
      if (req.query.before) return res.json({ items });

      const seen = await seenIdFor(req.user.id);
      const [w, p] = scopeSql(req.scope);
      const { c: unread } = await get(
        `SELECT COUNT(*) AS c FROM (SELECT 1 FROM events e JOIN machines m ON m.machine_id = e.machine_id
         WHERE ${w} AND ${levelIn} AND e.id > ? LIMIT 100)`, [...p, ...NOTIF_LEVELS, seen]);
      const alerts = (await loadData(req.scope)).alerts;
      res.json({ seen_id: seen, unread, alerts, items });
    } catch (e) { log.error("notifications error:", e); res.status(500).json({ message: "Failed to load notifications" }); }
  });

  app.post("/api/monitor/notifications/seen", authenticate, needOwnScope, async (req, res) => {
    try {
      const { id: max } = await get("SELECT COALESCE(MAX(id), 0) AS id FROM events");
      const asked = Number(req.body?.upTo);
      const upTo = Number.isInteger(asked) && asked > 0 ? Math.min(asked, max) : max;
      await run("UPDATE users SET notif_seen_event_id = MAX(COALESCE(notif_seen_event_id, 0), ?) WHERE id = ?", [upTo, req.user.id]);
      res.json({ message: "OK", seen_id: upTo });
    } catch (e) { log.error("notif seen error:", e); res.status(500).json({ message: "Failed to update" }); }
  });

  // ---- Admin: đặt lại kết nối của máy (cài lại app / mất token) ----
  app.post("/api/admin/machines/reset-agent", authenticate, requirePermission("machines:token"), async (req, res) => {
    try {
      const machineId = str(req.body?.machineId, 200);
      const r = await run("UPDATE machines SET agent_token_hash = NULL, agent_token_hint = NULL, agent_token_at = NULL WHERE machine_id = ?", [machineId]);
      if (r.changes === 0) return res.status(404).json({ message: "Machine not found" });
      conns.get(machineId)?.close(4001, "connection reset"); // app sẽ tự đăng ký lại và nhận token mới
      res.json({ message: "OK" });
    } catch (e) { log.error("reset agent error:", e); res.status(500).json({ message: "Failed to reset" }); }
  });

  // Cảnh báo đang diễn ra trong phạm vi của MỘT người dùng (dùng cho Telegram). null = người đó không còn quyền giám sát.
  async function alertsForUser(userId) { // dùng cho Telegram
    const u = await get("SELECT id, role, status, expires_at FROM users WHERE id = ?", [userId]);
    if (accountState(u) !== "active") return null;
    const perms = await getPermissions(u.role);
    const scope = ownNotifScope(perms, u.id); // chỉ máy của chính người đó, kể cả admin
    if (!scope) return null;
    return (await loadData(scope)).alerts;
  }

  return {
    initDb, attach, pruneEvents, alertsForUser,
    isOnline: (machineId) => conns.has(machineId),
    // Báo cho app trên máy này: cấu hình kênh đã đổi, hãy nạp lại. Chỉ là tín hiệu, app tự gọi API HTTP để lấy dữ liệu.
    notifyMachine: (machineId) => { const ws = conns.get(machineId); if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "channels-changed" })); },
    // Thu hồi license / xóa máy thì ngắt kết nối giám sát luôn
    disconnect: (machineId, why = "disconnected") => conns.get(machineId)?.close(4004, why),
  };
};
module.exports.ownNotifScope = (perms, userId) => (Array.isArray(perms) && (perms.includes("monitor:read") || perms.includes("monitor:read:own")) ? { userId } : null);
