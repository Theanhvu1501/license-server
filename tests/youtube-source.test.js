const test = require("node:test");
const assert = require("node:assert/strict");
const YT = require("../youtube-source");

test("parseChannelRef: nhận @handle, link, UC id; từ chối rác", () => {
  assert.deepEqual(YT.parseChannelRef("@abc_def"), { type: "handle", value: "@abc_def" });
  assert.deepEqual(YT.parseChannelRef("abc_def"), { type: "handle", value: "@abc_def" });
  assert.deepEqual(YT.parseChannelRef("https://www.youtube.com/@Kenh.Nguon/videos"), { type: "handle", value: "@Kenh.Nguon" });
  assert.deepEqual(YT.parseChannelRef("youtube.com/channel/UCk1GqpDKtoFGB2P13abcdef"), { type: "id", value: "UCk1GqpDKtoFGB2P13abcdef" });
  assert.deepEqual(YT.parseChannelRef("UCk1GqpDKtoFGB2P13abcdef"), { type: "id", value: "UCk1GqpDKtoFGB2P13abcdef" });
  for (const bad of ["", "  ", "a", "x".repeat(300), "https://example.com/@a", null, undefined]) assert.equal(YT.parseChannelRef(bad), null, String(bad));
});

test("videoIdOf + pickNewUrls: so trùng theo videoId, không theo dạng URL; giữ thứ tự; bỏ trùng nội bộ", () => {
  assert.equal(YT.videoIdOf("https://youtu.be/AAAAAAAAAAA?t=3"), "AAAAAAAAAAA");
  assert.equal(YT.videoIdOf("https://www.youtube.com/shorts/BBBBBBBBBBB"), "BBBBBBBBBBB");
  assert.equal(YT.videoIdOf("clip.mp4"), null);
  const out = YT.pickNewUrls(["https://youtu.be/AAAAAAAAAAA"], ["https://www.youtube.com/watch?v=AAAAAAAAAAA", "https://www.youtube.com/watch?v=CCCCCCCCCCC", "https://youtu.be/CCCCCCCCCCC", "https://www.youtube.com/watch?v=DDDDDDDDDDD"]);
  assert.deepEqual(out, ["https://www.youtube.com/watch?v=CCCCCCCCCCC", "https://www.youtube.com/watch?v=DDDDDDDDDDD"]);
});

test("parseDuration: PT1H2M3S -> giây; rác -> 0", () => {
  assert.equal(YT.parseDuration("PT1H2M3S"), 3723);
  assert.equal(YT.parseDuration("PT45S"), 45);
  assert.equal(YT.parseDuration("PT10M"), 600);
  assert.equal(YT.parseDuration(undefined), 0);
});

test("validKey: chỉ nhận định dạng API key hợp lý", () => {
  assert.ok(YT.validKey("AIzaSyD" + "a".repeat(32)));
  for (const bad of ["", "ngan", "co khoang trang " + "a".repeat(20), "a".repeat(81), "chứa-tiếng-việt-" + "a".repeat(20), null, 123]) assert.equal(YT.validKey(bad), false, String(bad));
});

test("scrub: che API key và mọi chuỗi giống key khỏi thông báo lỗi", () => {
  const key = "AIzaSyD" + "x".repeat(32);
  assert.ok(!YT.scrub(`GET https://x/?key=${key} bị lỗi`, key).includes(key));
  assert.ok(!YT.scrub("lỗi AIza" + "y".repeat(35), "khac").includes("AIzayyy"));
  assert.ok(YT.scrub("a".repeat(2000), "k").length <= 300);
});

