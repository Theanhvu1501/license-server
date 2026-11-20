/* Chuông thông báo cạnh avatar: số chưa đọc, danh sách, bấm vào để xem chi tiết.
   Dữ liệu từ app đi qua esc() trước khi chèn vào HTML. */
(function () {
  const POLL_MS = 30000;
  const LEVEL = {
    error: { icon: "alert", label: "Lỗi" },
    warning: { icon: "alert", label: "Cảnh báo" },
    success: { icon: "checkCircle", label: "Thành công" },
    info: { icon: "info", label: "Thông tin" },
  };
  const KIND = { channel: "Kênh", upload: "Upload", render: "Render", run: "Lượt chạy", error: "Lỗi" }; // "render" giữ lại để đọc được thông báo cũ

  window.Notifications = {
    mount(el, { onOpenMonitor } = {}) {
      const st = { items: [], alerts: [], seen: 0, unread: 0, open: false, tab: "events", topId: null, busy: false, more: true };
      el.classList.add("notif");
      el.innerHTML = `
        <button type="button" class="bell-trigger" aria-haspopup="dialog" aria-expanded="false" aria-label="Thông báo">
          ${icon("bell")}<span class="bell-badge hidden"></span>
        </button>
        <div class="notif-panel" role="dialog" aria-label="Thông báo">
          <div class="notif-head"><strong>Thông báo</strong><button type="button" class="btn-link" data-a="read">Đánh dấu đã đọc</button></div>
          <div class="notif-tabs">
            <button type="button" data-tab="events" class="active">Sự kiện</button>
            <button type="button" data-tab="alerts">Cảnh báo hiện tại<span class="n hidden"></span></button>
          </div>
          <div class="notif-list"></div>
          <div class="notif-foot"></div>
        </div>`;
      const q = (s) => el.querySelector(s);

      // ----- modal chi tiết (tạo một lần) -----
      function ensureDetail() {
        if (document.getElementById("notif-modal")) return;
        document.body.insertAdjacentHTML("beforeend", `
          <div class="modal" id="notif-modal"><div class="modal-content" role="dialog" aria-modal="true" aria-labelledby="nd-title">
            <div class="modal-header"><div class="modal-icon" id="nd-icon"></div>
              <div class="modal-titles"><h3 id="nd-title"></h3><p id="nd-sub"></p></div>
              <button type="button" class="modal-close" id="nd-x" aria-label="Đóng">${icon("x")}</button></div>
            <div class="modal-body"><div class="nd-msg" id="nd-msg"></div><div class="nd-fields" id="nd-fields"></div></div>
            <div class="modal-footer"><button type="button" class="btn btn-secondary" id="nd-close">Đóng</button>
              <button type="button" class="btn btn-primary" id="nd-go">Xem trong Giám sát</button></div>
          </div></div>`);
        document.getElementById("nd-x").onclick = document.getElementById("nd-close").onclick = () => closeModal("notif-modal");
      }
      function showDetail(it) {
        ensureDetail();
        const lv = LEVEL[it.level || it.severity] || LEVEL.info;
        const g = (id) => document.getElementById(id);
        const cls = it.level || it.severity || "info";
        g("nd-icon").className = "modal-icon " + (cls === "error" ? "danger" : cls === "success" ? "success" : "");
        g("nd-icon").innerHTML = icon(lv.icon);
        g("nd-title").textContent = it.title || lv.label;
        g("nd-sub").textContent = it.created_at ? `${fmtDate(it.created_at)} · ${timeAgo(it.created_at)}` : "Cảnh báo đang diễn ra";
        g("nd-msg").textContent = it.message || it.detail || "";
        const rows = [
          ["Mức độ", lv.label], ["Máy", it.machine_name || it.machineName], ["Kênh", it.channel],
          ["Loại", KIND[it.kind] || it.kind], ["Thời gian", it.created_at ? fmtDate(it.created_at) : ""],
        ].filter(([, v]) => v);
        g("nd-fields").innerHTML = rows.map(([k, v]) => `<div class="meta-row"><span class="l">${esc(k)}</span><span class="v">${esc(v)}</span></div>`).join("");
        g("nd-go").onclick = () => { closeModal("notif-modal"); setOpen(false); onOpenMonitor?.(it); };
        g("nd-go").classList.toggle("hidden", !onOpenMonitor);
        openModal("notif-modal");
      }

      // ----- vẽ -----
      function row(it) {
        const lv = LEVEL[it.level] || LEVEL.info;
        const unread = it.id > st.seen;
        return `<button type="button" class="notif-item ${unread ? "unread" : ""}" data-id="${it.id}">
          <span class="alert-ico ${esc(it.level)}">${icon(lv.icon)}</span>
          <span class="body"><span class="t">${esc(it.message)}</span>
            <span class="w">${esc(it.machine_name)}${it.channel ? ` · ${esc(it.channel)}` : ""} · ${esc(timeAgo(it.created_at))}</span></span>
          ${unread ? '<span class="udot" aria-label="Chưa đọc"></span>' : ""}</button>`;
      }
      function alertRow(a, i) {
        return `<button type="button" class="notif-item" data-alert="${i}">
          <span class="alert-ico ${esc(a.severity)}">${icon(a.severity === "error" ? "alert" : "bell")}</span>
          <span class="body"><span class="t">${esc(a.title)}${a.channel ? ` · ${esc(a.channel)}` : ""}</span>
            <span class="w">${esc(a.detail)}</span></span></button>`;
      }
      function render() {
        const badge = q(".bell-badge");
        badge.textContent = st.unread > 99 ? "99+" : String(st.unread);
        badge.classList.toggle("hidden", !st.unread);
        q(".bell-trigger").setAttribute("aria-label", st.unread ? `Thông báo, ${st.unread} chưa đọc` : "Thông báo");
        const an = q('.notif-tabs .n');
        an.textContent = st.alerts.length;
        an.classList.toggle("hidden", !st.alerts.length);
        q(".notif-tabs").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.tab === st.tab));
        q('[data-a="read"]').classList.toggle("hidden", !st.unread || st.tab !== "events");

        const list = q(".notif-list"), foot = q(".notif-foot");
        if (st.tab === "events") {
          list.innerHTML = st.items.length ? st.items.map(row).join("")
            : `<div class="empty small">${icon("bell")}<strong>Chưa có thông báo</strong>Khi một kênh chạy xong sẽ báo bao nhiêu video thành công, bao nhiêu lỗi.</div>`;
          foot.innerHTML = st.items.length && st.more ? '<button type="button" class="btn-link" data-a="more">Xem thêm</button>' : "";
        } else {
          list.innerHTML = st.alerts.length ? st.alerts.map(alertRow).join("")
            : `<div class="empty small">${icon("checkCircle")}<strong>Mọi thứ đang ổn</strong>Không có cảnh báo nào.</div>`;
          foot.innerHTML = "";
        }
      }

      async function load({ quiet = false } = {}) {
        if (st.busy) return;
        st.busy = true;
        try {
          const d = await api("/api/monitor/notifications?limit=30");
          const fresh = st.topId === null ? [] : d.items.filter((i) => i.id > st.topId && i.id > d.seen_id && (i.level === "error" || i.level === "warning"));
          st.items = d.items; st.alerts = d.alerts; st.seen = d.seen_id; st.unread = d.unread; st.more = d.items.length >= 30;
          st.topId = Math.max(st.topId ?? 0, d.items[0]?.id ?? 0);
          render();
          // Có lỗi mới trong lúc đang xem trang: báo nhanh để khỏi bỏ lỡ
          if (!quiet) for (const f of fresh.slice(0, 2)) toast(`${f.machine_name}: ${f.message}`, f.level === "error" ? "error" : "success");
        } catch { /* mất mạng tạm thời: giữ nguyên danh sách cũ */ }
        finally { st.busy = false; }
      }

      async function markRead() {
        if (!st.unread) return;
        const upTo = st.items[0]?.id;
        st.seen = Math.max(st.seen, upTo || 0); st.unread = 0; render();
        try { await api("/api/monitor/notifications/seen", { method: "POST", body: JSON.stringify({ upTo }) }); } catch { /* lần poll sau sẽ đồng bộ lại */ }
      }

      function setOpen(open) {
        if (open === st.open) return;
        st.open = open;
        el.classList.toggle("open", open);
        q(".bell-trigger").setAttribute("aria-expanded", String(open));
        if (open) load({ quiet: true });
        else markRead(); // đóng bảng là coi như đã xem
      }

      el.addEventListener("click", async (e) => {
        if (e.target.closest(".bell-trigger")) return setOpen(!st.open);
        const tab = e.target.closest(".notif-tabs [data-tab]");
        if (tab) { st.tab = tab.dataset.tab; return render(); }
        const a = e.target.closest("[data-a]");
        if (a?.dataset.a === "read") return markRead();
        if (a?.dataset.a === "more") {
          try {
            const d = await api(`/api/monitor/notifications?limit=30&before=${st.items.at(-1).id}`);
            st.items = st.items.concat(d.items); st.more = d.items.length >= 30; render();
          } catch (err) { toast(err.message, "error"); }
          return;
        }
        const it = e.target.closest(".notif-item");
        if (!it) return;
        if (it.dataset.alert !== undefined) return showDetail({ ...st.alerts[Number(it.dataset.alert)] });
        const item = st.items.find((x) => String(x.id) === it.dataset.id);
        if (item) { showDetail(item); if (item.id > st.seen) { st.seen = item.id; st.unread = st.items.filter((x) => x.id > st.seen).length; render(); api("/api/monitor/notifications/seen", { method: "POST", body: JSON.stringify({ upTo: item.id }) }).catch(() => {}); } }
      });
      document.addEventListener("click", (e) => { if (st.open && !el.contains(e.target) && !e.target.closest("#notif-modal")) setOpen(false); });
      el.addEventListener("keydown", (e) => { if (e.key === "Escape" && st.open) { e.stopPropagation(); setOpen(false); q(".bell-trigger").focus(); } });

      render();
      load({ quiet: true });
      setInterval(() => { if (!document.hidden) load(); }, POLL_MS);
      return { reload: () => load({ quiet: true }) };
    },
  };
})();
