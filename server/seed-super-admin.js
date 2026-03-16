const path = require("path");
const bcrypt = require("bcryptjs");
const { randomUUID } = require("crypto");
const { openDb } = require("./db");

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

const fullName = String(process.env.QSYS_SUPER_ADMIN_USER || "").trim();
const pin = String(process.env.QSYS_SUPER_ADMIN_PIN || "").trim();

if (!fullName) fail("QSYS_SUPER_ADMIN_USER is required.");
if (!/^\d{6}$/.test(pin)) fail("QSYS_SUPER_ADMIN_PIN must be exactly 6 digits.");

const baseDir = process.cwd();
const db = openDb(baseDir);
const now = Date.now();

db.exec(`
  CREATE TABLE IF NOT EXISTS roles (
    roleId TEXT PRIMARY KEY,
    roleName TEXT NOT NULL,
    isSystem INTEGER NOT NULL DEFAULT 0,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    userId TEXT PRIMARY KEY,
    fullName TEXT NOT NULL UNIQUE,
    pinHash TEXT NOT NULL,
    roleId TEXT NOT NULL,
    isActive INTEGER NOT NULL DEFAULT 1,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    lastLoginAt INTEGER
  );
`);

db.prepare(
  `INSERT INTO roles(roleId, roleName, isSystem, createdAt, updatedAt)
   VALUES(?,?,?,?,?)
   ON CONFLICT(roleId) DO UPDATE SET roleName=excluded.roleName, updatedAt=excluded.updatedAt`
).run("SUPER_ADMIN", "Super Admin", 1, now, now);

const existing = db.prepare(
  `SELECT userId, fullName FROM users WHERE upper(roleId)='SUPER_ADMIN' LIMIT 1`
).get();

const pinHash = bcrypt.hashSync(pin, 10);

if (existing) {
  db.prepare(
    `UPDATE users
     SET fullName=?, pinHash=?, roleId='SUPER_ADMIN', isActive=1, updatedAt=?
     WHERE userId=?`
  ).run(fullName, pinHash, now, existing.userId);
  console.log(`SUPER_ADMIN updated: ${fullName}`);
} else {
  db.prepare(
    `INSERT INTO users(userId, fullName, pinHash, roleId, isActive, createdAt, updatedAt)
     VALUES(?,?,?,?,1,?,?)`
  ).run(randomUUID(), fullName, pinHash, "SUPER_ADMIN", now, now);
  console.log(`SUPER_ADMIN created: ${fullName}`);
}

console.log(`Database: ${path.join(baseDir, "data", "qsys.db")}`);
