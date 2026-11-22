/* Tab "Nhà cung cấp proxy": nhập API key, xem trạng thái đồng bộ, xem kho proxy và hạn dùng.
   API key chỉ được gửi lên một lần khi nhập; server không bao giờ trả lại (chỉ 4 ký tự cuối). */
(function () {
  const POLL_FAST_MS = 2000;
  const POLL_SLOW_MS = 30000;
  const STATUS = {
    ok: { label: "Hoạt động", cls: "ok" },
    partial: { label: "Một phần", cls: "warn" },
    syncing: { label: "Đang đồng bộ", cls: "" },
    error: { label: "Lỗi", cls: "err" },
  };

  function expiry(iso) {
    if (!iso) return { text: "Không rõ", cls: "", days: null };
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return { text: "Không rõ", cls: "", days: null };
    const d = new Date(t);
    const label = d.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric" });
    const days = Math.ceil((t - Date.now()) / 86400000);
    if (t < Date.now()) return { text: `${label} · đã hết`, cls: "err", days };
    if (days <= 3) return { text: `${label} · còn ${days} ngày`, cls: "warn", days };
    return { text: `${label} · còn ${days} ngày`, cls: "ok", days };
  }

  window.ProvidersView = {
    // base: địa chỉ gốc API ("/api/providers" = của chính mình; "/api/admin/providers" = dùng chung). mayManage: được thêm/sửa/xóa hay chỉ xem.
    // Trang có thể mount hai bản cùng lúc (riêng + chung) nên mọi phần tử của hộp thoại mang hậu tố theo bản.
    mount(root, { can, base = "/api/admin/providers", mayManage = null, shared = true } = {}) {
      const sfx = base.replace(/[^a-z]/gi, "");
      const st = { kinds: [], providers: [], open: null, proxies: {}, filter: "all", loading: false, timer: null, err: null };

      root.innerHTML = `<div id="pv-body"></div>`;
      const $b = root.querySelector("#pv-body");
      const canManage = () => (typeof mayManage === "function" ? !!mayManage() : !!can?.("providers:manage"));

      // ----- modal thêm / sửa key (tạo một lần) -----
      function ensureModal() {
        if (document.getElementById("pv-modal-" + sfx)) return;
        document.body.insertAdjacentHTML("beforeend", `
          <div class="modal" id="pv-modal-${sfx}"><div class="modal-content" role="dialog" aria-modal="true" aria-labelledby="pv-title-${sfx}">
            <div class="modal-header"><div class="modal-icon">${icon("globe")}</div>
              <div class="modal-titles"><h3 id="pv-title-${sfx}">Thêm nhà cung cấp</h3><p id="pv-sub-${sfx}">Nhập API key để tự lấy ngày hết hạn proxy</p></div>
              <button type="button" class="modal-close" id="pv-x-${sfx}" aria-label="Đóng">${icon("x")}</button></div>
            <form id="pv-form-${sfx}" autocomplete="off"><div class="modal-body">
              <input type="hidden" id="pv-id-${sfx}" />
              <div class="form-group" id="pv-kind-wrap-${sfx}"><label for="pv-kind-${sfx}">Nhà cung cấp</label><select id="pv-kind-${sfx}"></select></div>
              <div class="form-group"><label for="pv-name-${sfx}">Tên gọi <span class="hint">(để phân biệt, tùy chọn)</span></label><input type="text" id="pv-name-${sfx}" maxlength="60" placeholder="vd: proxy.vn - tài khoản chính" /></div>
              <div class="form-group"><label for="pv-key-${sfx}" id="pv-key-label-${sfx}">API key</label><input type="password" id="pv-key-${sfx}" autocomplete="new-password" spellcheck="false" placeholder="Dán key từ trang quản lý của nhà cung cấp" />
                <small class="hint-line" id="pv-key-hint-${sfx}"></small></div>
              <div class="notice">${icon("shield")}<div>Key được mã hóa trước khi lưu và <strong>không bao giờ hiển thị lại</strong>. Chỉ dùng để đọc danh sách và ngày hết hạn proxy, hệ thống không mua, đổi hay gia hạn gì.</div></div>
            </div><div class="modal-footer">
              <button type="button" class="btn btn-secondary" id="pv-cancel-${sfx}">Hủy</button>
              <button type="submit" class="btn btn-primary" id="pv-save-${sfx}">Lưu và đồng bộ</button></div></form>
          </div></div>`);
        const g = (id) => document.getElementById(id);
        g("pv-x-" + sfx).onclick = g("pv-cancel-" + sfx).onclick = () => closeModal("pv-modal-" + sfx);
        g("pv-form-" + sfx).addEventListener("submit", async (e) => {
          e.preventDefault();
          const id = g("pv-id-" + sfx).value, key = g("pv-key-" + sfx).value.trim();
          if (!id && !key) return toast("Vui lòng nhập API key", "error");
          if (key && (key.length < 8 || /\s/.test(key))) return toast("Key không hợp lệ (quá ngắn hoặc có khoảng trắng)", "error");
          const btn = g("pv-save-" + sfx); btn.disabled = true;
          try {
            const body = { name: g("pv-name-" + sfx).value.trim() };
            if (key) body.apiKey = key;
            if (!id) body.kind = g("pv-kind-" + sfx).value;
            await api(id ? `${base}/${encodeURIComponent(id)}` : base, { method: id ? "PUT" : "POST", body: JSON.stringify(body) });
            g("pv-key-" + sfx).value = ""; // không để key nằm lại trong DOM
            closeModal("pv-modal-" + sfx);
            toast(key ? "Đã lưu, đang đồng bộ..." : "Đã cập nhật");
            await load(); schedule();
          } catch (err) { toast(err.message, "error"); }
          finally { btn.disabled = false; }
        });
      }
      function openModal2(p) {
        ensureModal();
        const g = (id) => document.getElementById(id);
        g("pv-form-" + sfx).reset();
        g("pv-id-" + sfx).value = p?.id || "";
        g("pv-title-" + sfx).textContent = p ? "Sửa nhà cung cấp" : "Thêm nhà cung cấp";
        g("pv-kind-" + sfx).innerHTML = st.kinds.map((k) => `<option value="${esc(k.kind)}">${esc(k.label)}</option>`).join("");
        g("pv-kind-wrap-" + sfx).classList.toggle("hidden", !!p);
        g("pv-name-" + sfx).value = p?.name || "";
        g("pv-key-label-" + sfx).textContent = p ? "API key mới" : "API key";
        g("pv-key-hint-" + sfx).textContent = p ? `Để trống nếu giữ nguyên key hiện tại (đang dùng key kết thúc …${p.key_hint}).` : "";
        g("pv-save-" + sfx).textContent = p ? "Lưu" : "Lưu và đồng bộ";
        openModal("pv-modal-" + sfx);
      }

      // ----- vẽ -----
      function providerCard(p) {
        const s = STATUS[p.status] || { label: p.status || "Chưa rõ", cls: "" };
        const open = st.open === p.id;
        const spin = p.status === "syncing" ? '<span class="spinner sm"></span>' : "";
        return `<div class="card prov ${open ? "open" : ""}" data-prov="${p.id}">
          <div class="prov-top" data-act="toggle" data-id="${p.id}" role="button" tabindex="0" aria-expanded="${open}">
            <div class="stat-icon ${p.enabled ? "orange" : ""}" style="width:40px;height:40px">${icon("globe")}</div>
            <div class="grow"><div class="prov-name">${esc(p.name)} ${p.enabled ? "" : '<span class="chip">Đã tắt</span>'}</div>
              <div class="prov-meta">${esc(p.kind_label)} · key …${esc(p.key_hint)} · ${p.last_sync_at ? "đồng bộ " + esc(timeAgo(p.last_sync_at)) : "chưa đồng bộ"}</div></div>
            <div class="prov-count"><b class="num">${p.proxies_total}</b><span>proxy</span></div>
            <div class="prov-count"><b class="num">${p.proxies_used}</b><span>đang dùng</span></div>
            <span class="chip ${s.cls}">${spin}${esc(s.label)}</span>
            ${icon("chevronRight", "chev")}
          </div>
          ${p.message && p.status !== "ok" ? `<div class="prov-msg ${s.cls}">${esc(p.message)}</div>` : ""}
          ${open ? providerDetail(p) : ""}</div>`;
      }

      function providerDetail(p) {
        const list = st.proxies[p.id];
        const actions = canManage() ? `<div class="prov-actions">
            <button class="btn btn-secondary btn-sm" data-act="sync" data-id="${p.id}" ${p.status === "syncing" ? "disabled" : ""}>${icon("refresh")}Đồng bộ ngay</button>
            <button class="btn btn-secondary btn-sm" data-act="edit" data-id="${p.id}">${icon("edit")}Sửa / đổi key</button>
            <button class="btn btn-secondary btn-sm" data-act="toggle-enabled" data-id="${p.id}">${p.enabled ? "Tạm tắt" : "Bật lại"}</button>
            <button class="btn btn-danger btn-sm" data-act="delete" data-id="${p.id}">${icon("trash")}Xóa</button></div>` : "";
        if (!list) return `${actions}<div class="empty small"><span class="spinner"></span></div>`;
        const f = st.filter;
        const shown = list.filter((x) => f === "all" || (f === "used" && x.in_use) || (f === "free" && !x.in_use) || (f === "soon" && expiry(x.expires_at).days !== null && expiry(x.expires_at).days <= 7));
        const cnt = { all: list.length, used: list.filter((x) => x.in_use).length, free: list.filter((x) => !x.in_use).length, soon: list.filter((x) => expiry(x.expires_at).days !== null && expiry(x.expires_at).days <= 7).length };
        const tabs = [["all", "Tất cả"], ["soon", "Sắp hết hạn (≤7 ngày)"], ["used", "Đang dùng"], ["free", "Chưa dùng"]].map(([k, l]) => `<button data-act="pf" data-f="${k}" class="${f === k ? "active" : ""}">${l}<span class="n">${cnt[k]}</span></button>`).join("");
        return `${actions}<div class="seg" style="margin:0 var(--space-lg) var(--space-md)">${tabs}</div>
          ${shown.length ? `<div class="table-wrap"><table><thead><tr><th>Proxy</th><th>Loại</th><th>Hạn dùng</th><th>Đang dùng ở</th></tr></thead><tbody>${shown.map((x) => {
            const e = expiry(x.expires_at);
            return `<tr style="${x.in_use ? "" : "opacity:.7"}"><td><div class="mono" style="font-size:12px">${esc(x.ip)}:${esc(x.port)}</div>${x.user ? `<div class="stat-sub">user: ${esc(x.user)}</div>` : ""}</td>
              <td>${esc(x.loai || "—")}${x.type ? `<div class="stat-sub">${esc(x.type)}</div>` : ""}</td>
              <td><span class="chip ${e.cls}">${esc(e.text)}</span></td>
              <td>${x.in_use ? (x.channels.length ? x.channels.map((c) => `<span class="chip">${esc(c)}</span>`).join(" ") : "—") + `<div class="stat-sub">${esc(x.machines.join(", "))}</div>` : '<span class="chip ok">Rảnh · có thể dùng thay thế</span>'}</td></tr>`;
          }).join("")}</tbody></table></div>` : `<div class="empty small">${icon("globe")}<strong>Không có proxy nào ở nhóm này</strong></div>`}`;
      }

      function render() {
        if (st.err && !st.providers.length) { $b.innerHTML = `<div class="card"><div class="empty">${icon("alert")}<strong>Không tải được</strong>${esc(st.err)}</div></div>`; return; }
        const head = `<div class="notice">${icon("info")}<div>${shared
          ? "Nhà cung cấp <strong>dùng chung</strong>: chỉ dùng làm dự phòng cho tài khoản không tự kết nối nhà cung cấp riêng. "
          : "Nối API tài khoản nhà cung cấp <strong>của bạn</strong> để <strong>ngày hết hạn proxy tự cập nhật</strong>. Chỉ proxy của bạn được ghép với kho này; người khác không thấy. "}Hệ thống ghép proxy theo <code>ip:port</code> với proxy mà các máy đang dùng, rồi cảnh báo trước khi hết hạn. Đồng bộ mỗi 30 phút.</div></div>`;
        if (!st.providers.length) {
          $b.innerHTML = head + `<div class="card"><div class="empty">${icon("globe")}<strong>Chưa kết nối nhà cung cấp nào</strong>Thêm API key của nhà cung cấp proxy để bắt đầu.${canManage() ? `<div style="margin-top:14px"><button class="btn btn-primary" data-act="add">${icon("plus")}Thêm nhà cung cấp</button></div>` : ""}</div></div>`;
          return;
        }
        $b.innerHTML = head + `<div class="prov-list">${st.providers.map(providerCard).join("")}</div>`;
      }

      // ----- dữ liệu -----
      async function load() {
        if (st.loading) return;
        st.loading = true;
        try {
          const d = await api(base);
          st.kinds = d.kinds; st.providers = d.providers; st.err = null;
          if (st.open && !st.providers.some((p) => p.id === st.open)) st.open = null;
          if (st.open) await loadProxies(st.open);
          render();
        } catch (e) { st.err = e.message; render(); }
        finally { st.loading = false; }
      }
      async function loadProxies(id) {
        try { st.proxies[id] = await api(`${base}/${id}/proxies`); } catch { st.proxies[id] = st.proxies[id] || []; }
      }
      // Đang có nhà cung cấp đồng bộ thì hỏi dồn dập hơn cho tới khi xong
      function schedule() {
        clearTimeout(st.timer);
        const busy = st.providers.some((p) => p.status === "syncing");
        st.timer = setTimeout(async () => {
          if (!document.hidden && root.offsetParent !== null) await load();
          schedule();
        }, busy ? POLL_FAST_MS : POLL_SLOW_MS);
      }

      root.addEventListener("click", async (e) => {
        const b = e.target.closest("[data-act]");
        if (!b) return;
        const act = b.dataset.act, id = Number(b.dataset.id);
        const p = st.providers.find((x) => x.id === id);
        try {
          if (act === "add") return openModal2(null);
          if (act === "toggle") { st.open = st.open === id ? null : id; st.filter = "all"; render(); if (st.open && !st.proxies[id]) { await loadProxies(id); render(); } return; }
          if (act === "pf") { st.filter = b.dataset.f; return render(); }
          if (act === "edit") return openModal2(p);
          if (act === "sync") { await api(`${base}/${id}/sync`, { method: "POST" }); toast("Đang đồng bộ..."); await load(); return schedule(); }
          if (act === "toggle-enabled") { await api(`${base}/${id}`, { method: "PUT", body: JSON.stringify({ enabled: !p.enabled }) }); toast(p.enabled ? "Đã tạm tắt" : "Đã bật lại"); return load(); }
          if (act === "delete") {
            if (!(await confirmDialog({ title: "Xóa nhà cung cấp?", message: `Key và kho proxy của <strong>${esc(p.name)}</strong> sẽ bị xóa. Ngày hết hạn đã lấy từ nhà cung cấp này sẽ bị gỡ khỏi các proxy.`, confirmText: "Xóa", iconName: "trash" }))) return;
            await api(`${base}/${id}`, { method: "DELETE" });
            delete st.proxies[id]; if (st.open === id) st.open = null;
            toast("Đã xóa nhà cung cấp"); return load();
          }
        } catch (err) { toast(err.message, "error"); }
      });
      root.addEventListener("keydown", (e) => {
        if ((e.key === "Enter" || e.key === " ") && e.target.matches(".prov-top")) { e.preventDefault(); e.target.click(); }
      });

      load().then(schedule);
      return { reload: load, add: () => canManage() && openModal2(null), destroy: () => clearTimeout(st.timer) };
    },
  };
})();
