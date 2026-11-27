-- Requires MySQL 8 (REGEXP_SUBSTR). Back up the target database before running.

-- 1. Password reset tokens live in the database so any server instance (local, EC2,
--    or one that restarted) can redeem a link. Only a SHA-256 hash of the token is stored.
CREATE TABLE PasswordResetTokens (
    token_hash CHAR(64) PRIMARY KEY,
    user_id INT NOT NULL,
    expires_at DATETIME NOT NULL,
    used_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_reset_user (user_id),
    CONSTRAINT fk_reset_user FOREIGN KEY (user_id) REFERENCES Users(user_id) ON DELETE CASCADE
);

-- 2. Audit log rows carry the driver and sponsor they concern, so sponsors can be
--    shown only their own organization's logs and filter by driver.
ALTER TABLE AuditLog
    ADD COLUMN driver_id INT NULL,
    ADD COLUMN sponsor_id INT NULL,
    ADD INDEX idx_audit_sponsor_date (sponsor_id, event_date),
    ADD INDEX idx_audit_driver_date (driver_id, event_date);

-- Admins can permanently delete accounts; each deletion is recorded.
ALTER TABLE AuditLog
    MODIFY COLUMN event_category ENUM(
        'Driver Application',
        'Point Change',
        'Password Change',
        'Login Attempt',
        'Account Deletion'
    ) NOT NULL;

-- Backfill from the "Driver ID: n; Sponsor ID: n" text every existing log uses.
UPDATE AuditLog
SET driver_id = CAST(SUBSTRING_INDEX(REGEXP_SUBSTR(details, 'Driver ID: [0-9]+'), ' ', -1) AS UNSIGNED)
WHERE details REGEXP 'Driver ID: [0-9]+';

UPDATE AuditLog
SET sponsor_id = CAST(SUBSTRING_INDEX(REGEXP_SUBSTR(details, 'Sponsor ID: [0-9]+'), ' ', -1) AS UNSIGNED)
WHERE details REGEXP 'Sponsor ID: [0-9]+';

-- 3. Sponsors can move purchases through fulfillment. COMPLETED stays the default
--    and is shown as "Ordered" in the UI so existing rows keep their meaning.
ALTER TABLE DriverPurchases
    MODIFY COLUMN status ENUM('COMPLETED', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'CANCELLED')
        NOT NULL DEFAULT 'COMPLETED',
    ADD COLUMN status_updated_at DATETIME NULL,
    ADD COLUMN status_updated_by INT NULL;
