const express = require("express");
const sqlite3 = require("sqlite3").verbose();
const cors = require("cors");
const path = require("path");

const app = express();
app.use(cors());
app.use(express.json());

// ================== SQLite ==================
const dbPath = path.join(__dirname, "licenses.db");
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
app.get("/api/admin/machines", (req, res) => {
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
app.post("/api/admin/add-machine", (req, res) => {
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
app.post("/api/admin/revoke", (req, res) => {
  const { machineId } = req.body;

  db.run(
    `UPDATE machines SET status = 'revoked' WHERE machine_id = ?`,
    [machineId],
    () => res.json({ message: "REVOKED" })
  );
});

// ================== ADMIN: ACTIVATE ==================
app.post("/api/admin/activate", (req, res) => {
  const { machineId } = req.body;

  db.run(
    `UPDATE machines SET status = 'active' WHERE machine_id = ?`,
    [machineId],
    () => res.json({ message: "ACTIVATED" })
  );
});

// ================== START ==================
const PORT = 3000;
app.listen(PORT, () => {
  console.log(`🚀 License server running at http://localhost:${PORT}`);
});
