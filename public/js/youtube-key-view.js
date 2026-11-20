/* API key YouTube dùng chung: cấu hình trong tab Cấu hình (chỉ quản trị viên). Mọi người dùng dùng chung key này khi bấm
 * "Lấy URL nguồn". Key được mã hóa trên máy chủ và KHÔNG BAO GIỜ gửi lại trình duyệt (chỉ thấy 4 ký tự cuối).
 * Phụ thuộc: ui.js (icon, esc, toast, api, confirmDialog). */
(function () {
  "use strict";
  window.YoutubeKeyView = {
    mount(root) {
      root.innerHTML = `<div id="yk-root"></div>`;
      const box = root.querySelector("#yk-root");
      let busy = false;

      function paint(info, err) {
        if (err) { box.innerHTML = `<div class="card"><div class="empty">${icon("alert")}<strong>Không tải được</strong>${esc(err)}</div></div>`; return; }
        box.innerHTML = `<div class="card yk-card">
          <div class="yk-head"><div class="yk-title">${icon("key")}<div><strong>API key YouTube</strong><span>Dùng chung cho mọi tài khoản khi lấy danh sách video từ kênh nguồn</span></div></div>
            ${info.set ? `<span class="badge badge-success plain">Đã đặt · …${esc(info.hint)}</span>` : `<span class="badge plain badge-warning">Chưa đặt</span>`}</div>
          <form id="yk-form" autocomplete="off" novalidate>
            <label for="yk-input">${info.set ? "Thay bằng key mới" : "Dán API key vào đây"}</label>
            <div class="yk-row"><input type="password" class="mono" id="yk-input" placeholder="AIza…" autocomplete="new-password" spellcheck="false" />
              <button type="submit" class="btn btn-primary" id="yk-save">Lưu</button>${info.set ? `<button type="button" class="btn btn-secondary" id="yk-del">Xóa key</button>` : ""}</div>
          </form>
          <div class="cv-note">${icon("lock")}<span>Key được mã hóa trên máy chủ và không hiển thị lại (chỉ thấy 4 ký tự cuối). Lưu key sẽ được thử với YouTube trước. Tạo key ở Google Cloud Console: bật “YouTube Data API v3” rồi tạo API key.</span></div>
          ${info.set ? "" : `<div class="cv-note warn">${icon("alert")}<span>Chưa có key thì không ai lấy được URL từ kênh nguồn.</span></div>`}
        </div>`;
        box.querySelector("#yk-form").onsubmit = async (e) => {
          e.preventDefault(); if (busy) return;
          const v = box.querySelector("#yk-input").value.trim();
          if (!v) return toast("Chưa nhập API key", "error");
          busy = true; const b = box.querySelector("#yk-save"); b.disabled = true; b.textContent = "Đang kiểm tra…";
          try { paint(await api("/api/youtube-key", { method: "PUT", body: JSON.stringify({ key: v }) })); toast("Đã lưu API key"); }
          catch (er) { toast(er.message, "error"); b.disabled = false; b.textContent = "Lưu"; }
          finally { busy = false; }
        };
        box.querySelector("#yk-del")?.addEventListener("click", async () => {
          if (!(await confirmDialog({ title: "Xóa API key YouTube?", message: "Không ai lấy được URL từ kênh nguồn nữa cho đến khi bạn đặt key mới.", confirmText: "Xóa key" }))) return;
          try { paint(await api("/api/youtube-key", { method: "DELETE" })); toast("Đã xóa API key"); } catch (er) { toast(er.message, "error"); }
        });
      }
      async function load() { try { paint(await api("/api/youtube-key")); } catch (e) { paint(null, e.message); } }
      load();
      return { reload: load };
    },
  };
})();
