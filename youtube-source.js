// Lấy danh sách video của KÊNH NGUỒN từ YouTube Data API v3 (như nút "Lấy URL nguồn" trong app).
//
// - API key YouTube là bí mật: lưu mã hóa (AES-256-GCM) trong bảng settings, KHÔNG BAO GIỜ trả về trình duyệt (chỉ 4 ký tự cuối).
// - Mỗi người dùng có thể dùng key riêng; chưa đặt thì dùng key chung của hệ thống do admin đặt.
// - Toàn bộ phần thuần (đọc handle, rút videoId, lọc trùng, đọc thời lượng) nằm ở đây để test được.
// - YOUTUBE_API_BASE chỉ để chạy thử với máy chủ giả; không bao giờ lấy từ dữ liệu người dùng.

const API = () => process.env.YOUTUBE_API_BASE || "https://www.googleapis.com/youtube/v3";
const CHANNEL_ID_RE = /^UC[\w-]{22}$/;
const HANDLE_RE = /^[A-Za-z0-9._-]{3,30}$/;
const KEY_RE = /^[A-Za-z0-9_-]{20,80}$/;
const MAX_PAGES = 200; // 200 trang x 50 = 10.000 video: chặn vòng lặp vô hạn nếu API trả pageToken lạ
const TIMEOUT_MS = 15_000;

class YtError extends Error {
  constructor(message, { status = 502, code = "youtube" } = {}) { super(message); this.status = status; this.code = code; }
}

/** "@handle", "handle", "youtube.com/@handle", "youtube.com/channel/UC…", "UC…" -> { type, value } hoặc null. */
function parseChannelRef(input) {
  const s = String(input ?? "").trim();
  if (!s || s.length > 200) return null;
  const m = s.match(/^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/(.+)$/i);
  const rest = (m ? m[1] : s).split(/[?#]/)[0];
  const chan = rest.match(/^channel\/(UC[\w-]{22})(?:\/.*)?$/);
  if (chan) return { type: "id", value: chan[1] };
  const at = rest.match(/^@([^/?#]+)(?:\/.*)?$/u);
  if (at) return { type: "handle", value: `@${at[1]}` };
  if (CHANNEL_ID_RE.test(rest)) return { type: "id", value: rest };
  if (HANDLE_RE.test(rest)) return { type: "handle", value: `@${rest}` };
  return null;
}

function videoIdOf(url) {
  const s = String(url ?? "").trim();
  return (
    s.match(/[?&]v=([A-Za-z0-9_-]{11})/)?.[1] ??
    s.match(/youtu\.be\/([A-Za-z0-9_-]{11})/)?.[1] ??
    s.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/)?.[1] ??
    null
  );
}

/** Giữ thứ tự của `fetched`; bỏ URL đã có trong `existing` (so theo videoId, không theo dạng URL) và bỏ trùng nội bộ. */
function pickNewUrls(existing, fetched) {
  const seen = new Set();
  for (const u of existing || []) { const id = videoIdOf(u); if (id) seen.add(id); }
  const out = [];
  for (const u of fetched || []) {
    const id = videoIdOf(u);
    if (!id || seen.has(id)) continue;
    seen.add(id); out.push(u);
  }
  return out;
}

function parseDuration(d) {
  const m = String(d ?? "").match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  return m ? Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) : 0;
}

const validKey = (k) => typeof k === "string" && KEY_RE.test(k.trim());

// Thông báo lỗi của Google có thể chứa chính API key trong URL: luôn che trước khi trả đi.
const scrub = (msg, key) => String(msg ?? "").split(key || "\u0000").join("***").replace(/AIza[0-9A-Za-z_-]{30,}/g, "***").slice(0, 300);

async function call(path, params, key, fetchImpl) {
  const u = new URL(`${API()}/${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
  u.searchParams.set("key", key);
  let res;
  try { res = await fetchImpl(u, { signal: AbortSignal.timeout(TIMEOUT_MS) }); }
  catch { throw new YtError("Không kết nối được YouTube. Thử lại sau.", { status: 502, code: "network" }); }
  let data = null; try { data = await res.json(); } catch { /* không phải JSON */ }
  if (res.ok) return data;
  const reason = data?.error?.errors?.[0]?.reason || "";
  const msg = scrub(data?.error?.message || `YouTube trả lỗi ${res.status}`, key);
  if (reason === "quotaExceeded" || reason === "dailyLimitExceeded" || reason === "rateLimitExceeded") throw new YtError("API key YouTube đã hết hạn mức hôm nay (quota). Thử lại ngày mai hoặc dùng key khác.", { status: 429, code: "quota" });
  if (res.status === 400 && /api key/i.test(msg) || reason === "keyInvalid" || reason === "API_KEY_INVALID") throw new YtError("API key YouTube không hợp lệ. Kiểm tra lại key.", { status: 400, code: "key" });
  if (res.status === 403) throw new YtError(`API key YouTube bị từ chối: ${msg}`, { status: 403, code: "forbidden" });
  throw new YtError(msg, { status: 502, code: "youtube" });
}

/**
 * Danh sách video của kênh nguồn (chỉ video dài hơn minSeconds, mặc định 10 phút như app), sắp theo view hoặc mới nhất.
 * @returns {Promise<Array<{url:string,title:string,viewCount:number,publishedAt:string}>>}
 */
async function fetchSourceVideos({ key, handle, minSeconds = 600, sortBy = "views", fetchImpl = fetch }) {
  const ref = parseChannelRef(handle);
  if (!ref) throw new YtError("@handle nguồn không hợp lệ (dạng @ten, hoặc link youtube.com/@ten)", { status: 400, code: "handle" });
  const ch = await call("channels", { part: "contentDetails", ...(ref.type === "handle" ? { forHandle: ref.value } : { id: ref.value }) }, key, fetchImpl);
  const item = (ch.items || [])[0];
  if (!item) throw new YtError("Không tìm thấy kênh nguồn trên YouTube", { status: 404, code: "notfound" });
  const playlistId = item.contentDetails?.relatedPlaylists?.uploads;
  if (!playlistId) throw new YtError("Kênh nguồn không có danh sách video tải lên", { status: 404, code: "notfound" });

  const out = [];
  let pageToken, pages = 0;
  do {
    const pl = await call("playlistItems", { part: "snippet", playlistId, maxResults: 50, pageToken }, key, fetchImpl);
    const ids = (pl.items || []).map((it) => it.snippet?.resourceId?.videoId).filter(Boolean);
    if (ids.length) {
      const v = await call("videos", { part: "contentDetails,statistics,snippet", id: ids }, key, fetchImpl);
      for (const x of v.items || []) {
        if (parseDuration(x.contentDetails?.duration) <= minSeconds) continue;
        out.push({ url: `https://www.youtube.com/watch?v=${x.id}`, title: x.snippet?.title || "", viewCount: Number(x.statistics?.viewCount || 0), publishedAt: x.snippet?.publishedAt || "" });
      }
    }
    pageToken = pl.nextPageToken;
  } while (pageToken && ++pages < MAX_PAGES);
  if (sortBy === "newest") out.sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));
  else out.sort((a, b) => b.viewCount - a.viewCount);
  return out;
}

