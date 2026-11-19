// Tính toán cho dashboard tổng quan: hàm thuần, nhận dữ liệu đã đọc từ DB. Tách khỏi server để test được.

const { daysLeftOf } = require("./alerts");

const DAY_MS = 86400000;

// Ngày hiện tại (YYYY-MM-DD) theo múi giờ của người xem. tz = Date.getTimezoneOffset() của trình duyệt (VN = -420).
function todayForTz(tzMin, now = new Date()) {
  return new Date(now.getTime() - tzMin * 60000).toISOString().slice(0, 10);
}

// n ngày kết thúc ở `today`, cũ nhất trước.
function lastDays(n, today) {
  const [y, m, d] = today.split("-").map(Number);
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(y, m - 1, d - (n - 1 - i))).toISOString().slice(0, 10));
}

const STATUS_RANK = { error: 0, warning: 1, offline: 2, ok: 3, off: 4 };

/**
 * Phân loại từng kênh để trả lời "kênh nào ổn, kênh nào cần xử lý".
 *   off     = kênh đang tắt (chủ động tạm dừng, không tính là vấn đề)
 *   offline = máy chạy kênh này đang mất kết nối (không biết tình trạng thật)
 *   error / warning = có cảnh báo của kênh đó, hoặc của proxy kênh đang dùng
 *   ok      = không có vấn đề nào
 */
function classifyChannels({ machines, channels, alerts, onlineIds }) {
  const name = new Map(machines.map((m) => [m.machine_id, m.note || m.machine_id]));
  return channels.map((c) => {
    const mine = alerts.filter((a) =>
      a.machineId === c.machine_id && (a.channel === c.name || (c.proxy_key && a.proxyKey === c.proxy_key)));
    let status;
    if (!c.enabled) status = "off";
    else if (!onlineIds.has(c.machine_id)) status = "offline";
    else if (mine.some((a) => a.severity === "error")) status = "error";
    else if (mine.length) status = "warning";
    else status = "ok";
    return {
      machine_id: c.machine_id, machine_name: name.get(c.machine_id), name: c.name, status,
      reasons: [...new Set(mine.map((a) => a.title))],
      days_left: daysLeftOf(c), available: c.available, urls_total: c.urls_total,
      today_done: c.today_done || 0, videos_per_day: c.videos_per_day || 0,
      subscribers: c.subscribers, total_views: c.total_views,
    };
  }).sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.name.localeCompare(b.name, "vi"));
}

function countStatuses(list) {
  const counts = { ok: 0, warning: 0, error: 0, offline: 0, off: 0 };
  for (const c of list) counts[c.status]++;
  return counts;
}

/**
 * Sản lượng theo ngày.
 *   renderRows: [{day, n}]            số video render (tổng các kênh)
 *   eventRows:  [{day, level, n}]     kết quả upload: success | error
 */
function buildOutput({ days, renderRows, eventRows }) {
  const idx = new Map(days.map((d, i) => [d, i]));
  const out = days.map((day) => ({ day, render: 0, upload_ok: 0, upload_err: 0 }));
  for (const r of renderRows) if (idx.has(r.day)) out[idx.get(r.day)].render += r.n || 0;
  for (const r of eventRows) {
    if (!idx.has(r.day)) continue;
    if (r.level === "success") out[idx.get(r.day)].upload_ok += r.n || 0;
    else if (r.level === "error") out[idx.get(r.day)].upload_err += r.n || 0;
  }
  const sum = (k) => out.reduce((s, d) => s + d[k], 0);
  return { days: out, totals: { render: sum("render"), upload_ok: sum("upload_ok"), upload_err: sum("upload_err") } };
}

/**
 * Tăng trưởng lượt xem / sub.
 *   rows: [{machine_id, name, day, total_views, subscribers}] trong khoảng ngày xem
 *   current: [{machine_id, name, total_views, subscribers}] số liệu hiện tại của từng kênh
 *
 * Mỗi kênh được so với CHÍNH điểm đầu tiên của nó trong khoảng, rồi mới cộng lại. Nhờ vậy thêm một kênh mới
 * (đã có sẵn triệu view) không tạo ra cú nhảy "tăng trưởng" giả trên biểu đồ.
 */
function buildGrowth({ days, rows, current }) {
  const byCh = new Map();
  for (const r of rows) {
    if (r.total_views === null || r.total_views === undefined) continue;
    const k = `${r.machine_id}\u0000${r.name}`;
    if (!byCh.has(k)) byCh.set(k, []);
    byCh.get(k).push(r);
  }
  for (const pts of byCh.values()) pts.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));

  const series = days.map((day) => {
    let views = 0;
    for (const pts of byCh.values()) {
      if (day < pts[0].day) continue; // kênh chưa có dữ liệu ở ngày này
      let last = pts[0];
      for (const p of pts) { if (p.day <= day) last = p; else break; }
      views += last.total_views - pts[0].total_views;
    }
    return { day, views };
  });

  const perChannel = new Map();
  for (const c of current) perChannel.set(`${c.machine_id}\u0000${c.name}`, { machine_id: c.machine_id, name: c.name, views: c.total_views ?? null, subs: c.subscribers ?? null, gain: null, subs_gain: null });
  for (const [k, pts] of byCh) {
    const e = perChannel.get(k);
    if (!e || pts.length < 2) continue;
    const first = pts[0], last = pts[pts.length - 1];
    e.gain = last.total_views - first.total_views;
    if (first.subscribers !== null && first.subscribers !== undefined && last.subscribers !== null && last.subscribers !== undefined) e.subs_gain = last.subscribers - first.subscribers;
  }
  const list = [...perChannel.values()].filter((e) => e.views !== null);
  const hasHistory = list.some((e) => e.gain !== null);
  // Có lịch sử thì xếp theo mức tăng, chưa có thì xếp theo tổng view
  list.sort((a, b) => hasHistory ? (b.gain ?? -Infinity) - (a.gain ?? -Infinity) || b.views - a.views : b.views - a.views);

  const gains = list.filter((e) => e.gain !== null);
  return {
    has_history: hasHistory,
    series,
    views_total: list.reduce((s, e) => s + e.views, 0),
    subs_total: list.reduce((s, e) => s + (e.subs || 0), 0),
    views_gain: hasHistory ? gains.reduce((s, e) => s + e.gain, 0) : null,
    subs_gain: hasHistory ? gains.reduce((s, e) => s + (e.subs_gain || 0), 0) : null,
    has_views: list.length > 0,
    top: list.slice(0, 6),
  };
}

module.exports = { todayForTz, lastDays, classifyChannels, countStatuses, buildOutput, buildGrowth, DAY_MS };
