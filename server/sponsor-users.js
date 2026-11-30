const express = require("express");
const bcrypt = require("bcrypt");
const { auditTextId, withAuditIdColumns } = require("./audit-log");

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const AUDIT_CATEGORIES = ["Driver Application", "Point Change", "Password Change", "Login Attempt"];
const AUDIT_LOG_LIMIT = 5000;
// COMPLETED is the status every purchase starts with; the UI shows it as "Ordered".
const PURCHASE_STATUS_LABELS = {
  COMPLETED: "Ordered",
  PROCESSING: "Processing",
  SHIPPED: "Shipped",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
};
const PURCHASE_STATUSES = Object.keys(PURCHASE_STATUS_LABELS);

// Returns the sponsor organization linked to a sponsor user, or null.
async function getSponsorOrgForUser(db, userId) {
  const [rows] = await db.query(
    `SELECT s.sponsor_id, s.company_name, s.point_value
     FROM SponsorUsers su
     JOIN Sponsors s ON s.sponsor_id = su.sponsor_id
     WHERE su.user_id = ?
     LIMIT 1;`,
    [userId]
  );
  return rows[0] || null;
}

// A driver belongs to a sponsor if they have a DriverSponsorships row for it,
// or if it is their currently active sponsor in the Drivers table.
async function driverBelongsToSponsor(db, driverId, sponsorId) {
  const [rows] = await db.query(
    `SELECT 1 AS found FROM DriverSponsorships WHERE driver_id = ? AND sponsor_id = ?
     UNION
     SELECT 1 AS found FROM Drivers WHERE user_id = ? AND sponsor_id = ?
     LIMIT 1;`,
    [driverId, sponsorId, driverId, sponsorId]
  );
  return rows.length > 0;
}

