// Luật cảnh báo: hàm thuần, nhận dữ liệu đã đọc từ DB và trả danh sách cảnh báo.
// Tách riêng khỏi server để test được mà không cần HTTP/DB.

const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULTS = {
  offlineMin: 5,          // máy không gửi tín hiệu quá số phút này -> cảnh báo offline
  proxyWarnDays: 3,       // proxy còn <= số ngày này -> cảnh báo sắp hết hạn
  lowVideoDays: 3,        // kênh còn video cho < số ngày này -> cảnh báo
  scheduleWarnDays: 1,    // lịch đăng đã đặt chỉ còn kéo dài <= số ngày này -> cảnh báo (mặc định 1 ngày)
  snapshotStaleMin: 30,   // snapshot cũ hơn mức này thì không tin số liệu kênh để cảnh báo
};

// "YYYY-MM-DD" -> số ngày còn lại tính theo ngày dương lịch của `now` (âm = đã quá hạn).
// Hết hạn hết NGÀY ghi trên hạn: hạn hôm nay vẫn dùng được đến 23:59.
function daysUntil(dateStr, now = new Date()) {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const end = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((end - today) / DAY_MS);
}

// Số ngày video còn lại = số video chưa xử lý / số video mỗi ngày. null nếu không tính được.
function daysLeftOf(channel) {
  const perDay = Number(channel.videos_per_day) || 0;
  if (perDay <= 0) return null;
  return Math.round(((Number(channel.available) || 0) / perDay) * 10) / 10;
}

const SEV_RANK = { error: 0, warning: 1, info: 2 };

/**
 * @param {{machines, channels, proxies, now?: Date, options?: object}} input
 *   machines: [{ machine_id, note, status, last_seen_at, last_snapshot_at }]
 *   channels: [{ machine_id, name, enabled, upload_enabled, has_gpm, post_times, videos_per_day,
 *                available, urls_total, upload_error, upload_waiting, scheduled_until }]
 *   proxies:  [{ id, machine_id, proxy_key, label, expires_at, alive, last_error, in_use }]
 *   batches:  [{ id, machine_id, name, warn_days, cycle_days, last_render_at, channels: [{ gpm_profile_id, name, scheduled_until }] }]
 *             (mẻ làm theo mẻ: ngưỡng báo nằm ở từng mẻ, không dùng cài đặt chung)
 */
