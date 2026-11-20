/* Tab "Dự án" - theo dõi kênh làm bán thủ công: render riêng → upload tay → thay thumb → lên lịch.
 * Cấu trúc: Máy → Dự án → Kênh. Một dự án = N kênh giống nhau, làm theo từng vòng, render lần lượt ngày 1..M, mỗi ngày mỗi kênh K video;
 * hết vòng thì xóa video và bắt đầu vòng mới trong cùng dự án. Cái cần biết: kênh nào sắp hết lịch để upload tiếp.
 * "Lịch tới" do app tự báo khi chạy Auto lên lịch, không phải nhập tay.
 * Mọi chuỗi từ server đi qua esc() trước khi vào HTML. */
(function () {
  "use strict";
  const RANK = { err: 0, warn: 1, ok: 2, none: 3 };

  // Tình trạng lịch của một kênh. warnDays = ngưỡng cảnh báo (ngày) của dự án.
  function schedStatus(iso, warnDays) {
    const t = iso ? Date.parse(iso) : NaN;
    if (!Number.isFinite(t)) return { key: "none", text: "Chưa có lịch", days: null };
    const label = new Date(t).toLocaleDateString("vi-VN");
    const left = (t - Date.now()) / 86400000;
    if (left <= 0) return { key: "err", text: `${label} · đã hết lịch`, days: left };
    const d = Math.ceil(left);
    return { key: left <= warnDays ? "warn" : "ok", text: `${label} · còn ${d} ngày`, days: left };
  }
  const BADGE = { err: "badge-danger", warn: "badge-warning", ok: "badge-success", none: "badge-secondary" };
  const MARK = { err: "❌", warn: "⚠️", ok: "✅", none: "—" };
  const ago = (iso) => { const t = Date.parse(iso); if (!Number.isFinite(t)) return ""; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "vừa xong" : m < 60 ? `${m} phút trước` : m < 1440 ? `${Math.round(m / 60)} giờ trước` : `${Math.round(m / 1440)} ngày trước`; };

  function mount(root) {
    const st = { rounds: [], machines: [], loading: false, closed: new Set() };

    async function load(showToast) {
      st.loading = true;
      try {
        [st.rounds, st.machines] = await Promise.all([api("/api/projects"), api("/api/project-machines")]);
        if (showToast) toast("Đã làm mới");
      } catch (e) { toast(e.message, "error"); }
      finally { st.loading = false; render(); }
    }

    const sortedChannels = (r) => (r.channels || []).map((c) => ({ c, s: schedStatus(c.scheduledUntil, r.warnDays) }))
      .sort((a, b) => RANK[a.s.key] - RANK[b.s.key] || (a.s.days ?? 1e9) - (b.s.days ?? 1e9) || a.c.name.localeCompare(b.c.name));

    function render() {
      let bad = 0, soon = 0, chTotal = 0;
      for (const r of st.rounds) for (const { s } of sortedChannels(r)) { chTotal++; if (s.key === "err") bad++; else if (s.key === "warn") soon++; }

      const head = `<div class="cv-actions">
        <button type="button" class="btn btn-secondary" id="pr-refresh">${icon("refresh")}Làm mới</button>
        <span class="cv-count muted">${st.rounds.length} dự án · ${chTotal} kênh${bad ? ` · <b style="color:var(--accent-danger)">${bad} hết lịch</b>` : ""}${soon ? ` · <b style="color:var(--accent-warning)">${soon} sắp hết</b>` : ""}</span></div>`;

      if (!st.machines.length) {
        root.innerHTML = head + `<div class="card"><div class="empty">${icon("machine")}<strong>Chưa có máy nào</strong>Máy xuất hiện sau khi bạn đăng nhập app VidMaster trên máy đó.</div></div>`;
        hydrateIcons(root); return;
      }

      const groups = st.machines.map((m) => {
        const rounds = st.rounds.filter((r) => r.machineId === m.machine_id);
        const open = !st.closed.has(m.machine_id);
        const name = m.note || m.hostname || m.machine_id;
        const chs = rounds.reduce((a, r) => a + (r.channels || []).length, 0);
        let mBad = 0, mSoon = 0;
        for (const r of rounds) for (const { s } of sortedChannels(r)) { if (s.key === "err") mBad++; else if (s.key === "warn") mSoon++; }
        const status = m.status !== "active" ? '<span class="badge badge-danger plain">License bị thu hồi</span>' : m.online ? '<span class="badge badge-success plain"><i class="cv-dot on"></i>Online</span>' : '<span class="badge plain"><i class="cv-dot"></i>Offline</span>';
        const headHtml = `<div class="cv-ghead">
          <button type="button" class="cv-gtoggle" data-toggle="${esc(m.machine_id)}" aria-expanded="${open}" aria-label="${open ? "Thu gọn" : "Mở"} ${esc(name)}">${icon("chevron")}</button>
          <div class="cv-ginfo"><div class="cv-gtitle">${icon("machine")}<strong>${esc(name)}</strong>${status}</div><div class="cv-gsub">${m.hostname && m.hostname !== name ? esc(m.hostname) : ""}</div></div>
          <div class="cv-gstats"><span><b>${rounds.length}</b> dự án</span><span><b>${chs}</b> kênh</span>${mBad ? `<span class="cv-gerr"><b>${mBad}</b> hết lịch</span>` : ""}${mSoon ? `<span class="cv-gwarn">${icon("alert")}${mSoon} sắp hết</span>` : ""}</div>
          <div class="cv-gact">${m.status === "active" ? `<button type="button" class="btn btn-primary btn-sm" data-add-r="${esc(m.machine_id)}">${icon("plus")}Thêm dự án</button>` : ""}</div></div>`;

        const body = !open ? "" : rounds.length ? rounds.map((r) => {
          const rows = sortedChannels(r).map(({ c, s }) => `<tr>
            <td><strong>${esc(c.name)}</strong></td>
            <td class="mono">${esc(c.gpmProfileId || "—")}</td>
            <td><span class="badge ${BADGE[s.key]}">${MARK[s.key]} ${esc(s.text)}</span></td>
            <td class="muted">${c.lastTask ? esc(c.lastTask) + " · " + esc(ago(c.lastTaskAt)) : "—"}</td>
            <td class="actions"><button type="button" class="btn-icon" data-edit-ch="${c.id}" data-r="${r.id}" title="Sửa">${icon("edit")}</button><button class="btn-icon" data-del-ch="${c.id}" data-r="${r.id}" title="Xóa">${icon("trash")}</button></td></tr>`).join("");
          const n = (r.channels || []).length;
          return `<div class="proj-round">
            <div class="proj-rhead">
              <div class="proj-rinfo">
                <div class="proj-rtitle">${icon("folder")}<strong>${esc(r.name)}</strong><span class="proj-count">${n} kênh</span></div>
                <div class="proj-chips"><span class="proj-chip">${icon("calendar")}${r.totalDays} ngày / vòng</span><span class="proj-chip">${icon("film")}${r.videosPerDay} video / ngày</span><span class="proj-chip">${icon("bell")}Báo khi còn ≤ ${r.warnDays} ngày</span></div>
                ${r.description ? `<div class="proj-desc">${esc(r.description)}</div>` : ""}
              </div>
              <div class="proj-actions"><button type="button" class="btn btn-secondary btn-sm" data-add-ch="${r.id}">${icon("plus")}Thêm kênh</button>
                <button type="button" class="btn-icon" data-edit-r="${r.id}" title="Sửa dự án" aria-label="Sửa dự án">${icon("edit")}</button><button type="button" class="btn-icon" data-del-r="${r.id}" title="Xóa dự án" aria-label="Xóa dự án">${icon("trash")}</button></div></div>
            ${rows ? `<div class="proj-tbl table-wrap"><table class="cv-table"><thead><tr><th>Kênh</th><th>GPM Profile</th><th>Lịch tới</th><th>Tác vụ gần nhất</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
              : `<div class="proj-empty">${icon("film")}<span>Chưa có kênh nào. Bấm “Thêm kênh” để đưa kênh vào dự án.</span></div>`}</div>`;
        }).join("") : `<div class="cv-gempty">${icon("folder")}<div><strong>Máy này chưa có dự án nào</strong><span>Bấm “Thêm dự án” để tạo dự án đầu tiên cho máy này.</span></div></div>`;
        return `<section class="card cv-group${open ? "" : " closed"}">${headHtml}${body}</section>`;
      }).join("");

      root.innerHTML = head + groups;
      hydrateIcons(root);
    }

    // Đọc giá trị các ô trong hộp thoại đang mở (gọi TRƯỚC khi hộp thoại đóng)
    const field = (w, id) => w.querySelector("#" + id).value;

    async function roundDialog(r, machineId) {
      const mid = r ? r.machineId : machineId;
      const mach = st.machines.find((x) => x.machine_id === mid);
      const body = await dialog({ title: r ? "Sửa dự án" : "Thêm dự án", ok: r ? "Lưu" : "Tạo", body: `
        <div class="form-group"><label>Tên dự án *</label><input type="text" id="pr-name" maxlength="100" value="${esc(r?.name || "")}" placeholder="vd: Lofi đợt 1"></div>
        <div class="form-group"><label>Máy chạy</label><input type="text" value="${esc(mach ? mach.note || mach.hostname || mach.machine_id : mid)}" disabled></div>
        <div class="form-row"><div class="form-group"><label>Số ngày mỗi vòng</label><input id="pr-days" type="number" min="1" max="365" value="${r?.totalDays ?? 19}"></div>
          <div class="form-group"><label>Video mỗi ngày / kênh</label><input id="pr-per" type="number" min="1" max="100" value="${r?.videosPerDay ?? 3}"></div></div>
        <div class="form-group"><label>Báo khi lịch còn ≤ (ngày)</label><input id="pr-warn" type="number" min="0" max="30" value="${r?.warnDays ?? 1}"></div>
        <div class="form-group"><label>Ghi chú</label><textarea id="pr-desc" rows="2" maxlength="500">${esc(r?.description || "")}</textarea></div>`,
        read: (w) => ({ name: field(w, "pr-name").trim(), machineId: mid, totalDays: parseInt(field(w, "pr-days"), 10) || 19, videosPerDay: parseInt(field(w, "pr-per"), 10) || 3, warnDays: Math.max(0, parseInt(field(w, "pr-warn"), 10) || 0), description: field(w, "pr-desc") }),
        validate: (v) => (v.name ? "" : "Tên dự án không được để trống") });
      if (!body) return;
      try { await api(r ? `/api/projects/${r.id}` : "/api/projects", { method: r ? "PUT" : "POST", body: JSON.stringify(body) }); toast(r ? "Đã cập nhật" : "Đã tạo dự án"); load(); }
      catch (e) { toast(e.message, "error"); }
    }

    async function channelDialog(rid, c) {
      const body = await dialog({ title: c ? "Sửa kênh" : "Thêm kênh", ok: c ? "Lưu" : "Thêm", body: `
        <div class="form-group"><label>Tên kênh * <span class="hint">(đúng tên kênh trên máy)</span></label><input type="text" id="pc-name" maxlength="100" value="${esc(c?.name || "")}"></div>
        <div class="form-group"><label>GPM Profile ID</label><input type="text" id="pc-gpm" maxlength="100" value="${esc(c?.gpmProfileId || "")}"></div>`,
        read: (w) => ({ name: field(w, "pc-name").trim(), gpmProfileId: field(w, "pc-gpm").trim() }),
        validate: (v) => (v.name ? "" : "Tên kênh không được để trống") });
      if (!body) return;
      try { await api(c ? `/api/projects/${rid}/channels/${c.id}` : `/api/projects/${rid}/channels`, { method: c ? "PUT" : "POST", body: JSON.stringify(body) }); toast(c ? "Đã cập nhật" : "Đã thêm kênh"); load(); }
      catch (e) { toast(e.message, "error"); }
    }

    root.addEventListener("click", async (e) => {
      const q = (s) => e.target.closest(s);
      const rid = (el) => Number(el.dataset.r || el.dataset.addCh || el.dataset.editR || el.dataset.delR);
      const round = (id) => st.rounds.find((x) => x.id === id);
      let el;
      if (q("#pr-refresh")) return load(true);
      if ((el = q("[data-add-r]"))) return roundDialog(null, el.dataset.addR);
      if ((el = q("[data-edit-r]"))) return roundDialog(round(Number(el.dataset.editR)));
      if ((el = q("[data-del-r]"))) {
        const r = round(Number(el.dataset.delR));
        if (!r || !(await confirmDialog({ title: "Xóa dự án?", message: `Xóa dự án <b>${esc(r.name)}</b> và ${r.channels.length} kênh trong đó?`, confirmText: "Xóa" }))) return;
        try { await api(`/api/projects/${r.id}`, { method: "DELETE" }); toast("Đã xóa dự án"); load(); } catch (err) { toast(err.message, "error"); }
        return;
      }
      if ((el = q("[data-add-ch]"))) return channelDialog(Number(el.dataset.addCh), null);
      if ((el = q("[data-edit-ch]"))) { const r = round(Number(el.dataset.r)); return channelDialog(r.id, r.channels.find((c) => c.id === Number(el.dataset.editCh))); }
      if ((el = q("[data-del-ch]"))) {
        const r = round(Number(el.dataset.r)), c = r.channels.find((x) => x.id === Number(el.dataset.delCh));
        if (!c || !(await confirmDialog({ title: "Xóa kênh?", message: `Xóa kênh <b>${esc(c.name)}</b> khỏi dự án?`, confirmText: "Xóa" }))) return;
        try { await api(`/api/projects/${r.id}/channels/${c.id}`, { method: "DELETE" }); toast("Đã xóa kênh"); load(); } catch (err) { toast(err.message, "error"); }
        return;
      }
      if ((el = q("[data-toggle]"))) { const k = el.dataset.toggle; st.closed.has(k) ? st.closed.delete(k) : st.closed.add(k); render(); }
    });

    render(); load();
    const timer = setInterval(() => { if (!document.hidden && root.offsetParent !== null) load(); }, 30000);
    return { reload: load, destroy: () => clearInterval(timer) };
  }

  window.ProjectsView = { mount, schedStatus };
})();
