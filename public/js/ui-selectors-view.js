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

  // Cú pháp hợp lệ? (để trình duyệt tự kiểm, server chỉ kiểm hình thức). Chỗ trống {x} thay bằng 1 trước khi kiểm.
  function syntaxOk(sel) {
    const s = String(sel).replace(/\{\w+\}/g, "1");
    if (S.isXPath(s)) {
      try { document.createExpression(s.replace(/^xpath=/i, ""), null); return true; } catch { return false; }
    }
    try { document.createDocumentFragment().querySelector(s); return true; } catch { return false; }
  }
  const toLines = (txt) => String(txt || "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const same = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);

  window.UiSelectorsView = {
    mount(root) {
      injectCss();
      root.innerHTML = `<div class="us-wrap" id="us-root"></div>`;
      const box = root.querySelector("#us-root");
      let state = null; // { version, selectors, defaults, updatedAt, updatedBy }
      let busy = false;
      let section = S.SECTIONS[0].id;
      try { const s = sessionStorage.getItem("us_section"); if (S.SECTIONS.some((x) => x.id === s)) section = s; } catch {}
      // Nội dung đang gõ dở ở các tab khác: giữ lại khi chuyển tab (chỉ dựng lại khi tải từ server).
      let draft = null;

      // Đọc toàn bộ ô nhập (kể cả tab đang ẩn) vào draft.
      function collect() {
        box.querySelectorAll(".us-row").forEach((row) => { draft[row.dataset.key] = row.querySelector("textarea").value; });
      }

      function paint(err) {
        if (err) { box.innerHTML = `<div class="card"><div class="empty">${icon("alert")}<strong>Không tải được</strong>${esc(err)}</div></div>`; return; }
        if (!draft) { draft = {}; for (const f of S.FIELDS) draft[f.key] = (state.selectors[f.key] || []).join("\n"); }
        const sec = S.SECTIONS.find((x) => x.id === section);
        const groups = [];
        for (const f of S.FIELDS.filter((x) => x.section === section)) { let g = groups.find((x) => x.name === f.group); if (!g) groups.push((g = { name: f.group, fields: [] })); g.fields.push(f); }
        const changedIn = (sid) => S.FIELDS.filter((f) => f.section === sid && !same(state.selectors[f.key], state.defaults[f.key])).length;
        const nChanged = S.FIELDS.filter((f) => !same(state.selectors[f.key], state.defaults[f.key])).length;
        box.innerHTML = `
          <div class="cv-note">${icon("alert")}<span>Mỗi dòng là một selector: CSS, hoặc XPath có tiền tố <code>xpath=</code>. <b>Dòng trên được ưu tiên</b>; app thử lần lượt và dùng phần tử khớp đầu tiên (ưu tiên cái <b>đang hiện</b>).
            Chỗ trống như <code>{n}</code> được app điền lúc chạy (xem “Chỗ trống” ở từng mục).
            Khi YouTube đổi giao diện: thêm selector mới lên <b>đầu</b>, giữ cái cũ phía dưới để dự phòng. Lưu xong, các máy dùng ngay ở lần chạy kế tiếp (không cần cập nhật app).
            Nếu server lỗi hoặc mất mạng, app dùng bản đã lưu trên máy, cuối cùng là bộ mặc định đóng gói sẵn.</span></div>
          <div class="muted" style="font-size:12px">Phiên bản <b>${esc(state.version)}</b> · sửa lần cuối ${esc(new Date(state.updatedAt).toLocaleString("vi-VN"))} bởi ${esc(state.updatedBy)} · ${nChanged ? `<b>${nChanged}</b> mục khác mặc định` : "đang dùng toàn bộ mặc định"}</div>
          <div class="seg us-tabs" role="tablist">${S.SECTIONS.map((s) => `<button type="button" role="tab" data-sec="${s.id}" class="${s.id === section ? "active" : ""}" aria-selected="${s.id === section}">${esc(s.label)}${changedIn(s.id) ? ` <span class="badge plain badge-warning">${changedIn(s.id)}</span>` : ""}</button>`).join("")}</div>
          <div class="muted" style="font-size:12px;margin-top:-8px">${esc(sec.hint)}</div>
          ${groups.map((g) => `<div class="card us-group" style="padding:var(--space-lg)"><h3>${esc(g.name)}</h3>${g.fields.map((f) => {
            const cur = state.selectors[f.key] || [], def = state.defaults[f.key] || [];
            const changed = !same(cur, def);
            const text = draft[f.key] ?? cur.join("\n");
            const vars = f.vars ? Object.entries(f.vars).map(([k, v]) => `<code>{${esc(k)}}</code> ${esc(v)}`).join(" · ") : "";
            return `<div class="us-row" data-key="${esc(f.key)}">
              <div class="us-label"><strong>${esc(f.label)}</strong><code>${esc(f.key)}</code><br>
                ${changed ? `<span class="badge plain badge-warning">Đã sửa</span>` : `<span class="badge plain badge-success">Mặc định</span>`}${f.optional ? ` <span class="badge plain">Có thể để trống</span>` : ""}
                ${vars ? `<div class="muted" style="font-size:11px;margin-top:6px">Chỗ trống: ${vars}</div>` : ""}</div>
              <div><textarea spellcheck="false" rows="${Math.max(2, toLines(text).length + 1)}" placeholder="${f.optional ? "(để trống = không dùng)" : "Mỗi dòng một selector"}">${esc(text)}</textarea>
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
          ta.addEventListener("input", () => { draft[row.dataset.key] = ta.value; check(row); });
          const rs = row.querySelector(".us-reset");
          if (rs) rs.onclick = () => { ta.value = (state.defaults[row.dataset.key] || []).join("\n"); draft[row.dataset.key] = ta.value; check(row); };
          if (ta.value !== (state.selectors[row.dataset.key] || []).join("\n")) check(row);
        });
        box.querySelectorAll("[data-sec]").forEach((b) => b.onclick = () => {
          collect(); section = b.dataset.sec;
          try { sessionStorage.setItem("us_section", section); } catch {}
          paint();
        });
        box.querySelector("#us-save").onclick = saveAll;
        box.querySelector("#us-hist-btn").onclick = showHistory;
      }

      // Kiểm nội dung một ô: trả { list, errs }.
      function checkText(key, text) {
        const f = S.BY_KEY.get(key);
        const list = toLines(text);
        const errs = [];
        if (!list.length && !f.optional) errs.push("Cần ít nhất 1 selector");
        if (list.length > S.MAX_ITEMS) errs.push(`Tối đa ${S.MAX_ITEMS} selector`);
        for (const s of list) {
          const bad = S.placeholders(s).find((p) => !(f.vars && Object.prototype.hasOwnProperty.call(f.vars, p)));
          if (s.length > S.MAX_LEN) errs.push(`Quá dài (>${S.MAX_LEN} ký tự): ${s.slice(0, 40)}…`);
          else if (bad) errs.push(`Chỗ trống {${bad}} không dùng được ở mục này`);
          else if (!syntaxOk(s)) errs.push(`Sai cú pháp ${S.isXPath(s) ? "XPath" : "CSS"}: ${s}`);
        }
        return { list, errs };
      }
      // Kiểm một ô đang hiện và tô đỏ nếu sai.
      function check(row) {
        const r = checkText(row.dataset.key, row.querySelector("textarea").value);
        const e = row.querySelector(".us-err");
        e.textContent = r.errs.join(" · "); e.classList.toggle("hidden", !r.errs.length);
        row.querySelector("textarea").classList.toggle("bad", r.errs.length > 0);
        return r;
      }

      async function saveAll() {
        if (busy) return;
        collect();
        // Kiểm MỌI mục ở cả 3 tab (draft giữ nội dung của tab đang ẩn).
        const selectors = {}; let badKey = null;
        for (const f of S.FIELDS) { const r = checkText(f.key, draft[f.key]); selectors[f.key] = r.list; if (r.errs.length && !badKey) badKey = f.key; }
        if (badKey) {
          const f = S.BY_KEY.get(badKey);
          if (f.section !== section) { section = f.section; paint(); }
          const row = box.querySelector(`.us-row[data-key="${badKey}"]`);
          if (row) { check(row); row.scrollIntoView({ block: "center" }); row.querySelector("textarea").focus(); }
          return toast(`Có selector chưa hợp lệ (${f.label}), kiểm tra ô tô đỏ`, "error");
        }
        const changedKeys = S.FIELDS.filter((f) => !same(selectors[f.key], state.selectors[f.key])).map((f) => `${S.SECTIONS.find((s) => s.id === f.section).label} › ${f.label}`);
        if (!changedKeys.length) return toast("Chưa có thay đổi nào");
        if (!(await confirmDialog({ title: "Lưu cấu hình selector?", message: `Sửa ${changedKeys.length} mục: ${changedKeys.join(", ")}. Mọi máy sẽ dùng cấu hình mới ở lần chạy kế tiếp.`, confirmText: "Lưu", danger: false, iconName: "settings" }))) return;
        busy = true; const btn = box.querySelector("#us-save"); btn.disabled = true; btn.textContent = "Đang lưu…";
        try {
          state = await api("/api/admin/ui-selectors", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: state.version, selectors, note: box.querySelector("#us-note").value }) });
          draft = null; paint(); toast(`Đã lưu (phiên bản ${state.version})`);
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
            try { state = await api("/api/admin/ui-selectors/restore", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: v }) }); draft = null; paint(); toast(`Đã khôi phục (phiên bản mới ${state.version})`); }
            catch (e) { toast(e.message, "error"); }
          });
        } catch (e) { host.innerHTML = `<div class="card"><div class="empty small">${esc(e.message)}</div></div>`; }
      }

      async function load() { try { state = await api("/api/admin/ui-selectors"); draft = null; paint(); } catch (e) { paint(e.message); } }
      load();
      return { reload: load };
    },
  };
})();