const MAX_IDS_PER_CALL = 50;

/**
 * Số liệu (sub, view, số video) của nhiều kênh. Mỗi ref là "@handle", link kênh hoặc "UC…".
 * Trả theo ĐÚNG THỨ TỰ đầu vào: [{ ref, subscribers, views, videoCount, hidden }] hoặc { ref, error } cho ref hỏng.
 * Một ref hỏng hay một lô bị lỗi KHÔNG kéo sập các ref còn lại (trừ lỗi key/quota: dùng chung cho mọi ref nên ném lỗi luôn).
 */
async function fetchChannelStats({ key, refs, fetchImpl = fetch }) {
  const list = (refs || []).map((ref) => ({ ref, parsed: parseChannelRef(ref) }));
  const result = new Map();
  const toStats = (ref, item) => {
    const st = item.statistics || {}, hidden = !!st.hiddenSubscriberCount;
    return { ref, channelId: item.id, subscribers: hidden ? null : Number(st.subscriberCount || 0), views: Number(st.viewCount || 0), videoCount: Number(st.videoCount || 0), hidden };
  };
  const fatal = (e) => e instanceof YtError && (e.code === "key" || e.code === "quota" || e.code === "forbidden");
  for (const x of list) if (!x.parsed) result.set(x.ref, { ref: x.ref, error: "Link kênh không hợp lệ" });

  const ids = list.filter((x) => x.parsed?.type === "id");
  for (let i = 0; i < ids.length; i += MAX_IDS_PER_CALL) {
    const batch = ids.slice(i, i + MAX_IDS_PER_CALL);
    try {
      const data = await call("channels", { part: "statistics", id: batch.map((b) => b.parsed.value), maxResults: MAX_IDS_PER_CALL }, key, fetchImpl);
      const byId = new Map((data.items || []).map((it) => [it.id, it]));
      for (const b of batch) { const it = byId.get(b.parsed.value); result.set(b.ref, it ? toStats(b.ref, it) : { ref: b.ref, error: "Không tìm thấy kênh" }); }
    } catch (e) {
      if (fatal(e)) throw e;
      for (const b of batch) result.set(b.ref, { ref: b.ref, error: e.message });
    }
  }
  // forHandle chỉ nhận một handle mỗi lần gọi: không gộp lô được
  for (const h of list.filter((x) => x.parsed?.type === "handle")) {
    try {
      const data = await call("channels", { part: "statistics", forHandle: h.parsed.value }, key, fetchImpl);
      const it = (data.items || [])[0];
      result.set(h.ref, it ? toStats(h.ref, it) : { ref: h.ref, error: "Không tìm thấy kênh" });
    } catch (e) {
      if (fatal(e)) throw e;
      result.set(h.ref, { ref: h.ref, error: e.message });
    }
  }
  return list.map((x) => result.get(x.ref));
}

/** Thử key bằng một lời gọi rẻ nhất (1 đơn vị quota). */
async function testKey({ key, fetchImpl = fetch }) {
  await call("channels", { part: "id", forHandle: "@YouTube" }, key, fetchImpl);
  return true;
}

module.exports = { YtError, parseChannelRef, videoIdOf, pickNewUrls, parseDuration, validKey, fetchSourceVideos, fetchChannelStats, testKey, scrub };
