/* Dashboard tổng quan dùng chung cho admin và user thường.
   Bố cục theo 5 vùng, đọc từ trên xuống: Sức khỏe -> Cần xử lý -> Sản lượng -> Tăng trưởng -> Danh sách kênh.
   Vùng thứ 5 ("giờ nào video nào hot") sẽ thêm sau, đã chừa chỗ. */
(function () {
  const { C } = Charts;
  const REFRESH_MS = 30000;
  const ST = {
    ok: { label: "Ổn", cls: "ok", color: C.ok, order: 0 },
    warning: { label: "Cần chú ý", cls: "warn", color: C.warn, order: 1 },
    error: { label: "Có lỗi", cls: "err", color: C.err, order: 2 },
    offline: { label: "Máy offline", cls: "", color: C.off, order: 3 },
    off: { label: "Đang tắt", cls: "", color: "#3b4658", order: 4 },
  };
  const SEV = { error: "err", warning: "warn" };
  const n = (v) => (v === null || v === undefined ? "—" : Charts.fmt(v));
  const sign = (v) => (v === null || v === undefined ? "—" : `${v > 0 ? "+" : ""}${Charts.fmt(v)}`);

  window.DashboardView = {
    /** @param opts.onOpenMachine (machineId) => void   nhảy sang trang chi tiết máy
     *  @param opts.onOpenMonitor () => void            nhảy sang tab Giám sát */
    mount(root, { onOpenMachine, onOpenMonitor, extra } = {}) {
      const st = { days: 7, filter: "all", data: null, loading: false, err: null, timer: null };
      try { const d = Number(sessionStorage.getItem("dash_days")); if ([7, 14, 30].includes(d)) st.days = d; } catch {}
      root.classList.add("dash");
      root.innerHTML = `<div class="dash-head"><div class="seg" id="dash-range" style="margin:0"></div><button class="btn btn-secondary" id="dash-refresh" aria-label="Làm mới">${icon("refresh")}</button></div><div id="dash-body"></div>`;
      const $b = root.querySelector("#dash-body");

      // ---------- 1. Sức khỏe ----------
      function zoneHealth(d) {
        const k = d.kpi, c = k.channels;
        const pct = k.today.target ? Math.min(100, Math.round((k.today.done / k.today.target) * 100)) : 0;
        const okPct = c.total ? Math.round((c.ok / c.total) * 100) : 0;
        const parts = ["ok", "warning", "error", "offline", "off"].map((s) => ({ label: ST[s].label, value: c[s], color: ST[s].color }));
        const legend = ["ok", "warning", "error", "offline", "off"].filter((s) => c[s] > 0).map((s) =>
          `<button type="button" class="lg" data-filter="${s}"><i style="background:${ST[s].color}"></i><span>${ST[s].label}</span><b class="num">${c[s]}</b></button>`).join("");
        return `<section class="card zone z-health" aria-label="Sức khỏe hệ thống">
          <div class="zone-title">${icon("activity")}<h3>Sức khỏe tổng quát</h3><span class="zn">1</span></div>
          <div class="health-grid">
            <div class="health-donut">${c.total
              ? `${Charts.donut(parts, { center: `${okPct}%`, sub: "kênh ổn" })}<div class="legend">${legend}</div>`
              : `<div class="empty small">${icon("tv")}<strong>Chưa có kênh nào</strong>Dữ liệu hiện sau khi app VidMaster kết nối và gửi snapshot.</div>`}</div>
            <div class="kpis">
              <div class="kpi"><div class="kpi-l">Máy online</div><div class="kpi-v num">${k.machines.online}<span>/${k.machines.total}</span></div><div class="kpi-s">${k.machines.running ? `<span class="live-chip"><i class="dot run"></i>${k.machines.running} đang chạy</span>` : "Không có máy nào đang chạy"}</div></div>
              <div class="kpi"><div class="kpi-l">Video hôm nay</div><div class="kpi-v num">${k.today.done}<span>/${k.today.target}</span></div><div class="progress" style="margin:8px 0 0"><i style="width:${pct}%"></i></div></div>
              <div class="kpi ${k.alerts.error ? "bad" : ""}"><div class="kpi-l">Lỗi cần xử lý</div><div class="kpi-v num" style="color:${k.alerts.error ? C.err : "inherit"}">${k.alerts.error}</div><div class="kpi-s">${k.alerts.warning ? `${k.alerts.warning} cảnh báo nhẹ` : "Không có cảnh báo nhẹ"}</div></div>
              <div class="kpi"><div class="kpi-l">Tổng kênh</div><div class="kpi-v num">${c.total}</div><div class="kpi-s">${c.off ? `${c.off} đang tắt` : "Tất cả đang bật"}</div></div>
            </div></div></section>`;
      }

      // ---------- 2. Cần xử lý ----------
      function zoneAttention(d) {
        const list = d.attention;
        const body = list.length ? `<div class="att-list">${list.slice(0, 8).map((a) => `
          <button type="button" class="att-item ${SEV[a.severity] || ""}" data-machine="${esc(a.machineId || "")}">
            <span class="alert-ico ${a.severity}">${icon(a.severity === "error" ? "alert" : "bell")}</span>
            <span class="body"><span class="t">${esc(a.title)}${a.channel ? ` · ${esc(a.channel)}` : ""}</span><span class="d">${esc(a.detail)}</span><span class="w">${esc(a.machineName || "")}</span></span>
            ${icon("chevronRight")}</button>`).join("")}</div>
          ${d.attention_total > 8 ? `<div class="zone-foot"><button type="button" class="btn-link" data-go="monitor">Xem tất cả ${d.attention_total} cảnh báo</button></div>` : ""}`
          : `<div class="empty small">${icon("checkCircle")}<strong>Mọi thứ đang ổn</strong>Không có gì cần xử lý lúc này.</div>`;
        return `<section class="card zone z-att" aria-label="Cần xử lý">
          <div class="zone-title">${icon("alert")}<h3>Cần xử lý</h3>${list.length ? `<span class="zcount ${d.kpi.alerts.error ? "err" : "warn"}">${d.attention_total}</span>` : ""}<span class="zn">2</span></div>${body}</section>`;
      }

      // ---------- 3. Sản lượng ----------
      function zoneOutput(d) {
        const o = d.output, t = o.totals;
        const rate = t.upload_ok + t.upload_err ? Math.round((t.upload_ok / (t.upload_ok + t.upload_err)) * 100) : null;
        const series = [{ key: "upload_ok", label: "Upload thành công", color: C.ok }, { key: "upload_err", label: "Upload lỗi", color: C.err }, { key: "render", label: "Render", color: C.brand }];
        return `<section class="card zone z-out" aria-label="Sản lượng">
          <div class="zone-title">${icon("film")}<h3>Sản lượng ${d.range.days} ngày</h3><span class="zn">3</span></div>
          <div class="out-sum"><div><b class="num">${n(t.render)}</b><span>video render</span></div><div><b class="num" style="color:${C.ok}">${n(t.upload_ok)}</b><span>upload thành công</span></div><div><b class="num" style="color:${t.upload_err ? C.err : "inherit"}">${n(t.upload_err)}</b><span>upload lỗi</span></div><div><b class="num">${rate === null ? "—" : rate + "%"}</b><span>tỉ lệ thành công</span></div></div>
          ${Charts.stackedBars(o.days, [series[0], series[1]])}
          <div class="chart-legend">${[series[0], series[1]].map((s) => `<span><i style="background:${s.color}"></i>${s.label}</span>`).join("")}<span class="muted">Render: ${n(t.render)}</span></div></section>`;
      }

      // ---------- 4. Tăng trưởng ----------
      function zoneGrowth(d) {
        const g = d.growth;
        const body = !g.has_views
          ? `<div class="empty small">${icon("activity")}<strong>Chưa có số liệu YouTube</strong>Điền cột Link kênh trong Sheet và làm mới số liệu kênh để thấy lượt xem và sub.</div>`
          : `<div class="out-sum"><div><b class="num">${Charts.short(g.views_total)}</b><span>tổng lượt xem</span></div><div><b class="num">${Charts.short(g.subs_total)}</b><span>tổng sub</span></div>
              <div><b class="num" style="color:${g.views_gain > 0 ? C.ok : "inherit"}">${g.views_gain === null ? "—" : sign(g.views_gain)}</b><span>view tăng ${d.range.days} ngày</span></div><div><b class="num" style="color:${g.subs_gain > 0 ? C.ok : "inherit"}">${g.subs_gain === null ? "—" : sign(g.subs_gain)}</b><span>sub tăng</span></div></div>
            ${g.has_history ? Charts.area(g.series.map((s) => ({ day: s.day, v: s.views })), { color: C.brand, unit: " view" })
              : `<div class="notice" style="margin:8px 0">${icon("info")}<div>Đang thu thập lịch sử. Biểu đồ tăng trưởng sẽ hiện sau khi có ít nhất 2 lần cập nhật số liệu kênh (app tự gửi mỗi vài phút, số liệu YouTube cập nhật mỗi lượt chạy).</div></div>`}
            <div class="top-title">${g.has_history ? "Kênh tăng mạnh nhất" : "Kênh nhiều view nhất"}</div>
            ${Charts.hbars(g.top.slice(0, 5).map((t) => ({ label: t.name, sub: t.machine_name, value: g.has_history ? (t.gain ?? 0) : t.views, color: C.brand })), { fmtValue: g.has_history ? sign : n })}`;
        return `<section class="card zone z-growth" aria-label="Tăng trưởng"><div class="zone-title">${icon("upload")}<h3>Tăng trưởng</h3><span class="zn">4</span></div>${body}</section>`;
      }

      // ---------- 5. (để dành) Giờ nào, video nào hot ----------
      function zoneHot() {
        if (extra?.hot) return extra.hot();
        return `<section class="card zone z-hot" aria-label="Video và khung giờ nổi bật"><div class="zone-title">${icon("clock")}<h3>Giờ nào, video nào đang hot</h3><span class="zn">5</span><span class="badge plain badge-brand" style="margin-left:auto">Sắp có</span></div>
          <div class="hot-ph"><div class="hot-bars" aria-hidden="true">${[30, 55, 40, 80, 65, 95, 50, 70, 35, 60, 45, 25].map((h) => `<i style="height:${h}%"></i>`).join("")}</div>
            <p>Khu vực này sẽ tổng hợp <b>khung giờ đăng hiệu quả nhất</b> và <b>video có lượt xem tăng nhanh</b>, để bạn biết nên đăng lúc nào và làm thêm dạng video nào.</p></div></section>`;
      }

      // ---------- Danh sách kênh ----------
      function zoneChannels(d) {
        const all = d.channels;
        const cnt = { all: all.length };
        for (const s of ["error", "warning", "offline", "ok", "off"]) cnt[s] = all.filter((c) => c.status === s).length;
        const list = st.filter === "all" ? all : all.filter((c) => c.status === st.filter);
        const tabs = [["all", "Tất cả"], ["error", "Có lỗi"], ["warning", "Cần chú ý"], ["offline", "Máy offline"], ["ok", "Ổn"], ["off", "Đang tắt"]]
          .filter(([k]) => k === "all" || cnt[k] > 0 || st.filter === k)
          .map(([k, l]) => `<button type="button" data-filter="${k}" class="${st.filter === k ? "active" : ""}">${l}<span class="n">${cnt[k]}</span></button>`).join("");
        const rows = list.map((c) => {
          const s = ST[c.status];
          const dl = c.days_left;
          const dlTxt = dl === null || dl === undefined || c.urls_total === null ? "—" : `${dl} ngày`;
          const dlCls = dl === null || dl === undefined || c.urls_total === null ? "" : dl <= 0 ? "err" : dl < 3 ? "warn" : "ok";
          return `<tr class="ch-row" data-machine="${esc(c.machine_id)}" tabindex="0" role="button" aria-label="Mở máy ${esc(c.machine_name)}">
            <td><span class="dot" style="background:${s.color}"></span></td>
            <td><div class="cell-t">${esc(c.name)}</div><div class="cell-s">${esc(c.machine_name)}</div></td>
            <td><span class="chip ${s.cls}">${s.label}</span>${c.reasons.length ? `<div class="cell-s">${esc(c.reasons.join(" · "))}</div>` : ""}</td>
            <td class="num">${n(c.today_done)}/${n(c.videos_per_day)}</td>
            <td><span class="chip ${dlCls}">${esc(dlTxt)}</span></td>
            <td class="num hide-sm">${n(c.total_views)}</td><td class="num hide-sm">${n(c.subscribers)}</td></tr>`;
        }).join("");
        return `<section class="card zone z-list" aria-label="Danh sách kênh">
          <div class="zone-title">${icon("tv")}<h3>Tất cả kênh</h3></div>
          <div class="seg chan-tabs">${tabs}</div>
          ${list.length ? `<div class="table-wrap"><table class="ch-table"><thead><tr><th></th><th>Kênh</th><th>Tình trạng</th><th>Hôm nay</th><th>Còn video</th><th class="hide-sm">View</th><th class="hide-sm">Sub</th></tr></thead><tbody>${rows}</tbody></table></div>`
            : `<div class="empty small">${icon("tv")}<strong>${all.length ? "Không có kênh nào ở nhóm này" : "Chưa có kênh nào"}</strong></div>`}</section>`;
      }

      function render() {
        const rg = root.querySelector("#dash-range");
        rg.innerHTML = [7, 14, 30].map((d) => `<button data-days="${d}" class="${st.days === d ? "active" : ""}">${d} ngày</button>`).join("");
        if (st.err && !st.data) { $b.innerHTML = `<div class="card"><div class="empty">${icon("alert")}<strong>Không tải được dashboard</strong>${esc(st.err)}</div></div>`; return; }
        if (!st.data) { $b.innerHTML = `<div class="dash-skel">${'<div class="card skel"></div>'.repeat(4)}</div>`; return; }
        const d = st.data;
        $b.innerHTML = `${zoneHealth(d)}<div class="dash-2col">${zoneAttention(d)}${zoneOutput(d)}</div><div class="dash-2col">${zoneGrowth(d)}${zoneHot()}</div>${zoneChannels(d)}`;
      }

      async function load(manual = false) {
        if (st.loading) return;
        st.loading = true;
        try {
          st.data = await api(`/api/monitor/dashboard?days=${st.days}&tz=${new Date().getTimezoneOffset()}`);
          st.err = null;
          render();
          if (manual) toast("Đã làm mới");
        } catch (e) { st.err = e.message; if (manual || !st.data) { render(); if (manual) toast(e.message, "error"); } }
        finally { st.loading = false; }
      }

      root.addEventListener("click", (e) => {
        const dayBtn = e.target.closest("[data-days]");
        if (dayBtn) { st.days = Number(dayBtn.dataset.days); try { sessionStorage.setItem("dash_days", st.days); } catch {} st.data = null; render(); return load(); }
        if (e.target.closest("#dash-refresh")) return load(true);
        const f = e.target.closest("[data-filter]");
        if (f) { st.filter = st.filter === f.dataset.filter && f.classList.contains("lg") ? "all" : f.dataset.filter; render(); return root.querySelector(".z-list")?.scrollIntoView({ behavior: "smooth", block: "nearest" }); }
        if (e.target.closest("[data-go='monitor']")) return onOpenMonitor?.();
        const row = e.target.closest("[data-machine]");
        if (row && row.dataset.machine) return onOpenMachine?.(row.dataset.machine);
      });
      root.addEventListener("keydown", (e) => {
        if ((e.key === "Enter" || e.key === " ") && e.target.matches(".ch-row[data-machine]")) { e.preventDefault(); onOpenMachine?.(e.target.dataset.machine); }
      });

      render(); load();
      st.timer = setInterval(() => { if (!document.hidden && root.offsetParent !== null) load(); }, REFRESH_MS);
      return { reload: () => load(), destroy: () => clearInterval(st.timer) };
    },
  };
})();
