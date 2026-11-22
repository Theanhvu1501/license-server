// Nối với nhà cung cấp proxy để lấy NGÀY HẾT HẠN tự động (app VidMaster không biết được hạn của proxy thuê).
//
// - Mỗi nhà cung cấp là một "adapter": nhận key, trả danh sách [{ ref, ip, port, user, type, loai, expiresAt }].
//   Thêm nhà cung cấp mới = viết thêm một adapter trong ADAPTERS, phần còn lại dùng chung.
// - API key được mã hóa khi lưu (AES-256-GCM), KHÔNG BAO GIỜ trả về trình duyệt, KHÔNG nằm trong URL (gửi bằng POST).
// - Ghép với proxy của app bằng "ip:port" (app không gửi mật khẩu proxy lên server nên không thể ghép bằng mật khẩu).

const { encryptKey, decryptKey } = require("./secrets");

const SYNC_EVERY_MS = 30 * 60 * 1000;
const MIN_MANUAL_GAP_MS = 30 * 1000;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_BODY_CHARS = 2 * 1024 * 1024;
const GAP_BETWEEN_CALLS_MS = 250; // không dồn dập: API không công bố giới hạn tốc độ

// ---------------------------------------------------------------------------------------------
// Bộ đọc phản hồi
// ---------------------------------------------------------------------------------------------

// Tài liệu proxy.vn ví dụ JSON KHÔNG hợp lệ (IP không có ngoặc kép, thiếu dấu phẩy, các object nối nhau không có [ ]).
// Thử JSON chuẩn trước; không được thì tách từng {...} và đọc từng trường.
function parseLooseObjects(text) {
  const t = String(text ?? "").trim();
  if (!t) return [];
  try {
    const j = JSON.parse(t);
    return (Array.isArray(j) ? j : [j]).filter((x) => x && typeof x === "object");
  } catch { /* rơi xuống đọc lỏng */ }
  const out = [];
  for (const m of t.matchAll(/\{[^{}]*\}/g)) {
    const o = {};
    for (const f of m[0].matchAll(/"([A-Za-z_]+)"\s*:\s*("(?:[^"\\]|\\.)*"|[^,}\s]+)/g)) {
      let v = f[2];
      if (v.startsWith('"')) { try { v = JSON.parse(v); } catch { v = v.slice(1, -1); } }
      else if (/^-?\d+(\.\d+)?$/.test(v)) v = Number(v);
      o[f[1]] = v;
    }
    if (Object.keys(o).length) out.push(o);
  }
  return out;
}

// "time" là unix giây (ví dụ 1726675021). Chấp nhận cả mili giây. Không hợp lệ -> null.
function unixToIso(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n > 1e12 ? n : n * 1000;
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  return Number.isNaN(d.getTime()) || y < 2000 || y > 2100 ? null : d.toISOString();
}

const addrOf = (ip, port) => `${String(ip).trim()}:${String(port).trim()}`.toLowerCase();

function normalizeItem(o, loai) {
  // "proxy": "ip:port:user:pass" - chỉ lấy 3 phần đầu, mật khẩu không bao giờ được đọc ra khỏi chuỗi
  const parts = typeof o.proxy === "string" ? o.proxy.split(":") : [];
  const ip = String(o.ip ?? parts[0] ?? "").trim();
  const port = String(o.port ?? parts[1] ?? "").trim();
  if (!ip || !/^\d{1,5}$/.test(port)) return null;
  return {
    ref: o.idproxy !== undefined && o.idproxy !== null ? String(o.idproxy) : addrOf(ip, port),
    ip, port, addr: addrOf(ip, port),
    user: String(o.user ?? parts[2] ?? "").slice(0, 80),
    type: String(o.type ?? "").slice(0, 20),
    loai: String(o.loaiproxy ?? loai ?? "").slice(0, 40),
    expiresAt: unixToIso(o.time),
  };
}

// ---------------------------------------------------------------------------------------------
// Adapter proxy.vn
// ---------------------------------------------------------------------------------------------