function computeAlerts({ machines, channels, proxies, batches = [], now = new Date(), options = {} }) {
  const o = { ...DEFAULTS, ...options };
  const out = [];
  const byMachine = new Map(machines.map((m) => [m.machine_id, m]));
  const mName = (id) => byMachine.get(id)?.note || id;

  for (const m of machines) {
    if (m.status !== "active" || !m.last_seen_at) continue; // chưa từng kết nối thì không báo offline
    const ageMin = (now.getTime() - Date.parse(m.last_seen_at)) / 60000;
    if (Number.isFinite(ageMin) && ageMin > o.offlineMin) {
      out.push({
        id: `machine_offline:${m.machine_id}`, type: "machine_offline", severity: "warning",
        machineId: m.machine_id, machineName: mName(m.machine_id),
        title: "Máy mất kết nối",
        detail: `Không nhận được tín hiệu từ máy trong ${Math.floor(ageMin)} phút.`,
      });
    }
  }

  for (const p of proxies) {
    if (p.in_use === 0) continue; // proxy không còn kênh nào dùng thì không cần cảnh báo
    const base = { machineId: p.machine_id, machineName: mName(p.machine_id), proxyId: p.id, proxyKey: p.proxy_key };
    // Hiện địa chỉ thật (ip:port) để người xem biết đúng proxy nào; proxy_key chỉ là mã băm nội bộ, không có ý nghĩa với con người
    const addr = p.host_port ? String(p.host_port).replace(/^[a-z0-9]+:\/\//i, "") : "";
    const name = p.label ? `${p.label} (${addr || p.proxy_key})` : addr || p.proxy_key;
    const d = daysUntil(p.expires_at, now);
    if (d !== null && d < 0) {
      out.push({ ...base, id: `proxy_expired:${p.id}`, type: "proxy_expired", severity: "error", title: "Proxy đã hết hạn", detail: `${name} hết hạn ${p.expires_at} (quá ${-d} ngày).` });
    } else if (d !== null && d <= o.proxyWarnDays) {
      out.push({ ...base, id: `proxy_expiring:${p.id}`, type: "proxy_expiring", severity: "warning", title: d === 0 ? "Proxy hết hạn hôm nay" : "Proxy sắp hết hạn", detail: `${name} còn ${d} ngày (hết hạn ${p.expires_at}).` });
    }
    if (p.alive === 0) {
      out.push({ ...base, id: `proxy_dead:${p.id}`, type: "proxy_dead", severity: "error", title: "Proxy không kết nối được", detail: `${name}${p.last_error ? ` — ${p.last_error}` : ""}` });
    }
  }

  for (const c of channels) {
    const m = byMachine.get(c.machine_id);
    const base = { machineId: c.machine_id, machineName: mName(c.machine_id), channel: c.name };

    if (c.upload_error > 0) {
      out.push({ ...base, id: `upload_error:${c.machine_id}:${c.name}`, type: "upload_error", severity: "error", title: "Video upload lỗi", detail: `${c.upload_error} video upload lỗi.` });
    }
    if (c.upload_waiting > 0) {
      out.push({ ...base, id: `upload_waiting:${c.machine_id}:${c.name}`, type: "upload_waiting", severity: "warning", title: "Video đang chờ upload", detail: `${c.upload_waiting} video đã render nhưng chưa đăng được (GPM chưa mở hoặc hết slot).` });
    }

    // Số liệu kênh chỉ đáng tin khi snapshot còn mới và kênh đang chạy.
    if (!c.enabled || !m?.last_snapshot_at) continue;
    const snapAgeMin = (now.getTime() - Date.parse(m.last_snapshot_at)) / 60000;
    if (!(snapAgeMin <= o.snapshotStaleMin)) continue;

    const left = daysLeftOf(c);
    if (left !== null && c.urls_total !== null && c.urls_total !== undefined) {
      if (left <= 0) {
        out.push({ ...base, id: `low_videos:${c.machine_id}:${c.name}`, type: "low_videos", severity: "error", title: "Kênh hết video", detail: "Không còn video nào để đăng. Cần thêm URL nguồn." });
      } else if (left < o.lowVideoDays) {
        out.push({ ...base, id: `low_videos:${c.machine_id}:${c.name}`, type: "low_videos", severity: "warning", title: "Kênh sắp hết video", detail: `Còn khoảng ${left} ngày video (${c.available} video, ${c.videos_per_day}/ngày).` });
      }
    }

    // Lịch đăng: cảnh báo khi kênh ĐÃ có scheduled_until (từ Auto Lên lịch hoặc snapshot) và sắp/đã hết.
    // Không cần upload_enabled/has_gpm/post_times vì kênh upload tay vẫn cần theo dõi lịch.
    if (c.scheduled_until) {
      const t = Date.parse(c.scheduled_until);
      if (Number.isFinite(t)) {
        const daysLeft = (t - now.getTime()) / DAY_MS;
        if (daysLeft <= 0) {
          out.push({ ...base, id: `schedule_low:${c.machine_id}:${c.name}`, type: "schedule_low", severity: "error", title: "Kênh hết lịch đăng", detail: "Video đã lên lịch cuối cùng đã qua, chưa có lịch mới." });
        } else if (daysLeft <= o.scheduleWarnDays) {
          const hrLeft = Math.max(1, Math.round(daysLeft * 24));
          out.push({ ...base, id: `schedule_low:${c.machine_id}:${c.name}`, type: "schedule_low", severity: "warning", title: "Kênh sắp hết lịch đăng", detail: `Lịch đã đặt chỉ còn kéo dài khoảng ${hrLeft < 24 ? hrLeft + " giờ" : Math.round(daysLeft) + " ngày"} nữa.` });
        }
      }
    }
  }

  // ---- Mẻ: (1) kênh trong mẻ sắp/đã hết lịch  (2) mẻ tới hạn render vòng mới
  for (const b of Array.isArray(batches) ? batches : []) {
    if (!b || typeof b !== "object") continue;
    const warn = Number.isFinite(Number(b.warn_days)) ? Math.max(0, Number(b.warn_days)) : o.scheduleWarnDays;
    const bn = String(b.name || "Mẻ");
    const base = { machineId: b.machine_id, machineName: mName(b.machine_id) };

    for (const c of Array.isArray(b.channels) ? b.channels : []) {
      if (!c) continue;
      const t = Date.parse(c.scheduled_until);
      if (!Number.isFinite(t)) continue; // chưa từng lên lịch thì không phải "hết lịch"
      const left = (t - now.getTime()) / DAY_MS;
      const id = `batch_schedule:${b.id}:${c.gpm_profile_id}`, ch = c.name || c.gpm_profile_id;
      if (left <= 0) out.push({ ...base, id, type: "schedule_low", severity: "error", channel: ch, title: "Kênh hết lịch đăng", detail: `Kênh trong mẻ “${bn}” đã hết lịch đăng. Cần lên lịch mẻ tiếp.` });
      else if (left <= warn) {
        const hrs = Math.max(1, Math.round(left * 24));
        out.push({ ...base, id, type: "schedule_low", severity: "warning", channel: ch, title: "Kênh sắp hết lịch đăng", detail: `Kênh trong mẻ “${bn}” chỉ còn lịch đăng khoảng ${hrs < 24 ? hrs + " giờ" : Math.round(left) + " ngày"} nữa.` });
      }
    }

    const lr = Date.parse(b.last_render_at);
    if (Number.isFinite(lr)) {
      const cycle = Math.max(1, Number(b.cycle_days) || 1);
      const left = (lr + cycle * DAY_MS - now.getTime()) / DAY_MS;
      const id = `batch_render_due:${b.id}`;
      if (left <= 0) out.push({ ...base, id, type: "batch_render_due", severity: "error", title: "Mẻ đã tới hạn render vòng mới", detail: `Mẻ “${bn}” render lần cuối cách đây hơn ${cycle} ngày (chu kỳ của mẻ).` });
      else if (left <= warn) out.push({ ...base, id, type: "batch_render_due", severity: "warning", title: "Mẻ sắp tới hạn render vòng mới", detail: `Mẻ “${bn}” còn khoảng ${Math.max(1, Math.round(left * 24)) < 24 ? Math.max(1, Math.round(left * 24)) + " giờ" : Math.round(left) + " ngày"} là tới hạn render vòng mới.` });
    }
  }

  return out.sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || a.title.localeCompare(b.title, "vi"));
}

module.exports = { computeAlerts, daysUntil, daysLeftOf, DEFAULTS };
