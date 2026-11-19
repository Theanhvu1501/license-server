// Bộ máy quyết định gửi cảnh báo Telegram. Hàm thuần: không đọc DB, không gọi mạng, nhận `now` từ ngoài -> test được kỹ.
//
// Mỗi (người dùng, cảnh báo) có một "trạng thái" gồm:
//   active         cảnh báo còn đang diễn ra không
//   first_seen_at  lúc bắt đầu thấy (reset khi cảnh báo biến mất rồi quay lại)
//   last_sent_at   lần gửi cuối (null = chưa gửi bao giờ)
//   next_send_at   thời điểm sớm nhất được gửi tiếp (null = không gửi nữa)
//   snoozed_until  người dùng tắt tiếng tới lúc nào (chỉ để hiển thị; việc chặn do next_send_at lo)
// Mọi mốc thời gian là mili giây.
//
// Quy tắc:
//  - Cảnh báo mới phải tồn tại đủ debounceMs mới gửi (lọc báo động giả chớp nhoáng).
//  - Sau khi gửi: nhắc lại sau remindHours (0 = không nhắc).
//  - Cảnh báo biến mất rồi quay lại: chỉ gửi lại nếu đã quá cooldownMs kể từ lần gửi cuối (chống "nhấp nháy" làm spam).
//  - Tăng từ "cảnh báo" lên "lỗi" (vd sắp hết video -> hết video) thì gửi ngay, kể cả khi đang chờ nhắc lại.
//  - Tắt tiếng N giờ: im cho tới hết N giờ, nếu còn thì gửi lại một lần rồi theo quy tắc nhắc lại.

const SEV_RANK = { error: 0, warning: 1 };
const DEFAULT_CFG = { debounceMs: 45_000, cooldownMs: 3_600_000, hourMs: 3_600_000, purgeAfterMs: 7 * 86_400_000 };
const FIELDS = ["active", "sev", "title", "label", "first_seen_at", "last_seen_at", "last_sent_at", "next_send_at", "snoozed_until"];

const cut = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const labelOf = (a) => cut(a.channel ? `${a.channel} · ${a.machineName || ""}` : a.machineName || "", 160);
// minSeverity = mức thấp nhất người dùng muốn nhận: "error" -> chỉ lỗi; "warning" -> cả lỗi và cảnh báo
const passes = (sev, min) => (SEV_RANK[sev] ?? 1) <= (SEV_RANK[min] ?? 1);
const remindFrom = (settings, from, c) => (settings.remindHours > 0 ? from + settings.remindHours * c.hourMs : null);
const same = (a, b) => FIELDS.every((k) => (a?.[k] ?? null) === (b?.[k] ?? null));
const metaOf = (a) => ({ sev: a.severity, title: cut(a.title, 120), label: labelOf(a) });

/**
 * @param alerts   cảnh báo đang diễn ra TRONG PHẠM VI của người dùng này
 * @param states   hàng trạng thái hiện có của người dùng này
 * @param settings { minSeverity, remindHours }
 * @returns { upserts, toSend: [{alert, kind}], purge, next: Map(alert_id -> state) }
 *   kind: "new" | "remind" | "escalated"
 */
function plan({ alerts, states, settings, now, cfg }) {
  const c = { ...DEFAULT_CFG, ...cfg };
  const byId = new Map(states.map((s) => [s.alert_id, s]));
  const seen = new Set();
  const upserts = [], toSend = [], purge = [];
  const next = new Map();

  for (const a of alerts) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    const s = byId.get(a.id);
    let n, escalated = false;

    if (!s) {
      n = { alert_id: a.id, active: 1, ...metaOf(a), first_seen_at: now, last_seen_at: now, last_sent_at: null, next_send_at: now + c.debounceMs, snoozed_until: null };
    } else if (!s.active) {
      // Quay lại sau khi đã biến mất
      const earliest = s.last_sent_at != null ? Math.max(now + c.debounceMs, s.last_sent_at + c.cooldownMs) : now + c.debounceMs;
      const mute = s.snoozed_until && s.snoozed_until > now ? s.snoozed_until : 0;
      n = { ...s, active: 1, ...metaOf(a), first_seen_at: now, last_seen_at: now, next_send_at: Math.max(earliest, mute) };
    } else {
      n = { ...s, ...metaOf(a) };
      if (n.snoozed_until != null && n.snoozed_until <= now) n.snoozed_until = null;
      const muted = n.snoozed_until != null && n.snoozed_until > now;
      if (!muted && s.last_sent_at != null && s.sev === "warning" && a.severity === "error") { escalated = true; n.next_send_at = now; }
    }

    const due = n.next_send_at != null && n.next_send_at <= now;
    if (due && passes(a.severity, settings.minSeverity)) {
      const recurring = n.last_sent_at != null && n.first_seen_at > n.last_sent_at; // đã biến mất và quay lại sau lần gửi cuối
      const kind = n.last_sent_at == null || recurring ? "new" : escalated ? "escalated" : "remind";
      toSend.push({ alert: a, kind });
    }
    next.set(a.id, n);
    if (!same(s, n)) upserts.push(n);
  }

  for (const s of states) {
    if (seen.has(s.alert_id)) continue;
    if (s.active) upserts.push({ ...s, active: 0, last_seen_at: now });
    else if (now - (s.last_seen_at || 0) > c.purgeAfterMs) purge.push(s.alert_id);
  }
  return { upserts, toSend, purge, next };
}

