require("dotenv").config();
const express = require("express");
const sqlite3 = require("sqlite3").verbose();
const cors = require("cors");
const path = require("path");
const fs = require("fs");

const app = express();
app.use(cors());
app.use(express.json());

// ================== AUTHENTICATION ==================
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "admin-token-default-change-me";

// Middleware để check authentication cho admin routes
function checkAuth(req, res, next) {
  const token =
    req.headers.authorization?.replace("Bearer ", "") || req.body.token;

  if (!token || token !== ADMIN_TOKEN) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  next();
}

// ================== SQLite ==================
// Lưu database trong thư mục data để dễ mount với Docker
const dataDir = path.join(__dirname, "data");
const dbPath = path.join(dataDir, "licenses.db");
// Đảm bảo thư mục data tồn tại
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS machines (
      machine_id TEXT PRIMARY KEY,
      status TEXT DEFAULT 'active',
      note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_check_at DATETIME
    )
  `);
});

// ================== STATIC FRONTEND ==================
app.use(express.static(path.join(__dirname, "public")));

// ================== ADMIN: LOGIN ==================
app.post("/api/admin/login", (req, res) => {
  const { token } = req.body;

  if (!token || token !== ADMIN_TOKEN) {
    return res.status(401).json({ message: "Invalid token" });
  }

  res.json({ message: "OK", token: ADMIN_TOKEN });
});

// ================== API CHECK LICENSE ==================
app.post("/api/check-license", (req, res) => {
  const { machineId } = req.body;

  if (!machineId) {
    return res.json({ registered: false });
  }

  db.get(
    `SELECT * FROM machines WHERE machine_id = ?`,
    [machineId],
    (err, row) => {
      if (err) {
        console.error("DB error:", err);
        return res.json({ registered: false });
      }

      if (!row) {
        return res.json({ registered: false });
      }

      if (row.status !== "active") {
        return res.json({ registered: false });
      }

      db.run(
        `UPDATE machines SET last_check_at = CURRENT_TIMESTAMP WHERE machine_id = ?`,
        [machineId]
      );

      return res.json({ registered: true });
    }
  );
});

// ================== ADMIN: LIST MACHINES ==================
app.get("/api/admin/machines", checkAuth, (req, res) => {
  db.all(
    `
    SELECT machine_id, status, note, created_at, last_check_at
    FROM machines
    ORDER BY created_at DESC
    `,
    [],
    (err, rows) => {
      if (err) {
        console.error("DB error:", err);
        return res.status(500).json({ message: "DB_ERROR" });
      }

      res.json(rows);
    }
  );
});

// ================== ADMIN: ADD MACHINE ==================
app.post("/api/admin/add-machine", checkAuth, (req, res) => {
  const { machineId, note } = req.body;

  if (!machineId) {
    return res.status(400).json({ message: "machineId required" });
  }

  db.run(
    `
    INSERT OR IGNORE INTO machines (machine_id, note)
    VALUES (?, ?)
    `,
    [machineId, note || null],
    (err) => {
      if (err) {
        console.error(err);
        return res.status(500).json({ message: "DB_ERROR" });
      }

      res.json({ message: "OK" });
    }
  );
});

// ================== ADMIN: REVOKE ==================
app.post("/api/admin/revoke", checkAuth, (req, res) => {
  const { machineId } = req.body;

  db.run(
    `UPDATE machines SET status = 'revoked' WHERE machine_id = ?`,
    [machineId],
    () => res.json({ message: "REVOKED" })
  );
});

// ================== ADMIN: ACTIVATE ==================
app.post("/api/admin/activate", checkAuth, (req, res) => {
  const { machineId } = req.body;

  db.run(
    `UPDATE machines SET status = 'active' WHERE machine_id = ?`,
    [machineId],
    () => res.json({ message: "ACTIVATED" })
  );
});

// ================== ADMIN: UPDATE MACHINE ==================
app.put("/api/admin/update-machine", checkAuth, (req, res) => {
  const { machineId, note } = req.body;

  if (!machineId) {
    return res.status(400).json({ message: "machineId required" });
  }

  db.run(
    `UPDATE machines SET note = ? WHERE machine_id = ?`,
    [note || null, machineId],
    function (err) {
      if (err) {
        console.error(err);
        return res.status(500).json({ message: "DB_ERROR" });
      }

      if (this.changes === 0) {
        return res.status(404).json({ message: "Machine not found" });
      }

      res.json({ message: "UPDATED" });
    }
  );
});

// ================== ADMIN: DELETE MACHINE ==================
app.delete("/api/admin/delete-machine", checkAuth, (req, res) => {
  const { machineId } = req.body;

  if (!machineId) {
    return res.status(400).json({ message: "machineId required" });
  }

  db.run(
    `DELETE FROM machines WHERE machine_id = ?`,
    [machineId],
    function (err) {
      if (err) {
        console.error(err);
        return res.status(500).json({ message: "DB_ERROR" });
      }

      if (this.changes === 0) {
        return res.status(404).json({ message: "Machine not found" });
      }

      res.json({ message: "DELETED" });
    }
  );
});

// ================== START ==================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 License server running at http://localhost:${PORT}`);
  if (!process.env.ADMIN_TOKEN) {
    console.warn(
      "⚠️  WARNING: ADMIN_TOKEN not set in .env file. Using default token!"
    );
  }
});
