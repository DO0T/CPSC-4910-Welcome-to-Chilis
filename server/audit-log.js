// AuditLog.driver_id / sponsor_id come from migration 011. Until a database has
// that migration, audit writes and reads fall back to the original columns so
// core admin actions (assign, drop, point changes, password resets) keep working.
const RECHECK_MS = 60 * 1000;
let idColumnsMissingAt = 0;

// Every audit detail string uses "Driver ID: n; Sponsor ID: n", so the IDs are
// stored in their own columns for per-sponsor and per-driver reports.
function auditIdFrom(label, details) {
  const match = new RegExp(`${label} ID: (\\d+)`).exec(String(details || ''));
  return match ? Number(match[1]) : null;
}

// SQL that reads an ID out of AuditLog.details the way migration 011 backfills
// it, for databases without the driver_id/sponsor_id columns. label is a
// constant ("Driver" or "Sponsor"), never user input.
function auditTextId(label) {
  if (label !== 'Driver' && label !== 'Sponsor') throw new Error(`Unknown audit id label: ${label}`);
  return `CAST(SUBSTRING_INDEX(REGEXP_SUBSTR(A.details, '${label} ID: [0-9]+'), ' ', -1) AS UNSIGNED)`;
}

// Runs withIds(); if the ID columns do not exist yet, runs legacy() instead and
// skips the ID form for a minute (so a migration applied later is picked up).
// A failed statement does not end a MySQL transaction, so retrying is safe.
async function withAuditIdColumns(withIds, legacy) {
  if (Date.now() - idColumnsMissingAt >= RECHECK_MS) {
    try {
      return await withIds();
    } catch (error) {
      if (error?.code !== 'ER_BAD_FIELD_ERROR') throw error;
      if (!idColumnsMissingAt) {
        console.warn(
          'AuditLog.driver_id/sponsor_id are missing. Apply database/migrations/011_reset_tokens_audit_ids_purchase_status.sql; using the legacy audit columns until then.'
        );
      }
      idColumnsMissingAt = Date.now();
    }
  }
  return legacy();
}

async function insertAuditLog(db, username, eventCategory, status, details) {
  return withAuditIdColumns(
    () => db.query(
      `INSERT INTO AuditLog (username, event_category, status, details, driver_id, sponsor_id)
       VALUES (?, ?, ?, ?, ?, ?);`,
      [username, eventCategory, status, details, auditIdFrom('Driver', details), auditIdFrom('Sponsor', details)]
    ),
    () => db.query(
      'INSERT INTO AuditLog (username, event_category, status, details) VALUES (?, ?, ?, ?);',
      [username, eventCategory, status, details]
    )
  );
}

module.exports = { auditIdFrom, auditTextId, insertAuditLog, withAuditIdColumns };
