// Cảnh báo qua Telegram.
//  - MỘT bot dùng chung do admin cấu hình (token mã hóa khi lưu, không bao giờ trả về trình duyệt).
//  - Mỗi người tự liên kết chat của mình bằng mã dùng một lần: gửi "/start MÃ" cho bot (chat riêng hoặc trong nhóm).
//    Cách này chứng minh người đó kiểm soát chat; không cho gõ Chat ID tay nên không thể bắt bot nhắn vào chat của người khác.
//  - Mỗi người chỉ nhận cảnh báo của các máy trong phạm vi quyền xem của mình.
//  - Nhận tin bằng long polling (không cần domain/HTTPS/webhook, chạy được cả khi dev trên máy local).

const crypto = require("crypto");
const { encryptKey, decryptKey } = require("./secrets");
const { computeAlerts } = require("./alerts");
const E = require("./telegram-engine");

const API = () => process.env.TELEGRAM_API_BASE || "https://api.telegram.org";
const TICK_MS = 60_000;
const POLL_TIMEOUT_S = 25;
const CODE_TTL_MS = 10 * 60_000;
const MAX_FAILS_BEFORE_PAUSE = 5;
const MAX_LINKS_PER_USER = 5;
const TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/;
const CODE_RE = /^[A-Z2-9]{8}$/; // bỏ 0/1/O/I cho dễ đọc
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PURPOSE = "telegram";

