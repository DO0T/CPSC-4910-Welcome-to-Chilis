const express = require("express");
const cors = require("cors");
require("dotenv").config({ path: require("path").join(__dirname, ".env") });
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 5000;

const mysql = require("mysql2/promise");
const bcrypt = require("bcrypt");
const crypto = require("crypto");
const nodemailer = require("nodemailer"); // Added for sending emails

app.use(cors());
app.use(express.json({limit: "50mb"}));

const pool = require("./db");
const { insertAuditLog, withAuditIdColumns } = require('./audit-log');
const { createSponsorCatalogRouter } = require('./sponsor-catalog');
const { createAlertRouter } = require('./alerts');
const { createDriverApplicationsRouter } = require('./driver-applications');
const { createDriverSponsorshipsRouter } = require('./driver-sponsorships');
const { createPostRemovalRouter } = require('./post-removal');
const { createDriverCatalogRouter } = require('./driver-catalog');
const { createSponsorApplicationsRouter } = require('./sponsor-applications');
const { createMessagingRouter } = require('./messaging');
const { createSupportRouter } = require('./support');
const { createPointDisputesRouter } = require('./point-disputes');
const { createSponsorUsersRouter, getSponsorOrgForUser, driverBelongsToSponsor } = require('./sponsor-users');
const { loadEbaySecrets } = require('./ebay-secrets');

async function verifyDatabaseConnection() {
  try {
    const connection = await pool.getConnection();
    console.log("Database connection successful");

    try {
      await connection.query("ALTER TABLE Users MODIFY COLUMN role ENUM('Driver', 'Sponsor', 'Admin', 'None') NOT NULL DEFAULT 'Driver';");
    } catch (migrationError) {
      console.warn("Schema check note:", migrationError.message);
    }

    connection.release();
  } catch (error) {
    console.error("Database connection failed:", error.message);
  }
}

async function createAuditLog(
  username,
  eventCategory,
  status,
  details,
  db = pool
) {
  await insertAuditLog(db, username, eventCategory, status, details);
}

function hashResetToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

// Ends every session that is acting as, or originated from, the given user.
function endSessionsForUser(userId) {
  for (const [tokenKey, sess] of sessions.entries()) {
    if (
      sess.userId === userId ||
      sess.originalAdminId === userId ||
      sess.originalSponsorUserId === userId
    ) {
      sessions.delete(tokenKey);
    }
  }
}

const MIN_PASSWORD_LENGTH = 8;

// When a user stops being a Driver, their Drivers row is kept (it anchors point,
// application and purchase history through foreign keys) but every sponsorship
// is ended so they no longer appear in any sponsor organization.
async function detachDriverRecord(db, userId) {
  await db.query("DELETE FROM DriverSponsorships WHERE driver_id = ?;", [userId]);
  await db.query("UPDATE Drivers SET sponsor_id = NULL WHERE user_id = ?;", [userId]);
}

async function logApplicationChange(
  driverId,
  sponsorId,
  status,
  reason,
  db = pool
) {
  if (status !== "ACCEPTED" && status !== "REJECTED") {
    throw new Error("Application status must be ACCEPTED or REJECTED");
  }

  if (!reason) {
    throw new Error("A reason is required for an application decision");
  }

  await createAuditLog(
    null,
    "Driver Application",
    status,
    `Driver ID: ${driverId}; Sponsor ID: ${sponsorId}; Reason: ${reason}`,
    db
  );
}

app.get("/api/health", (req, res) => {
  res.json(
    {
      status: "ok",
      message: "Welcome to Chili's API is running",
    });
});

// --- SESSION & TOKEN STORAGE ---
const sessions = new Map();
const SESSION_DURATION_MS = 12 * 60 * 60 * 1000;

// Reset tokens are stored (hashed) in PasswordResetTokens so a link works on any
// server instance and survives restarts.
const RESET_TOKEN_DURATION_MINUTES = 60;

// Configure the email transporter using Mailtrap sandbox
const transporter = nodemailer.createTransport({
  host: process.env.EMAIL_HOST,
  port: Number(process.env.EMAIL_PORT) || 2525,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

function requireLogin(req, res, next) {
  const authorization = req.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const session = sessions.get(token);

  if (!session || session.expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    return res.status(401).json({ message: "Please log in to continue" });
  }

  req.userId = session.userId;
  req.userRole = session.role;
  req.authToken = token;
  req.sessionData = session;
  req.isAdmin = session.role === "Admin" || session.originalRole === "Admin";
  next();
}

function requireAdmin(req, res, next) {
  if (!req.isAdmin) {
    return res.status(403).json({
      message: "Admin access required"
    });
  }

  next();
}

app.use('/api/sponsor/catalog', requireLogin, createSponsorCatalogRouter(pool));
app.use('/api/alerts', requireLogin, createAlertRouter(pool));
app.use('/api/driver/applications', requireLogin, createDriverApplicationsRouter(pool, createAuditLog));
app.use('/api/driver/sponsorships', requireLogin, createDriverSponsorshipsRouter(pool));
app.use('/api/driver/catalog', requireLogin, createDriverCatalogRouter(pool));
app.use('/api/sponsor/applications', requireLogin, createSponsorApplicationsRouter(pool, createAuditLog));
app.use('/api/messaging', requireLogin, createMessagingRouter(pool));
app.use('/api/support', requireLogin, createSupportRouter(pool));
app.use('/api/point-disputes', requireLogin, createPointDisputesRouter(pool));
app.use('/api/sponsor/policy', requireLogin);
app.use('/api/driver/post-removal-access', requireLogin);
app.use('/api', createPostRemovalRouter(pool));
app.use('/api/sponsor', requireLogin, createSponsorUsersRouter(pool, createAuditLog));

function isValidPictureUrl(value) {
  if (!value) return true;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol);
  } catch {
    return false;
  }
}

// Helper function to get current session & impersonation state
app.get("/api/session", requireLogin, async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT user_id, name, username, role, profile_picture_url, point_alerts_enabled FROM Users WHERE user_id = ? LIMIT 1;",
      [req.userId]
    );
    const activeUser = rows[0] || null;
    return res.json({
      userId: req.userId,
      role: req.userRole,
      pointAlertsEnabled: activeUser ? Number(activeUser.point_alerts_enabled) === 1 : true,
      isAdmin: req.isAdmin,
      impersonating: req.sessionData.impersonating || null,
      originalAdminId: req.sessionData.originalAdminId || null,
      user: activeUser
        ? {
          id: activeUser.user_id,
          name: activeUser.name,
          email: activeUser.username,
          role: activeUser.role,
          profilePictureUrl: activeUser.profile_picture_url,
        }
        : null,
      sponsorImpersonating: req.sessionData.sponsorImpersonating || null,
      originalSponsorUserId: req.sessionData.originalSponsorUserId || null,
    });
  } catch (error) {
    console.error("Session fetch error:", error);
    return res.status(500).json({ message: "Internal Server Error" });
  }
});

app.post("/api/signup", async (req, res) => {
  let connection;
  try {
    const { name, email, password, profilePictureUrl, role = "Driver", companyName } = req.body || {};
    const cleanName = typeof name === "string" ? name.trim() : "";
    const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
    const cleanProfilePictureUrl = typeof profilePictureUrl === "string" ? profilePictureUrl.trim() : "";
    const cleanCompanyName = typeof companyName === "string" ? companyName.trim() : "";

    if (!cleanName || !cleanEmail || typeof password !== "string" || !password) {
      return res.status(400).json({ message: "Name, email, and password are required" });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ message: "Please enter a valid email address" });
    }

    if (role !== "Driver" && role !== "Sponsor") {
      return res.status(400).json({ message: "Please choose Driver or Sponsor" });
    }

    if (role === "Sponsor" && !cleanCompanyName) {
      return res.status(400).json({ message: "Company name is required for sponsor accounts" });
    }

    if (cleanProfilePictureUrl && !isValidPictureUrl(cleanProfilePictureUrl)) {
      return res
        .status(400)
        .json({ message: "Profile picture must be a valid HTTP or HTTPS URL" });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    connection = await pool.getConnection();
    await connection.beginTransaction();

    const [result] = await connection.query(
      "INSERT INTO Users (name, username, password_hash, role, profile_picture_url) VALUES (?, ?, ?, ?, ?);",
      [cleanName, cleanEmail, passwordHash, role, cleanProfilePictureUrl || null]
    );

    if (role === "Sponsor") {
      // Reuse existing sponsor company if name matches, otherwise create new
      const [existingSponsors] = await connection.query(
        "SELECT sponsor_id FROM Sponsors WHERE LOWER(company_name) = LOWER(?) LIMIT 1;",
        [cleanCompanyName]
      );
      let sponsorId;
      if (existingSponsors.length > 0) {
        sponsorId = existingSponsors[0].sponsor_id;
      } else {
        const [sponsor] = await connection.query(
          "INSERT INTO Sponsors (company_name) VALUES (?);",
          [cleanCompanyName]
        );
        sponsorId = sponsor.insertId;
      }
      await connection.query(
        "INSERT INTO SponsorUsers (user_id, sponsor_id) VALUES (?, ?);",
        [result.insertId, sponsorId]
      );
    } else {
      await connection.query(
        "INSERT INTO Drivers (user_id, total_points) VALUES (?, 0);",
        [result.insertId]
      );
    }

    await connection.commit();

    return res.status(201).json({
      message: "Account created successfully",
      id: result.insertId,
      name: cleanName,
      role,
      profilePictureUrl: cleanProfilePictureUrl || null
    });
  } catch (error) {
    if (connection) await connection.rollback();
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: "An account with this email already exists" });
    }
    console.error("Signup error:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  } finally {
    if (connection) connection.release();
  }
});

async function recordFailedLogin(email, details) {
  await createAuditLog(email, "Login Attempt", "Failure", details);

  const [rows] = await pool.query(
    `SELECT COUNT(*) AS failure_count
     FROM AuditLog
     WHERE username = ?
       AND event_category = 'Login Attempt'
       AND status = 'Failure'
       AND event_date >= UTC_TIMESTAMP() - INTERVAL 5 MINUTE;`,
    [email]
  );

  if (Number(rows[0]?.failure_count || 0) <= 20) return;

  const message = `More than 20 failed login attempts in 5 minutes for: ${email}`;
  await pool.query(
    `INSERT INTO UserAlerts (user_id, alert_type, message)
     SELECT admin.user_id, 'SECURITY ALERT', ?
     FROM Users AS admin
     WHERE admin.role = 'Admin'
       AND NOT EXISTS (
         SELECT 1
         FROM UserAlerts
         WHERE alert_type = 'SECURITY ALERT'
           AND message = ?
           AND created_at >= UTC_TIMESTAMP() - INTERVAL 5 MINUTE
       );`,
    [message, message]
  );
}

