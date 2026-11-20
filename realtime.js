// Đẩy tín hiệu "cấu hình kênh đã đổi" tới web (trình duyệt) và app (máy chạy kênh).
//
// Chỉ gửi TÍN HIỆU, không gửi dữ liệu: bên nhận tự gọi lại API HTTP có sẵn (có xác thực, phân quyền, ETag), nên
// không có đường dữ liệu thứ hai nào để lệch hay lộ. Tín hiệu bị mất (đứt mạng) thì bên nhận vẫn tự hỏi lại định kỳ.
//
//  - Trình duyệt: WebSocket /ws/web. JWT gửi trong TIN NHẮN ĐẦU TIÊN (không đặt trên URL vì URL nằm trong log của proxy).
//    Nhận tín hiệu của kênh thuộc mình, hoặc của mọi kênh nếu có quyền xem tất cả.
//  - App: đi qua kết nối giám sát sẵn có (monitor.js), tín hiệu gửi tới đúng máy của kênh.
//
// Giữ nhẹ cho server: socket nhàn rỗi gần như không tốn gì; thứ tốn là bên nhận nạp lại dữ liệu, nên tín hiệu được GỘP
// (nhiều thay đổi sát nhau -> một tín hiệu), GỬI ĐÚNG NGƯỜI, và tiến độ video bị GIỚI HẠN tần suất.

const { WebSocketServer } = require("ws");

const HEARTBEAT_MS = 30_000;
const AUTH_TIMEOUT_MS = 5_000;   // chưa gửi JWT trong thời gian này thì ngắt
const MAX_UNAUTH = 200;          // số kết nối chưa xác thực tối đa cùng lúc
const MAX_PER_USER = 10;         // số tab mở cùng lúc của một người dùng
const COALESCE_MS = 250;         // nhiều thay đổi liên tiếp (nhập Excel, sửa hàng loạt) gộp thành một tín hiệu
const PROGRESS_MIN_MS = 5_000;   // tiến độ video (đổi liên tục khi app đang chạy): tối đa 1 tín hiệu / người dùng / khoảng này

module.exports = function createRealtime({ verifyUserToken, canReadAll, notifyMachine, log = console, coalesceMs = COALESCE_MS, progressMinMs = PROGRESS_MIN_MS, authTimeoutMs = AUTH_TIMEOUT_MS, now = () => Date.now() }) {
  const clients = new Set(); // đã xác thực: { ws, userId, all }
  let unauth = 0;
  let pending = new Map();   // userId -> Set(machineId)
  let timer = null;
  const lastProgress = new Map(); // userId -> { at, timer }

  const sendWeb = (match) => {
    for (const c of clients) {
      if (c.ws.readyState !== 1 || !match(c)) continue;
      try { c.ws.send('{"type":"channels-changed"}'); } catch { /* socket đang đóng */ }
    }
  };

  function flush() {
    timer = null;
    const batch = pending; pending = new Map();
    if (!batch.size) return;
    sendWeb((c) => c.all || batch.has(c.userId)); // trình duyệt: chủ kênh và người xem tất cả
    const machines = new Set();
    for (const set of batch.values()) for (const m of set) if (m) machines.add(m);
    for (const m of machines) { try { notifyMachine(m); } catch (e) { log.error("notify máy:", e?.message || e); } }
  }

  /** Gọi sau mỗi lần ghi cấu hình kênh. machineIds: máy bị ảnh hưởng (kể cả máy cũ khi chuyển máy). */
  function changed(userId, ...machineIds) {
    const key = Number(userId) || 0;
    if (!pending.has(key)) pending.set(key, new Set());
    for (const m of machineIds) if (m) pending.get(key).add(String(m));
    if (!timer) { timer = setTimeout(flush, coalesceMs); timer.unref?.(); }
  }

  /**
   * Tiến độ video do app ghi (số đã đăng, lỗi...). Chỉ báo trình duyệt, KHÔNG báo lại app (chính app vừa ghi).
   * Giới hạn tần suất, nhưng luôn có một tín hiệu cuối cùng sau khoảng nghỉ để web không bị kẹt ở số cũ.
   */
  function progress(userId) {
    const key = Number(userId) || 0;
    const st = lastProgress.get(key) || { at: 0, timer: null };
    lastProgress.set(key, st);
    const send = () => { st.at = now(); st.timer = null; sendWeb((c) => c.all || c.userId === key); };
    const wait = st.at + progressMinMs - now();
    if (wait <= 0) return send();
    if (!st.timer) { st.timer = setTimeout(send, wait); st.timer.unref?.(); }
  }

  function attach(httpServer) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    httpServer.on("upgrade", (req, socket, head) => {
      let u;
      try { u = new URL(req.url, "http://x"); } catch { return; }
      if (u.pathname !== "/ws/web") return; // đường khác (vd /ws/agent) do monitor.js xử lý
      if (unauth >= MAX_UNAUTH) { try { socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n"); } catch { /* ignore */ } return socket.destroy(); }
      wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws));
    });

    function onConnection(ws) {
      unauth++;
      let client = null, settled = false;
      const settle = () => { if (!settled) { settled = true; unauth--; } };
      const authTimer = setTimeout(() => { if (!client) ws.close(4001, "auth timeout"); }, authTimeoutMs);
      ws.isAlive = true;
      ws.on("pong", () => { ws.isAlive = true; });
      const gone = () => { clearTimeout(authTimer); settle(); if (client) clients.delete(client); };
      ws.on("close", gone);
      ws.on("error", gone);
      ws.on("message", async (raw) => {
        if (client) return; // sau khi xác thực, trình duyệt không gửi gì lên
        let msg; try { msg = JSON.parse(raw.toString()); } catch { return ws.close(4002, "bad json"); }
        if (!msg || msg.type !== "auth" || typeof msg.token !== "string") return ws.close(4002, "auth required");
        try {
          const user = await verifyUserToken(msg.token);
          if (!user) return ws.close(4003, "unauthorized");
          let mine = 0; for (const c of clients) if (c.userId === user.id) mine++;
          if (mine >= MAX_PER_USER) return ws.close(4004, "too many tabs");
          client = { ws, userId: user.id, all: !!(await canReadAll(user)) };
          clients.add(client); clearTimeout(authTimer); settle();
          ws.send('{"type":"hello"}');
        } catch (e) { log.error("ws/web auth:", e?.message || e); ws.close(1011, "server error"); }
      });
    }

    const pinger = setInterval(() => {
      for (const ws of wss.clients) {
        if (!ws.isAlive) { try { ws.terminate(); } catch { /* ignore */ } continue; }
        ws.isAlive = false; try { ws.ping(); } catch { /* ignore */ }
      }
    }, HEARTBEAT_MS);
    pinger.unref?.();
    httpServer.on("close", () => { clearInterval(pinger); wss.close(); });
  }

  return { attach, changed, progress, _clients: clients };
};
