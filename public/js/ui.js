/* Helpers dùng chung cho các trang VidMaster Control */
(function () {
  const ICONS = {
    dashboard: '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    machine: '<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
    folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    ban: '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    checkCircle: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>',
    key: '<path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
    film: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18"/><path d="M3 7.5h4"/><path d="M3 12h18"/><path d="M3 16.5h4"/><path d="M17 3v18"/><path d="M17 7.5h4"/><path d="M17 16.5h4"/>',
    image: '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
    calendar: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
    activity: '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>',
    tv: '<rect width="20" height="15" x="2" y="7" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    arrowLeft: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    menu: '<line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="18" y2="18"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
    server: '<rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>',
    unlock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
  };

  window.icon = (name, cls = "") =>
    `<svg class="ico ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ""}</svg>`;

  // Chống XSS: mọi dữ liệu từ server/người dùng phải qua hàm này trước khi chèn vào innerHTML
  window.esc = (v) =>
    String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  window.fmtDate = (d, withTime = true) => {
    if (!d) return "—";
    // SQLite CURRENT_TIMESTAMP trả "YYYY-MM-DD HH:MM:SS" theo UTC, không có "Z"
    const s = /^\d{4}-\d{2}-\d{2} \d/.test(d) ? d.replace(" ", "T") + "Z" : d;
    const t = new Date(s);
    if (isNaN(t)) return d;
    return t.toLocaleString("vi-VN", withTime
      ? { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }
      : { day: "2-digit", month: "2-digit", year: "numeric" });
  };

  window.initials = (s) => (String(s || "?").trim()[0] || "?").toUpperCase();

  // "3 phút trước". Nhận cả giờ SQLite (UTC, không có "Z") lẫn ISO.
  window.timeAgo = (iso) => {
    if (!iso) return "chưa có";
    const s = /^\d{4}-\d{2}-\d{2} \d/.test(iso) ? iso.replace(" ", "T") + "Z" : iso;
    const sec = Math.round((Date.now() - Date.parse(s)) / 1000);
    if (!Number.isFinite(sec)) return "—";
    if (sec < 45) return "vừa xong";
    if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))} phút trước`;
    if (sec < 86400) return `${Math.floor(sec / 3600)} giờ trước`;
    return `${Math.floor(sec / 86400)} ngày trước`;
  };
  // 75 -> "1:15", 3700 -> "1:01:40"
  window.fmtDur = (sec) => {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
  };

  // ---------- Toast ----------
  window.toast = (message, type = "success") => {
    let box = document.querySelector(".toasts");
    if (!box) { box = document.createElement("div"); box.className = "toasts"; document.body.appendChild(box); }
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.innerHTML = icon(type === "error" ? "alert" : "checkCircle") + `<span>${esc(message)}</span>`;
    box.appendChild(el);
    setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 260); }, 3200);
  };

  // ---------- Modal ----------
  window.openModal = (id) => {
    const m = document.getElementById(id);
    m.classList.add("active");
    const first = m.querySelector("input:not([disabled]):not([type=hidden]), select");
    if (first) setTimeout(() => first.focus(), 60);
  };
  window.closeModal = (id) => document.getElementById(id).classList.remove("active");

  document.addEventListener("click", (e) => {
    if (e.target.classList?.contains("modal") && e.target.dataset.static !== "1") e.target.classList.remove("active");
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") document.querySelectorAll(".modal.active").forEach((m) => m.classList.remove("active"));
  });

  // ---------- Confirm (thay cho window.confirm) ----------
  window.confirmDialog = ({ title, message, confirmText = "Xác nhận", danger = true, iconName = "alert" }) =>
    new Promise((resolve) => {
      const wrap = document.createElement("div");
      wrap.className = "modal active";
      wrap.innerHTML = `
        <div class="modal-content confirm" role="alertdialog" aria-modal="true">
          <div class="confirm-head">
            <div class="modal-icon ${danger ? "danger" : ""}">${icon(iconName)}</div>
            <h3>${esc(title)}</h3>
          </div>
          <div class="confirm-msg">${message}</div>
          <div class="confirm-actions">
            <button class="btn btn-secondary" data-r="0">Hủy</button>
            <button class="btn ${danger ? "btn-danger" : "btn-primary"}" data-r="1">${esc(confirmText)}</button>
          </div>
        </div>`;
      const done = (v) => { wrap.remove(); document.removeEventListener("keydown", onKey); resolve(v); };
      const onKey = (e) => { if (e.key === "Escape") done(false); };
      wrap.addEventListener("click", (e) => {
        if (e.target === wrap) return done(false);
        const b = e.target.closest("[data-r]");
        if (b) done(b.dataset.r === "1");
      });
      document.addEventListener("keydown", onKey);
      document.body.appendChild(wrap);
      wrap.querySelector('[data-r="1"]').focus();
    });

  // ---------- Dialog (form động) ----------
  // read(): đọc giá trị các ô; validate(values): trả chuỗi lỗi thì giữ hộp thoại mở. Giá trị phải đọc TRƯỚC khi hộp thoại bị gỡ khỏi trang.
  // Trả về: null nếu hủy, ngược lại là giá trị read() (hoặc true nếu không có read).
  window.dialog = ({ title, body, ok = "OK", danger = false, read = null, validate = null }) =>
    new Promise((resolve) => {
      const wrap = document.createElement("div");
      wrap.className = "modal active";
      wrap.innerHTML = `
        <div class="modal-content" role="dialog" aria-modal="true" style="max-width:480px">
          <div class="modal-header">
            <div class="modal-titles"><h3>${esc(title)}</h3></div>
            <button type="button" class="modal-close" data-r="0" aria-label="Đóng">${icon("x")}</button>
          </div>
          <div class="modal-body">${body}</div>
          <div class="modal-footer">
            <button type="button" class="btn btn-secondary" data-r="0">Hủy</button>
            <button type="button" class="btn ${danger ? "btn-danger" : "btn-primary"}" data-r="1">${esc(ok)}</button>
          </div>
        </div>`;
      const done = (v) => { wrap.remove(); document.removeEventListener("keydown", onKey); resolve(v); };
      const onKey = (e) => { if (e.key === "Escape") done(null); };
      const submit = () => {
        const values = read ? read(wrap) : true;
        const err = validate ? validate(values) : "";
        if (err) { toast(err, "error"); return; }
        done(values);
      };
      wrap.addEventListener("click", (e) => {
        if (e.target === wrap) return done(null);
        const btn = e.target.closest("[data-r]");
        if (btn) btn.dataset.r === "1" ? submit() : done(null);
      });
      wrap.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("input")) { e.preventDefault(); submit(); } });
      document.addEventListener("keydown", onKey);
      document.body.appendChild(wrap);
      const first = wrap.querySelector("input:not([disabled]), select, textarea");
      if (first) first.focus();
    });

  // ---------- Auth ----------
  window.Auth = {
    token: () => localStorage.getItem("auth_token"),
    user: () => { try { return JSON.parse(localStorage.getItem("user_info") || "{}"); } catch { return {}; } },
    headers: () => ({ "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("auth_token")}` }),
    clear: () => { localStorage.removeItem("auth_token"); localStorage.removeItem("user_info"); },
    async logout() {
      try { await fetch("/api/auth/logout", { method: "POST", headers: Auth.headers() }); } catch {}
      Auth.clear();
      location.href = "/login.html";
    },
  };

  // Quyền lấy từ server mỗi lần mở trang (không tin bản lưu trong localStorage vì admin có thể đã đổi)
  const ADMIN_AREA = ["stats:read", "users:read", "machines:read", "roles:read", "monitor:read"];
  window.homeFor = (perms) => ((perms || []).some((p) => ADMIN_AREA.includes(p)) ? "/admin.html" : "/dashboard.html");
  Auth.refresh = async () => {
    const d = await api("/api/auth/me");
    const u = { ...d.user };
    localStorage.setItem("user_info", JSON.stringify(u));
    return u;
  };

  // fetch có JWT; tự về trang login khi token hết hạn
  window.api = async (url, opts = {}) => {
    const res = await fetch(url, { ...opts, headers: { ...Auth.headers(), ...(opts.headers || {}) } });
    if (res.status === 401) { Auth.clear(); location.href = "/login.html"; throw new Error("Phiên đăng nhập đã hết hạn"); }
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) throw new Error(data?.message || `Lỗi ${res.status}`);
    return data;
  };

  // Gắn icon cho phần tử có data-icon
  window.hydrateIcons = (root = document) =>
    root.querySelectorAll("[data-icon]").forEach((el) => { el.insertAdjacentHTML("afterbegin", icon(el.dataset.icon)); el.removeAttribute("data-icon"); });

  // ---------- Menu người dùng: bấm avatar ở góc phải header → Đổi mật khẩu / Đăng xuất ----------
  window.UserMenu = (() => {
    let root = null, user = {};

    const nameOf = () => user.displayName || user.username || "";

    function render() {
      const name = nameOf();
      root.innerHTML = `
        <button type="button" class="user-trigger" aria-haspopup="menu" aria-expanded="false" aria-label="Menu tài khoản">
          <span class="avatar">${esc(initials(name))}</span>
          <span class="user-trigger-name hide-sm">${esc(name)}</span>
          ${icon("chevron", "chev")}
        </button>
        <div class="user-dropdown" role="menu">
          <div class="user-dropdown-head">
            <span class="avatar lg">${esc(initials(name))}</span>
            <div class="info">
              <div class="n">${esc(name)}</div>
              <div class="u">@${esc(user.username || "")}</div>
              ${user.roleLabel || user.role ? `<span class="badge plain badge-brand">${esc(user.roleLabel || user.role)}</span>` : ""}
            </div>
          </div>
          <button type="button" role="menuitem" class="dropdown-item" data-m="pw">${icon("key")}<span>Đổi mật khẩu</span></button>
          ${(user.permissions || []).includes("telegram:use") ? `<button type="button" role="menuitem" class="dropdown-item" data-m="tg">${icon("bell")}<span>Thông báo Telegram</span></button>` : ""}
          <div class="dropdown-sep"></div>
          <button type="button" role="menuitem" class="dropdown-item danger" data-m="logout">${icon("logout")}<span>Đăng xuất</span></button>
        </div>`;
    }

    const trigger = () => root.querySelector(".user-trigger");
    const items = () => [...root.querySelectorAll(".dropdown-item")];

    function setOpen(open, focusTrigger = false) {
      root.classList.toggle("open", open);
      trigger().setAttribute("aria-expanded", String(open));
      if (open) items()[0]?.focus();
      else if (focusTrigger) trigger().focus();
    }

    async function logout() {
      if (await confirmDialog({ title: "Đăng xuất?", message: "Bạn sẽ cần đăng nhập lại để tiếp tục.", confirmText: "Đăng xuất", danger: false, iconName: "logout" })) Auth.logout();
    }

    // Modal đổi mật khẩu được tạo một lần, dùng chung cho mọi trang
    function ensurePwModal() {
      if (document.getElementById("pw-modal")) return;
      document.body.insertAdjacentHTML("beforeend", `
        <div class="modal" id="pw-modal">
          <div class="modal-content" role="dialog" aria-modal="true" aria-labelledby="pw-title">
            <div class="modal-header">
              <div class="modal-icon">${icon("key")}</div>
              <div class="modal-titles"><h3 id="pw-title">Đổi mật khẩu</h3><p>Bạn sẽ cần đăng nhập lại sau khi đổi</p></div>
              <button type="button" class="modal-close" id="pw-x" aria-label="Đóng">${icon("x")}</button>
            </div>
            <form id="pw-form">
              <div class="modal-body">
                <div class="form-group"><label for="pw-cur">Mật khẩu hiện tại</label><input type="password" id="pw-cur" autocomplete="current-password" required /></div>
                <div class="form-group"><label for="pw-new">Mật khẩu mới <span class="hint">(tối thiểu 6 ký tự)</span></label><input type="password" id="pw-new" autocomplete="new-password" minlength="6" required /></div>
                <div class="form-group"><label for="pw-cf">Nhập lại mật khẩu mới</label><input type="password" id="pw-cf" autocomplete="new-password" required /></div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-secondary" id="pw-cancel">Hủy</button>
                <button type="submit" class="btn btn-primary" id="pw-save">Đổi mật khẩu</button>
              </div>
            </form>
          </div>
        </div>`);
      const $ = (id) => document.getElementById(id);
      $("pw-x").onclick = $("pw-cancel").onclick = () => closeModal("pw-modal");
      $("pw-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        if ($("pw-new").value.length < 6) return toast("Mật khẩu mới tối thiểu 6 ký tự", "error");
        if ($("pw-new").value !== $("pw-cf").value) return toast("Mật khẩu nhập lại không khớp", "error");
        const btn = $("pw-save"); btn.disabled = true;
        try {
          await api("/api/auth/change-password", { method: "POST", body: JSON.stringify({ currentPassword: $("pw-cur").value, newPassword: $("pw-new").value }) });
          closeModal("pw-modal");
          toast("Đã đổi mật khẩu, đang chuyển về trang đăng nhập...");
          setTimeout(() => { Auth.clear(); location.href = "/login.html"; }, 1500);
        } catch (err) {
          toast(err.message === "Current password is incorrect" ? "Mật khẩu hiện tại không đúng" : err.message, "error");
          btn.disabled = false;
        }
      });
    }

    function openPassword() {
      ensurePwModal();
      document.getElementById("pw-form").reset();
      document.getElementById("pw-save").disabled = false;
      openModal("pw-modal");
    }

    return {
      mount(el, u) {
        root = el; user = u || {};
        root.classList.add("user-menu");
        render();
        root.addEventListener("click", (e) => {
          if (e.target.closest(".user-trigger")) return setOpen(!root.classList.contains("open"));
          const it = e.target.closest("[data-m]");
          if (!it) return;
          setOpen(false);
          if (it.dataset.m === "pw") openPassword();
          else if (it.dataset.m === "tg") window.TelegramView?.openMine();
          else logout();
        });
        root.addEventListener("keydown", (e) => {
          if (!root.classList.contains("open")) return;
          const list = items(), i = list.indexOf(document.activeElement);
          if (e.key === "ArrowDown") { e.preventDefault(); list[(i + 1) % list.length].focus(); }
          else if (e.key === "ArrowUp") { e.preventDefault(); list[(i - 1 + list.length) % list.length].focus(); }
          else if (e.key === "Escape") { e.stopPropagation(); setOpen(false, true); }
          else if (e.key === "Tab") setOpen(false);
        });
        // Bấm ra ngoài thì đóng
        document.addEventListener("click", (e) => { if (!root.contains(e.target)) setOpen(false); });
      },
      // Gọi lại khi có thông tin mới từ server (tên, vai trò)
      update(u) { user = { ...user, ...u }; const wasOpen = root.classList.contains("open"); render(); if (wasOpen) root.classList.add("open"); },
    };
  })();
})();
