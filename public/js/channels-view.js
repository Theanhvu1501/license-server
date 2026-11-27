/* Quản lý cấu hình kênh trên web (thay cho tab ⚙config của Google Sheet).
 * Dùng chung cho trang admin (xem được mọi người dùng) và trang người dùng (chỉ kênh của mình).
 * Phụ thuộc: ui.js (icon, esc, toast, api, openModal, closeModal, confirmDialog), channel-schema.js. */
(function () {
  "use strict";
  const S = window.ChannelSchema;
  const XLSX_SRC = "/vendor/xlsx.mini.min.js";

  const MODE_LABEL = Object.fromEntries(S.MODES.map((m) => [m.id, m.label]));
  const BULK_SKIP = new Set(["name", "gpmProfileId", "channelUrl"]);
  const $id = (id) => document.getElementById(id);

  let xlsxPromise = null;
  function loadXlsx() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    if (!xlsxPromise) xlsxPromise = new Promise((ok, bad) => {
      const s = document.createElement("script"); s.src = XLSX_SRC;
      s.onload = () => (window.XLSX ? ok(window.XLSX) : bad(new Error("Không nạp được bộ đọc Excel")));
      s.onerror = () => { xlsxPromise = null; bad(new Error("Không nạp được bộ đọc Excel")); };
      document.head.appendChild(s);
    });
    return xlsxPromise;
  }

  // ---------------------------------------------------------------- điều khiển nhập liệu theo kiểu trường
  function rawOf(rec) {
    const r = { name: rec.name };
    for (const k of S.CORE_KEYS) {
      const v = rec[k];
      r[k] = typeof v === "boolean" ? (v ? "1" : "0") : v == null ? "" : String(v);
    }
    for (const fd of S.FIELDS) {
      if (fd.section !== "mode") continue;
      const v = (rec.params || {})[fd.key];
      r[fd.key] = v === undefined ? "" : typeof v === "boolean" ? (v ? "1" : "0") : Array.isArray(v) ? v.join(", ") : String(v);
    }
    return r;
  }
  function control(fd, val, prefix, withDefault) {
    const id = `${prefix}${fd.key}`, v = val ?? "";
    const attr = `id="${id}" data-k="${fd.key}"`;
    if (fd.type === "bool") {
      return `<select ${attr}>${withDefault ? `<option value="">(mặc định)</option>` : ""}<option value="1"${v === "1" ? " selected" : ""}>Bật</option><option value="0"${v === "0" ? " selected" : ""}>Tắt</option></select>`;
    }
    if (fd.type === "enum") {
      return `<select ${attr}>${withDefault ? `<option value="">(mặc định)</option>` : ""}${fd.options.map((o) => `<option value="${esc(o)}"${v === o ? " selected" : ""}>${esc(MODE_LABEL[o] || o)}</option>`).join("")}</select>`;
    }
    if (fd.type === "source") {
      return `<select ${attr}><option value="download"${v !== "local" ? " selected" : ""}>Tải về từ kênh nguồn</option><option value="local"${v === "local" ? " selected" : ""}>Có sẵn trên máy</option></select>`;
    }
    const ph = fd.placeholder || (fd.min !== undefined ? `${fd.min} – ${fd.max}` : "");
    const mono = fd.type === "hex" || fd.type === "hexlist" || fd.type === "gpm" || fd.type === "path" || fd.type === "proxy" ? ' class="mono"' : "";
    return `<input type="text" ${attr}${mono} value="${esc(v)}" placeholder="${esc(ph)}" autocomplete="off" spellcheck="false"${fd.type === "num" || fd.type === "int" ? ' inputmode="decimal"' : ""} />`;
  }
  const fieldBox = (fd, val, prefix, withDefault) =>
    `<div class="form-group"><label for="${prefix}${fd.key}">${esc(fd.label)}</label>${control(fd, val, prefix, withDefault)}${fd.help ? `<div class="cv-help">${esc(fd.help)}</div>` : ""}</div>`;

  function readControls(scope) {
    const raw = {};
    scope.querySelectorAll("[data-k]").forEach((el) => { raw[el.dataset.k] = el.value; });
    return raw;
  }
  // "1"/"0" của ô bật/tắt -> true/false (server cũng hiểu "1"/"0", nhưng gửi đúng kiểu cho rõ)
  function typed(raw) {
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      const fd = S.fieldByKey(k);
      out[k] = fd && fd.type === "bool" ? (v === "1" ? true : v === "0" ? false : "") : v;
    }
    return out;
  }

  // ---------------------------------------------------------------- khung chính
  window.ChannelsView = {
    mount(root, { admin = false, readOnly = true } = {}) {
      const st = { data: { channels: [], machines: [], users: [], limits: {} }, q: "", fUser: "", fMode: "", fState: "", sel: new Set(), loaded: false, busy: false, draft: null, collapsed: new Set(), cur: null, dirty: false };
      try { for (const k of JSON.parse(localStorage.getItem("cv_collapsed") || "[]")) st.collapsed.add(String(k)); } catch { /* không quan trọng */ }
      const saveCollapsed = () => { try { localStorage.setItem("cv_collapsed", JSON.stringify([...st.collapsed])); } catch { /* ignore */ } };
      const byId = (id) => st.data.channels.find((c) => c.id === id);
      const machineName = (m) => (m ? m.hostname || m.note || m.machine_id : "");

      root.innerHTML = `
        <div class="toolbar cv-toolbar">
          <div class="search"><input type="text" id="cv-q" placeholder="Tìm tên kênh, GPM, link kênh…" aria-label="Tìm kênh" autocomplete="off" /></div>
          ${admin ? `<select id="cv-user" aria-label="Người dùng"></select>` : ""}
          <select id="cv-mode" aria-label="Kiểu render"><option value="">Mọi kiểu render</option>${S.MODES.map((m) => `<option value="${m.id}">${esc(m.label)}</option>`).join("")}</select>
          <select id="cv-state" aria-label="Trạng thái"><option value="">Mọi trạng thái</option><option value="on">Đang bật</option><option value="off">Đang tắt</option><option value="warn">Có cảnh báo</option></select>
        </div>
        <div class="cv-actions">
          ${readOnly ? `<span class="cv-ro-note">${icon("lock")}Chỉ xem: cấu hình kênh sửa trong app VidMaster trên máy.</span>` : `<button type="button" class="btn btn-primary" id="cv-add">${icon("plus")}Thêm kênh</button>
          <button type="button" class="btn btn-secondary" id="cv-import">${icon("upload")}Nhập từ Excel</button>`}
          <button type="button" class="btn btn-secondary" id="cv-history">${icon("clock")}Lịch sử thay đổi</button>
          <span class="cv-count muted" id="cv-count"></span>
        </div>
        <div class="cv-layout" id="cv-layout">
          <div class="cv-main">
            <div id="cv-bulk" class="cv-bulk hidden" role="region" aria-label="Thao tác hàng loạt"></div>
            <div id="cv-groups"></div>
          </div>
          <aside class="cv-side" id="cv-side" aria-label="Chi tiết kênh"></aside>
        </div>
        <div id="cv-modals"></div>`;
      const $q = $id("cv-q");

      // ---- lọc
      function visibleRows() {
        const q = st.q.trim().toLowerCase();
        return st.data.channels.filter((c) =>
          (!st.fUser || String(c.userId) === st.fUser) &&
          (!st.fMode || c.renderMode === st.fMode) &&
          (!st.fState || (st.fState === "on" ? c.enabled : st.fState === "off" ? !c.enabled : c.warnings.length > 0)) &&
          (!q || [c.name, c.gpmProfileId, c.channelUrl, c.sourceHandle, c.ownerUsername].some((v) => String(v || "").toLowerCase().includes(q))));
      }
      function fillFilters() {
        if (admin) {
          const cur = st.fUser;
          $id("cv-user").innerHTML = `<option value="">Mọi người dùng</option>${st.data.users.map((u) => `<option value="${u.id}">${esc(u.display_name || u.username)} (${u.channel_count})</option>`).join("")}`;
          $id("cv-user").value = st.data.users.some((u) => String(u.id) === cur) ? cur : (st.fUser = "");
        }
      }

      // Số ngày còn lại của proxy (lấy từ nhà cung cấp proxy đã kết nối ở tab Cấu hình), giống cột hạn proxy trong Giám sát
      function proxyBadge(c, short = false) {
        if (!c.proxy) return "";
        const d = c.proxyDaysLeft, st2 = c.proxyExpiryState;
        if (d === null || d === undefined) {
          if (st2 === "searching") return `<span class="cv-px none" title="Đang hỏi nhà cung cấp proxy…">${short ? "…" : "Đang tra hạn…"}</span>`;
          return `<span class="cv-px none" title="${st2 === "notfound" ? "Không nhà cung cấp nào đã kết nối có IP này" : "Chưa tra được hạn: cần kết nối nhà cung cấp proxy ở tab Cấu hình"}">${short ? "?" : "Chưa rõ hạn"}</span>`;
        }
        const cls = d <= 3 ? "bad" : d <= 7 ? "warn" : "ok";
        const prov = c.proxyExpiryProvider ? " · " + esc(c.proxyExpiryProvider) : "";
        return `<span class="cv-px ${cls}" title="Hết hạn ${esc(fmtDate(c.proxyExpiresAt, false))}${prov}">${d <= 0 ? "Hết hạn" : short ? d + " ngày" : `Còn ${d} ngày`}</span>`;
      }
      const modeChip = (m) => `<span class="chip">${esc(MODE_LABEL[m] || m)}</span>`;
      // Một dòng gọn: bấm vào dòng để mở thông tin kênh ở khung bên cạnh
      function rowHtml(c) {
        const w = c.warnings, cur = !!(st.cur && st.cur.id === c.id), vs = c.videoStats;
        const full = vs.perDay > 0 && vs.today >= vs.perDay;
        return `<tr data-id="${c.id}" tabindex="0" title="Bấm để xem và sửa kênh" class="cv-row${st.sel.has(c.id) ? " cv-selected" : ""}${cur ? " cv-current" : ""}"${cur ? ' aria-current="true"' : ""}>
          <td class="cv-c-sel"><input type="checkbox" class="cv-sel" data-id="${c.id}" aria-label="Chọn ${esc(c.name)}"${st.sel.has(c.id) ? " checked" : ""} /></td>
          <td><div class="cv-name"><strong>${esc(c.name)}</strong>${w.length ? `<span class="cv-warn" tabindex="0" role="button" data-tip="c:${c.id}" aria-label="${w.length} cảnh báo: ${esc(w.map((x) => x.message).join("; "))}">${icon("alert")}${w.length}</span>` : ""}</div>
            <div class="cv-sub">${admin ? `@${esc(c.ownerUsername)} · ` : ""}${modeChip(c.renderMode)}</div></td>
          <td><button type="button" class="cv-switch" role="switch" aria-checked="${c.enabled}" aria-label="Bật kênh ${esc(c.name)}" data-act="toggle"${readOnly ? ' disabled title="Chỉ xem: bật/tắt kênh trong app"' : ""} data-id="${c.id}"><i></i></button></td>
          <td class="cv-pxcell">${c.proxy ? proxyBadge(c, true) : '<span class="muted">—</span>'}</td>
          <td class="num cv-today${full ? " full" : ""}" title="Video đã up hôm nay / số video cấu hình mỗi ngày"><b>${vs.today}</b><span>/${vs.perDay}</span></td>
          <td class="num cv-errs${vs.errors ? " has" : ""}" title="Video đang ở trạng thái lỗi hoặc bị bỏ qua (mở kênh, tab Video, lọc 'Lỗi' để xem)">${vs.errors || "0"}</td>
          <td class="num cv-posted hide-sm" title="Đã đăng ${vs.posted} trên tổng ${vs.total} video (còn ${vs.fresh} chưa làm, ${vs.waiting} chờ upload)"><b>${vs.posted}</b><span>/${vs.total}</span></td></tr>`;
      }

      // Một khối cho mỗi máy (kèm khối "Chưa gán máy"), kênh nằm trong khối của máy chạy nó.
      const filtering = () => !!(st.q.trim() || st.fMode || st.fState);
      function groupsOf(rows) {
        const byM = new Map();
        for (const c of rows) { const k = c.machineId || ""; (byM.get(k) || byM.set(k, []).get(k)).push(c); }
        const out = [];
        const ms = st.data.machines.filter((m) => !st.fUser || String(m.user_id) === st.fUser);
        for (const m of ms) {
          const list = byM.get(m.machine_id) || [];
          if (!list.length && filtering()) continue; // đang tìm/lọc: ẩn máy không có kênh khớp
          out.push({ key: m.machine_id, machine: m, list });
        }
        const un = byM.get("") || [];
        if (un.length) out.push({ key: "", machine: null, list: un });
        // Kênh gắn với máy không còn trong danh sách (hiếm): vẫn phải hiện, không được biến mất
        for (const [k, list] of byM) if (k && !ms.some((m) => m.machine_id === k)) out.push({ key: k, machine: null, list, orphan: true });
        return out;
      }
      const ownerOf = (m) => { const u = st.data.users.find((x) => x.id === m.user_id); return u ? u.display_name || u.username : ""; };
      function groupHtml(g) {
        const m = g.machine, rows = g.list, open = !st.collapsed.has(g.key || "__none");
        const on = rows.filter((c) => c.enabled).length, perDay = rows.filter((c) => c.enabled).reduce((a, c) => a + (c.videosPerDay || 0), 0);
        const warn = rows.reduce((a, c) => a + (c.warnings.length ? 1 : 0), 0);
        const sel = rows.filter((c) => st.sel.has(c.id)).length;
        const title = m ? esc(machineName(m)) : g.orphan ? "Máy không còn tồn tại" : "Chưa gán máy";
        const status = !m ? "" : m.status !== "active" ? '<span class="badge badge-danger plain">License bị thu hồi</span>' : m.online ? '<span class="badge badge-success plain"><i class="cv-dot on"></i>Online</span>' : '<span class="badge plain"><i class="cv-dot"></i>Offline</span>';
        const sub = m ? [admin && ownerOf(m) ? `@${esc((st.data.users.find((x) => x.id === m.user_id) || {}).username || "")}` : "", m.app_version ? "v" + esc(m.app_version) : "", m.online || !m.last_seen_at ? "" : "thấy lần cuối " + esc(fmtDate(m.last_seen_at))].filter(Boolean).join(" · ") : g.orphan ? "Kênh còn gắn với máy đã bị xóa. Hãy chuyển sang máy khác." : "Các kênh này chưa chạy trên máy nào nên app sẽ không lấy được.";
        const head = `<div class="cv-ghead">
          <button type="button" class="cv-gtoggle" data-g="${esc(g.key || "__none")}" aria-expanded="${open}" aria-label="${open ? "Thu gọn" : "Mở"} ${title}">${icon("chevron")}</button>
          <div class="cv-ginfo"><div class="cv-gtitle">${icon(m ? "machine" : "alert")}<strong>${title}</strong>${status}</div><div class="cv-gsub">${sub}</div></div>
          <div class="cv-gstats"><span title="Số kênh"><b>${rows.length}</b> kênh</span><span title="Đang bật"><b>${on}</b> bật</span><span title="Video đã up hôm nay / tổng video mỗi ngày của các kênh đang bật"><b>${rows.filter((c) => c.enabled).reduce((a, c) => a + c.videoStats.today, 0)}/${perDay}</b> up hôm nay</span>${rows.reduce((a, c) => a + c.videoStats.errors, 0) ? `<span class="cv-gerr" title="Tổng video lỗi hoặc bị bỏ qua của các kênh trong máy này"><b>${rows.reduce((a, c) => a + c.videoStats.errors, 0)}</b> lỗi</span>` : ""}${warn ? `<span class="cv-gwarn" tabindex="0" role="button" data-tip="g:${esc(g.key || "__none")}" aria-label="${warn} kênh có cảnh báo">${icon("alert")}${warn}</span>` : ""}</div>
          <div class="cv-gact">${rows.length ? `<label class="cv-gall"><input type="checkbox" class="cv-gsel" data-g="${esc(g.key)}" aria-label="Chọn mọi kênh của ${title}"${sel === rows.length ? " checked" : ""} /><span>Chọn hết</span></label>` : ""}
            ${m && !readOnly ? `<button type="button" class="btn btn-secondary btn-sm" data-gact="add" data-m="${esc(g.key)}">${icon("plus")}Thêm kênh</button><button type="button" class="btn btn-secondary btn-sm" data-gact="import" data-m="${esc(g.key)}" title="Nhập kênh từ file Excel vào máy này">${icon("upload")}Nhập Excel</button>` : ""}</div>
        </div>`;
        const body = !open ? "" : rows.length
          ? `<div class="table-wrap"><table class="cv-table"><thead><tr><th class="cv-c-sel"></th><th>Kênh</th><th>Bật</th><th title="Số ngày còn lại của proxy">Hạn proxy</th><th title="Video đã up hôm nay / số video cấu hình mỗi ngày">Hôm nay</th><th title="Số video lỗi hoặc bị bỏ qua">Lỗi</th><th class="hide-sm" title="Tổng đã đăng / tổng video trong danh sách">Tổng</th></tr></thead><tbody>${rows.map(rowHtml).join("")}</tbody></table></div>`
          : `<div class="cv-gempty">${icon("film")}<div><strong>Máy này chưa có kênh nào</strong><span>Bấm “Thêm kênh” hoặc “Nhập Excel” để đưa kênh vào máy này.</span></div></div>`;
        return `<section class="card cv-group${open ? "" : " closed"}${m && !m.online && m.status === "active" ? " off" : ""}" data-m="${esc(g.key)}">${head}${body}</section>`;
      }
      function renderList() {
        hideTip();
        const rows = visibleRows();
        st.sel = new Set([...st.sel].filter((id) => byId(id)));
        const groups = groupsOf(rows);
        $id("cv-groups").innerHTML = groups.length ? groups.map(groupHtml).join("")
          : `<div class="card"><div class="empty">${icon("machine")}<strong>${st.data.machines.length || st.data.channels.length ? "Không có kênh phù hợp" : "Chưa có máy nào"}</strong>${st.data.machines.length || st.data.channels.length ? "Thử đổi từ khóa hoặc bộ lọc." : "Máy sẽ xuất hiện sau khi bạn đăng nhập app VidMaster trên máy đó."}</div></div>`;
        const total = st.data.channels.length;
        $id("cv-count").textContent = total ? `${rows.length}/${total} kênh · ${st.data.channels.filter((c) => c.enabled).length} đang bật · ${st.data.machines.filter((m) => !st.fUser || String(m.user_id) === st.fUser).length} máy` : "";
        for (const cb of root.querySelectorAll(".cv-gsel")) { const g = groups.find((x) => x.key === cb.dataset.g); if (g) { const n = g.list.filter((c) => st.sel.has(c.id)).length; cb.indeterminate = n > 0 && n < g.list.length; } }
        renderBulk();
      }
      function renderBulk() {
        const n = st.sel.size, el = $id("cv-bulk");
        el.classList.toggle("hidden", !n);
        if (!n) return;
        el.innerHTML = readOnly
          ? `<strong>${n} kênh đã chọn</strong><button type="button" class="btn btn-secondary btn-sm" data-bulk="clear">Bỏ chọn</button>`
          : `<strong>${n} kênh đã chọn</strong>
          <button type="button" class="btn btn-secondary btn-sm" data-bulk="on">Bật</button>
          <button type="button" class="btn btn-secondary btn-sm" data-bulk="off">Tắt</button>
          <button type="button" class="btn btn-secondary btn-sm" data-bulk="move">Chuyển máy…</button>
          <button type="button" class="btn btn-danger btn-sm" data-bulk="del">${icon("trash")}Xóa</button>
          <button type="button" class="btn btn-secondary btn-sm" data-bulk="clear">Bỏ chọn</button>`;
      }

      // Sau khi bấm "Tra lại" hoặc đổi proxy: hỏi lại vài lần cho đến khi có hạn hoặc hết kiên nhẫn
      let pollTimer = null;
      function pollExpiry(id, n = 0) {
        clearTimeout(pollTimer);
        const c = byId(id); if (!c || !c.proxy || c.proxyExpiresAt || n > 12) return;
        pollTimer = setTimeout(async () => { await load(); const c2 = byId(id); if (c2 && c2.proxy && !c2.proxyExpiresAt && c2.proxyExpiryState === "searching") pollExpiry(id, n + 1); }, 2500);
      }
      async function load(showToast) {
        try {
          const d = await api("/api/channel-configs");
          st.data = { channels: d.channels, machines: d.machines, users: d.users || [], limits: d.limits || {} };
          st.loaded = true; fillFilters(); renderList(); syncSide();
          // Có kênh đang tra hạn ở nền thì hỏi lại sau ít giây để hiện kết quả
          const searching = st.data.channels.find((x) => x.proxy && !x.proxyExpiresAt && x.proxyExpiryState === "searching");
          if (searching) pollExpiry(searching.id);
          if (showToast) toast("Đã làm mới");
        } catch (e) { toast(e.message, "error"); if (!st.loaded) $id("cv-groups").innerHTML = `<div class="card"><div class="empty">${icon("alert")}<strong>Không tải được</strong>${esc(e.message)}</div></div>`; }
      }

      // ---- modal dùng chung: tạo một lần, nội dung thay theo từng chức năng
      const modalBox = $id("cv-modals");
      function showModal(id, { title, sub, body, footer, wide = true, iconName = "film" }) {
        let m = $id(id);
        if (!m) { m = document.createElement("div"); m.className = "modal"; m.id = id; modalBox.appendChild(m); }
        m.innerHTML = `<div class="modal-content ${wide ? "wide" : ""}" role="dialog" aria-modal="true" aria-labelledby="${id}-t">
          <div class="modal-header"><div class="modal-icon">${icon(iconName)}</div><div class="modal-titles"><h3 id="${id}-t">${esc(title)}</h3>${sub ? `<p>${esc(sub)}</p>` : ""}</div>
            <button type="button" class="modal-close" data-x aria-label="Đóng">${icon("x")}</button></div>
          <form autocomplete="off" novalidate><div class="modal-body">${body}</div><div class="modal-footer">${footer}</div></form></div>`;
        m.querySelector("[data-x]").onclick = () => closeModal(id);
        m.querySelectorAll("[data-cancel]").forEach((b) => (b.onclick = () => closeModal(id)));
        openModal(id);
        return m;
      }
      const busyBtn = (b, on, text) => { if (!b) return; if (on) { b.dataset.t = b.textContent; b.disabled = true; if (text) b.textContent = text; } else { b.disabled = false; if (b.dataset.t) b.textContent = b.dataset.t; } };
      const machineOptions = (userId, cur, withNone = true) => {
        const ms = st.data.machines.filter((m) => m.user_id === userId);
        return `${withNone ? `<option value="">(Chưa gán máy)</option>` : ""}${ms.map((m) => `<option value="${esc(m.machine_id)}"${m.machine_id === cur ? " selected" : ""}>${esc(machineName(m))}${m.hostname && m.note ? " · " + esc(m.note) : ""}</option>`).join("")}`;
      };

      // ---------------------------------------------------------------- Khung chi tiết kênh (bên cạnh danh sách)
      const sideEl = () => $id("cv-side");
      const isNarrow = () => window.matchMedia("(max-width: 1100px)").matches;
      const curChannel = () => (st.cur && st.cur.id !== "new" ? byId(st.cur.id) : null);
      function setLayout() {
        $id("cv-layout").classList.toggle("has-side", !!st.cur);
        document.body.classList.toggle("cv-side-open", !!st.cur && isNarrow());
      }
      async function confirmLeave() {
        if (!st.dirty) return true;
        return confirmDialog({ title: "Bỏ thay đổi chưa lưu?", message: "Kênh đang sửa có thay đổi chưa lưu. Rời đi sẽ mất các thay đổi đó.", confirmText: "Bỏ thay đổi" });
      }
      async function selectChannel(id, tab = "cfg") {
        if (st.cur && st.cur.id === id) return;
        if (!(await confirmLeave())) return;
        st.dirty = false; st.draft = null; st.cur = { id, tab }; renderSide(); renderList();
      }
      async function openNew(defMachineId) {
        if (readOnly) return;
        if (!(await confirmLeave())) return;
        st.dirty = false; st.draft = null; st.cur = { id: "new", tab: "cfg", defM: defMachineId || "" }; renderSide(); renderList();
      }
      async function closeSide() {
        if (!(await confirmLeave())) return;
        st.dirty = false; st.draft = null; st.cur = null; renderSide(); renderList();
      }
      function makeDraft(c) {
        if (c) return { key: String(c.id), rec: c, id: c.id, version: c.version, raw: rawOf(c), machineId: c.machineId || "", userId: c.userId };
        const dm = st.cur.defM ? st.data.machines.find((m) => m.machine_id === st.cur.defM) : null;
        const rec = { ...S.defaultRecord(), userId: dm ? dm.user_id : Number(st.fUser) || (admin ? (st.data.users[0]?.id || 0) : (st.data.machines[0]?.user_id || 0)), machineId: dm ? dm.machine_id : (st.data.machines.length === 1 ? st.data.machines[0].machine_id : null), params: {} };
        return { key: "new:" + (st.cur.defM || ""), rec, id: null, version: undefined, raw: rawOf(rec), machineId: rec.machineId || "", userId: rec.userId };
      }
      function renderHead() {
        const c = curChannel(), isNew = st.cur.id === "new";
        const m = c ? st.data.machines.find((x) => x.machine_id === c.machineId) : null;
        const sub = isNew ? "Cấu hình render và lịch đăng của kênh mới" : [admin ? "@" + c.ownerUsername : "", m ? machineName(m) : "Chưa gán máy", `hôm nay ${c.videoStats.today}/${c.videoStats.perDay}`, c.videoStats.errors ? `${c.videoStats.errors} lỗi` : "", `đã đăng ${c.videoStats.posted}/${c.videoStats.total} video`].filter(Boolean).join(" · ");
        $id("cv-phead").innerHTML = `<div class="cv-ptitle"><strong>${esc(isNew ? "Thêm kênh" : c.name)}</strong><span>${esc(sub)}</span></div>
          <div class="cv-pbtns">${isNew || readOnly ? "" : `<button type="button" class="btn-icon ok" data-p="clone" title="Nhân bản kênh" aria-label="Nhân bản kênh">${icon("copy")}</button><button type="button" class="btn-icon danger" data-p="del" title="Xóa kênh" aria-label="Xóa kênh">${icon("trash")}</button>`}<button type="button" class="btn-icon" data-p="close" title="Đóng (Esc)" aria-label="Đóng khung chi tiết">${icon("x")}</button></div>`;
      }
      function renderTabs() {
        const isNew = st.cur.id === "new", box = $id("cv-ptabs");
        box.classList.toggle("hidden", isNew);
        box.innerHTML = isNew ? "" : [["cfg", "Cấu hình", "settings"], ["vid", "Video", "film"]].map(([k, t, ic]) => `<button type="button" role="tab" aria-selected="${st.cur.tab === k}" data-ptab="${k}" class="${st.cur.tab === k ? "active" : ""}">${icon(ic)}${t}</button>`).join("");
      }
      function renderBody() {
        // Thay phần tử mới mỗi lần để các trình nghe sự kiện của lần dựng trước không bị cộng dồn
        const old = $id("cv-pbody"), body = old.cloneNode(false); old.replaceWith(body);
        const c = curChannel(), isNew = st.cur.id === "new";
        if (!isNew && st.cur.tab === "vid") return mountVideos(body, c);
        renderCfg(isNew);
        if (isNew) setTimeout(() => $id("cvf-name")?.focus(), 60);
      }
      function renderSide() {
        const el = sideEl(); setLayout();
        if (!st.cur) { el.innerHTML = ""; return; }
        if (st.cur.id !== "new" && !curChannel()) { st.cur = null; st.dirty = false; st.draft = null; el.innerHTML = ""; setLayout(); return; }
        el.innerHTML = `<div class="cv-phead" id="cv-phead"></div><div class="seg cv-ptabs" id="cv-ptabs" role="tablist"></div><div class="cv-pbody" id="cv-pbody"></div>`;
        renderHead(); renderTabs(); renderBody();
      }
      // Sau mỗi lần tải lại dữ liệu: cập nhật khung đang mở nhưng không làm mất những gì người dùng đang gõ dở
      function syncSide() {
        if (!st.cur || st.cur.id === "new") return;
        const c = byId(st.cur.id);
        if (!c) { st.cur = null; st.dirty = false; st.draft = null; renderSide(); renderList(); return; }
        if (st.dirty && st.draft && st.draft.id === c.id) {
          st.draft.version = c.version; const v = c.enabled ? "1" : "0"; st.draft.raw.enabled = v;
          const el = $id("cvf-enabled"); if (el) el.value = v;
          renderHead(); return;
        }
        if (st.cur.tab === "cfg") { st.draft = null; renderSide(); } else renderHead();
      }

      // ---------------------------------------------------------------- Cảnh báo cấu hình: tooltip + hộp "Cần xử lý"
      const fieldLabel = (k) => (S.fieldByKey(k) ? S.fieldByKey(k).label : "");
      const tipEl = document.createElement("div");
      tipEl.id = "cv-tip"; tipEl.className = "cv-tip"; tipEl.setAttribute("role", "tooltip"); tipEl.hidden = true;
      document.body.appendChild(tipEl);
      let tipFor = null;
      const warnItems = (w) => w.map((x) => `<li>${fieldLabel(x.field) ? `<b>${esc(fieldLabel(x.field))}</b>` : ""}${esc(x.message)}</li>`).join("");
      function tipHtml(spec) {
        const [kind, key] = [spec.slice(0, 1), spec.slice(2)];
        if (kind === "c") {
          const c = byId(Number(key)); if (!c || !c.warnings.length) return "";
          return `<div class="cv-tip-h">${icon("alert")}<strong>${esc(c.name)}</strong><span>${c.warnings.length} vấn đề cần xử lý</span></div><ul>${warnItems(c.warnings)}</ul><div class="cv-tip-f">Bấm để mở kênh và sửa</div>`;
        }
        const rows = visibleRows().filter((c) => (c.machineId || "__none") === key && c.warnings.length);
        if (!rows.length) return "";
        const more = rows.length > 8 ? `<li class="cv-tip-more">… và ${rows.length - 8} kênh khác</li>` : "";
        return `<div class="cv-tip-h">${icon("alert")}<strong>${rows.length} kênh có cảnh báo</strong></div><ul>${rows.slice(0, 8).map((c) => `<li><b>${esc(c.name)}</b>${esc(c.warnings.map((x) => x.message).join("; "))}</li>`).join("")}${more}</ul><div class="cv-tip-f">Bấm để mở kênh đầu tiên</div>`;
      }
      function placeTip(el) {
        const r = el.getBoundingClientRect(), vw = window.innerWidth, vh = window.innerHeight;
        tipEl.style.left = "0px"; tipEl.style.top = "0px"; tipEl.style.maxWidth = Math.min(380, vw - 16) + "px";
        const t = tipEl.getBoundingClientRect();
        let left = Math.min(Math.max(8, r.left + r.width / 2 - t.width / 2), vw - t.width - 8);
        let top = r.bottom + 8;
        if (top + t.height > vh - 8) top = Math.max(8, r.top - t.height - 8); // hết chỗ phía dưới thì hiện phía trên
        tipEl.style.left = Math.round(left) + "px"; tipEl.style.top = Math.round(top) + "px";
      }
      function showTip(el) {
        const html = tipHtml(el.dataset.tip); if (!html) return hideTip();
        tipFor = el; tipEl.innerHTML = html; tipEl.hidden = false; placeTip(el);
        el.setAttribute("aria-describedby", "cv-tip");
      }
      function hideTip() { if (tipFor) tipFor.removeAttribute("aria-describedby"); tipFor = null; tipEl.hidden = true; }
      root.addEventListener("mouseover", (e) => { const el = e.target.closest("[data-tip]"); if (el && el !== tipFor) showTip(el); });
      root.addEventListener("mouseout", (e) => { const el = e.target.closest("[data-tip]"); if (el && !el.contains(e.relatedTarget)) hideTip(); });
      root.addEventListener("focusin", (e) => { const el = e.target.closest?.("[data-tip]"); if (el) showTip(el); });
      root.addEventListener("focusout", (e) => { if (e.target.closest?.("[data-tip]")) hideTip(); });
      window.addEventListener("scroll", hideTip, true);
      window.addEventListener("resize", hideTip);

      function issuesHtml(isNew) {
        const c = isNew ? null : curChannel();
        if (!c || !c.warnings.length) return "";
        return `<div class="cv-issues" role="group" aria-label="Cần xử lý"><div class="cv-issues-h">${icon("alert")}<strong>Cần xử lý (${c.warnings.length})</strong><span>Cập nhật sau khi bạn lưu</span></div>
          <ul>${c.warnings.map((x) => `<li><button type="button" data-fix="${esc(x.field)}">${fieldLabel(x.field) ? `<b>${esc(fieldLabel(x.field))}</b>` : ""}${esc(x.message)}<span>Đi tới ô</span></button></li>`).join("")}</ul></div>`;
      }

      // Proxy KHÔNG nhập ở web: app trên máy chạy kênh lấy proxy từ GPM profile rồi gửi lên đúng địa chỉ ip:port (không user/mật khẩu).
      // Ở đây chỉ hiện địa chỉ đó và hạn proxy tự tra từ nhà cung cấp (lần lượt đến khi gặp đúng IP).
      function proxyBlock(isNew, raw, d) {
        const c = isNew ? null : curChannel();
        const s = c ? c.proxyExpiryState : "none";
        let exp = "";
        if (c && c.proxy) {
          if (c.proxyExpiresAt) exp = `<div class="cv-expauto">${icon("check")}<span><b>Hết hạn ${esc(fmtDate(c.proxyExpiresAt, false))}</b> · còn ${c.proxyDaysLeft} ngày${c.proxyExpiryProvider ? ` · theo nhà cung cấp ${esc(c.proxyExpiryProvider)}` : ""}</span></div>`;
          else exp = `<div class="cv-expwait">${s === "searching" ? icon("refresh") : icon("info")}<span>${s === "searching" ? "Đang hỏi lần lượt các nhà cung cấp proxy để tìm hạn…" : s === "notfound" ? "Không nhà cung cấp nào đã kết nối có IP này. Kiểm tra tab Cấu hình → Nhà cung cấp proxy." : "Chưa tra được hạn proxy."}</span>
            <button type="button" class="btn btn-secondary btn-sm" data-p="px-expiry">${icon("refresh")}Tra lại</button></div>`;
        }
        if (isNew) return "";
        const addr = c && c.proxy ? esc(c.proxy) : "";
        return `<div class="cv-proxy"><div class="form-group"><label>Proxy tải</label>
          <div class="mono" id="cvf-proxy-view">${addr || '<span class="muted">Chưa có</span>'}</div>
          <div class="cv-help">${addr ? "Lấy từ GPM Profile của kênh trên máy chạy." : "Kênh chưa có proxy: nhập GPM Profile ID rồi để app trên máy chạy kênh kết nối, app sẽ tự gửi địa chỉ proxy của profile lên đây. Kênh không dùng proxy thì không có hạn."} Web không lưu user hay mật khẩu proxy.</div></div>
          ${exp}</div>`;
      }
      function formBody(isNew) {
        const d = st.draft, raw = d.raw, mode = raw.renderMode || "topTransparent";
        const core = (k) => S.fieldByKey(k);
        const modeFs = S.modeFields(mode).filter((f) => f.section === "mode");
        const modeInfo = S.MODES.find((m) => m.id === mode);
        return `
          ${issuesHtml(isNew)}
          ${isNew && admin ? `<div class="form-group"><label for="cv-owner">Người dùng sở hữu kênh</label><select id="cv-owner">${st.data.users.map((u) => `<option value="${u.id}"${u.id === d.userId ? " selected" : ""}>${esc(u.display_name || u.username)} (@${esc(u.username)})</option>`).join("")}</select></div>` : ""}
          ${fieldBox(core("name"), raw.name, "cvf-", false)}
          <div class="form-group"><label for="cv-mach">Máy chạy kênh này</label><select id="cv-mach">${machineOptions(d.userId, d.machineId)}</select><div class="cv-help">App trên máy này sẽ lấy cấu hình của kênh.</div></div>
          <div class="form-row">
            ${fieldBox(core("enabled"), raw.enabled, "cvf-", false)}
            ${fieldBox(core("uploadEnabled"), raw.uploadEnabled, "cvf-", false)}
          </div>
          <div class="form-row">
            ${fieldBox(core("videosPerDay"), raw.videosPerDay, "cvf-", false)}
            ${fieldBox(core("videoSource"), raw.videoSource, "cvf-", false)}
          </div>
          ${fieldBox(core("sourceHandle"), raw.sourceHandle, "cvf-", false)}
          ${fieldBox(core("postTimes"), raw.postTimes, "cvf-", false)}
          <div class="form-row">
            ${fieldBox(core("gpmProfileId"), raw.gpmProfileId, "cvf-", false)}
            ${fieldBox(core("monetized"), raw.monetized, "cvf-", false)}
          </div>
          ${fieldBox(core("channelUrl"), raw.channelUrl, "cvf-", false)}
          ${proxyBlock(isNew, raw, d)}
          <div class="cv-sep">Cách render</div>
          ${fieldBox(core("renderMode"), mode, "cvf-", false)}
          ${modeInfo ? `<div class="cv-help" style="margin:-8px 0 12px">${esc(modeInfo.help)}</div>` : ""}
          ${mode === "composer" ? fieldBox(core("presetName"), raw.presetName, "cvf-", false) : ""}
          ${modeFs.length ? `<div class="form-row cv-modegrid">${modeFs.map((f) => fieldBox(f, raw[f.key], "cvf-", true)).join("")}</div>` : `<div class="cv-help">Kiểu này không có thông số riêng.</div>`}
          <div class="cv-note">${icon("lock")}<span>Tài khoản Gmail, mật khẩu và 2FA chỉ nhập trong app VidMaster, không lưu trên web. Đường dẫn file (ảnh khung, hiệu ứng…) là đường dẫn trên máy chạy kênh.</span></div>`;
      }
      function renderCfg(isNew) {
        const c = curChannel();
        const key = isNew ? "new:" + (st.cur.defM || "") : String(c.id);
        if (!st.draft || st.draft.key !== key) st.draft = makeDraft(c);
        const d = st.draft, body = $id("cv-pbody"), keep = body.scrollTop;
        body.innerHTML = `<form id="cv-form" autocomplete="off" novalidate>${formBody(isNew)}<div class="cv-pfoot">${isNew ? `<button type="button" class="btn btn-secondary" data-p="close">Hủy</button>` : ""}${readOnly ? "" : `<button type="submit" class="btn btn-primary" id="cv-save">${isNew ? "Tạo kênh" : "Lưu thay đổi"}</button>`}</div></form>`;
        body.scrollTop = keep;
        const form = $id("cv-form");
        if (readOnly) form.querySelectorAll("input,select,textarea,button").forEach((x) => { x.disabled = true; });
        const sync = () => { d.raw = { ...d.raw, ...readControls(form) }; d.machineId = ($id("cv-mach") || {}).value || ""; };
        form.addEventListener("input", () => { st.dirty = true; });
        form.onchange = (e) => {
          st.dirty = true;
          if (e.target.id === "cv-owner") { sync(); d.userId = Number(e.target.value); d.machineId = ""; return renderCfg(isNew); }
          if (e.target.dataset.k === "renderMode") { sync(); renderCfg(isNew); $id("cvf-renderMode")?.focus(); }
        };
        form.onsubmit = async (e) => {
          e.preventDefault(); sync();
          const out = typed(d.raw);
          // Chỉ gửi tham số của kiểu đang chọn; tham số của kiểu khác giữ nguyên trên server
          const keepK = new Set([...S.CORE_KEYS, "name", ...S.modeFields(d.raw.renderMode).map((f) => f.key)]);
          for (const k of Object.keys(out)) if (!keepK.has(k)) delete out[k];
          delete out.proxy; // web không sửa proxy: địa chỉ do app gửi lên từ GPM profile
          if (d.raw.renderMode !== "composer") delete out.presetName;
          out.machineId = d.machineId || null;
          { const cur = d.rec && d.rec.proxy; const typedProxy = String(d.raw.proxy || "").trim(); if (!isNew && cur && typedProxy === cur) delete out.proxy; } // không đổi thì không gửi
          const btn = $id("cv-save"); busyBtn(btn, true, "Đang lưu…");
          try {
            let saved;
            if (isNew) { if (admin) out.userId = d.userId; saved = await api("/api/channel-configs", { method: "POST", body: JSON.stringify(out) }); toast("Đã tạo kênh"); }
            else { out.version = d.version; saved = await api(`/api/channel-configs/${d.id}`, { method: "PUT", body: JSON.stringify(out) }); toast("Đã lưu"); }
            st.dirty = false; st.draft = null;
            if (isNew) st.cur = { id: saved.id, tab: "cfg" };
            await load(); if (saved && saved.proxy && !saved.proxyExpiresAt) pollExpiry(saved.id);
          } catch (err) {
            toast(err.message, "error");
            if (/vừa được sửa/.test(err.message)) { st.dirty = false; st.draft = null; await load(); }
          } finally { busyBtn(btn, false); }
        };
      }

      // ---------------------------------------------------------------- Nhân bản
      function openClone(c) {
        let count = 1, edited = false;
        const taken = () => st.data.channels.filter((x) => x.userId === c.userId).map((x) => x.name);
        const suggest = () => S.nextNames(c.name, count, taken());
        const m = showModal("cv-clone", {
          title: `Nhân bản ${c.name}`, sub: "Tạo nhanh nhiều kênh giống kênh này", iconName: "copy", wide: false,
          body: `<div class="form-group"><label for="cl-n">Số bản cần tạo <span class="hint">(1 – ${st.data.limits.clone || 50})</span></label>
              <div class="stepper"><button type="button" id="cl-dec" aria-label="Giảm 1 bản"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14"/></svg></button><input type="number" id="cl-n" min="1" max="${st.data.limits.clone || 50}" value="1" inputmode="numeric" /><button type="button" id="cl-inc" aria-label="Tăng 1 bản"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button></div></div>
            <div class="form-group"><label for="cl-names">Tên các kênh mới <span class="hint">(mỗi dòng một tên, sửa được)</span></label><textarea id="cl-names" rows="4" spellcheck="false"></textarea></div>
            <div class="form-group"><label for="cl-mach">Máy chạy</label><select id="cl-mach">${machineOptions(c.userId, c.machineId)}</select></div>
            <div class="cv-note">${icon("info")}<span>Bản sao giữ kiểu render, thông số, giờ đăng và nguồn video. <b>Không sao chép</b> GPM Profile ID, proxy và link kênh vì mỗi kênh có giá trị riêng. Nhớ điền sau.</span></div>`,
          footer: `<button type="button" class="btn btn-secondary" data-cancel>Hủy</button><button type="submit" class="btn btn-primary" id="cl-go">Tạo bản sao</button>`,
        });
        const nEl = $id("cl-n"), tx = $id("cl-names");
        const max = st.data.limits.clone || 50;
        const fill = () => { if (!edited) tx.value = suggest().join("\n"); };
        const setN = (v) => { count = Math.min(max, Math.max(1, Math.round(Number(v) || 1))); nEl.value = count; fill(); };
        $id("cl-dec").onclick = () => setN(count - 1); $id("cl-inc").onclick = () => setN(count + 1);
        nEl.oninput = () => { if (nEl.value !== "") setN(nEl.value); }; nEl.onblur = () => setN(nEl.value);
        tx.oninput = () => { edited = true; };
        fill();
        m.querySelector("form").onsubmit = async (e) => {
          e.preventDefault();
          const names = tx.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
          if (!names.length) return toast("Chưa nhập tên", "error");
          const btn = $id("cl-go"); busyBtn(btn, true, "Đang tạo…");
          try {
            const r = await api("/api/channel-configs/clone", { method: "POST", body: JSON.stringify({ id: c.id, names, machineId: $id("cl-mach").value || null }) });
            closeModal("cv-clone"); toast(`Đã tạo ${r.created.length} kênh`); await load();
            st.sel = new Set(r.created.map((x) => x.id)); renderList();
          } catch (err) { toast(err.message, "error"); } finally { busyBtn(btn, false); }
        };
      }

      // ---------------------------------------------------------------- Chuyển máy hàng loạt
      // Dùng id RIÊNG "cv-move": trước đây dùng chung id "cv-bulk" với thanh thao tác nên hộp thoại bị chèn vào thanh đó và không đóng được.
      function openMove() {
        const rows = [...st.sel].map(byId).filter(Boolean);
        const owners = new Set(rows.map((r) => r.userId));
        if (!rows.length) return;
        if (owners.size !== 1) return toast("Các kênh đã chọn thuộc nhiều người dùng, không chuyển chung một máy được", "error");
        const m = showModal("cv-move", {
          title: "Chuyển máy", sub: `Chuyển ${rows.length} kênh đã chọn sang máy khác`, iconName: "machine", wide: false,
          body: `<div class="form-group"><label for="mv-mach">Máy chạy</label><select id="mv-mach">${machineOptions([...owners][0], "")}</select><div class="cv-help">Chọn “Chưa gán máy” để gỡ kênh khỏi máy hiện tại.</div></div>`,
          footer: `<button type="button" class="btn btn-secondary" data-cancel>Hủy</button><button type="submit" class="btn btn-primary" id="mv-go">Chuyển ${rows.length} kênh</button>`,
        });
        m.querySelector("form").onsubmit = async (e) => {
          e.preventDefault();
          const btn = $id("mv-go"); busyBtn(btn, true, "Đang chuyển…");
          try {
            const r = await api("/api/channel-configs/bulk", { method: "POST", body: JSON.stringify({ ids: rows.map((x) => x.id), machineId: $id("mv-mach").value || null }) });
            closeModal("cv-move"); toast(r.changed ? `Đã chuyển ${r.changed} kênh` : "Không có gì thay đổi"); await load();
          } catch (err) { toast(err.message, "error"); } finally { busyBtn(btn, false); }
        };
      }
      async function bulkQuick(on) {
        try {
          const r = await api("/api/channel-configs/bulk", { method: "POST", body: JSON.stringify({ ids: [...st.sel], set: { enabled: on } }) });
          toast(r.changed ? `Đã ${on ? "bật" : "tắt"} ${r.changed} kênh` : "Không có gì thay đổi"); await load();
        } catch (err) { toast(err.message, "error"); }
      }

      // ---------------------------------------------------------------- Danh sách video của kênh
      const VF = [["all", "Tất cả"], ["new", "Chưa làm"], ["downloaded", "Đã tải"], ["done", "Đã render"], ["todo", "Chờ upload"], ["scheduled", "Đã lên lịch"], ["upload-error", "Lỗi upload"], ["waiting", "Đang chờ"], ["failed", "Lỗi tải/render"], ["skipped", "Bỏ qua"]];
      function vidState(v) {
        const b = v.status || "", c = v.uploadStatus || "";
        if (c.startsWith("✅")) return ["Đã lên lịch", "badge-success"];
        if (c.startsWith("❌")) return ["Lỗi upload", "badge-danger"];
        if (c.startsWith("⏳")) return ["Đang upload", "badge-brand"];
        if (c.startsWith("⏸")) return ["Đang chờ", "badge-warning"];
        if (b.startsWith("bỏ qua")) return ["Bỏ qua", "badge-danger"];
        if (b.startsWith("lỗi")) return ["Lỗi", "badge-danger"];
        if (b === "done") return ["Chờ upload", "badge-brand"];
        if (b === "đã tải") return ["Đã tải", ""];
        return ["Chưa làm", ""];
      }
      function mountVideos(m, c) {
        const vs = { f: "all", q: "", page: 0, per: 100, sel: new Set(), data: null, busy: false };
        const canFetch = !readOnly && c.videoSource !== "local" && !!String(c.sourceHandle || "").trim();
        const srcNote = c.videoSource === "local" ? "Kênh dùng video có sẵn trên máy: app tự quét thư mục inputs của kênh."
          : c.sourceHandle ? `Kênh nguồn: <b>${esc(c.sourceHandle)}</b>` : "Chưa có “Nguồn kênh chính”. Điền ở tab Cấu hình để lấy URL.";
        m.innerHTML = `<div class="vv-src">
            <div class="vv-srcinfo">${icon("download")}<span>${srcNote}</span></div>
            <div class="vv-srcrow"><select id="vv-sort" aria-label="Cách sắp xếp video nguồn"${canFetch ? "" : " disabled"}><option value="views">Nhiều view nhất</option><option value="newest">Mới nhất</option></select>
              <button type="button" class="btn btn-primary btn-sm" id="vv-fetch"${canFetch ? "" : " disabled"}>${icon("download")}Lấy URL nguồn</button></div></div>
          <div id="vv-sum" class="vv-sum"></div>
          <div class="toolbar vv-bar"><div class="search"><input type="text" id="vv-q" placeholder="Tìm trong danh sách…" aria-label="Tìm video" autocomplete="off" /></div>
            <select id="vv-f" aria-label="Lọc trạng thái">${VF.map(([k, t]) => `<option value="${k}">${t}</option>`).join("")}</select></div>
          <div class="vv-acts">${readOnly ? `<span class="cv-ro-note">${icon("lock")}Chỉ xem: thêm, nhập, làm lại và xóa video thực hiện trong app VidMaster trên máy.</span>` : `
            <button type="button" class="btn btn-secondary btn-sm" id="vv-add">${icon("plus")}Dán danh sách</button>
            <button type="button" class="btn btn-secondary btn-sm" id="vv-imp">${icon("upload")}Nhập Excel</button>
            <span class="vv-sp"></span>
            <button type="button" class="btn btn-secondary btn-sm" data-vact="reset" title="Xóa trạng thái để làm lại từ đầu">Làm lại</button>
            <button type="button" class="btn btn-secondary btn-sm" data-vact="retry-upload" title="Đăng lại các video lỗi upload">Đăng lại</button>
            <button type="button" class="btn btn-danger btn-sm" data-vact="delete">${icon("trash")}Xóa</button>`}
          </div>
          <div id="vv-scope" class="vv-scope muted"></div>
          <div class="cv-tbl vv-tbl"><table><thead><tr><th class="cv-c-sel"><input type="checkbox" id="vv-all" aria-label="Chọn cả trang" /></th><th>Video</th><th>Trạng thái</th><th>Chi tiết</th></tr></thead><tbody id="vv-body"></tbody></table></div>
          <div class="vv-pager"><button type="button" class="btn btn-secondary btn-sm" id="vv-prev">Trước</button><span id="vv-pg" class="muted"></span><button type="button" class="btn btn-secondary btn-sm" id="vv-next">Sau</button></div>
          <div id="vv-panel"></div>`;
        const body = m.querySelector("#vv-body"), panel = m.querySelector("#vv-panel");
        const filterKey = () => vs.f;
        function paint() {
          const d = vs.data; if (!d) return;
          const s = d.summary;
          m.querySelector("#vv-sum").innerHTML = [["Tổng", s.total], ["Chưa làm", s.new], ["Chờ upload", s.todo], ["Đã đăng (lên lịch)", s.scheduled], ["Lỗi upload", s["upload-error"]], ["Lỗi tải/render", s.failed], ["Bỏ qua", s.skipped]]
            .map(([t, n]) => `<span class="vv-pill"><b>${n}</b>${t}</span>`).join("");
          body.innerHTML = d.items.length ? d.items.map((v) => { const [t, cls] = vidState(v); const det = [v.status && v.status !== "done" && v.status !== "đã tải" ? v.status : "", v.uploadStatus].filter(Boolean).join(" · ");
            return `<tr><td class="cv-c-sel"><input type="checkbox" class="vv-sel" data-id="${v.id}"${vs.sel.has(v.id) ? " checked" : ""} aria-label="Chọn video" /></td><td class="vv-url" title="${esc(v.url)}">${esc(v.url)}</td><td><span class="badge plain ${cls}">${t}</span></td><td class="vv-det" title="${esc(det)}">${esc(det)}</td></tr>`; }).join("")
            : `<tr><td colspan="4"><div class="empty small">${icon("film")}<strong>${s.total ? "Không có video phù hợp" : "Chưa có video nào"}</strong>${s.total ? "Thử đổi bộ lọc." : "Bấm “Dán danh sách” hoặc “Nhập từ Excel” để thêm video nguồn."}</div></td></tr>`;
          const pages = Math.max(1, Math.ceil(d.total / vs.per));
          m.querySelector("#vv-pg").textContent = `Trang ${vs.page + 1}/${pages} · ${d.total} video`;
          m.querySelector("#vv-prev").disabled = vs.page <= 0; m.querySelector("#vv-next").disabled = vs.page + 1 >= pages;
          const all = m.querySelector("#vv-all"), n = d.items.filter((v) => vs.sel.has(v.id)).length;
          all.checked = d.items.length > 0 && n === d.items.length; all.indeterminate = n > 0 && n < d.items.length;
          const scope = vs.sel.size ? `Thao tác áp cho ${vs.sel.size} video đã chọn.` : vs.f === "all" ? "Chưa chọn video: thao tác sẽ áp cho TOÀN BỘ danh sách." : `Chưa chọn video: thao tác áp cho nhóm “${(VF.find((x) => x[0] === vs.f) || [])[1]}” (${d.total} video).`;
          m.querySelector("#vv-scope").textContent = scope;
        }
        async function load() {
          try {
            const p = new URLSearchParams({ limit: String(vs.per), offset: String(vs.page * vs.per) });
            if (vs.f !== "all") p.set("status", vs.f);
            if (vs.q.trim()) p.set("q", vs.q.trim());
            vs.data = await api(`/api/channel-configs/${c.id}/videos?${p}`); paint();
          } catch (e) { toast(e.message, "error"); }
        }
        let qt; m.querySelector("#vv-q").oninput = (e) => { clearTimeout(qt); qt = setTimeout(() => { vs.q = e.target.value; vs.page = 0; load(); }, 250); };
        m.querySelector("#vv-f").onchange = (e) => { vs.f = e.target.value; vs.page = 0; vs.sel.clear(); load(); };
        m.querySelector("#vv-prev").onclick = () => { vs.page--; load(); };
        m.querySelector("#vv-next").onclick = () => { vs.page++; load(); };
        m.addEventListener("change", (e) => {
          if (e.target.classList.contains("vv-sel")) { const id = Number(e.target.dataset.id); e.target.checked ? vs.sel.add(id) : vs.sel.delete(id); paint(); }
          if (e.target.id === "vv-all") { vs.data.items.forEach((v) => (e.target.checked ? vs.sel.add(v.id) : vs.sel.delete(v.id))); paint(); }
        });
        // Thao tác: có chọn thì áp cho các video đã chọn; không chọn thì áp cho nhóm đang lọc (hỏi lại vì có thể rất nhiều video)
        m.addEventListener("click", async (e) => {
          const b = e.target.closest("[data-vact]"); if (!b || readOnly) return;
          const action = b.dataset.vact, ids = [...vs.sel];
          const total = ids.length || vs.data.total;
          if (!total) return toast("Không có video nào để thao tác", "error");
          const W = { reset: ["Làm lại từ đầu", "Trạng thái tải, render và upload sẽ bị xóa: app sẽ tải và render lại video này."], "retry-upload": ["Đăng lại", "Chỉ áp cho video đã render mà upload bị lỗi."], delete: ["Xóa khỏi danh sách", "Video bị xóa khỏi danh sách của kênh (không xóa trên YouTube)."] }[action];
          if (!(await confirmDialog({ title: `${W[0]} ${total} video?`, message: W[1], confirmText: W[0], danger: action !== "retry-upload" }))) return;
          try {
            const body = ids.length ? { action, ids } : { action, filter: vs.f };
            const r = await api(`/api/channel-configs/${c.id}/videos/action`, { method: "POST", body: JSON.stringify(body) });
            toast(r.changed ? `Đã xử lý ${r.changed} video` : "Không có video nào phù hợp để xử lý"); vs.sel.clear(); await load();
          } catch (err) { toast(err.message, "error"); }
        });
        // Dán danh sách
        if (!readOnly) m.querySelector("#vv-add").onclick = () => {
          panel.innerHTML = `<div class="cv-found"><label for="vv-txt">Mỗi dòng một link YouTube (hoặc tên file nếu kênh dùng video có sẵn trên máy)</label><textarea id="vv-txt" rows="6" spellcheck="false" placeholder="https://www.youtube.com/watch?v=…"></textarea>
            <div class="vv-row"><button type="button" class="btn btn-primary btn-sm" id="vv-go">Thêm vào danh sách</button><button type="button" class="btn btn-secondary btn-sm" id="vv-x">Hủy</button></div></div>`;
          panel.querySelector("#vv-x").onclick = () => (panel.innerHTML = "");
          panel.querySelector("#vv-go").onclick = async () => {
            const text = panel.querySelector("#vv-txt").value; if (!text.trim()) return toast("Chưa nhập gì", "error");
            const btn = panel.querySelector("#vv-go"); busyBtn(btn, true, "Đang thêm…");
            try { const r = await api(`/api/channel-configs/${c.id}/videos`, { method: "POST", body: JSON.stringify({ text }) });
              toast(`Đã thêm ${r.added} video${r.existing ? `, ${r.existing} đã có` : ""}${r.duplicateInList ? `, ${r.duplicateInList} trùng trong danh sách` : ""}`); panel.innerHTML = ""; vs.page = 0; await load(); }
            catch (err) { toast(err.message, "error"); } finally { busyBtn(btn, false); }
          };
          panel.querySelector("#vv-txt").focus();
        };
        // Nhập từ tab của kênh trong file Excel cũ (cột A url, B trạng thái tải/render, C trạng thái upload)
        if (!readOnly) m.querySelector("#vv-imp").onclick = () => {
          panel.innerHTML = `<div class="cv-found"><div class="cv-drop" id="vi-drop" tabindex="0" role="button" aria-label="Chọn file Excel">${icon("upload")}<div><strong>Chọn file Excel của kênh</strong><span>Lấy tab trùng tên “${esc(c.name)}” (cột A: link, B/C: trạng thái)</span></div><input type="file" id="vi-file" accept=".xlsx,.xls,.csv" hidden /></div>
            <div id="vi-opt" class="hidden"><div class="form-group"><label for="vi-sheet">Tab</label><select id="vi-sheet"></select></div>
              <label class="cv-chk"><input type="checkbox" id="vi-st" checked /><span>Giữ trạng thái đã làm (video đã render/đã lên lịch không bị làm lại)</span></label>
              <div id="vi-info" class="cv-help"></div>
              <div class="vv-row"><button type="button" class="btn btn-primary btn-sm" id="vi-go">Nhập</button><button type="button" class="btn btn-secondary btn-sm" id="vi-x">Hủy</button></div></div></div>`;
          const st = { wb: null, rows: [] };
          const drop = panel.querySelector("#vi-drop"), fi = panel.querySelector("#vi-file");
          panel.querySelector("#vi-x").onclick = () => (panel.innerHTML = "");
          const pick = (name) => {
            const rows = window.XLSX.utils.sheet_to_json(st.wb.Sheets[name], { header: 1, defval: "", raw: false });
            st.rows = rows.filter((r) => String(r[0] ?? "").trim()).map((r) => [String(r[0]), String(r[1] ?? ""), String(r[2] ?? "")]);
            panel.querySelector("#vi-info").textContent = `${st.rows.length} dòng trong tab “${name}”`;
          };
          const read = async (file) => {
            if (!file) return;
            try {
              const X = await loadXlsx(); st.wb = X.read(await file.arrayBuffer(), { type: "array" });
              const best = st.wb.SheetNames.find((n) => n.toLowerCase() === c.name.toLowerCase()) || st.wb.SheetNames[0];
              panel.querySelector("#vi-sheet").innerHTML = st.wb.SheetNames.map((n) => `<option value="${esc(n)}"${n === best ? " selected" : ""}>${esc(n)}</option>`).join("");
              panel.querySelector("#vi-opt").classList.remove("hidden"); drop.classList.add("done"); drop.querySelector("strong").textContent = file.name; pick(best);
            } catch (e) { toast("Không đọc được file: " + e.message, "error"); }
          };
          drop.onclick = () => fi.click(); fi.onchange = () => read(fi.files[0]);
          panel.querySelector("#vi-sheet").onchange = (e) => pick(e.target.value);
          panel.querySelector("#vi-go").onclick = async () => {
            if (!st.rows.length) return toast("Tab này không có dòng nào", "error");
            const keep = panel.querySelector("#vi-st").checked;
            const rows = st.rows.map((r) => (keep ? r : [r[0], "", ""]));
            const btn = panel.querySelector("#vi-go"); busyBtn(btn, true, "Đang nhập…");
            try {
              let added = 0, existing = 0;
              for (let i = 0; i < rows.length; i += 5000) { // server nhận tối đa 5000 dòng mỗi lần
                const r = await api(`/api/channel-configs/${c.id}/videos/import`, { method: "POST", body: JSON.stringify({ rows: rows.slice(i, i + 5000) }) });
                added += r.added; existing += r.existing;
              }
              toast(`Đã nhập ${added} video${existing ? `, ${existing} đã có` : ""}`); panel.innerHTML = ""; vs.page = 0; await load();
            } catch (err) { toast(err.message, "error"); } finally { busyBtn(btn, false); }
          };
        };
        // Lấy URL từ kênh nguồn (YouTube Data API, key lưu mã hóa trên máy chủ)
        if (!readOnly) m.querySelector("#vv-fetch").onclick = async () => {
          const btn = m.querySelector("#vv-fetch"); busyBtn(btn, true, "Đang lấy… có thể mất vài chục giây");
          try {
            const r = await api(`/api/channel-configs/${c.id}/source-urls`, { method: "POST", body: JSON.stringify({ sortBy: m.querySelector("#vv-sort").value }) });
            toast(r.added ? `Đã thêm ${r.added} video mới${r.skipped ? ` (${r.skipped} đã có)` : ""}` : `Không có video mới (${r.total} video đều đã có)`);
            vs.page = 0; await load();
          } catch (err) { toast(err.message, "error"); }
          finally { busyBtn(btn, false); }
        };
        load();
      }

      // ---------------------------------------------------------------- Lịch sử
      async function openHistory() {
        const m = showModal("cv-hist", { title: "Lịch sử thay đổi", sub: "Ai đã sửa gì và lúc nào (lưu 90 ngày)", iconName: "clock", body: `<div class="empty small">${icon("clock")}Đang tải…</div>`, footer: `<button type="button" class="btn btn-secondary" data-cancel>Đóng</button>` });
        try {
          const q = admin && st.fUser ? `?userId=${encodeURIComponent(st.fUser)}` : "";
          const rows = await api("/api/channel-configs/history" + q);
          const ACT = { create: "Tạo", update: "Sửa", delete: "Xóa", clone: "Nhân bản", import: "Nhập file", "bulk-update": "Sửa hàng loạt", "bulk-delete": "Xóa hàng loạt", "videos-add": "Thêm video", "videos-import": "Nhập video", "videos-reset": "Làm lại video", "videos-retry-upload": "Đăng lại video", "videos-delete": "Xóa video", "videos-source": "Lấy URL nguồn", "youtube-key-set": "Đặt API key YouTube", "youtube-key-delete": "Xóa API key YouTube" };
          m.querySelector(".modal-body").innerHTML = rows.length ? `<div class="cv-hist">${rows.map((r) => `<div class="cv-hrow"><div class="cv-hmeta"><span class="chip">${esc(ACT[r.action] || r.action)}</span><strong>${esc(r.channel_name || "")}</strong><span class="muted">${esc(r.actor_name || "")} · ${esc(fmtDate(r.ts))}</span></div>${r.detail ? `<div class="cv-hdetail">${esc(r.detail)}</div>` : ""}</div>`).join("")}</div>`
            : `<div class="empty small">${icon("clock")}<strong>Chưa có thay đổi nào</strong></div>`;
        } catch (err) { m.querySelector(".modal-body").innerHTML = `<div class="empty small">${icon("alert")}${esc(err.message)}</div>`; }
      }

      // ---------------------------------------------------------------- Nhập từ Excel
      function openImport(defMachineId) {
        if (readOnly) return;
        const imp = { wb: null, sheets: [], rows: null, firstRowNo: 1, plan: null, sanitized: null, name: "" };
        const dmach = defMachineId ? st.data.machines.find((m) => m.machine_id === defMachineId) : null;
        const defOwner = (dmach && dmach.user_id) || Number(st.fUser) || (admin ? (st.data.users.find((u) => u.username.toLowerCase() === "sondang") || st.data.users[0] || {}).id : 0) || 0;
        const m = showModal("cv-imp", {
          title: "Nhập cấu hình kênh từ Excel", sub: "Dùng chính file Sheet cũ (tab ⚙config). Tài khoản và mật khẩu proxy bị cắt ngay trên máy bạn, không gửi lên.", iconName: "upload",
          body: `<div class="cv-drop" id="im-drop" tabindex="0" role="button" aria-label="Chọn file Excel">${icon("upload")}<div><strong>Chọn file .xlsx</strong><span>hoặc kéo thả vào đây</span></div><input type="file" id="im-file" accept=".xlsx,.xls,.csv" hidden /></div>
            <div id="im-opts" class="hidden">
              <div class="form-row">
                <div class="form-group"><label for="im-sheet">Tab chứa cấu hình</label><select id="im-sheet"></select></div>
                ${admin ? `<div class="form-group"><label for="im-user">Nhập cho người dùng</label><select id="im-user">${st.data.users.map((u) => `<option value="${u.id}"${u.id === defOwner ? " selected" : ""}>${esc(u.display_name || u.username)} (@${esc(u.username)})</option>`).join("")}</select></div>` : ""}
              </div>
              <div class="form-row">
                <div class="form-group"><label for="im-mach">Gán các kênh nhập vào máy</label><select id="im-mach"></select></div>
                <div class="form-group"><label for="im-ex">Kênh đã có cùng tên</label><select id="im-ex"><option value="update">Cập nhật theo file</option><option value="skip">Giữ nguyên, bỏ qua</option></select></div>
              </div>
              <label class="cv-chk"><input type="checkbox" id="im-rm" /><span>Xóa các kênh không có trong file <span class="muted">(thay hẳn danh sách kênh)</span></span></label>
            </div>
            <div id="im-result"></div>`,
          footer: `<button type="button" class="btn btn-secondary" data-cancel>Đóng</button><button type="button" class="btn btn-secondary hidden" id="im-preview">Xem trước</button><button type="submit" class="btn btn-primary hidden" id="im-apply">Nhập</button>`,
        });
        const owner = () => (admin ? Number($id("im-user").value) : 0);
        const fillMach = () => { $id("im-mach").innerHTML = `<option value="__keep">Giữ nguyên máy hiện tại / chưa gán</option>${machineOptions(admin ? owner() : st.data.machines[0]?.user_id, dmach && (!admin || owner() === dmach.user_id) ? dmach.machine_id : "", false)}`; };
        const setResult = (h) => { $id("im-result").innerHTML = h; };
        const invalidate = () => { imp.plan = null; $id("im-apply").classList.add("hidden"); };

        function pickSheet(name) {
          const ws = imp.wb.Sheets[name];
          const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: false, blankrows: true });
          const san = S.sanitizeRows(rows); // cắt cột tài khoản (tk) và user/mật khẩu proxy ngay trên máy bạn
          imp.rows = san.ok ? san.rows : null; imp.firstRowNo = san.firstRowNo || 1; imp.sanitized = san; invalidate();
          if (!san.ok) return setResult(`<div class="cv-note err">${icon("alert")}<span>Tab “${esc(name)}” không có cột “Tên kênh”. Chọn tab khác.</span></div>`);
          const r = S.rowsToInputs(san.rows, san.firstRowNo);
          const notes = [];
          if (san.dropped.length) notes.push(`Bỏ cột chứa tài khoản: ${san.dropped.map(esc).join(", ")}`);
          if (san.proxyStripped) notes.push(`Tìm thấy user/mật khẩu proxy ở ${san.proxyStripped} dòng: đã bỏ, web chỉ lưu địa chỉ proxy`);
          if (san.proxyUnreadable) notes.push(`${san.proxyUnreadable} proxy không đọc được nên để trống`);
          const ign = r.header.ignored.filter((x) => x.kind !== "secret");
          setResult(`<div class="cv-found"><strong>${r.items.length} kênh</strong> trong tab “${esc(name)}” · nhận ${r.header.mapped.length} cột
            ${ign.length ? `<div class="cv-help">Không nhập: ${ign.map((x) => esc(x.name)).join(", ")} (${esc(S.KIND_TEXT[ign[0].kind])})</div>` : ""}
            ${r.header.unknown.length ? `<div class="cv-help">Cột lạ bị bỏ qua: ${r.header.unknown.map(esc).join(", ")}</div>` : ""}
            ${notes.map((n) => `<div class="cv-help cv-ok">${icon("check")}${n}</div>`).join("")}</div>`);
          $id("im-preview").classList.remove("hidden");
        }

        async function readFile(file) {
          if (!file) return;
          if (file.size > 25 * 1024 * 1024) return toast("File quá lớn (tối đa 25MB)", "error");
          setResult(`<div class="empty small">${icon("refresh")}Đang đọc file…</div>`);
          try {
            const X = await loadXlsx();
            imp.wb = X.read(await file.arrayBuffer(), { type: "array", cellDates: false }); imp.name = file.name;
            imp.sheets = imp.wb.SheetNames;
            const score = (n) => (/config/i.test(n) ? 2 : 0);
            const best = [...imp.sheets].sort((a, b) => score(b) - score(a))[0];
            $id("im-sheet").innerHTML = imp.sheets.map((n) => `<option value="${esc(n)}"${n === best ? " selected" : ""}>${esc(n)}</option>`).join("");
            $id("im-drop").classList.add("done"); $id("im-drop").querySelector("strong").textContent = file.name;
            $id("im-opts").classList.remove("hidden"); fillMach(); pickSheet(best);
          } catch (e) { setResult(`<div class="cv-note err">${icon("alert")}<span>Không đọc được file: ${esc(e.message)}</span></div>`); }
        }
        const drop = $id("im-drop"), fi = $id("im-file");
        drop.onclick = () => fi.click();
        drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fi.click(); } };
        fi.onchange = () => readFile(fi.files[0]);
        drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("over"); };
        drop.ondragleave = () => drop.classList.remove("over");
        drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove("over"); readFile(e.dataTransfer.files[0]); };
        $id("im-sheet").onchange = (e) => pickSheet(e.target.value);
        if (admin) $id("im-user").onchange = () => { fillMach(); invalidate(); };
        ["im-mach", "im-ex", "im-rm"].forEach((id) => ($id(id).onchange = invalidate));

        const body = (dry) => {
          const b = { rows: imp.rows, firstRowNo: imp.firstRowNo, dryRun: dry, existing: $id("im-ex").value, removeMissing: $id("im-rm").checked };
          if (admin) b.userId = owner();
          const mv = $id("im-mach").value; if (mv !== "__keep") b.machineId = mv;
          return b;
        };
        const ACT = { create: ["Tạo mới", "badge-success"], update: ["Cập nhật", "badge-brand"], unchanged: ["Không đổi", ""], skip: ["Bỏ qua", ""], error: ["Lỗi", "badge-danger"] };
        function showPlan(p, done) {
          const s = p.summary;
          const sum = [[s.create, "tạo mới"], [s.update, "cập nhật"], [s.unchanged, "không đổi"], [s.skip, "bỏ qua"], [s.error, "lỗi"], [s.remove, "xóa"]].filter(([n]) => n).map(([n, t]) => `<span class="chip">${n} ${t}</span>`).join(" ");
          const rowsH = p.items.map((i) => `<tr class="${i.action === "error" ? "cv-bad" : ""}"><td class="num muted">${i.rowNo}</td><td><strong>${esc(i.name)}</strong></td><td><span class="badge plain ${ACT[i.action][1]}">${ACT[i.action][0]}</span></td>
            <td class="cv-iss">${[...(i.errors || []).map((x) => `<div class="cv-e">${esc(x)}</div>`), ...(i.changes || []).slice(0, 6).map((c) => `<div class="cv-c">${esc(c.label)}: ${esc(c.from)} → ${esc(c.to)}</div>`), ...((i.changes || []).length > 6 ? [`<div class="cv-c">… +${i.changes.length - 6} thay đổi</div>`] : []), ...(i.warnings || []).map((x) => `<div class="cv-w">${esc(x)}</div>`)].join("")}</td></tr>`).join("");
          setResult(`<div class="cv-found ${done ? "done" : ""}"><strong>${done ? "Đã nhập xong" : "Kết quả xem trước"}</strong> ${sum}
            ${p.removals.length ? `<div class="cv-help cv-bad-t">${icon("alert")}Sẽ xóa ${p.removals.length} kênh không có trong file: ${p.removals.slice(0, 8).map((r) => esc(r.name)).join(", ")}${p.removals.length > 8 ? "…" : ""}</div>` : ""}</div>
            <div class="cv-tbl"><table><thead><tr><th>Dòng</th><th>Kênh</th><th>Hành động</th><th>Chi tiết</th></tr></thead><tbody>${rowsH}</tbody></table></div>`);
        }
        $id("im-preview").onclick = async () => {
          const b = $id("im-preview"); busyBtn(b, true, "Đang kiểm tra…");
          try {
            const p = await api("/api/channel-configs/import", { method: "POST", body: JSON.stringify(body(true)) });
            imp.plan = p; showPlan(p, false);
            const todo = p.summary.create + p.summary.update + p.summary.remove;
            const ap = $id("im-apply"); ap.classList.toggle("hidden", !todo); ap.textContent = `Nhập ${p.summary.create + p.summary.update} kênh${p.summary.remove ? ` và xóa ${p.summary.remove}` : ""}`;
          } catch (e) { setResult(`<div class="cv-note err">${icon("alert")}<span>${esc(e.message)}</span></div>`); }
          finally { busyBtn(b, false); }
        };
        m.querySelector("form").onsubmit = async (e) => {
          e.preventDefault();
          if (!imp.plan) return;
          if (imp.plan.removals.length && !(await confirmDialog({ title: "Xóa kênh không có trong file?", message: `${imp.plan.removals.length} kênh sẽ bị xóa khỏi web: ${imp.plan.removals.slice(0, 6).map((r) => r.name).join(", ")}${imp.plan.removals.length > 6 ? "…" : ""}`, confirmText: "Nhập và xóa" }))) return;
          const b = $id("im-apply"); busyBtn(b, true, "Đang nhập…");
          try {
            const p = await api("/api/channel-configs/import", { method: "POST", body: JSON.stringify(body(false)) });
            showPlan(p, true); $id("im-apply").classList.add("hidden"); $id("im-preview").classList.add("hidden");
            toast(`Đã nhập: ${p.summary.create} tạo mới, ${p.summary.update} cập nhật`);
            if (admin && owner()) st.fUser = String(owner());
            await load();
          } catch (err) { toast(err.message, "error"); } finally { busyBtn(b, false); }
        };
      }

      // ---------------------------------------------------------------- sự kiện
      async function toggle(c, btn) {
        if (readOnly) return;
        btn.disabled = true;
        try { await api(`/api/channel-configs/${c.id}`, { method: "PUT", body: JSON.stringify({ enabled: !c.enabled, version: c.version }) }); await load(); }
        catch (e) { toast(e.message, "error"); await load(); }
      }
      async function del(c) {
        if (readOnly) return;
        if (!(await confirmDialog({ title: `Xóa kênh ${c.name}?`, message: "Cấu hình kênh này sẽ bị xóa khỏi web. Không ảnh hưởng tới kênh YouTube và file trên máy.", confirmText: "Xóa kênh" }))) return;
        try { await api(`/api/channel-configs/${c.id}`, { method: "DELETE" }); toast("Đã xóa kênh"); st.sel.delete(c.id); if (st.cur && st.cur.id === c.id) { st.cur = null; st.dirty = false; st.draft = null; renderSide(); } await load(); } catch (e) { toast(e.message, "error"); }
      }
      root.addEventListener("click", async (e) => {
        // Bấm một cảnh báo trong hộp "Cần xử lý": nhảy tới đúng ô và nháy sáng
        const fx = e.target.closest("[data-fix]");
        if (fx) {
          const el = $id("cvf-" + fx.dataset.fix);
          if (el) { el.scrollIntoView({ block: "center", behavior: "smooth" }); el.focus({ preventScroll: true }); el.classList.add("cv-flash"); setTimeout(() => el.classList.remove("cv-flash"), 1600); }
          return;
        }
        const gw = e.target.closest(".cv-gwarn");
        if (gw) {
          hideTip();
          const k = (gw.dataset.tip || "").slice(2);
          const first = visibleRows().find((c) => (c.machineId || "__none") === k && c.warnings.length);
          if (first) selectChannel(first.id);
          return;
        }
        // Công tắc bật/tắt ngay trong danh sách
        const sw = e.target.closest('[data-act="toggle"]');
        if (sw) { const c = byId(Number(sw.dataset.id)); if (c) toggle(c, sw); return; }
        // Nút trong khung chi tiết
        const p = e.target.closest("[data-p]");
        if (p && p.dataset.p === "px-expiry") {
          const c = curChannel(); if (!c) return;
          p.disabled = true;
          try { await api(`/api/channel-configs/${c.id}/proxy-expiry`, { method: "POST" }); toast("Đang hỏi các nhà cung cấp proxy…"); await load(); pollExpiry(c.id); }
          catch (err) { toast(err.message, "error"); p.disabled = false; }
          return;
        }
        if (p) {
          const act = p.dataset.p, c = curChannel();
          if (act === "close") return closeSide();
          if (act === "clone" && c) return openClone(c);
          if (act === "del" && c) return del(c);
          return;
        }
        const pt = e.target.closest("[data-ptab]");
        if (pt && st.cur && st.cur.id !== "new") { st.cur.tab = pt.dataset.ptab; renderTabs(); renderBody(); return; }
        const tg = e.target.closest(".cv-gtoggle");
        if (tg) { const k = tg.dataset.g; st.collapsed.has(k) ? st.collapsed.delete(k) : st.collapsed.add(k); saveCollapsed(); return renderList(); }
        const ga = e.target.closest("[data-gact]");
        if (ga) { if (ga.dataset.gact === "add") return openNew(ga.dataset.m); if (ga.dataset.gact === "import") return openImport(ga.dataset.m); }
        const bk = e.target.closest("[data-bulk]");
        if (bk) {
          const a = bk.dataset.bulk;
          if (a === "on") return bulkQuick(true);
          if (a === "off") return bulkQuick(false);
          if (a === "move") return openMove();
          if (a === "clear") { st.sel.clear(); return renderList(); }
          if (a === "del") {
            const rows = [...st.sel].map(byId).filter(Boolean);
            if (!(await confirmDialog({ title: `Xóa ${rows.length} kênh?`, message: rows.slice(0, 8).map((r) => esc(r.name)).join(", ") + (rows.length > 8 ? "…" : ""), confirmText: "Xóa" }))) return;
            try {
              const r = await api("/api/channel-configs/bulk-delete", { method: "POST", body: JSON.stringify({ ids: [...st.sel] }) });
              toast(`Đã xóa ${r.deleted} kênh`); st.sel.clear(); await load();
            } catch (err) { toast(err.message, "error"); }
          }
          return;
        }
        // Bấm vào dòng kênh -> mở thông tin ở khung bên cạnh
        const row = e.target.closest("tr[data-id]");
        if (row && !e.target.closest("a, input, button, label, select")) return selectChannel(Number(row.dataset.id));
      });
      root.addEventListener("keydown", (e) => {
        if ((e.key === "Enter" || e.key === " ") && e.target.matches(".cv-warn, .cv-gwarn")) { e.preventDefault(); e.stopPropagation(); e.target.click(); return; }
        if (e.key === "Escape" && tipFor) { hideTip(); return; }
        if ((e.key === "Enter" || e.key === " ") && e.target.matches("tr.cv-row")) { e.preventDefault(); selectChannel(Number(e.target.dataset.id)); }
      });
      // Esc đóng khung chi tiết (chỉ khi không có hộp thoại nào đang mở; chạy ở pha bắt để thấy trạng thái TRƯỚC khi Esc đóng hộp thoại)
      document.addEventListener("keydown", (e) => {
        if (e.key !== "Escape" || !st.cur || root.offsetParent === null) return;
        if (document.querySelector(".modal.active")) return;
        closeSide();
      }, true);
      root.addEventListener("change", (e) => {
        const t = e.target;
        if (t.classList.contains("cv-sel")) { const id = Number(t.dataset.id); t.checked ? st.sel.add(id) : st.sel.delete(id); return renderList(); }
        if (t.classList.contains("cv-gsel")) { visibleRows().filter((c) => (c.machineId || "") === t.dataset.g).forEach((c) => (t.checked ? st.sel.add(c.id) : st.sel.delete(c.id))); return renderList(); }
        if (t.id === "cv-user") { st.fUser = t.value; fillFilters(); return renderList(); }
        if (t.id === "cv-mode") { st.fMode = t.value; return renderList(); }
        if (t.id === "cv-state") { st.fState = t.value; return renderList(); }
      });
      $q.addEventListener("input", () => { st.q = $q.value; renderList(); });
      // Hai nút này không có ở chế độ chỉ xem
      const addBtn = $id("cv-add"), impBtn = $id("cv-import");
      if (addBtn) addBtn.onclick = () => { if (admin && !st.data.users.length) return toast("Chưa có người dùng nào", "error"); openNew(); };
      if (impBtn) impBtn.onclick = () => openImport();
      $id("cv-history").onclick = openHistory;

      // ---- Cập nhật theo thời gian thực: server chỉ báo "có thay đổi", trang tự nạp lại qua API như bình thường.
      // Tab đang ẩn thì chỉ đánh dấu, nạp khi quay lại (khỏi tốn tài nguyên cho tab không ai nhìn).
      // WebSocket đứt thì tự nối lại; thêm một lượt hỏi lại chậm làm lưới an toàn phòng tín hiệu bị mất.
      let rtStale = false, rtTimer = null, rtWs = null, rtTry = 0, rtDead = false, rtBusy = false;
      const rtReload = () => {
        if (document.hidden || root.offsetParent === null) { rtStale = true; return; }
        rtStale = false; clearTimeout(rtTimer);
        rtTimer = setTimeout(async () => { if (rtBusy) { rtStale = true; return; } rtBusy = true; try { await load(); } finally { rtBusy = false; if (rtStale && !document.hidden) rtReload(); } }, 300); // gộp tín hiệu sát nhau; đang nạp dở thì nạp lại sau
      };
      function rtConnect() {
        if (rtDead || !window.WebSocket || !Auth.token()) return;
        try { rtWs = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/web`); } catch { return; }
        rtWs.onopen = () => rtWs.send(JSON.stringify({ type: "auth", token: Auth.token() })); // JWT đi trong tin nhắn, không nằm trên URL
        rtWs.onmessage = (e) => {
          let m; try { m = JSON.parse(e.data); } catch { return; }
          if (m.type === "hello") { rtTry = 0; if (rtStale) rtReload(); }
          else if (m.type === "channels-changed") rtReload();
        };
        rtWs.onclose = (e) => {
          rtWs = null;
          if (rtDead || e.code === 4003) return; // token không hợp lệ: không thử lại (trang sẽ tự về đăng nhập khi gọi API)
          rtTry = Math.min(rtTry + 1, 6);
          setTimeout(rtConnect, Math.min(60000, 1000 * 2 ** rtTry) + Math.random() * 1000);
        };
      }
      document.addEventListener("visibilitychange", () => { if (!document.hidden && rtStale) rtReload(); });
      setInterval(() => { if (!document.hidden && root.offsetParent !== null) load(); }, 120000);
      rtConnect();

      load();
      return { reload: () => load(), destroy() { rtDead = true; clearTimeout(rtTimer); try { rtWs?.close(); } catch { /* ignore */ } } };
    },
  };
})();