// ---------- fetchSourceVideos với YouTube giả ----------
const KEY = "AIzaSy" + "k".repeat(33);
function fakeYoutube(over = {}) {
  const calls = [];
  const vids = over.videos ?? [
    { id: "AAAAAAAAAAA", dur: "PT15M", views: 500, at: "2026-01-01T00:00:00Z", title: "dài, nhiều view" },
    { id: "BBBBBBBBBBB", dur: "PT30S", views: 9999, at: "2026-03-01T00:00:00Z", title: "ngắn (short)" },
    { id: "CCCCCCCCCCC", dur: "PT1H", views: 100, at: "2026-02-01T00:00:00Z", title: "dài, mới hơn" },
    { id: "DDDDDDDDDDD", dur: "PT10M", views: 700, at: "2026-04-01T00:00:00Z", title: "đúng 10 phút (bị loại: phải dài hơn)" },
  ];
  const pageSize = over.pageSize ?? 50;
  const fetchImpl = async (url) => {
    const u = new URL(url); calls.push(u.pathname.split("/").pop() + "?" + [...u.searchParams].map(([k, v]) => k + "=" + (k === "key" ? "<KEY>" : v)).join("&"));
    const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    if (over.error) return json(over.error.status, over.error.body);
    if (u.searchParams.get("key") !== KEY) return json(400, { error: { message: "API key not valid", errors: [{ reason: "badRequest" }] } });
    const path = u.pathname;
    if (path.endsWith("/channels")) {
      if (over.noChannel) return json(200, { items: [] });
      return json(200, { items: [{ contentDetails: { relatedPlaylists: { uploads: "UU_UP" } } }] });
    }
    if (path.endsWith("/playlistItems")) {
      const start = Number(u.searchParams.get("pageToken") || 0);
      const slice = vids.slice(start, start + pageSize);
      return json(200, { items: slice.map((v) => ({ snippet: { resourceId: { videoId: v.id } } })), nextPageToken: start + pageSize < vids.length ? String(start + pageSize) : undefined });
    }
    if (path.endsWith("/videos")) {
      const ids = u.searchParams.get("id").split(",");
      return json(200, { items: vids.filter((v) => ids.includes(v.id)).map((v) => ({ id: v.id, contentDetails: { duration: v.dur }, statistics: { viewCount: String(v.views) }, snippet: { title: v.title, publishedAt: v.at } })) });
    }
    return json(404, {});
  };
  return { fetchImpl, calls };
}

test("fetchSourceVideos: chỉ lấy video dài hơn 10 phút, sắp theo view (mặc định)", async () => {
  const f = fakeYoutube();
  const r = await YT.fetchSourceVideos({ key: KEY, handle: "@nguon", fetchImpl: f.fetchImpl });
  assert.deepEqual(r.map((v) => v.url.slice(-11)), ["AAAAAAAAAAA", "CCCCCCCCCCC"]);
  assert.ok(f.calls[0].startsWith("channels?") && f.calls[0].includes("forHandle=@nguon"));
});

test("fetchSourceVideos: sắp xếp 'mới nhất'", async () => {
  const f = fakeYoutube();
  const r = await YT.fetchSourceVideos({ key: KEY, handle: "@nguon", sortBy: "newest", fetchImpl: f.fetchImpl });
  assert.deepEqual(r.map((v) => v.url.slice(-11)), ["CCCCCCCCCCC", "AAAAAAAAAAA"]);
});

test("fetchSourceVideos: nhiều trang (phân trang) đều được đọc", async () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ id: "V" + String(i).padStart(10, "0"), dur: "PT20M", views: i, at: "2026-01-01T00:00:00Z", title: "t" }));
  const f = fakeYoutube({ videos: many, pageSize: 3 });
  const r = await YT.fetchSourceVideos({ key: KEY, handle: "@nguon", fetchImpl: f.fetchImpl });
  assert.equal(r.length, 7);
  assert.equal(f.calls.filter((c) => c.startsWith("playlistItems")).length, 3);
});

test("fetchSourceVideos: nhận link kênh dạng /channel/UC… (dùng id, không dùng forHandle)", async () => {
  const f = fakeYoutube();
  await YT.fetchSourceVideos({ key: KEY, handle: "https://www.youtube.com/channel/UCk1GqpDKtoFGB2P13abcdef", fetchImpl: f.fetchImpl });
  assert.ok(f.calls[0].includes("id=UCk1GqpDKtoFGB2P13abcdef") && !f.calls[0].includes("forHandle"));
});

