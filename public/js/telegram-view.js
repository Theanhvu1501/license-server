/* Giao diện Telegram.
   - TelegramView.openMine(): hộp thoại cho MỌI người dùng: tạo mã liên kết, xem/sửa/xóa nơi nhận.
   - TelegramView.mountBot(root, { base, shared }): cấu hình bot Telegram. shared=false: bot RIÊNG của tài khoản (base "/api/telegram/bot");
     shared=true: bot dùng chung, dự phòng cho tài khoản chưa có bot riêng (base "/api/admin/telegram", chỉ quyền telegram:manage).
   - TelegramView.mountAdmin(root): giữ lại tên cũ = mountBot cho bot dùng chung.
   Token bot chỉ được gửi lên một lần; server không bao giờ trả lại. */
(function () {
  const REMIND = [[0, "Không nhắc lại"], [1, "Mỗi 1 giờ"], [3, "Mỗi 3 giờ"], [6, "Mỗi 6 giờ"], [12, "Mỗi 12 giờ"], [24, "Mỗi ngày"], [48, "Mỗi 2 ngày"]];
  const TYPE = { private: "Chat riêng", group: "Nhóm", supergroup: "Nhóm", channel: "Kênh" };

  // ---------------------------------------------------------------- Người dùng
  function ensureMine() {
    if (document.getElementById("tg-modal")) return;
    document.body.insertAdjacentHTML("beforeend", `
      <div class="modal" id="tg-modal"><div class="modal-content wide" role="dialog" aria-modal="true" aria-labelledby="tg-title">
        <div class="modal-header"><div class="modal-icon">${icon("bell")}</div>
          <div class="modal-titles"><h3 id="tg-title">Thông báo Telegram</h3><p>Nhận cảnh báo và kết quả mỗi kênh (bao nhiêu video thành công, lỗi) ngay trên điện thoại</p></div>
          <button type="button" class="modal-close" id="tg-x" aria-label="Đóng">${icon("x")}</button></div>
        <div class="modal-body" id="tg-body"></div>
        <div class="modal-footer"><button type="button" class="btn btn-secondary" id="tg-close">Đóng</button></div>
      </div></div>`);
    document.getElementById("tg-x").onclick = document.getElementById("tg-close").onclick = () => { closeModal("tg-modal"); clearInterval(mine.poll); mine.code = null; };
    document.getElementById("tg-body").addEventListener("click", onMineClick);
    document.getElementById("tg-body").addEventListener("change", onMineChange);
  }

  const mine = { data: null, code: null, poll: null, tick: null };

  function linkRow(l) {
    const where = `${esc(l.chat_title || "Chat")}${l.thread_id ? ' <span class="muted">· topic</span>' : ""}`;
    const state = !l.enabled ? `<span class="chip warn">Đã tắt</span>` : l.last_error ? `<span class="chip err" title="${esc(l.last_error)}">Lỗi</span>` : `<span class="chip ok">Đang nhận</span>`;
    return `<div class="tg-link" data-id="${l.id}">
      <div class="tg-link-top"><div class="stat-icon orange" style="width:34px;height:34px">${icon("bell")}</div>
        <div class="grow"><div class="t">${where}</div><div class="s">${esc(TYPE[l.chat_type] || l.chat_type || "")}${l.last_sent_at ? " · gửi lần cuối " + esc(timeAgo(l.last_sent_at)) : " · chưa gửi tin nào"}</div></div>${state}</div>
      ${l.last_error ? `<div class="prov-msg err">${esc(l.last_error)}</div>` : ""}
      <div class="tg-link-opts">
        <label class="tg-opt"><span>Mức nhận</span><select data-f="minSeverity"><option value="warning" ${l.min_severity === "warning" ? "selected" : ""}>Lỗi và cảnh báo nhẹ</option><option value="error" ${l.min_severity === "error" ? "selected" : ""}>Chỉ lỗi</option></select></label>
        <label class="tg-opt"><span>Nhắc lại nếu chưa xử lý</span><select data-f="remindHours">${REMIND.map(([v, t]) => `<option value="${v}" ${l.remind_hours === v ? "selected" : ""}>${t}</option>`).join("")}</select></label>
        <label class="tg-opt"><span>Báo khi kênh chạy xong</span><select data-f="notifyChannels"><option value="1" ${l.notify_channels ? "selected" : ""}>Bật: bao nhiêu video thành công, lỗi</option><option value="0" ${!l.notify_channels ? "selected" : ""}>Tắt</option></select></label>
      </div>
      <div class="tg-link-act"><button class="btn btn-secondary btn-sm" data-a="test">Gửi tin thử</button>
        <button class="btn btn-secondary btn-sm" data-a="toggle">${l.enabled ? "Tạm tắt" : "Bật lại"}</button>
        <button class="btn btn-danger btn-sm" data-a="del">Gỡ liên kết</button></div></div>`;
  }

  function codeBox() {
    const c = mine.code;
    if (!c) return `<button class="btn btn-primary" data-a="code">${icon("plus")}Tạo mã liên kết</button>`;
    const left = Math.max(0, Math.round((c.expiresAt - Date.now()) / 1000));
    if (!left) { mine.code = null; return codeBox(); }
    return `<div class="tg-code"><div class="tg-steps">
        <div><b>1.</b> Mở Telegram, tìm <b>@${esc(c.bot)}</b> (hoặc bấm nút bên dưới).</div>
        <div><b>2.</b> Gửi tin nhắn này cho bot (muốn nhận trong nhóm thì thêm bot vào nhóm rồi gửi trong nhóm):</div></div>
      <div class="token-box"><code id="tg-code-text">/start ${esc(c.code)}</code><button class="btn btn-secondary" data-a="copy" aria-label="Sao chép">${icon("copy")}</button></div>
      <div class="tg-code-foot"><a class="btn btn-primary btn-sm" href="${esc(c.deepLink)}" target="_blank" rel="noopener noreferrer">Mở Telegram</a>
        <span class="muted" id="tg-left">Mã hết hạn sau ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}</span>
        <button class="btn-link" data-a="code">Tạo mã khác</button></div></div>`;
  }

  function renderMine() {
    const d = mine.data, body = document.getElementById("tg-body");
    if (!body) return;
    if (!d) { body.innerHTML = `<div class="empty small"><span class="spinner"></span></div>`; return; }
    if (!d.bot_ready) { body.innerHTML = `<div class="empty small">${icon("bell")}<strong>Chưa bật tính năng này</strong>Bạn chưa có bot Telegram nào sẵn sàng. ${d.can_own_bot ? "Hãy kết nối bot riêng của bạn ở mục <b>Cấu hình → Thông báo Telegram</b>, hoặc nhờ quản trị viên bật bot dùng chung." : "Hãy nhờ quản trị viên bật bot dùng chung."}</div>`; return; }
    body.innerHTML = `
      <div class="notice">${icon("info")}<div>Bạn chỉ nhận cảnh báo của <strong>các máy bạn được xem</strong>. Cảnh báo đang có sẵn khi liên kết sẽ không bị gửi dồn, chỉ báo những gì phát sinh mới.</div></div>
      ${d.links.length ? `<div class="tg-links">${d.links.map(linkRow).join("")}</div>` : `<div class="empty small">${icon("bell")}<strong>Chưa liên kết nơi nhận nào</strong>Tạo mã rồi gửi cho bot để bắt đầu.</div>`}
      <div class="top-title" style="margin-top:var(--space-lg)">${d.links.length ? "Thêm nơi nhận" : "Liên kết Telegram"} ${d.links.length >= d.max_links ? `<span class="muted">(đã đủ ${d.max_links})</span>` : ""}</div>
      ${d.links.length >= d.max_links ? "" : codeBox()}`;
  }

  async function loadMine() {
    try { mine.data = await api("/api/telegram/me"); } catch (e) { toast(e.message, "error"); }
    renderMine();
  }

  // Khi đang hiện mã: hỏi lại mỗi 3 giây để thấy liên kết thành công ngay, và đếm ngược mỗi giây
  function startWatch() {
    clearInterval(mine.poll); clearInterval(mine.tick);
    let before = mine.data?.links.length || 0;
    mine.poll = setInterval(async () => {
      if (!mine.code) return;
      try {
        const d = await api("/api/telegram/me");
        if (d.links.length > before) { mine.code = null; mine.data = d; renderMine(); toast("Đã liên kết Telegram thành công"); clearInterval(mine.poll); clearInterval(mine.tick); }
        before = Math.max(before, d.links.length);
      } catch { /* mạng chập chờn: thử lại lượt sau */ }
    }, 3000);
    mine.tick = setInterval(() => {
      if (!mine.code) return clearInterval(mine.tick);
      const left = Math.round((mine.code.expiresAt - Date.now()) / 1000);
      if (left <= 0) { mine.code = null; renderMine(); return clearInterval(mine.tick); }
      const el = document.getElementById("tg-left"); if (el) el.textContent = `Mã hết hạn sau ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    }, 1000);
  }

  async function onMineClick(e) {
    const b = e.target.closest("[data-a]"); if (!b) return;
    const a = b.dataset.a, row = b.closest("[data-id]"), id = row?.dataset.id;
    try {
      if (a === "code") {
        const r = await api("/api/telegram/code", { method: "POST" });
        mine.code = { code: r.code, bot: r.bot_username, deepLink: r.deep_link, expiresAt: Date.now() + r.expires_in * 1000 };
        renderMine(); startWatch(); return;
      }
      if (a === "copy") { await navigator.clipboard.writeText(document.getElementById("tg-code-text").textContent); return toast("Đã sao chép"); }
      if (a === "test") { await api(`/api/telegram/links/${id}/test`, { method: "POST" }); return toast("Đã gửi tin thử, kiểm tra Telegram"); }
      if (a === "toggle") { const l = mine.data.links.find((x) => String(x.id) === id); await api(`/api/telegram/links/${id}`, { method: "PUT", body: JSON.stringify({ enabled: !l.enabled }) }); return loadMine(); }
      if (a === "del") {
        if (!(await confirmDialog({ title: "Gỡ liên kết?", message: "Chat này sẽ không nhận cảnh báo nữa. Bạn có thể liên kết lại bằng mã mới.", confirmText: "Gỡ", iconName: "trash" }))) return;
        await api(`/api/telegram/links/${id}`, { method: "DELETE" }); toast("Đã gỡ liên kết"); return loadMine();
      }
    } catch (err) { toast(err.message, "error"); if (a === "test") loadMine(); }
  }
  async function onMineChange(e) {
    const f = e.target.dataset.f; if (!f) return;
    const id = e.target.closest("[data-id]").dataset.id;
    try { await api(`/api/telegram/links/${id}`, { method: "PUT", body: JSON.stringify({ [f]: f === "remindHours" ? Number(e.target.value) : f === "notifyChannels" ? e.target.value === "1" : e.target.value }) }); toast("Đã lưu"); }
    catch (err) { toast(err.message, "error"); loadMine(); }
  }

  // ---------------------------------------------------------------- Admin: cấu hình bot
  function mountBot(root, { base = "/api/admin/telegram", shared = true } = {}) {
    const st = { d: null, busy: false, timer: null };
    const sfx = base.replace(/[^a-z]/gi, ""); // hai bản (riêng + chung) có thể cùng nằm trên một trang
    root.innerHTML = `<div id="tga-body-${sfx}"></div>`;
    const $b = root.querySelector("#tga-body-" + sfx);
    const render = () => {
      const d = st.d;
      if (!d) { $b.innerHTML = `<div class="empty small"><span class="spinner"></span></div>`; return; }
      const bot = d.bot;
      const chip = !d.configured ? '<span class="chip">Chưa cấu hình</span>' : !bot.enabled ? '<span class="chip warn">Đã tắt</span>' : bot.status === "ok" && d.polling ? '<span class="chip ok">Đang hoạt động</span>' : `<span class="chip err">${esc(bot.message || "Lỗi")}</span>`;
      $b.innerHTML = `
        <div class="notice">${icon("info")}<div>${shared ? "Dùng <strong>một bot chung</strong> làm dự phòng cho tài khoản chưa có bot riêng." : "Nối <strong>bot Telegram của riêng bạn</strong>: chỉ bạn dùng, cảnh báo của bạn gửi qua bot này. Mỗi bot chỉ nối được ở một tài khoản."} ${shared ? "Mỗi người tự liên kết chat của mình bằng mã trong menu tài khoản, nên bạn không phải thu thập Chat ID." : "Bạn liên kết chat của mình bằng mã trong menu tài khoản."} Mỗi người chỉ nhận cảnh báo của máy họ được xem.</div></div>
        <div class="card prov"><div class="prov-top" style="cursor:default">
          <div class="stat-icon ${d.configured ? "orange" : ""}" style="width:40px;height:40px">${icon("bell")}</div>
          <div class="grow"><div class="prov-name">${d.configured ? `@${esc(bot.username)}` : "Bot Telegram"} ${chip}</div>
            <div class="prov-meta">${d.configured ? `${esc(bot.name || "")} · ${d.active_links} nơi nhận đang bật` : "Tạo bot bằng @BotFather rồi dán token vào đây"}</div></div></div>
          ${d.configured && bot.message && bot.status !== "ok" ? `<div class="prov-msg err">${esc(bot.message)}</div>` : ""}
          <div class="prov-actions"><button class="btn btn-primary btn-sm" data-a="set">${icon("key")}${d.configured ? "Đổi token" : "Nhập token bot"}</button>
            ${d.configured ? `<button class="btn btn-secondary btn-sm" data-a="toggle">${bot.enabled ? "Tạm tắt" : "Bật lại"}</button><button class="btn btn-danger btn-sm" data-a="del">${icon("trash")}Xóa cấu hình</button>` : ""}</div></div>
        <div class="card" style="margin-top:var(--space-lg)"><div class="zone-title">${icon("info")}<h3>Cách tạo bot</h3></div>
          <ol class="steps" style="margin:var(--space-md) var(--space-lg) var(--space-lg) 34px">
            <li>Mở Telegram, nhắn <b>@BotFather</b>, gửi <code>/newbot</code> và đặt tên.</li>
            <li>BotFather trả về một dòng token dạng <code>123456789:AAH…</code>. Dán token vào nút “Nhập token bot”.</li>
            <li>${shared ? "Bảo mọi người" : "Bạn"} mở menu tài khoản, chọn <b>Thông báo Telegram</b>, tạo mã liên kết rồi gửi mã cho bot để nhận cảnh báo.</li></ol></div>`;
    };
    async function load() { try { st.d = await api(base); } catch (e) { toast(e.message, "error"); } render(); }

    function ensure() {
      if (document.getElementById("tga-modal-" + sfx)) return;
      document.body.insertAdjacentHTML("beforeend", `
        <div class="modal" id="tga-modal-${sfx}"><div class="modal-content" role="dialog" aria-modal="true" aria-labelledby="tga-title-${sfx}">
          <div class="modal-header"><div class="modal-icon">${icon("key")}</div><div class="modal-titles"><h3 id="tga-title-${sfx}">Token bot Telegram</h3><p>Lấy từ @BotFather</p></div>
            <button type="button" class="modal-close" id="tga-x-${sfx}" aria-label="Đóng">${icon("x")}</button></div>
          <form id="tga-form-${sfx}" autocomplete="off"><div class="modal-body">
            <div class="form-group"><label for="tga-token-${sfx}">Token</label><input type="password" id="tga-token-${sfx}" autocomplete="new-password" spellcheck="false" placeholder="123456789:AAH..." /></div>
            <div class="notice">${icon("shield")}<div>Token được mã hóa khi lưu và <strong>không bao giờ hiển thị lại</strong>. Hệ thống kiểm tra token với Telegram trước khi lưu.</div></div>
          </div><div class="modal-footer"><button type="button" class="btn btn-secondary" id="tga-cancel-${sfx}">Hủy</button><button type="submit" class="btn btn-primary" id="tga-save-${sfx}">Kiểm tra và lưu</button></div></form>
        </div></div>`);
      const g = (i) => document.getElementById(i);
      g("tga-x-" + sfx).onclick = g("tga-cancel-" + sfx).onclick = () => closeModal("tga-modal-" + sfx);
      g("tga-form-" + sfx).addEventListener("submit", async (e) => {
        e.preventDefault();
        const token = g("tga-token-" + sfx).value.trim();
        if (!token) return toast("Vui lòng nhập token", "error");
        const btn = g("tga-save-" + sfx); btn.disabled = true;
        try {
          const r = await api(base, { method: "PUT", body: JSON.stringify({ token }) });
          g("tga-token-" + sfx).value = ""; closeModal("tga-modal-" + sfx); toast(`Đã kết nối bot @${r.bot.username}`); await load();
        } catch (err) { toast(err.message, "error"); }
        finally { btn.disabled = false; }
      });
    }
    root.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-a]"); if (!b) return;
      try {
        if (b.dataset.a === "set") { ensure(); document.getElementById("tga-token-" + sfx).value = ""; return openModal("tga-modal-" + sfx); }
        if (b.dataset.a === "toggle") { await api(base, { method: "PUT", body: JSON.stringify({ enabled: !st.d.bot.enabled }) }); toast(st.d.bot.enabled ? "Đã tạm tắt" : "Đã bật lại"); return load(); }
        if (b.dataset.a === "del") {
          if (!(await confirmDialog({ title: "Xóa cấu hình bot?", message: "Mọi người sẽ ngừng nhận cảnh báo qua Telegram. Các liên kết được giữ nhưng tạm tắt.", confirmText: "Xóa", iconName: "trash" }))) return;
          await api(base, { method: "DELETE" }); toast("Đã xóa cấu hình"); return load();
        }
      } catch (err) { toast(err.message, "error"); }
    });
    load();
    return { reload: load };
  }
  const mountAdmin = (root) => mountBot(root, { base: "/api/admin/telegram", shared: true });

  window.TelegramView = {
    openMine() { ensureMine(); mine.data = null; mine.code = null; renderMine(); openModal("tg-modal"); loadMine(); },
    mountAdmin,
    mountBot,
  };
})();
