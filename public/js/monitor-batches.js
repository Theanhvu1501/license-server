/* Giám sát theo CHẾ ĐỘ của máy: phần hiển thị riêng cho máy làm theo MẺ (dùng cùng trang Giám sát với máy Auto).
 *   - m.mode: "auto" (kênh chạy theo cấu hình) | "batch" (làm theo mẻ) | "both" | "none" (chưa có kênh/mẻ)
 *   - Thẻ máy: huy hiệu chế độ; máy theo mẻ hiện từng mẻ (ngày/vòng, hành động đang chạy, kênh sắp hết lịch) thay cho số video Auto
 *   - Chi tiết máy: máy theo mẻ có tab "Mẻ", không có tab "Kênh" của Auto
 * Chỉ XEM. Mọi chuỗi từ server đi qua esc() trước khi chèn vào HTML. Gắn vào window.MonitorBatches. */
(function () {
  "use strict";
  const DAY = 86400000;
  const MODE = {
    auto: { label: "Auto", cls: "badge-brand" },
    batch: { label: "Theo mẻ", cls: "badge-purple" },
    both: { label: "Auto + Mẻ", cls: "badge-warning" },
    none: { label: "Chưa có kênh/mẻ", cls: "badge-secondary" },
  };
  const ACT_LABEL = { render: "Render", thumb: "Thay thumbnail", schedule: "Lên lịch" };
  const RUN_CHIP = { running: ["", "Đang chạy"], success: ["ok", "Thành công"], failed: ["err", "Thất bại"], canceled: ["warn", "Đã dừng"] };

  const modeOf = (m) => (m && MODE[m.mode] ? m.mode : "none");
  const modeBadge = (m) => { const x = MODE[modeOf(m)]; return '<span class="badge plain ' + x.cls + '">' + x.label + "</span>"; };

  // Tab nào hiện ở chi tiết máy: máy chỉ làm theo mẻ không có kênh Auto nên ẩn tab Kênh; máy chỉ Auto thì ẩn tab Mẻ
  const TAB_MODES = { batches: ["batch", "both"], channels: ["auto", "both", "none"] };
  const tabVisible = (tabId, m) => !TAB_MODES[tabId] || TAB_MODES[tabId].includes(modeOf(m));

  // Phần giữa thẻ máy cho chế độ mẻ: tối đa 3 mẻ
  function cardLines(m) {
    const bs = (m && m.batches) || [];
    if (!bs.length) return '<div class="now-idle">Chưa có mẻ nào</div>';
    const rows = bs.slice(0, 3).map((b) => {
      const run = (b.running || []).map((k) => ACT_LABEL[k] || k).join(", ");
      const warn = b.out ? '<span class="chip err">' + b.out + " hết lịch</span>" : b.soon ? '<span class="chip warn">' + b.soon + " sắp hết</span>" : "";
      return '<div class="now-item ' + (run ? "" : b.out ? "err" : b.soon ? "wait" : "") + '">'
        + '<div class="now-top"><span class="now-ch">' + esc(b.name) + '</span><span class="now-title">ngày ' + b.current_day + "/" + b.total_days + " · vòng " + b.round_no + " · " + b.channels + " kênh</span></div>"
        + '<div class="now-label"><b>' + (run ? "Đang " + esc(run.toLowerCase()) : "Không có hành động nào đang chạy") + "</b>" + warn + "</div></div>";
    });
    if (bs.length > 3) rows.push('<div class="stat-sub" style="text-align:center">+' + (bs.length - 3) + " mẻ khác</div>");
    return rows.join("");
  }

  function leftText(iso, warn) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return { cls: "", text: "Chưa có lịch" };
    const d = (t - Date.now()) / DAY, label = new Date(t).toLocaleDateString("vi-VN");
    if (d <= 0) return { cls: "err", text: label + " · đã hết lịch" };
    return { cls: d <= (Number(warn) || 0) ? "warn" : "ok", text: label + " · còn " + Math.ceil(d) + " ngày" };
  }
  function configText(kind, a) {
    a = a || {};
    // Đường dẫn thư mục chỉ ở trên máy, web không có và không hiện
    const parts = kind === "render" ? []
      : kind === "thumb" ? [a.numVideos ? a.numVideos + " video/kênh" : ""]
      : [a.numDays ? a.numDays + " ngày" : "", a.startDate ? "từ " + a.startDate : "", a.postTimes ? "giờ " + a.postTimes : ""];
    return parts.filter(Boolean).join(" · ");
  }

  function actionRow(kind, b, timeAgo) {
    const r = (b.runs || {})[kind], c = r ? RUN_CHIP[r.status] || ["", r.status] : null, cfg = configText(kind, (b.actions || {})[kind]);
    return '<div class="proc ' + (r && r.status === "failed" ? "err" : r && r.status === "running" ? "live" : "") + '">'
      + '<div class="proc-top"><span class="ch">' + ACT_LABEL[kind] + '</span><span class="ti">' + esc(cfg || (kind === "render" ? "thư mục đặt trong app" : "chưa đặt cài đặt")) + "</span>"
      + (c ? '<span class="chip ' + c[0] + '">' + esc(c[1]) + "</span>" : '<span class="chip">Chưa chạy</span>') + "</div>"
      + (r ? '<div class="proc-foot"><span class="msg"><b>' + esc(r.message || "") + "</b>" + (r.day ? " · ngày " + r.day : "") + '</span><span class="time">' + esc(timeAgo(r.at)) + "</span></div>" : "") + "</div>";
  }

  // Tab "Mẻ" trong chi tiết máy. batches: dữ liệu /api/projects của máy này.
  function tabHtml(m, batches, { empty, timeAgo }) {
    const list = (batches || []).filter((b) => b.machineId === m.machine_id);
    if (!list.length) return empty("folder", "Máy này chưa có mẻ nào", "Mẻ được tạo trong app VidMaster: menu “Mẻ” → “Thêm mẻ”. Web chỉ để theo dõi.");
    return list.map((b) => {
      const due = b.lastRenderAt ? Math.ceil((Date.parse(b.lastRenderAt) + Math.max(1, b.cycleDays) * DAY - Date.now()) / DAY) : null;
      const dueChip = due === null ? '<span class="chip">Chưa render lần nào</span>'
        : due <= 0 ? '<span class="chip err">Đã tới hạn render vòng mới</span>'
        : '<span class="chip ' + (due <= (b.warnDays || 1) ? "warn" : "") + '">Render vòng mới sau ' + due + " ngày</span>";
      const chs = (b.channels || []).map((c) => {
        const x = leftText(c.scheduledUntil, b.warnDays);
        return "<tr><td><strong>" + esc(c.name) + '</strong></td><td><span class="chip ' + x.cls + '">' + esc(x.text) + '</span></td><td class="muted">' + (c.lastTask ? esc(c.lastTask) + " · " + esc(timeAgo(c.lastTaskAt)) : "—") + "</td></tr>";
      }).join("");
      return '<div class="card" style="margin-bottom:var(--space-lg)">'
        + '<div class="section-title">' + icon("folder") + esc(b.name) + ' <span class="chip">Ngày ' + (b.currentDay || 1) + "/" + b.totalDays + " · vòng " + (b.roundNo || 1) + '</span> <span class="chip">' + b.videosPerDay + " video/ngày</span> " + dueChip + "</div>"
        + '<div class="proc-list">' + ["render", "thumb", "schedule"].map((k) => actionRow(k, b, timeAgo)).join("") + "</div>"
        + (chs ? '<div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>Kênh</th><th>Lịch tới</th><th>Tác vụ gần nhất</th></tr></thead><tbody>' + chs + "</tbody></table></div>" : '<div class="muted" style="padding:10px 0">Mẻ chưa có kênh.</div>')
        + "</div>";
    }).join("");
  }

  window.MonitorBatches = { modeOf, modeBadge, tabVisible, cardLines, tabHtml, leftText, configText, MODE };
})();
