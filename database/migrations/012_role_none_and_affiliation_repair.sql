-- Safe to run more than once. Back up the target database before running.

-- 1. Admins can revoke a role (Users.role = 'None'). The shared database was
--    changed by hand; this brings fresh databases (and npm test) in line.
ALTER TABLE Users
    MODIFY COLUMN role ENUM('Driver', 'Sponsor', 'Admin', 'None') NOT NULL DEFAULT 'Driver';

-- 2. Every Driver account needs a Drivers row (points, applications and the
--    catalog all join through it).
INSERT INTO Drivers (user_id, sponsor_id, total_points)
SELECT u.user_id, NULL, 0
FROM Users u
LEFT JOIN Drivers d ON d.user_id = u.user_id
WHERE u.role = 'Driver' AND d.user_id IS NULL;

-- 3. A driver's active sponsor must also be one of their sponsorships. Older
--    admin edits set Drivers.sponsor_id without the membership row, which hides
--    the sponsor's catalog and breaks sponsor switching.
INSERT IGNORE INTO DriverSponsorships (driver_id, sponsor_id)
SELECT d.user_id, d.sponsor_id
FROM Drivers d
JOIN Users u ON u.user_id = d.user_id AND u.role = 'Driver'
WHERE d.sponsor_id IS NOT NULL;
