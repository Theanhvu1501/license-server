const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const WebSocket = require("ws");
const createRealtime = require("../realtime");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Máy chủ thật trên cổng ngẫu nhiên + realtime.js thật; chỉ phần xác thực và danh sách máy là giả.
async function boot(over = {}) {
  const notified = [];
  const users = { tokA: { id: 1, role: "user" }, tokB: { id: 2, role: "user" }, tokAdmin: { id: 9, role: "admin" } };
  const rt = createRealtime({
    verifyUserToken: async (t) => users[t] || null,
    canReadAll: async (u) => u.role === "admin",
    notifyMachine: (m) => notified.push(m),
    coalesceMs: 30, progressMinMs: 200, authTimeoutMs: 150, log: { error() {} }, ...over,
  });
  const server = http.createServer();
  rt.attach(server);
  await new Promise((r) => server.listen(0, r));
  const url = `ws://127.0.0.1:${server.address().port}/ws/web`;
  const conns = [];
  async function client(token, { auth = true } = {}) {
    const msgs = []; let closed = null;
    const ws = new WebSocket(url);
    conns.push(ws);
    ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
    ws.on("close", (code) => { closed = code; });
    await new Promise((r, j) => { ws.on("open", r); ws.on("error", j); });
    if (auth) ws.send(JSON.stringify({ type: "auth", token }));
    return { ws, msgs, closed: () => closed, count: (type) => msgs.filter((m) => m.type === type).length };
  }
  const stop = async () => { for (const w of conns) try { w.terminate(); } catch {} await new Promise((r) => server.close(r)); };
  return { rt, notified, client, stop };
}

test("xác thực bằng tin nhắn đầu tiên: token đúng nhận hello, token sai bị đóng 4003", async () => {
  const { client, stop } = await boot();
  const ok = await client("tokA"); await wait(80);
  assert.equal(ok.count("hello"), 1);
  const bad = await client("khong-hop-le"); await wait(80);
  assert.equal(bad.closed(), 4003);
  await stop();
});

test("không gửi token trong thời gian cho phép thì bị ngắt (không giữ socket treo)", async () => {
  const { client, stop } = await boot();
  const idle = await client(null, { auth: false }); await wait(300);
  assert.equal(idle.closed(), 4001);
  await stop();
});

test("tín hiệu chỉ tới đúng người: chủ kênh nhận, người khác không, admin (xem tất cả) nhận", async () => {
  const { rt, client, stop } = await boot();
  const a = await client("tokA"), b = await client("tokB"), admin = await client("tokAdmin"); await wait(80);
  rt.changed(1, "MACHINE-1"); await wait(120);
  assert.equal(a.count("channels-changed"), 1);
  assert.equal(b.count("channels-changed"), 0, "người dùng khác không được biết");
  assert.equal(admin.count("channels-changed"), 1);
  await stop();
});

test("nhiều thay đổi sát nhau gộp thành MỘT tín hiệu, máy được báo đúng một lần", async () => {
  const { rt, client, notified, stop } = await boot();
  const a = await client("tokA"); await wait(80);
  for (let i = 0; i < 50; i++) rt.changed(1, "M1", i % 2 ? "M2" : "M1");
  await wait(150);
  assert.equal(a.count("channels-changed"), 1);
  assert.deepEqual([...notified].sort(), ["M1", "M2"]);
  await stop();
});

test("tiến độ video: giới hạn tần suất nhưng luôn có tín hiệu cuối, và không báo lại app", async () => {
  const { rt, client, notified, stop } = await boot();
  const a = await client("tokA"); await wait(80);
  for (let i = 0; i < 30; i++) rt.progress(1);
  await wait(60);
  assert.equal(a.count("channels-changed"), 1, "lần đầu gửi ngay, các lần sau bị giữ lại");
  await wait(320);
  assert.equal(a.count("channels-changed"), 2, "sau khoảng nghỉ có đúng một tín hiệu cuối, web không bị kẹt ở số cũ");
  assert.equal(notified.length, 0, "tiến độ do app ghi nên không báo ngược về app");
  await stop();
});

test("giới hạn số tab mở cùng lúc của một người dùng", async () => {
  const { client, stop } = await boot();
  const tabs = [];
  for (let i = 0; i < 10; i++) tabs.push(await client("tokA"));
  await wait(120);
  const extra = await client("tokA"); await wait(120);
  assert.equal(extra.closed(), 4004);
  assert.equal(tabs.filter((t) => t.closed() !== null).length, 0);
  await stop();
});

test("socket đóng thì được dọn khỏi danh sách (không rò bộ nhớ)", async () => {
  const { rt, client, stop } = await boot();
  const a = await client("tokA"); await wait(80);
  assert.equal(rt._clients.size, 1);
  a.ws.close(); await wait(100);
  assert.equal(rt._clients.size, 0);
  await stop();
});

test("đường khác /ws/web không bị realtime.js đụng tới (để monitor.js xử lý /ws/agent)", async () => {
  const rt = createRealtime({ verifyUserToken: async () => null, canReadAll: async () => false, notifyMachine() {}, log: { error() {} } });
  const server = http.createServer();
  let handled = false;
  server.on("upgrade", (req, socket) => { if (req.url === "/ws/agent") handled = true; socket.destroy(); });
  rt.attach(server);
  await new Promise((r) => server.listen(0, r));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws/agent`);
  ws.on("error", () => {});
  await wait(150);
  assert.equal(handled, true);
  ws.terminate();
  await new Promise((r) => server.close(r));
});
