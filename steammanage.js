/**
 * SteamManage - Quản lý user của app SteamManage/ManageYoutube
 * Kết nối đến SQL Server trên VPS (160.30.113.115)
 */
const sql = require("mssql");

function createSteamManage({ dbAll, dbGet, dbRun, requireAuth, requirePerm }) {
  // SQL Server config từ env
  const config = {
    server: process.env.STEAMMANAGE_DB_SERVER || "160.30.113.115",
    database: process.env.STEAMMANAGE_DB_NAME || "ManageYoutube",
    user: process.env.STEAMMANAGE_DB_USER || "sa",
    password: process.env.STEAMMANAGE_DB_PASSWORD || "",
    options: {
      encrypt: false,
      trustServerCertificate: true,
    },
    connectionTimeout: 15000,
    requestTimeout: 30000,
  };

  let pool = null;

  // Kết nối pool (lazy init)
  async function getPool() {
    if (!pool) {
      pool = await sql.connect(config);
    }
    return pool;
  }

  // Test connection
  async function testConnection() {
    try {
      const p = await getPool();
      const result = await p.request().query("SELECT 1 AS ok");
      return { connected: true };
    } catch (err) {
      return { connected: false, error: err.message };
    }
  }

  // ==================== USERS ====================

  // Lấy danh sách users
  async function getUsers() {
    const p = await getPool();
    const result = await p.request().query(`
      SELECT
        u.ID, u.User_name, u.User_pass, u.Role, u.IsAdmin, u.Lock, u.Create_by,
        p.Role AS PermRole, p.Account_Type, p.Limit_Thread, p.Check_Login, p.Multipe_App,
        l.Active_Date, l.EnActive_Date, l.Key_Number
      FROM L_User u
      LEFT JOIN L_Permission p ON p.User_ID = u.ID
      LEFT JOIN L_Licence l ON l.User_ID = u.ID
      ORDER BY u.ID
    `);
    return result.recordset;
  }

  // Lấy 1 user theo ID
  async function getUserById(id) {
    const p = await getPool();
    const result = await p.request()
      .input("id", sql.Int, id)
      .query(`
        SELECT
          u.ID, u.User_name, u.User_pass, u.Role, u.IsAdmin, u.Lock, u.Create_by,
          p.Role AS PermRole, p.Account_Type, p.Limit_Thread, p.Check_Login, p.Multipe_App,
          l.Active_Date, l.EnActive_Date, l.Key_Number
        FROM L_User u
        LEFT JOIN L_Permission p ON p.User_ID = u.ID
        LEFT JOIN L_Licence l ON l.User_ID = u.ID
        WHERE u.ID = @id
      `);
    return result.recordset[0];
  }

  // Tạo user mới (kèm L_Permission + L_Licence)
  async function createUser({ username, password, isAdmin = 0, accountType = "VIP", limitThread = 100, multipeApp = 1, role = "1,2,3,4,5,6,7,8,9,10", expiryDate = "2099-12-31" }) {
    const p = await getPool();
    const transaction = new sql.Transaction(p);
    await transaction.begin();

    try {
      // Insert L_User
      const userResult = await transaction.request()
        .input("username", sql.NVarChar, username)
        .input("password", sql.NVarChar, password)
        .input("isAdmin", sql.Int, isAdmin)
        .query(`
          INSERT INTO L_User (User_name, User_pass, IsAdmin, Lock, Create_by)
          OUTPUT INSERTED.ID
          VALUES (@username, @password, @isAdmin, 0, 'web')
        `);
      const userId = userResult.recordset[0].ID;

      // Insert L_Permission
      await transaction.request()
        .input("userId", sql.Int, userId)
        .input("role", sql.NVarChar, role)
        .input("accountType", sql.NVarChar, accountType)
        .input("limitThread", sql.Int, limitThread)
        .input("multipeApp", sql.Int, multipeApp)
        .query(`
          INSERT INTO L_Permission (User_ID, Role, Account_Type, Limit_Thread, Check_Login, Multipe_App)
          VALUES (@userId, @role, @accountType, @limitThread, 1, @multipeApp)
        `);

      // Insert L_Licence (Key_Number = new UUID)
      const keyNumber = require("crypto").randomUUID();
      await transaction.request()
        .input("userId", sql.Int, userId)
        .input("activeDate", sql.Date, new Date())
        .input("expiryDate", sql.Date, new Date(expiryDate))
        .input("keyNumber", sql.NVarChar, keyNumber)
        .query(`
          INSERT INTO L_Licence (User_ID, Active_Date, EnActive_Date, Key_Number)
          VALUES (@userId, @activeDate, @expiryDate, @keyNumber)
        `);

      await transaction.commit();
      return { id: userId, username };
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  }

  // Cập nhật user
  async function updateUser(id, { password, isAdmin, lock, accountType, limitThread, multipeApp, role, expiryDate }) {
    const p = await getPool();
    const transaction = new sql.Transaction(p);
    await transaction.begin();

    try {
      // Update L_User
      if (password !== undefined || isAdmin !== undefined || lock !== undefined) {
        let sets = [];
        const req = transaction.request().input("id", sql.Int, id);
        if (password !== undefined) {
          sets.push("User_pass = @password");
          req.input("password", sql.NVarChar, password);
        }
        if (isAdmin !== undefined) {
          sets.push("IsAdmin = @isAdmin");
          req.input("isAdmin", sql.Int, isAdmin);
        }
        if (lock !== undefined) {
          sets.push("Lock = @lock");
          req.input("lock", sql.Int, lock);
        }
        if (sets.length > 0) {
          await req.query(`UPDATE L_User SET ${sets.join(", ")} WHERE ID = @id`);
        }
      }

      // Update L_Permission
      if (accountType !== undefined || limitThread !== undefined || role !== undefined || multipeApp !== undefined) {
        let sets = [];
        const req = transaction.request().input("userId", sql.Int, id);
        if (accountType !== undefined) {
          sets.push("Account_Type = @accountType");
          req.input("accountType", sql.NVarChar, accountType);
        }
        if (limitThread !== undefined) {
          sets.push("Limit_Thread = @limitThread");
          req.input("limitThread", sql.Int, limitThread);
        }
        if (role !== undefined) {
          sets.push("Role = @role");
          req.input("role", sql.NVarChar, role);
        }
        if (multipeApp !== undefined) {
          sets.push("Multipe_App = @multipeApp");
          req.input("multipeApp", sql.Int, multipeApp);
        }
        if (sets.length > 0) {
          await req.query(`UPDATE L_Permission SET ${sets.join(", ")} WHERE User_ID = @userId`);
        }
      }

      // Update L_Licence
      if (expiryDate !== undefined) {
        await transaction.request()
          .input("userId", sql.Int, id)
          .input("expiryDate", sql.Date, new Date(expiryDate))
          .query(`UPDATE L_Licence SET EnActive_Date = @expiryDate WHERE User_ID = @userId`);
      }

      await transaction.commit();
      return { id };
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  }

  // Xóa user (cascade xóa Permission + Licence)
  async function deleteUser(id) {
    const p = await getPool();
    const transaction = new sql.Transaction(p);
    await transaction.begin();

    try {
      await transaction.request().input("id", sql.Int, id)
        .query("DELETE FROM L_Permission WHERE User_ID = @id");
      await transaction.request().input("id", sql.Int, id)
        .query("DELETE FROM L_Licence WHERE User_ID = @id");
      await transaction.request().input("id", sql.Int, id)
        .query("DELETE FROM L_User WHERE ID = @id");
      await transaction.commit();
      return { deleted: true };
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  }

  // Gia hạn license
  async function extendLicense(id, days) {
    const p = await getPool();
    await p.request()
      .input("id", sql.Int, id)
      .input("days", sql.Int, days)
      .query(`
        UPDATE L_Licence
        SET EnActive_Date = DATEADD(day, @days,
          CASE WHEN EnActive_Date > GETDATE() THEN EnActive_Date ELSE GETDATE() END
        )
        WHERE User_ID = @id
      `);
    return { extended: true };
  }

  // Thống kê
  async function getStats() {
    const p = await getPool();
    const result = await p.request().query(`
      SELECT
        (SELECT COUNT(*) FROM L_User) AS totalUsers,
        (SELECT COUNT(*) FROM L_User WHERE Lock = 0) AS activeUsers,
        (SELECT COUNT(*) FROM L_User WHERE Lock = 1) AS lockedUsers,
        (SELECT COUNT(*) FROM L_Licence WHERE EnActive_Date > GETDATE()) AS validLicenses,
        (SELECT COUNT(*) FROM L_Licence WHERE EnActive_Date <= GETDATE()) AS expiredLicenses
    `);
    return result.recordset[0];
  }

  // ==================== ROUTES ====================

  function setupRoutes(app) {
    // Test connection
    app.get("/api/steammanage/status", requireAuth, async (req, res) => {
      try {
        const status = await testConnection();
        res.json(status);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    // Stats
    app.get("/api/steammanage/stats", requireAuth, requirePerm("steammanage:read"), async (req, res) => {
      try {
        const stats = await getStats();
        res.json(stats);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    // List users
    app.get("/api/steammanage/users", requireAuth, requirePerm("steammanage:read"), async (req, res) => {
      try {
        const users = await getUsers();
        res.json(users);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    // Get user by ID
    app.get("/api/steammanage/users/:id", requireAuth, requirePerm("steammanage:read"), async (req, res) => {
      try {
        const user = await getUserById(parseInt(req.params.id));
        if (!user) return res.status(404).json({ error: "User not found" });
        res.json(user);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    // Create user
    app.post("/api/steammanage/users", requireAuth, requirePerm("steammanage:manage"), async (req, res) => {
      try {
        const { username, password, isAdmin, accountType, limitThread, multipeApp, role, expiryDate } = req.body;
        if (!username || !password) {
          return res.status(400).json({ error: "Username và password là bắt buộc" });
        }
        const user = await createUser({ username, password, isAdmin, accountType, limitThread, multipeApp, role, expiryDate });
        res.json(user);
      } catch (err) {
        if (err.message.includes("UNIQUE") || err.message.includes("duplicate")) {
          return res.status(400).json({ error: "Username đã tồn tại" });
        }
        res.status(500).json({ error: err.message });
      }
    });

    // Update user
    app.put("/api/steammanage/users/:id", requireAuth, requirePerm("steammanage:manage"), async (req, res) => {
      try {
        const id = parseInt(req.params.id);
        const result = await updateUser(id, req.body);
        res.json(result);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    // Delete user
    app.delete("/api/steammanage/users/:id", requireAuth, requirePerm("steammanage:manage"), async (req, res) => {
      try {
        const id = parseInt(req.params.id);
        // Không cho xóa user admin (ID = 2)
        if (id === 2) {
          return res.status(400).json({ error: "Không thể xóa tài khoản admin" });
        }
        const result = await deleteUser(id);
        res.json(result);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    // Extend license
    app.post("/api/steammanage/users/:id/extend", requireAuth, requirePerm("steammanage:manage"), async (req, res) => {
      try {
        const id = parseInt(req.params.id);
        const { days } = req.body;
        if (!days || days < 1) {
          return res.status(400).json({ error: "Số ngày phải >= 1" });
        }
        const result = await extendLicense(id, days);
        res.json(result);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    // Lock/Unlock user
    app.post("/api/steammanage/users/:id/toggle-lock", requireAuth, requirePerm("steammanage:manage"), async (req, res) => {
      try {
        const id = parseInt(req.params.id);
        const user = await getUserById(id);
        if (!user) return res.status(404).json({ error: "User not found" });
        await updateUser(id, { lock: user.Lock ? 0 : 1 });
        res.json({ locked: !user.Lock });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    // Reset Key_Number (xóa mã máy)
    app.post("/api/steammanage/users/:id/reset-key", requireAuth, requirePerm("steammanage:manage"), async (req, res) => {
      try {
        const id = parseInt(req.params.id);
        const p = await getPool();
        await p.request()
          .input("userId", sql.Int, id)
          .query("UPDATE L_Licence SET Key_Number = '' WHERE User_ID = @userId");
        res.json({ reset: true });
      } catch (err) {
        console.error("Reset key error:", err);
        res.status(500).json({ error: err.message });
      }
    });
  }

  return { setupRoutes, testConnection, getUsers, getUserById, createUser, updateUser, deleteUser, getStats };
}

module.exports = createSteamManage;