const nowMs = () => Date.now();
const iso = (ms) => new Date(ms).toISOString();
const newCode = () => Array.from(crypto.randomBytes(8), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
const scrubToken = (s, token) => String(s ?? "").split(token || "\u0001\u0001").join("***");

module.exports = function createTelegram({ app, run, get, all, authenticate, requirePermission, loadAlertsFor, getPermissions, log = console, fetchImpl = globalThis.fetch, publicUrl = () => process.env.PUBLIC_URL || "" }) {
  let botToken = null;       // giải mã trong bộ nhớ, chỉ dùng để gọi Telegram
  let botInfo = null;        // { id, username, name }
  let updateOffset = 0;
  let pollAbort = null, stopped = true, tickTimer = null, ticking = false;
  const subs = new Map();    // userId -> { loadedAt }  (chưa dùng, để dành)

  // ---------------------------------------------------------------- DB
  async function initDb() {
    await run("CREATE TABLE IF NOT EXISTS telegram_bot (id INTEGER PRIMARY KEY CHECK (id = 1), token_enc TEXT NOT NULL, bot_id TEXT, bot_username TEXT, bot_name TEXT, enabled INTEGER DEFAULT 1, last_status TEXT, last_message TEXT, updated_at TEXT)");
    await run(`CREATE TABLE IF NOT EXISTS telegram_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, chat_id TEXT NOT NULL, thread_id INTEGER, chat_title TEXT, chat_type TEXT,
      enabled INTEGER DEFAULT 1, min_severity TEXT DEFAULT 'warning', remind_hours INTEGER DEFAULT 12, fail_count INTEGER DEFAULT 0, last_error TEXT,
      last_sent_at TEXT, seeded INTEGER DEFAULT 0, created_at TEXT NOT NULL,
      UNIQUE (user_id, chat_id, thread_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`);
    await run("CREATE TABLE IF NOT EXISTS telegram_codes (code TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL, FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)");
    await run(`CREATE TABLE IF NOT EXISTS telegram_alert_state (
      link_id INTEGER NOT NULL, alert_id TEXT NOT NULL, active INTEGER, sev TEXT, title TEXT, label TEXT,
      first_seen_at INTEGER, last_seen_at INTEGER, last_sent_at INTEGER, next_send_at INTEGER, snoozed_until INTEGER,
      PRIMARY KEY (link_id, alert_id), FOREIGN KEY (link_id) REFERENCES telegram_links(id) ON DELETE CASCADE)`);
    await run("CREATE TABLE IF NOT EXISTS telegram_meta (key TEXT PRIMARY KEY, value TEXT)");
    // Tin "kênh xong": một tin cho mỗi kênh khi chạy xong, kèm số video thành công / lỗi. Mặc định bật cho mọi liên kết (kể cả cũ).
    if (!(await all("PRAGMA table_info(telegram_links)")).some((c) => c.name === "notify_channels")) {
      await run("ALTER TABLE telegram_links ADD COLUMN notify_channels INTEGER DEFAULT 1");
    }
  }

  // ---------------------------------------------------------------- Gọi Telegram
  // Mọi lỗi trả về dạng { ok:false, error, code, retryAfter }. Token luôn bị che trước khi vào log/thông báo.
  async function tg(token, method, body, { signal, timeoutMs = 15000 } = {}) {
    try {
      const res = await fetchImpl(`${API()}/bot${token}/${method}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}),
        signal: signal || AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => ({}));
      if (data.ok) return { ok: true, result: data.result };
      return { ok: false, code: data.error_code || res.status, error: scrubToken(data.description || `HTTP ${res.status}`, token), retryAfter: data.parameters?.retry_after };
    } catch (e) {
      if (e?.name === "AbortError") return { ok: false, aborted: true, error: "aborted" };
      return { ok: false, network: true, error: scrubToken(e?.message || "Lỗi mạng", token) };
    }
  }

  // Lỗi vĩnh viễn: người dùng chặn bot / bot bị đuổi khỏi nhóm / chat không còn -> thử lại vô ích
  const isGone = (r) => r.code === 403 || (r.code === 400 && /chat not found|thread not found|group chat was upgraded|TOPIC_CLOSED/i.test(r.error || ""));

  async function sendTo(link, text) {
    if (!botToken) return { ok: false, error: "Bot chưa được cấu hình" };
    const body = { chat_id: link.chat_id, text, disable_web_page_preview: true };
    if (link.thread_id) body.message_thread_id = link.thread_id;
    let r = await tg(botToken, "sendMessage", body);
    if (!r.ok && r.code === 429 && r.retryAfter && r.retryAfter <= 30) { // Telegram yêu cầu chờ: chờ đúng số giây rồi thử một lần
      await new Promise((res) => setTimeout(res, (r.retryAfter + 1) * 1000));
      r = await tg(botToken, "sendMessage", body);
    }
    return r;
  }

  // ---------------------------------------------------------------- Bot
  async function loadBot() {
    const row = await get("SELECT * FROM telegram_bot WHERE id = 1");
    botToken = null; botInfo = null;
    if (!row || !row.enabled) return row || null;
    try { botToken = decryptKey(row.token_enc, PURPOSE); }
    catch { await run("UPDATE telegram_bot SET last_status = 'error', last_message = ? WHERE id = 1", ["Không giải mã được token (SECRETS_KEY/JWT_SECRET đã đổi?). Hãy nhập lại token."]); return row; }
    botInfo = row.bot_username ? { id: row.bot_id, username: row.bot_username, name: row.bot_name } : null;
    return row;
  }

  async function verifyAndSaveBot(token, enabled = true) {
    const me = await tg(token, "getMe", {});
    if (!me.ok) return { ok: false, error: me.code === 401 ? "Token không đúng" : me.network ? "Không kết nối được Telegram" : me.error };
    // Xóa webhook nếu bot từng dùng: webhook đang bật thì getUpdates không hoạt động
    await tg(token, "deleteWebhook", { drop_pending_updates: false });
    const u = me.result;
    await run(
      `INSERT INTO telegram_bot (id, token_enc, bot_id, bot_username, bot_name, enabled, last_status, last_message, updated_at) VALUES (1,?,?,?,?,?,'ok','Đã kết nối',?)
       ON CONFLICT(id) DO UPDATE SET token_enc=excluded.token_enc, bot_id=excluded.bot_id, bot_username=excluded.bot_username, bot_name=excluded.bot_name, enabled=excluded.enabled, last_status='ok', last_message='Đã kết nối', updated_at=excluded.updated_at`,
      [encryptKey(token, PURPOSE), String(u.id), u.username || "", u.first_name || "", enabled ? 1 : 0, iso(nowMs())]);
    return { ok: true, username: u.username };
  }

  // ---------------------------------------------------------------- Liên kết bằng mã
  async function handleUpdate(u) {
    const m = u.message || u.channel_post || null;
    if (!m || typeof m.text !== "string") return;
    const chat = m.chat;
    if (!chat) return;
    const text = m.text.trim();
    const cmd = /^\/(start|link|help|status|stop)(?:@(\w+))?(?:\s+(\S+))?/i.exec(text);
    if (!cmd) return;
    // Trong nhóm, lệnh gửi cho bot khác (có @tên khác) thì bỏ qua
    if (cmd[2] && botInfo?.username && cmd[2].toLowerCase() !== botInfo.username.toLowerCase()) return;
    const reply = (t) => tg(botToken, "sendMessage", { chat_id: chat.id, text: t, ...(m.is_topic_message && m.message_thread_id ? { message_thread_id: m.message_thread_id } : {}), disable_web_page_preview: true });
    const verb = cmd[1].toLowerCase(), arg = (cmd[3] || "").toUpperCase();

    if (verb === "help" || (verb === "start" && !arg)) {
      return reply("Xin chào! Để nhận cảnh báo VidMaster ở đây:\n1) Mở web VidMaster → menu tài khoản → Thông báo Telegram\n2) Bấm “Tạo mã liên kết”\n3) Gửi vào đây: /start MÃ\n\nMã có hiệu lực 10 phút. Muốn nhận trong nhóm thì thêm bot vào nhóm rồi gửi lệnh trong nhóm.");
    }
    if (verb === "stop") {
      const r = await run("UPDATE telegram_links SET enabled = 0 WHERE chat_id = ? AND COALESCE(thread_id,0) = ?", [String(chat.id), m.is_topic_message ? m.message_thread_id || 0 : 0]);
      return reply(r.changes ? "Đã tạm dừng cảnh báo ở đây. Bật lại trên web VidMaster." : "Chat này chưa được liên kết.");
    }
    if (verb === "status") {
      const n = (await get("SELECT COUNT(*) c FROM telegram_links WHERE chat_id = ? AND enabled = 1", [String(chat.id)]))?.c || 0;
      return reply(n ? `Chat này đang nhận cảnh báo của ${n} tài khoản VidMaster.` : "Chat này chưa được liên kết với tài khoản nào.");
    }

    // /start MÃ
    if (!CODE_RE.test(arg)) return reply("Mã không đúng định dạng. Hãy tạo mã mới trên web VidMaster.");
    const row = await get("SELECT * FROM telegram_codes WHERE code = ?", [arg]);
    if (!row || row.expires_at < nowMs()) { if (row) await run("DELETE FROM telegram_codes WHERE code = ?", [arg]); return reply("Mã không hợp lệ hoặc đã hết hạn. Hãy tạo mã mới trên web."); }
    // Dùng một lần: xóa nguyên tử, ai xóa được trước thì thắng
    const del = await run("DELETE FROM telegram_codes WHERE code = ?", [arg]);
    if (!del.changes) return reply("Mã đã được dùng.");
    const user = await get("SELECT id, username, status FROM users WHERE id = ?", [row.user_id]);
    if (!user || user.status !== "active") return reply("Tài khoản không còn hoạt động.");
    const count = (await get("SELECT COUNT(*) c FROM telegram_links WHERE user_id = ?", [user.id])).c;
    const thread = m.is_topic_message && m.message_thread_id ? m.message_thread_id : null;
    const dup = await get("SELECT id FROM telegram_links WHERE user_id = ? AND chat_id = ? AND COALESCE(thread_id,0) = ?", [user.id, String(chat.id), thread || 0]);
    if (!dup && count >= MAX_LINKS_PER_USER) return reply(`Mỗi tài khoản liên kết tối đa ${MAX_LINKS_PER_USER} nơi nhận. Hãy xóa bớt trên web.`);
    const title = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.username || "Chat";
    if (dup) await run("UPDATE telegram_links SET enabled = 1, chat_title = ?, chat_type = ?, fail_count = 0, last_error = NULL, seeded = 0 WHERE id = ?", [title.slice(0, 80), chat.type, dup.id]);
    else await run("INSERT INTO telegram_links (user_id, chat_id, thread_id, chat_title, chat_type, created_at) VALUES (?,?,?,?,?,?)", [user.id, String(chat.id), thread, title.slice(0, 80), chat.type, iso(nowMs())]);
    log.info?.(`[telegram] liên kết user ${user.id} với chat ${chat.type}`);
    return reply(`✅ Đã liên kết với tài khoản “${user.username}”. Từ giờ cảnh báo của các máy bạn quản lý sẽ gửi vào đây.\n\nCảnh báo cũ đang tồn tại sẽ không bị gửi dồn; chỉ báo những gì phát sinh mới. /stop để tạm dừng.`);
  }

  async function pollLoop() {
    while (!stopped) {
      if (!botToken) { await sleep(5000); continue; }
      pollAbort = new AbortController();
      const r = await tg(botToken, "getUpdates", { offset: updateOffset, timeout: POLL_TIMEOUT_S, allowed_updates: ["message", "channel_post"] }, { signal: pollAbort.signal, timeoutMs: (POLL_TIMEOUT_S + 10) * 1000 });
      if (stopped) break;
      if (!r.ok) {
        if (r.aborted) continue;
        if (r.code === 401) { await run("UPDATE telegram_bot SET last_status='error', last_message='Token không còn hiệu lực' WHERE id=1"); botToken = null; continue; }
        if (r.code === 409) { await run("UPDATE telegram_bot SET last_status='error', last_message='Bot đang được dùng ở nơi khác (webhook hoặc server khác đang nhận tin)' WHERE id=1"); await sleep(30000); continue; }
        await sleep(r.network ? 5000 : 3000);
        continue;
      }
      for (const u of r.result || []) {
        updateOffset = Math.max(updateOffset, u.update_id + 1);
        try { await handleUpdate(u); } catch (e) { log.error("[telegram] handleUpdate:", scrubToken(e?.message, botToken)); }
      }
    }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------------- Tin "kênh xong"
  // Gửi MỘT tin cho mỗi kênh vừa chạy xong tới các liên kết đang bật của đúng những người được xem máy đó (chủ máy + người xem tất cả).
  // KHÔNG đi qua bộ máy cảnh báo (không debounce/nhắc lại): đây là báo cáo kết quả một lần, không phải trạng thái "đang có vấn đề".
  // Trả { sent, failed } để test/ghi log; không bao giờ ném lỗi (không được làm hỏng việc nhận sự kiện từ app).
  async function notifyChannel({ machineId, channel, level, message }) {
    const out = { sent: 0, failed: 0 };
    try {
      if (!botToken || !machineId) return out;
      const m = await get("SELECT machine_id, user_id, note, hostname FROM machines WHERE machine_id = ?", [machineId]);
      if (!m) return out;
      const links = await all(
        `SELECT l.*, u.role AS user_role FROM telegram_links l JOIN users u ON u.id = l.user_id
         WHERE l.enabled = 1 AND l.notify_channels = 1 AND u.status = 'active'`);
      const icon = level === "error" ? "🔴" : level === "warning" ? "🟡" : "✅";
      const text = [`${icon} ${channel || "Kênh"}`, message, `Máy: ${m.note || m.hostname || m.machine_id}`].filter(Boolean).join("\n");
      for (const l of links) {
        // Chỉ người được xem máy này: chủ máy, hoặc người có quyền xem tất cả
        const perms = await getPermissions?.(l.user_role) || [];
        const sees = l.user_id === m.user_id ? perms.includes("monitor:read:own") || perms.includes("monitor:read") : perms.includes("monitor:read");
        if (!sees) continue;
        const r = await sendTo(l, text);
        if (r.ok) { out.sent++; await run("UPDATE telegram_links SET fail_count = 0, last_error = NULL, last_sent_at = ? WHERE id = ?", [iso(nowMs()), l.id]); }
        else {
          out.failed++;
          const fails = (l.fail_count || 0) + 1;
          if (isGone(r)) await run("UPDATE telegram_links SET enabled = 0, fail_count = ?, last_error = ? WHERE id = ?", [fails, `Đã ngừng: ${r.error}`.slice(0, 200), l.id]);
          else await run("UPDATE telegram_links SET fail_count = ?, last_error = ?, enabled = ? WHERE id = ?", [fails, String(r.error).slice(0, 200), fails >= MAX_FAILS_BEFORE_PAUSE ? 0 : 1, l.id]);
        }
      }
    } catch (e) { log.error("[telegram] notifyChannel:", scrubToken(e?.message, botToken)); }
    return out;
  }

  // ---------------------------------------------------------------- Vòng gửi cảnh báo
  const rowsToStates = (rows) => rows.map((r) => ({ ...r }));

  async function processLink(link, alerts) {
    const settings = { minSeverity: link.min_severity === "error" ? "error" : "warning", remindHours: Math.max(0, Math.min(168, link.remind_hours ?? 12)) };
    const now = nowMs();
    const states = rowsToStates(await all("SELECT * FROM telegram_alert_state WHERE link_id = ?", [link.id]));

    // Lần đầu (hoặc vừa liên kết/bật lại): coi cảnh báo hiện có là "đã biết", không dội
    if (!link.seeded) {
      for (const s of E.seed({ alerts, states, settings, now })) await saveState(link.id, s);
      await run("UPDATE telegram_links SET seeded = 1 WHERE id = ?", [link.id]);
      return;
    }

    const p = E.plan({ alerts, states, settings, now });
    for (const u of p.upserts) await saveState(link.id, u);
    for (const id of p.purge) await run("DELETE FROM telegram_alert_state WHERE link_id = ? AND alert_id = ?", [link.id, id]);
    if (!p.toSend.length) return;

    const { text, included } = E.formatMessage({ items: p.toSend, publicUrl: publicUrl() });
    const r = await sendTo(link, text);
    if (r.ok) {
      for (const it of included) await saveState(link.id, E.markSent(p.next.get(it.alert.id), settings, now));
      await run("UPDATE telegram_links SET fail_count = 0, last_error = NULL, last_sent_at = ? WHERE id = ?", [iso(now), link.id]);
      return;
    }
    // Thất bại: KHÔNG đánh dấu đã gửi -> lượt sau thử lại
    const fails = (link.fail_count || 0) + 1;
    if (isGone(r)) {
      await run("UPDATE telegram_links SET enabled = 0, fail_count = ?, last_error = ? WHERE id = ?", [fails, `Đã ngừng: ${r.error}`.slice(0, 200), link.id]);
    } else {
      await run("UPDATE telegram_links SET fail_count = ?, last_error = ?, enabled = ? WHERE id = ?", [fails, String(r.error).slice(0, 200), fails >= MAX_FAILS_BEFORE_PAUSE ? 0 : 1, link.id]);
    }
  }

  async function saveState(linkId, s) {
    await run(
      `INSERT INTO telegram_alert_state (link_id, alert_id, active, sev, title, label, first_seen_at, last_seen_at, last_sent_at, next_send_at, snoozed_until) VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(link_id, alert_id) DO UPDATE SET active=excluded.active, sev=excluded.sev, title=excluded.title, label=excluded.label, first_seen_at=excluded.first_seen_at,
         last_seen_at=excluded.last_seen_at, last_sent_at=excluded.last_sent_at, next_send_at=excluded.next_send_at, snoozed_until=excluded.snoozed_until`,
      [linkId, s.alert_id, s.active ? 1 : 0, s.sev, s.title, s.label, s.first_seen_at, s.last_seen_at, s.last_sent_at ?? null, s.next_send_at ?? null, s.snoozed_until ?? null]);
  }

  async function tick() {
    if (ticking || !botToken) return;
    ticking = true;
    try {
      const links = await all(`SELECT l.*, u.role AS user_role, u.status AS user_status FROM telegram_links l JOIN users u ON u.id = l.user_id WHERE l.enabled = 1 AND u.status = 'active'`);
      const cache = new Map();
      for (const link of links) {
        try {
          // Tính cảnh báo theo phạm vi của TỪNG người (user thường chỉ thấy máy của mình)
          const key = link.user_id;
          if (!cache.has(key)) cache.set(key, await loadAlertsFor(link.user_id));
          const alerts = cache.get(key);
          if (alerts === null) continue; // người này không còn quyền giám sát
          await processLink(link, alerts);
        } catch (e) { log.error(`[telegram] link ${link.id}:`, scrubToken(e?.message, botToken)); }
      }
    } finally { ticking = false; }
  }

  async function start() {
    if (!stopped) return;
    stopped = false;
    await loadBot();
    pollLoop().catch((e) => log.error("[telegram] pollLoop:", scrubToken(e?.message, botToken)));
    tickTimer = setInterval(() => tick().catch((e) => log.error("[telegram] tick:", scrubToken(e?.message, botToken))), TICK_MS);
    tickTimer.unref?.();
  }
  function stop() { stopped = true; clearInterval(tickTimer); pollAbort?.abort(); }
  async function reload() { pollAbort?.abort(); await loadBot(); }

  // ---------------------------------------------------------------- API
  const adminGuard = [authenticate, requirePermission("telegram:manage")];
  const userGuard = [authenticate, requirePermission("telegram:use")];
  const linkView = (l) => ({ id: l.id, notify_channels: l.notify_channels !== 0, chat_title: l.chat_title, chat_type: l.chat_type, thread_id: l.thread_id, enabled: !!l.enabled, min_severity: l.min_severity, remind_hours: l.remind_hours,
    last_sent_at: l.last_sent_at, last_error: l.last_error, fail_count: l.fail_count, created_at: l.created_at });

  // --- admin: cấu hình bot ---
  app.get("/api/admin/telegram", ...adminGuard, async (req, res) => {
    try {
      const row = await get("SELECT bot_username, bot_name, enabled, last_status, last_message, updated_at FROM telegram_bot WHERE id = 1");
      const links = (await get("SELECT COUNT(*) c FROM telegram_links WHERE enabled = 1")).c;
      res.json({ configured: !!row, bot: row ? { username: row.bot_username, name: row.bot_name, enabled: !!row.enabled, status: row.last_status, message: row.last_message, updated_at: row.updated_at } : null, active_links: links, polling: !!botToken && !stopped });
    } catch (e) { log.error("telegram get:", e); res.status(500).json({ message: "Failed to load" }); }
  });

  app.put("/api/admin/telegram", ...adminGuard, async (req, res) => {
    try {
      const enabled = req.body?.enabled === undefined ? undefined : !!req.body.enabled;
      const token = String(req.body?.token || "").trim();
      if (token) {
        if (!TOKEN_RE.test(token)) return res.status(400).json({ message: "Token không đúng định dạng (dạng 123456789:ABC...). Lấy từ @BotFather." });
        const r = await verifyAndSaveBot(token, enabled ?? true);
        if (!r.ok) return res.status(400).json({ message: r.error });
        updateOffset = 0;
        await reload();
        return res.json({ message: "OK", bot: { username: r.username } });
      }
      if (enabled === undefined) return res.status(400).json({ message: "Không có gì để cập nhật" });
      const r = await run("UPDATE telegram_bot SET enabled = ?, updated_at = ? WHERE id = 1", [enabled ? 1 : 0, iso(nowMs())]);
      if (!r.changes) return res.status(400).json({ message: "Chưa cấu hình bot" });
      await reload();
      res.json({ message: "OK" });
    } catch (e) { log.error("telegram put:", scrubToken(e?.message, botToken)); res.status(500).json({ message: "Failed to save" }); }
  });

  app.delete("/api/admin/telegram", ...adminGuard, async (req, res) => {
    try {
      await run("DELETE FROM telegram_bot WHERE id = 1");
      await run("UPDATE telegram_links SET enabled = 0");
      await reload();
      res.json({ message: "OK" });
    } catch (e) { log.error("telegram delete:", e); res.status(500).json({ message: "Failed to delete" }); }
  });

  // --- người dùng: liên kết của chính mình ---
  app.get("/api/telegram/me", ...userGuard, async (req, res) => {
    try {
      const links = await all("SELECT * FROM telegram_links WHERE user_id = ? ORDER BY id", [req.user.id]);
      const row = await get("SELECT enabled, bot_username FROM telegram_bot WHERE id = 1");
      res.json({ bot_ready: !!(row && row.enabled && botToken), bot_username: row?.bot_username || null, max_links: MAX_LINKS_PER_USER, links: links.map(linkView) });
    } catch (e) { log.error("telegram me:", e); res.status(500).json({ message: "Failed to load" }); }
  });

  const codeHits = new Map();
  app.post("/api/telegram/code", ...userGuard, async (req, res) => {
    try {
      if (!botToken || !botInfo?.username) return res.status(409).json({ message: "Quản trị viên chưa cấu hình bot Telegram" });
      const hits = (codeHits.get(req.user.id) || []).filter((t) => nowMs() - t < 10 * 60_000);
      if (hits.length >= 10) return res.status(429).json({ message: "Tạo mã quá nhiều lần, thử lại sau ít phút" });
      hits.push(nowMs()); codeHits.set(req.user.id, hits);
      await run("DELETE FROM telegram_codes WHERE user_id = ? OR expires_at < ?", [req.user.id, nowMs()]); // mỗi người một mã hiệu lực
      const code = newCode();
      await run("INSERT INTO telegram_codes (code, user_id, expires_at) VALUES (?,?,?)", [code, req.user.id, nowMs() + CODE_TTL_MS]);
      res.json({ code, bot_username: botInfo.username, expires_in: CODE_TTL_MS / 1000, deep_link: `https://t.me/${botInfo.username}?start=${code}` });
    } catch (e) { log.error("telegram code:", e); res.status(500).json({ message: "Failed to create code" }); }
  });

  const own = async (req) => get("SELECT * FROM telegram_links WHERE id = ? AND user_id = ?", [req.params.id, req.user.id]);

  app.put("/api/telegram/links/:id", ...userGuard, async (req, res) => {
    try {
      const l = await own(req);
      if (!l) return res.status(404).json({ message: "Không tìm thấy" });
      const sets = [], p = [];
      if (req.body?.enabled !== undefined) { sets.push("enabled = ?", "fail_count = 0", "last_error = NULL"); p.push(req.body.enabled ? 1 : 0); if (req.body.enabled && !l.enabled) { sets.push("seeded = 0"); } }
      if (req.body?.minSeverity !== undefined) {
        if (!["error", "warning"].includes(req.body.minSeverity)) return res.status(400).json({ message: "Mức không hợp lệ" });
        sets.push("min_severity = ?"); p.push(req.body.minSeverity);
        // Mở rộng mức nhận (chỉ lỗi -> cả cảnh báo nhẹ) thì cảnh báo nhẹ đang tồn tại không được dội ra
        if (l.min_severity === "error" && req.body.minSeverity === "warning") sets.push("seeded = 0");
      }
      if (req.body?.notifyChannels !== undefined) { sets.push("notify_channels = ?"); p.push(req.body.notifyChannels ? 1 : 0); }
      if (req.body?.remindHours !== undefined) {
        const h = Number(req.body.remindHours);
        if (![0, 1, 3, 6, 12, 24, 48].includes(h)) return res.status(400).json({ message: "Khoảng nhắc không hợp lệ" });
        sets.push("remind_hours = ?"); p.push(h);
      }
      if (!sets.length) return res.status(400).json({ message: "Không có gì để cập nhật" });
      await run(`UPDATE telegram_links SET ${sets.join(", ")} WHERE id = ?`, [...p, l.id]);
      res.json({ message: "OK" });
    } catch (e) { log.error("telegram link put:", e); res.status(500).json({ message: "Failed to update" }); }
  });

  app.delete("/api/telegram/links/:id", ...userGuard, async (req, res) => {
    try {
      const l = await own(req);
      if (!l) return res.status(404).json({ message: "Không tìm thấy" });
      await run("DELETE FROM telegram_alert_state WHERE link_id = ?", [l.id]);
      await run("DELETE FROM telegram_links WHERE id = ?", [l.id]);
      res.json({ message: "OK" });
    } catch (e) { log.error("telegram link delete:", e); res.status(500).json({ message: "Failed to delete" }); }
  });

  app.post("/api/telegram/links/:id/test", ...userGuard, async (req, res) => {
    try {
      const l = await own(req);
      if (!l) return res.status(404).json({ message: "Không tìm thấy" });
      if (!botToken) return res.status(409).json({ message: "Bot chưa sẵn sàng" });
      const r = await sendTo(l, "✅ VidMaster: tin nhắn thử. Kết nối Telegram hoạt động.");
      if (!r.ok) {
        if (isGone(r)) await run("UPDATE telegram_links SET enabled = 0, last_error = ? WHERE id = ?", [`Đã ngừng: ${r.error}`.slice(0, 200), l.id]);
        return res.status(502).json({ message: r.error || "Gửi thất bại" });
      }
      res.json({ message: "OK" });
    } catch (e) { log.error("telegram test:", scrubToken(e?.message, botToken)); res.status(500).json({ message: "Failed to send" }); }
  });

  // Tắt tiếng một cảnh báo (nút trên web). hours = 0 -> bật lại.
  app.post("/api/telegram/links/:id/snooze", ...userGuard, async (req, res) => {
    try {
      const l = await own(req);
      if (!l) return res.status(404).json({ message: "Không tìm thấy" });
      const hours = Number(req.body?.hours);
      if (![0, 1, 6, 24, 72].includes(hours)) return res.status(400).json({ message: "Thời gian không hợp lệ" });
      const alertId = String(req.body?.alertId || "").slice(0, 300);
      const alerts = await loadAlertsFor(req.user.id);
      const a = alerts?.find((x) => x.id === alertId);
      if (!a) return res.status(404).json({ message: "Cảnh báo không còn nữa hoặc không thuộc phạm vi của bạn" });
      const settings = { minSeverity: l.min_severity === "error" ? "error" : "warning", remindHours: l.remind_hours ?? 12 };
      const cur = await get("SELECT * FROM telegram_alert_state WHERE link_id = ? AND alert_id = ?", [l.id, alertId]);
      await saveState(l.id, E.applySnooze(cur || null, a, hours, settings, nowMs()));
      res.json({ message: "OK" });
    } catch (e) { log.error("telegram snooze:", e); res.status(500).json({ message: "Failed to snooze" }); }
  });

  // Chỉ có khi chạy test (biến môi trường không được đặt ở production): cho phép test kích hoạt một vòng gửi ngay
  // thay vì chờ 60 giây, và đẩy thời gian "debounce" về quá khứ.
  if (process.env.VIDMASTER_TEST_HOOKS === "1") {
    app.post("/__test/telegram/tick", async (req, res) => {
      if (req.body?.ageStatesMs) {
        const d = Number(req.body.ageStatesMs);
        await run("UPDATE telegram_alert_state SET first_seen_at = first_seen_at - ?, next_send_at = CASE WHEN next_send_at IS NULL THEN NULL ELSE next_send_at - ? END, last_sent_at = CASE WHEN last_sent_at IS NULL THEN NULL ELSE last_sent_at - ? END, snoozed_until = CASE WHEN snoozed_until IS NULL THEN NULL ELSE snoozed_until - ? END", [d, d, d, d]);
      }
      await tick();
      res.json({ ok: true });
    });
  }

  return { initDb, start, stop, tick, handleUpdate, notifyChannel, _internals: () => ({ botToken, botInfo }) };
};
