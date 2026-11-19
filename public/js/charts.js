/* Biểu đồ SVG nhỏ gọn, không phụ thuộc thư viện ngoài. Mọi chuỗi chèn vào đều đi qua esc(). */
(function () {
  const C = {
    ok: "#51cf66", warn: "#fcc419", err: "#ff6b6b", off: "#64748b", brand: "#fa6e03", purple: "#b197fc",
    grid: "rgba(148,163,184,.14)", text: "#94a3b8",
  };
  const fmt = (v) => Number(v || 0).toLocaleString("vi-VN");
  const short = (v) => {
    const n = Math.abs(v);
    if (n >= 1e9) return (v / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
    if (n >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (n >= 1e4) return Math.round(v / 1e3) + "K";
    if (n >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
    return String(Math.round(v));
  };
  // "2026-06-15" -> "15/06"
  const dm = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
  // Làm tròn trần trục Y lên số "đẹp" (1, 2, 5 × 10^k)
  function niceMax(v) {
    if (v <= 0) return 4;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    const f = v / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  }

  /** Vòng tròn chia phần. parts: [{label, value, color}]. center: chữ lớn ở giữa. */
  function donut(parts, { size = 168, center = "", sub = "" } = {}) {
    const total = parts.reduce((s, p) => s + p.value, 0);
    const R = size / 2 - 14, cx = size / 2, cy = size / 2, sw = 18, L = 2 * Math.PI * R;
    let acc = 0;
    const segs = total ? parts.filter((p) => p.value > 0).map((p) => {
      const len = (p.value / total) * L;
      const g = `<circle cx="${cx}" cy="${cy}" r="${R}" fill="none" stroke="${p.color}" stroke-width="${sw}" stroke-dasharray="${Math.max(0, len - 2)} ${L - Math.max(0, len - 2)}" stroke-dashoffset="${-acc}" transform="rotate(-90 ${cx} ${cy})"><title>${esc(p.label)}: ${fmt(p.value)}</title></circle>`;
      acc += len;
      return g;
    }).join("") : "";
    return `<svg class="ch-donut" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img" aria-label="${esc(center)} ${esc(sub)}">
      <circle cx="${cx}" cy="${cy}" r="${R}" fill="none" stroke="rgba(148,163,184,.12)" stroke-width="${sw}"/>${segs}
      <text x="${cx}" y="${cy + 2}" text-anchor="middle" class="ch-big">${esc(center)}</text>
      <text x="${cx}" y="${cy + 20}" text-anchor="middle" class="ch-sub">${esc(sub)}</text></svg>`;
  }

  /** Cột chồng theo ngày. series: [{key, label, color}], rows: [{day, <key>: n}]. */
  function stackedBars(rows, series, { height = 190 } = {}) {
    const W = 560, H = height, pl = 34, pr = 8, pt = 10, pb = 24;
    const iw = W - pl - pr, ih = H - pt - pb;
    const totals = rows.map((r) => series.reduce((s, k) => s + (r[k.key] || 0), 0));
    const max = niceMax(Math.max(...totals, 0));
    const bw = Math.min(34, (iw / rows.length) * 0.62);
    const step = iw / rows.length;
    const ticks = [0, 0.5, 1].map((f) => Math.round(max * f));
    const grid = ticks.map((t) => { const y = pt + ih - (t / max) * ih; return `<line x1="${pl}" x2="${W - pr}" y1="${y}" y2="${y}" stroke="${C.grid}"/><text x="${pl - 6}" y="${y + 3}" text-anchor="end" class="ch-ax">${short(t)}</text>`; }).join("");
    const every = rows.length > 16 ? 3 : rows.length > 9 ? 2 : 1;
    const bars = rows.map((r, i) => {
      const x = pl + i * step + (step - bw) / 2;
      let y = pt + ih;
      const parts = series.map((k) => {
        const h = ((r[k.key] || 0) / max) * ih;
        if (h <= 0) return "";
        y -= h;
        return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="${k.color}" rx="2"/>`;
      }).join("");
      const tip = `${dm(r.day)}: ` + series.map((k) => `${k.label} ${fmt(r[k.key] || 0)}`).join(" · ");
      const lab = i % every === 0 || i === rows.length - 1 ? `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 7}" text-anchor="middle" class="ch-ax">${dm(r.day)}</text>` : "";
      return `<g><title>${esc(tip)}</title><rect x="${(pl + i * step).toFixed(1)}" y="${pt}" width="${step.toFixed(1)}" height="${ih}" fill="transparent"/>${parts}${lab}</g>`;
    }).join("");
    const empty = totals.every((t) => t === 0) ? `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" class="ch-ax">Chưa có dữ liệu trong khoảng này</text>` : "";
    return `<svg class="ch-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Biểu đồ cột theo ngày">${grid}${bars}${empty}</svg>`;
  }

  /** Đường + vùng tô. points: [{day, v}]. */
  function area(points, { height = 190, color = C.brand, unit = "" } = {}) {
    const W = 560, H = height, pl = 40, pr = 10, pt = 12, pb = 24;
    const iw = W - pl - pr, ih = H - pt - pb;
    const vals = points.map((p) => p.v);
    const max = niceMax(Math.max(...vals, 0));
    const x = (i) => pl + (points.length === 1 ? iw / 2 : (i / (points.length - 1)) * iw);
    const y = (v) => pt + ih - (v / max) * ih;
    const ticks = [0, 0.5, 1].map((f) => Math.round(max * f));
    const grid = ticks.map((t) => `<line x1="${pl}" x2="${W - pr}" y1="${y(t)}" y2="${y(t)}" stroke="${C.grid}"/><text x="${pl - 6}" y="${y(t) + 3}" text-anchor="end" class="ch-ax">${short(t)}</text>`).join("");
    const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
    const fill = points.length > 1 ? `${line} L${x(points.length - 1).toFixed(1)},${pt + ih} L${x(0).toFixed(1)},${pt + ih} Z` : "";
    const id = "ga" + Math.random().toString(36).slice(2, 8);
    const every = points.length > 16 ? 3 : points.length > 9 ? 2 : 1;
    const dots = points.map((p, i) => `<g><title>${esc(`${dm(p.day)}: ${fmt(p.v)}${unit}`)}</title><circle cx="${x(i).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="${points.length > 20 ? 2 : 3.5}" fill="${color}" stroke="#151b23" stroke-width="1.5"/>${i % every === 0 || i === points.length - 1 ? `<text x="${x(i).toFixed(1)}" y="${H - 7}" text-anchor="middle" class="ch-ax">${dm(p.day)}</text>` : ""}</g>`).join("");
    return `<svg class="ch-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Biểu đồ đường theo ngày">
      <defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".35"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>
      ${grid}${fill ? `<path d="${fill}" fill="url(#${id})"/>` : ""}<path d="${line}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>${dots}</svg>`;
  }

  /** Thanh ngang. rows: [{label, sub, value, color}]. */
  function hbars(rows, { fmtValue = fmt } = {}) {
    const max = Math.max(...rows.map((r) => r.value), 1);
    return `<div class="hbars">${rows.map((r) => `
      <div class="hbar"><div class="hb-top"><span class="hb-l" title="${esc(r.label)}">${esc(r.label)}</span><span class="hb-v num">${esc(fmtValue(r.value))}</span></div>
        <div class="hb-track"><i style="width:${Math.max(2, (r.value / max) * 100)}%;background:${r.color || C.brand}"></i></div>${r.sub ? `<div class="hb-s">${esc(r.sub)}</div>` : ""}</div>`).join("")}</div>`;
  }

  window.Charts = { C, donut, stackedBars, area, hbars, fmt, short };
})();
