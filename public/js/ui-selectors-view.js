/* Cấu hình selector YouTube Studio cho app VidMaster (CHỈ ADMIN).
 * Mỗi khóa: một ô nhiều dòng, MỖI DÒNG MỘT SELECTOR, dòng trên được ưu tiên. App thử lần lượt và lấy cái đầu tiên đang hiện.
 * Phụ thuộc: ui.js (icon, esc, toast, api, confirmDialog), ui-selectors-schema.js (UiSelectorsSchema). */
(function () {
  "use strict";
  const S = window.UiSelectorsSchema;

  const CSS = `
  .us-wrap { display: grid; gap: var(--space-lg); max-width: 980px; }
  .us-group h3 { font-size: 14px; margin: 0 0 10px; color: var(--text-secondary); }
  .us-row { display: grid; grid-template-columns: 260px 1fr; gap: 12px; padding: 12px 0; border-top: 1px solid var(--border-default); }
  .us-row:first-of-type { border-top: 0; }
  .us-label strong { display: block; font-size: 13px; }
  .us-label code { font-size: 11px; color: var(--text-muted); }
  .us-label .badge { margin-top: 6px; }
  .us-row textarea { width: 100%; min-height: 54px; resize: vertical; font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
  .us-row textarea.bad { border-color: var(--accent-danger); }
  .us-err { color: var(--accent-danger); font-size: 12px; margin-top: 4px; }
  .us-actions { display: flex; gap: 8px; margin-top: 6px; flex-wrap: wrap; }
  .us-foot { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; position: sticky; bottom: 0; background: var(--bg-secondary, var(--bg-primary)); padding: 12px 0; border-top: 1px solid var(--border-default); }
  .us-foot input { flex: 1; min-width: 200px; }
  .us-hist td { font-size: 12px; vertical-align: top; }
  @media (max-width: 760px) { .us-row { grid-template-columns: 1fr; } }`;

  function injectCss() {
    if (document.getElementById("us-css")) return;
    const s = document.createElement("style"); s.id = "us-css"; s.textContent = CSS; document.head.appendChild(s);
  }

  // Cú pháp CSS hợp lệ? (để trình duyệt tự kiểm, server chỉ kiểm hình thức)
  function syntaxOk(sel) { try { document.createDocumentFragment().querySelector(sel); return true; } catch { return false; } }
  const toLines = (txt) => String(txt || "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const same = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);

  window.UiSelectorsView = {
    mount(root) {
      injectCss();
      root.innerHTML = `<div class="us-wrap" id="us-root"></div>`;
      const box = root.querySelector("#us-root");
      let state = null; // { version, selectors, defaults, updatedAt, updatedBy }
      let busy = false;

      function paint(err) {
        if (err) { box.innerHTML = `<div class="card"><div class="empty">${icon("alert")}<strong>Không tải được</strong>${esc(err)}</div></div>`; return; }
        const groups = [];
        for (const f of S.FIELDS) { let g = groups.find((x) => x.name === f.group); if (!g) groups.push((g = { name: f.group, fields: [] })); g.fields.push(f); }
        const nChanged = S.FIELDS.filter((f) => !same(state.selectors[f.key], state.defaults[f.key])).length;
        box.innerHTML = `
          <div class="cv-note">${icon("alert")}<span>Mỗi dòng là một selector CSS; <b>dòng trên được ưu tiên</b>. App thử lần lượt và bấm vào phần tử <b>đang hiện</b> đầu tiên khớp.
            Khi YouTube đổi giao diện: thêm selector mới lên <b>đầu</b>, giữ cái cũ phía dưới để dự phòng. Lưu xong, các máy dùng ngay ở lần upload kế tiếp (không cần cập nhật app).
            Nếu server lỗi hoặc mất mạng, app dùng bản đã lưu trên máy, cuối cùng là bộ mặc định đóng gói sẵn.</span></div>
          <div class="muted" style="font-size:12px">Phiên bản <b>${esc(state.version)}</b> · sửa lần cuối ${esc(new Date(state.updatedAt).toLocaleString("vi-VN"))} bởi ${esc(state.updatedBy)} · ${nChanged ? `<b>${nChanged}</b> mục khác mặc định` : "đang dùng toàn bộ mặc định"}</div>
          ${groups.map((g) => `<div class="card us-group" style="padding:var(--space-lg)"><h3>${esc(g.name)}</h3>${g.fields.map((f) => {
            const cur = state.selectors[f.key] || [], def = state.defaults[f.key] || [];
            const changed = !same(cur, def);
            return `<div class="us-row" data-key="${esc(f.key)}">
              <div class="us-label"><strong>${esc(f.label)}</strong><code>${esc(f.key)}</code><br>
                ${changed ? `<span class="badge plain badge-warning">Đã sửa</span>` : `<span class="badge plain badge-success">Mặc định</span>`}${f.optional ? ` <span class="badge plain">Có thể để trống</span>` : ""}</div>
              <div><textarea spellcheck="false" rows="${Math.max(2, cur.length + 1)}" placeholder="${f.optional ? "(để trống = không dùng)" : "Mỗi dòng một selector"}">${esc(cur.join("\n"))}</textarea>
                <div class="us-err hidden"></div>
                <div class="us-actions">${changed ? `<button type="button" class="btn btn-secondary btn-sm us-reset">Về mặc định</button>` : ""}
                  <span class="muted" style="font-size:11px">Mặc định: <code>${esc(def.join("  |  ") || "(trống)")}</code></span></div></div>
            </div>`;
          }).join("")}</div>`).join("")}
          <div class="us-foot">
            <input type="text" id="us-note" maxlength="200" placeholder="Ghi chú cho lần sửa này (vd: YouTube đổi nút thumbnail 09/12)" />
            <button type="button" class="btn btn-secondary" id="us-hist-btn">${icon("clock")}Lịch sử</button>
            <button type="button" class="btn btn-primary" id="us-save">Lưu cấu hình</button>
          </div>
          <div id="us-hist"></div>`;

        box.querySelectorAll(".us-row").forEach((row) => {
          const ta = row.querySelector("textarea");
          ta.addEventListener("input", () => check(row));
          const rs = row.querySelector(".us-reset");
          if (rs) rs.onclick = () => { ta.value = (state.defaults[row.dataset.key] || []).join("\n"); check(row); };
        });
        box.querySelector("#us-save").onclick = saveAll;
        box.querySelector("#us-hist-btn").onclick = showHistory;
      }

      // Kiểm một dòng cấu hình: trả danh sách lỗi (rỗng = ổn) và tô đỏ ô sai.
      function check(row) {
        const f = S.BY_KEY.get(row.dataset.key);
        const list = toLines(row.querySelector("textarea").value);
        const errs = [];
        if (!list.length && !f.optional) errs.push("Cần ít nhất 1 selector");
        if (list.length > S.MAX_ITEMS) errs.push(`Tối đa ${S.MAX_ITEMS} selector`);
        for (const s of list) {
          if (s.length > S.MAX_LEN) errs.push(`Quá dài (>${S.MAX_LEN} ký tự): ${s.slice(0, 40)}…`);
          else if (!syntaxOk(s)) errs.push(`Sai cú pháp CSS: ${s}`);
        }
        const e = row.querySelector(".us-err");
        e.textContent = errs.join(" · "); e.classList.toggle("hidden", !errs.length);
        row.querySelector("textarea").classList.toggle("bad", errs.length > 0);
        return { list, errs };
      }

      async function saveAll() {
        if (busy) return;
        const selectors = {}; let bad = null;
        box.querySelectorAll(".us-row").forEach((row) => { const r = check(row); selectors[row.dataset.key] = r.list; if (r.errs.length && !bad) bad = row; });
        if (bad) { bad.scrollIntoView({ block: "center" }); bad.querySelector("textarea").focus(); return toast("Có selector chưa hợp lệ, kiểm tra ô tô đỏ", "error"); }
        const changedKeys = S.FIELDS.filter((f) => !same(selectors[f.key], state.selectors[f.key])).map((f) => f.label);
        if (!changedKeys.length) return toast("Chưa có thay đổi nào");
        if (!(await confirmDialog({ title: "Lưu cấu hình selector?", message: `Sửa ${changedKeys.length} mục: ${changedKeys.join(", ")}. Mọi máy sẽ dùng cấu hình mới ở lần upload kế tiếp.`, confirmText: "Lưu", danger: false, iconName: "settings" }))) return;
        busy = true; const btn = box.querySelector("#us-save"); btn.disabled = true; btn.textContent = "Đang lưu…";
        try {
          state = await api("/api/admin/ui-selectors", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: state.version, selectors, note: box.querySelector("#us-note").value }) });
          paint(); toast(`Đã lưu (phiên bản ${state.version})`);
        } catch (e) {
          toast(e.message, "error"); btn.disabled = false; btn.textContent = "Lưu cấu hình";
          if (/nơi khác/.test(e.message)) load();
        } finally { busy = false; }
      }

      async function showHistory() {
        const host = box.querySelector("#us-hist");
        if (host.innerHTML) { host.innerHTML = ""; return; }
        host.innerHTML = `<div class="card"><div class="empty small">Đang tải…</div></div>`;
        try {
          const { items } = await api("/api/admin/ui-selectors/history");
          host.innerHTML = `<div class="card table-wrap"><table class="us-hist"><thead><tr><th>Phiên bản</th><th>Lúc</th><th>Người sửa</th><th>Ghi chú / khác mặc định</th><th></th></tr></thead><tbody>${items.map((it) => {
            const diff = S.FIELDS.filter((f) => !same(it.selectors[f.key], state.defaults[f.key])).map((f) => f.key);
            return `<tr><td><b>${it.version}</b>${it.version === state.version ? ` <span class="badge plain badge-success">Đang dùng</span>` : ""}</td>
              <td>${esc(new Date(it.updatedAt).toLocaleString("vi-VN"))}</td><td>${esc(it.updatedBy)}</td>
              <td>${esc(it.note || "")}${diff.length ? `<div class="muted">Khác mặc định: ${esc(diff.join(", "))}</div>` : ""}</td>
              <td>${it.version === state.version ? "" : `<button type="button" class="btn btn-secondary btn-sm" data-restore="${it.version}">Khôi phục</button>`}</td></tr>`;
          }).join("")}</tbody></table></div>`;
          host.querySelectorAll("[data-restore]").forEach((b) => b.onclick = async () => {
            const v = Number(b.dataset.restore);
            if (!(await confirmDialog({ title: `Khôi phục phiên bản ${v}?`, message: "Tạo phiên bản mới có nội dung giống phiên bản này. Mọi máy dùng ngay ở lần upload kế tiếp.", confirmText: "Khôi phục", danger: false }))) return;
            try { state = await api("/api/admin/ui-selectors/restore", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: v }) }); paint(); toast(`Đã khôi phục (phiên bản mới ${state.version})`); }
            catch (e) { toast(e.message, "error"); }
          });
        } catch (e) { host.innerHTML = `<div class="card"><div class="empty small">${esc(e.message)}</div></div>`; }
      }

      async function load() { try { state = await api("/api/admin/ui-selectors"); paint(); } catch (e) { paint(e.message); } }
      load();
      return { reload: load };
    },
  };
})();
