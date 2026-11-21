/* Giao diện giám sát dùng chung cho trang admin và trang user. Chỉ xem, không điều khiển máy.
   Mọi dữ liệu từ server/app đều đi qua esc() trước khi chèn vào HTML.

   Màn 1: lưới thẻ máy (tóm tắt + đang làm gì).
   Màn 2: chi tiết một máy (Tiến trình | Kênh | Cảnh báo | Sự kiện | Proxy). */
(function () {
  const REFRESH_MS = 8000; // thẻ máy + tiến trình cần "gần thời gian thực"; server trả dữ liệu rất nhẹ

  // Các bước của một video, theo đúng thứ tự runner xử lý
  const STEPS = [
    { id: "download", name: "Tải video", icon: "download" },
    { id: "render", name: "Render", icon: "film" },
    { id: "upload", name: "Upload", icon: "upload" },
    { id: "thumb", name: "Thumbnail", icon: "image" },
    { id: "schedule", name: "Đặt lịch", icon: "calendar" },
  ];
  const STEP_NAME = Object.fromEntries(STEPS.map((s) => [s.id, s.name]));

  const n = (v) => (v === null || v === undefined ? "—" : Number(v).toLocaleString("vi-VN"));
  const daysLabel = (c) => (c.days_left === null || c.days_left === undefined || c.urls_total === null ? "—" : `${c.days_left} ngày`);
  const daysCls = (c) => (c.days_left === null || c.days_left === undefined || c.urls_total === null ? "" : c.days_left <= 0 ? "err" : c.days_left < 3 ? "warn" : "ok");
  const sevRank = { error: 0, warning: 1, info: 2 };
  const ALERT_NAMES = { machine_offline: "Offline", proxy_expired: "Proxy hết hạn", proxy_expiring: "Proxy sắp hết hạn", proxy_dead: "Proxy chết", upload_error: "Upload lỗi", upload_waiting: "Chờ upload", low_videos: "Ít video", schedule_low: "Ít lịch", batch_render_due: "Tới hạn render" };
  const alertName = (t) => ALERT_NAMES[t] || t;
  const LEVEL_ICON = { error: "alert", warning: "alert", success: "checkCircle", info: "activity" };

  // Tính "lịch tới ngày nào" từ scheduled_until ISO
  function schedUntil(iso) {
    if (!iso) return { text: "—", cls: "" };
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return { text: "—", cls: "" };
    const d = new Date(t);
    const label = `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
    const daysLeft = (t - Date.now()) / 86400000;
    if (daysLeft <= 0) return { text: `${label} (hết)`, cls: "err" };
    if (daysLeft <= 1) return { text: `${label} (< 1 ngày)`, cls: "warn" };
    return { text: `${label} (còn ${Math.round(daysLeft)} ngày)`, cls: "ok" };
  }

  function proxyExpiry(dateStr) {
    if (!dateStr) return { text: "Chưa có hạn", cls: "" };
    const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return { text: dateStr, cls: "" };
    const now = new Date();
    const d = Math.round((Date.UTC(+m[1], +m[2] - 1, +m[3]) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
    const label = `${m[3]}/${m[2]}/${m[1]}`;
    if (d < 0) return { text: `${label} (quá ${-d} ngày)`, cls: "err" };
    if (d <= 3) return { text: `${label} (còn ${d} ngày)`, cls: "warn" };
    return { text: `${label} (còn ${d} ngày)`, cls: "ok" };
  }

  // Trạng thái từng nút của dải bước: done | active | wait | error | todo.
  // state="error" mà stage=null/không rõ thì dùng bước đã biết gần nhất (server đã giữ nguyên stage khi lỗi).
  function stepStates(a) {
    const hasUpload = a.upload !== 0;
    const order = STEPS.map((s) => s.id);
    const cur = a.stage === "done" ? order.length : Math.max(0, order.indexOf(a.stage));
    return STEPS.map((s, i) => {
      if (!hasUpload && i >= 2) return { ...s, st: "todo", skipped: true };
      if (a.stage === "done") return { ...s, st: "done" };
      // Kênh không tự upload: render xong là kết thúc
      if (!hasUpload && a.stage === "render" && a.state === "done") return { ...s, st: i <= 1 ? "done" : "todo", skipped: i >= 2 };
      if (i < cur) return { ...s, st: "done" };
      if (i === cur) return { ...s, st: a.state === "done" ? "done" : a.state === "error" ? "error" : a.state === "waiting" ? "wait" : a.state === "interrupted" ? "stale" : "active" };
      return { ...s, st: "todo" };
    });
  }

  function stepsHtml(a, { compact = false, stale = false } = {}) {
    const items = stepStates(a).filter((s) => !s.skipped);
    return `<div class="steps-row${compact ? " compact" : ""}" role="img" aria-label="${esc(describe(a))}">${items.map((s) => {
      const cls = stale && (s.st === "active" || s.st === "wait") ? "stale" : s.st;
      const ic = s.st === "done" ? "check" : s.st === "error" ? "x" : s.icon;
      return `<div class="stp ${cls}"><div class="node">${icon(ic)}</div><div class="name">${esc(s.name)}</div></div>`;
    }).join("")}</div>`;
  }

  function describe(a) {
    const step = STEP_NAME[a.stage] || (a.stage === "done" ? "Hoàn tất" : "");
    if (a.state === "error") return `Lỗi${step ? " ở bước " + step : ""}`;
    if (a.state === "interrupted") return `Bị gián đoạn${step ? " ở bước " + step : ""}`;
    if (a.stage === "done") return "Đã lên lịch xong";
    if (a.upload === 0 && a.stage === "render" && a.state === "done") return "Đã render xong";
    if (a.state === "waiting") return `Đang chờ · ${step}`;
    return `Đang ${step.toLowerCase()}`;
  }

  // ---- Tác vụ chạy tay (render, tải, đổi thumbnail, lên lịch...) ----
  const OUTCOME = {
    running: { label: "Đang chạy", cls: "", ico: "activity" },
    ok: { label: "Hoàn tất", cls: "ok", ico: "checkCircle" },
    partial: { label: "Một phần lỗi", cls: "warn", ico: "alert" },
    error: { label: "Lỗi", cls: "err", ico: "alert" },
    skipped: { label: "Đã dừng", cls: "", ico: "x" },
    interrupted: { label: "Gián đoạn", cls: "warn", ico: "alert" },
  };
  const taskProgress = (t) => (t.total ? `${t.done || 0}/${t.total} kênh` : "");
  // Tác vụ có tổng số kênh thì vẽ thanh tiến độ thật; không có thì thanh chạy không xác định (không bịa phần trăm)
  function taskBar(t) {
    if (t.total) return `<div class="progress" style="margin:8px 0 0"><i style="width:${Math.min(100, Math.round(((t.done || 0) / t.total) * 100))}%"></i></div>`;
    return `<div class="progress indet" style="margin:8px 0 0"><i></i></div>`;
  }

  // Giây đã trôi qua từ lúc server tính + thời gian đã chờ từ lúc tải dữ liệu -> đồng hồ chạy mượt giữa hai lần làm mới
  const elapsed = (sec, loadedAt) => (sec ?? 0) + Math.floor((Date.now() - loadedAt) / 1000);

  window.Monitor = {
    mount(root, { can, onAlertCount } = {}) {
      const st = { view: "list", machineId: null, tab: "progress", level: "", q: "", data: {}, detail: {}, loadedAt: Date.now(), loading: false, tickTimer: null, timer: null };

      root.innerHTML = `<div id="mon-view"></div>`;
      const $v = root.querySelector("#mon-view");

      // =================== MÀN 1: lưới thẻ máy ===================
      function viewList() {
        const all = st.data.overview?.machines || [];
        const t = st.data.overview?.totals;
        const q = st.q.trim().toLowerCase();
        const ms = all.filter((m) => !q || [m.note, m.machine_id, m.owner_name, m.owner_username].some((v) => (v || "").toLowerCase().includes(q)));

        const head = `<div class="mon-toolbar">
          <div class="input-wrap search"><span class="in-ico">${icon("search")}</span><input type="text" id="mon-q" placeholder="Tìm máy, chủ máy..." value="${esc(st.q)}" /></div>
          <div class="mon-summary">
            <span class="chip ok">${t?.online ?? 0}/${t?.machines ?? 0} online</span>
            ${t?.running ? `<span class="chip" style="color:var(--accent-primary);border-color:rgba(var(--accent-rgb),.4)">${t.running} đang chạy</span>` : ""}
            ${t?.alerts_error ? `<span class="chip err">${t.alerts_error} lỗi</span>` : ""}
            ${t?.alerts_warning ? `<span class="chip warn">${t.alerts_warning} cảnh báo</span>` : ""}
          </div>
          <button class="btn btn-secondary" id="mon-refresh" title="Làm mới" aria-label="Làm mới">${icon("refresh")}</button></div>`;

        if (!all.length) return head + `<div class="card"><div class="empty">${icon("machine")}<strong>Chưa có máy nào</strong>Quản trị viên cần cấp máy cho bạn. Sau đó mở app VidMaster và bật “Gửi trạng thái kênh lên web”.</div></div>`;
        if (!ms.length) return head + `<div class="card"><div class="empty">${icon("search")}<strong>Không tìm thấy máy nào</strong>Thử từ khóa khác.</div></div>`;
        return head + `<div class="mon-grid">${ms.map(machineCard).join("")}</div>`;
      }

      function machineCard(m) {
        const tasks = m.online ? m.tasks || [] : [];
        const live = m.live_count > 0 || tasks.length > 0;
        const cls = !m.online ? "off" : m.alerts.error ? "bad" : m.alerts.warning ? "warn" : "ok";
        const pct = m.today_target ? Math.min(100, Math.round((m.today_done / m.today_target) * 100)) : 0;
        const stateTxt = !m.has_token ? "Chưa kết nối app"
          : !m.online ? (m.connected_before ? `Offline · thấy lần cuối ${timeAgo(m.last_seen_at)}` : "Chưa từng kết nối")
          : m.live_count > 0 ? `<span class="live-text">Đang xử lý ${m.live_count} video${tasks.length ? ` · ${m.tasks_count} tác vụ thủ công` : ""}</span>`
          : tasks.length ? `<span class="live-text">Đang chạy ${m.tasks_count} tác vụ thủ công</span>`
          : m.running ? "Đang chạy" : m.watching ? "Đang theo dõi Sheet, chưa có việc" : "Đang rảnh";
        const taskHtml = tasks.map((t) => `<div class="now-item">
            <div class="now-top"><span class="now-ch">${esc(t.label)}</span><span class="now-title">${esc(t.channel ? "kênh: " + t.channel : "thủ công")}</span></div>
            ${taskBar(t)}
            <div class="now-label"><b>Đang chạy${taskProgress(t) ? " · " + esc(taskProgress(t)) : ""}</b><span class="num" data-since="${t.run_sec ?? 0}">${fmtDur(elapsed(t.run_sec, st.loadedAt))}</span></div></div>`).join("")
          + (m.tasks_count > tasks.length ? `<div class="stat-sub" style="text-align:center">+${m.tasks_count - tasks.length} tác vụ khác</div>` : "");
        const now = (m.online && (m.current.length || tasks.length))
          ? taskHtml + m.current.map((c) => {
              const a = { stage: c.stage, state: c.state, upload: c.upload };
              return `<div class="now-item ${c.state === "error" ? "err" : c.state === "waiting" ? "wait" : ""}">
                <div class="now-top"><span class="now-ch">${esc(c.channel)}</span><span class="now-title">${esc(c.title || "")}</span></div>
                ${stepsHtml(a, { compact: true })}
                <div class="now-label"><b>${esc(describe(a))}</b><span class="num" data-since="${c.stage_sec ?? 0}">${fmtDur(elapsed(c.stage_sec, st.loadedAt))}</span></div></div>`;
            }).join("") + (m.live_count > m.current.length ? `<div class="stat-sub" style="text-align:center">+${m.live_count - m.current.length} video khác</div>` : "")
          : `<div class="now-idle">${m.online ? "Chưa có video hay tác vụ nào đang chạy" : "Máy không kết nối"}</div>`;

        return `<div class="card mon-card ${cls} ${live ? "live" : ""}" data-machine="${esc(m.machine_id)}" role="button" tabindex="0" aria-label="Xem chi tiết máy ${esc(m.note || m.machine_id)}">
          <div class="mon-card-top"><span class="dot ${m.online ? (live ? "run" : "on") : ""}"></span><span class="name">${esc(m.note || m.machine_id)}</span>
            ${window.MonitorBatches.modeBadge(m)}<span class="badge ${m.online ? "badge-success" : "badge-danger"}">${m.online ? "Online" : "Offline"}</span></div>
          <div class="state-line">${stateTxt}${m.owner_name || m.owner_username ? ` · ${esc(m.owner_name || m.owner_username)}` : ""}${m.app_version ? ` · v${esc(m.app_version)}` : ""}</div>
          <div class="mon-now">${m.mode === "batch" ? taskHtml + window.MonitorBatches.cardLines(m) : now + (m.mode === "both" ? window.MonitorBatches.cardLines(m) : "")}</div>
          <div ${m.mode === "batch" ? 'class="hidden"' : ""}>
            <div class="meta-row" style="padding:0"><span class="l">Hôm nay</span><span class="v num">${n(m.today_done)} / ${n(m.today_target)} video</span></div>
            <div class="progress" style="margin:6px 0 0"><i style="width:${pct}%"></i></div>
          </div>
          <div class="mon-stats">
            <div class="mini-stat"><div class="v">${m.mode === "batch" ? (m.batches || []).length : m.channels_enabled}${m.mode === "batch" ? "" : '<span class="muted" style="font-size:11px">/' + m.channels + "</span>"}</div><div class="l">${m.mode === "batch" ? "Mẻ" : "Kênh bật"}</div></div>
            <div class="mini-stat"><div class="v" style="color:${m.alerts.error ? "var(--accent-danger)" : "inherit"}">${m.alerts.error}</div><div class="l">Lỗi</div></div>
            <div class="mini-stat"><div class="v" style="color:${m.alerts.warning ? "var(--accent-warning)" : "inherit"}">${m.alerts.warning}</div><div class="l">Cảnh báo</div></div>
          </div>
          <div class="chips">${m.gpm === true ? '<span class="chip ok">GPM</span>' : m.gpm === false ? '<span class="chip err">GPM tắt</span>' : ""}</div>
          <div class="go"><span>Xem chi tiết</span>${icon("chevronRight")}</div></div>`;
      }

      // =================== MÀN 2: chi tiết máy ===================
      const TABS = [
        { id: "progress", label: "Tiến trình", icon: "activity" },
        { id: "batches", label: "Mẻ", icon: "folder" },
        { id: "channels", label: "Kênh", icon: "tv" },
        { id: "alerts", label: "Cảnh báo", icon: "bell" },
        { id: "events", label: "Sự kiện", icon: "clock" },
        { id: "proxies", label: "Proxy", icon: "globe" },
      ];

      const tabsFor = (m) => TABS.filter((t) => window.MonitorBatches.tabVisible(t.id, m));
      function viewDetail() {
        const m = (st.data.overview?.machines || []).find((x) => x.machine_id === st.machineId);
        if (!m) return `<button class="btn btn-secondary back" data-back>${icon("arrowLeft")}Danh sách máy</button><div class="card"><div class="empty">${icon("machine")}<strong>Không tìm thấy máy</strong>Máy có thể đã bị xóa hoặc bạn không còn quyền xem.</div></div>`;
        const d = st.detail;
        const alerts = d.alerts || [];
        const live = (d.activity || []).filter((a) => a.live).length + (d.tasks || []).filter((t) => t.live).length;
        const head = `<button class="btn btn-secondary back" data-back>${icon("arrowLeft")}Danh sách máy</button>
          <div class="card det-head">
            <span class="dot ${m.online ? (m.live_count ? "run" : "on") : ""}"></span>
            <div class="grow"><div class="name">${esc(m.note || m.machine_id)}</div>
              <div class="meta"><code>${esc(m.machine_id)}</code>${m.owner_name || m.owner_username ? ` · ${esc(m.owner_name || m.owner_username)}` : ""}${m.app_version ? ` · v${esc(m.app_version)}` : ""} · ${m.online ? "Online" : `Offline · thấy lần cuối ${timeAgo(m.last_seen_at)}`}</div></div>
            ${m.gpm === true ? '<span class="chip ok">GPM</span>' : m.gpm === false ? '<span class="chip err">GPM tắt</span>' : ""}
            <span class="chip">${m.channels_enabled}/${m.channels} kênh bật</span>
            <span class="chip num">${n(m.today_done)}/${n(m.today_target)} video hôm nay</span>
            <button class="btn btn-secondary" id="mon-refresh" title="Làm mới" aria-label="Làm mới">${icon("refresh")}</button></div>
          <div class="seg det-tabs" id="det-tabs">${tabsFor(m).map((t) => {
            const cnt = t.id === "alerts" ? alerts.length : t.id === "progress" ? live : 0;
            return `<button data-t="${t.id}" class="${(tabsFor(m).some((x) => x.id === st.tab) ? st.tab : tabsFor(m)[0].id) === t.id ? "active" : ""}">${icon(t.icon)}${t.label}${cnt ? `<span class="n">${cnt}</span>` : ""}</button>`;
          }).join("")}</div>`;
        const shown = tabsFor(m).some((x) => x.id === st.tab) ? st.tab : tabsFor(m)[0].id;
        const body = { progress: tabProgress, batches: () => window.MonitorBatches.tabHtml(m, st.detail.batches, { empty, timeAgo }), channels: tabChannels, alerts: tabAlerts, events: tabEvents, proxies: tabProxies }[shown](m);
        return head + `<div id="det-body">${body}</div>`;
      }

      const empty = (ic, title, text) => `<div class="card"><div class="empty">${icon(ic)}<strong>${esc(title)}</strong>${esc(text || "")}</div></div>`;

      function procCard(a) {
        const stale = !a.live && (a.state === "active" || a.state === "waiting");
        const idle = elapsed(a.idle_sec, st.loadedAt);
        const cls = a.state === "error" ? "err" : a.live ? "live" : "";
        const label = stale ? `${describe(a)} · không còn cập nhật` : describe(a);
        const time = a.live ? `Bước này đã ${fmtDur(elapsed(a.stage_sec, st.loadedAt))} · tổng ${fmtDur(elapsed(a.total_sec, st.loadedAt))}`
          : `Cập nhật ${timeAgo(a.updated_at)}`;
        return `<div class="proc ${cls}">
          <div class="proc-top"><span class="ch">${esc(a.channel)}</span><span class="ti" title="${esc(a.title || a.key)}">${esc(a.title || a.key)}</span>
            ${a.live ? '<span class="chip" style="color:var(--accent-primary);border-color:rgba(var(--accent-rgb),.4)">Đang chạy</span>' : a.state === "done" ? '<span class="chip ok">Xong</span>' : a.state === "error" ? '<span class="chip err">Lỗi</span>' : a.state === "interrupted" ? '<span class="chip warn">Gián đoạn</span>' : '<span class="chip">Dừng</span>'}</div>
          ${stepsHtml(a, { stale })}
          <div class="proc-foot"><span class="msg"><b>${esc(label)}</b>${a.detail && a.state !== "active" ? ` — ${esc(a.detail)}` : ""}</span><span class="time" data-live="${a.live ? 1 : 0}" ${a.live ? `data-stage="${a.stage_sec ?? 0}" data-total="${a.total_sec ?? 0}"` : ""}>${esc(time)}</span></div></div>`;
      }

      function taskCard(t) {
        const o = OUTCOME[t.live ? "running" : t.outcome === "running" ? "interrupted" : t.outcome] || OUTCOME.error;
        const dur = t.ended_at ? Math.max(0, Math.round((Date.parse(t.ended_at) - Date.parse(t.started_at)) / 1000)) : null;
        const stale = t.outcome === "running" && !t.live;
        return `<div class="proc ${t.live ? "live" : t.outcome === "error" ? "err" : ""}">
          <div class="proc-top"><span class="ch">${esc(t.label)}</span><span class="ti">${esc(t.channel && t.live ? "kênh: " + t.channel : "")}</span>
            <span class="chip ${o.cls}">${icon(o.ico)}${esc(stale ? "Không còn cập nhật" : o.label)}</span></div>
          ${t.live ? taskBar(t) : ""}
          <div class="proc-foot"><span class="msg"><b>${esc(t.live ? "Đang chạy" + (taskProgress(t) ? " · " + taskProgress(t) : "") : t.summary || o.label)}</b></span>
            <span class="time" data-live="0">${t.live ? `<span data-since="${t.run_sec ?? 0}">${fmtDur(elapsed(t.run_sec, st.loadedAt))}</span>` : esc(`${timeAgo(t.ended_at || t.started_at)}${dur !== null ? " · mất " + fmtDur(dur) : ""}`)}</span></div></div>`;
      }

      function tabProgress() {
        const list = st.detail.activity || [];
        const live = list.filter((a) => a.live);
        const rest = list.filter((a) => !a.live);
        const tk = st.detail.tasks || [];
        const tLive = tk.filter((t) => t.live), tDone = tk.filter((t) => !t.live);
        const taskBlock = (tLive.length ? `<div class="card" style="margin-bottom:var(--space-lg)"><div class="section-title"><span class="pulse-dot"></span>Tác vụ thủ công đang chạy (${tLive.length})</div><div class="proc-list">${tLive.map(taskCard).join("")}</div></div>` : "")
          + (tDone.length ? `<div class="card" style="margin-bottom:var(--space-lg)"><div class="section-title">Tác vụ thủ công gần đây</div><div class="proc-list">${tDone.slice(0, 8).map(taskCard).join("")}</div></div>` : "");
        if (!list.length && !tk.length) return empty("activity", "Chưa có tiến trình nào", "Khi máy chạy theo Sheet hoặc bạn chạy tác vụ thủ công (render, đổi thumbnail, lên lịch...), tiến trình sẽ hiện ở đây.");
        if (!list.length) return taskBlock;
        return taskBlock + `${live.length ? `<div class="card" style="margin-bottom:var(--space-lg)"><div class="section-title"><span class="pulse-dot"></span>Đang chạy (${live.length})</div><div class="proc-list">${live.map(procCard).join("")}</div></div>`
          : `<div class="card" style="margin-bottom:var(--space-lg)"><div class="empty small">${icon("clock")}<strong>Hiện không có video nào đang chạy</strong>Các lượt gần đây ở bên dưới.</div></div>`}
          ${rest.length ? `<div class="card"><div class="section-title">Gần đây</div><div class="proc-list">${rest.map(procCard).join("")}</div></div>` : ""}`;
      }

      function tabChannels() {
        const rows = st.detail.channels || [];
        if (!rows.length) return empty("tv", "Chưa có dữ liệu kênh", "Dữ liệu xuất hiện sau khi app gửi snapshot đầu tiên (vài chục giây sau khi kết nối).");
        const doing = new Map();
        for (const a of st.detail.activity || []) if (a.live) doing.set(a.channel, a);
        return `<div class="card table-wrap"><table><thead><tr><th>Kênh</th><th>Đang làm</th><th>Hôm nay</th><th>Còn video</th><th>Lịch tới / Lỗi</th><th class="hide-sm">Sub · View</th><th>Proxy</th><th>Cảnh báo</th></tr></thead><tbody>${rows.map((c) => {
          const px = c.proxy ? proxyExpiry(c.proxy.expires_at) : null;
          const a = doing.get(c.name);
          const su = schedUntil(c.scheduled_until);
          return `<tr><td><div style="font-weight:500">${esc(c.name)}</div><div class="muted" style="font-size:11px">${c.enabled ? "" : "Đang tắt · "}${esc(c.render_mode || "")}${c.post_times ? ` · ${esc(c.post_times)}` : ""}</div></td>
            <td>${a ? `<span class="chip" style="color:var(--accent-primary);border-color:rgba(var(--accent-rgb),.4)">${esc(describe(a))}</span>` : (c.last_status ? `<span class="muted" style="font-size:12px">${esc(c.last_status)}</span>` : '<span class="muted">—</span>')}</td>
            <td class="num">${n(c.today_done)} / ${n(c.videos_per_day)}</td>
            <td><span class="chip ${daysCls(c)}">${esc(daysLabel(c))}</span><div class="stat-sub num">${n(c.available)} / ${n(c.urls_total)} video</div></td>
            <td class="num"><div><span class="chip ${su.cls}">📅 ${esc(su.text)}</span></div><div class="stat-sub">✅ ${n(c.scheduled)} đã lên lịch</div>${c.upload_error ? `<div style="color:var(--accent-danger)">❌ ${n(c.upload_error)} lỗi upload</div>` : ""}${c.upload_waiting ? `<div style="color:var(--accent-warning)">⏸ ${n(c.upload_waiting)} chờ</div>` : ""}${c.failed ? `<div class="muted">${n(c.failed)} lỗi tải/render</div>` : ""}</td>
            <td class="hide-sm num">${n(c.subscribers)} sub<div class="stat-sub">${n(c.total_views)} view</div></td>
            <td>${c.proxy ? `<div class="mono" style="font-size:11px">${esc(c.proxy.host_port)}</div><span class="chip ${px.cls}">${esc(px.text)}</span>${c.proxy.alive === 0 ? ' <span class="chip err">chết</span>' : ""}` : '<span class="muted">—</span>'}</td>
            <td>${c.alerts.length ? c.alerts.map((x) => `<span class="chip ${x.severity === "error" ? "err" : "warn"}">${esc(alertName(x.type))}</span>`).join(" ") : '<span class="muted">—</span>'}</td></tr>`;
        }).join("")}</tbody></table></div>`;
      }

      function tabAlerts() {
        const list = [...(st.detail.alerts || [])].sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
        if (!list.length) return `<div class="card"><div class="empty">${icon("checkCircle")}<strong>Mọi thứ đang ổn</strong>Máy này không có cảnh báo nào.</div></div>`;
        return `<div class="card">${list.map((a) => `
          <div class="alert-row"><div class="alert-ico ${a.severity}">${icon(a.severity === "error" ? "alert" : "bell")}</div>
            <div class="body"><div class="t">${esc(a.title)}${a.channel ? ` · ${esc(a.channel)}` : ""}</div><div class="d">${esc(a.detail)}</div></div></div>`).join("")}</div>`;
      }

      function tabEvents() {
        const list = st.detail.events || [];
        const filter = `<div class="seg">${[["", "Tất cả"], ["success", "Thành công"], ["error", "Lỗi"], ["warning", "Cảnh báo"], ["info", "Thông tin"]].map(([v, l]) => `<button data-lv="${v}" class="${st.level === v ? "active" : ""}">${l}</button>`).join("")}</div>`;
        if (!list.length) return filter + empty("clock", "Chưa có sự kiện", "Kết quả từng kênh, upload và lỗi sẽ hiện ở đây.");
        return filter + `<div class="card">${list.map((e) => `
          <div class="alert-row"><div class="alert-ico ${esc(e.level)}">${icon(LEVEL_ICON[e.level] || "activity")}</div>
            <div class="body"><div class="t">${esc(e.message)}</div><div class="w">${e.channel ? esc(e.channel) : ""}</div></div>
            <div class="time" title="${esc(fmtDate(e.created_at))}">${esc(timeAgo(e.created_at))}</div></div>`).join("")}</div>
          ${list.length >= 50 ? `<div style="text-align:center;margin-top:12px"><button class="btn btn-secondary" id="mon-more">Xem thêm</button></div>` : ""}`;
      }

      function tabProxies() {
        const list = st.detail.proxies || [];
        if (!list.length) return empty("globe", "Chưa có proxy", "Proxy được lấy từ cột Proxy của các kênh, hiện ra sau khi máy gửi snapshot.");
        return `<div class="notice">${icon("info")}<div>Mật khẩu proxy không bao giờ được gửi lên web. Ngày hết hạn lấy tự động từ API của nhà cung cấp proxy (quản trị viên cấu hình ở Cấu hình → Nhà cung cấp proxy).</div></div>
        <div class="card table-wrap"><table><thead><tr><th>Proxy</th><th>Hạn dùng</th><th>Tình trạng</th><th>Kênh dùng</th></tr></thead><tbody>${list.map((p) => {
          const ex = proxyExpiry(p.expires_at);
          const health = p.alive === 1 ? `<span class="chip ok">Sống${p.last_ms ? ` · ${p.last_ms}ms` : ""}</span>` : p.alive === 0 ? `<span class="chip err" title="${esc(p.last_error || "")}">Chết</span>` : '<span class="chip">Chưa kiểm tra</span>';
          return `<tr style="${p.in_use ? "" : "opacity:.55"}"><td><div class="mono" style="font-size:12px">${esc(p.host_port)}</div>${p.proxy_user ? `<div class="stat-sub">user: ${esc(p.proxy_user)}</div>` : ""}</td>
            <td><span class="chip ${ex.cls}">${esc(ex.text)}</span>${p.expires_at && p.expires_source === "provider" ? '<div class="stat-sub">từ nhà cung cấp</div>' : ""}</td>
            <td>${health}${p.alive === 0 && p.last_error ? `<div class="stat-sub">${esc(p.last_error)}</div>` : ""}<div class="stat-sub">${p.last_checked_at ? "kiểm tra " + esc(timeAgo(p.last_checked_at)) : ""}</div></td>
            <td>${p.in_use ? (p.channels.length ? p.channels.map((c) => `<span class="chip">${esc(c)}</span>`).join(" ") : "—") : '<span class="muted">Không còn kênh nào dùng</span>'}</td></tr>`;
        }).join("")}</tbody></table></div>`;
      }

      // =================== vẽ + tải dữ liệu ===================
      function render() {
        const active = document.activeElement;
        const keep = active?.id === "mon-q" ? { id: "mon-q", s: active.selectionStart, e: active.selectionEnd } : null;
        $v.innerHTML = st.view === "list" ? viewList() : viewDetail();
        if (keep) { const el = $v.querySelector("#mon-q"); if (el) { el.focus(); try { el.setSelectionRange(keep.s, keep.e); } catch {} } }
      }

      const q = (obj) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(obj)) if (v) p.set(k, v); const s = p.toString(); return s ? "?" + s : ""; };

      async function load(manual = false) {
        if (st.loading) return;
        st.loading = true;
        try {
          const overview = await api("/api/monitor/overview");
          st.data.overview = overview;
          onAlertCount?.(overview.totals.alerts_error + overview.totals.alerts_warning);
          if (st.view === "detail") {
            const id = st.machineId, m = q({ machineId: id });
            const [channels, alerts, events, proxies, activity, tasks, batches] = await Promise.all([
              api("/api/monitor/channels" + m), api("/api/monitor/alerts" + m),
              api("/api/monitor/events" + q({ machineId: id, level: st.level, limit: 50 })),
              api("/api/monitor/proxies" + m), api("/api/monitor/activity" + m), api("/api/monitor/tasks" + m),
              api("/api/projects" + m).catch(() => []),
            ]);
            if (st.view === "detail" && st.machineId === id) st.detail = { channels, alerts, events, proxies, activity, tasks, batches };
          }
          st.loadedAt = Date.now();
          render();
          if (manual) toast("Đã làm mới");
        } catch (e) { if (manual || !st.data.overview) toast(e.message, "error"); }
        finally { st.loading = false; }
      }

      // Đồng hồ chạy mỗi giây giữa hai lần làm mới, chỉ sửa chữ số (không vẽ lại cả khối nên không giật)
      function tick() {
        if (document.hidden || root.offsetParent === null) return;
        const dt = Math.floor((Date.now() - st.loadedAt) / 1000);
        root.querySelectorAll("[data-since]").forEach((el) => { el.textContent = fmtDur(Number(el.dataset.since) + dt); });
        root.querySelectorAll('.time[data-live="1"]').forEach((el) => {
          el.textContent = `Bước này đã ${fmtDur(Number(el.dataset.stage) + dt)} · tổng ${fmtDur(Number(el.dataset.total) + dt)}`;
        });
      }

      function openMachine(id) {
        st.view = "detail"; st.machineId = id; st.detail = {}; st.level = "";
        try { sessionStorage.setItem("mon_machine", id); } catch {}
        render(); load();
        root.scrollIntoView?.({ block: "start" });
      }
      function backToList() {
        st.view = "list"; st.machineId = null; st.detail = {};
        try { sessionStorage.removeItem("mon_machine"); } catch {}
        render(); load();
      }

      root.addEventListener("click", async (e) => {
        if (e.target.closest("[data-back]")) return backToList();
        if (e.target.closest("#mon-refresh")) return load(true);
        const t = e.target.closest("#det-tabs [data-t]");
        if (t) { st.tab = t.dataset.t; try { sessionStorage.setItem("mon_tab", st.tab); } catch {} return render(); }
        const lv = e.target.closest("[data-lv]");
        if (lv) { st.level = lv.dataset.lv; return load(); }
        const card = e.target.closest(".mon-card[data-machine]");
        if (card) return openMachine(card.dataset.machine);
        if (e.target.closest("#mon-more")) {
          const last = st.detail.events.at(-1);
          try {
            const more = await api("/api/monitor/events" + q({ machineId: st.machineId, level: st.level, limit: 50, before: last.id }));
            st.detail.events = st.detail.events.concat(more); render();
            if (!more.length) toast("Đã hết sự kiện");
          } catch (err) { toast(err.message, "error"); }
        }
      });
      root.addEventListener("keydown", (e) => {
        if ((e.key === "Enter" || e.key === " ") && e.target.matches(".mon-card[data-machine]")) { e.preventDefault(); openMachine(e.target.dataset.machine); }
      });
      root.addEventListener("input", (e) => { if (e.target.id === "mon-q") { st.q = e.target.value; render(); } });

      try {
        const t = sessionStorage.getItem("mon_tab"); if (TABS.some((x) => x.id === t)) st.tab = t;
        const mid = sessionStorage.getItem("mon_machine"); if (mid) { st.view = "detail"; st.machineId = mid; }
      } catch {}
      render(); load();
      st.timer = setInterval(() => { if (!document.hidden && root.offsetParent !== null) load(); }, REFRESH_MS);
      st.tickTimer = setInterval(tick, 1000);
      return {
        reload: () => load(),
        // Chuông thông báo gọi vào để nhảy tới đúng máy
        openMachine: (id) => openMachine(id),
        destroy: () => { clearInterval(st.timer); clearInterval(st.tickTimer); },
      };
    },
  };
})();