// Đúng danh sách loại ghi trong tài liệu của listproxy.php
const PROXYVN_TYPES = ["Viettel", "FPT", "VNPT", "US", "DatacenterA", "DatacenterB", "DatacenterC", "GoiViettel", "GoiVNPT", "GoiFPT", "GoiDATACENTER", "4Gvinaphone", "PRIVATE"];

class ProviderError extends Error {
  constructor(message, { fatal = false, network = false } = {}) { super(message); this.fatal = fatal; this.network = network; }
}

const proxyvn = {
  label: "proxy.vn",
  // Địa chỉ cố định (không cho người dùng nhập URL tùy ý -> không có SSRF). Biến môi trường chỉ để chạy test.
  baseUrl: () => process.env.PROXYVN_BASE_URL || "https://proxy.vn/apiv2",

  async fetchAll({ key, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onType = () => {} }) {
    const items = [];
    let net = 0, answered = 0, last104 = 0;
    const scrub = (s) => String(s).split(key).join("***");

    for (const loai of PROXYVN_TYPES) {
      let res;
      try {
        res = await fetchImpl(`${this.baseUrl()}/listproxy.php`, {
          method: "POST", // key trong body, không nằm trên URL nên không lọt vào log
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ key, loaiproxy: loai, idproxy: "all" }).toString(),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (e) { net++; onType(loai, "network"); await sleep(GAP_BETWEEN_CALLS_MS); continue; }

      let text = "";
      try { text = (await res.text()).slice(0, MAX_BODY_CHARS); } catch { net++; continue; }
      if (res.status >= 500) { net++; onType(loai, `http ${res.status}`); await sleep(GAP_BETWEEN_CALLS_MS); continue; }
      answered++;

      const objs = parseLooseObjects(text);
      const status = (objs[0] && Number(objs[0].status)) || null;
      if (objs.some((o) => Number(o.status) === 101)) throw new ProviderError("Key không đúng hoặc không tồn tại", { fatal: true });
      const good = objs.filter((o) => (o.status === undefined || Number(o.status) === 100)).map((o) => normalizeItem(o, loai)).filter(Boolean);
      if (!good.length && status === 104) last104++;
      items.push(...good);
      onType(loai, good.length);
      await sleep(GAP_BETWEEN_CALLS_MS);
    }
    if (net === PROXYVN_TYPES.length) throw new ProviderError("Không kết nối được tới proxy.vn", { network: true });
    return { items, partial: net > 0, answered, noneFound: items.length === 0 && last104 === answered };
  },
};

const ADAPTERS = { proxyvn };

// ---------------------------------------------------------------------------------------------
// Module: bảng, đồng bộ, API quản trị
// ---------------------------------------------------------------------------------------------

module.exports = function createProviders({ app, run, get, all, authenticate, requirePermission, fetchImpl = globalThis.fetch, log = console, sleepFn }) {
  const syncing = new Set();
  let onSynced = null; // gọi sau mỗi lần đồng bộ thành công (channels dùng để cập nhật hạn đã biết của các kênh)
  const lastManual = new Map();
  let timer = null;
  const nowIso = () => new Date().toISOString();

  async function initDb() {
    await run(`CREATE TABLE IF NOT EXISTS proxy_providers (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL, key_enc TEXT NOT NULL, key_hint TEXT,
      enabled INTEGER DEFAULT 1, last_sync_at TEXT, last_status TEXT, last_message TEXT, created_at TEXT NOT NULL)`);
    await run(`CREATE TABLE IF NOT EXISTS provider_proxies (
      provider_id INTEGER NOT NULL, ref TEXT NOT NULL, addr TEXT NOT NULL, ip TEXT, port TEXT, proxy_user TEXT, type TEXT, loai TEXT,
      expires_at TEXT, synced_at TEXT,
      PRIMARY KEY (provider_id, ref),
      FOREIGN KEY (provider_id) REFERENCES proxy_providers(id) ON DELETE CASCADE)`);
    await run("CREATE INDEX IF NOT EXISTS idx_pp_addr ON provider_proxies(addr)");
    // Chủ sở hữu: mỗi tài khoản có nhà cung cấp riêng (owner_id = id người dùng). owner_id = 0 là nhà cung cấp DÙNG CHUNG của hệ thống
    // (dữ liệu cũ, trước khi có cột này, đều là loại này) và chỉ làm dự phòng khi tài khoản đó không có nhà cung cấp riêng biết proxy.
    if (!(await all("SELECT name FROM pragma_table_info('proxy_providers')")).some((r) => r.name === "owner_id")) {
      await run("ALTER TABLE proxy_providers ADD COLUMN owner_id INTEGER NOT NULL DEFAULT 0");
    }
    await run("CREATE INDEX IF NOT EXISTS idx_pprov_owner ON proxy_providers(owner_id)");
  }

  // Đổ hạn từ kho của nhà cung cấp sang proxy của các máy (ghép theo ip:port). Giữ hạn cuối cùng đã biết nếu proxy
  // biến mất khỏi danh sách (thường là đã hết hạn và bị gỡ) để web vẫn báo "đã hết hạn" chứ không quên mất.
  // Chỉ nhận hạn từ nhà cung cấp CỦA CHỦ máy chứa proxy đó (hoặc nhà cung cấp chung owner_id = 0): proxy của người này không bao giờ
  // nhận hạn từ nhà cung cấp của người kia dù trùng ip:port. Nhà cung cấp riêng được ưu tiên hơn nhà cung cấp chung.
  async function applyExpiry(machineId = null) {
    await run(
      `UPDATE proxies SET expires_at = (
           SELECT pp.expires_at FROM provider_proxies pp JOIN proxy_providers pr ON pr.id = pp.provider_id
           WHERE pp.addr = proxies.addr AND pp.expires_at IS NOT NULL
             AND (pr.owner_id = 0 OR pr.owner_id = (SELECT m.user_id FROM machines m WHERE m.machine_id = proxies.machine_id))
           ORDER BY (pr.owner_id = 0), pp.expires_at DESC LIMIT 1),
         expires_source = 'provider'
       WHERE addr IN (SELECT addr FROM provider_proxies WHERE expires_at IS NOT NULL)
         AND EXISTS (
           SELECT 1 FROM provider_proxies pp JOIN proxy_providers pr ON pr.id = pp.provider_id
           WHERE pp.addr = proxies.addr AND pp.expires_at IS NOT NULL
             AND (pr.owner_id = 0 OR pr.owner_id = (SELECT m.user_id FROM machines m WHERE m.machine_id = proxies.machine_id)))
         ${machineId ? "AND machine_id = ?" : ""}`,
      machineId ? [machineId] : []);
  }

  async function setStatus(id, status, message, touchSync = true) {
    await run(`UPDATE proxy_providers SET last_status = ?, last_message = ?${touchSync ? ", last_sync_at = ?" : ""} WHERE id = ?`,
      touchSync ? [status, String(message).slice(0, 300), nowIso(), id] : [status, String(message).slice(0, 300), id]);
  }

  async function syncOne(id) {
    if (syncing.has(id)) return { skipped: true };
    const p = await get("SELECT * FROM proxy_providers WHERE id = ?", [id]);
    if (!p) return { skipped: true };
    const adapter = ADAPTERS[p.kind];
    if (!adapter) { await setStatus(id, "error", "Loại nhà cung cấp không được hỗ trợ"); return { error: true }; }
    syncing.add(id);
    try {
      await setStatus(id, "syncing", "Đang đồng bộ...", false);
      let key;
      try { key = decryptKey(p.key_enc); }
      catch { await setStatus(id, "error", "Không giải mã được key (SECRETS_KEY/JWT_SECRET đã đổi?). Hãy nhập lại key."); return { error: true }; }

      const r = await adapter.fetchAll({ key, fetchImpl, sleep: sleepFn });
      const ts = nowIso();
      for (const it of r.items) {
        await run(
          `INSERT INTO provider_proxies (provider_id, ref, addr, ip, port, proxy_user, type, loai, expires_at, synced_at) VALUES (?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(provider_id, ref) DO UPDATE SET addr=excluded.addr, ip=excluded.ip, port=excluded.port, proxy_user=excluded.proxy_user,
             type=excluded.type, loai=excluded.loai, expires_at=excluded.expires_at, synced_at=excluded.synced_at`,
          [id, it.ref, it.addr, it.ip, it.port, it.user, it.type, it.loai, it.expiresAt, ts]);
      }
      // Chỉ xóa proxy đã biến mất khi lần này hỏi được ĐỦ mọi loại (có loại lỗi mạng thì chưa biết chắc)
      if (!r.partial && r.items.length) {
        await run(`DELETE FROM provider_proxies WHERE provider_id = ? AND synced_at < ?`, [id, ts]);
      }
      await applyExpiry();
      if (onSynced) { try { await onSynced(id); } catch (e) { log.error("provider onSynced:", e?.message || e); } }
      const msg = r.noneFound ? "Kết nối được nhưng tài khoản chưa có proxy nào" : `Đã lấy ${r.items.length} proxy${r.partial ? " (một số loại lỗi mạng, sẽ thử lại)" : ""}`;
      await setStatus(id, r.partial ? "partial" : "ok", msg);
      return { ok: true, count: r.items.length };
    } catch (e) {
      const msg = e instanceof ProviderError ? e.message : "Lỗi không xác định khi đồng bộ";
      if (!(e instanceof ProviderError)) log.error("provider sync error:", e?.message || e);
      await setStatus(id, "error", msg);
      return { error: true, message: msg };
    } finally { syncing.delete(id); }
  }

  async function syncAll() {
    const list = await all("SELECT id FROM proxy_providers WHERE enabled = 1");
    for (const { id } of list) await syncOne(id);
  }

  // ---------------- Tra hạn của MỘT proxy theo IP ----------------
  // Tìm trong kho đã đồng bộ trước (nhanh). Không thấy thì hỏi LẦN LƯỢT từng nhà cung cấp đang bật (theo thứ tự thêm vào):
  // đồng bộ kho của nhà cung cấp đó, nếu có đúng IP thì DỪNG và trả hạn, không hỏi tiếp các nhà cung cấp sau.
  // Khớp ip:port trước; nếu không có thì khớp theo IP khi IP đó chỉ thuộc một proxy duy nhất (không đoán khi mơ hồ).
  // ownerId: chỉ nhìn vào nhà cung cấp của người này (và nhà cung cấp chung). Không truyền = nhìn tất cả (chỉ dùng nội bộ/quản trị).
  const scopeSql = (ownerId) => (ownerId == null ? { sql: "", params: [] } : { sql: " AND (p.owner_id = ? OR p.owner_id = 0)", params: [ownerId] });
  async function lookupCache(addr, ownerId = null) {
    const sc = scopeSql(ownerId);
    const exact = await get(`SELECT pp.expires_at, pp.provider_id, p.name FROM provider_proxies pp JOIN proxy_providers p ON p.id = pp.provider_id
      WHERE pp.addr = ? AND pp.expires_at IS NOT NULL${sc.sql} ORDER BY (p.owner_id = 0), pp.expires_at DESC LIMIT 1`, [addr, ...sc.params]);
    if (exact) return { expiresAt: exact.expires_at, providerId: exact.provider_id, providerName: exact.name, match: "addr" };
    const ip = addr.split(":")[0];
    const same = await all(`SELECT DISTINCT pp.addr FROM provider_proxies pp JOIN proxy_providers p ON p.id = pp.provider_id WHERE pp.ip = ? AND pp.expires_at IS NOT NULL${sc.sql}`, [ip, ...sc.params]);
    if (same.length === 1) {
      const r = await get(`SELECT pp.expires_at, pp.provider_id, p.name FROM provider_proxies pp JOIN proxy_providers p ON p.id = pp.provider_id WHERE pp.addr = ?${sc.sql} ORDER BY (p.owner_id = 0), pp.expires_at DESC LIMIT 1`, [same[0].addr, ...sc.params]);
      if (r) return { expiresAt: r.expires_at, providerId: r.provider_id, providerName: r.name, match: "ip" };
    }
    return null;
  }
  async function waitIdle(id, maxMs = 30000) {
    const t0 = Date.now();
    while (syncing.has(id) && Date.now() - t0 < maxMs) await new Promise((r) => setTimeout(r, 200));
  }
  // ownerId: chỉ hỏi nhà cung cấp của người này (riêng trước, chung sau). Thiếu ownerId thì KHÔNG tra (tránh tra nhầm sang nhà cung cấp của người khác).
  async function findExpiry(addrIn, { force = false, ownerId = null } = {}) {
    const addr = String(addrIn || "").trim().toLowerCase();
    if (!/^[a-z0-9.-]+:\d{1,5}$/.test(addr)) return null;
    if (ownerId == null) return null;
    if (!force) { const hit = await lookupCache(addr, ownerId); if (hit) return hit; }
    const list = await all("SELECT id FROM proxy_providers WHERE enabled = 1 AND (owner_id = ? OR owner_id = 0) ORDER BY (owner_id = 0), id", [ownerId]);
    for (const { id } of list) {
      const r = await syncOne(id);
      if (r && r.skipped) await waitIdle(id); // đang đồng bộ dở thì chờ xong rồi đọc kho
      const hit = await lookupCache(addr, ownerId);
      if (hit) return hit;
    }
    return null;
  }

  function start() {
    if (timer) return;
    // Lần đầu sau khi khởi động 20 giây (cho server ổn định), rồi định kỳ
    const first = setTimeout(() => syncAll().catch((e) => log.error("provider syncAll:", e)), 20000); first.unref?.();
    timer = setInterval(() => syncAll().catch((e) => log.error("provider syncAll:", e)), SYNC_EVERY_MS);
    timer.unref?.();
  }
  function stop() { clearInterval(timer); timer = null; }

  // ---------------- API ----------------
  // Hai nhóm: /api/providers = nhà cung cấp CỦA CHÍNH người đang đăng nhập (quyền providers:own hoặc providers:manage);
  // /api/admin/providers = nhà cung cấp DÙNG CHUNG (owner_id = 0, quyền providers:manage), làm dự phòng cho ai không có nhà cung cấp riêng.
  // Mọi thao tác trên một nhà cung cấp đều kiểm tra chủ: không ai đọc/sửa/xóa/đồng bộ nhà cung cấp của người khác, kể cả admin qua nhóm "riêng".
  const hasPerm = (req, p) => (req.user?.permissions || []).includes(p);
  const mayOwn = (req) => hasPerm(req, "providers:own") || hasPerm(req, "providers:manage");
  const ownGuard = [authenticate, (req, res, next) => (mayOwn(req) ? next() : res.status(403).json({ message: "Bạn chưa được cấp quyền kết nối nhà cung cấp proxy" }))];
  const sharedGuard = [authenticate, requirePermission("providers:manage")];
  const view = (p, extra = {}) => ({ id: p.id, kind: p.kind, kind_label: ADAPTERS[p.kind]?.label || p.kind, name: p.name, key_hint: p.key_hint, enabled: !!p.enabled,
    status: syncing.has(p.id) ? "syncing" : p.last_status, message: p.last_message, last_sync_at: p.last_sync_at, created_at: p.created_at, shared: p.owner_id === 0, ...extra });

  // ownerOf(req) -> owner_id mà nhóm API này được phép đụng
  const mount = (base, guard, ownerOf) => {
    const mine = (req, id) => get("SELECT * FROM proxy_providers WHERE id = ? AND owner_id = ?", [id, ownerOf(req)]);

    app.get(base, ...guard, async (req, res) => {
      try {
        const owner = ownerOf(req);
        const rows = await all("SELECT * FROM proxy_providers WHERE owner_id = ? ORDER BY id", [owner]);
        const counts = await all(`SELECT pp.provider_id AS id, COUNT(*) AS total,
          SUM(CASE WHEN EXISTS (SELECT 1 FROM proxies x WHERE x.addr = pp.addr AND x.in_use = 1) THEN 1 ELSE 0 END) AS used
          FROM provider_proxies pp JOIN proxy_providers pr ON pr.id = pp.provider_id WHERE pr.owner_id = ? GROUP BY pp.provider_id`, [owner]);
        const c = new Map(counts.map((x) => [x.id, x]));
        res.json({ kinds: Object.entries(ADAPTERS).map(([k, a]) => ({ kind: k, label: a.label })), shared: owner === 0,
          providers: rows.map((p) => view(p, { proxies_total: c.get(p.id)?.total || 0, proxies_used: c.get(p.id)?.used || 0 })) });
      } catch (e) { log.error("providers list:", e); res.status(500).json({ message: "Failed to list providers" }); }
    });

    app.post(base, ...guard, async (req, res) => {
      try {
        const kind = String(req.body?.kind || "");
        const name = String(req.body?.name || "").trim().slice(0, 60) || ADAPTERS[kind]?.label;
        const key = String(req.body?.apiKey || "").trim();
        if (!ADAPTERS[kind]) return res.status(400).json({ message: "Loại nhà cung cấp không được hỗ trợ" });
        if (key.length < 8 || key.length > 200 || /\s/.test(key)) return res.status(400).json({ message: "Key không hợp lệ" });
        const r = await run("INSERT INTO proxy_providers (kind, name, key_enc, key_hint, enabled, last_status, last_message, created_at, owner_id) VALUES (?,?,?,?,1,'syncing','Đang đồng bộ...',?,?)",
          [kind, name, encryptKey(key), key.slice(-4), nowIso(), ownerOf(req)]);
        syncOne(r.lastID).catch((e) => log.error("provider first sync:", e)); // chạy nền, giao diện sẽ hỏi lại trạng thái
        res.json({ message: "OK", id: r.lastID });
      } catch (e) { log.error("provider create:", e); res.status(500).json({ message: "Failed to create provider" }); }
    });

    app.put(`${base}/:id`, ...guard, async (req, res) => {
      try {
        const p = await mine(req, req.params.id);
        if (!p) return res.status(404).json({ message: "Provider not found" });
        const sets = [], params = [];
        if (req.body?.name !== undefined) { sets.push("name = ?"); params.push(String(req.body.name).trim().slice(0, 60) || p.name); }
        if (req.body?.enabled !== undefined) { sets.push("enabled = ?"); params.push(req.body.enabled ? 1 : 0); }
        let rekey = false;
        if (req.body?.apiKey) {
          const key = String(req.body.apiKey).trim();
          if (key.length < 8 || key.length > 200 || /\s/.test(key)) return res.status(400).json({ message: "Key không hợp lệ" });
          sets.push("key_enc = ?", "key_hint = ?"); params.push(encryptKey(key), key.slice(-4)); rekey = true;
        }
        if (!sets.length) return res.status(400).json({ message: "Không có gì để cập nhật" });
        await run(`UPDATE proxy_providers SET ${sets.join(", ")} WHERE id = ?`, [...params, p.id]);
        if (rekey) syncOne(p.id).catch((e) => log.error("provider resync:", e));
        res.json({ message: "OK" });
      } catch (e) { log.error("provider update:", e); res.status(500).json({ message: "Failed to update provider" }); }
    });

    app.delete(`${base}/:id`, ...guard, async (req, res) => {
      try {
        const p = await mine(req, req.params.id);
        if (!p) return res.status(404).json({ message: "Provider not found" });
        await run("DELETE FROM provider_proxies WHERE provider_id = ?", [p.id]);
        await run("DELETE FROM proxy_providers WHERE id = ?", [p.id]);
        // Bỏ hạn lấy từ nhà cung cấp này nếu không còn nhà cung cấp nào (của chủ đó hoặc chung) biết proxy đó. Điều kiện theo chủ máy
        // nên không xóa nhầm hạn lấy từ nhà cung cấp riêng của người khác.
        await applyExpiry();
        await run(`UPDATE proxies SET expires_at = NULL, expires_source = NULL
          WHERE expires_source = 'provider' AND NOT EXISTS (
            SELECT 1 FROM provider_proxies pp JOIN proxy_providers pr ON pr.id = pp.provider_id
            WHERE pp.addr = proxies.addr AND pp.expires_at IS NOT NULL
              AND (pr.owner_id = 0 OR pr.owner_id = (SELECT m.user_id FROM machines m WHERE m.machine_id = proxies.machine_id)))`);
        if (onSynced) { try { await onSynced(p.id); } catch (e) { log.error("provider onSynced:", e?.message || e); } }
        res.json({ message: "OK" });
      } catch (e) { log.error("provider delete:", e); res.status(500).json({ message: "Failed to delete provider" }); }
    });

    app.post(`${base}/:id/sync`, ...guard, async (req, res) => {
      try {
        const p = await mine(req, req.params.id);
        if (!p) return res.status(404).json({ message: "Provider not found" });
        if (syncing.has(p.id)) return res.status(409).json({ message: "Đang đồng bộ, vui lòng đợi" });
        const last = lastManual.get(p.id) || 0;
        if (Date.now() - last < MIN_MANUAL_GAP_MS) return res.status(429).json({ message: "Vừa đồng bộ xong, thử lại sau ít giây" });
        lastManual.set(p.id, Date.now());
        syncOne(p.id).catch((e) => log.error("provider manual sync:", e));
        res.status(202).json({ message: "OK" });
      } catch (e) { log.error("provider sync:", e); res.status(500).json({ message: "Failed to start sync" }); }
    });

    // Kho proxy của một nhà cung cấp + đang được kênh nào dùng. Không bao giờ có mật khẩu.
    // Với nhà cung cấp RIÊNG: chỉ liệt kê máy/kênh của chính chủ; với nhà cung cấp chung (admin): như trước.
    app.get(`${base}/:id/proxies`, ...guard, async (req, res) => {
      try {
        const p = await mine(req, req.params.id);
        if (!p) return res.status(404).json({ message: "Provider not found" });
        const rows = await all(`SELECT pp.ref, pp.ip, pp.port, pp.proxy_user, pp.type, pp.loai, pp.expires_at, pp.addr FROM provider_proxies pp WHERE pp.provider_id = ? ORDER BY pp.expires_at IS NULL, pp.expires_at`, [p.id]);
        const own = p.owner_id === 0 ? "" : " AND m.user_id = " + Number(p.owner_id);
        const used = await all(`SELECT x.addr, x.in_use, COALESCE(m.note, m.machine_id) AS machine_name, x.machine_id, x.proxy_key FROM proxies x JOIN machines m ON m.machine_id = x.machine_id WHERE x.addr IS NOT NULL${own}`);
        const chans = await all("SELECT c.machine_id, c.name, c.proxy_key FROM channels c JOIN machines m ON m.machine_id = c.machine_id WHERE c.proxy_key IS NOT NULL" + own);
        res.json(rows.map((r) => {
          const u = used.filter((x) => x.addr === r.addr && x.in_use);
          const names = u.flatMap((x) => chans.filter((c) => c.machine_id === x.machine_id && c.proxy_key === x.proxy_key).map((c) => c.name));
          return { ref: r.ref, ip: r.ip, port: r.port, user: r.proxy_user, type: r.type, loai: r.loai, expires_at: r.expires_at,
            in_use: u.length > 0, machines: [...new Set(u.map((x) => x.machine_name))], channels: names };
        }));
      } catch (e) { log.error("provider proxies:", e); res.status(500).json({ message: "Failed to load proxies" }); }
    });
  };
  mount("/api/providers", ownGuard, (req) => req.user.id);   // của chính mình
  mount("/api/admin/providers", sharedGuard, () => 0);       // dùng chung (admin)

  return { initDb, start, stop, syncOne, syncAll, applyExpiry, findExpiry, lookupCache, setOnSynced: (fn) => { onSynced = fn; } };
};

module.exports.internals = { parseLooseObjects, unixToIso, normalizeItem, encryptKey, decryptKey, PROXYVN_TYPES, ADAPTERS, ProviderError };
