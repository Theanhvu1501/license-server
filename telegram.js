// Cảnh báo qua Telegram.
//  - Mỗi tài khoản có thể có BOT RIÊNG (token mã hóa khi lưu, không bao giờ trả về trình duyệt). Bot dùng chung do admin cấu hình
//    (owner_id = 0) chỉ là dự phòng cho tài khoản chưa có bot riêng. Mỗi bot có vòng nhận tin riêng.
//  - Mỗi người tự liên kết chat của mình bằng mã dùng một lần: gửi "/start MÃ" cho bot (chat riêng hoặc trong nhóm).
//    Cách này chứng minh người đó kiểm soát chat; không cho gõ Chat ID tay nên không thể bắt bot nhắn vào chat của người khác.
//  - Mỗi người chỉ nhận cảnh báo của các máy trong phạm vi quyền xem của mình.
//  - Nhận tin bằng long polling (không cần domain/HTTPS/webhook, chạy được cả khi dev trên máy local).

const crypto = require("crypto");
const { encryptKey, decryptKey } = require("./secrets");
const { computeAlerts } = require("./alerts");
const E = require("./telegram-engine");
const { accountState } = require("./account-expiry");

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
  // Mỗi bot (theo owner_id; 0 = bot dùng chung) có trạng thái riêng: token giải mã trong bộ nhớ, thông tin bot, offset nhận tin, vòng nhận tin.
  // Token chỉ dùng để gọi Telegram, không bao giờ rời tiến trình này.
  const bots = new Map();    // ownerId -> { token, info, offset, abort, running, gen }
  let stopped = true, tickTimer = null, ticking = false;
  const botOf = (ownerId) => bots.get(ownerId) || null;
  const tokenOf = (ownerId) => botOf(ownerId)?.token || null;

  // ---------------------------------------------------------------- DB
  async function initDb() {
    await run("CREATE TABLE IF NOT EXISTS telegram_bot (id INTEGER PRIMARY KEY CHECK (id = 1), token_enc TEXT NOT NULL, bot_id TEXT, bot_username TEXT, bot_name TEXT, enabled INTEGER DEFAULT 1, last_status TEXT, last_message TEXT, updated_at TEXT)");
    // Bảng cũ chỉ cho MỘT bot (id = 1). Chuyển sang bảng theo chủ: owner_id = 0 là bot dùng chung (dữ liệu cũ), mỗi tài khoản một bot riêng.
    if (!(await all("PRAGMA table_info(telegram_bot)")).some((c) => c.name === "owner_id")) {
      await run("ALTER TABLE telegram_bot RENAME TO telegram_bot_old");
      await run(`CREATE TABLE telegram_bot (owner_id INTEGER PRIMARY KEY, token_enc TEXT NOT NULL, bot_id TEXT, bot_username TEXT, bot_name TEXT,
        enabled INTEGER DEFAULT 1, last_status TEXT, last_message TEXT, updated_at TEXT)`);
      await run(`INSERT INTO telegram_bot (owner_id, token_enc, bot_id, bot_username, bot_name, enabled, last_status, last_message, updated_at)
        SELECT 0, token_enc, bot_id, bot_username, bot_name, enabled, last_status, last_message, updated_at FROM telegram_bot_old`);
      await run("DROP TABLE telegram_bot_old");
    }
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
    // Liên kết này được tạo qua bot nào (owner_id của bot). Tin gửi cho liên kết luôn dùng ĐÚNG bot đó. Liên kết cũ = bot dùng chung (0).
    if (!(await all("PRAGMA table_info(telegram_links)")).some((c) => c.name === "bot_owner_id")) {
      await run("ALTER TABLE telegram_links ADD COLUMN bot_owner_id INTEGER NOT NULL DEFAULT 0");
    }
    if (!(await all("PRAGMA table_info(telegram_codes)")).some((c) => c.name === "bot_owner_id")) {
      await run("ALTER TABLE telegram_codes ADD COLUMN bot_owner_id INTEGER NOT NULL DEFAULT 0");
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

  // Gửi bằng ĐÚNG bot đã nhận liên kết này (link.bot_owner_id), không bao giờ bằng bot của người khác.
  async function sendTo(link, text) {
    const token = tokenOf(link.bot_owner_id ?? 0);
    if (!token) return { ok: false, error: "Bot chưa được cấu hình" };
    const body = { chat_id: link.chat_id, text, disable_web_page_preview: true };
    if (link.thread_id) body.message_thread_id = link.thread_id;
    let r = await tg(token, "sendMessage", body);
    if (!r.ok && r.code === 429 && r.retryAfter && r.retryAfter <= 30) { // Telegram yêu cầu chờ: chờ đúng số giây rồi thử một lần
      await new Promise((res) => setTimeout(res, (r.retryAfter + 1) * 1000));
      r = await tg(token, "sendMessage", body);
    }
    return r;
  }

  // ---------------------------------------------------------------- Bot
  // Nạp (hoặc nạp lại) bot của một chủ vào bộ nhớ và bật/tắt vòng nhận tin tương ứng. Không có/đã tắt/hỏng token thì gỡ khỏi bộ nhớ.
  async function loadBot(ownerId) {
    const row = await get("SELECT * FROM telegram_bot WHERE owner_id = ?", [ownerId]);
    const cur = bots.get(ownerId);
    const stopOld = () => { if (cur) { cur.gen++; cur.abort?.abort(); bots.delete(ownerId); } };
    if (!row || !row.enabled) { stopOld(); return row || null; }
    let token;
    try { token = decryptKey(row.token_enc, PURPOSE); }
    catch { stopOld(); await run("UPDATE telegram_bot SET last_status = 'error', last_message = ? WHERE owner_id = ?", ["Không giải mã được token (SECRETS_KEY/JWT_SECRET đã đổi?). Hãy nhập lại token.", ownerId]); return row; }
    const info = row.bot_username ? { id: row.bot_id, username: row.bot_username, name: row.bot_name } : null;
    if (cur && cur.token === token) {
      cur.info = info;
      // Không đổi token: giữ nguyên vòng đang chạy. Nhưng bot nạp lúc chưa start() (hoặc sau stop()) chưa có vòng nhận tin: bật ngay bây giờ.
      if (!stopped && !cur.running) pollLoop(ownerId, cur).catch((e) => log.error("[telegram] pollLoop:", scrubToken(e?.message, token)));
      return row;
    }
    stopOld();
    const b = { token, info, offset: 0, abort: null, running: false, gen: 1 };
    bots.set(ownerId, b);
    if (!stopped) pollLoop(ownerId, b).catch((e) => log.error("[telegram] pollLoop:", scrubToken(e?.message, token)));
    return row;
  }
  async function loadAllBots() {
    const rows = await all("SELECT owner_id FROM telegram_bot");
    const keep = new Set(rows.map((r) => r.owner_id));
    for (const id of [...bots.keys()]) if (!keep.has(id)) { const b = bots.get(id); b.gen++; b.abort?.abort(); bots.delete(id); }
    for (const r of rows) await loadBot(r.owner_id);
  }

  async function verifyAndSaveBot(ownerId, token, enabled = true) {
    const me = await tg(token, "getMe", {});
    if (!me.ok) return { ok: false, error: me.code === 401 ? "Token không đúng" : me.network ? "Không kết nối được Telegram" : me.error };
    // Một bot chỉ được dùng ở MỘT nơi: cùng bot (cùng bot_id) đã được tài khoản khác nối thì từ chối (hai nơi cùng nhận tin sẽ giành nhau, báo lỗi 409).
    const dup = await get("SELECT owner_id FROM telegram_bot WHERE bot_id = ? AND owner_id != ?", [String(me.result.id), ownerId]);
    if (dup) return { ok: false, error: "Bot này đã được nối ở một tài khoản khác. Mỗi bot chỉ dùng được ở một nơi: hãy tạo bot riêng bằng @BotFather." };
    // Xóa webhook nếu bot từng dùng: webhook đang bật thì getUpdates không hoạt động
    await tg(token, "deleteWebhook", { drop_pending_updates: false });
    const u = me.result;
    await run(
      `INSERT INTO telegram_bot (owner_id, token_enc, bot_id, bot_username, bot_name, enabled, last_status, last_message, updated_at) VALUES (?,?,?,?,?,?,'ok','Đã kết nối',?)
       ON CONFLICT(owner_id) DO UPDATE SET token_enc=excluded.token_enc, bot_id=excluded.bot_id, bot_username=excluded.bot_username, bot_name=excluded.bot_name, enabled=excluded.enabled, last_status='ok', last_message='Đã kết nối', updated_at=excluded.updated_at`,
      [ownerId, encryptKey(token, PURPOSE), String(u.id), u.username || "", u.first_name || "", enabled ? 1 : 0, iso(nowMs())]);
    return { ok: true, username: u.username };
  }


  // ---------------------------------------------------------------- Liên kết bằng mã
  // ownerId: bot nào nhận được tin này (0 = bot dùng chung). Mã liên kết chỉ có tác dụng ở ĐÚNG bot đã cấp mã đó.
  async function handleUpdate(u, ownerId = 0) {
    const bot = botOf(ownerId);
    if (!bot) return;
    const m = u.message || u.channel_post || null;
    if (!m || typeof m.text !== "string") return;
    const chat = m.chat;
    if (!chat) return;
    const text = m.text.trim();
    const cmd = /^\/(start|link|help|status|stop)(?:@(\w+))?(?:\s+(\S+))?/i.exec(text);
    if (!cmd) return;
    // Trong nhóm, lệnh gửi cho bot khác (có @tên khác) thì bỏ qua
    if (cmd[2] && bot.info?.username && cmd[2].toLowerCase() !== bot.info.username.toLowerCase()) return;
    const reply = (t) => tg(bot.token, "sendMessage", { chat_id: chat.id, text: t, ...(m.is_topic_message && m.message_thread_id ? { message_thread_id: m.message_thread_id } : {}), disable_web_page_preview: true });
    const verb = cmd[1].toLowerCase(), arg = (cmd[3] || "").toUpperCase();

    if (verb === "help" || (verb === "start" && !arg)) {
      return reply("Xin chào! Để nhận cảnh báo VidMaster ở đây:\n1) Mở web VidMaster → menu tài khoản → Thông báo Telegram\n2) Bấm “Tạo mã liên kết”\n3) Gửi vào đây: /start MÃ\n\nMã có hiệu lực 10 phút. Muốn nhận trong nhóm thì thêm bot vào nhóm rồi gửi lệnh trong nhóm.");
    }
    if (verb === "stop") {
      const r = await run("UPDATE telegram_links SET enabled = 0 WHERE chat_id = ? AND bot_owner_id = ? AND COALESCE(thread_id,0) = ?", [String(chat.id), ownerId, m.is_topic_message ? m.message_thread_id || 0 : 0]);
      return reply(r.changes ? "Đã tạm dừng cảnh báo ở đây. Bật lại trên web VidMaster." : "Chat này chưa được liên kết.");
    }
    if (verb === "status") {
      const n = (await get("SELECT COUNT(*) c FROM telegram_links WHERE chat_id = ? AND bot_owner_id = ? AND enabled = 1", [String(chat.id), ownerId]))?.c || 0;
      return reply(n ? `Chat này đang nhận cảnh báo của ${n} tài khoản VidMaster.` : "Chat này chưa được liên kết với tài khoản nào.");
    }

    // /start MÃ
    if (!CODE_RE.test(arg)) return reply("Mã không đúng định dạng. Hãy tạo mã mới trên web VidMaster.");
    // Mã do bot khác cấp thì coi như không tồn tại ở bot này (không cho dùng mã của bot này để liên kết sang bot kia).
    const row = await get("SELECT * FROM telegram_codes WHERE code = ? AND bot_owner_id = ?", [arg, ownerId]);
    if (!row || row.expires_at < nowMs()) { if (row) await run("DELETE FROM telegram_codes WHERE code = ?", [arg]); return reply("Mã không hợp lệ hoặc đã hết hạn. Hãy tạo mã mới trên web."); }
    // Dùng một lần: xóa nguyên tử, ai xóa được trước thì thắng
    const del = await run("DELETE FROM telegram_codes WHERE code = ?", [arg]);
    if (!del.changes) return reply("Mã đã được dùng.");
    const user = await get("SELECT id, username, role, status, expires_at FROM users WHERE id = ?", [row.user_id]);
    if (accountState(user) !== "active") return reply("Tài khoản không còn hoạt động.");
    const count = (await get("SELECT COUNT(*) c FROM telegram_links WHERE user_id = ?", [user.id])).c;
    const thread = m.is_topic_message && m.message_thread_id ? m.message_thread_id : null;
    const dup = await get("SELECT id FROM telegram_links WHERE user_id = ? AND chat_id = ? AND COALESCE(thread_id,0) = ?", [user.id, String(chat.id), thread || 0]);
    if (!dup && count >= MAX_LINKS_PER_USER) return reply(`Mỗi tài khoản liên kết tối đa ${MAX_LINKS_PER_USER} nơi nhận. Hãy xóa bớt trên web.`);
    const title = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.username || "Chat";
    // Liên kết ghi nhớ bot đã nhận mã: mọi tin sau này của liên kết này đều đi qua đúng bot đó.
    if (dup) await run("UPDATE telegram_links SET enabled = 1, chat_title = ?, chat_type = ?, fail_count = 0, last_error = NULL, seeded = 0, bot_owner_id = ? WHERE id = ?", [title.slice(0, 80), chat.type, ownerId, dup.id]);
    else await run("INSERT INTO telegram_links (user_id, chat_id, thread_id, chat_title, chat_type, created_at, bot_owner_id) VALUES (?,?,?,?,?,?,?)", [user.id, String(chat.id), thread, title.slice(0, 80), chat.type, iso(nowMs()), ownerId]);
    log.info?.(`[telegram] liên kết user ${user.id} với chat ${chat.type}`);
    return reply(`✅ Đã liên kết với tài khoản “${user.username}”. Từ giờ cảnh báo của các máy bạn quản lý sẽ gửi vào đây.\n\nCảnh báo cũ đang tồn tại sẽ không bị gửi dồn; chỉ báo những gì phát sinh mới. /stop để tạm dừng.`);
  }

  // Mỗi bot một vòng nhận tin riêng. gen đổi (bot bị đổi token/tắt/xóa) thì vòng cũ tự thoát, không chạy chồng.
  async function pollLoop(ownerId, bot) {
    const myGen = bot.gen;
    const alive = () => !stopped && bots.get(ownerId) === bot && bot.gen === myGen;
    if (bot.running) return;
    bot.running = true;
    try {
      while (alive()) {
        bot.abort = new AbortController();
        const r = await tg(bot.token, "getUpdates", { offset: bot.offset, timeout: POLL_TIMEOUT_S, allowed_updates: ["message", "channel_post"] }, { signal: bot.abort.signal, timeoutMs: (POLL_TIMEOUT_S + 10) * 1000 });
        if (!alive()) break;
        if (!r.ok) {
          if (r.aborted) continue;
          if (r.code === 401) { await run("UPDATE telegram_bot SET last_status='error', last_message='Token không còn hiệu lực' WHERE owner_id=?", [ownerId]); bots.delete(ownerId); break; }
          if (r.code === 409) { await run("UPDATE telegram_bot SET last_status='error', last_message='Bot đang được dùng ở nơi khác (webhook hoặc server khác đang nhận tin)' WHERE owner_id=?", [ownerId]); await sleep(30000); continue; }
          await sleep(r.network ? 5000 : 3000);
          continue;
        }
        for (const u of r.result || []) {
          bot.offset = Math.max(bot.offset, u.update_id + 1);
          try { await handleUpdate(u, ownerId); } catch (e) { log.error("[telegram] handleUpdate:", scrubToken(e?.message, bot.token)); }
        }
      }
    } finally { bot.running = false; }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------------- Tin "kênh xong"
  // Gửi MỘT tin cho mỗi kênh vừa chạy xong tới các liên kết đang bật của đúng những người được xem máy đó (chủ máy + người xem tất cả).
  // KHÔNG đi qua bộ máy cảnh báo (không debounce/nhắc lại): đây là báo cáo kết quả một lần, không phải trạng thái "đang có vấn đề".
  // Trả { sent, failed } để test/ghi log; không bao giờ ném lỗi (không được làm hỏng việc nhận sự kiện từ app).
  async function notifyChannel({ machineId, channel, level, message }) {
    const out = { sent: 0, failed: 0 };
    try {
      if (!bots.size || !machineId) return out;
      const m = await get("SELECT machine_id, user_id, note, hostname FROM machines WHERE machine_id = ?", [machineId]);
      if (!m) return out;
      const links = await all(
        `SELECT l.*, u.role AS user_role, u.status AS user_status, u.expires_at AS user_expires_at FROM telegram_links l JOIN users u ON u.id = l.user_id
         WHERE l.enabled = 1 AND l.notify_channels = 1 AND u.status = 'active'`);
      const icon = level === "error" ? "🔴" : level === "warning" ? "🟡" : "✅";
      const text = [`${icon} ${channel || "Kênh"}`, message, `Máy: ${m.note || m.hostname || m.machine_id}`].filter(Boolean).join("\n");
      for (const l of links) {
        // Chỉ CHỦ máy nhận (và phải còn quyền xem máy). Admin có quyền xem tất cả vẫn xem ở màn Giám sát,
        // nhưng không nhận tin của máy người khác.
        if (accountState({ role: l.user_role, status: l.user_status, expires_at: l.user_expires_at }) !== "active") continue; // hết hạn/khóa thì im lặng
        const perms = await getPermissions?.(l.user_role) || [];
        const sees = l.user_id === m.user_id && (perms.includes("monitor:read:own") || perms.includes("monitor:read"));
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
    } catch (e) { log.error("[telegram] notifyChannel:", scrubToken(e?.message, null)); }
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
    if (ticking || !bots.size) return;
    ticking = true;
    try {
      const links = await all(`SELECT l.*, u.role AS user_role, u.status AS user_status, u.expires_at AS user_expires_at FROM telegram_links l JOIN users u ON u.id = l.user_id WHERE l.enabled = 1 AND u.status = 'active'`);
      // Chỉ xử lý liên kết mà bot của nó đang chạy: bot bị tắt/xóa thì liên kết im lặng, không âm thầm đổi sang bot khác.
      // Tài khoản hết hạn thì ngừng gửi cảnh báo (liên kết giữ nguyên, gia hạn xong tự nhận lại)
      const ready = links.filter((l) => bots.has(l.bot_owner_id ?? 0) && accountState({ role: l.user_role, status: l.user_status, expires_at: l.user_expires_at }) === "active");
      const cache = new Map();
      for (const link of ready) {
        try {
          // Tính cảnh báo theo phạm vi của TỪNG người (user thường chỉ thấy máy của mình)
          const key = link.user_id;
          if (!cache.has(key)) cache.set(key, await loadAlertsFor(link.user_id));
          const alerts = cache.get(key);
          if (alerts === null) continue; // người này không còn quyền giám sát
          await processLink(link, alerts);
        } catch (e) { log.error(`[telegram] link ${link.id}:`, scrubToken(e?.message, tokenOf(link.bot_owner_id ?? 0))); }
      }
    } finally { ticking = false; }
  }

  async function start() {
    if (!stopped) return;
    stopped = false;
    await loadAllBots(); // dựng vòng nhận tin cho mọi bot đang bật (stopped = false nên pollLoop chạy ngay)
    tickTimer = setInterval(() => tick().catch((e) => log.error("[telegram] tick:", scrubToken(e?.message, null))), TICK_MS);
    tickTimer.unref?.();
  }
  function stop() { stopped = true; clearInterval(tickTimer); for (const b of bots.values()) { b.gen++; b.abort?.abort(); } }

  // ---------------------------------------------------------------- API
  // Hai nhóm bot: của CHÍNH người đang đăng nhập (/api/telegram/bot, quyền telegram:own hoặc telegram:manage) và bot DÙNG CHUNG (/api/admin/telegram,
  // quyền telegram:manage), làm dự phòng cho tài khoản chưa có bot riêng. Không ai đọc/sửa/xóa bot của người khác.
  const hasPerm = (req, p) => (req.user?.permissions || []).includes(p);
  const adminGuard = [authenticate, requirePermission("telegram:manage")];
  const userGuard = [authenticate, requirePermission("telegram:use")];
  const botGuard = [authenticate, (req, res, next) => (hasPerm(req, "telegram:own") || hasPerm(req, "telegram:manage") ? next() : res.status(403).json({ message: "Bạn chưa được cấp quyền kết nối bot Telegram riêng" }))];
  const linkView = (l) => ({ id: l.id, notify_channels: l.notify_channels !== 0, chat_title: l.chat_title, chat_type: l.chat_type, thread_id: l.thread_id, enabled: !!l.enabled, min_severity: l.min_severity, remind_hours: l.remind_hours,
    last_sent_at: l.last_sent_at, last_error: l.last_error, fail_count: l.fail_count, created_at: l.created_at, via: l.bot_owner_id === 0 ? "shared" : "own" });

  // Bot nào đang phục vụ một người dùng: bot riêng nếu có và đang chạy, không thì bot chung nếu đang chạy.
  const botFor = (userId) => (bots.has(userId) ? userId : bots.has(0) ? 0 : null);

  // --- cấu hình bot (dùng chung cho cả hai nhóm, khác nhau ở ownerOf) ---
  const mountBotApi = (base, guard, ownerOf) => {
    app.get(base, ...guard, async (req, res) => {
      try {
        const owner = ownerOf(req);
        const row = await get("SELECT bot_username, bot_name, enabled, last_status, last_message, updated_at FROM telegram_bot WHERE owner_id = ?", [owner]);
        const links = (await get("SELECT COUNT(*) c FROM telegram_links WHERE enabled = 1 AND bot_owner_id = ?", [owner])).c;
        res.json({ configured: !!row, shared: owner === 0, polling: bots.has(owner),
          bot: row ? { username: row.bot_username, name: row.bot_name, enabled: !!row.enabled, status: row.last_status, message: row.last_message, updated_at: row.updated_at } : null, active_links: links });
      } catch (e) { log.error("telegram get:", e); res.status(500).json({ message: "Failed to load" }); }
    });

    app.put(base, ...guard, async (req, res) => {
      const owner = ownerOf(req);
      try {
        const enabled = req.body?.enabled === undefined ? undefined : !!req.body.enabled;
        const token = String(req.body?.token || "").trim();
        if (token) {
          if (!TOKEN_RE.test(token)) return res.status(400).json({ message: "Token không đúng định dạng (dạng 123456789:ABC...). Lấy từ @BotFather." });
          const r = await verifyAndSaveBot(owner, token, enabled ?? true);
          if (!r.ok) return res.status(400).json({ message: r.error });
          // Đổi bot thì các liên kết cũ đi qua bot cũ không còn hợp lệ: tạm tắt để không im lặng gửi sai bot (người dùng liên kết lại bằng mã mới)
          await run("UPDATE telegram_links SET enabled = 0 WHERE bot_owner_id = ? AND enabled = 1 AND ? = 1", [owner, req.body?.keepLinks === true ? 0 : 1]);
          await loadBot(owner);
          return res.json({ message: "OK", bot: { username: r.username } });
        }
        if (enabled === undefined) return res.status(400).json({ message: "Không có gì để cập nhật" });
        const r = await run("UPDATE telegram_bot SET enabled = ?, updated_at = ? WHERE owner_id = ?", [enabled ? 1 : 0, iso(nowMs()), owner]);
        if (!r.changes) return res.status(400).json({ message: "Chưa cấu hình bot" });
        await loadBot(owner);
        res.json({ message: "OK" });
      } catch (e) { log.error("telegram put:", scrubToken(e?.message, tokenOf(owner))); res.status(500).json({ message: "Failed to save" }); }
    });

    app.delete(base, ...guard, async (req, res) => {
      const owner = ownerOf(req);
      try {
        await run("DELETE FROM telegram_bot WHERE owner_id = ?", [owner]);
        await run("UPDATE telegram_links SET enabled = 0 WHERE bot_owner_id = ?", [owner]);
        await run("DELETE FROM telegram_codes WHERE bot_owner_id = ?", [owner]);
        await loadBot(owner);
        res.json({ message: "OK" });
      } catch (e) { log.error("telegram delete:", e); res.status(500).json({ message: "Failed to delete" }); }
    });
  };
  mountBotApi("/api/telegram/bot", botGuard, (req) => req.user.id);   // bot riêng của chính mình
  mountBotApi("/api/admin/telegram", adminGuard, () => 0);            // bot dùng chung

  // --- người dùng: liên kết của chính mình ---
  app.get("/api/telegram/me", ...userGuard, async (req, res) => {
    try {
      const links = await all("SELECT * FROM telegram_links WHERE user_id = ? ORDER BY id", [req.user.id]);
      const via = botFor(req.user.id), b = via === null ? null : botOf(via);
      res.json({ bot_ready: !!b, bot_username: b?.info?.username || null, bot_kind: via === null ? null : via === 0 ? "shared" : "own", max_links: MAX_LINKS_PER_USER, links: links.map(linkView),
        can_own_bot: hasPerm(req, "telegram:own") || hasPerm(req, "telegram:manage") });
    } catch (e) { log.error("telegram me:", e); res.status(500).json({ message: "Failed to load" }); }
  });

  const codeHits = new Map();
  app.post("/api/telegram/code", ...userGuard, async (req, res) => {
    try {
      // Mã gắn với bot sẽ nhận nó: bot riêng của người này nếu có, không thì bot chung. Chỉ bot đó mới đổi được mã thành liên kết.
      const via = botFor(req.user.id), b = via === null ? null : botOf(via);
      if (!b || !b.info?.username) return res.status(409).json({ message: "Chưa có bot Telegram nào sẵn sàng. Hãy kết nối bot riêng của bạn trong Cấu hình, hoặc nhờ quản trị viên bật bot dùng chung." });
      const hits = (codeHits.get(req.user.id) || []).filter((t) => nowMs() - t < 10 * 60_000);
      if (hits.length >= 10) return res.status(429).json({ message: "Tạo mã quá nhiều lần, thử lại sau ít phút" });
      hits.push(nowMs()); codeHits.set(req.user.id, hits);
      await run("DELETE FROM telegram_codes WHERE user_id = ? OR expires_at < ?", [req.user.id, nowMs()]); // mỗi người một mã hiệu lực
      const code = newCode();
      await run("INSERT INTO telegram_codes (code, user_id, expires_at, bot_owner_id) VALUES (?,?,?,?)", [code, req.user.id, nowMs() + CODE_TTL_MS, via]);
      res.json({ code, bot_username: b.info.username, expires_in: CODE_TTL_MS / 1000, deep_link: `https://t.me/${b.info.username}?start=${code}` });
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
      if (!tokenOf(l.bot_owner_id ?? 0)) return res.status(409).json({ message: "Bot của liên kết này chưa sẵn sàng" });
      const r = await sendTo(l, "✅ VidMaster: tin nhắn thử. Kết nối Telegram hoạt động.");
      if (!r.ok) {
        if (isGone(r)) await run("UPDATE telegram_links SET enabled = 0, last_error = ? WHERE id = ?", [`Đã ngừng: ${r.error}`.slice(0, 200), l.id]);
        return res.status(502).json({ message: r.error || "Gửi thất bại" });
      }
      res.json({ message: "OK" });
    } catch (e) { log.error("telegram test:", scrubToken(e?.message, tokenOf(0))); res.status(500).json({ message: "Failed to send" }); }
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

  // reload(ownerId): nạp lại bot của một chủ (dùng khi cần sau thao tác ngoài API). _internals: chỉ để test xem trạng thái bộ nhớ, không lộ token ra ngoài test.
  return { initDb, start, stop, tick, handleUpdate, notifyChannel, reload: loadBot, loadAllBots, _internals: () => ({ botIds: [...bots.keys()], infos: Object.fromEntries([...bots].map(([k, v]) => [k, v.info])), tokens: Object.fromEntries([...bots].map(([k, v]) => [k, v.token])) }) };
};