test("fetchSourceVideos: lỗi rõ ràng cho handle sai / kênh không có / key sai / hết quota", async () => {
  await assert.rejects(() => YT.fetchSourceVideos({ key: KEY, handle: "!!", fetchImpl: fakeYoutube().fetchImpl }), (e) => e.code === "handle" && e.status === 400);
  await assert.rejects(() => YT.fetchSourceVideos({ key: KEY, handle: "@nguon", fetchImpl: fakeYoutube({ noChannel: true }).fetchImpl }), (e) => e.code === "notfound" && e.status === 404);
  await assert.rejects(() => YT.fetchSourceVideos({ key: "AIzaSy" + "z".repeat(33), handle: "@nguon", fetchImpl: fakeYoutube().fetchImpl }), (e) => e.code === "key");
  await assert.rejects(() => YT.fetchSourceVideos({ key: KEY, handle: "@nguon", fetchImpl: fakeYoutube({ error: { status: 403, body: { error: { message: "quota", errors: [{ reason: "quotaExceeded" }] } } } }).fetchImpl }), (e) => e.code === "quota" && e.status === 429);
});

test("fetchSourceVideos: lỗi mạng -> thông báo thân thiện, KHÔNG lộ key", async () => {
  const boom = async () => { throw new Error("connect ECONNREFUSED https://x/?key=" + KEY); };
  await assert.rejects(() => YT.fetchSourceVideos({ key: KEY, handle: "@nguon", fetchImpl: boom }), (e) => e.code === "network" && !e.message.includes(KEY));
});

test("fetchSourceVideos: lỗi từ Google có chứa key trong thông báo thì key bị che", async () => {
  const f = fakeYoutube({ error: { status: 500, body: { error: { message: "Backend lỗi tại ?key=" + KEY, errors: [{ reason: "backendError" }] } } } });
  await assert.rejects(() => YT.fetchSourceVideos({ key: KEY, handle: "@nguon", fetchImpl: f.fetchImpl }), (e) => !e.message.includes(KEY));
});

test("fetchSourceVideos: API trả pageToken vô hạn thì dừng ở giới hạn trang, không treo", async () => {
  let n = 0;
  const loop = async (url) => {
    const u = new URL(url), json = (b) => ({ ok: true, status: 200, json: async () => b });
    if (u.pathname.endsWith("/channels")) return json({ items: [{ contentDetails: { relatedPlaylists: { uploads: "U" } } }] });
    if (u.pathname.endsWith("/playlistItems")) { n++; return json({ items: [], nextPageToken: "mai-mai" }); }
    return json({ items: [] });
  };
  const r = await YT.fetchSourceVideos({ key: KEY, handle: "@nguon", fetchImpl: loop });
  assert.deepEqual(r, []);
  assert.ok(n <= 200, "số trang bị chặn: " + n);
});

test("testKey: key đúng -> true; key sai -> ném lỗi 'key'", async () => {
  assert.equal(await YT.testKey({ key: KEY, fetchImpl: fakeYoutube().fetchImpl }), true);
  await assert.rejects(() => YT.testKey({ key: "AIzaSy" + "z".repeat(33), fetchImpl: fakeYoutube().fetchImpl }), (e) => e.code === "key");
});

// ---------------- fetchChannelStats ----------------
const UC1 = "UCk1GqpDKtoFGB2P13yCHyYQ", UC2 = "UCCg8sERK32f7aY4O6X8gMew", UC3 = "UCcf8q-Ariswxaj4309J08fQ";
function statsFetch({ items = {}, handles = {}, fail = null } = {}) {
  const calls = [];
  const fn = async (url) => {
    const u = new URL(String(url)); calls.push(u);
    if (fail) return { ok: false, status: fail.status, json: async () => ({ error: { message: fail.message, errors: [{ reason: fail.reason }] } }) };
    const ids = (u.searchParams.get("id") || "").split(",").filter(Boolean), handle = u.searchParams.get("forHandle");
    const found = handle ? (handles[handle] ? [handles[handle]] : []) : ids.map((i) => items[i]).filter(Boolean);
    return { ok: true, status: 200, json: async () => ({ items: found }) };
  };
  fn.calls = calls; return fn;
}
const chan = (id, subs, views, videos, hidden = false) => ({ id, statistics: { subscriberCount: String(subs), viewCount: String(views), videoCount: String(videos), hiddenSubscriberCount: hidden } });

