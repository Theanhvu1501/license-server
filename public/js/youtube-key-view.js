/* API key YouTube RIÊNG của từng tài khoản: mỗi người tự nhập khóa của mình để lấy danh sách video từ kênh nguồn.
 * Quản trị viên còn có thêm phần "khóa dùng chung" làm dự phòng cho tài khoản chưa tự đặt khóa.
 * Khóa được mã hóa trên máy chủ và KHÔNG BAO GIỜ gửi lại trình duyệt (chỉ thấy 4 ký tự cuối); quản trị viên cũng không đọc được khóa của người khác.
 * Phụ thuộc: ui.js (icon, esc, toast, api, confirmDialog). */
(function () {
  "use strict";
  window.YoutubeKeyView = {
    mount(root) {
      root.innerHTML = `<div id="yk-root"></div>`;
      const box = root.querySelector("#yk-root");
      let busy = false;

      // Một khối nhập khóa: base = "/api/youtube-key" (của mình) hoặc "/api/youtube-key/shared" (dùng chung).
      function block({ id, title, sub, set, hint, base, canEdit, warn }) {
        return `<div class="card yk-card" data-yk="${id}">
          <div class="yk-head"><div class="yk-title">${icon("key")}<div><strong>${esc(title)}</strong><span>${esc(sub)}</span></div></div>
            ${set ? `<span class="badge badge-success plain">Đã đặt · …${esc(hint)}</span>` : `<span class="badge plain badge-warning">Chưa đặt</span>`}</div>
          ${canEdit ? `<form class="yk-form" data-base="${base}" autocomplete="off" novalidate>
            <label for="yk-input-${id}">${set ? "Thay bằng key mới" : "Dán API key vào đây"}</label>
            <div class="yk-row"><input type="password" class="mono" id="yk-input-${id}" placeholder="AIza…" autocomplete="new-password" spellcheck="false" />
              <button type="submit" class="btn btn-primary yk-save">Lưu</button>${set ? `<button type="button" class="btn btn-secondary yk-del" data-base="${base}">Xóa key</button>` : ""}</div>
          </form>` : ""}
          ${warn || ""}
        </div>`;
      }

      function paint(info, err) {
        if (err) { box.innerHTML = `<div class="card"><div class="empty">${icon("alert")}<strong>Không tải được</strong>${esc(err)}</div></div>`; return; }
        const ownSet = info.source === "own";
        const usingShared = info.source === "shared";
        const note = `<div class="cv-note">${icon("lock")}<span>Key được mã hóa trên máy chủ và không hiển thị lại (chỉ thấy 4 ký tự cuối). Key được thử với YouTube trước khi lưu. Chỉ tài khoản của bạn dùng key này; người khác, kể cả quản trị viên, không đọc được.</span></div>`;
        const status = usingShared
          ? `<div class="cv-note warn">${icon("alert")}<span>Bạn chưa có key riêng nên đang dùng key dùng chung của quản trị viên. Hãy đặt key của bạn để không bị ảnh hưởng khi key chung hết hạn mức.</span></div>`
          : !info.set ? `<div class="cv-note warn">${icon("alert")}<span>Chưa có key thì bạn không lấy được URL từ kênh nguồn.</span></div>` : "";
        let html = block({ id: "own", title: "API key YouTube của bạn", sub: "Dùng khi lấy danh sách video từ kênh nguồn và số liệu kênh của bạn", set: ownSet, hint: ownSet ? info.hint : "", base: "/api/youtube-key", canEdit: !!info.canManage, warn: note + status });
        if (info.canManageShared) {
          const sh = info.shared || { set: false };
          html += block({ id: "shared", title: "API key dùng chung (dự phòng)", sub: "Chỉ dùng cho tài khoản chưa tự đặt key riêng", set: sh.set, hint: sh.hint || "", base: "/api/youtube-key/shared", canEdit: true,
            warn: `<div class="cv-note">${icon("alert")}<span>Mọi tài khoản chưa có key riêng sẽ dùng chung hạn mức của key này.</span></div>` });
        }
        box.innerHTML = html;
        box.querySelectorAll(".yk-form").forEach((form) => {
          form.onsubmit = async (e) => {
            e.preventDefault(); if (busy) return;
            const input = form.querySelector("input"), v = input.value.trim();
            if (!v) return toast("Chưa nhập API key", "error");
            busy = true; const b = form.querySelector(".yk-save"); b.disabled = true; b.textContent = "Đang kiểm tra…";
            try { paint(await api(form.dataset.base, { method: "PUT", body: JSON.stringify({ key: v }) })); toast("Đã lưu API key"); }
            catch (er) { toast(er.message, "error"); b.disabled = false; b.textContent = "Lưu"; }
            finally { busy = false; input.value = ""; }
          };
        });
        box.querySelectorAll(".yk-del").forEach((btn) => btn.addEventListener("click", async () => {
          const shared = btn.dataset.base.endsWith("/shared");
          if (!(await confirmDialog({ title: shared ? "Xóa API key dùng chung?" : "Xóa API key của bạn?", message: shared ? "Tài khoản nào chưa có key riêng sẽ không lấy được URL từ kênh nguồn." : "Bạn sẽ không lấy được URL từ kênh nguồn cho đến khi đặt key mới (hoặc dùng key dùng chung nếu có).", confirmText: "Xóa key" }))) return;
          try { paint(await api(btn.dataset.base, { method: "DELETE" })); toast("Đã xóa API key"); } catch (er) { toast(er.message, "error"); }
        }));
      }
      async function load() { try { paint(await api("/api/youtube-key")); } catch (e) { paint(null, e.message); } }
      load();
      return { reload: load };
    },
  };
})();
