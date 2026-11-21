/* Tab "Mẻ" trên web: CHỈ XEM. Mẻ và kênh trong mẻ được tạo và sửa trong app trên máy (app > server > web).
 * Cái cần biết: kênh nào sắp hết lịch để upload tiếp, và mẻ nào đang render / thay thumb / lên lịch.
 * "Lịch tới" do app tự báo khi chạy Auto lên lịch, không phải nhập tay.
 * Mọi chuỗi từ server đi qua esc() trước khi chèn vào HTML. */
(function () {
  "use strict";
  const RANK = { err: 0, warn: 1, ok: 2, none: 3 };
  const DAY = 86400000;
  const BADGE = { err: "badge-danger", warn: "badge-warning", ok: "badge-success", none: "badge-secondary" };
  const MARK = { err: "❌", warn: "⚠️", ok: "✅", none: "—" };

  // Tình trạng lịch của một kênh. warnDays = ngưỡng cảnh báo (ngày) đặt cho mẻ trong app.
  function schedStatus(iso, warnDays, now = Date.now()) {
    const t = iso ? Date.parse(iso) : NaN;
    if (!Number.isFinite(t)) return { key: "none", text: "Chưa có lịch", days: null };
    const label = new Date(t).toLocaleDateString("vi-VN");
    const left = (t - now) / DAY;
    if (left <= 0) return { key: "err", text: `${label} · đã hết lịch`, days: left };
    return { key: left <= (Number(warnDays) || 0) ? "warn" : "ok", text: `${label} · còn ${Math.ceil(left)} ngày`, days: left };
  }
  // Hạn render vòng tiếp theo = lần render cuối + chu kỳ
  function renderDue(lastRenderAt, cycleDays, now = Date.now()) {
    const t = lastRenderAt ? Date.parse(lastRenderAt) : NaN;
    if (!Number.isFinite(t)) return null;
    const left = Math.ceil((t + Math.max(1, Number(cycleDays) || 1) * DAY - now) / DAY);
    return { daysLeft: left, overdue: left <= 0 };
  }
  const ago = (iso) => { const m = Math.round((Date.now() - Date.parse(iso)) / 60000); return !Number.isFinite(m) ? "" : m < 1 ? "vừa xong" : m < 60 ? `${m} phút trước` : m < 1440 ? `${Math.round(m / 60)} giờ trước` : `${Math.round(m / 1440)} ngày trước`; };

  function mount(root) {
    const st = { batches: [], machines: [], closed: new Set(), loading: false };

    async function load(showToast) {
      st.loading = true;
      try {
        [st.batches, st.machines] = await Promise.all([api("/api/projects"), api("/api/project-machines")]);
        if (showToast) toast("Đã làm mới");
      } catch (e) { toast(e.message, "error"); }
      finally { st.loading = false; render(); }
    }

    const sorted = (b) => (b.channels || []).map((c) => ({ c, s: schedStatus(c.scheduledUntil, b.warnDays) }))
      .sort((a, b2) => RANK[a.s.key] - RANK[b2.s.key] || (a.s.days ?? 1e9) - (b2.s.days ?? 1e9) || a.c.name.localeCompare(b2.c.name));

    function render() {
      let bad = 0, soon = 0, total = 0;
      for (const b of st.batches) for (const { s } of sorted(b)) { total++; if (s.key === "err") bad++; else if (s.key === "warn") soon++; }
      const head = `<div class="cv-actions">
        <button type="button" class="btn btn-secondary" id="pr-refresh">${icon("refresh")}Làm mới</button>
        <span class="cv-count muted">${st.batches.length} mẻ · ${total} kênh${bad ? ` · <b style="color:var(--accent-danger)">${bad} hết lịch</b>` : ""}${soon ? ` · <b style="color:var(--accent-warning)">${soon} sắp hết</b>` : ""} · cấu hình mẻ sửa trong app</span></div>`;

      if (!st.machines.length) {
        root.innerHTML = head + `<div class="card"><div class="empty">${icon("machine")}<strong>Chưa có máy nào</strong>Máy xuất hiện sau khi bạn đăng nhập app VidMaster trên máy đó.</div></div>`;
        hydrateIcons(root); return;
      }

      const groups = st.machines.map((m) => {
        const mine = st.batches.filter((b) => b.machineId === m.machine_id);
        const open = !st.closed.has(m.machine_id), name = m.note || m.hostname || m.machine_id;
        let mBad = 0, mSoon = 0, chs = 0;
        for (const b of mine) for (const { s } of sorted(b)) { chs++; if (s.key === "err") mBad++; else if (s.key === "warn") mSoon++; }
        const status = m.status !== "active" ? '<span class="badge badge-danger plain">License bị thu hồi</span>' : m.online ? '<span class="badge badge-success plain"><i class="cv-dot on"></i>Online</span>' : '<span class="badge plain"><i class="cv-dot"></i>Offline</span>';
        const headHtml = `<div class="cv-ghead">
          <button type="button" class="cv-gtoggle" data-toggle="${esc(m.machine_id)}" aria-expanded="${open}" aria-label="${open ? "Thu gọn" : "Mở"} ${esc(name)}">${icon("chevron")}</button>
          <div class="cv-ginfo"><div class="cv-gtitle">${icon("machine")}<strong>${esc(name)}</strong>${status}</div></div>
          <div class="cv-gstats"><span><b>${mine.length}</b> mẻ</span><span><b>${chs}</b> kênh</span>${mBad ? `<span class="cv-gerr"><b>${mBad}</b> hết lịch</span>` : ""}${mSoon ? `<span class="cv-gwarn">${icon("alert")}${mSoon} sắp hết</span>` : ""}</div></div>`;

        const body = !open ? "" : mine.length ? mine.map((b) => {
          const due = renderDue(b.lastRenderAt, b.cycleDays);
          const rows = sorted(b).map(({ c, s }) => `<tr>
            <td><strong>${esc(c.name)}</strong></td>
            <td><span class="badge ${BADGE[s.key]}">${MARK[s.key]} ${esc(s.text)}</span></td>
            <td class="muted">${c.lastTask ? esc(c.lastTask) + " · " + esc(ago(c.lastTaskAt)) : "—"}</td></tr>`).join("");
          const dueCls = due ? (due.overdue ? "err" : due.daysLeft <= 1 ? "amber" : "cyan") : "";
          const dueChip = `<span class="proj-chip ${dueCls}">${icon("calendar")}${due ? (due.overdue ? "Đã tới hạn render vòng mới" : `Render vòng mới sau ${due.daysLeft} ngày`) : "Chưa render lần nào"}</span>`;
          return `<div class="proj-round"><div class="proj-rhead"><div class="proj-rinfo">
              <div class="proj-rtitle">${icon("folder")}<strong>${esc(b.name)}</strong><span class="proj-count">${(b.channels || []).length} kênh</span></div>
              <div class="proj-chips"><span class="proj-chip brand">${icon("film")}${b.totalDays} ngày × ${b.videosPerDay} video/ngày</span><span class="proj-chip cyan">${icon("clock")}Ngày ${b.currentDay || 1}/${b.totalDays} · vòng ${b.roundNo || 1}</span><span class="proj-chip amber">${icon("bell")}Báo khi còn ≤ ${b.warnDays} ngày</span>${dueChip}</div>
              ${b.description ? `<div class="proj-desc">${esc(b.description)}</div>` : ""}</div></div>
            ${rows ? `<div class="proj-tbl table-wrap"><table class="cv-table"><thead><tr><th>Kênh</th><th>Lịch tới</th><th>Tác vụ gần nhất</th></tr></thead><tbody>${rows}</tbody></table></div>`
              : `<div class="proj-empty">${icon("film")}<span>Mẻ chưa có kênh. Thêm kênh trong app.</span></div>`}</div>`;
        }).join("") : `<div class="cv-gempty">${icon("folder")}<div><strong>Máy này chưa có mẻ nào</strong><span>Tạo mẻ trong app VidMaster: menu “Mẻ” → “Thêm mẻ”.</span></div></div>`;
        return `<section class="card cv-group${open ? "" : " closed"}">${headHtml}${body}</section>`;
      }).join("");

      root.innerHTML = head + groups;
      hydrateIcons(root);
    }

    root.addEventListener("click", (e) => {
      if (e.target.closest("#pr-refresh")) return load(true);
      const t = e.target.closest("[data-toggle]");
      if (t) { const k = t.dataset.toggle; st.closed.has(k) ? st.closed.delete(k) : st.closed.add(k); render(); }
    });

    render(); load();
    const timer = setInterval(() => { if (!document.hidden && root.offsetParent !== null) load(); }, 30000);
    return { reload: load, destroy: () => clearInterval(timer) };
  }

  window.ProjectsView = { mount, schedStatus, renderDue };
})();