app.post("/api/login", async (req, res) => {
  try {
    const { username, password } = req.body;
    const email = typeof username === "string" ? username.trim().toLowerCase() : "";

    if (!email || !password) {
      return res.status(400).json({ message: "Username and password are required" });
    }

    const query = "SELECT * FROM Users WHERE username = ?;";
    const [rows] = await pool.query(query, [email]);

    if (rows.length === 0) {
      await recordFailedLogin(email, "Invalid username or password");
      return res.status(401).json({ message: "Invalid username or password" });
    }

    const userRecord = rows[0];
    const match = await bcrypt.compare(password, userRecord.password_hash);

    if (match) {
      if (!userRecord.role || userRecord.role === "None") {
        await recordFailedLogin(email, "Account has no assigned role");
        return res.status(403).json({
          message:
            "Your account currently has no active role assigned. Please contact an administrator.",
        });
      }

      await pool.query(
        "INSERT INTO AuditLog (username, event_category, status, details) VALUES (?, 'Login Attempt', 'Success', 'User logged in successfully');",
        [email]
      );
      const sessionToken = crypto.randomBytes(32).toString("hex");
      sessions.set(sessionToken, {
        userId: userRecord.user_id,
        role: userRecord.role,
        expiresAt: Date.now() + SESSION_DURATION_MS
      });

      return res.status(200).json({
        message: "Login successful",
        token: sessionToken,
        role: userRecord.role,
        id: userRecord.user_id,
        name: userRecord.name,
        profilePictureUrl: userRecord.profile_picture_url
      });
    } else {
      await recordFailedLogin(email, "Invalid username or password");
      return res.status(401).json({ message: "Invalid username or password" });
    }
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

app.post("/api/logout", requireLogin, (req, res) => {
  sessions.delete(req.authToken);
  return res.json({ message: "Logged out successfully" });
});

// Password Resetting

// Request Password Reset Link
app.post("/api/forgot-password", async (req, res) => {
  try {
    const { email } = req.body || {};
    const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : "";

    if (!cleanEmail) {
      return res.status(400).json({ message: "Email is required" });
    }

    const [rows] = await pool.query(
      "SELECT user_id, name FROM Users WHERE username = ? LIMIT 1;",
      [cleanEmail]
    );

    if (rows.length > 0) {
      const resetToken = crypto.randomBytes(32).toString("hex");
      // Only the newest link for an account stays valid.
      await pool.query(
        "DELETE FROM PasswordResetTokens WHERE user_id = ? AND used_at IS NULL;",
        [rows[0].user_id]
      );
      await pool.query(
        `INSERT INTO PasswordResetTokens (token_hash, user_id, expires_at)
         VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL ${RESET_TOKEN_DURATION_MINUTES} MINUTE);`,
        [hashResetToken(resetToken), rows[0].user_id]
      );

      // Strip any trailing slash so the link never ends up with "//reset-password"
      const frontendBase = (process.env.FRONTEND_URL || "http://localhost:5173").replace(/\/+$/, "");
      const resetLink = `${frontendBase}/reset-password?token=${resetToken}`;

      await transporter.sendMail({
        from: '"Good Driver Incentive Program" <support@gooddriverprogram.com>',
        to: cleanEmail,
        subject: "Password Reset Request",
        text: `Hello ${rows[0].name},\n\nA password reset was requested for your account. Please click the link below to set a new password:\n\n${resetLink}\n\nThis link will expire in 1 hour. If you did not request this, you can safely ignore this email.`,
      });
    }

    return res.status(200).json({
      message: "If an account with that email exists, a password reset link has been sent.",
    });
  } catch (error) {
    console.error("Forgot password error:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});


// Submit new password function
app.post("/api/reset-password", async (req, res) => {
  let connection;
  try {
    const { token, newPassword } = req.body || {};

    if (typeof token !== "string" || !token || typeof newPassword !== "string" || !newPassword) {
      return res
        .status(400)
        .json({ message: "Token and new password are required" });
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
      });
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    connection = await pool.getConnection();
    await connection.beginTransaction();

    const [tokenRows] = await connection.query(
      `SELECT t.user_id, u.username
       FROM PasswordResetTokens t JOIN Users u ON u.user_id = t.user_id
       WHERE t.token_hash = ? AND t.used_at IS NULL AND t.expires_at > UTC_TIMESTAMP()
       LIMIT 1 FOR UPDATE;`,
      [hashResetToken(token)]
    );
    if (tokenRows.length === 0) {
      await connection.rollback();
      return res.status(400).json({ message: "Invalid or expired reset token" });
    }
    const { user_id: userId, username } = tokenRows[0];

    const [updated] = await connection.query(
      "UPDATE Users SET password_hash = ? WHERE user_id = ?;",
      [passwordHash, userId]
    );
    if (updated.affectedRows !== 1) {
      await connection.rollback();
      return res.status(400).json({ message: "Invalid or expired reset token" });
    }

    await connection.query(
      "UPDATE PasswordResetTokens SET used_at = UTC_TIMESTAMP() WHERE user_id = ? AND used_at IS NULL;",
      [userId]
    );
    await createAuditLog(
      username,
      "Password Change",
      "Success",
      `User ID: ${userId}; Password reset via email token link`,
      connection
    );
    await connection.commit();

    // Anyone still signed in with the old password is logged out.
    endSessionsForUser(userId);

    return res.status(200).json({
      message: "Password has been successfully reset. You may now log in.",
    });
  } catch (error) {
    if (connection) await connection.rollback();
    console.error("Reset password error:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  } finally {
    if (connection) connection.release();
  }
});

// --- PROFILE & DASHBOARD ROUTES ---

app.get("/api/profile", requireLogin, async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT user_id, name, username, role, profile_picture_url, point_alerts_enabled FROM Users WHERE user_id = ? LIMIT 1;",
      [req.userId]
    );
    if (rows.length === 0) return res.status(404).json({ message: "User not found" });

    const user = rows[0];
    return res.json({
      id: user.user_id,
      name: user.name,
      email: user.username,
      role: user.role,
      profilePictureUrl: user.profile_picture_url,
      isAdmin: req.isAdmin,
      impersonating: req.sessionData.impersonating || null,
      pointAlertsEnabled: Number(user.point_alerts_enabled) === 1,
    });
  } catch (error) {
    console.error("Profile fetch error:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

app.put("/api/profile", requireLogin, async (req, res) => {
  try {
    const { name, email, profilePictureUrl, currentPassword, newPassword, pointAlertsEnabled } = req.body || {};
    const cleanName = typeof name === "string" ? name.trim() : "";
    const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
    const cleanPictureUrl = typeof profilePictureUrl === "string" ? profilePictureUrl.trim() : "";

    if (!cleanName || !cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ message: "A valid name and email are required" });
    }
    if (!isValidPictureUrl(cleanPictureUrl)) {
      return res.status(400).json({ message: "Profile picture must be a valid HTTP or HTTPS URL" });
    }

    const [duplicates] = await pool.query(
      "SELECT user_id FROM Users WHERE username = ? AND user_id <> ? LIMIT 1;",
      [cleanEmail, req.userId]
    );
    if (duplicates.length > 0) {
      return res.status(409).json({ message: "That email is already in use" });
    }

    const [currentRows] = await pool.query(
      "SELECT username, password_hash FROM Users WHERE user_id = ? LIMIT 1;",
      [req.userId]
    );
    if (currentRows.length === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    // A sponsor viewing the site as one of their drivers must not be able to take
    // over the account by changing its login email or password.
    if (req.sessionData.originalSponsorUserId) {
      if (cleanEmail !== String(currentRows[0].username).toLowerCase() || newPassword) {
        return res.status(403).json({
          message: "Email and password cannot be changed while viewing as a driver",
        });
      }
    }

    let passwordHash;
    if (newPassword) {
      if (typeof newPassword !== "string" || newPassword.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({
          message: `New password must be at least ${MIN_PASSWORD_LENGTH} characters`,
        });
      }
      // Only an Admin who is viewing the site as another user may skip the current
      // password; everyone else (including Admins on their own account) must enter it.
      if (!req.sessionData.originalAdminId) {
        if (typeof currentPassword !== "string" || !currentPassword) {
          return res
            .status(400)
            .json({ message: "Enter your current password to change it" });
        }
        if (!(await bcrypt.compare(currentPassword, currentRows[0].password_hash))) {
          return res
            .status(401)
            .json({ message: "Current password is incorrect" });
        }
      }
      passwordHash = await bcrypt.hash(newPassword, 12);
    }

    let connection;
    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();

      if (passwordHash) {
        await connection.query(
          "UPDATE Users SET name = ?, username = ?, profile_picture_url = ?, password_hash = ? WHERE user_id = ?;",
          [cleanName, cleanEmail, cleanPictureUrl || null, passwordHash, req.userId]
        );

        await createAuditLog(
          cleanEmail,
          "Password Change",
          "Success",
          `User ID: ${req.userId}; Password changed through profile update`,
          connection
        );
      }
      else {
        await connection.query(
          "UPDATE Users SET name = ?, username = ?, profile_picture_url = ? WHERE user_id = ?;",
          [cleanName, cleanEmail, cleanPictureUrl || null, req.userId]
        );
      }

      if (typeof pointAlertsEnabled === "boolean") {
        await connection.query(
          "UPDATE Users SET point_alerts_enabled = ? WHERE user_id = ?;",
          [pointAlertsEnabled ? 1 : 0, req.userId]
        );
      }

      await connection.commit();
    }
    catch (error) {
      if (connection) {
        await connection.rollback();
      }

      throw error;
    }
    finally {
      if (connection) {
        connection.release();
      }
    }

    return res.json({
      message: "Profile updated successfully",
      profile: { name: cleanName, email: cleanEmail, profilePictureUrl: cleanPictureUrl || null, pointAlertsEnabled, }
    });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: "That email is already in use" });
    }
    console.error("Profile update error:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

app.get("/api/about", async (req, res) => {
  try {
    const query = "SELECT * FROM AboutPage ORDER BY CAST(SUBSTRING_INDEX(version_number, ' ', -1) AS UNSIGNED) DESC, id DESC;";
    const [rows] = await pool.query(query);
    res.json(rows);
  } catch (error) {
    console.error("Error fetching about info:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

app.get("/api/driver-points", requireLogin, requireAdmin, async (req, res) => {
  try {
    const query = `
      SELECT d.user_id AS driver_id, u.name AS driver_name, u.username AS driver_email,
             d.sponsor_id, s.company_name, d.total_points
      FROM Drivers d
      JOIN Users u ON u.user_id = d.user_id
      LEFT JOIN Sponsors s ON s.sponsor_id = d.sponsor_id;
    `;
    const [rows] = await pool.query(query);
    res.json(rows);
  } catch (error) {
    console.error("Error fetching driver points:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

app.post("/api/driver-points", requireLogin, async (req, res) => {
  const { driver_id, sponsor_id, point_change, reason } = req.body;
  const numericChange = Number(point_change);

  if (
    driver_id == null ||
    !Number.isSafeInteger(numericChange) ||
    numericChange === 0 ||
    !reason ||
    !String(reason).trim()
  ) {
    return res.status(400).json({
      error: "driver_id, a non-zero point_change, and reason are required",
    });
  }

  if (!req.isAdmin && req.userRole !== 'Sponsor') {
    return res.status(403).json({ error: 'Sponsor or admin access required' });
  }

  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();

    // Look up driver's current sponsor if sponsor_id was not explicitly passed
    const [driverRows] = await connection.query(
      "SELECT d.user_id, d.sponsor_id, d.total_points, u.username, u.point_alerts_enabled FROM Drivers d JOIN Users u ON u.user_id = d.user_id WHERE d.user_id = ? LIMIT 1;",
      [driver_id]
    );

    if (driverRows.length === 0) {
      await connection.rollback();
      return res.status(404).json({ error: "Driver not found" });
    }

    let effectiveSponsorId =
      sponsor_id != null ? Number(sponsor_id) : driverRows[0].sponsor_id;

    if (req.userRole === 'Sponsor') {
      // Sponsors always award/deduct points on behalf of their OWN organization,
      // even if the driver's currently active sponsor is a different one.
      const sponsorOrg = await getSponsorOrgForUser(connection, req.userId);
      if (!sponsorOrg) {
        await connection.rollback();
        return res.status(403).json({ error: "Your sponsor account is not linked to an organization" });
      }
      effectiveSponsorId = sponsorOrg.sponsor_id;

      if (!(await driverBelongsToSponsor(connection, driver_id, effectiveSponsorId))) {
        await connection.rollback();
        return res.status(403).json({ error: "Driver does not belong to your sponsor organization" });
      }
    }

    // Points are tracked per sponsor; points with no sponsor could never be spent.
    if (!effectiveSponsorId) {
      await connection.rollback();
      return res.status(400).json({
        error: "This driver has no active sponsor. Assign them to a sponsor before changing points.",
      });
    }

    await connection.query(
      `
        UPDATE Drivers
        SET total_points = COALESCE(total_points, 0) + ?
        WHERE user_id = ?;
      `,
      [numericChange, driver_id]
    );

    // Insert into DriverPoints ledger so Driver and Sponsor dashboards show recent activity
    await connection.query(
      `
        INSERT INTO DriverPoints (driver_id, sponsor_id, point_change, reason)
        VALUES (?, ?, ?, ?);
      `,
      [driver_id, effectiveSponsorId || null, numericChange, String(reason).trim()]
    );


    if (Number(driverRows[0].point_alerts_enabled) === 1) {
      const pointsAlertMessage = numericChange > 0
        ? "You gained " + numericChange + " points: " + String(reason).trim()
        : "You lost " + Math.abs(numericChange) + " points: " + String(reason).trim();
      await connection.query(
        "INSERT INTO UserAlerts (user_id, alert_type, message) VALUES (?, 'points', ?);",
        [Number(driver_id), pointsAlertMessage]
      );
    }

    await createAuditLog(
      driverRows[0].username,
      "Point Change",
      "Success",
      `Driver ID: ${driver_id}; Sponsor ID: ${effectiveSponsorId || "Admin"
      }; Points changed by ${numericChange}; Reason: ${String(reason).trim()}`,
      connection
    );

    await connection.commit();

    const [rows] = req.userRole === 'Sponsor'
      ? await connection.query(
        "SELECT COALESCE(SUM(point_change), 0) AS total_points FROM DriverPoints WHERE driver_id = ? AND sponsor_id = ?;",
        [driver_id, effectiveSponsorId]
      )
      : await connection.query("SELECT total_points FROM Drivers WHERE user_id = ?;", [driver_id]);

    res.status(200).json({
      message: "Driver points updated successfully",
      driver_id,
      point_change: numericChange,
      total_points: Number(rows[0].total_points),
    });
  } catch (error) {
    if (connection) await connection.rollback();
    console.error("Error updating driver points:", error);
    res.status(500).json({ error: "Internal Server Error" });
  } finally {
    if (connection) connection.release();
  }
});

app.get("/api/driver/points", requireLogin, async (req, res) => {
  try {
    const query = `SELECT d.sponsor_id,
      COALESCE((SELECT SUM(p.point_change) FROM DriverPoints p
        WHERE p.driver_id = d.user_id AND p.sponsor_id = d.sponsor_id), 0) AS total_points,
      COALESCE((SELECT SUM(p.point_change) FROM DriverPoints p
        WHERE p.driver_id = d.user_id AND p.sponsor_id IS NULL), 0) AS unassigned_points
      FROM Drivers d WHERE d.user_id = ?;`;
    const [rows] = await pool.query(query, [req.userId]);

    if (rows.length === 0) {
      return res.status(404).json({ error: "Driver not found" });
    }
    res.json({ total_points: Number(rows[0].total_points), unassigned_points: Number(rows[0].unassigned_points), sponsor_id: rows[0].sponsor_id });
  } catch (error) {
    console.error("Error fetching driver points:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// Recent point change history for the logged-in driver (feeds the dashboard's
// "recent activity" card). Reuses the existing DriverPoints ledger table —
// no schema changes. Scoped to req.userId so a driver only ever sees their own rows.
app.get("/api/driver/points-history", requireLogin, async (req, res) => {
  try {
    const query =
      "SELECT id, point_change, reason, transaction_date FROM DriverPoints " +
      "WHERE driver_id = ? AND sponsor_id = (SELECT sponsor_id FROM Drivers WHERE user_id = ?) ORDER BY transaction_date DESC LIMIT 20;";
    const [rows] = await pool.query(query, [req.userId, req.userId]);

    res.json(rows);
  } catch (error) {
    console.error("Error fetching driver points history:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// Sponsor dashboard data comes only from the sponsor linked to this session.
app.get("/api/sponsor/dashboard", requireLogin, async (req, res) => {
  try {
    const [accounts] = await pool.query(
      "SELECT u.role, s.sponsor_id, s.company_name " +
      "FROM Users u LEFT JOIN SponsorUsers su ON su.user_id = u.user_id " +
      "LEFT JOIN Sponsors s ON s.sponsor_id = su.sponsor_id " +
      "WHERE u.user_id = ? LIMIT 1;",
      [req.userId]
    );
    if (accounts.length === 0)
      return res.status(404).json({ message: "Account not found" });
    if (accounts[0].role !== "Sponsor" && !req.isAdmin) {
      return res.status(403).json({ message: "Sponsor access required" });
    }

    let { sponsor_id: sponsorId, company_name: companyName } = accounts[0];

    // If an Admin navigates to /sponsor-dashboard directly without selecting a specific Sponsor user,
    // default to the first Sponsor organization so they can still preview it.
    if (!sponsorId && req.isAdmin) {
      const [firstSponsor] = await pool.query(
        "SELECT sponsor_id, company_name FROM Sponsors ORDER BY sponsor_id ASC LIMIT 1;"
      );
      if (firstSponsor.length > 0) {
        sponsorId = firstSponsor[0].sponsor_id;
        companyName = `${firstSponsor[0].company_name} (Admin Preview)`;
      }
    }

    if (!sponsorId) {
      return res
        .status(404)
        .json({ message: "No organization is linked to this sponsor account" });
    }

    const [driversResult, pointsResult, activityResult] =
      await Promise.allSettled([
        pool.query(
          "SELECT COUNT(*) AS sponsored_drivers FROM (" +
          "SELECT user_id AS driver_id FROM Drivers WHERE sponsor_id = ? " +
          // Current memberships only; an approved application stays APPROVED after a drop.
          "UNION SELECT driver_id FROM DriverSponsorships WHERE sponsor_id = ?" +
          ") AS sponsor_drivers;",
          [sponsorId, sponsorId]
        ),
        pool.query(
          "SELECT COALESCE(SUM(point_change), 0) AS points_awarded_this_month " +
          "FROM DriverPoints WHERE sponsor_id = ? AND point_change > 0 " +
          "AND transaction_date >= DATE_FORMAT(CURRENT_DATE(), '%Y-%m-01') " +
          "AND transaction_date < DATE_FORMAT(CURRENT_DATE() + INTERVAL 1 MONTH, '%Y-%m-01');",
          [sponsorId]
        ),
        pool.query(
          "SELECT dp.id, dp.driver_id, dp.transaction_date, u.name AS driver_name, " +
          "dp.reason, dp.point_change FROM DriverPoints dp " +
          "LEFT JOIN Users u ON u.user_id = dp.driver_id " +
          "WHERE dp.sponsor_id = ? ORDER BY dp.transaction_date DESC, dp.id DESC LIMIT 10;",
          [sponsorId]
        ),
      ]);

    const unavailable = [];
    for (const [section, result] of [
      ["drivers", driversResult],
      ["points", pointsResult],
      ["activity", activityResult],
    ]) {
      if (result.status === "rejected") {
        console.error(
          `Sponsor dashboard ${section} query error:`,
          result.reason
        );
        unavailable.push(section);
      }
    }

    const activityRows =
      activityResult.status === "fulfilled" ? activityResult.value[0] : null;

    return res.json({
      sponsorId,
      companyName,
      sponsoredDrivers:
        driversResult.status === "fulfilled"
          ? Number(driversResult.value[0][0].sponsored_drivers)
          : null,
      pointsAwardedThisMonth:
        pointsResult.status === "fulfilled"
          ? Number(pointsResult.value[0][0].points_awarded_this_month)
          : null,
      recentActivity:
        activityRows?.map((row) => ({
          id: row.id,
          date: row.transaction_date,
          driver: row.driver_name || `Driver #${row.driver_id}`,
          reason: row.reason || "Point adjustment",
          points: row.point_change,
        })) ?? null,
      unavailable,
    });
  } catch (error) {
    console.error("Sponsor dashboard error:", error);
    if (
      error.code === "ER_NO_SUCH_TABLE" ||
      error.code === "ER_BAD_FIELD_ERROR"
    ) {
      return res.status(503).json({
        message:
          "Sponsor account data is not set up in the database yet. Ask your team to check the sponsor tables.",
      });
    }
    return res
      .status(500)
      .json({ message: "Unable to load the sponsor dashboard" });
  }
});

// Get all users with their role, sponsor organization affiliation, and driver points
app.get("/api/admin/users", requireLogin, requireAdmin, async (req, res) => {
  try {
    const query = `
      SELECT 
        u.user_id,
        u.name,
        u.username AS email,
        u.role,
        u.profile_picture_url AS profilePictureUrl,
        su.sponsor_id AS sponsorUserSponsorId,
        sp_user.company_name AS sponsorOrganization,
        d.sponsor_id AS driverSponsorId,
        sp_driver.company_name AS driverSponsorOrganization,
        COALESCE(d.total_points, 0) AS totalPoints
      FROM Users u
      LEFT JOIN SponsorUsers su ON su.user_id = u.user_id
      LEFT JOIN Sponsors sp_user ON sp_user.sponsor_id = su.sponsor_id
      LEFT JOIN Drivers d ON d.user_id = u.user_id
      LEFT JOIN Sponsors sp_driver ON sp_driver.sponsor_id = d.sponsor_id
      ORDER BY u.user_id ASC;
    `;
    const [rows] = await pool.query(query);

    const formattedUsers = rows.map((row) => ({
      id: row.user_id,
      name: row.name,
      email: row.email,
      role: row.role,
      profilePictureUrl: row.profilePictureUrl,
      sponsorId:
        row.role === "Sponsor"
          ? row.sponsorUserSponsorId
          : row.role === "Driver"
            ? row.driverSponsorId
            : null,
      affiliatedOrganization:
        row.role === "Sponsor"
          ? row.sponsorOrganization || "Unassigned"
          : row.role === "Driver"
            ? row.driverSponsorOrganization || "Unassigned"
            : null,
      totalPoints: row.role === "Driver" ? Number(row.totalPoints) : null,
    }));

    return res.json(formattedUsers);
  } catch (error) {
    console.error("Admin fetch users error:", error);
    return res.status(500).json({ message: "Failed to load users" });
  }
});

// Get all Sponsor Organizations (with user and driver counts)
app.get("/api/admin/sponsors", requireLogin, requireAdmin, async (req, res) => {
  try {
    const query = `
      SELECT 
        s.sponsor_id AS id,
        s.company_name AS companyName,
        s.point_value AS pointValue,
        COUNT(DISTINCT su.user_id) AS sponsorUserCount,
        COUNT(DISTINCT d.user_id) AS driverCount
      FROM Sponsors s
      LEFT JOIN SponsorUsers su ON su.sponsor_id = s.sponsor_id
      LEFT JOIN Drivers d ON d.sponsor_id = s.sponsor_id
      GROUP BY s.sponsor_id, s.company_name, s.point_value
      ORDER BY s.company_name ASC;
    `;
    const [rows] = await pool.query(query);
    return res.json(rows);
  } catch (error) {
    console.error("Admin fetch sponsors error:", error);
    return res
      .status(500)
      .json({ message: "Failed to load sponsor organizations" });
  }
});

//Create a new Sponsor Organization
app.post("/api/admin/sponsors", requireLogin, requireAdmin, async (req, res) => {
  try {
    const { companyName, pointValue = 0.01 } = req.body || {};
    const cleanCompany =
      typeof companyName === "string" ? companyName.trim() : "";
    const numericPointValue = Number(pointValue);

    if (!cleanCompany) {
      return res.status(400).json({ message: "Company name is required" });
    }
    if (!Number.isFinite(numericPointValue) || numericPointValue <= 0) {
      return res
        .status(400)
        .json({ message: "Point value must be a positive number" });
    }

    // Signup joins sponsors to an existing company by name, so names must stay unique.
    const [duplicates] = await pool.query(
      "SELECT sponsor_id FROM Sponsors WHERE LOWER(company_name) = LOWER(?) LIMIT 1;",
      [cleanCompany]
    );
    if (duplicates.length > 0) {
      return res.status(409).json({ message: "An organization with that name already exists" });
    }

    const [result] = await pool.query(
      "INSERT INTO Sponsors (company_name, point_value) VALUES (?, ?);",
      [cleanCompany, numericPointValue]
    );

    return res.status(201).json({
      message: "Sponsor organization created successfully",
      sponsor: {
        id: result.insertId,
        companyName: cleanCompany,
        pointValue: numericPointValue,
      },
    });
  } catch (error) {
    console.error("Create sponsor error:", error);
    return res
      .status(500)
      .json({ message: "Failed to create sponsor organization" });
  }
});

// Update a Sponsor Organization (company name or point value)
app.put(
  "/api/admin/sponsors/:sponsorId",
  requireLogin,
  requireAdmin,
  async (req, res) => {
    try {
      const sponsorId = Number(req.params.sponsorId);
      const { companyName, pointValue } = req.body || {};
      const cleanCompany =
        typeof companyName === "string" ? companyName.trim() : "";
      const numericPointValue = Number(pointValue);

      if (!cleanCompany || !Number.isFinite(numericPointValue) || numericPointValue <= 0) {
        return res.status(400).json({
          message: "Valid company name and positive point value are required",
        });
      }

      const [duplicates] = await pool.query(
        "SELECT sponsor_id FROM Sponsors WHERE LOWER(company_name) = LOWER(?) AND sponsor_id <> ? LIMIT 1;",
        [cleanCompany, sponsorId]
      );
      if (duplicates.length > 0) {
        return res.status(409).json({ message: "Another organization already uses that name" });
      }

      await pool.query(
        "UPDATE Sponsors SET company_name = ?, point_value = ? WHERE sponsor_id = ?;",
        [cleanCompany, numericPointValue, sponsorId]
      );

      return res.json({ message: "Sponsor organization updated successfully" });
    } catch (error) {
      console.error("Update sponsor error:", error);
      return res
        .status(500)
        .json({ message: "Failed to update sponsor organization" });
    }
  }
);

//Create a new User (Driver, Sponsor, or Admin) from the Admin Panel
app.post("/api/admin/users", requireLogin, requireAdmin, async (req, res) => {
  let connection;
  try {
    const {
      name,
      email,
      password,
      role = "Driver",
      sponsorId,
      newCompanyName,
      profilePictureUrl,
    } = req.body || {};

    const cleanName = typeof name === "string" ? name.trim() : "";
    const cleanEmail =
      typeof email === "string" ? email.trim().toLowerCase() : "";
    const cleanPic =
      typeof profilePictureUrl === "string" ? profilePictureUrl.trim() : "";
    const cleanCompany =
      typeof newCompanyName === "string" ? newCompanyName.trim() : "";

    if (!cleanName || !cleanEmail || !password) {
      return res
        .status(400)
        .json({ message: "Name, email, and password are required" });
    }
    if (!["Driver", "Sponsor", "Admin"].includes(role)) {
      return res
        .status(400)
        .json({ message: "Role must be Driver, Sponsor, or Admin" });
    }
    if (cleanPic && !isValidPictureUrl(cleanPic)) {
      return res
        .status(400)
        .json({ message: "Profile picture must be a valid HTTP/HTTPS URL" });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    connection = await pool.getConnection();
    await connection.beginTransaction();

    const [userInsert] = await connection.query(
      "INSERT INTO Users (name, username, password_hash, role, profile_picture_url) VALUES (?, ?, ?, ?, ?);",
      [cleanName, cleanEmail, passwordHash, role, cleanPic || null]
    );
    const newUserId = userInsert.insertId;

    let resolvedSponsorId = sponsorId ? Number(sponsorId) : null;
    if (role === "Sponsor" && !resolvedSponsorId && cleanCompany) {
      const [spInsert] = await connection.query(
        "INSERT INTO Sponsors (company_name) VALUES (?);",
        [cleanCompany]
      );
      resolvedSponsorId = spInsert.insertId;
    }

    if (role === "Sponsor") {
      if (!resolvedSponsorId) {
        await connection.rollback();
        return res.status(400).json({
          message:
            "Please select an existing Sponsor Organization or provide a new company name",
        });
      }
      await connection.query(
        "INSERT INTO SponsorUsers (user_id, sponsor_id) VALUES (?, ?);",
        [newUserId, resolvedSponsorId]
      );
    } else if (role === "Driver") {
      await connection.query(
        "INSERT INTO Drivers (user_id, sponsor_id, total_points) VALUES (?, ?, 0);",
        [newUserId, resolvedSponsorId || null]
      );
    }

    await connection.commit();
    return res.status(201).json({
      message: `${role} user created successfully`,
      userId: newUserId,
    });
  } catch (error) {
    if (connection) await connection.rollback();
    if (error.code === "ER_DUP_ENTRY") {
      return res
        .status(409)
        .json({ message: "An account with that email already exists" });
    }
    console.error("Admin create user error:", error);
    return res.status(500).json({ message: "Failed to create user" });
  } finally {
    if (connection) connection.release();
  }
});

// Update a User Account (Edit Role, Take Away Role, Update Info, Reset Password/Picture, Change Sponsor Affiliation)
app.put(
  "/api/admin/users/:userId",
  requireLogin,
  requireAdmin,
  async (req, res) => {
    let connection;
    try {
      const targetUserId = Number(req.params.userId);
      const {
        name,
        email,
        role,
        profilePictureUrl,
        newPassword,
        sponsorId,
      } = req.body || {};

      connection = await pool.getConnection();
      await connection.beginTransaction();

      const [existingRows] = await connection.query(
        "SELECT * FROM Users WHERE user_id = ? LIMIT 1;",
        [targetUserId]
      );
      if (existingRows.length === 0) {
        await connection.rollback();
        return res.status(404).json({ message: "User not found" });
      }
      const existingUser = existingRows[0];

      const cleanName =
        typeof name === "string" && name.trim()
          ? name.trim()
          : existingUser.name;
      const cleanEmail =
        typeof email === "string" && email.trim()
          ? email.trim().toLowerCase()
          : existingUser.username;
      const nextRole = role || existingUser.role;
      const cleanPictureUrl =
        profilePictureUrl === "" || profilePictureUrl === null
          ? null
          : typeof profilePictureUrl === "string"
            ? profilePictureUrl.trim()
            : existingUser.profile_picture_url;

      if (!["Driver", "Sponsor", "Admin", "None"].includes(nextRole)) {
        await connection.rollback();
        return res.status(400).json({ message: "Invalid role specified" });
      }

      if (cleanPictureUrl && !isValidPictureUrl(cleanPictureUrl)) {
        await connection.rollback();
        return res
          .status(400)
          .json({ message: "Profile picture must be a valid HTTP or HTTPS URL" });
      }

      // Check for duplicate email
      const [dup] = await connection.query(
        "SELECT user_id FROM Users WHERE username = ? AND user_id <> ? LIMIT 1;",
        [cleanEmail, targetUserId]
      );
      if (dup.length > 0) {
        await connection.rollback();
        return res.status(409).json({ message: "Email is already in use" });
      }

      // Update Users row (with optional password reset by Admin)
      if (typeof newPassword === "string" && newPassword.trim() !== "") {
        const passwordHash = await bcrypt.hash(newPassword.trim(), 12);
        await connection.query(
          "UPDATE Users SET name = ?, username = ?, role = ?, profile_picture_url = ?, password_hash = ? WHERE user_id = ?;",
          [
            cleanName,
            cleanEmail,
            nextRole,
            cleanPictureUrl,
            passwordHash,
            targetUserId,
          ]
        );
        await createAuditLog(
          cleanEmail,
          "Password Change",
          "Success",
          `Admin (ID: ${req.sessionData.originalAdminId || req.userId
          }) reset password for User ID: ${targetUserId}`,
          connection
        );
      } else {
        await connection.query(
          "UPDATE Users SET name = ?, username = ?, role = ?, profile_picture_url = ? WHERE user_id = ?;",
          [cleanName, cleanEmail, nextRole, cleanPictureUrl, targetUserId]
        );
      }

      // Synchronize role tables (Drivers & SponsorUsers)
      const parsedSponsorId =
        sponsorId === "" || sponsorId === null || sponsorId === undefined
          ? null
          : Number(sponsorId);

      if (parsedSponsorId !== null) {
        const [sponsorRows] = Number.isInteger(parsedSponsorId) && parsedSponsorId > 0
          ? await connection.query("SELECT sponsor_id FROM Sponsors WHERE sponsor_id = ? LIMIT 1;", [parsedSponsorId])
          : [[]];
        if (sponsorRows.length === 0) {
          await connection.rollback();
          return res.status(400).json({ message: "Selected sponsor organization does not exist" });
        }
      }
      if (nextRole === "Sponsor" && parsedSponsorId === null) {
        await connection.rollback();
        return res.status(400).json({ message: "Sponsor users must belong to a sponsor organization" });
      }

      if (nextRole === "Driver") {
        await connection.query("DELETE FROM SponsorUsers WHERE user_id = ?;", [
          targetUserId,
        ]);
        const [currentDrivers] = await connection.query(
          "SELECT sponsor_id FROM Drivers WHERE user_id = ? FOR UPDATE;",
          [targetUserId]
        );
        // A user becoming a Driver has no sponsorships (they were detached), so
        // only an existing Driver can already have an active sponsor.
        const currentSponsorId =
          existingUser.role === "Driver" && currentDrivers.length
            ? currentDrivers[0].sponsor_id || null
            : null;

        if (currentSponsorId && parsedSponsorId === null) {
          // Removing a sponsor must go through Drop, which applies the sponsor's
          // post-removal point policy and sends the mandatory alert email.
          await connection.rollback();
          return res.status(400).json({
            message: "To remove a driver from a sponsor, use Drop Driver in Sponsor Affiliations.",
          });
        }

        if (currentDrivers.length === 0) {
          await connection.query(
            "INSERT INTO Drivers (user_id, sponsor_id, total_points) VALUES (?, ?, 0);",
            [targetUserId, parsedSponsorId]
          );
        } else if (parsedSponsorId !== null) {
          await connection.query(
            "UPDATE Drivers SET sponsor_id = ? WHERE user_id = ?;",
            [parsedSponsorId, targetUserId]
          );
        }

        if (parsedSponsorId !== null) {
          // Same as Assign: membership makes the sponsor's catalog and points
          // available, and the selected sponsor becomes the active one. Other
          // sponsorships the driver has are kept.
          const [membership] = await connection.query(
            `INSERT INTO DriverSponsorships (driver_id, sponsor_id) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE sponsor_id = sponsor_id;`,
            [targetUserId, parsedSponsorId]
          );
          if (membership.affectedRows === 1) {
            await createAuditLog(
              cleanEmail,
              "Driver Application",
              "ACCEPTED",
              `Driver ID: ${targetUserId}; Sponsor ID: ${parsedSponsorId}; Reason: Assigned by Administrator (ID: ${req.sessionData.originalAdminId || req.userId}) from account edit`,
              connection
            );
          }
        }
      } else if (nextRole === "Sponsor") {
        await detachDriverRecord(connection, targetUserId);
        await connection.query(
          `
            INSERT INTO SponsorUsers (user_id, sponsor_id)
            VALUES (?, ?)
            ON DUPLICATE KEY UPDATE sponsor_id = VALUES(sponsor_id);
          `,
          [targetUserId, parsedSponsorId]
        );
      } else if (nextRole === "Admin" || nextRole === "None") {
        await connection.query("DELETE FROM SponsorUsers WHERE user_id = ?;", [
          targetUserId,
        ]);
        await detachDriverRecord(connection, targetUserId);
      }

      for (const [tokenKey, sess] of sessions.entries()) {
        // A sponsor who is currently viewing as a driver gets logged out if their own account changes
        if (sess.originalSponsorUserId === targetUserId) {
          sessions.delete(tokenKey);
          continue;
        }
        if (sess.userId === targetUserId && !sess.originalAdminId && !sess.originalSponsorUserId) {
          if (nextRole === "None") {
            sessions.delete(tokenKey);
          } else {
            sess.role = nextRole;
          }
        }
      }

      await connection.commit();
      return res.json({
        message: `User account for ${cleanName} updated successfully`,
      });
    } catch (error) {
      if (connection) await connection.rollback();
      console.error("Admin update user error:", error);
      return res.status(500).json({ message: "Failed to update user account" });
    } finally {
      if (connection) connection.release();
    }
  }
);

// Permanently delete a Driver or Sponsor account (Admin only).
// Point ledger rows and purchase receipts are kept (they have no foreign key to
// Users) so sales reports and sponsor balances stay accurate; they then show as
// "Deleted user #id". Audit log entries are also kept.
app.delete("/api/admin/users/:userId", requireLogin, requireAdmin, async (req, res) => {
  const targetUserId = Number(req.params.userId);
  const adminActorId = req.sessionData.originalAdminId || req.userId;
  if (!Number.isSafeInteger(targetUserId) || targetUserId < 1) {
    return res.status(400).json({ message: "Invalid user" });
  }
  if (targetUserId === adminActorId) {
    return res.status(400).json({ message: "You cannot delete your own account" });
  }

  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();

    const [userRows] = await connection.query(
      "SELECT user_id, name, username, role FROM Users WHERE user_id = ? LIMIT 1 FOR UPDATE;",
      [targetUserId]
    );
    if (userRows.length === 0) {
      await connection.rollback();
      return res.status(404).json({ message: "User not found" });
    }
    const target = userRows[0];
    if (target.role === "Admin") {
      await connection.rollback();
      return res.status(400).json({
        message: "Admin accounts cannot be deleted here. Remove the Admin role first.",
      });
    }

    const [orgRows] = await connection.query(
      "SELECT sponsor_id FROM SponsorUsers WHERE user_id = ? LIMIT 1;",
      [targetUserId]
    );
    const id = targetUserId;
    // Children first, in foreign-key order.
    const cleanup = [
      ["DELETE FROM PointDisputeMessages WHERE author_id = ? OR dispute_id IN (SELECT dispute_id FROM (SELECT dispute_id FROM PointDisputes WHERE driver_id = ?) AS d);", [id, id]],
      ["DELETE FROM PointDisputes WHERE driver_id = ?;", [id]],
      ["DELETE FROM ConversationMessages WHERE author_id = ? OR conversation_id IN (SELECT conversation_id FROM (SELECT conversation_id FROM MessageConversations WHERE sender_id = ? OR recipient_id = ?) AS c);", [id, id, id]],
      ["DELETE FROM MessageConversations WHERE sender_id = ? OR recipient_id = ?;", [id, id]],
      ["DELETE FROM SupportMessages WHERE author_id = ? OR ticket_id IN (SELECT ticket_id FROM (SELECT ticket_id FROM SupportTickets WHERE requester_id = ?) AS t);", [id, id]],
      ["DELETE FROM SupportTickets WHERE requester_id = ?;", [id]],
      ["UPDATE DriverApplications SET decided_by = NULL WHERE decided_by = ?;", [id]],
      ["DELETE FROM DriverApplications WHERE driver_id = ?;", [id]],
      ["DELETE FROM DriverPostRemovalAccess WHERE driver_id = ?;", [id]],
      ["DELETE FROM DriverSponsorships WHERE driver_id = ?;", [id]],
      ["DELETE FROM Drivers WHERE user_id = ?;", [id]],
      ["DELETE FROM SponsorUsers WHERE user_id = ?;", [id]],
      // UserAlerts, notification preferences and reset tokens cascade.
      ["DELETE FROM Users WHERE user_id = ?;", [id]],
    ];
    for (const [sql, params] of cleanup) {
      await connection.query(sql, params);
    }

    const sponsorPart = orgRows[0]?.sponsor_id ? `; Sponsor ID: ${orgRows[0].sponsor_id}` : "";
    await createAuditLog(
      target.username,
      "Account Deletion",
      "Success",
      `${target.role === "Driver" ? "Driver" : "User"} ID: ${id}${sponsorPart}; ${target.role} account "${target.name}" permanently deleted by Admin ID ${adminActorId}`,
      connection
    );

    await connection.commit();
    endSessionsForUser(id);

    return res.json({ message: `${target.name}'s ${target.role} account was permanently deleted.` });
  } catch (error) {
    if (connection) await connection.rollback();
    console.error("Admin delete user error:", error);
    return res.status(500).json({ message: "Failed to delete user" });
  } finally {
    if (connection) connection.release();
  }
});

//Take Away Role (Dedicated Endpoint)
app.delete(
  "/api/admin/users/:userId/role",
  requireLogin,
  requireAdmin,
  async (req, res) => {
    let connection;
    try {
      const targetUserId = Number(req.params.userId);
      const adminActorId = req.sessionData.originalAdminId || req.userId;

      if (targetUserId === adminActorId) {
        return res
          .status(400)
          .json({ message: "You cannot remove your own Admin role" });
      }

      connection = await pool.getConnection();
      await connection.beginTransaction();

      const [userRows] = await connection.query(
        "SELECT user_id, name, username, role FROM Users WHERE user_id = ? LIMIT 1;",
        [targetUserId]
      );
      if (userRows.length === 0) {
        await connection.rollback();
        return res.status(404).json({ message: "User not found" });
      }

      const targetUser = userRows[0];

      await connection.query("DELETE FROM SponsorUsers WHERE user_id = ?;", [
        targetUserId,
      ]);
      await detachDriverRecord(connection, targetUserId);
      await connection.query("UPDATE Users SET role = 'None' WHERE user_id = ?;", [
        targetUserId,
      ]);

      // Invalidate active sessions for the user whose role was removed
      for (const [tokenKey, sess] of sessions.entries()) {
        if (
          (sess.userId === targetUserId && !sess.originalAdminId) ||
          sess.originalSponsorUserId === targetUserId
        ) {
          sessions.delete(tokenKey);
        }
      }

      await connection.commit();
      return res.json({
        message: `Removed ${targetUser.role} role from ${targetUser.name}.`,
      });
    } catch (error) {
      if (connection) await connection.rollback();
      console.error("Admin remove role error:", error);
      return res.status(500).json({ message: "Failed to remove user role" });
    } finally {
      if (connection) connection.release();
    }
  }
);

// Drop a Driver from a Sponsor (with Mandatory Automated Email Alert & Audit Log)
app.post(
  "/api/admin/drivers/:driverId/drop",
  requireLogin,
  async (req, res) => {
    let connection;
    try {
      const driverId = Number(req.params.driverId);
      const { reason = "Dropped by Administrator" } = req.body || {};

      // Allow Admins or Sponsors to drop a driver
      if (!req.isAdmin && req.userRole !== "Sponsor") {
        return res
          .status(403)
          .json({ message: "Sponsor or Admin access required" });
      }

      connection = await pool.getConnection();
      await connection.beginTransaction();

      const [rows] = await connection.query(
        `
          SELECT d.user_id, d.sponsor_id, u.name, u.username AS email, s.company_name
          FROM Drivers d
          JOIN Users u ON u.user_id = d.user_id
          LEFT JOIN Sponsors s ON s.sponsor_id = d.sponsor_id
          WHERE d.user_id = ? LIMIT 1 FOR UPDATE;
        `,
        [driverId]
      );

      if (rows.length === 0) {
        await connection.rollback();
        return res.status(404).json({ message: "Driver not found" });
      }

      const driver = rows[0];
      let previousSponsorId = driver.sponsor_id;
      let previousCompany = driver.company_name || "Sponsor Organization";

      // Sponsors can only drop drivers from their OWN organization
      if (!req.isAdmin) {
        const sponsorOrg = await getSponsorOrgForUser(connection, req.userId);
        if (!sponsorOrg || !(await driverBelongsToSponsor(connection, driverId, sponsorOrg.sponsor_id))) {
          await connection.rollback();
          return res.status(403).json({ message: "Driver does not belong to your sponsor organization" });
        }
        previousSponsorId = sponsorOrg.sponsor_id;
        previousCompany = sponsorOrg.company_name;
      }

      if (!previousSponsorId || !(await driverBelongsToSponsor(connection, driverId, previousSponsorId))) {
        await connection.rollback();
        return res.status(404).json({ message: "Driver does not belong to that sponsor" });
      }
      const [policyRows] = await connection.query(
        "SELECT post_removal_days FROM Sponsors WHERE sponsor_id = ? FOR UPDATE", [previousSponsorId]
      );
      const accessDays = Number(policyRows[0].post_removal_days);
      await connection.query(
        `INSERT INTO DriverPostRemovalAccess (driver_id, sponsor_id, removed_at, expires_at)
         VALUES (?, ?, NOW(), IF(? > 0, DATE_ADD(NOW(), INTERVAL ? DAY), NULL))
         ON DUPLICATE KEY UPDATE removed_at = VALUES(removed_at), expires_at = VALUES(expires_at)`,
        [driverId, previousSponsorId, accessDays, accessDays]
      );
      const accessMessage = accessDays
        ? `Your affiliation with ${previousCompany} ended. Its policy permits point use for ${accessDays} days after removal.`
        : `Your affiliation with ${previousCompany} ended. Its policy does not permit point use after removal.`;
      await connection.query(
        "INSERT INTO UserAlerts (user_id, alert_type, message) VALUES (?, 'points', ?)",
        [driverId, accessMessage]
      );

      // Remove the membership too, otherwise the driver can switch right back to this sponsor
      await connection.query(
        "DELETE FROM DriverSponsorships WHERE driver_id = ? AND sponsor_id = ?;",
        [driverId, previousSponsorId]
      );

      // Only clear the active sponsor if it is the one being dropped
      await connection.query(
        "UPDATE Drivers SET sponsor_id = NULL WHERE user_id = ? AND sponsor_id = ?;",
        [driverId, previousSponsorId]
      );

      await createAuditLog(
        driver.email,
        "Driver Application",
        "REJECTED",
        `Driver ID: ${driverId} dropped from Sponsor ID: ${previousSponsorId || "N/A"
        } (${previousCompany}); Reason: ${reason}`,
        connection
      );

      await connection.commit();

      // Send mandatory automated alert email (cannot be disabled per PDF spec)
      try {
        await transporter.sendMail({
          from: '"Good Driver Incentive Program" <alerts@gooddriverprogram.com>',
          to: driver.email,
          subject: "Important Account Alert: Sponsor Affiliation Ended",
          text: `Hello ${driver.name},\n\nYou have been dropped from ${previousCompany}.\nReason: ${reason}\n\n${accessMessage}\n\nNote: This is a mandatory system alert and cannot be disabled.`,
        });
      } catch (emailErr) {
        console.warn(
          "Driver dropped in DB, but alert email could not be sent:",
          emailErr.message
        );
      }

      return res.json({
        message: `${driver.name} has been dropped from ${previousCompany} and notified.`,
      });
    } catch (error) {
      if (connection) await connection.rollback();
      console.error("Drop driver error:", error);
      return res.status(500).json({ message: "Failed to drop driver" });
    } finally {
      if (connection) connection.release();
    }
  }
);

// Assign a Driver to a Sponsor Organization
app.post(
  "/api/admin/drivers/:driverId/assign",
  requireLogin,
  // Admin only: sponsors add existing drivers through the application process
  // (or create brand-new drivers), so they cannot pull in another org's drivers.
  requireAdmin,
  async (req, res) => {
    let connection;
    try {
      const driverId = Number(req.params.driverId);
      const { sponsorId, reason = "Assigned by Administrator" } = req.body || {};
      const targetSponsorId = Number(sponsorId);
      if (!Number.isInteger(targetSponsorId) || targetSponsorId < 1) {
        return res
          .status(400)
          .json({ message: "A Sponsor Organization must be selected" });
      }

      connection = await pool.getConnection();
      await connection.beginTransaction();

      const [driverRows] = await connection.query(
        "SELECT u.user_id, u.name, u.username FROM Users u WHERE u.user_id = ? AND u.role = 'Driver' LIMIT 1;",
        [driverId]
      );
      if (driverRows.length === 0) {
        await connection.rollback();
        return res.status(404).json({ message: "Driver user not found" });
      }

      await connection.query(
        `
          INSERT INTO Drivers (user_id, sponsor_id, total_points)
          VALUES (?, ?, 0)
          ON DUPLICATE KEY UPDATE sponsor_id = VALUES(sponsor_id);
        `,
        [driverId, targetSponsorId]
      );

      // Membership row is required for the driver's catalog and sponsor switching
      await connection.query(
        `INSERT INTO DriverSponsorships (driver_id, sponsor_id) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE sponsor_id = sponsor_id;`,
        [driverId, targetSponsorId]
      );

      await createAuditLog(
        driverRows[0].username,
        "Driver Application",
        "ACCEPTED",
        `Driver ID: ${driverId}; Sponsor ID: ${targetSponsorId}; Reason: ${reason}`,
        connection
      );

      await connection.commit();
      return res.json({
        message: `${driverRows[0].name} assigned to Sponsor successfully.`,
      });
    } catch (error) {
      if (connection) await connection.rollback();
      console.error("Assign driver error:", error);
      return res
        .status(500)
        .json({ message: "Failed to assign driver to sponsor" });
    } finally {
      if (connection) connection.release();
    }
  }
);

// Assume Identity / View Site As a Standard Driver or Sponsor User
app.post(
  "/api/admin/impersonate",
  requireLogin,
  requireAdmin,
  async (req, res) => {
    try {
      const { targetUserId, targetRole } = req.body || {};
      let targetUser = null;

      if (targetUserId) {
        const [rows] = await pool.query(
          "SELECT user_id, name, username, role FROM Users WHERE user_id = ? LIMIT 1;",
          [Number(targetUserId)]
        );
        if (rows.length === 0) {
          return res.status(404).json({ message: "Target user not found" });
        }
        targetUser = rows[0];
      } else if (targetRole === "Driver" || targetRole === "Sponsor") {
        // If Admin clicks quick "View as Standard Driver" or "View as Standard Sponsor",
        // pick the first available user of that role so all dashboard queries have valid data.
        const [rows] = await pool.query(
          "SELECT user_id, name, username, role FROM Users WHERE role = ? ORDER BY user_id ASC LIMIT 1;",
          [targetRole]
        );
        if (rows.length === 0) {
          return res.status(404).json({
            message: `No ${targetRole} accounts exist yet. Create one first to preview as a ${targetRole}.`,
          });
        }
        targetUser = rows[0];
      } else {
        return res
          .status(400)
          .json({ message: "Specify a targetUserId or targetRole" });
      }

      if (targetUser.role === "None") {
        return res.status(400).json({
          message:
            "Cannot view site as a user whose role has been removed. Assign them a role first.",
        });
      }

      const session = req.sessionData;
      delete session.originalSponsorUserId;
      delete session.sponsorImpersonating;
      session.originalAdminId = session.originalAdminId || session.userId;
      session.originalRole = "Admin";
      session.userId = targetUser.user_id;
      session.role = targetUser.role;
      session.impersonating = {
        userId: targetUser.user_id,
        name: targetUser.name,
        email: targetUser.username,
        role: targetUser.role,
      };

      return res.json({
        message: `Now viewing site as ${targetUser.name} (${targetUser.role})`,
        role: targetUser.role,
        impersonating: session.impersonating,
      });
    } catch (error) {
      console.error("Admin impersonate error:", error);
      return res.status(500).json({ message: "Failed to switch view mode" });
    }
  }
);

//Stop Impersonating and Return to Admin Identity
app.post(
  "/api/admin/stop-impersonating",
  requireLogin,
  requireAdmin,
  async (req, res) => {
    try {
      const session = req.sessionData;
      if (session.originalAdminId) {
        session.userId = session.originalAdminId;
        session.role = "Admin";
        delete session.originalAdminId;
        delete session.originalRole;
        delete session.impersonating;
      }
      delete session.originalSponsorUserId;
      delete session.sponsorImpersonating;

      return res.json({
        message: "Returned to Administrator view",
        role: "Admin",
      });
    } catch (error) {
      console.error("Stop impersonating error:", error);
      return res
        .status(500)
        .json({ message: "Failed to exit impersonation mode" });
    }
  }
);

// Update AboutPage Sprint Metadata from Admin Panel
app.post("/api/admin/about", requireLogin, requireAdmin, async (req, res) => {
  try {
    const {
      teamNumber,
      versionNumber,
      releaseDate,
      productName,
      productDescription,
    } = req.body || {};

    if (
      !teamNumber ||
      !versionNumber ||
      !releaseDate ||
      !productName ||
      !productDescription
    ) {
      return res
        .status(400)
        .json({ message: "All About Page fields are required" });
    }

    await pool.query(
      `
        INSERT INTO AboutPage (team_number, version_number, release_date, product_name, product_description)
        VALUES (?, ?, ?, ?, ?);
      `,
      [
        String(teamNumber).trim(),
        String(versionNumber).trim(),
        releaseDate,
        String(productName).trim(),
        String(productDescription).trim(),
      ]
    );

    return res
      .status(201)
      .json({ message: "About page sprint entry added successfully" });
  } catch (error) {
    console.error("Update about page error:", error);
    return res
      .status(500)
      .json({ message: "Failed to update About page info" });
  }
});

// Audit Log Endpoints (with Category and Date Range filtering)
app.get("/api/audit-logs", requireLogin, requireAdmin, async (req, res) => {
  try {
    const { category, startDate, endDate, role } = req.query;
    const conditions = [];
    const params = [];

    // Logs written without a username (e.g. application submissions) are matched
    // to their driver through driver_id so the role filter still finds them.
    const selectFrom = (withDriverId) => `
      SELECT A.*, U.role AS user_role
      FROM AuditLog A
      LEFT JOIN Users U ON U.username = A.username${withDriverId
        ? "\n        OR (A.username IS NULL AND U.user_id = A.driver_id)" : ""}
    `;
    let query = "";

    if (category && category !== "All") {
      conditions.push("A.event_category = ?");
      params.push(category);
    }
    if (role && role !== "All") {
      conditions.push("U.role = ?");
      params.push(role);
    }
    if (startDate) {
      conditions.push("A.event_date >= ?");
      params.push(`${startDate} 00:00:00`);
    }
    if (endDate) {
      conditions.push("A.event_date <= ?");
      params.push(`${endDate} 23:59:59`);
    }

    if (conditions.length > 0) {
      query += " WHERE " + conditions.join(" AND ");
    }

    query += " ORDER BY A.event_date DESC LIMIT 500;";
    const [rows] = await withAuditIdColumns(
      () => pool.query(selectFrom(true) + query, params),
      () => pool.query(selectFrom(false) + query, params)
    );

    res.json(rows);
  } catch (error) {
    console.error("Error fetching audit logs:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});


app.get("/api/audit-logs/drivers", requireLogin, requireAdmin, async (req, res) => {
  try {
    const query = `
      SELECT A.*
      FROM AuditLog A
      JOIN Users U ON A.username = U.username
      WHERE U.role = 'Driver'
      ORDER BY A.username ASC, A.event_date DESC;
    `;

    const [rows] = await pool.query(query);

    res.json(rows);
  }
  catch (error) {
    console.error("Error fetching driver audit logs:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

app.get("/api/audit-logs/sponsors", requireLogin, requireAdmin, async (req, res) => {
  try {
    const query = `
      SELECT A.*
      FROM AuditLog A
      JOIN Users U ON A.username = U.username
      WHERE U.role = 'Sponsor'
      ORDER BY A.username ASC, A.event_date DESC;
    `;

    const [rows] = await pool.query(query);

    res.json(rows);
  }
  catch (error) {
    console.error("Error fetching sponsor audit logs:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

// Sales reports (Admin only): purchases grouped by sponsor or by driver, or every
// purchase line in detail. Dollar values use each sponsor's current point value.
app.get("/api/admin/reports/sales", requireLogin, requireAdmin, async (req, res) => {
  try {
    const { groupBy = "sponsor", mode = "summary", startDate, endDate, sponsorId, driverId } = req.query;
    if (!["sponsor", "driver"].includes(groupBy)) {
      return res.status(400).json({ message: "groupBy must be sponsor or driver" });
    }
    if (!["summary", "detail"].includes(mode)) {
      return res.status(400).json({ message: "mode must be summary or detail" });
    }
    for (const value of [startDate, endDate]) {
      if (value && !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
        return res.status(400).json({ message: "Dates must use the YYYY-MM-DD format" });
      }
    }
    if (startDate && endDate && startDate > endDate) {
      return res.status(400).json({ message: "The start date must be on or before the end date" });
    }

    const conditions = [];
    const params = [];
    if (startDate) {
      conditions.push("p.purchased_at >= ?");
      params.push(`${startDate} 00:00:00`);
    }
    if (endDate) {
      conditions.push("p.purchased_at <= ?");
      params.push(`${endDate} 23:59:59`);
    }
    for (const [value, column] of [[sponsorId, "p.sponsor_id"], [driverId, "p.driver_id"]]) {
      if (value !== undefined && value !== "" && value !== "All") {
        const numeric = Number(value);
        if (!Number.isSafeInteger(numeric) || numeric < 1) {
          return res.status(400).json({ message: "Invalid sponsor or driver filter" });
        }
        conditions.push(`${column} = ?`);
        params.push(numeric);
      }
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const from = `
      FROM DriverPurchases p
      LEFT JOIN Sponsors s ON s.sponsor_id = p.sponsor_id
      LEFT JOIN Users u ON u.user_id = p.driver_id`;
    const money = (points, pointValue) =>
      Number((Number(points || 0) * Number(pointValue || 0)).toFixed(2));

    if (mode === "detail") {
      const [rows] = await pool.query(
        `SELECT p.purchase_id, p.purchased_at, p.driver_id, u.name AS driver_name, u.username AS driver_email,
                p.sponsor_id, COALESCE(s.company_name, p.sponsor_name) AS sponsor_name, s.point_value,
                p.item_title, p.points_spent, p.status
         ${from} ${where}
         ORDER BY ${groupBy === "sponsor" ? "sponsor_name, p.purchased_at DESC" : "driver_name, p.purchased_at DESC"}, p.purchase_id DESC
         LIMIT 10000;`,
        params
      );
      return res.json({
        groupBy,
        mode,
        rows: rows.map((row) => ({
          purchaseId: row.purchase_id,
          purchasedAt: row.purchased_at,
          driverId: row.driver_id,
          driverName: row.driver_name || `Deleted user #${row.driver_id}`,
          driverEmail: row.driver_email || "",
          sponsorId: row.sponsor_id,
          sponsorName: row.sponsor_name,
          itemTitle: row.item_title,
          points: Number(row.points_spent),
          dollars: money(row.points_spent, row.point_value),
          status: row.status,
        })),
      });
    }

    const active = "p.status <> 'CANCELLED'";
    const totals = `
      SUM(${active}) AS order_count,
      SUM(p.status = 'CANCELLED') AS cancelled_count,
      COALESCE(SUM(CASE WHEN ${active} THEN p.points_spent ELSE 0 END), 0) AS points`;
    const [rows] = groupBy === "sponsor"
      ? await pool.query(
        `SELECT p.sponsor_id, COALESCE(s.company_name, MAX(p.sponsor_name)) AS sponsor_name, s.point_value,
                COUNT(DISTINCT p.driver_id) AS driver_count, ${totals}
         ${from} ${where}
         GROUP BY p.sponsor_id, s.company_name, s.point_value
         ORDER BY sponsor_name;`,
        params
      )
      : await pool.query(
        `SELECT p.driver_id, u.name AS driver_name, u.username AS driver_email,
                p.sponsor_id, COALESCE(s.company_name, MAX(p.sponsor_name)) AS sponsor_name, s.point_value,
                ${totals}
         ${from} ${where}
         GROUP BY p.driver_id, u.name, u.username, p.sponsor_id, s.company_name, s.point_value
         ORDER BY driver_name, sponsor_name;`,
        params
      );

    return res.json({
      groupBy,
      mode,
      rows: rows.map((row) => ({
        sponsorId: row.sponsor_id,
        sponsorName: row.sponsor_name,
        pointValue: row.point_value == null ? null : Number(row.point_value),
        ...(groupBy === "sponsor"
          ? { driverCount: Number(row.driver_count) }
          : {
            driverId: row.driver_id,
            driverName: row.driver_name || `Deleted user #${row.driver_id}`,
            driverEmail: row.driver_email || "",
          }),
        orderCount: Number(row.order_count || 0),
        cancelledCount: Number(row.cancelled_count || 0),
        points: Number(row.points),
        dollars: money(row.points, row.point_value),
      })),
    });
  } catch (error) {
    console.error("Sales report error:", error);
    if (error.code === "ER_NO_SUCH_TABLE") {
      return res.status(503).json({ message: "Purchase records are not set up yet." });
    }
    return res.status(500).json({ message: "Unable to build the sales report" });
  }
});

app.get("/api/site-notifications/active", async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT notification_id AS id, message
      FROM SiteNotifications
      WHERE starts_at <= UTC_TIMESTAMP()
        AND ends_at > UTC_TIMESTAMP()
      ORDER BY starts_at ASC;
    `);

    res.json(rows);
  } catch (error) {
    console.error("Fetch active site notifications error:", error);
    res.status(500).json({ message: "Could not load site notifications" });
  }
});

app.get(
  "/api/admin/site-notifications",
  requireLogin,
  requireAdmin,
  async (req, res) => {
    try {
      const [rows] = await pool.query(`
        SELECT
          notification_id AS id,
          message,
          DATE_FORMAT(starts_at, '%Y-%m-%dT%H:%i:%sZ') AS startsAt,
          DATE_FORMAT(ends_at, '%Y-%m-%dT%H:%i:%sZ') AS endsAt
        FROM SiteNotifications
        ORDER BY starts_at DESC;
      `);

      res.json(rows);
    } catch (error) {
      console.error("Fetch admin site notifications error:", error);
      res.status(500).json({ message: "Could not load notifications" });
    }
  }
);

app.post(
  "/api/admin/site-notifications",
  requireLogin,
  requireAdmin,
  async (req, res) => {
    try {
      const { message, startsAt, endsAt } = req.body || {};
      const cleanMessage = String(message || "").trim();
      const start = new Date(startsAt);
      const end = new Date(endsAt);

      if (!cleanMessage || cleanMessage.length > 500) {
        return res.status(400).json({
          message: "Enter a message of 1 to 500 characters",
        });
      }

      if (
        Number.isNaN(start.getTime()) ||
        Number.isNaN(end.getTime()) ||
        end <= start
      ) {
        return res.status(400).json({
          message: "Choose a valid start and end time",
        });
      }

      const toMysqlUtc = (date) =>
        date.toISOString().slice(0, 19).replace("T", " ");

      const adminId = req.sessionData.originalAdminId || req.userId;

      await pool.query(
        `INSERT INTO SiteNotifications
          (message, starts_at, ends_at, created_by)
         VALUES (?, ?, ?, ?);`,
        [cleanMessage, toMysqlUtc(start), toMysqlUtc(end), adminId]
      );

      res.status(201).json({ message: "Login page notice scheduled" });
    } catch (error) {
      console.error("Create site notification error:", error);
      res.status(500).json({ message: "Could not schedule notification" });
    }
  }
);

app.delete(
  "/api/admin/site-notifications/:id",
  requireLogin,
  requireAdmin,
  async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) {
        return res.status(400).json({ message: "Invalid notification ID" });
      }

      const [result] = await pool.query(
        "DELETE FROM SiteNotifications WHERE notification_id = ?;",
        [id]
      );

      if (!result.affectedRows) {
        return res.status(404).json({ message: "Notification not found" });
      }

      res.json({ message: "Notification deleted" });
    } catch (error) {
      console.error("Delete site notification error:", error);
      res.status(500).json({ message: "Could not delete notification" });
    }
  }
);


//Bul loading of users and organizations from a text file (Admin or Sponsor only)
app.post("/api/bulk-upload", requireLogin, async (req, res) => {
  const isAdminUploader = req.userRole === "Admin" || req.isAdmin && req.userRole !== "Sponsor";
  const isSponsorUploader = req.userRole === "Sponsor";

  if (!isAdminUploader && !isSponsorUploader) {
    return res.status(403).json({
      message: "Only Sponsor and Admin users can perform bulk uploads.",
    });
  }

  const { fileContent } = req.body || {};
  if (typeof fileContent !== "string" || !fileContent.trim()) {
    return res.status(400).json({
      message: "Uploaded file is empty or invalid.",
    });
  }

  let connection;
  try {
    connection = await pool.getConnection();

    // If uploader is a Sponsor (or an Admin currently impersonating a Sponsor),
    // look up their affiliated organization.
    let sponsorOrgId = null;
    let sponsorOrgName = null;
    if (isSponsorUploader) {
      const [spRows] = await connection.query(
        `SELECT s.sponsor_id, s.company_name
         FROM SponsorUsers su
         JOIN Sponsors s ON s.sponsor_id = su.sponsor_id
         WHERE su.user_id = ? LIMIT 1;`,
        [req.userId]
      );
      if (spRows.length === 0) {
        return res.status(400).json({
          message: "Your sponsor account is not linked to an organization.",
        });
      }
      sponsorOrgId = spRows[0].sponsor_id;
      sponsorOrgName = spRows[0].company_name;
    }

    // Pre-load existing organizations (case-insensitive map: lowerName -> { id, name })
    const [existingOrgs] = await connection.query(
      "SELECT sponsor_id, company_name FROM Sponsors;"
    );
    const orgMap = new Map();
    for (const org of existingOrgs) {
      orgMap.set(org.company_name.trim().toLowerCase(), {
        id: org.sponsor_id,
        name: org.company_name.trim(),
      });
    }

    // Pre-hash a default temporary password once so bulk creating many users is fast
    const defaultPasswordHash = await bcrypt.hash("ChangeMe123!", 10);

    const rawLines = fileContent.split(/\r?\n/);
    const errors = []; // Line-by-line errors/warnings reported back to the uploader
    const summary = {
      totalLinesProcessed: 0,
      organizationsCreated: 0,
      driversCreated: 0,
      driversUpdated: 0,
      sponsorsCreated: 0,
      pointsTransactions: 0,
      linesSkipped: 0,
    };

    for (let i = 0; i < rawLines.length; i++) {
      const lineNumber = i + 1;
      const line = rawLines[i];

      // Ignore completely empty lines (such as trailing newline at EOF)
      if (!line || !line.trim()) continue;
      summary.totalLinesProcessed++;

      const parts = line.split("|");

      // File Rule: Data cannot contain the pipe "|" delimiter
      if (parts.length > 7) {
        errors.push({
          line: lineNumber,
          type: "Skipped",
          content: line,
          message:
            'Line contains extra pipe ("|") delimiters (maximum 7 fields allowed). Line skipped.',
        });
        summary.linesSkipped++;
        continue;
      }

      const recordType = (parts[0] || "").trim();
      const orgField = (parts[1] || "").trim();
      const firstName = (parts[2] || "").trim();
      const lastName = (parts[3] || "").trim();
      const email = (parts[4] || "").trim().toLowerCase();
      const pointsField = (parts[5] || "").trim();
      const reasonField = (parts[6] || "").trim();

      // File Rule: Any <type> value other than O, D, or S is an error
      if (!["O", "D", "S"].includes(recordType)) {
        errors.push({
          line: lineNumber,
          type: "Skipped",
          content: line,
          message: `Invalid record <type> "${recordType}". Only O, D, or S are allowed. Line skipped.`,
        });
        summary.linesSkipped++;
        continue;
      }

      // CASE 1: RECORD TYPE 'O' (ORGANIZATION - ADMIN ONLY)
      if (recordType === "O") {
        // Sponsor Rule 1: Sponsors cannot use the "O" type
        if (isSponsorUploader) {
          errors.push({
            line: lineNumber,
            type: "Skipped",
            content: line,
            message:
              'Sponsor users cannot use the "O" (Organization) record type. Line skipped.',
          });
          summary.linesSkipped++;
          continue;
        }

        if (!orgField) {
          errors.push({
            line: lineNumber,
            type: "Skipped",
            content: line,
            message:
              'Missing organization name on "O" record. Line skipped.',
          });
          summary.linesSkipped++;
          continue;
        }

        const extraFieldsOnO = [firstName, lastName, email, pointsField, reasonField].some(
          (val) => val !== ""
        );
        if (extraFieldsOnO) {
          errors.push({
            line: lineNumber,
            type: "Skipped",
            content: line,
            message:
              '"O" record contains unexpected user/point fields beyond organization name. Line skipped.',
          });
          summary.linesSkipped++;
          continue;
        }

        const orgKey = orgField.toLowerCase();
        if (!orgMap.has(orgKey)) {
          const [insOrg] = await connection.query(
            "INSERT INTO Sponsors (company_name) VALUES (?);",
            [orgField]
          );
          orgMap.set(orgKey, { id: insOrg.insertId, name: orgField });
          summary.organizationsCreated++;
        }
        continue;
      }

      // CASE 2: RESOLVE TARGET ORGANIZATION FOR 'D' AND 'S' RECORDS
      let targetSponsorId = null;
      let targetSponsorName = null;

      if (isSponsorUploader) {
        // Sponsor Rule 2: Must omit the organization name field; if present,
        // flag the error and ignore the organization (use sponsor's own organization).
        if (orgField !== "") {
          errors.push({
            line: lineNumber,
            type: "Flagged (Processed)",
            content: line,
            message: `Organization name "${orgField}" is not allowed for Sponsor uploads. Flagged error and ignored organization (assigned to "${sponsorOrgName}").`,
          });
        }
        targetSponsorId = sponsorOrgId;
        targetSponsorName = sponsorOrgName;
      } else {
        // Admin Rule A: Organization must already exist in the system OR be created via an "O" record first
        if (!orgField) {
          errors.push({
            line: lineNumber,
            type: "Skipped",
            content: line,
            message:
              "Organization name is required when an Admin uploads a Driver or Sponsor record. Line skipped.",
          });
          summary.linesSkipped++;
          continue;
        }

        const matchedOrg = orgMap.get(orgField.toLowerCase());
        if (!matchedOrg) {
          errors.push({
            line: lineNumber,
            type: "Skipped",
            content: line,
            message: `Organization "${orgField}" does not exist. It must already exist or be created via an "O" record first. Line skipped.`,
          });
          summary.linesSkipped++;
          continue;
        }
        targetSponsorId = matchedOrg.id;
        targetSponsorName = matchedOrg.name;
      }

      // Validate required identity fields (First Name, Last Name, Email)
      if (!firstName || !lastName || !email) {
        errors.push({
          line: lineNumber,
          type: "Skipped",
          content: line,
          message:
            "First name, last name, and email address are required for Driver and Sponsor records. Line skipped.",
        });
        summary.linesSkipped++;
        continue;
      }

      const fullName = `${firstName} ${lastName}`;

      // CASE 3: RECORD TYPE 'S' (SPONSOR USER)
      if (recordType === "S") {
        // Sponsor Rule 3: Points cannot be assigned to Sponsor users; if present,
        // flag the error and ignore the fields. If the sponsor user does not exist, create them.
        if (pointsField !== "" || reasonField !== "") {
          errors.push({
            line: lineNumber,
            type: "Flagged (Processed)",
            content: line,
            message:
              "Points cannot be assigned to Sponsor users. Flagged error and ignored point fields; Sponsor user still processed.",
          });
        }

        await connection.beginTransaction();
        try {
          const [existingUsers] = await connection.query(
            "SELECT user_id, role FROM Users WHERE username = ? LIMIT 1;",
            [email]
          );

          if (existingUsers.length === 0) {
            const [userRes] = await connection.query(
              "INSERT INTO Users (name, username, password_hash, role) VALUES (?, ?, ?, 'Sponsor');",
              [fullName, email, defaultPasswordHash]
            );
            await connection.query(
              "INSERT INTO SponsorUsers (user_id, sponsor_id) VALUES (?, ?);",
              [userRes.insertId, targetSponsorId]
            );
            summary.sponsorsCreated++;
          } else {
            const existingUser = existingUsers[0];
            if (existingUser.role !== "Sponsor") {
              await connection.rollback();
              errors.push({
                line: lineNumber,
                type: "Skipped",
                content: line,
                message: `User "${email}" already exists with role "${existingUser.role}" and cannot be created as a Sponsor. Line skipped.`,
              });
              summary.linesSkipped++;
              continue;
            }
            // Update name and ensure SponsorUsers link
            await connection.query(
              "UPDATE Users SET name = ? WHERE user_id = ?;",
              [fullName, existingUser.user_id]
            );
            await connection.query(
              `INSERT INTO SponsorUsers (user_id, sponsor_id) VALUES (?, ?)
               ON DUPLICATE KEY UPDATE sponsor_id = VALUES(sponsor_id);`,
              [existingUser.user_id, targetSponsorId]
            );
          }
          await connection.commit();
        } catch (lineErr) {
          await connection.rollback();
          errors.push({
            line: lineNumber,
            type: "Skipped",
            content: line,
            message: `Database error while processing Sponsor "${email}": ${lineErr.message}`,
          });
          summary.linesSkipped++;
        }
        continue;
      }

      // CASE 4: RECORD TYPE 'D' (DRIVER INFORMATION & OPTIONAL POINTS)
      if (recordType === "D") {
        let parsedPoints = null;

        // File Rule: The points and reason for points fields are optional.
        // If the points field is present, then there must be a reason for points field.
        if (pointsField !== "") {
          const numPoints = Number(pointsField);
          if (!Number.isInteger(numPoints)) {
            errors.push({
              line: lineNumber,
              type: "Skipped",
              content: line,
              message: `Invalid points value "${pointsField}". Points must be an integer. Line skipped.`,
            });
            summary.linesSkipped++;
            continue;
          }
          if (!reasonField) {
            errors.push({
              line: lineNumber,
              type: "Skipped",
              content: line,
              message:
                "Points field is present, but the required reason for points field is missing. Line skipped.",
            });
            summary.linesSkipped++;
            continue;
          }
          parsedPoints = numPoints;
        }

        await connection.beginTransaction();
        try {
          const [existingUsers] = await connection.query(
            "SELECT user_id, role FROM Users WHERE username = ? LIMIT 1;",
            [email]
          );

          let driverUserId = null;

          if (existingUsers.length === 0) {
            // Sponsor Rule 4 & 5: Create driver, automatically accept into the organization
            const [userRes] = await connection.query(
              "INSERT INTO Users (name, username, password_hash, role) VALUES (?, ?, ?, 'Driver');",
              [fullName, email, defaultPasswordHash]
            );
            driverUserId = userRes.insertId;

            await connection.query(
              "INSERT INTO Drivers (user_id, sponsor_id, total_points) VALUES (?, ?, 0);",
              [driverUserId, targetSponsorId]
            );

            await createAuditLog(
              email,
              "Driver Application",
              "ACCEPTED",
              `Driver ID: ${driverUserId}; Sponsor ID: ${targetSponsorId} (${targetSponsorName}); Reason: Automatic acceptance via bulk upload`,
              connection
            );

            summary.driversCreated++;
          } else {
            const existingUser = existingUsers[0];
            if (existingUser.role !== "Driver") {
              await connection.rollback();
              errors.push({
                line: lineNumber,
                type: "Skipped",
                content: line,
                message: `User "${email}" already exists with role "${existingUser.role}" and cannot be processed as a Driver. Line skipped.`,
              });
              summary.linesSkipped++;
              continue;
            }

            driverUserId = existingUser.user_id;

            const [driverRows] = await connection.query(
              "SELECT sponsor_id FROM Drivers WHERE user_id = ? LIMIT 1;",
              [driverUserId]
            );

            if (isSponsorUploader) {
              const [memberships] = await connection.query(
                'SELECT sponsor_id FROM DriverSponsorships WHERE driver_id = ?', [driverUserId]
              );
              const activeSponsorId = driverRows[0]?.sponsor_id;
              const belongsToSponsor = memberships.some((row) => Number(row.sponsor_id) === Number(targetSponsorId));
              const hasOtherAffiliation = memberships.length > 0 || activeSponsorId != null;
              if (hasOtherAffiliation && !belongsToSponsor && Number(activeSponsorId) !== Number(targetSponsorId)) {
                await connection.rollback();
                errors.push({
                  line: lineNumber,
                  type: "Skipped",
                  content: line,
                  message: `Driver "${email}" is affiliated with another sponsor organization. Sponsors can only update drivers in their own organization. Line skipped.`,
                });
                summary.linesSkipped++;
                continue;
              }
            }

            await connection.query(
              "UPDATE Users SET name = ? WHERE user_id = ?;",
              [fullName, driverUserId]
            );

            await connection.query(
              `INSERT INTO Drivers (user_id, sponsor_id, total_points) VALUES (?, ?, 0)
               ON DUPLICATE KEY UPDATE sponsor_id = ${isSponsorUploader ? 'COALESCE(sponsor_id, VALUES(sponsor_id))' : 'VALUES(sponsor_id)'};`,
              [driverUserId, targetSponsorId]
            );

            summary.driversUpdated++;
          }

          // Bulk-created or updated drivers must also have a membership so their
          // active sponsor and catalog remain consistent.
          if (targetSponsorId != null) {
            await connection.query(
              `INSERT INTO DriverSponsorships (driver_id, sponsor_id) VALUES (?, ?)
               ON DUPLICATE KEY UPDATE sponsor_id = sponsor_id`,
              [driverUserId, targetSponsorId]
            );
          }

          // Sponsor Rule 4: If points are provided, add them to the driver
          if (parsedPoints !== null && parsedPoints !== 0) {
            await connection.query(
              "UPDATE Drivers SET total_points = COALESCE(total_points, 0) + ? WHERE user_id = ?;",
              [parsedPoints, driverUserId]
            );

            await connection.query(
              "INSERT INTO DriverPoints (driver_id, sponsor_id, point_change, reason) VALUES (?, ?, ?, ?);",
              [driverUserId, targetSponsorId, parsedPoints, reasonField]
            );

            await createAuditLog(
              email,
              "Point Change",
              "Success",
              `Driver ID: ${driverUserId}; Sponsor ID: ${targetSponsorId}; Points changed by ${parsedPoints}; Reason: ${reasonField}`,
              connection
            );

            summary.pointsTransactions++;
          }

          await connection.commit();
        } catch (lineErr) {
          await connection.rollback();
          errors.push({
            line: lineNumber,
            type: "Skipped",
            content: line,
            message: `Database error while processing Driver "${email}": ${lineErr.message}`,
          });
          summary.linesSkipped++;
        }
      }
    }

    return res.status(200).json({
      message: "Bulk file processing complete.",
      summary,
      errors,
    });
  } catch (error) {
    console.error("Bulk upload error:", error);
    return res.status(500).json({
      message: "An unexpected server error occurred during bulk upload.",
    });
  } finally {
    if (connection) connection.release();
  }
});

// --- SERVER STARTUP ---
if (require.main === module) {
  loadEbaySecrets()
    .then(() => {
      verifyDatabaseConnection();
      app.listen(PORT, () => {
        console.log(`Server running at http://localhost:${PORT}`);
      });
    })
    .catch((error) => {
      console.error('eBay secret setup failed:', error.message);
      process.exitCode = 1;
    });
}

module.exports = app;
