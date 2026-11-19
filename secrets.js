// Mã hóa bí mật khi lưu vào DB (API key nhà cung cấp proxy, token bot Telegram...). AES-256-GCM.
// purpose tách khóa theo mục đích: lộ khóa của mục này không giải mã được mục kia.
// Giữ nguyên cách dẫn xuất khóa "providers" như trước để dữ liệu đã lưu vẫn giải mã được.

const crypto = require("crypto");

function secretKey(purpose) {
  // Nên đặt SECRETS_KEY riêng để đổi JWT_SECRET không làm mất các bí mật đã lưu.
  const raw = process.env.SECRETS_KEY || process.env.JWT_SECRET || "vidmaster-secret-key-change-in-production";
  return crypto.createHash("sha256").update(`vidmaster-${purpose}:${raw}`).digest();
}

function encryptKey(plain, purpose = "providers") {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", secretKey(purpose), iv);
  const ct = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return "v1:" + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}

function decryptKey(enc, purpose = "providers") {
  if (typeof enc !== "string" || !enc.startsWith("v1:")) throw new Error("bad format");
  const b = Buffer.from(enc.slice(3), "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", secretKey(purpose), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
}

module.exports = { encryptKey, decryptKey };