/** Sau khi gửi THÀNH CÔNG một cảnh báo. */
function markSent(state, settings, now, cfg) {
  const c = { ...DEFAULT_CFG, ...cfg };
  return { ...state, last_sent_at: now, next_send_at: remindFrom(settings, now, c), snoozed_until: null };
}

/**
 * Đánh dấu "đã biết" mọi cảnh báo hiện có mà KHÔNG gửi gì. Gọi khi vừa kết nối, vừa bật lại, hoặc mở rộng mức nhận:
 * nếu không, người dùng sẽ bị dội cả loạt cảnh báo cũ ngay lập tức.
 */
function seed({ alerts, states, settings, now, cfg }) {
  const c = { ...DEFAULT_CFG, ...cfg };
  const byId = new Map(states.map((s) => [s.alert_id, s]));
  const out = [];
  for (const a of alerts) {
    const s = byId.get(a.id);
    const muted = s && s.snoozed_until && s.snoozed_until > now;
    out.push({
      ...(s || {}), alert_id: a.id, active: 1, ...metaOf(a),
      first_seen_at: s && s.active ? s.first_seen_at : now, last_seen_at: now, last_sent_at: now,
      next_send_at: muted ? s.snoozed_until : remindFrom(settings, now, c),
      snoozed_until: muted ? s.snoozed_until : null,
    });
  }
  return out;
}

/** hours > 0: tắt tiếng; hours = 0: bật lại. Trả trạng thái mới (chưa lưu). */
function applySnooze(state, alert, hours, settings, now, cfg) {
  const c = { ...DEFAULT_CFG, ...cfg };
  const base = state || { alert_id: alert.id, active: 1, ...metaOf(alert), first_seen_at: now, last_seen_at: now, last_sent_at: null, next_send_at: null, snoozed_until: null };
  if (hours > 0) {
    const until = now + hours * c.hourMs;
    return { ...base, next_send_at: until, snoozed_until: until };
  }
  // Bật lại: quay về lịch nhắc bình thường (nếu đã quá hạn thì gửi ở lượt kế tiếp)
  const nextAt = base.last_sent_at != null ? remindFrom(settings, base.last_sent_at, c) : now + c.debounceMs;
  return { ...base, snoozed_until: null, next_send_at: nextAt };
}

// ---------------------------------------------------------------------------------------------
// Nội dung tin nhắn: văn bản thuần (KHÔNG dùng parse_mode) nên tên kênh/máy chứa ký tự lạ không thể chèn định dạng hay liên kết.
// ---------------------------------------------------------------------------------------------

const ICON = { error: "🔴", warning: "🟡" };
const TAG = { new: "", remind: "🔁 Nhắc lại · ", escalated: "⬆️ Tăng mức · " };

/** @returns { text, included } — `included` là các mục đã nằm trong tin; mục không vừa sẽ gửi ở lượt sau. */
function formatMessage({ items, publicUrl = "", maxLen = 4096 }) {
  const rank = (it) => SEV_RANK[it.alert.severity] ?? 1;
  const sorted = [...items].sort((a, b) => rank(a) - rank(b));
  const ico = (a) => ICON[a.severity] || ICON.warning;
  const footer = publicUrl ? `\n\nXem chi tiết: ${publicUrl}` : "";

  if (sorted.length === 1) {
    const { alert: a, kind } = sorted[0];
    const where = [a.channel && `Kênh: ${a.channel}`, a.machineName && `Máy: ${a.machineName}`].filter(Boolean).join(" · ");
    const body = [`${ico(a)} ${TAG[kind]}${a.title}`, where, cut(a.detail, 600)].filter(Boolean).join("\n");
    return { text: cut(body + footer, maxLen), included: sorted };
  }

  const fresh = sorted.filter((i) => i.kind !== "remind").length;
  const remind = sorted.length - fresh;
  const parts = [fresh && `${fresh} mới`, remind && `${remind} nhắc lại`].filter(Boolean).join(", ");
  const head = `🔔 VidMaster · ${sorted.length} cảnh báo (${parts})`;
  const reserve = 90 + footer.length;
  const lines = [], included = [];
  let used = head.length;
  for (const it of sorted) {
    const a = it.alert;
    const line = `${ico(a)} ${TAG[it.kind]}${cut(a.title, 80)}${a.channel ? " · " + cut(a.channel, 60) : ""}${a.machineName ? ` (${cut(a.machineName, 40)})` : ""}\n    ${cut(a.detail, 140)}`;
    if (used + line.length + 2 > maxLen - reserve) break;
    lines.push(line); included.push(it); used += line.length + 2;
  }
  const rest = sorted.length - included.length;
  const text = [head, "", lines.join("\n\n"), rest ? `\n…và ${rest} cảnh báo khác (sẽ gửi ở lần sau)` : ""].join("\n") + footer;
  return { text: cut(text, maxLen), included };
}

module.exports = { plan, markSent, seed, applySnooze, formatMessage, passes, DEFAULT_CFG };
