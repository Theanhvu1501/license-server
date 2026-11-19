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
    mount(root, { admin = false } = {}) {
      const st = { data: { channels: [], machines: [], users: [], limits: {} }, q: "", fUser: "", fMachine: "", fMode: "", fState: "", sel: new Set(), loaded: false, busy: false, draft: null };
      const byId = (id) => st.data.channels.find((c) => c.id === id);
      const machineName = (m) => (m ? m.hostname || m.note || m.machine_id : "");

      root.innerHTML = `
        <div class="toolbar cv-toolbar">
          <div class="search"><input type="text" id="cv-q" placeholder="Tìm tên kênh, GPM, link kênh…" aria-label="Tìm kênh" autocomplete="off" /></div>
          ${admin ? `<select id="cv-user" aria-label="Người dùng"></select>` : ""}
          <select id="cv-machine" aria-label="Máy"></select>
          <select id="cv-mode" aria-label="Kiểu render"><option value="">Mọi kiểu render</option>${S.MODES.map((m) => `<option value="${m.id}">${esc(m.label)}</option>`).join("")}</select>
          <select id="cv-state" aria-label="Trạng thái"><option value="">Mọi trạng thái</option><option value="on">Đang bật</option><option value="off">Đang tắt</option><option value="warn">Có cảnh báo</option></select>
        </div>
        <div class="cv-actions">
          <button type="button" class="btn btn-primary" id="cv-add">${icon("plus")}Thêm kênh</button>
          <button type="button" class="btn btn-secondary" id="cv-import">${icon("upload")}Nhập từ Excel</button>
          <button type="button" class="btn btn-secondary" id="cv-history">${icon("clock")}Lịch sử thay đổi</button>
          <span class="cv-count muted" id="cv-count"></span>
        </div>
        <div id="cv-bulk" class="cv-bulk hidden" role="region" aria-label="Thao tác hàng loạt"></div>
        <div class="card table-wrap"><table class="cv-table">
          <thead><tr><th class="cv-c-sel"><input type="checkbox" id="cv-all" aria-label="Chọn tất cả kênh đang hiện" /></th><th>Kênh</th><th>Bật</th><th class="hide-sm">Upload</th><th>Kiểu render</th><th>Video/ngày</th><th class="hide-sm">Giờ đăng</th><th class="hide-sm">Máy</th><th></th></tr></thead>
          <tbody id="cv-body"></tbody></table></div>
        <div id="cv-modals"></div>`;
      const $q = $id("cv-q");

      // ---- lọc
      function visibleRows() {
        const q = st.q.trim().toLowerCase();
        return st.data.channels.filter((c) =>
          (!st.fUser || String(c.userId) === st.fUser) &&
          (!st.fMachine || (st.fMachine === "none" ? !c.machineId : c.machineId === st.fMachine)) &&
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
        const ms = st.data.machines.filter((m) => !st.fUser || String(m.user_id) === st.fUser);
        const curM = st.fMachine;
        $id("cv-machine").innerHTML = `<option value="">Mọi máy</option><option value="none">Chưa gán máy</option>${ms.map((m) => `<option value="${esc(m.machine_id)}">${esc(machineName(m))}</option>`).join("")}`;
        $id("cv-machine").value = curM === "none" || ms.some((m) => m.machine_id === curM) ? curM : (st.fMachine = "");
      }

      const modeChip = (m) => `<span class="chip">${esc(MODE_LABEL[m] || m)}</span>`;
      function rowHtml(c) {
        const w = c.warnings;
        const mach = st.data.machines.find((m) => m.machine_id === c.machineId);
        return `<tr data-id="${c.id}" class="${st.sel.has(c.id) ? "cv-selected" : ""}">
          <td class="cv-c-sel"><input type="checkbox" class="cv-sel" data-id="${c.id}" aria-label="Chọn ${esc(c.name)}"${st.sel.has(c.id) ? " checked" : ""} /></td>
          <td><div class="cv-name"><strong>${esc(c.name)}</strong>${w.length ? `<span class="cv-warn" title="${esc(w.map((x) => x.message).join("\n"))}">${icon("alert")}${w.length}</span>` : ""}</div>
            <div class="cv-sub">${admin ? `@${esc(c.ownerUsername)}` : ""}${admin && c.channelUrl ? " · " : ""}${c.channelUrl ? `<a href="${esc(c.channelUrl)}" target="_blank" rel="noopener noreferrer">link kênh</a>` : ""}</div></td>
          <td><button type="button" class="cv-switch" role="switch" aria-checked="${c.enabled}" aria-label="Bật kênh ${esc(c.name)}" data-act="toggle" data-id="${c.id}"><i></i></button></td>
          <td class="hide-sm">${c.uploadEnabled ? '<span class="badge badge-success plain">Tự upload</span>' : '<span class="badge plain">Chỉ render</span>'}</td>
          <td>${modeChip(c.renderMode)}</td>
          <td class="num">${c.videosPerDay}</td>
          <td class="hide-sm cv-times" title="${esc(c.postTimes)}">${c.postTimes ? esc(c.postTimes) : '<span class="muted">—</span>'}</td>
          <td class="hide-sm">${mach ? esc(machineName(mach)) : '<span class="badge plain badge-warning">Chưa gán</span>'}</td>
          <td class="actions">
            <button type="button" class="btn-icon warn" data-act="edit" data-id="${c.id}" title="Sửa" aria-label="Sửa ${esc(c.name)}">${icon("edit")}</button>
            <button type="button" class="btn-icon ok" data-act="clone" data-id="${c.id}" title="Nhân bản" aria-label="Nhân bản ${esc(c.name)}">${icon("copy")}</button>
            <button type="button" class="btn-icon danger" data-act="del" data-id="${c.id}" title="Xóa" aria-label="Xóa ${esc(c.name)}">${icon("trash")}</button>
          </td></tr>`;
      }
      function renderList() {
        const rows = visibleRows();
        st.sel = new Set([...st.sel].filter((id) => byId(id)));
        $id("cv-body").innerHTML = rows.length ? rows.map(rowHtml).join("")
          : `<tr><td colspan="9"><div class="empty">${icon("film")}<strong>${st.data.channels.length ? "Không có kênh phù hợp" : "Chưa có kênh nào"}</strong>${st.data.channels.length ? "Thử đổi từ khóa hoặc bộ lọc." : "Bấm “Nhập từ Excel” để đưa file cấu hình cũ lên, hoặc “Thêm kênh”."}</div></td></tr>`;
        const total = st.data.channels.length;
        $id("cv-count").textContent = total ? `${rows.length}/${total} kênh · ${st.data.channels.filter((c) => c.enabled).length} đang bật` : "";
        const all = $id("cv-all"), n = rows.filter((c) => st.sel.has(c.id)).length;
        all.checked = rows.length > 0 && n === rows.length; all.indeterminate = n > 0 && n < rows.length;
        renderBulk();
      }
      function renderBulk() {
        const n = st.sel.size, el = $id("cv-bulk");
        el.classList.toggle("hidden", !n);
        if (!n) return;
        el.innerHTML = `<strong>${n} kênh đã chọn</strong>
          <button type="button" class="btn btn-secondary btn-sm" data-bulk="on">Bật</button>
          <button type="button" class="btn btn-secondary btn-sm" data-bulk="off">Tắt</button>
          <button type="button" class="btn btn-secondary btn-sm" data-bulk="set">${icon("settings")}Đặt thông số chung…</button>
          <button type="button" class="btn btn-secondary btn-sm" data-bulk="move">Chuyển máy…</button>
          <button type="button" class="btn btn-danger btn-sm" data-bulk="del">${icon("trash")}Xóa</button>
          <button type="button" class="btn btn-secondary btn-sm" data-bulk="clear">Bỏ chọn</button>`;
      }

      async function load(showToast) {
        try {
          const d = await api("/api/channel-configs");
          st.data = { channels: d.channels, machines: d.machines, users: d.users || [], limits: d.limits || {} };
          st.loaded = true; fillFilters(); renderList();
          if (showToast) toast("Đã làm mới");
        } catch (e) { toast(e.message, "error"); if (!st.loaded) $id("cv-body").innerHTML = `<tr><td colspan="9"><div class="empty">${icon("alert")}<strong>Không tải được</strong>${esc(e.message)}</div></td></tr>`; }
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

      // ---------------------------------------------------------------- Thêm / sửa
      function openEdit(c) {
        const isNew = !c;
        const rec = c || { ...S.defaultRecord(), userId: Number(st.fUser) || (admin ? (st.data.users[0]?.id || 0) : 0), machineId: st.fMachine && st.fMachine !== "none" ? st.fMachine : null, params: {} };
        st.draft = { rec, id: c?.id || null, version: c?.version, raw: rawOf(rec), machineId: rec.machineId || "", userId: rec.userId };
        renderEdit(isNew);
      }
      function formBody(isNew) {
        const d = st.draft, raw = d.raw, mode = raw.renderMode || "topTransparent";
        const core = (k) => S.fieldByKey(k);
        const modeFs = S.modeFields(mode).filter((f) => f.section === "mode");
        const modeInfo = S.MODES.find((m) => m.id === mode);
        return `
          ${isNew && admin ? `<div class="form-group"><label for="cv-owner">Người dùng sở hữu kênh</label><select id="cv-owner">${st.data.users.map((u) => `<option value="${u.id}"${u.id === d.userId ? " selected" : ""}>${esc(u.display_name || u.username)} (@${esc(u.username)})</option>`).join("")}</select></div>` : ""}
          <div class="form-row">
            ${fieldBox(core("name"), raw.name, "cvf-", false)}
            <div class="form-group"><label for="cv-mach">Máy chạy kênh này</label><select id="cv-mach">${machineOptions(d.userId, d.machineId)}</select><div class="cv-help">App trên máy này sẽ lấy cấu hình của kênh.</div></div>
          </div>
          <div class="form-row">
            ${fieldBox(core("enabled"), raw.enabled, "cvf-", false)}
            ${fieldBox(core("uploadEnabled"), raw.uploadEnabled, "cvf-", false)}
          </div>
          <div class="form-row">
            ${fieldBox(core("videosPerDay"), raw.videosPerDay, "cvf-", false)}
            ${fieldBox(core("videoSource"), raw.videoSource, "cvf-", false)}
          </div>
          <div class="form-row">
            ${fieldBox(core("sourceHandle"), raw.sourceHandle, "cvf-", false)}
            ${fieldBox(core("postTimes"), raw.postTimes, "cvf-", false)}
          </div>
          <div class="form-row">
            ${fieldBox(core("gpmProfileId"), raw.gpmProfileId, "cvf-", false)}
            ${fieldBox(core("monetized"), raw.monetized, "cvf-", false)}
          </div>
          ${fieldBox(core("channelUrl"), raw.channelUrl, "cvf-", false)}
          ${fieldBox(core("proxy"), raw.proxy, "cvf-", false)}
          <div class="cv-sep">Cách render</div>
          ${fieldBox(core("renderMode"), mode, "cvf-", false)}
          ${modeInfo ? `<div class="cv-help" style="margin:-8px 0 12px">${esc(modeInfo.help)}</div>` : ""}
          ${mode === "composer" ? fieldBox(core("presetName"), raw.presetName, "cvf-", false) : ""}
          ${modeFs.length ? `<div class="form-row cv-modegrid">${modeFs.map((f) => fieldBox(f, raw[f.key], "cvf-", true)).join("")}</div>` : `<div class="cv-help">Kiểu này không có thông số riêng.</div>`}
          <div class="cv-note">${icon("lock")}<span>Tài khoản Gmail, mật khẩu và user/mật khẩu proxy chỉ nhập trong app VidMaster, không lưu trên web. Đường dẫn file (ảnh khung, hiệu ứng…) là đường dẫn trên máy chạy kênh.</span></div>`;
      }
      function renderEdit(isNew) {
        const d = st.draft;
        const m = showModal("cv-edit", {
          title: isNew ? "Thêm kênh" : `Sửa kênh ${d.rec.name}`, sub: isNew ? "Cấu hình render và lịch đăng của kênh" : (admin ? `@${d.rec.ownerUsername || ""}` : ""),
          body: formBody(isNew), footer: `<button type="button" class="btn btn-secondary" data-cancel>Hủy</button><button type="submit" class="btn btn-primary" id="cv-save">${isNew ? "Tạo kênh" : "Lưu thay đổi"}</button>`,
        });
        const form = m.querySelector("form");
        const sync = () => { d.raw = { ...d.raw, ...readControls(form) }; d.machineId = ($id("cv-mach") || {}).value || ""; };
        form.onchange = (e) => {
          if (e.target.id === "cv-owner") { sync(); d.userId = Number(e.target.value); d.machineId = ""; return renderEdit(isNew); }
          if (e.target.dataset.k === "renderMode") { sync(); renderEdit(isNew); $id("cvf-renderMode")?.focus(); }
        };
        form.onsubmit = async (e) => {
          e.preventDefault(); sync();
          const body = typed(d.raw);
          // Chỉ gửi tham số của kiểu đang chọn; tham số của kiểu khác giữ nguyên trên server
          const keep = new Set([...S.CORE_KEYS, "name", ...S.modeFields(d.raw.renderMode).map((f) => f.key)]);
          for (const k of Object.keys(body)) if (!keep.has(k)) delete body[k];
          if (d.raw.renderMode !== "composer") delete body.presetName;
          body.machineId = d.machineId || null;
          const btn = $id("cv-save"); busyBtn(btn, true, "Đang lưu…");
          try {
            if (isNew) { if (admin) body.userId = d.userId; await api("/api/channel-configs", { method: "POST", body: JSON.stringify(body) }); toast("Đã tạo kênh"); }
            else { body.version = d.version; await api(`/api/channel-configs/${d.id}`, { method: "PUT", body: JSON.stringify(body) }); toast("Đã lưu"); }
            closeModal("cv-edit"); await load();
          } catch (err) { toast(err.message, "error"); if (/vừa được sửa/.test(err.message)) { closeModal("cv-edit"); load(); } }
          finally { busyBtn(btn, false); }
        };
        setTimeout(() => $id("cvf-name")?.focus(), 60);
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

      // ---------------------------------------------------------------- Đặt thông số hàng loạt
      function openBulkSet(focusMove) {
        const ids = [...st.sel], rows = ids.map(byId).filter(Boolean);
        const owners = new Set(rows.map((r) => r.userId));
        const fields = S.FIELDS.filter((f) => !BULK_SKIP.has(f.key) && f.key !== "renderMode" || f.key === "renderMode");
        const groupHtml = (title, list) => `<div class="cv-sep">${esc(title)}</div>${list.map((f) => `<div class="cv-bulkrow"><label class="cv-chk"><input type="checkbox" data-use="${f.key}" /><span>${esc(f.label)}</span></label><div class="cv-bulkval">${control(f, "", "bk-", f.section === "mode")}</div></div>`).join("")}`;
        const core = fields.filter((f) => f.section === "core" && f.key !== "presetName");
        const modeGroups = S.MODES.map((mo) => ({ mo, list: S.modeFields(mo.id).filter((f) => f.section === "mode" && f.modes[0] === mo.id) })).filter((g) => g.list.length);
        const m = showModal("cv-bulk", {
          title: focusMove ? "Chuyển máy" : "Đặt thông số chung", sub: `Áp cho ${rows.length} kênh đã chọn. Chỉ các mục được tích mới thay đổi.`, iconName: "settings",
          body: `${owners.size === 1 ? `<div class="cv-bulkrow"><label class="cv-chk"><input type="checkbox" id="bk-usemach"${focusMove ? " checked" : ""} /><span>Máy chạy</span></label><div class="cv-bulkval"><select id="bk-mach">${machineOptions([...owners][0], "")}</select></div></div>` : `<div class="cv-help">Các kênh thuộc nhiều người dùng nên không chuyển máy chung được.</div>`}
            ${groupHtml("Thông số chung", core)}${modeGroups.map((g) => groupHtml(`Riêng kiểu “${g.mo.label}”`, g.list)).join("")}`,
          footer: `<button type="button" class="btn btn-secondary" data-cancel>Hủy</button><button type="submit" class="btn btn-primary" id="bk-go">Áp dụng cho ${rows.length} kênh</button>`,
        });
        // Tích tự động khi người dùng sửa giá trị
        m.addEventListener("input", (e) => { const k = e.target.dataset?.k; if (k) { const cb = m.querySelector(`[data-use="${k}"]`); if (cb) cb.checked = true; } if (e.target.id === "bk-mach") $id("bk-usemach").checked = true; });
        m.addEventListener("change", (e) => { const k = e.target.dataset?.k; if (k) { const cb = m.querySelector(`[data-use="${k}"]`); if (cb) cb.checked = true; } if (e.target.id === "bk-mach") $id("bk-usemach").checked = true; });
        m.querySelector("form").onsubmit = async (e) => {
          e.preventDefault();
          const set = {};
          m.querySelectorAll("[data-use]:checked").forEach((cb) => { const k = cb.dataset.use; const el = m.querySelector(`[data-k="${k}"]`); set[k] = el.value; });
          const body = { ids, set: typed(set) };
          const useMach = $id("bk-usemach")?.checked;
          if (useMach) body.machineId = $id("bk-mach").value || null;
          if (!Object.keys(set).length && !useMach) return toast("Hãy tích ít nhất một mục cần đặt", "error");
          const btn = $id("bk-go"); busyBtn(btn, true, "Đang áp dụng…");
          try {
            const r = await api("/api/channel-configs/bulk", { method: "POST", body: JSON.stringify(body) });
            closeModal("cv-bulk"); toast(r.changed ? `Đã cập nhật ${r.changed}/${r.total} kênh` : "Không có gì thay đổi"); await load();
          } catch (err) { toast(err.message, "error"); } finally { busyBtn(btn, false); }
        };
      }
      async function bulkQuick(on) {
        try {
          const r = await api("/api/channel-configs/bulk", { method: "POST", body: JSON.stringify({ ids: [...st.sel], set: { enabled: on } }) });
          toast(r.changed ? `Đã ${on ? "bật" : "tắt"} ${r.changed} kênh` : "Không có gì thay đổi"); await load();
        } catch (err) { toast(err.message, "error"); }
      }

      // ---------------------------------------------------------------- Lịch sử
      async function openHistory() {
        const m = showModal("cv-hist", { title: "Lịch sử thay đổi", sub: "Ai đã sửa gì và lúc nào (lưu 90 ngày)", iconName: "clock", body: `<div class="empty small">${icon("clock")}Đang tải…</div>`, footer: `<button type="button" class="btn btn-secondary" data-cancel>Đóng</button>` });
        try {
          const q = admin && st.fUser ? `?userId=${encodeURIComponent(st.fUser)}` : "";
          const rows = await api("/api/channel-configs/history" + q);
          const ACT = { create: "Tạo", update: "Sửa", delete: "Xóa", clone: "Nhân bản", import: "Nhập file", "bulk-update": "Sửa hàng loạt", "bulk-delete": "Xóa hàng loạt" };
          m.querySelector(".modal-body").innerHTML = rows.length ? `<div class="cv-hist">${rows.map((r) => `<div class="cv-hrow"><div class="cv-hmeta"><span class="chip">${esc(ACT[r.action] || r.action)}</span><strong>${esc(r.channel_name || "")}</strong><span class="muted">${esc(r.actor_name || "")} · ${esc(fmtDate(r.ts))}</span></div>${r.detail ? `<div class="cv-hdetail">${esc(r.detail)}</div>` : ""}</div>`).join("")}</div>`
            : `<div class="empty small">${icon("clock")}<strong>Chưa có thay đổi nào</strong></div>`;
        } catch (err) { m.querySelector(".modal-body").innerHTML = `<div class="empty small">${icon("alert")}${esc(err.message)}</div>`; }
      }

      // ---------------------------------------------------------------- Nhập từ Excel
      function openImport() {
        const imp = { wb: null, sheets: [], rows: null, firstRowNo: 1, plan: null, sanitized: null, name: "" };
        const defOwner = Number(st.fUser) || (admin ? (st.data.users.find((u) => u.username.toLowerCase() === "sondang") || st.data.users[0] || {}).id : 0) || 0;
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
        const fillMach = () => { $id("im-mach").innerHTML = `<option value="__keep">Giữ nguyên máy hiện tại / chưa gán</option>${machineOptions(admin ? owner() : st.data.machines[0]?.user_id, "", false)}`; };
        const setResult = (h) => { $id("im-result").innerHTML = h; };
        const invalidate = () => { imp.plan = null; $id("im-apply").classList.add("hidden"); };

        function pickSheet(name) {
          const ws = imp.wb.Sheets[name];
          const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: false, blankrows: true });
          const san = S.sanitizeRows(rows);
          imp.rows = san.ok ? san.rows : null; imp.firstRowNo = san.firstRowNo || 1; imp.sanitized = san; invalidate();
          if (!san.ok) return setResult(`<div class="cv-note err">${icon("alert")}<span>Tab “${esc(name)}” không có cột “Tên kênh”. Chọn tab khác.</span></div>`);
          const r = S.rowsToInputs(san.rows, san.firstRowNo);
          const notes = [];
          if (san.dropped.length) notes.push(`Bỏ cột chứa tài khoản: ${san.dropped.map(esc).join(", ")}`);
          if (san.proxyStripped) notes.push(`Đã bỏ user/mật khẩu proxy ở ${san.proxyStripped} dòng (chỉ giữ host:port)`);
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
        btn.disabled = true;
        try { await api(`/api/channel-configs/${c.id}`, { method: "PUT", body: JSON.stringify({ enabled: !c.enabled, version: c.version }) }); await load(); }
        catch (e) { toast(e.message, "error"); await load(); }
      }
      async function del(c) {
        if (!(await confirmDialog({ title: `Xóa kênh ${c.name}?`, message: "Cấu hình kênh này sẽ bị xóa khỏi web. Không ảnh hưởng tới kênh YouTube và file trên máy.", confirmText: "Xóa kênh" }))) return;
        try { await api(`/api/channel-configs/${c.id}`, { method: "DELETE" }); toast("Đã xóa kênh"); st.sel.delete(c.id); await load(); } catch (e) { toast(e.message, "error"); }
      }
      root.addEventListener("click", async (e) => {
        const b = e.target.closest("[data-act]");
        if (b) { const c = byId(Number(b.dataset.id)); if (!c) return;
          if (b.dataset.act === "edit") return openEdit(c);
          if (b.dataset.act === "clone") return openClone(c);
          if (b.dataset.act === "del") return del(c);
          if (b.dataset.act === "toggle") return toggle(c, b); }
        const bk = e.target.closest("[data-bulk]");
        if (bk) {
          const a = bk.dataset.bulk;
          if (a === "on") return bulkQuick(true);
          if (a === "off") return bulkQuick(false);
          if (a === "set") return openBulkSet(false);
          if (a === "move") return openBulkSet(true);
          if (a === "clear") { st.sel.clear(); return renderList(); }
          if (a === "del") {
            const rows = [...st.sel].map(byId).filter(Boolean);
            if (!(await confirmDialog({ title: `Xóa ${rows.length} kênh?`, message: rows.slice(0, 8).map((r) => r.name).join(", ") + (rows.length > 8 ? "…" : ""), confirmText: "Xóa" }))) return;
            try { const r = await api("/api/channel-configs/bulk-delete", { method: "POST", body: JSON.stringify({ ids: [...st.sel] }) }); toast(`Đã xóa ${r.deleted} kênh`); st.sel.clear(); await load(); } catch (err) { toast(err.message, "error"); }
          }
        }
      });
      root.addEventListener("change", (e) => {
        const t = e.target;
        if (t.classList.contains("cv-sel")) { const id = Number(t.dataset.id); t.checked ? st.sel.add(id) : st.sel.delete(id); return renderList(); }
        if (t.id === "cv-all") { visibleRows().forEach((c) => (t.checked ? st.sel.add(c.id) : st.sel.delete(c.id))); return renderList(); }
        if (t.id === "cv-user") { st.fUser = t.value; fillFilters(); return renderList(); }
        if (t.id === "cv-machine") { st.fMachine = t.value; return renderList(); }
        if (t.id === "cv-mode") { st.fMode = t.value; return renderList(); }
        if (t.id === "cv-state") { st.fState = t.value; return renderList(); }
      });
      $q.addEventListener("input", () => { st.q = $q.value; renderList(); });
      $id("cv-add").onclick = () => { if (admin && !st.data.users.length) return toast("Chưa có người dùng nào", "error"); openEdit(null); };
      $id("cv-import").onclick = openImport;
      $id("cv-history").onclick = openHistory;

      load();
      return { reload: () => load(), destroy() {} };
    },
  };
})();