function createSponsorUsersRouter(pool, createAuditLog) {
  const router = express.Router();

  // Only sponsor sessions (including an admin who is viewing the site as a sponsor)
  // may use these routes. Attaches the sponsor's organization to req.sponsorOrg.
  async function requireSponsor(req, res, next) {
    if (req.userRole !== "Sponsor") {
      return res.status(403).json({ message: "Sponsor access required" });
    }
    try {
      const org = await getSponsorOrgForUser(pool, req.userId);
      if (!org) {
        return res
          .status(404)
          .json({ message: "No organization is linked to this sponsor account" });
      }
      req.sponsorOrg = org;
      next();
    } catch (error) {
      console.error("Sponsor lookup error:", error);
      return res.status(500).json({ message: "Internal Server Error" });
    }
  }

  // ---------------------------------------------------------------
  // Sponsor info: review (GET) and update (PUT)
  // ---------------------------------------------------------------

  router.get("/me", requireSponsor, async (req, res) => {
    try {
      const sponsorId = req.sponsorOrg.sponsor_id;

      const [[userRows], [countRows], [teamRows]] = await Promise.all([
        pool.query(
          "SELECT user_id, name, username, profile_picture_url FROM Users WHERE user_id = ? LIMIT 1;",
          [req.userId]
        ),
        pool.query(
          `SELECT
             (SELECT COUNT(*) FROM SponsorUsers WHERE sponsor_id = ?) AS sponsor_user_count,
             (SELECT COUNT(*) FROM (
                SELECT user_id AS driver_id FROM Drivers WHERE sponsor_id = ?
                UNION
                SELECT driver_id FROM DriverSponsorships WHERE sponsor_id = ?
              ) AS org_drivers) AS driver_count;`,
          [sponsorId, sponsorId, sponsorId]
        ),
        pool.query(
          `SELECT u.user_id, u.name, u.username
           FROM SponsorUsers su
           JOIN Users u ON u.user_id = su.user_id
           WHERE su.sponsor_id = ?
           ORDER BY u.name ASC;`,
          [sponsorId]
        ),
      ]);

      const user = userRows[0];
      return res.json({
        user: user
          ? {
            id: user.user_id,
            name: user.name,
            email: user.username,
            profilePictureUrl: user.profile_picture_url,
          }
          : null,
        organization: {
          id: sponsorId,
          companyName: req.sponsorOrg.company_name,
          pointValue: Number(req.sponsorOrg.point_value),
          sponsorUserCount: Number(countRows[0]?.sponsor_user_count || 0),
          driverCount: Number(countRows[0]?.driver_count || 0),
        },
        teammates: teamRows.map((row) => ({
          id: row.user_id,
          name: row.name,
          email: row.username,
        })),
      });
    } catch (error) {
      console.error("Sponsor info fetch error:", error);
      return res.status(500).json({ message: "Unable to load sponsor info" });
    }
  });

  router.put("/organization", requireSponsor, async (req, res) => {
    try {
      const sponsorId = req.sponsorOrg.sponsor_id;
      const { companyName, pointValue } = req.body || {};

      const cleanCompany =
        typeof companyName === "string" && companyName.trim()
          ? companyName.trim()
          : req.sponsorOrg.company_name;
      const numericPointValue =
        pointValue === undefined || pointValue === null || pointValue === ""
          ? Number(req.sponsorOrg.point_value)
          : Number(pointValue);

      if (cleanCompany.length > 255) {
        return res.status(400).json({ message: "Company name is too long" });
      }
      if (!Number.isFinite(numericPointValue) || numericPointValue <= 0) {
        return res
          .status(400)
          .json({ message: "Point value must be a positive number" });
      }

      // Signup joins sponsors to an existing company by name, so names must stay unique.
      const [duplicates] = await pool.query(
        "SELECT sponsor_id FROM Sponsors WHERE LOWER(company_name) = LOWER(?) AND sponsor_id <> ? LIMIT 1;",
        [cleanCompany, sponsorId]
      );
      if (duplicates.length > 0) {
        return res
          .status(409)
          .json({ message: "Another organization already uses that name" });
      }

      await pool.query(
        "UPDATE Sponsors SET company_name = ?, point_value = ? WHERE sponsor_id = ?;",
        [cleanCompany, numericPointValue, sponsorId]
      );

      return res.json({
        message: "Sponsor info updated successfully",
        organization: {
          id: sponsorId,
          companyName: cleanCompany,
          pointValue: numericPointValue,
        },
      });
    } catch (error) {
      console.error("Sponsor info update error:", error);
      return res.status(500).json({ message: "Unable to update sponsor info" });
    }
  });

  // ---------------------------------------------------------------
  // Driver information: review list, review one driver, add a driver
  // ---------------------------------------------------------------

  router.get("/drivers", requireSponsor, async (req, res) => {
    try {
      const sponsorId = req.sponsorOrg.sponsor_id;
      const [rows] = await pool.query(
        `SELECT
           u.user_id,
           u.name,
           u.username,
           u.profile_picture_url,
           d.sponsor_id AS active_sponsor_id,
           COALESCE((SELECT SUM(p.point_change) FROM DriverPoints p
                     WHERE p.driver_id = u.user_id AND p.sponsor_id = ?), 0) AS points,
           (SELECT MAX(p.transaction_date) FROM DriverPoints p
            WHERE p.driver_id = u.user_id AND p.sponsor_id = ?) AS last_point_change
         FROM Users u
         JOIN Drivers d ON d.user_id = u.user_id
         WHERE u.role = 'Driver'
           AND (
             d.sponsor_id = ?
             OR EXISTS (SELECT 1 FROM DriverSponsorships ds
                        WHERE ds.driver_id = u.user_id AND ds.sponsor_id = ?)
           )
         ORDER BY u.name ASC;`,
        [sponsorId, sponsorId, sponsorId, sponsorId]
      );

      const pointValue = Number(req.sponsorOrg.point_value) || 0;
      return res.json(
        rows.map((row) => ({
          id: row.user_id,
          name: row.name,
          email: row.username,
          profilePictureUrl: row.profile_picture_url,
          points: Number(row.points),
          pointsDollarValue: Number((Number(row.points) * pointValue).toFixed(2)),
          isActiveSponsor: Number(row.active_sponsor_id) === Number(sponsorId),
          lastPointChange: row.last_point_change,
        }))
      );
    } catch (error) {
      console.error("Sponsor drivers fetch error:", error);
      return res.status(500).json({ message: "Unable to load drivers" });
    }
  });

  router.get("/drivers/:driverId", requireSponsor, async (req, res) => {
    try {
      const sponsorId = req.sponsorOrg.sponsor_id;
      const driverId = Number(req.params.driverId);
      if (!Number.isInteger(driverId) || driverId < 1) {
        return res.status(400).json({ message: "Invalid driver" });
      }

      if (!(await driverBelongsToSponsor(pool, driverId, sponsorId))) {
        return res
          .status(404)
          .json({ message: "Driver not found in your organization" });
      }

      const [[driverRows], [historyRows], [totalRows]] = await Promise.all([
        pool.query(
          `SELECT u.user_id, u.name, u.username, u.profile_picture_url, d.sponsor_id AS active_sponsor_id
           FROM Users u
           JOIN Drivers d ON d.user_id = u.user_id
           WHERE u.user_id = ? AND u.role = 'Driver'
           LIMIT 1;`,
          [driverId]
        ),
        pool.query(
          `SELECT id, point_change, reason, transaction_date
           FROM DriverPoints
           WHERE driver_id = ? AND sponsor_id = ?
           ORDER BY transaction_date DESC, id DESC
           LIMIT 50;`,
          [driverId, sponsorId]
        ),
        pool.query(
          "SELECT COALESCE(SUM(point_change), 0) AS total FROM DriverPoints WHERE driver_id = ? AND sponsor_id = ?;",
          [driverId, sponsorId]
        ),
      ]);

      if (driverRows.length === 0) {
        return res.status(404).json({ message: "Driver not found" });
      }

      const driver = driverRows[0];
      const points = totalRows[0]?.total || 0;

      return res.json({
        id: driver.user_id,
        name: driver.name,
        email: driver.username,
        profilePictureUrl: driver.profile_picture_url,
        isActiveSponsor: Number(driver.active_sponsor_id) === Number(sponsorId),
        points: Number(points),
        pointHistory: historyRows.map((row) => ({
          id: row.id,
          pointChange: row.point_change,
          reason: row.reason,
          date: row.transaction_date,
        })),
      });
    } catch (error) {
      console.error("Sponsor driver detail error:", error);
      return res.status(500).json({ message: "Unable to load driver" });
    }
  });

  router.post("/drivers", requireSponsor, async (req, res) => {
    let connection;
    try {
      const sponsorId = req.sponsorOrg.sponsor_id;
      const { name, email, password } = req.body || {};
      const cleanName = typeof name === "string" ? name.trim() : "";
      const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : "";

      if (!cleanName || !cleanEmail || typeof password !== "string" || !password) {
        return res
          .status(400)
          .json({ message: "Name, email, and a temporary password are required" });
      }
      if (!EMAIL_PATTERN.test(cleanEmail)) {
        return res.status(400).json({ message: "Please enter a valid email address" });
      }
      if (password.length < 8) {
        return res
          .status(400)
          .json({ message: "Temporary password must be at least 8 characters" });
      }

      const passwordHash = await bcrypt.hash(password, 12);
      connection = await pool.getConnection();
      await connection.beginTransaction();

      const [userInsert] = await connection.query(
        "INSERT INTO Users (name, username, password_hash, role) VALUES (?, ?, ?, 'Driver');",
        [cleanName, cleanEmail, passwordHash]
      );
      const driverId = userInsert.insertId;

      await connection.query(
        "INSERT INTO Drivers (user_id, sponsor_id, total_points) VALUES (?, ?, 0);",
        [driverId, sponsorId]
      );
      await connection.query(
        "INSERT INTO DriverSponsorships (driver_id, sponsor_id) VALUES (?, ?);",
        [driverId, sponsorId]
      );

      await createAuditLog(
        cleanEmail,
        "Driver Application",
        "ACCEPTED",
        `Driver ID: ${driverId}; Sponsor ID: ${sponsorId}; Reason: Driver account created by sponsor user ID ${req.userId}`,
        connection
      );

      await connection.commit();
      return res.status(201).json({
        message: `${cleanName} was added to ${req.sponsorOrg.company_name}`,
        driver: { id: driverId, name: cleanName, email: cleanEmail },
      });
    } catch (error) {
      if (connection) await connection.rollback();
      if (error.code === "ER_DUP_ENTRY") {
        return res.status(409).json({
          message:
            "An account with that email already exists. Existing drivers must apply to your organization.",
        });
      }
      console.error("Sponsor add driver error:", error);
      return res.status(500).json({ message: "Unable to add driver" });
    } finally {
      if (connection) connection.release();
    }
  });

  // ---------------------------------------------------------------
  // Driver purchase history and fulfillment status (own drivers only)
  // ---------------------------------------------------------------

  router.get("/drivers/:driverId/purchases", requireSponsor, async (req, res) => {
    try {
      const sponsorId = req.sponsorOrg.sponsor_id;
      const driverId = Number(req.params.driverId);
      if (!Number.isSafeInteger(driverId) || driverId < 1) {
        return res.status(400).json({ message: "Invalid driver" });
      }
      if (!(await driverBelongsToSponsor(pool, driverId, sponsorId))) {
        return res.status(404).json({ message: "Driver not found in your organization" });
      }

      // Only purchases paid with this organization's points.
      // status_updated_at comes from migration 011; history still loads without it.
      const historyQuery = (updatedAt) => pool.query(
        `SELECT purchase_id, item_title, item_image_url, points_spent, status, purchased_at,
                delivery_address, contact_email, ${updatedAt} AS status_updated_at
         FROM DriverPurchases
         WHERE driver_id = ? AND sponsor_id = ?
         ORDER BY purchased_at DESC, purchase_id DESC;`,
        [driverId, sponsorId]
      );
      let rows;
      try {
        [rows] = await historyQuery("status_updated_at");
      } catch (error) {
        if (error.code !== "ER_BAD_FIELD_ERROR") throw error;
        [rows] = await historyQuery("NULL");
      }
      const pointValue = Number(req.sponsorOrg.point_value) || 0;
      return res.json(
        rows.map((row) => ({
          id: row.purchase_id,
          itemTitle: row.item_title,
          imageUrl: row.item_image_url || "",
          pointsSpent: Number(row.points_spent),
          dollarValue: Number((Number(row.points_spent) * pointValue).toFixed(2)),
          status: row.status,
          purchasedAt: row.purchased_at,
          deliveryAddress: row.delivery_address || "",
          contactEmail: row.contact_email || "",
          statusUpdatedAt: row.status_updated_at || null,
        }))
      );
    } catch (error) {
      console.error("Sponsor purchase history error:", error);
      return res.status(500).json({ message: "Unable to load purchase history" });
    }
  });

  router.patch("/purchases/:purchaseId/status", requireSponsor, async (req, res) => {
    const sponsorId = req.sponsorOrg.sponsor_id;
    const purchaseId = Number(req.params.purchaseId);
    const status = req.body?.status;
    if (!Number.isSafeInteger(purchaseId) || purchaseId < 1) {
      return res.status(400).json({ message: "Invalid purchase" });
    }
    if (!PURCHASE_STATUSES.includes(status)) {
      return res.status(400).json({ message: `Status must be one of: ${PURCHASE_STATUSES.join(", ")}` });
    }

    let connection;
    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();

      const [owners] = await connection.query(
        "SELECT driver_id FROM DriverPurchases WHERE purchase_id = ? AND sponsor_id = ? LIMIT 1;",
        [purchaseId, sponsorId]
      );
      if (owners.length === 0) {
        await connection.rollback();
        return res.status(404).json({ message: "Purchase not found" });
      }
      const driverId = owners[0].driver_id;
      if (!(await driverBelongsToSponsor(connection, driverId, sponsorId))) {
        await connection.rollback();
        return res.status(403).json({ message: "Driver does not belong to your sponsor organization" });
      }

      // Same lock order as checkout and driver cancellation: driver row, then purchase.
      await connection.query("SELECT user_id FROM Drivers WHERE user_id = ? FOR UPDATE;", [driverId]);
      const [purchases] = await connection.query(
        `SELECT p.purchase_id, p.item_title, p.points_spent, p.status, u.username
         FROM DriverPurchases p JOIN Users u ON u.user_id = p.driver_id
         WHERE p.purchase_id = ? AND p.sponsor_id = ? FOR UPDATE;`,
        [purchaseId, sponsorId]
      );
      const purchase = purchases[0];
      if (!purchase) {
        await connection.rollback();
        return res.status(404).json({ message: "Purchase not found" });
      }
      if (purchase.status === "CANCELLED") {
        await connection.rollback();
        return res.status(409).json({ message: "Cancelled purchases cannot be changed; the points were already refunded" });
      }
      if (purchase.status === status) {
        await connection.rollback();
        return res.status(409).json({ message: `This purchase is already ${status.toLowerCase()}` });
      }

      await connection.query(
        `UPDATE DriverPurchases SET status = ?, status_updated_at = NOW(), status_updated_by = ?
         WHERE purchase_id = ? AND sponsor_id = ?;`,
        [status, req.userId, purchaseId, sponsorId]
      );

      let refundedPoints = 0;
      if (status === "CANCELLED") {
        refundedPoints = Number(purchase.points_spent);
        const reason = `Refund for purchase #${purchaseId} cancelled by sponsor: ${purchase.item_title}`.slice(0, 255);
        await connection.query(
          "UPDATE Drivers SET total_points = COALESCE(total_points, 0) + ? WHERE user_id = ?;",
          [refundedPoints, driverId]
        );
        await connection.query(
          "INSERT INTO DriverPoints (driver_id, sponsor_id, point_change, reason) VALUES (?, ?, ?, ?);",
          [driverId, sponsorId, refundedPoints, reason]
        );
        await createAuditLog(
          purchase.username,
          "Point Change",
          "Success",
          `Driver ID: ${driverId}; Sponsor ID: ${sponsorId}; Points changed by ${refundedPoints}; Reason: ${reason}`,
          connection
        );
      }

      const label = PURCHASE_STATUS_LABELS[status];
      await connection.query(
        "INSERT INTO UserAlerts (user_id, alert_type, message) VALUES (?, 'purchase', ?);",
        [
          driverId,
          `Your order #${purchaseId} (${purchase.item_title.slice(0, 200)}) is now ${label}.` +
            (refundedPoints ? ` ${refundedPoints} points were refunded.` : ""),
        ]
      );

      await connection.commit();
      return res.json({
        message: `Purchase #${purchaseId} marked as ${label}.`,
        status,
        refundedPoints,
      });
    } catch (error) {
      if (connection) await connection.rollback();
      if (error.code === "ER_BAD_FIELD_ERROR") {
        return res.status(503).json({
          message: "Updating purchase status needs database migration 011. Ask an administrator to apply it.",
        });
      }
      console.error("Sponsor purchase status error:", error);
      return res.status(500).json({ message: "Unable to update purchase status" });
    } finally {
      if (connection) connection.release();
    }
  });

  // ---------------------------------------------------------------
  // Audit log reports for this sponsor's organization only
  // ---------------------------------------------------------------

  router.get("/audit-logs", requireSponsor, async (req, res) => {
    try {
      const sponsorId = req.sponsorOrg.sponsor_id;
      const { category, startDate, endDate, driverId } = req.query;

      if (category && category !== "All" && !AUDIT_CATEGORIES.includes(category)) {
        return res.status(400).json({ message: "Unknown audit log category" });
      }
      for (const value of [startDate, endDate]) {
        if (value && !DATE_PATTERN.test(String(value))) {
          return res.status(400).json({ message: "Dates must use the YYYY-MM-DD format" });
        }
      }
      if (startDate && endDate && startDate > endDate) {
        return res.status(400).json({ message: "The start date must be on or before the end date" });
      }
      let numericDriverId = null;
      if (driverId !== undefined && driverId !== "" && driverId !== "All") {
        numericDriverId = Number(driverId);
        if (!Number.isSafeInteger(numericDriverId) || numericDriverId < 1) {
          return res.status(400).json({ message: "Choose a valid driver" });
        }
      }

      // A log belongs to this organization when it names this sponsor, or names no
      // sponsor but concerns one of this organization's drivers or sponsor users
      // (login attempts and password changes). Before migration 011 there are no
      // driver_id/sponsor_id columns, so the IDs are read from the details text
      // ("Driver ID: n; Sponsor ID: n"), exactly as the migration backfills them.
      const buildQuery = (withIdColumns) => {
        const driverCol = withIdColumns ? "A.driver_id" : auditTextId("Driver");
        const sponsorCol = withIdColumns ? "A.sponsor_id" : auditTextId("Sponsor");
        const logDriver = `COALESCE(${driverCol}, CASE WHEN U.role = 'Driver' THEN U.user_id END)`;
        const conditions = [
          `(${sponsorCol} = ?
            OR (${sponsorCol} IS NULL AND (
              ${logDriver} IN (
                SELECT driver_id FROM DriverSponsorships WHERE sponsor_id = ?
                UNION SELECT user_id FROM Drivers WHERE sponsor_id = ?)
              OR U.user_id IN (SELECT user_id FROM SponsorUsers WHERE sponsor_id = ?))))`,
        ];
        const params = [sponsorId, sponsorId, sponsorId, sponsorId];

        if (category && category !== "All") {
          conditions.push("A.event_category = ?");
          params.push(category);
        }
        if (startDate) {
          conditions.push("A.event_date >= ?");
          params.push(`${startDate} 00:00:00`);
        }
        if (endDate) {
          conditions.push("A.event_date <= ?");
          params.push(`${endDate} 23:59:59`);
        }
        if (numericDriverId) {
          conditions.push(`${logDriver} = ?`);
          params.push(numericDriverId);
        }

        const sql = `SELECT A.log_id, A.event_date, A.username, A.event_category, A.status, A.details,
                  ${driverCol} AS driver_id, U.name AS user_name, U.role AS user_role
           FROM AuditLog A
           LEFT JOIN Users U ON U.username = A.username
             OR (A.username IS NULL AND U.user_id = ${driverCol})
           WHERE ${conditions.join(" AND ")}
           ORDER BY A.event_date DESC, A.log_id DESC
           LIMIT ${AUDIT_LOG_LIMIT};`;
        return [sql, params];
      };

      const [rows] = await withAuditIdColumns(
        () => pool.query(...buildQuery(true)),
        () => pool.query(...buildQuery(false))
      );

      return res.json(
        rows.map((row) => {
          const details = String(row.details || "");
          const pointMatch = /Points changed by (-?\d+)/.exec(details);
          const reasonMatch = /Reason: (.*)$/s.exec(details);
          return {
            id: row.log_id,
            date: row.event_date,
            username: row.username,
            userName: row.user_name || null,
            userRole: row.user_role || null,
            driverId: row.driver_id === null || row.driver_id === undefined ? null : Number(row.driver_id),
            category: row.event_category,
            status: row.status,
            details,
            pointChange: pointMatch ? Number(pointMatch[1]) : null,
            reason: reasonMatch ? reasonMatch[1].trim() : null,
          };
        })
      );
    } catch (error) {
      console.error("Sponsor audit log error:", error);
      return res.status(500).json({ message: "Unable to load audit logs" });
    }
  });

  // ---------------------------------------------------------------
  // Assume a driver's identity / view the site as a driver
  // ---------------------------------------------------------------

  router.post("/impersonate", requireSponsor, async (req, res) => {
    try {
      const session = req.sessionData;
      const driverId = Number((req.body || {}).driverId);

      if (session.originalSponsorUserId) {
        return res
          .status(400)
          .json({ message: "Stop viewing as the current driver first" });
      }
      if (!Number.isInteger(driverId) || driverId < 1) {
        return res.status(400).json({ message: "Choose a driver to view as" });
      }

      const [rows] = await pool.query(
        "SELECT user_id, name, username, role FROM Users WHERE user_id = ? LIMIT 1;",
        [driverId]
      );
      if (rows.length === 0 || rows[0].role !== "Driver") {
        return res.status(404).json({ message: "Driver not found" });
      }
      if (!(await driverBelongsToSponsor(pool, driverId, req.sponsorOrg.sponsor_id))) {
        return res
          .status(403)
          .json({ message: "You can only view as drivers in your organization" });
      }

      const driver = rows[0];
      session.originalSponsorUserId = session.userId;
      session.userId = driver.user_id;
      session.role = "Driver";
      session.sponsorImpersonating = {
        userId: driver.user_id,
        name: driver.name,
        email: driver.username,
        role: "Driver",
      };

      return res.json({
        message: `Now viewing site as ${driver.name} (Driver)`,
        role: "Driver",
        sponsorImpersonating: session.sponsorImpersonating,
      });
    } catch (error) {
      console.error("Sponsor impersonate error:", error);
      return res.status(500).json({ message: "Failed to switch to driver view" });
    }
  });

  // No requireSponsor here: while impersonating, the session role is "Driver".
  router.post("/stop-impersonating", (req, res) => {
    const session = req.sessionData;
    if (!session.originalSponsorUserId) {
      return res.status(400).json({ message: "You are not viewing as a driver" });
    }

    session.userId = session.originalSponsorUserId;
    session.role = "Sponsor";
    delete session.originalSponsorUserId;
    delete session.sponsorImpersonating;

    return res.json({ message: "Returned to Sponsor view", role: "Sponsor" });
  });

  return router;
}

module.exports = {
  createSponsorUsersRouter,
  getSponsorOrgForUser,
  driverBelongsToSponsor,
};