test("fetchChannelStats: gộp các UC… vào một lần gọi, handle gọi lẻ, trả đúng thứ tự đầu vào", async () => {
  const f = statsFetch({ items: { [UC1]: chan(UC1, 100, 5000, 10), [UC2]: chan(UC2, 7, 80, 3) }, handles: { "@abc": chan("UCxxxxxxxxxxxxxxxxxxxxxx", 9, 90, 1) } });
  const out = await YT.fetchChannelStats({ key: "K", refs: ["@abc", `https://www.youtube.com/channel/${UC1}/`, UC2], fetchImpl: f });
  assert.deepEqual(out.map((o) => [o.subscribers, o.views, o.videoCount]), [[9, 90, 1], [100, 5000, 10], [7, 80, 3]]);
  assert.equal(f.calls.filter((u) => u.searchParams.get("id")).length, 1, "hai UC gộp một lần gọi");
  assert.equal(f.calls.filter((u) => u.searchParams.get("forHandle")).length, 1);
});

test("fetchChannelStats: ref hỏng hoặc không tồn tại không kéo sập các ref còn lại", async () => {
  const f = statsFetch({ items: { [UC1]: chan(UC1, 1, 2, 3) } });
  const out = await YT.fetchChannelStats({ key: "K", refs: ["kênh của tôi", UC1, UC3, "@khong-ton-tai"], fetchImpl: f });
  assert.equal(out[0].error, "Link kênh không hợp lệ");
  assert.equal(out[1].views, 2);
  assert.equal(out[2].error, "Không tìm thấy kênh");
  assert.equal(out[3].error, "Không tìm thấy kênh");
});

test("fetchChannelStats: kênh ẩn sub trả subscribers null và hidden true", async () => {
  const f = statsFetch({ items: { [UC1]: chan(UC1, 0, 999, 4, true) } });
  const [s] = await YT.fetchChannelStats({ key: "K", refs: [UC1], fetchImpl: f });
  assert.equal(s.subscribers, null); assert.equal(s.hidden, true); assert.equal(s.views, 999);
});

test("fetchChannelStats: key bị từ chối / hết quota ném lỗi ngay (dùng chung cho mọi kênh), không trả 15 lỗi giống nhau", async () => {
  await assert.rejects(() => YT.fetchChannelStats({ key: "K", refs: [UC1, UC2], fetchImpl: statsFetch({ fail: { status: 403, reason: "forbidden", message: "Permission denied on the service." } }) }), (e) => e.code === "forbidden" && e.status === 403);
  await assert.rejects(() => YT.fetchChannelStats({ key: "K", refs: [UC1], fetchImpl: statsFetch({ fail: { status: 403, reason: "quotaExceeded", message: "q" } }) }), (e) => e.code === "quota" && e.status === 429);
  await assert.rejects(() => YT.fetchChannelStats({ key: "K", refs: ["@a"], fetchImpl: statsFetch({ fail: { status: 400, reason: "keyInvalid", message: "API key not valid" } }) }), (e) => e.code === "key");
});

test("fetchChannelStats: danh sách rỗng không gọi mạng; lỗi từ Google có chứa key thì key bị che", async () => {
  const f = statsFetch();
  assert.deepEqual(await YT.fetchChannelStats({ key: "K", refs: [], fetchImpl: f }), []);
  assert.equal(f.calls.length, 0);
  await assert.rejects(() => YT.fetchChannelStats({ key: "SECRETKEY123", refs: [UC1], fetchImpl: statsFetch({ fail: { status: 403, reason: "forbidden", message: "bad key=SECRETKEY123" } }) }), (e) => !/SECRETKEY123/.test(e.message));
});
