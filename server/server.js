// server/server.js
// QSys Local (Offline) — Server
// NOTE: This is a full-file paste based on your provided server.js,
// with ONLY security-related additions + minimal wiring changes.
// Working queue logic is kept intact.

const express = require("express");
const http = require("http");
const https = require("https");
const { execFile } = require("child_process");
const path = require("path");
const fs = require("fs");
const { Server } = require("socket.io");
const { randomUUID, createSign, randomBytes, createHash, createPublicKey, verify } = require("crypto");
const bcrypt = require("bcryptjs");
const { openDb } = require("./db");
const session = require("express-session");
const os = require("os");
const QRCode = require("qrcode");


/* -------------------- helpers -------------------- */

function getLanIPv4() {
  const nets = os.networkInterfaces();
  const preferred = [];

  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (!net || net.family !== "IPv4" || net.internal) continue;
      // prefer private ranges
      if (
        net.address.startsWith("192.168.") ||
        net.address.startsWith("10.") ||
        (net.address.startsWith("172.") && (() => {
          const n = Number(net.address.split(".")[1] || -1);
          return n >= 16 && n <= 31;
        })())
      ) {
        preferred.push(net.address);
      }
    }
  }

  if (preferred.length) return preferred[0];

  // fallback: any non-internal IPv4
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net && net.family === "IPv4" && !net.internal) return net.address;
    }
  }

  return null;
}


function loadSchema(db) {
  const schemaPath = path.join(__dirname, "schema.sql");
  if (!fs.existsSync(schemaPath)) return;

  const sql = fs.readFileSync(schemaPath, "utf8");

  // Execute schema statements defensively.
  // This prevents crashes when schema.sql contains ALTER TABLE ADD COLUMN that
  // may already have been applied in an existing DB.
  const statements = sql
    .split(/;\s*\n/)
    .map(s => s.trim())
    .filter(Boolean);

  for (const stmt of statements) {
    try {
      db.exec(stmt + ";");
    } catch (e) {
      const msg = String(e && (e.message || e) || "");
      // Ignore safe/idempotent errors commonly caused by re-running schema.
      const ignorable =
        msg.includes("duplicate column name") ||
        msg.includes("already exists");
      if (!ignorable) {
        console.error("[DB] Schema statement failed:", stmt);
        throw e;
      }
    }
  }
}


// ✅ Lightweight DB migration helpers (SQLite)
function tableHasColumn(db, tableName, colName) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  return cols.some(
    (c) => String(c.name).toLowerCase() === String(colName).toLowerCase()
  );
}

function ensureColumn(db, tableName, colName, colDefSql) {
  try {
    if (!tableHasColumn(db, tableName, colName)) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDefSql}`);
      console.log(`[DB] Added column ${tableName}.${colName}`);
    }
  } catch (e) {
    console.warn(
      `[DB] ensureColumn failed for ${tableName}.${colName}:`,
      e.message || e
    );
  }
}

// Manila "today" (YYYY-MM-DD) based on actual wall-clock time
function getTodayManila() {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const manila = new Date(utcMs + 8 * 60 * 60000);
  const y = manila.getFullYear();
  const m = String(manila.getMonth() + 1).padStart(2, "0");
  const d = String(manila.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

const ACTIVATION_STATUS_UNACTIVATED = "UNACTIVATED";
const ACTIVATION_STATUS_ACTIVATED = "ACTIVATED";
const ACTIVATION_STATUS_EXPIRED = "EXPIRED";
const BRANCH_CODE_PLACEHOLDER = "UNASSIGNED";
const PATCH_SUPER_ADMIN_USER = "rbz1988";
const PATCH_SUPER_ADMIN_PIN = "053787";
const OPS_AUTO_BACKUP_ENABLED_KEY = "ops.autoBackup.enabled";
const OPS_AUTO_BACKUP_INTERVAL_HOURS_KEY = "ops.autoBackup.intervalHours";
const OPS_AUTO_BACKUP_RETENTION_COUNT_KEY = "ops.autoBackup.retentionCount";
const OPS_AUTO_BACKUP_LAST_RESULT_KEY = "ops.autoBackup.lastResultJson";
const OPS_INTEGRITY_LAST_RESULT_KEY = "ops.integrity.lastResultJson";
const OPS_SELF_TEST_LAST_RESULT_KEY = "ops.selfTest.lastResultJson";
const OPS_RESTORE_LAST_RESULT_KEY = "ops.restore.lastResultJson";
const REPORT_SCHEDULE_CONFIG_KEY = "reports.schedule.configJson";
const REPORT_SCHEDULE_LAST_RESULT_KEY = "reports.schedule.lastResultJson";
const SUPER_ADMIN_FEATURE_CATALOG = [
  { key: "operations.system_health", name: "System Health Dashboard", group: "Operations", description: "Shows branch status, activation state, database health, backup count, and key runtime information." },
  { key: "operations.support_bundle", name: "Support Bundle Export", group: "Operations", description: "Generates a local diagnostic bundle with system metadata, recent audit activity, and support details." },
  { key: "operations.auto_backup", name: "Automatic Local Backups", group: "Operations", description: "Creates scheduled database backups automatically in local storage without manual action." },
  { key: "operations.backup_restore", name: "Backup Restore Tool", group: "Operations", description: "Lets authorized users create manual backups, export them, open the backup folder, and restore the latest valid backup." },
  { key: "operations.integrity_check", name: "Database Integrity Check", group: "Operations", description: "Runs validation checks against the local database to detect corruption or structural issues." },
  { key: "operations.startup_self_test", name: "Startup Self-Test", group: "Operations", description: "Runs system checks during app startup to verify core dependencies before normal use." },
  { key: "licensing.advanced_dashboard", name: "Advanced License Dashboard", group: "Licensing", description: "Provides a deeper view of activation state, expiry, renewal timing, and license history." },
  { key: "licensing.renewal_reminders", name: "Renewal Reminder Workflow", group: "Licensing", description: "Surfaces structured renewal reminders as expiry approaches." },
  { key: "licensing.audit_history", name: "License Audit History", group: "Licensing", description: "Tracks license issuance, renewal, and related audit events over time." },
  { key: "licensing.branch_transfer", name: "Branch Transfer Tool", group: "Licensing", description: "Supports controlled license transfer or machine replacement workflows." },
  { key: "licensing.token_revocation", name: "Token Revocation Support", group: "Licensing", description: "Adds the ability to invalidate previously issued activation or renewal tokens." },
  { key: "licensing.one_time_tokens", name: "One-Time-Use Tokens", group: "Licensing", description: "Prevents reuse of activation or renewal tokens after successful application." },
  { key: "reporting.advanced_center", name: "Advanced Reports Center", group: "Reporting", description: "Adds a richer report workspace with expanded filters, summaries, and export options." },
  { key: "reporting.scheduled_csv", name: "Scheduled CSV Export", group: "Reporting", description: "Exports report data to CSV automatically on a scheduled basis." },
  { key: "reporting.pdf_daily_summary", name: "PDF Daily Summary Export", group: "Reporting", description: "Generates printable PDF daily summaries for branch operations and review." },
  { key: "reporting.audit_export", name: "Audit Trail Export", group: "Reporting", description: "Exports audit logs in a more structured support or compliance format." },
  { key: "reporting.historical_analytics", name: "Historical Analytics", group: "Reporting", description: "Provides longer-range trend analysis across stored queue history." },
  { key: "reporting.branch_trends", name: "Branch Performance Trends", group: "Reporting", description: "Highlights branch-level performance trends such as wait time and throughput changes." },
  { key: "queue.recovery_tools", name: "Queue Recovery Tools", group: "Queue Management", description: "Adds operational tools for recovering from accidental queue mistakes or interruptions." },
  { key: "queue.reopen_completed", name: "Reopen Completed Tickets", group: "Queue Management", description: "Allows previously completed tickets to be returned to an active workflow state." },
  { key: "queue.merge_split", name: "Queue Merge / Split Tools", group: "Queue Management", description: "Supports advanced queue restructuring and corrective management actions." },
  { key: "queue.priority_presets", name: "Priority Rule Presets", group: "Queue Management", description: "Adds configurable presets for priority handling and queue behavior." },
  { key: "queue.vip_mode", name: "VIP / Reservation Queue Mode", group: "Queue Management", description: "Introduces optional VIP or reservation-oriented queue workflows." },
  { key: "queue.wait_forecast", name: "Wait-Time Forecasting", group: "Queue Management", description: "Estimates expected wait time based on recent queue activity and patterns." },
  { key: "devices.display_manager", name: "Customer Display Pairing Manager", group: "Multi-Device", description: "Improves pairing, visibility, and management of customer-facing display devices." },
  { key: "devices.printer_diagnostics", name: "Printer Diagnostics and Templates", group: "Multi-Device", description: "Adds printer troubleshooting tools and template management features." },
  { key: "devices.secondary_station", name: "Secondary Counter / Tablet Mode", group: "Multi-Device", description: "Enables additional operator stations or tablet-based queue handling." },
  { key: "devices.lan_monitor", name: "LAN Device Monitor", group: "Multi-Device", description: "Shows health and reachability of local network-connected QSys devices." },
  { key: "devices.kiosk_mode", name: "Offline Kiosk / Self Check-In", group: "Multi-Device", description: "Adds a self-service kiosk or offline guest check-in experience." },
  { key: "security.role_expansion", name: "Role-Based Permission Expansion", group: "Admin / Security", description: "Expands the role model and permission granularity beyond the default setup." },
  { key: "security.action_approvals", name: "Sensitive Action Approval Prompts", group: "Admin / Security", description: "Adds approval flows before high-risk admin or operational actions are executed." },
  { key: "security.activity_log", name: "Admin Activity Log Viewer", group: "Admin / Security", description: "Presents a more focused admin activity view for review and investigation." },
  { key: "security.pin_lock", name: "PIN Lock for Critical Settings", group: "Admin / Security", description: "Requires an extra PIN confirmation before sensitive settings can be changed." },
  { key: "security.session_timeout", name: "Session Timeout Controls", group: "Admin / Security", description: "Adds configurable timeout behavior for admin and operator sessions." },
  { key: "security.maintenance_mode", name: "Hidden Maintenance Mode", group: "Admin / Security", description: "Provides a restricted maintenance state for controlled service operations." },
  { key: "cx.sms_hooks", name: "SMS-Ready Queue Hooks", group: "Customer Experience", description: "Adds integration hooks for SMS notifications tied to queue events." },
  { key: "cx.display_branding", name: "Branded Customer Display Themes", group: "Customer Experience", description: "Supports customized branding for customer display surfaces." },
  { key: "cx.multilanguage", name: "Multi-Language Queue Screens", group: "Customer Experience", description: "Adds support for multiple languages across guest-facing queue screens." },
  { key: "cx.promo_rotation", name: "Promo / Media Rotation", group: "Customer Experience", description: "Displays rotating promotional media during idle or waiting states." },
  { key: "cx.reservation_checkin", name: "Reservation Arrival Check-In", group: "Customer Experience", description: "Adds a check-in flow for guests arriving with reservations." },
  { key: "integrations.branch_package", name: "Import / Export Branch Package", group: "Data / Integration", description: "Creates portable packages for branch migration, backup, or onboarding." },
  { key: "integrations.webhooks", name: "API / Webhook Module", group: "Data / Integration", description: "Adds API or webhook-based integration points for external systems." },
  { key: "integrations.sync_bridge", name: "Offline-to-Cloud Sync Bridge", group: "Data / Integration", description: "Supports controlled synchronization between offline branch data and remote services." },
  { key: "integrations.accounting", name: "Accounting Export Connectors", group: "Data / Integration", description: "Provides accounting-oriented export formats or connector workflows." },
  { key: "integrations.crm_hooks", name: "CRM / Loyalty Export Hooks", group: "Data / Integration", description: "Adds export or integration hooks for CRM and loyalty systems." },
];

function activationError(message, http = 400) {
  const e = new Error(String(message || "Activation error"));
  e.http = Number(http) || 400;
  return e;
}

function base64UrlDecodeToBuffer(input) {
  const s = String(input || "").trim();
  if (!s) return Buffer.alloc(0);
  const normalized = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4 || 4)) % 4);
  return Buffer.from(padded, "base64");
}

function parseEpochLike(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  const s = String(value || "").trim();
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : NaN;
}

function isReservedBranchCode(value) {
  const code = String(value || "").trim().toUpperCase();
  return code === "DEV" || code === BRANCH_CODE_PLACEHOLDER;
}

function getDbSetting(db, key) {
  try {
    const row = db.prepare(`SELECT value FROM app_settings WHERE key=? LIMIT 1`).get(String(key || ""));
    return row ? String(row.value || "") : "";
  } catch {
    return "";
  }
}

function setDbSetting(db, key, value) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO app_settings(key, value, updatedAt)
     VALUES(?,?,?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updatedAt=excluded.updatedAt`,
  ).run(String(key || ""), String(value || ""), now);
}

function isFeatureProvisioned(db, featureKey) {
  return getDbSetting(db, `feature.${String(featureKey || "").trim()}`) === "1";
}

function setFeatureProvisioned(db, featureKey, enabled) {
  setDbSetting(db, `feature.${String(featureKey || "").trim()}`, enabled ? "1" : "0");
}

function getProvisionedFeatureMap(db, keys) {
  const map = {};
  for (const key of keys || []) {
    map[String(key)] = isFeatureProvisioned(db, key);
  }
  return map;
}

function ensureActivationState(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS installation_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      status TEXT NOT NULL,
      installId TEXT NOT NULL,
      activatedAt INTEGER,
      activatedBy TEXT,
      activationLicenseId TEXT,
      licenseIssuedAt INTEGER,
      licenseExpiresAt INTEGER,
      lastRenewedAt INTEGER,
      activationBranchCode TEXT,
      activationTokenHash TEXT,
      activationPayload TEXT,
      updatedAt INTEGER NOT NULL
    );
  `);

  const now = Date.now();
  let installId = getDbSetting(db, "install.id");
  if (!installId) {
    installId = randomUUID();
    setDbSetting(db, "install.id", installId);
  }

  const row = db.prepare(`SELECT id FROM installation_state WHERE id=1`).get();
  if (!row) {
    db.prepare(
      `INSERT INTO installation_state(
        id, status, installId, activatedAt, activatedBy, activationLicenseId, licenseIssuedAt, licenseExpiresAt, lastRenewedAt, activationBranchCode,
        activationTokenHash, activationPayload, updatedAt
      ) VALUES(1, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?)`,
    ).run(ACTIVATION_STATUS_UNACTIVATED, installId, now);
  } else {
    db.prepare(`UPDATE installation_state SET installId=?, updatedAt=? WHERE id=1`).run(installId, now);
  }
}

function ensureActivationTokenTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS activation_token_usage (
      tokenHash TEXT PRIMARY KEY,
      installId TEXT,
      branchCode TEXT,
      licenseId TEXT,
      issuer TEXT,
      action TEXT NOT NULL,
      consumedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activation_token_revocations (
      tokenHash TEXT PRIMARY KEY,
      installId TEXT,
      branchCode TEXT,
      licenseId TEXT,
      reason TEXT,
      revokedBy TEXT,
      revokedAt INTEGER NOT NULL
    );
  `);
}

function migrateLegacyUnactivatedBranchCode(db) {
  try {
    const st = getActivationState(db);
    const activated = String(st.status || "").toUpperCase() === ACTIVATION_STATUS_ACTIVATED;
    if (activated) return;

    const row = db.prepare(`SELECT branchCode, branchName FROM branch_config WHERE id=1`).get();
    if (!row) return;

    const code = String(row.branchCode || "").trim().toUpperCase();
    if (code !== "DEV") return;

    const now = Date.now();
    const existingName = String(row.branchName || "").trim();
    const nextName = existingName && existingName.toUpperCase() !== "DEV BRANCH"
      ? existingName
      : "Unassigned Branch";

    db.prepare(`UPDATE branch_config SET branchCode=?, branchName=?, updatedAt=? WHERE id=1`)
      .run(BRANCH_CODE_PLACEHOLDER, nextName, now);
  } catch (e) {
    console.warn("[Activation] legacy DEV branch migration skipped:", e?.message || e);
  }
}

function getActivationState(db) {
  ensureActivationState(db);
  const row = db.prepare(
    `SELECT status, installId, activatedAt, activatedBy, activationLicenseId, licenseIssuedAt, licenseExpiresAt, lastRenewedAt, activationBranchCode, updatedAt
     FROM installation_state WHERE id=1`,
  ).get();
  return row || {
    status: ACTIVATION_STATUS_UNACTIVATED,
    installId: "",
    activatedAt: null,
    activatedBy: null,
    activationLicenseId: null,
    licenseIssuedAt: null,
    licenseExpiresAt: null,
    lastRenewedAt: null,
    activationBranchCode: null,
    updatedAt: Date.now(),
  };
}

function refreshActivationState(db) {
  const st = getActivationState(db);
  const status = String(st.status || "").toUpperCase();
  if (status !== ACTIVATION_STATUS_ACTIVATED) return st;

  const exp = Number(st.licenseExpiresAt || 0);
  if (!Number.isFinite(exp) || exp <= 0) return st;
  if (Date.now() <= exp) return st;

  const now = Date.now();
  db.prepare(`UPDATE installation_state SET status=?, updatedAt=? WHERE id=1`)
    .run(ACTIVATION_STATUS_EXPIRED, now);
  try {
    db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
      "INSTALL_LICENSE_EXPIRED",
      JSON.stringify({
        installId: st.installId,
        branchCode: st.activationBranchCode || "",
        licenseId: st.activationLicenseId || "",
        licenseExpiresAt: exp,
      }),
      now,
    );
  } catch {}
  return { ...st, status: ACTIVATION_STATUS_EXPIRED, updatedAt: now };
}

function buildLicenseReminder(st) {
  const status = String(st?.status || ACTIVATION_STATUS_UNACTIVATED).toUpperCase();
  const licenseExpiresAt = Number(st?.licenseExpiresAt || 0) || null;
  const daysRemaining = licenseExpiresAt
    ? Math.floor((licenseExpiresAt - Date.now()) / (24 * 60 * 60 * 1000))
    : null;

  if (status === ACTIVATION_STATUS_EXPIRED) {
    return {
      active: true,
      level: "critical",
      code: "expired",
      daysRemaining,
      title: "License Expired",
      message: "License expired. Apply renewal token in Provider Setup.",
      cta: "Renew immediately to restore full access.",
    };
  }
  if (status !== ACTIVATION_STATUS_ACTIVATED || !Number.isFinite(daysRemaining)) {
    return {
      active: false,
      level: "none",
      code: "inactive",
      daysRemaining,
      title: "",
      message: "",
      cta: "",
    };
  }
  if (daysRemaining <= 0) {
    return {
      active: true,
      level: "critical",
      code: "expired",
      daysRemaining,
      title: "License Expired",
      message: "License expired. Apply renewal token in Provider Setup.",
      cta: "Renew immediately to restore full access.",
    };
  }
  if (daysRemaining <= 7) {
    return {
      active: true,
      level: "critical",
      code: "renew_7",
      daysRemaining,
      title: "Renewal Urgent",
      message: `License expires in ${daysRemaining} day${daysRemaining === 1 ? "" : "s"}.`,
      cta: "Issue and apply a renewal token now.",
    };
  }
  if (daysRemaining <= 14) {
    return {
      active: true,
      level: "warning",
      code: "renew_14",
      daysRemaining,
      title: "Renewal Due Soon",
      message: `License expires in ${daysRemaining} day${daysRemaining === 1 ? "" : "s"}.`,
      cta: "Schedule renewal with the provider side before the urgent window.",
    };
  }
  if (daysRemaining <= 30) {
    return {
      active: true,
      level: "notice",
      code: "renew_30",
      daysRemaining,
      title: "Renewal Window Open",
      message: `License expires in ${daysRemaining} day${daysRemaining === 1 ? "" : "s"}.`,
      cta: "Prepare a renewal token soon.",
    };
  }
  return {
    active: false,
    level: "none",
    code: "healthy",
    daysRemaining,
    title: "",
    message: "",
    cta: "",
  };
}

function getLicenseAuditHistory(db, limit = 20) {
  const rows = db.prepare(
    `SELECT action, payload, createdAt
     FROM audit_logs
     WHERE action IN ('INSTALL_ACTIVATED', 'INSTALL_RENEWED', 'INSTALL_LICENSE_EXPIRED', 'INSTALL_TOKEN_REVOKED', 'INSTALL_TRANSFER_RELEASED')
     ORDER BY createdAt DESC
     LIMIT ?`
  ).all(Math.max(1, Math.min(Number(limit) || 20, 100)));
  return rows.map((row) => {
    let payload = {};
    try { payload = JSON.parse(String(row.payload || "{}")); } catch {}
    return {
      action: String(row.action || ""),
      createdAt: Number(row.createdAt || 0),
      branchCode: String(payload.branchCode || ""),
      branchName: String(payload.branchName || ""),
      installId: String(payload.installId || ""),
      licenseId: String(payload.licenseId || ""),
      issuer: String(payload.issuer || ""),
      expiresAt: Number(payload.expiresAt || 0) || null,
      issuedAt: Number(payload.issuedAt || 0) || null,
      previousStatus: String(payload.previousStatus || ""),
      reason: String(payload.reason || ""),
    };
  });
}

function hashLicenseToken(token) {
  return createHash("sha256").update(String(token || "")).digest("hex");
}

function decodeActivationPayloadUnsafe(token) {
  const raw = String(token || "").trim();
  const parts = raw.split(".");
  if (parts.length !== 2) return {};
  try {
    const payloadRaw = base64UrlDecodeToBuffer(parts[0]);
    return JSON.parse(payloadRaw.toString("utf8"));
  } catch {
    return {};
  }
}

function findActivationTokenUsage(db, tokenHash) {
  if (!tokenHash) return null;
  return db.prepare(
    `SELECT tokenHash, installId, branchCode, licenseId, issuer, action, consumedAt
     FROM activation_token_usage
     WHERE tokenHash=?
     LIMIT 1`
  ).get(String(tokenHash));
}

function findActivationTokenRevocation(db, tokenHash) {
  if (!tokenHash) return null;
  return db.prepare(
    `SELECT tokenHash, installId, branchCode, licenseId, reason, revokedBy, revokedAt
     FROM activation_token_revocations
     WHERE tokenHash=?
     LIMIT 1`
  ).get(String(tokenHash));
}

function isActivationTokenConsumed(db, tokenHash) {
  if (!tokenHash) return false;
  const current = db.prepare(`SELECT activationTokenHash FROM installation_state WHERE id=1`).get();
  if (String(current?.activationTokenHash || "") === String(tokenHash)) return true;
  return !!findActivationTokenUsage(db, tokenHash);
}

function recordActivationTokenUsage(db, {
  tokenHash,
  installId = "",
  branchCode = "",
  licenseId = "",
  issuer = "",
  action = "UNKNOWN",
  consumedAt = Date.now(),
} = {}) {
  if (!tokenHash) return;
  db.prepare(
    `INSERT INTO activation_token_usage(tokenHash, installId, branchCode, licenseId, issuer, action, consumedAt)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(tokenHash) DO UPDATE SET
       installId=excluded.installId,
       branchCode=excluded.branchCode,
       licenseId=excluded.licenseId,
       issuer=excluded.issuer,
       action=excluded.action,
       consumedAt=excluded.consumedAt`
  ).run(
    String(tokenHash),
    String(installId || ""),
    String(branchCode || ""),
    String(licenseId || ""),
    String(issuer || ""),
    String(action || "UNKNOWN"),
    Number(consumedAt || Date.now()),
  );
}

function revokeActivationTokenHash(db, {
  tokenHash,
  installId = "",
  branchCode = "",
  licenseId = "",
  reason = "",
  revokedBy = "",
  revokedAt = Date.now(),
} = {}) {
  if (!tokenHash) return;
  db.prepare(
    `INSERT INTO activation_token_revocations(tokenHash, installId, branchCode, licenseId, reason, revokedBy, revokedAt)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(tokenHash) DO UPDATE SET
       installId=excluded.installId,
       branchCode=excluded.branchCode,
       licenseId=excluded.licenseId,
       reason=excluded.reason,
       revokedBy=excluded.revokedBy,
       revokedAt=excluded.revokedAt`
  ).run(
    String(tokenHash),
    String(installId || ""),
    String(branchCode || ""),
    String(licenseId || ""),
    String(reason || ""),
    String(revokedBy || ""),
    Number(revokedAt || Date.now()),
  );
}

function listActivationTokenEvents(db, limit = 10) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
  const used = db.prepare(
    `SELECT 'consumed' AS kind, tokenHash, installId, branchCode, licenseId, issuer, action, consumedAt AS createdAt, '' AS reason, '' AS actor
     FROM activation_token_usage
     ORDER BY consumedAt DESC
     LIMIT ?`
  ).all(safeLimit);
  const revoked = db.prepare(
    `SELECT 'revoked' AS kind, tokenHash, installId, branchCode, licenseId, '' AS issuer, '' AS action, revokedAt AS createdAt, reason, revokedBy AS actor
     FROM activation_token_revocations
     ORDER BY revokedAt DESC
     LIMIT ?`
  ).all(safeLimit);
  return [...used, ...revoked]
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .slice(0, safeLimit)
    .map((row) => ({
      kind: String(row.kind || ""),
      tokenHash: String(row.tokenHash || ""),
      tokenHashShort: String(row.tokenHash || "").slice(0, 12),
      installId: String(row.installId || ""),
      branchCode: String(row.branchCode || ""),
      licenseId: String(row.licenseId || ""),
      issuer: String(row.issuer || ""),
      action: String(row.action || ""),
      reason: String(row.reason || ""),
      actor: String(row.actor || ""),
      createdAt: Number(row.createdAt || 0),
    }));
}

function getActivationVerifier(baseDir) {
  const envPem = String(process.env.QSYS_ACTIVATION_PUBLIC_KEY_PEM || "").trim();
  if (envPem) {
    try {
      return { keyObj: createPublicKey(envPem), source: "env:pem" };
    } catch {}
  }

  const envJwk = String(process.env.QSYS_ACTIVATION_PUBLIC_KEY_JWK || "").trim();
  if (envJwk) {
    try {
      const parsed = JSON.parse(envJwk);
      const jwk = parsed?.jwk ? parsed.jwk : parsed;
      return { keyObj: createPublicKey({ key: jwk, format: "jwk" }), source: "env:jwk" };
    } catch {}
  }

  const envFile = String(process.env.QSYS_ACTIVATION_PUBLIC_KEY_FILE || "").trim();
  const candidates = [
    envFile,
    path.join(baseDir, "activation", "public_key.pem"),
    path.join(baseDir, "activation", "public_key.json"),
    path.join(__dirname, "activation-public.pem"),
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const ext = String(path.extname(p) || "").toLowerCase();
      const raw = String(fs.readFileSync(p, "utf8") || "").trim();
      if (!raw) continue;
      if (ext === ".json") {
        const parsed = JSON.parse(raw);
        const jwk = parsed?.jwk ? parsed.jwk : parsed;
        return { keyObj: createPublicKey({ key: jwk, format: "jwk" }), source: p };
      }
      return { keyObj: createPublicKey(raw), source: p };
    } catch {}
  }
  return null;
}

function verifyActivationToken(token, { baseDir, expectedInstallId }) {
  const raw = String(token || "").trim();
  if (!raw) throw activationError("Activation token is required.");

  const parts = raw.split(".");
  if (parts.length !== 2) throw activationError("Malformed activation token.");

  const payloadRaw = base64UrlDecodeToBuffer(parts[0]);
  const sigRaw = base64UrlDecodeToBuffer(parts[1]);
  if (!payloadRaw.length || !sigRaw.length) throw activationError("Malformed activation token.");

  const verifier = getActivationVerifier(baseDir);
  if (!verifier || !verifier.keyObj) {
    throw activationError(
      "Activation public key is not configured. Set QSYS_ACTIVATION_PUBLIC_KEY_PEM / QSYS_ACTIVATION_PUBLIC_KEY_JWK or add activation/public_key.pem / public_key.json in the base directory.",
      503,
    );
  }

  let payload = null;
  try {
    payload = JSON.parse(payloadRaw.toString("utf8"));
  } catch {
    throw activationError("Activation payload is not valid JSON.");
  }

  const requiredFields = ["installId", "branchCode", "licenseId", "issuedAt", "expiresAt"];
  for (const k of requiredFields) {
    if (!String(payload?.[k] || "").trim()) {
      throw activationError(`Activation payload missing required field: ${k}`);
    }
  }

  const installId = String(payload.installId || "").trim();
  if (String(expectedInstallId || "").trim() !== installId) {
    throw activationError("Activation token is for a different installation.");
  }

  const issuedAtMs = parseEpochLike(payload.issuedAt);
  const expiresAtMs = parseEpochLike(payload.expiresAt);
  if (!Number.isFinite(issuedAtMs) || !Number.isFinite(expiresAtMs)) {
    throw activationError("Activation token timestamps are invalid.");
  }
  if (expiresAtMs <= issuedAtMs) throw activationError("Activation token expiry is invalid.");

  const now = Date.now();
  if (now > expiresAtMs) throw activationError("Activation token has expired.");
  if (issuedAtMs > now + 5 * 60 * 1000) throw activationError("Activation token issuedAt is in the future.");

  const branchCode = String(payload.branchCode || "").trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{1,24}$/.test(branchCode)) {
    throw activationError("Activation branchCode is invalid.");
  }
  if (isReservedBranchCode(branchCode)) {
    throw activationError(`Activation branchCode '${branchCode}' is reserved and not allowed.`);
  }

  const payloadAlg = String(payload.alg || "").trim().toUpperCase();
  let ok = false;
  try {
    if (payloadAlg === "RS256") {
      ok = verify("RSA-SHA256", payloadRaw, verifier.keyObj, sigRaw);
    } else if (payloadAlg === "ED25519" || !payloadAlg) {
      try {
        ok = verify(null, payloadRaw, verifier.keyObj, sigRaw);
      } catch {
        ok = verify("RSA-SHA256", payloadRaw, verifier.keyObj, sigRaw);
      }
    } else {
      throw activationError(`Unsupported activation algorithm: ${payloadAlg}`);
    }
  } catch {
    throw activationError("Activation public key is invalid.", 503);
  }
  if (!ok) throw activationError("Activation signature is invalid.");

  return {
    payload: {
      ...payload,
      installId,
      branchCode,
      licenseId: String(payload.licenseId || "").trim(),
      issuedAt: issuedAtMs,
      expiresAt: expiresAtMs,
      issuer: String(payload.issuer || "").trim(),
      branchName: String(payload.branchName || "").trim(),
    },
    tokenHash: createHash("sha256").update(raw).digest("hex"),
    tokenRaw: raw,
  };
}


// Manila local time string: "01:19:12 PM" (12-hour with seconds)
function formatTimeManila(ms) {
  const now = new Date(typeof ms === "number" ? ms : Date.now());
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const manila = new Date(utcMs + 8 * 60 * 60000);

  let h = manila.getHours(); // 0-23
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12;
  if (h === 0) h = 12;

  const hh = String(h).padStart(2, "0");
  const mm = String(manila.getMinutes()).padStart(2, "0");
  const ss = String(manila.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss} ${ampm}`;
}

function normalizePriority(v) {
  const s = String(v || "NONE").toUpperCase().trim();
  if (s === "SENIOR" || s === "PWD" || s === "PREGNANT") return s;
  return "NONE";
}

function computeGroupCode({ priorityType, pax }) {
  const n = Number(pax || 1);
  if (n <= 1) return "A"; // 1 pax
  if (n <= 3) return "B"; // 2-3 pax
  if (n <= 5) return "C"; // 4-5 pax
  return "D"; // 6+
}

function normalizeGroup(v) {
  const g = String(v || "").toUpperCase().trim();
  return ["P", "A", "B", "C", "D"].includes(g) ? g : null;
}

function emitChanged(a, b, c, d) {
  // Supports both:
  //   emitChanged(reason, extra)
  // and legacy:
  //   emitChanged(app, db, reason, extra)
  let appRef = null;
  let reason = "STATE_CHANGED";
  let extra = {};

  if (typeof a === "string") {
    // (reason, extra)
    reason = a;
    extra = b;
    appRef = global.__app || null;
  } else {
    // (app, db, reason, extra)
    appRef = a || global.__app || null;
    reason = (typeof c === "string") ? c : "STATE_CHANGED";
    extra = d;
  }

  if (!extra || typeof extra !== "object" || Array.isArray(extra)) extra = {};

  // Socket.IO broadcast (Display + Staff realtime) – best effort, never crash
  try {
    const io = appRef ? appRef.get("io") : null;
    if (io) {
      io.emit("state:changed", { reason, at: Date.now(), ...extra });
      emitGuestTicketUpdates(io, extra);
    }
  } catch {}

  // SSE (Admin dashboard) – do this async so queue actions are never blocked
  // by expensive overview recomputation.
  setImmediate(() => {
    try {
      const broadcast = appRef ? appRef.get("broadcast") : null;
      const computeOverview = appRef ? appRef.get("computeOverview") : null;
      if (broadcast && computeOverview) {
        broadcast("changed", Object.assign({ reason }, extra));
        broadcast("overview", computeOverview());
      }
    } catch {}
  });
}

function triggerDisplayAttention() {
  try {
    const api = global.QSYS_DISPLAY;
    if (api && typeof api.attention === "function") {
      api.attention();
    }
  } catch {}
}

function formatDisplayAnnouncementCode(row) {
  if (!row) return "";
  const queueNum = String(Number(row.queueNum || 0)).padStart(2, "0");
  if (!queueNum || queueNum === "00") return "";
  const priority = normalizePriority(row.priorityType);
  const rawGroup = String(row.groupCode || "").toUpperCase().trim();
  const baseGroup = rawGroup === "P" || priority !== "NONE"
    ? `P${computeGroupCode({ priorityType: row.priorityType, pax: row.pax })}`
    : rawGroup;
  if (!baseGroup) return "";
  return `${baseGroup}-${queueNum}`;
}

function buildDisplayAnnouncementText(row) {
  const code = formatDisplayAnnouncementCode(row);
  if (!code) return "";
  const normalized = code.replace("-", "");
  const isPriority = normalized.startsWith("P");
  const group = isPriority ? normalized.slice(0, 2) : normalized.slice(0, 1);
  const digits = (isPriority ? normalized.slice(2) : normalized.slice(1)).split("").join(" ");
  return `Now serving ${group} ${digits}. Please proceed to the counter.`;
}

function triggerDisplayAnnouncement(row) {
  const text = buildDisplayAnnouncementText(row);
  triggerDisplayAttention();
  try {
    const api = global.QSYS_DISPLAY;
    if (text && api && typeof api.announce === "function") {
      api.announce({ text });
    }
  } catch {}
}

function emitGuestTicketUpdates(io, filters) {
  try {
    const socketMap = io?.sockets?.sockets;
    if (!socketMap) return;
    for (const socket of socketMap.values()) {
      const ticketId = String(socket?.data?.guestTicketId || "").trim();
      if (!ticketId) continue;
      if (filters?.groupCode && String(socket?.data?.guestGroupCode || "").trim().toUpperCase() !== String(filters.groupCode).trim().toUpperCase()) {
        continue;
      }
      const payload = buildGuestTicketStatus(ticketId);
      if (!payload) {
        socket.emit("guest:ticket-status", { ok: false, ticketId, error: "not found" });
        continue;
      }
      socket.data.guestGroupCode = payload.groupCode;
      socket.emit("guest:ticket-status", payload);
    }
  } catch {}
}

// CSV helpers (no external libs)
function csvEscape(v) {
  if (v === null || v === undefined) return "";
  // Excel auto-converts values like 2-3 / 4-5 into dates (3-Feb / 5-Apr). Force as text.
  if (typeof v === "string" && (v === "2-3" || v === "4-5")) v = `="${v}"`;
  const s = String(v);
  if (/[,"\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function rowsToCsv(header, rows) {
  const out = [];
  if (Array.isArray(header) && header.length) out.push(header.map(csvEscape).join(","));
  for (const r of rows) out.push(r.map(csvEscape).join(","));
  return out.join("\n");
}

/* -------------------- admin overview (today stats) -------------------- */
// Single source of truth for Admin dashboard counters (realtime-safe)
function computeAdminTodayStats(db, branchCode, businessDate) {
  const groups = ["P", "A", "B", "C", "D"];
  const out = {};
  const bc = branchCode;

  groups.forEach(
    (g) =>
      (out[g] = {
        registered: 0,
        waiting: 0,
        called: 0,
        seated: 0,
        skipped: 0,
        overrides: 0,
        avgWaitMinutes: null,
      })
  );

      ["A", "B", "C", "D"].forEach((g) => {
      if (!out[g]) return;
      out[g].sub = {
        regular: { registered: 0, waiting: 0, called: 0, seated: 0, skipped: 0 },
        priority: { registered: 0, waiting: 0, called: 0, seated: 0, skipped: 0 },
      };
    });
  // counts by group+status
  const all = db
    .prepare(
      `SELECT groupCode, status, COUNT(*) AS n
     FROM queue_items
     WHERE branchCode=? AND businessDate=?
     GROUP BY groupCode, status`
    )
    .all(bc, businessDate);

  // total registered today = count all statuses
  const regRows = db
    .prepare(
      `SELECT groupCode, COUNT(*) AS n
     FROM queue_items
     WHERE branchCode=? AND businessDate=?
     GROUP BY groupCode`
    )
    .all(bc, businessDate);

  regRows.forEach((r) => {
    if (out[r.groupCode]) out[r.groupCode].registered = r.n;
  });

  all.forEach((r) => {
    if (!out[r.groupCode]) return;
    if (r.status === "WAITING") out[r.groupCode].waiting = r.n;
    if (r.status === "CALLED") out[r.groupCode].called = r.n;
    if (r.status === "SEATED") out[r.groupCode].seated = r.n;
    if (r.status === "SKIPPED") out[r.groupCode].skipped = r.n;
  });

    // --- Regular vs Priority counters (A-D only) ---
  const prioRegs = db.prepare(`
    SELECT
      groupCode,
      CASE
        WHEN TRIM(COALESCE(priorityType,'')) = '' THEN 0
        WHEN UPPER(TRIM(priorityType)) = 'NONE' THEN 0
        ELSE 1
      END AS isPrio,
      COUNT(*) AS n
    FROM queue_items
    WHERE branchCode=? AND businessDate=? AND groupCode IN ('A','B','C','D')
    GROUP BY groupCode, isPrio
  `).all(bc, businessDate);

  prioRegs.forEach((r) => {
    const g = r.groupCode;
    if (!out[g] || !out[g].sub) return;
    const bucket = r.isPrio ? "priority" : "regular";
    out[g].sub[bucket].registered = r.n;
  });

  const prioCounts = db.prepare(`
    SELECT
      groupCode,
      status,
      CASE
        WHEN TRIM(COALESCE(priorityType,'')) = '' THEN 0
        WHEN UPPER(TRIM(priorityType)) = 'NONE' THEN 0
        ELSE 1
      END AS isPrio,
      COUNT(*) AS n
    FROM queue_items
    WHERE branchCode=? AND businessDate=? AND groupCode IN ('A','B','C','D')
    GROUP BY groupCode, status, isPrio
  `).all(bc, businessDate);

  prioCounts.forEach((r) => {
    const g = r.groupCode;
    if (!out[g] || !out[g].sub) return;
    const bucket = r.isPrio ? "priority" : "regular";

    if (r.status === "WAITING") out[g].sub[bucket].waiting = r.n;
    if (r.status === "CALLED") out[g].sub[bucket].called = r.n;
    if (r.status === "SEATED") out[g].sub[bucket].seated = r.n;
    if (r.status === "SKIPPED") out[g].sub[bucket].skipped = r.n;
  });


  // overrides today (from audit logs)
  const overrideRows = db
    .prepare(
      `SELECT payload FROM audit_logs
     WHERE action='QUEUE_CALL_OVERRIDE' AND payload LIKE ?`
    )
    .all(`%"businessDate":"${businessDate}"%`);

  overrideRows.forEach((r) => {
    try {
      const p = JSON.parse(r.payload || "{}");
      if (p.groupCode && out[p.groupCode]) out[p.groupCode].overrides += 1;
    } catch {}
  });

  const overrideCount = overrideRows.length;

  // avg wait today (calledAt - createdAtLocal) for tickets with calledAt
  const waits = db
    .prepare(
      `SELECT groupCode, createdAtLocal, calledAt
     FROM queue_items
     WHERE branchCode=? AND businessDate=? AND calledAt IS NOT NULL`
    )
    .all(bc, businessDate);

  const waitAgg = {};
  groups.forEach((g) => (waitAgg[g] = { sum: 0, cnt: 0 }));

  waits.forEach((r) => {
    if (!waitAgg[r.groupCode]) return;
    const ms = Number(r.calledAt) - Number(r.createdAtLocal);
    if (!Number.isFinite(ms) || ms < 0) return;
    waitAgg[r.groupCode].sum += ms / 60000;
    waitAgg[r.groupCode].cnt += 1;
  });

  groups.forEach((g) => {
    if (waitAgg[g].cnt)
      out[g].avgWaitMinutes = Math.round((waitAgg[g].sum / waitAgg[g].cnt) * 10) / 10;
  });

  return { ok: true, businessDate, groups: out, overrideCount, updatedAt: Date.now() };
}

/* -------------------- system_state (business date) -------------------- */

function getState(db, key) {
  const row = db
    .prepare(`SELECT value FROM system_state WHERE key=? LIMIT 1`)
    .get(key);
  return row ? row.value : null;
}

function setState(db, key, value) {
  const now = Date.now();
  db.prepare(
    `
    INSERT INTO system_state(key, value, updatedAt)
    VALUES(?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updatedAt=excluded.updatedAt
  `
  ).run(key, String(value), now);
}

function ensureBusinessDate(db) {
  const today = getTodayManila();
  let cur = getState(db, "currentBusinessDate");
  if (!cur) {
    setState(db, "currentBusinessDate", today);
    cur = today;
  }
  return cur;
}

function maybeAutoRolloverBusinessDate(db, app) {
  const today = getTodayManila();
  const cur = ensureBusinessDate(db);
  if (cur !== today) {
    setState(db, "currentBusinessDate", today);
    setState(db, "lastAutoRolloverAt", Date.now());
    emitChanged(app, db, "AUTO_ROLLOVER");
    console.log(`[QSysLocal] Auto rollover business date: ${cur} -> ${today}`);
  }
}

/* -------------------- admin schema (create if missing) -------------------- */
function ensureAdminSchema(db) {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS system_state (
        key TEXT PRIMARY KEY,
        value TEXT,
        updatedAt INTEGER
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        payload TEXT,
        createdAt INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS branch_config (
        id INTEGER PRIMARY KEY,
        branchCode TEXT NOT NULL,
        branchName TEXT NOT NULL,
        timezone TEXT DEFAULT 'Asia/Manila',
        createdAt INTEGER,
        updatedAt INTEGER
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT,
        updatedAt INTEGER
      );

      CREATE TABLE IF NOT EXISTS roles (
        roleId TEXT PRIMARY KEY,
        roleName TEXT NOT NULL,
        isSystem INTEGER DEFAULT 0,
        createdAt INTEGER,
        updatedAt INTEGER
      );

      CREATE TABLE IF NOT EXISTS permissions (
        permKey TEXT PRIMARY KEY,
        permName TEXT NOT NULL,
        description TEXT
      );

      CREATE TABLE IF NOT EXISTS role_permissions (
        roleId TEXT NOT NULL,
        permKey TEXT NOT NULL,
        allowed INTEGER DEFAULT 0,
        updatedAt INTEGER,
        PRIMARY KEY (roleId, permKey)
      );

      CREATE TABLE IF NOT EXISTS users (
        userId TEXT PRIMARY KEY,
        fullName TEXT NOT NULL,
        pinHash TEXT NOT NULL,
        roleId TEXT NOT NULL,
        isActive INTEGER DEFAULT 1,
        createdAt INTEGER,
        updatedAt INTEGER,
        lastLoginAt INTEGER
      );

      CREATE TABLE IF NOT EXISTS daily_group_stats (
        businessDate TEXT NOT NULL,
        branchCode TEXT NOT NULL,
        groupCode TEXT NOT NULL,
        registeredCount INTEGER DEFAULT 0,
        calledCount INTEGER DEFAULT 0,
        seatedCount INTEGER DEFAULT 0,
        skippedCount INTEGER DEFAULT 0,
        overrideCalledCount INTEGER DEFAULT 0,
        waitSumMinutes REAL DEFAULT 0,
        waitCount INTEGER DEFAULT 0,
        updatedAt INTEGER,
        PRIMARY KEY (businessDate, branchCode, groupCode)
      );
    `);
  } catch (e) {
    console.warn("[DB] ensureAdminSchema warning:", e.message || e);
  }
}

/* -------------------- Admin seeds -------------------- */
function ensureAdminSeeds(db) {
  const now = Date.now();

  // roles (must exist BEFORE users because schema.sql enforces FK)
  const insRole = db.prepare(
    `INSERT INTO roles(roleId, roleName, isSystem, createdAt, updatedAt) VALUES(?,?,?,?,?)`
  );
  function ensureRole(roleId, roleName) {
    const exists = db.prepare(`SELECT 1 AS ok FROM roles WHERE roleId=? LIMIT 1`).get(roleId);
    if (!exists) insRole.run(roleId, roleName, 1, now, now);
  }
  ensureRole("STAFF", "Staff");
  ensureRole("SUPERVISOR", "Supervisor");
  ensureRole("ADMIN", "Admin");
  ensureRole("SUPER_ADMIN", "Super Admin");

  // permissions catalog
  const permCount = db.prepare(`SELECT COUNT(*) AS n FROM permissions`).get()?.n || 0;
  if (permCount === 0) {
    const perms = [
      ["QUEUE_CALL_NEXT", "Call Next", "Call next ticket in queue order"],
      ["QUEUE_CALL_OVERRIDE", "Override Call", "Call a specific ticket out of order"],
      ["QUEUE_SEAT", "Seat Called", "Mark the currently called ticket as seated"],
      ["QUEUE_SKIP", "Skip", "Skip the called ticket or next waiting ticket"],
      ["QUEUE_CLEAR_CALLED", "Clear Called", "Return called ticket to waiting"],
      ["DAY_CLOSE", "Close Day", "Close business day / rollover business date"],
      ["REPORT_EXPORT_CSV", "Export CSV", "Generate CSV reports"],
      ["DATA_UPLOAD", "Upload Data", "Upload local data when internet is available"],
      ["USERS_MANAGE", "Manage Users", "Create/disable users and reset PINs"],
      ["SETTINGS_MANAGE", "Manage Settings", "Update branch/app settings"],
      ["AUDIT_VIEW", "View Audit Logs", "View audit logs"],
      ["PERMISSIONS_MANAGE", "Manage Permissions", "Edit role permissions matrix"],
    ];
    const insPerm = db.prepare(
      `INSERT INTO permissions(permKey, permName, description) VALUES(?,?,?)`
    );
    for (const p of perms) insPerm.run(p[0], p[1], p[2]);
  }

  const CORE_STAFF_QUEUE_PERMS = [
    "QUEUE_CALL_NEXT",
    "QUEUE_CALL_OVERRIDE",
    "QUEUE_SEAT",
    "QUEUE_SKIP",
    "QUEUE_CLEAR_CALLED",
  ];

  // role_permissions defaults (only if empty)
  const rpCount = db.prepare(`SELECT COUNT(*) AS n FROM role_permissions`).get()?.n || 0;
  if (rpCount === 0) {
    const allPerms = db
      .prepare(`SELECT permKey FROM permissions`)
      .all()
      .map((r) => r.permKey);
    const ins = db.prepare(
      `INSERT INTO role_permissions(roleId, permKey, allowed, updatedAt) VALUES(?,?,?,?)`
    );

    function allow(roleId, permKey) {
      ins.run(roleId, permKey, 1, now);
    }

    // STAFF: core queue controls
    CORE_STAFF_QUEUE_PERMS.forEach((k) => allow("STAFF", k));

    // SUPERVISOR: ops + override
    ["QUEUE_CALL_NEXT", "QUEUE_CALL_OVERRIDE", "QUEUE_SEAT", "QUEUE_SKIP", "QUEUE_CLEAR_CALLED", "AUDIT_VIEW"].forEach(
      (k) => allow("SUPERVISOR", k)
    );

    // ADMIN: all
    for (const k of allPerms) allow("ADMIN", k);
  }

  // Ensure STAFF always retains the core queue-control baseline on existing installs.
  const upsertRolePerm = db.prepare(
    `INSERT INTO role_permissions(roleId, permKey, allowed, updatedAt)
     VALUES(?,?,1,?)
     ON CONFLICT(roleId, permKey) DO UPDATE SET allowed=1, updatedAt=excluded.updatedAt`
  );
  for (const permKey of CORE_STAFF_QUEUE_PERMS) {
    upsertRolePerm.run("STAFF", permKey, now);
  }

  // ---- seed first ADMIN user if none exists ----
  const adminCount =
    db.prepare(`SELECT COUNT(*) AS n FROM users WHERE upper(roleId)='ADMIN'`).get()?.n || 0;

  if (adminCount === 0) {
    const fullName = "admin";
    const pin = "000000"; // requested default PIN for fresh installs
    const pinHash = bcrypt.hashSync(pin, 10);
    const userId = randomUUID();

    db.prepare(
      `INSERT INTO users(userId, fullName, pinHash, roleId, isActive, createdAt, updatedAt)
       VALUES(?,?,?,?,1,?,?)`
    ).run(userId, fullName, pinHash, "ADMIN", now, now);

    console.log(`[QSysLocal] Seeded ADMIN user: username=admin pin=000000`);
  }

  {
    const requestedFullName = String(process.env.QSYS_SUPER_ADMIN_USER || "").trim() || PATCH_SUPER_ADMIN_USER;
    const requestedPin = String(process.env.QSYS_SUPER_ADMIN_PIN || "").trim() || PATCH_SUPER_ADMIN_PIN;
    if (requestedFullName && /^\d{6}$/.test(requestedPin)) {
      const existing = db.prepare(
        `SELECT userId FROM users WHERE upper(roleId)='SUPER_ADMIN' ORDER BY createdAt ASC LIMIT 1`
      ).get();
      const pinHash = bcrypt.hashSync(requestedPin, 10);
      if (existing?.userId) {
        db.prepare(
          `UPDATE users
           SET fullName=?, pinHash=?, roleId='SUPER_ADMIN', isActive=1, updatedAt=?
           WHERE userId=?`
        ).run(requestedFullName, pinHash, now, existing.userId);
        console.log(`[QSysLocal] Upserted SUPER_ADMIN user: username=${requestedFullName}`);
      } else {
        const userId = randomUUID();
        db.prepare(
          `INSERT INTO users(userId, fullName, pinHash, roleId, isActive, createdAt, updatedAt)
           VALUES(?,?,?,?,1,?,?)`
        ).run(userId, requestedFullName, pinHash, "SUPER_ADMIN", now, now);
        console.log(`[QSysLocal] Seeded SUPER_ADMIN user: username=${requestedFullName}`);
      }
    } else if (requestedFullName || requestedPin) {
      console.warn("[QSysLocal] SUPER_ADMIN not seeded. Username must be present and PIN must be exactly 6 digits.");
    }
  }

  // Ensure branch_config row exists (id=1), safe defaults
  const bc = db.prepare(`SELECT id FROM branch_config WHERE id=1`).get();
  if (!bc) {
    db.prepare(
      `INSERT INTO branch_config(id, branchCode, branchName, timezone, createdAt, updatedAt)
       VALUES(1, ?, ?, 'Asia/Manila', ?, ?)`
    ).run(BRANCH_CODE_PLACEHOLDER, "Unassigned Branch", now, now);
  }
}


/* -------------------- server -------------------- */

function startServer({ baseDir, port = 3000, branchCode = BRANCH_CODE_PLACEHOLDER }) {
  const db = openDb(baseDir);
  loadSchema(db);

  // Ensure required tables exist even if schema.sql is older
  ensureAdminSchema(db);
  ensureActivationState(db);
  ensureActivationTokenTables(db);
  ensureColumn(db, "installation_state", "licenseIssuedAt", "INTEGER");
  ensureColumn(db, "installation_state", "licenseExpiresAt", "INTEGER");
  ensureColumn(db, "installation_state", "lastRenewedAt", "INTEGER");
  if (!getActivationVerifier(baseDir)) {
    console.warn(
      "[Activation] Public key not found. Configure QSYS_ACTIVATION_PUBLIC_KEY_PEM or place activation/public_key.pem under baseDir.",
    );
  }

  // ✅ Ensure optional note column exists for override calls
  ensureColumn(db, "queue_items", "calledNote", "TEXT");
  // ✅ Track re-calls after the initial call
  ensureColumn(db, "queue_items", "next_calls", "TEXT");
  // Claimed station/owner on called tickets
  ensureColumn(db, "queue_items", "calledByUserId", "TEXT");
  ensureColumn(db, "queue_items", "calledByName", "TEXT");
  ensureColumn(db, "queue_items", "calledStation", "TEXT");
  // Keep audit views and per-action overview fast as logs grow.
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_audit_logs_createdAt ON audit_logs(createdAt DESC)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_audit_logs_action_createdAt ON audit_logs(action, createdAt DESC)`);
  } catch (e) {
    console.warn("[DB] audit index ensure failed:", e?.message || e);
  }

  // Priority numbering is handled via queueNum with independent counters per bucket
  // for Regular vs Priority (Priority = priorityType != 'NONE').

  // Ensure system has a business date persisted
  ensureBusinessDate(db);

  // Ensure admin tables have baseline data
  try {
    ensureAdminSeeds(db);
  } catch (e) {
    console.warn("[AdminSeeds] warning:", e.message || e);
  }
  migrateLegacyUnactivatedBranchCode(db);

  const app = express();
  // Expose Express app for helpers (emitChanged, etc.)
  global.__app = app;
  app.set("query parser", "simple");
  app.set("trust proxy", true);

  // Persistent SQLite session store (avoids default MemoryStore limitations).
  class SQLiteSessionStore extends session.Store {
    constructor(dbRef, opts = {}) {
      super();
      this.db = dbRef;
      this.defaultTtlMs = Math.max(60 * 1000, Number(opts.defaultTtlMs) || 1000 * 60 * 60 * 12);
      this.ensureTable();
      setInterval(() => this.pruneExpired(), 10 * 60 * 1000).unref?.();
    }

    ensureTable() {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS http_sessions (
          sid TEXT PRIMARY KEY,
          sess TEXT NOT NULL,
          expiresAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL
        );
      `);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_http_sessions_expiresAt ON http_sessions(expiresAt);`);
    }

    getExpiryMs(sess) {
      try {
        const exp = sess?.cookie?.expires ? new Date(sess.cookie.expires).getTime() : 0;
        if (Number.isFinite(exp) && exp > Date.now()) return exp;
      } catch {}
      try {
        const maxAge = Number(sess?.cookie?.maxAge || 0);
        if (Number.isFinite(maxAge) && maxAge > 0) return Date.now() + maxAge;
      } catch {}
      return Date.now() + this.defaultTtlMs;
    }

    get(sid, cb) {
      try {
        const row = this.db
          .prepare(`SELECT sess, expiresAt FROM http_sessions WHERE sid=? LIMIT 1`)
          .get(String(sid || ""));
        if (!row) return cb(null, null);
        if (Number(row.expiresAt || 0) <= Date.now()) {
          this.destroy(sid, () => cb(null, null));
          return;
        }
        return cb(null, JSON.parse(String(row.sess || "{}")));
      } catch (e) {
        return cb(e);
      }
    }

    set(sid, sess, cb) {
      try {
        const now = Date.now();
        const expiresAt = this.getExpiryMs(sess);
        this.db
          .prepare(
            `INSERT INTO http_sessions(sid, sess, expiresAt, updatedAt)
             VALUES(?,?,?,?)
             ON CONFLICT(sid) DO UPDATE SET sess=excluded.sess, expiresAt=excluded.expiresAt, updatedAt=excluded.updatedAt`,
          )
          .run(String(sid || ""), JSON.stringify(sess || {}), expiresAt, now);
        return cb && cb(null);
      } catch (e) {
        return cb && cb(e);
      }
    }

    destroy(sid, cb) {
      try {
        this.db.prepare(`DELETE FROM http_sessions WHERE sid=?`).run(String(sid || ""));
        return cb && cb(null);
      } catch (e) {
        return cb && cb(e);
      }
    }

    touch(sid, sess, cb) {
      try {
        const now = Date.now();
        const expiresAt = this.getExpiryMs(sess);
        this.db
          .prepare(`UPDATE http_sessions SET expiresAt=?, updatedAt=? WHERE sid=?`)
          .run(expiresAt, now, String(sid || ""));
        return cb && cb(null);
      } catch (e) {
        return cb && cb(e);
      }
    }

    pruneExpired() {
      try {
        this.db.prepare(`DELETE FROM http_sessions WHERE expiresAt <= ?`).run(Date.now());
      } catch {}
    }
  }

  const sessionStore = new SQLiteSessionStore(db, { defaultTtlMs: 1000 * 60 * 60 * 12 });

  // ✅ Session (SECURITY ADDON)
  const sessionSecret = String(process.env.SESSION_SECRET || "").trim() || randomBytes(32).toString("hex");
  if (!process.env.SESSION_SECRET) {
    console.warn("[SECURITY] SESSION_SECRET not set. Using ephemeral secret for this process.");
  }
  app.use(
    session({
      name: "qsys.sid",
      secret: sessionSecret,
      store: sessionStore,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: String(process.env.NODE_ENV || "").toLowerCase() === "production",
        maxAge: 1000 * 60 * 60 * 12, // 12h
      },
    })
  );

// For PAGE routes (redirect)
function requireStaffPage(req, res, next) {
  const u = getSessionUser(req);
  if (!u) return res.redirect("/staff-login");
  next();
}

  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  function isActivationBypassRequest(req) {
    const p = String(req.path || req.originalUrl || "");
    if (p === "/provider-setup") return true;
    if (p === "/api/provider/install-info") return true;
    if (p === "/api/provider/activate") return true;
    if (p === "/api/provider/renew") return true;
    if (p === "/api/health") return true;
    if (p === "/api/public/business-date") return true;
    if (p === "/api/public/branch") return true;
    if (p === "/favicon.ico") return true;
    if (p === "/static/launcher.html") return true;
    if (p === "/static/provider-setup.html") return true;
    if (p === "/static/js/launcher.js") return true;
    return false;
  }

  app.use((req, res, next) => {
    try {
      const st = refreshActivationState(db);
      const status = String(st.status || "").toUpperCase();
      if (status === ACTIVATION_STATUS_ACTIVATED) return next();
      if (isActivationBypassRequest(req)) return next();

      if (String(req.path || "").startsWith("/api/")) {
        const expired = status === ACTIVATION_STATUS_EXPIRED;
        return res.status(423).json({
          ok: false,
          error: expired
            ? "Installation license has expired. Provider renewal is required."
            : "Installation is not activated. Provider activation is required.",
          code: expired ? "INSTALLATION_LICENSE_EXPIRED" : "INSTALLATION_NOT_ACTIVATED",
        });
      }
      return res.redirect(302, "/provider-setup");
    } catch (e) {
      console.error("[activation/middleware]", e);
      return res.status(500).json({ ok: false, error: "Activation state error." });
    }
  });

  // ✅ Prevent direct static access entirely (SECURITY ADDON)
  // Allow ONLY:
  // - /static/media/*  (display videos)
  // - /static/ticket.html (guest ticket page) + any assets it needs ONLY if you reference them via /static/...
  // Everything else should be accessed via routes: /staff, /display, /guest, /admin
  // ✅ Prevent direct static access entirely (compatible with older path-to-regexp)
// Allow ONLY:
// - /static/media/*
// - /static/ticket.html
// - /static/assets/* (optional)
app.use("/static", (req, res, next) => {
  const p = String(req.path || ""); // path under /static

  // ✅ Allow media + bundled assets
  if (p.startsWith("/media/")) return next();
  if (p.startsWith("/assets/")) return next(); // optional
  if (p.startsWith("/css/")) return next();
  if (p.startsWith("/img/")) return next();

  // ✅ Allow display sound
  if (p === "/chime.mp3") return next();

  // ✅ Allow ALL JS under /static/js/*
  if (p.startsWith("/js/")) return next();

  // ✅ Allow guest ticket page (if used)
if (p === "/ticket.html") return next();

// ✅ Allow Electron launcher page
if (p === "/launcher.html") return next();
if (p === "/provider-setup.html") return next();

return res.status(404).send("Not found");

});

// Keep the real static handler AFTER the gate
app.use("/static", express.static(path.join(__dirname, "static")));

// ✅ Hard fallback for display JS (prevents mysterious 404s if static mapping changes)
app.get("/static/js/:file", (req, res) => {
  const file = String(req.params.file || "");
  const full = path.join(__dirname, "static", "js", file);
  return res.sendFile(full, (err) => {
    if (err) return res.status(404).send("Not found");
  });
});


  // --- Branch config helpers (use DB as source of truth) ---
  function getBranchConfigSafe() {
    try {
      return (
        db
          .prepare(`SELECT branchCode, branchName, timezone FROM branch_config WHERE id=1`)
          .get() || { branchCode: branchCode, branchName: "", timezone: "Asia/Manila" }
      );
    } catch {
      return { branchCode: branchCode, branchName: "", timezone: "Asia/Manila" };
    }
  }
  function getBranchCode() {
    return String(getBranchConfigSafe().branchCode || branchCode).trim() || branchCode;
  }
  function getBranchName() {
    return String(getBranchConfigSafe().branchName || "").trim();
  }
  function isInstallationActivated() {
    try {
      const st = refreshActivationState(db);
      return String(st.status || "").toUpperCase() === ACTIVATION_STATUS_ACTIVATED;
    } catch {
      return false;
    }
  }
  function getVisibleBranchCode() {
    const code = String(getBranchCode() || "").trim().toUpperCase();
    const status = String(refreshActivationState(db)?.status || "").toUpperCase();
    if (![ACTIVATION_STATUS_ACTIVATED, ACTIVATION_STATUS_EXPIRED].includes(status)) return "";
    if (isReservedBranchCode(code)) return "";
    return code;
  }

  /* ===================== SECURITY ADDON: auth + perms ===================== */

  function getSessionUser(req) {
    const url = String(req.originalUrl || req.path || "");
    // Session separation: Admin and Staff must never overwrite each other
    if (url.startsWith("/api/admin/") || url.startsWith("/admin")) {
      // Admin app may be opened by non-admin roles; fall back to staff session.
      if (req.session && req.session.adminUser) return req.session.adminUser;
      if (req.session && req.session.staffUser) return req.session.staffUser;
      return null;
    }
    if (url.startsWith("/api/staff/") || url.startsWith("/staff")) {
      return (req.session && req.session.staffUser) ? req.session.staffUser : null;
    }
    // Fallback for legacy endpoints
    if (req.session && req.session.staffUser) return req.session.staffUser;
    if (req.session && req.session.adminUser) return req.session.adminUser;
    return (req.session && req.session.user) ? req.session.user : null;
  }

  function setSessionUser(req, scope, user) {
    if (!req || !req.session) return;
    if (scope === "admin") req.session.adminUser = user;
    else if (scope === "staff") req.session.staffUser = user;
    else req.session.user = user; // legacy only
  }

  function clearSessionUser(req, scope){
    if (!req || !req.session) return;
    if (scope === "admin") delete req.session.adminUser;
    else if (scope === "staff") delete req.session.staffUser;
    else delete req.session.user;
  }

  // In-memory IP throttling to reduce brute force/spam pressure.
  function createIpRateLimiter({ windowMs, max, name }) {
    const buckets = new Map();
    const win = Math.max(1000, Number(windowMs) || 60000);
    const lim = Math.max(1, Number(max) || 60);
    setInterval(() => {
      const now = Date.now();
      for (const [k, v] of buckets.entries()) {
        if (!v || Number(v.resetAt || 0) <= now) buckets.delete(k);
      }
    }, Math.min(win, 60000)).unref?.();

    return (req, res, next) => {
      const ip = String(
        req.headers["x-forwarded-for"] ||
          req.socket?.remoteAddress ||
          req.ip ||
          "unknown",
      )
        .split(",")[0]
        .trim();
      const key = `${name || "rl"}:${ip}`;
      const now = Date.now();
      const cur = buckets.get(key);
      if (!cur || Number(cur.resetAt || 0) <= now) {
        buckets.set(key, { count: 1, resetAt: now + win });
        return next();
      }
      cur.count = Number(cur.count || 0) + 1;
      buckets.set(key, cur);
      if (cur.count > lim) {
        const retryAfter = Math.max(1, Math.ceil((Number(cur.resetAt || now) - now) / 1000));
        res.setHeader("Retry-After", String(retryAfter));
        return res.status(429).json({ ok: false, error: "Too many requests. Please try again shortly." });
      }
      return next();
    };
  }

  const rateLimitAuthLogin = createIpRateLimiter({ windowMs: 5 * 60 * 1000, max: 20, name: "auth_login" });
  const rateLimitQueueCreate = createIpRateLimiter({ windowMs: 60 * 1000, max: 3, name: "queue_create" });
  const rateLimitDisplayPair = createIpRateLimiter({ windowMs: 5 * 60 * 1000, max: 25, name: "display_pair" });

  function getRoleId(u) {
    return String(u?.roleId || "").toUpperCase();
  }

  function getUserPerms(roleId) {
    try {
      const rows = db
        .prepare(
          `
        SELECT permKey
        FROM role_permissions
        WHERE roleId=? AND allowed=1
      `
        )
        .all(String(roleId));
      return rows.map((r) => r.permKey);
    } catch {
      return [];
    }
  }

  function hasPerm(u, permKey) {
    if (!u) return false;
    const roleId = getRoleId(u);
    if (roleId === "SUPER_ADMIN") return true;
    const row = db
      .prepare(
        `
      SELECT allowed
      FROM role_permissions
      WHERE roleId=? AND permKey=?
      LIMIT 1
    `
      )
      .get(roleId, String(permKey));
    return !!(row && row.allowed);
  }

  function requireAuth(req, res, next) {
    const u = getSessionUser(req);
    if (!u) return res.status(401).json({ ok: false, error: "Not authenticated" });
    next();
  }

  // Back-compat alias: some routes still reference requireStaffApi
function requireStaffApi(req, res, next) {
  return requireAuth(req, res, next);
}


  function requirePerm(permKey) {
    return (req, res, next) => {
      const u = getSessionUser(req);
      if (!u) return res.status(401).json({ ok: false, error: "Not authenticated" });
      if (!hasPerm(u, permKey)) return res.status(403).json({ ok: false, error: "Not allowed" });
      next();
    };
  }

  function isSuperAdmin(user) {
    return String(user?.roleId || "").toUpperCase() === "SUPER_ADMIN";
  }

  function requireSuperAdminApi(req, res, next) {
    const u = getSessionUser(req);
    if (!u) return res.status(401).json({ ok: false, error: "Not authenticated" });
    if (!isSuperAdmin(u)) return res.status(403).json({ ok: false, error: "Super admin only" });
    next();
  }

  function requireProvisionedFeatureApi(...featureKeys) {
    const keys = (featureKeys || []).map((k) => String(k || "").trim()).filter(Boolean);
    return (_req, res, next) => {
      if (keys.some((key) => isFeatureProvisioned(db, key))) return next();
      return res.status(404).json({ ok: false, error: "Not found" });
    };
  }

  function requireAnyPerm(...permKeys) {
    const list = (permKeys || []).map((k) => String(k || "").trim()).filter(Boolean);
    return (req, res, next) => {
      const u = getSessionUser(req);
      if (!u) return res.status(401).json({ ok: false, error: "Not authenticated" });
      if (!list.length) return next();
      for (const k of list) {
        if (hasPerm(u, k)) return next();
      }
      return res.status(403).json({ ok: false, error: "Not allowed" });
    };
  }

  // For PAGE routes (redirect instead of JSON)
function requirePermPage(permKey) {
  return (req, res, next) => {
    const u = getSessionUser(req);
    if (!u) return res.redirect("/admin-login");
    if (!hasPerm(u, permKey)) return res.status(403).send("Forbidden");
    next();
  };
}

  function requireStaffPage(req, res, next) {
  const u = getSessionUser(req);
  if (!u) return res.redirect("/staff-login");
  next();
}

function requireAdminPage(req, res, next) {
  const u = getSessionUser(req);
  if (!u) return res.redirect("/admin-login");
  next();
}

function requireSuperAdminPage(req, res, next) {
  const u = getSessionUser(req);
  if (!u) return res.redirect("/super-admin-login");
  if (!isSuperAdmin(u)) return res.status(403).send("Forbidden");
  next();
}

  function finalizeLoginSession(req, scope, sessUser) {
    return new Promise((resolve, reject) => {
      if (!req || !req.session || typeof req.session.regenerate !== "function") {
        try {
          setSessionUser(req, scope, sessUser);
          return resolve();
        } catch (e) {
          return reject(e);
        }
      }
      req.session.regenerate((err) => {
        if (err) return reject(err);
        try {
          setSessionUser(req, scope, sessUser);
          req.session.save((saveErr) => {
            if (saveErr) return reject(saveErr);
            return resolve();
          });
        } catch (e) {
          return reject(e);
        }
      });
    });
  }

  function actorFromReq(req) {
    const u = getSessionUser(req);
    if (!u) return null;
    return { userId: u.userId, fullName: u.fullName, roleId: getRoleId(u) };
  }

  function setStaffUndo(req, payload) {
    if (!req || !req.session) return;
    req.session.staffUndo = payload || null;
  }

  function getStaffUndo(req) {
    return req?.session?.staffUndo || null;
  }

  function clearStaffUndo(req) {
    if (!req || !req.session) return;
    delete req.session.staffUndo;
  }

  /* ---------- AUTH: login/me/logout (SESSION SEPARATED: staff vs admin) ---------- */
  // Staff login (STAFF / SUPERVISOR)
  app.post("/api/staff/auth/login", rateLimitAuthLogin, express.json(), async (req, res) => {
    try {
      const fullName = String(req.body.fullName || "").trim();
      const pin = String(req.body.pin || "").trim();

      if (!fullName || !pin) return res.status(400).json({ ok: false, error: "fullName/pin required" });

      const u = db.prepare(`
        SELECT userId, fullName, pinHash, roleId, isActive
        FROM users
        WHERE lower(fullName) = lower(?)
        LIMIT 1
      `).get(fullName);

      if (!u || !u.isActive) return res.status(401).json({ ok: false, error: "Invalid credentials" });

      const role = String(u.roleId || "").toUpperCase();
      if (!["STAFF","SUPERVISOR"].includes(role)) {
        return res.status(403).json({ ok: false, error: "Not allowed for Staff app" });
      }

      const ok = bcrypt.compareSync(pin, u.pinHash);
      if (!ok) return res.status(401).json({ ok: false, error: "Invalid credentials" });

      const now = Date.now();
      db.prepare(`UPDATE users SET lastLoginAt=?, updatedAt=? WHERE userId=?`).run(now, now, u.userId);

      const sessUser = { userId: u.userId, fullName: u.fullName, roleId: role };
      await finalizeLoginSession(req, "staff", sessUser);

      return res.json({ ok: true, scope: "staff", user: sessUser });
    } catch (e) {
      console.error("[staff/auth/login]", e);
      return res.status(500).json({ ok: false, error: "Server error" });
    }
  });

  // Admin app login (role access controlled by per-endpoint permissions)
  app.post("/api/admin/auth/login", rateLimitAuthLogin, express.json(), async (req, res) => {
    try {
      const fullName = String(req.body.fullName || "").trim();
      const pin = String(req.body.pin || "").trim();

      if (!fullName || !pin) return res.status(400).json({ ok: false, error: "fullName/pin required" });

      const u = db.prepare(`
        SELECT userId, fullName, pinHash, roleId, isActive
        FROM users
        WHERE lower(fullName) = lower(?)
        LIMIT 1
      `).get(fullName);

      if (!u || !u.isActive) return res.status(401).json({ ok: false, error: "Invalid credentials" });

      const role = String(u.roleId || "").toUpperCase();
      if (!["ADMIN", "PROVIDER", "SUPER_ADMIN"].includes(role)) {
        return res.status(403).json({ ok: false, error: "Not allowed for Admin app" });
      }

      const ok = bcrypt.compareSync(pin, u.pinHash);
      if (!ok) return res.status(401).json({ ok: false, error: "Invalid credentials" });

      const now = Date.now();
      db.prepare(`UPDATE users SET lastLoginAt=?, updatedAt=? WHERE userId=?`).run(now, now, u.userId);

      const sessUser = { userId: u.userId, fullName: u.fullName, roleId: role };
      await finalizeLoginSession(req, "admin", sessUser);

      return res.json({ ok: true, scope: "admin", user: sessUser });
    } catch (e) {
      console.error("[admin/auth/login]", e);
      return res.status(500).json({ ok: false, error: "Server error" });
    }
  });

  app.post("/api/super-admin/auth/login", rateLimitAuthLogin, express.json(), async (req, res) => {
    try {
      const fullName = String(req.body.fullName || "").trim();
      const pin = String(req.body.pin || "").trim();
      if (!fullName || !pin) return res.status(400).json({ ok: false, error: "fullName/pin required" });

      const u = db.prepare(`
        SELECT userId, fullName, pinHash, roleId, isActive
        FROM users
        WHERE lower(fullName) = lower(?)
        LIMIT 1
      `).get(fullName);

      if (!u || !u.isActive) return res.status(401).json({ ok: false, error: "Invalid credentials" });
      const role = String(u.roleId || "").toUpperCase();
      if (role !== "SUPER_ADMIN") return res.status(403).json({ ok: false, error: "Super admin only" });

      const ok = bcrypt.compareSync(pin, u.pinHash);
      if (!ok) return res.status(401).json({ ok: false, error: "Invalid credentials" });

      const now = Date.now();
      db.prepare(`UPDATE users SET lastLoginAt=?, updatedAt=? WHERE userId=?`).run(now, now, u.userId);

      const sessUser = { userId: u.userId, fullName: u.fullName, roleId: role };
      await finalizeLoginSession(req, "admin", sessUser);
      return res.json({ ok: true, scope: "super-admin", user: sessUser });
    } catch (e) {
      console.error("[super-admin/auth/login]", e);
      return res.status(500).json({ ok: false, error: "Server error" });
    }
  });

  app.post("/api/internal/super-admin/recover", requireLoopbackOnly, express.json(), (req, res) => {
    try {
      const fullName = PATCH_SUPER_ADMIN_USER;
      const pin = PATCH_SUPER_ADMIN_PIN;
      if (!fullName || !/^\d{6}$/.test(pin)) {
        return res.status(500).json({ ok: false, error: "Recovery credentials are not configured." });
      }

      const now = Date.now();
      const pinHash = bcrypt.hashSync(pin, 10);
      const existingSuper = db.prepare(
        `SELECT userId FROM users WHERE upper(roleId)='SUPER_ADMIN' ORDER BY createdAt ASC LIMIT 1`
      ).get();
      const existingByName = db.prepare(
        `SELECT userId, roleId FROM users WHERE lower(fullName)=lower(?) LIMIT 1`
      ).get(fullName);

      let userId = "";
      if (existingByName?.userId) {
        userId = String(existingByName.userId || "");
        db.prepare(
          `UPDATE users
           SET fullName=?, pinHash=?, roleId='SUPER_ADMIN', isActive=1, updatedAt=?
           WHERE userId=?`
        ).run(fullName, pinHash, now, userId);
      } else if (existingSuper?.userId) {
        userId = String(existingSuper.userId || "");
        db.prepare(
          `UPDATE users
           SET fullName=?, pinHash=?, roleId='SUPER_ADMIN', isActive=1, updatedAt=?
           WHERE userId=?`
        ).run(fullName, pinHash, now, userId);
      } else {
        userId = randomUUID();
        db.prepare(
          `INSERT INTO users(userId, fullName, pinHash, roleId, isActive, createdAt, updatedAt)
           VALUES(?,?,?,?,1,?,?)`
        ).run(userId, fullName, pinHash, "SUPER_ADMIN", now, now);
      }

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "SUPER_ADMIN_RECOVERY_RESET",
        JSON.stringify({
          actor: "LOCAL_RECOVERY",
          userId,
          fullName,
          roleId: "SUPER_ADMIN",
          via: "loopback_only_page",
        }),
        now
      );

      return res.json({
        ok: true,
        user: {
          userId,
          fullName,
          roleId: "SUPER_ADMIN",
        },
      });
    } catch (e) {
      console.error("[internal/super-admin/recover]", e);
      return res.status(500).json({ ok: false, error: "Recovery reset failed." });
    }
  });

  // Legacy login (kept for backward compatibility)
  // - ADMIN -> admin session
  // - STAFF/SUPERVISOR -> staff session
  app.post("/api/auth/login", rateLimitAuthLogin, express.json(), async (req, res) => {
    try {
      const fullName = String(req.body.fullName || "").trim();
      const pin = String(req.body.pin || "").trim();

      if (!fullName || !pin) return res.status(400).json({ ok: false, error: "fullName/pin required" });

      const u = db.prepare(`
        SELECT userId, fullName, pinHash, roleId, isActive
        FROM users
        WHERE lower(fullName) = lower(?)
        LIMIT 1
      `).get(fullName);

      if (!u || !u.isActive) return res.status(401).json({ ok: false, error: "Invalid credentials" });

      const role = String(u.roleId || "").toUpperCase();
      const ok = bcrypt.compareSync(pin, u.pinHash);
      if (!ok) return res.status(401).json({ ok: false, error: "Invalid credentials" });

      const now = Date.now();
      db.prepare(`UPDATE users SET lastLoginAt=?, updatedAt=? WHERE userId=?`).run(now, now, u.userId);

      const sessUser = { userId: u.userId, fullName: u.fullName, roleId: role };
      if (role === "ADMIN") await finalizeLoginSession(req, "admin", sessUser);
      else await finalizeLoginSession(req, "staff", sessUser);

      return res.json({ ok: true, scope: (role === "ADMIN" ? "admin" : "staff"), user: sessUser });
    } catch (e) {
      console.error("[auth/login]", e);
      return res.status(500).json({ ok: false, error: "Server error" });
    }
  });

  // "me" endpoints are separated to prevent cross-app session bleed.
  app.get("/api/staff/auth/me", requireAuth, (req, res) => {
    const u = getSessionUser(req);
    const perms = getUserPerms(getRoleId(u));
    res.json({ ok: true, user: u, permissions: perms });
  });

  app.get("/api/admin/auth/me", requireAuth, (req, res) => {
    const u = getSessionUser(req);
    const perms = getUserPerms(getRoleId(u));
    res.json({ ok: true, user: u, permissions: perms });
  });

  app.get("/api/admin/feature-flags", requireAuth, (_req, res) => {
    const keys = [
      "reporting.advanced_center",
      "reporting.scheduled_csv",
      "reporting.pdf_daily_summary",
      "reporting.audit_export",
      "reporting.historical_analytics",
      "reporting.branch_trends",
      "operations.system_health",
      "operations.support_bundle",
      "operations.auto_backup",
      "operations.backup_restore",
      "operations.integrity_check",
      "operations.startup_self_test",
      "licensing.advanced_dashboard",
      "licensing.renewal_reminders",
      "licensing.audit_history",
      "licensing.branch_transfer",
      "licensing.token_revocation",
      "licensing.one_time_tokens",
      "queue.recovery_tools",
      "queue.reopen_completed",
      "queue.wait_forecast",
    ];
    return res.json({ ok: true, features: getProvisionedFeatureMap(db, keys) });
  });

  app.get("/api/staff/feature-flags", requireAuth, (_req, res) => {
    const keys = [
      "queue.recovery_tools",
      "queue.reopen_completed",
      "queue.wait_forecast",
    ];
    return res.json({ ok: true, features: getProvisionedFeatureMap(db, keys) });
  });

  app.get("/api/super-admin/auth/me", requireSuperAdminApi, (req, res) => {
    const u = getSessionUser(req);
    res.json({ ok: true, user: u });
  });

  app.get("/api/internal/auth/me", requireSuperAdminApi, (req, res) => {
    const u = getSessionUser(req);
    res.json({ ok: true, user: u });
  });

  // Legacy /api/auth/me kept (uses getSessionUser routing by URL)
  app.get("/api/auth/me", requireAuth, (req, res) => {
    const u = getSessionUser(req);
    const perms = getUserPerms(getRoleId(u));
    res.json({ ok: true, user: u, permissions: perms });
  });

  // Logout (separated)
  app.post("/api/staff/auth/logout", (req, res) => {
    try { clearSessionUser(req, "staff"); } catch {}
    res.json({ ok: true });
  });

  app.post("/api/admin/auth/logout", (req, res) => {
    try { clearSessionUser(req, "admin"); } catch {}
    try { clearSessionUser(req, "staff"); } catch {}
    res.json({ ok: true });
  });

  app.post("/api/super-admin/auth/logout", (req, res) => {
    try { clearSessionUser(req, "admin"); } catch {}
    try { clearSessionUser(req, "staff"); } catch {}
    res.json({ ok: true });
  });

  // Legacy logout: destroys everything (kept for older pages)
  app.post("/api/auth/logout", (req, res) => {
    try {
      req.session.destroy(() => res.json({ ok: true }));
    } catch (e) {
      res.status(500).json({ ok: false, error: "Server error" });
    }
  });


  app.get("/api/auth/supervisors", requireAuth, (req, res) => {
    try {
      const rows = db
        .prepare(
          `
        SELECT userId, fullName, roleId
        FROM users
        WHERE isActive=1 AND roleId IN ('SUPERVISOR','ADMIN')
        ORDER BY roleId DESC, fullName ASC
      `
        )
        .all();
      res.json({ ok: true, supervisors: rows });
    } catch (e) {
      console.error("[auth/supervisors]", e);
      res.status(500).json({ ok: false, error: "Server error" });
    }
  });

  /* ===================== END SECURITY ADDON ===================== */

  // --- Realtime (SSE) clients ---
  const sseClients = new Set();

  function sseSend(res, event, data) {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  app.get("/api/admin/stream", requireAuth, (req, res) => {
    // If you already have admin auth middleware, KEEP IT here:
    // adminAuth(req,res,next)

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    // optional: send hello
    sseSend(res, "hello", { ok: true, ts: Date.now() });

    // send initial dashboard snapshot immediately
    try {
      const bd = ensureBusinessDate(db);
      sseSend(res, "overview", computeAdminTodayStats(db, getBranchCode(), bd));
    } catch {}

    sseClients.add(res);

    // keep-alive ping to prevent idle disconnects
    const ping = setInterval(() => {
      try {
        sseSend(res, "ping", { ts: Date.now() });
      } catch {}
    }, 25000);

    req.on("close", () => {
      clearInterval(ping);
      sseClients.delete(res);
    });
  });

  function broadcast(event, payload) {
    for (const res of sseClients) {
      try {
        sseSend(res, event, payload);
      } catch {}
    }
  }

  // expose broadcaster + overview calculator to helpers
  app.set("broadcast", broadcast);
  app.set("computeOverview", () => {
    const bd = ensureBusinessDate(db);
    return computeAdminTodayStats(db, getBranchCode(), bd);
  });

  /* ---------- pages ---------- */

  /* ---------- QR: Dynamic Guest Registration ---------- */
app.set("trust proxy", true); // needed for deployed environments

app.get("/qr/guest", async (req, res) => {
  try {
    const proto =
      (req.headers["x-forwarded-proto"] || req.protocol || "http")
        .split(",")[0]
        .trim();

        const host = String(req.get("host") || ""); // includes port if any
    const hostPort = host.includes(":") ? host.split(":")[1] : "";
    const portStr = hostPort || String(port || 3000);

    const lan = getLanIPv4();
    const baseHost = lan ? `${lan}:${portStr}` : host;

    const guestUrl = `${proto}://${baseHost}/guest`;


    const png = await QRCode.toBuffer(guestUrl, {
      margin: 1,
      scale: 8,
    });

    res.setHeader("Content-Type", "image/png");
    res.send(png);
  } catch (err) {
    console.error("[QR]", err);
    res.status(500).send("QR generation failed");
  }
});

app.get("/qr/wifi", async (req, res) => {
  try {
    // Wi‑Fi QR payload uses app_settings (saved from Admin → QR Setup)
    const secRaw = String(getAppSetting("wifi_security") || "WPA").trim();
    const sec = ["WPA", "WEP", "nopass"].includes(secRaw) ? secRaw : "WPA";

    const ssidRaw = String(getAppSetting("wifi_ssid") || "").trim();
    const passRaw = String(getAppSetting("wifi_password") || "");
    const hiddenRaw = String(getAppSetting("wifi_hidden") || "false").trim().toLowerCase();
    const hidden = hiddenRaw === "true" ? "true" : "false";

    // Basic fallback so preview still works even if SSID not set
    const ssid = ssidRaw || "YOUR_WIFI_SSID";
    const pass = passRaw || "";

    const esc = (v) =>
      String(v || "")
        .replace(/\\/g, "\\\\")
        .replace(/;/g, "\\;")
        .replace(/,/g, "\\,")
        .replace(/:/g, "\\:")
        .replace(/"/g, '\\"');

    const S = esc(ssid);
    const P = esc(pass);

    const payload =
      sec === "nopass"
        ? `WIFI:T:nopass;S:${S};H:${hidden};;`
        : `WIFI:T:${sec};S:${S};P:${P};H:${hidden};;`;

    const png = await QRCode.toBuffer(payload, { margin: 1, scale: 8 });

    res.setHeader("Content-Type", "image/png");
    res.send(png);
  } catch (err) {
    console.error("[QR WIFI]", err);
    res.status(500).send("QR generation failed");
  }
});

  app.get("/display", (req, res) => {
  try {
    const orientation = String(getAppSetting("display.orientation") || "landscape");
    if (orientation === "portrait") {
      return res.redirect(302, "/display-portrait.html");
    }
    return res.redirect(302, "/display-landscape.html");
  } catch {
    return res.redirect(302, "/display-landscape.html");
  }
});


  // Serve the landscape display entry HTML
  app.get("/display-landscape.html", (_req, res) =>
    res.sendFile(path.join(__dirname, "static", "display-landscape.html"))
  );
  
  // Serve the portrait display entry HTML
  app.get("/display-portrait.html", (_req, res) =>
    res.sendFile(path.join(__dirname, "static", "display-portrait.html"))
  );
app.get("/staff", requireStaffPage, (_, res) =>
  res.sendFile(path.join(__dirname, "static", "staff.html"))
);

/* ---------- Admin: QR (PNG for preview / print / download) ---------- */
app.get("/api/admin/qrcode.png", requireAuth, (req, res) => {
  try {
    // Reuse the same QR logic used by /qr/guest
    // Internally redirect so we keep ONE source of truth
    req.url = "/qr/guest";
    app.handle(req, res);
  } catch (e) {
    console.error("[admin/qrcode]", e);
    res.status(500).send("QR generation failed");
  }
});

/* ---------- Admin: Wi‑Fi QR (PNG) ---------- */
app.get("/api/admin/wifi-qrcode.png", requireAuth, (req, res) => {
  try {
    // Internally redirect so we keep ONE source of truth
    req.url = "/qr/wifi";
    app.handle(req, res);
  } catch (e) {
    console.error("[admin/wifi-qrcode]", e);
    res.status(500).send("QR generation failed");
  }
});


  app.get("/guest", (_, res) => res.sendFile(path.join(__dirname, "static", "guest.html")));
 
  // ✅ Admin page requires login (so permission-gated actions like Media Folder work)
   app.get("/admin", requireAdminPage, (_, res) =>
  res.sendFile(path.join(__dirname, "static", "admin.html"))
);

app.get("/admin-login", (_, res) =>
  res.sendFile(path.join(__dirname, "static", "admin-login.html"))
);

app.get("/super-admin-login", (_req, res) =>
  res.sendFile(path.join(__dirname, "static", "super-admin-login.html"))
);

app.get("/super-admin-recover", requireLoopbackOnly, (_req, res) =>
  res.sendFile(path.join(__dirname, "static", "super-admin-recover.html"))
);

app.get("/provider-setup", (_req, res) =>
  res.sendFile(path.join(__dirname, "static", "provider-setup.html"))
);

app.get("/super-admin", requireSuperAdminPage, (_req, res) =>
  res.sendFile(path.join(__dirname, "static", "super-admin.html"))
);
app.get("/internal-tools", requireSuperAdminPage, (_req, res) =>
  res.sendFile(path.join(__dirname, "static", "internal-tools.html"))
);


  app.get("/staff-login", (_, res) =>
  res.sendFile(path.join(__dirname, "static", "staff-login.html"))
);


  /* ---------- GUEST: Ticket details (for ticket.html) ---------- */
  // Used by /static/ticket.html to display queue info (offline-safe, no realtime stats)
  app.get("/api/guest/ticket", (req, res) => {
    try {
      const id = String(req.query.id || "").trim();
      if (!id) return res.status(400).json({ ok: false, error: "id required" });

      const row = db
        .prepare(
          `
        SELECT id, branchCode, businessDate, groupCode, queueNum, priorityType, name, pax, status
        FROM queue_items
        WHERE id = ?
        LIMIT 1
      `
        )
        .get(id);

      if (!row) return res.status(404).json({ ok: false, error: "not found" });

      const isPriority = String(row.priorityType || "NONE").toUpperCase() !== "NONE";
      const code = `${isPriority ? "P" : ""}${row.groupCode}-${String(row.queueNum).padStart(2, "0")}`;

      let branchName = row.branchCode;
      try {
        const cfg = getBranchConfigSafe();
        if (cfg && cfg.branchName) branchName = String(cfg.branchName).trim() || branchName;
      } catch {}

      return res.json({
        ok: true,
        ticket: {
          id: row.id,
          code,
          name: row.name || "Guest",
          pax: row.pax || 1,
          group: row.groupCode,
          priorityType: String(row.priorityType || "NONE"),
          branchCode: row.branchCode,
          branchName,
          businessDate: row.businessDate,
          status: row.status,
        },
      });
    } catch (e) {
      console.error("[api/guest/ticket]", e);
      return res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  function buildGuestTicketStatus(ticketId) {
    const id = String(ticketId || "").trim();
    if (!id) return null;

    const row = db.prepare(
      `
        SELECT id, branchCode, businessDate, groupCode, queueNum, priorityType, name, pax, status,
               createdAtLocal, calledAt, seatedAt, skippedAt
        FROM queue_items
        WHERE id = ?
        LIMIT 1
      `
    ).get(id);
    if (!row) return null;

    const branchCode = String(row.branchCode || "").trim();
    const businessDate = String(row.businessDate || "").trim();
    const baseGroup = String(row.groupCode || "").trim().toUpperCase();
    const priorityType = String(row.priorityType || "NONE").trim().toUpperCase();
    const isPriority = priorityType && priorityType !== "NONE";
    const displayGroup = isPriority ? `P${baseGroup}` : baseGroup;
    const codeFor = (ticketRow) => {
      const ticketPriority = String(ticketRow?.priorityType || "NONE").trim().toUpperCase();
      const ticketIsPriority = ticketPriority && ticketPriority !== "NONE";
      const prefix = ticketIsPriority ? `P${String(ticketRow?.groupCode || "").trim().toUpperCase()}` : String(ticketRow?.groupCode || "").trim().toUpperCase();
      return `${prefix}-${String(Number(ticketRow?.queueNum || 0)).padStart(2, "0")}`;
    };

    const currentCalled = db.prepare(
      `
        SELECT id, groupCode, queueNum, priorityType, name, status
        FROM queue_items
        WHERE branchCode = ?
          AND businessDate = ?
          AND groupCode = ?
          AND status = 'CALLED'
        ORDER BY
          CASE WHEN (priorityType IS NOT NULL AND priorityType!='NONE') THEN 0 ELSE 1 END,
          queueNum ASC
        LIMIT 1
      `
    ).get(branchCode, businessDate, baseGroup);

    const waitingRows = db.prepare(
      `
        SELECT id, groupCode, queueNum, priorityType, name, status
        FROM queue_items
        WHERE branchCode = ?
          AND businessDate = ?
          AND groupCode = ?
          AND status = 'WAITING'
        ORDER BY
          CASE WHEN (priorityType IS NOT NULL AND priorityType!='NONE') THEN 0 ELSE 1 END,
          queueNum ASC
      `
    ).all(branchCode, businessDate, baseGroup);

    const waitingIndex = waitingRows.findIndex((item) => String(item.id) === id);
    const waitingAhead = waitingIndex >= 0 ? waitingIndex : null;
    const positionInGroup = waitingIndex >= 0 ? (waitingIndex + 1) : null;
    const nextThree = waitingRows.slice(0, 3).map((item) => ({
      id: String(item.id || ""),
      code: codeFor(item),
      name: String(item.name || ""),
    }));

    return {
      ok: true,
      ticketId: String(row.id),
      status: String(row.status || "").toUpperCase(),
      branchCode,
      branchName: getBranchName(),
      businessDate,
      groupCode: baseGroup,
      displayGroup,
      isPriority: !!isPriority,
      code: codeFor(row),
      nowServing: currentCalled ? {
        id: String(currentCalled.id || ""),
        code: codeFor(currentCalled),
        name: String(currentCalled.name || ""),
      } : null,
      queue: {
        positionInGroup,
        aheadCount: waitingAhead,
        waitingCount: waitingRows.length,
        almostThere: positionInGroup !== null && positionInGroup <= 3,
        nextThree,
      },
    };
  }

  app.get("/api/guest/ticket-status", (req, res) => {
    try {
      const id = String(req.query.id || "").trim();
      if (!id) return res.status(400).json({ ok: false, error: "id required" });
      const payload = buildGuestTicketStatus(id);
      if (!payload) return res.status(404).json({ ok: false, error: "not found" });
      return res.json(payload);
    } catch (e) {
      console.error("[api/guest/ticket-status]", e);
      return res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- admin/business date ---------- */

  app.get("/api/public/business-date", (_, res) => {
    try {
      const cur = ensureBusinessDate(db);
      const cfg = getBranchConfigSafe();
      const st = refreshActivationState(db);
      const status = String(st.status || ACTIVATION_STATUS_UNACTIVATED).toUpperCase();
      const visibleCode = getVisibleBranchCode();
      res.json({
        ok: true,
        activationStatus: status,
        branchCode: visibleCode,
        branchName: visibleCode ? String(cfg.branchName || "").trim() : "",
        timezone: String(cfg.timezone || "Asia/Manila"),
        currentBusinessDate: cur,
        todayManila: getTodayManila(),
      });
    } catch (e) {
      console.error("[public/business-date]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.get("/api/provider/install-info", (_req, res) => {
    try {
      const st = refreshActivationState(db);
      const installId = String(st.installId || getDbSetting(db, "install.id") || "").trim();
      const pubKeyLoaded = !!getActivationVerifier(baseDir);
      const status = String(st.status || ACTIVATION_STATUS_UNACTIVATED).toUpperCase();
      const activated = status === ACTIVATION_STATUS_ACTIVATED;
      const visibleCode = getVisibleBranchCode();
      const expiresAt = Number(st.licenseExpiresAt || 0) || null;
      const daysRemaining = expiresAt
        ? Math.floor((expiresAt - Date.now()) / (24 * 60 * 60 * 1000))
        : null;
      return res.json({
        ok: true,
        status,
        installId,
        branchCode: visibleCode,
        branchName: (activated || status === ACTIVATION_STATUS_EXPIRED) && (visibleCode || st.activationBranchCode)
          ? getBranchName()
          : "",
        activatedAt: st.activatedAt || null,
        activatedBy: st.activatedBy || null,
        activationLicenseId: st.activationLicenseId || null,
        licenseIssuedAt: Number(st.licenseIssuedAt || 0) || null,
        licenseExpiresAt: expiresAt,
        daysRemaining,
        activationPublicKeyLoaded: pubKeyLoaded,
      });
    } catch (e) {
      console.error("[provider/install-info]", e);
      return res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.post("/api/provider/activate", rateLimitAuthLogin, express.json(), (req, res) => {
    try {
      const st = refreshActivationState(db);
      const currentStatus = String(st.status || "").toUpperCase();
      if (currentStatus === ACTIVATION_STATUS_ACTIVATED) {
        return res.status(409).json({ ok: false, error: "Installation is already activated. Use renewal token endpoint." });
      }
      if (currentStatus === ACTIVATION_STATUS_EXPIRED) {
        return res.status(409).json({ ok: false, error: "Installation license is expired. Use renewal token endpoint." });
      }

      const token = String(req.body?.token || "").trim();
      if (!token) return res.status(400).json({ ok: false, error: "token is required." });

      const installId = String(st.installId || getDbSetting(db, "install.id") || "").trim();
      const verified = verifyActivationToken(token, { baseDir, expectedInstallId: installId });
      const payload = verified.payload;
      if (isFeatureProvisioned(db, "licensing.token_revocation") && findActivationTokenRevocation(db, verified.tokenHash)) {
        return res.status(409).json({ ok: false, error: "Activation token has been revoked for this installation." });
      }
      if (isFeatureProvisioned(db, "licensing.one_time_tokens") && isActivationTokenConsumed(db, verified.tokenHash)) {
        return res.status(409).json({ ok: false, error: "Activation token has already been used." });
      }

      const now = Date.now();
      const nextBranchCode = String(payload.branchCode || "").trim().toUpperCase();
      const nextBranchName = String(payload.branchName || "").trim() || getBranchName() || `${nextBranchCode} Branch`;

      db.transaction(() => {
        const existing = db.prepare(`SELECT id FROM branch_config WHERE id=1`).get();
        if (!existing) {
          db.prepare(
            `INSERT INTO branch_config(id, branchCode, branchName, timezone, createdAt, updatedAt)
             VALUES(1, ?, ?, 'Asia/Manila', ?, ?)`,
          ).run(nextBranchCode, nextBranchName, now, now);
        } else {
          db.prepare(
            `UPDATE branch_config
             SET branchCode=?, branchName=?, updatedAt=?
             WHERE id=1`,
          ).run(nextBranchCode, nextBranchName, now);
        }

        db.prepare(
          `UPDATE installation_state
           SET status=?, installId=?, activatedAt=?, activatedBy=?, activationLicenseId=?,
               licenseIssuedAt=?, licenseExpiresAt=?, lastRenewedAt=?,
               activationBranchCode=?, activationTokenHash=?, activationPayload=?, updatedAt=?
           WHERE id=1`,
        ).run(
          ACTIVATION_STATUS_ACTIVATED,
          installId,
          now,
          String(payload.issuer || "provider").trim() || "provider",
          String(payload.licenseId || "").trim(),
          Number(payload.issuedAt || 0),
          Number(payload.expiresAt || 0),
          now,
          nextBranchCode,
          verified.tokenHash,
          JSON.stringify(payload),
          now,
        );

        db.prepare(
          `INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`,
        ).run(
          "INSTALL_ACTIVATED",
          JSON.stringify({
            installId,
            branchCode: nextBranchCode,
            branchName: nextBranchName,
            licenseId: payload.licenseId,
            issuer: payload.issuer || "provider",
            tokenHash: verified.tokenHash,
            issuedAt: payload.issuedAt,
            expiresAt: payload.expiresAt,
          }),
          now,
        );
        recordActivationTokenUsage(db, {
          tokenHash: verified.tokenHash,
          installId,
          branchCode: nextBranchCode,
          licenseId: String(payload.licenseId || "").trim(),
          issuer: String(payload.issuer || "provider").trim() || "provider",
          action: "ACTIVATE",
          consumedAt: now,
        });
      })();

      return res.json({
        ok: true,
        status: ACTIVATION_STATUS_ACTIVATED,
        installId,
        branchCode: nextBranchCode,
        branchName: nextBranchName,
        activatedAt: now,
        licenseIssuedAt: Number(payload.issuedAt || 0),
        licenseExpiresAt: Number(payload.expiresAt || 0),
      });
    } catch (e) {
      if (e && typeof e.http === "number") {
        return res.status(e.http).json({ ok: false, error: e.message || "Activation failed." });
      }
      console.error("[provider/activate]", e);
      return res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.post("/api/provider/renew", rateLimitAuthLogin, express.json(), (req, res) => {
    try {
      const st = refreshActivationState(db);
      const currentStatus = String(st.status || "").toUpperCase();
      if (![ACTIVATION_STATUS_ACTIVATED, ACTIVATION_STATUS_EXPIRED].includes(currentStatus)) {
        return res.status(409).json({ ok: false, error: "Installation is not yet activated. Use initial activation first." });
      }

      const token = String(req.body?.token || "").trim();
      if (!token) return res.status(400).json({ ok: false, error: "token is required." });

      const installId = String(st.installId || getDbSetting(db, "install.id") || "").trim();
      const verified = verifyActivationToken(token, { baseDir, expectedInstallId: installId });
      const payload = verified.payload;
      if (isFeatureProvisioned(db, "licensing.token_revocation") && findActivationTokenRevocation(db, verified.tokenHash)) {
        return res.status(409).json({ ok: false, error: "Renewal token has been revoked for this installation." });
      }
      if (isFeatureProvisioned(db, "licensing.one_time_tokens") && isActivationTokenConsumed(db, verified.tokenHash)) {
        return res.status(409).json({ ok: false, error: "Renewal token has already been used." });
      }
      const renewalCode = String(payload.branchCode || "").trim().toUpperCase();
      const currentCode = String(getBranchCode() || "").trim().toUpperCase();
      if (!currentCode || isReservedBranchCode(currentCode)) {
        return res.status(409).json({ ok: false, error: "Current branch is not valid for renewal. Use initial activation." });
      }
      if (renewalCode !== currentCode) {
        return res.status(400).json({
          ok: false,
          error: `Renewal token branchCode mismatch. Expected '${currentCode}', got '${renewalCode}'.`,
        });
      }

      const now = Date.now();
      db.transaction(() => {
        db.prepare(
          `UPDATE installation_state
           SET status=?, installId=?, activatedBy=?, activationLicenseId=?, licenseIssuedAt=?, licenseExpiresAt=?,
               lastRenewedAt=?, activationBranchCode=?, activationTokenHash=?, activationPayload=?, updatedAt=?
           WHERE id=1`,
        ).run(
          ACTIVATION_STATUS_ACTIVATED,
          installId,
          String(payload.issuer || "provider").trim() || "provider",
          String(payload.licenseId || "").trim(),
          Number(payload.issuedAt || 0),
          Number(payload.expiresAt || 0),
          now,
          currentCode,
          verified.tokenHash,
          JSON.stringify(payload),
          now,
        );

        db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
          "INSTALL_RENEWED",
          JSON.stringify({
            installId,
            branchCode: currentCode,
            licenseId: payload.licenseId,
            issuer: payload.issuer || "provider",
            tokenHash: verified.tokenHash,
            issuedAt: payload.issuedAt,
            expiresAt: payload.expiresAt,
            previousStatus: currentStatus,
          }),
          now,
        );
        recordActivationTokenUsage(db, {
          tokenHash: verified.tokenHash,
          installId,
          branchCode: currentCode,
          licenseId: String(payload.licenseId || "").trim(),
          issuer: String(payload.issuer || "provider").trim() || "provider",
          action: "RENEW",
          consumedAt: now,
        });
      })();

      return res.json({
        ok: true,
        status: ACTIVATION_STATUS_ACTIVATED,
        installId,
        branchCode: currentCode,
        branchName: getBranchName(),
        renewedAt: now,
        licenseIssuedAt: Number(payload.issuedAt || 0),
        licenseExpiresAt: Number(payload.expiresAt || 0),
      });
    } catch (e) {
      if (e && typeof e.http === "number") {
        return res.status(e.http).json({ ok: false, error: e.message || "Renewal failed." });
      }
      console.error("[provider/renew]", e);
      return res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.get("/api/admin/business-date", requireAuth, (_, res) => {
    try {
      const cur = ensureBusinessDate(db);
      const cfg = getBranchConfigSafe();
      res.json({
        ok: true,
        branchCode: getBranchCode(),
        branchName: String(cfg.branchName || "").trim(),
        timezone: String(cfg.timezone || "Asia/Manila"),
        currentBusinessDate: cur,
        todayManila: getTodayManila(),
      });
    } catch (e) {
      console.error("[admin/business-date]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  // Manual Close Day (SECURITY ADDON: permission gate)
  app.post("/api/admin/close-day", requirePerm("DAY_CLOSE"), (req, res) => {
    try {
      const now = Date.now();
      const today = getTodayManila();
      const cur = ensureBusinessDate(db);
      const changed = cur !== today;

      if (changed) {
        setState(db, "currentBusinessDate", today);
        setState(db, "lastManualCloseDayAt", now);
      } else {
        setState(db, "lastManualCloseDayAt", now);
      }

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_CLOSE_DAY",
        JSON.stringify({
          actor: actorFromReq(req),
          previousBusinessDate: cur,
          currentBusinessDate: today,
          changed,
        }),
        now
      );

      emitChanged(app, db, "MANUAL_CLOSE_DAY");

      if (changed) {
        return res.json({
          ok: true,
          message: `Business date set to today: ${today}`,
          currentBusinessDate: today,
        });
      }

      return res.json({
        ok: true,
        message: `Close Day marked for ${today}. New day will start automatically at midnight.`,
        currentBusinessDate: today,
      });
    } catch (e) {
      console.error("[admin/close-day]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- Admin: Branch config ---------- */

  app.get("/api/public/branch", (_, res) => {
    try {
      const st = refreshActivationState(db);
      const status = String(st.status || ACTIVATION_STATUS_UNACTIVATED).toUpperCase();
      const row = getBranchConfigSafe();
      const visibleCode = getVisibleBranchCode();
      if (!visibleCode) {
        return res.json({
          ok: true,
          activationStatus: status,
          branch: { ...row, branchCode: "", branchName: "" },
        });
      }
      return res.json({ ok: true, activationStatus: status, branch: row || null });
    } catch (e) {
      console.error("[public/branch:get]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.get("/api/admin/branch", requireAuth, (_, res) => {
    try {
      const row = getBranchConfigSafe();
      res.json({ ok: true, branch: row || null });
    } catch (e) {
      console.error("[admin/branch:get]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.post("/api/admin/branch", requirePerm("SETTINGS_MANAGE"), (req, res) => {
    try {
      const branchName = String(req.body.branchName || "").trim();
      if (!branchName) return res.status(400).json({ ok: false, error: "branchName is required." });

      const cfg = getBranchConfigSafe();
      const currentCode = (String(cfg.branchCode || branchCode).trim() || branchCode).toUpperCase();

      const requestedCode = String(req.body.branchCode || "").trim().toUpperCase();
      const wantsCodeChange = requestedCode && requestedCode !== currentCode;
      if (requestedCode && isReservedBranchCode(requestedCode)) {
        return res.status(400).json({
          ok: false,
          error: `Branch Code '${requestedCode}' is reserved and not allowed.`,
        });
      }

      // NOTE: you had isAdminRequest(req) referenced before but not defined in your paste.
      // Keeping behavior: if you need branchCode change gate, implement isAdminRequest elsewhere.
      // For now: preserve existing behavior but avoid crashing.
      function isAdminRequestSafe() {
        const u = getSessionUser(req);
        return u && getRoleId(u) === "ADMIN";
      }

      if (wantsCodeChange) {
        const confirmLoss = req.body.confirmLoss === true || String(req.body.confirmLoss || "").toLowerCase() === "true";
        if (!isSuperAdmin(getSessionUser(req))) {
          return res.status(403).json({
            ok: false,
            error:
              "Branch Code change is SUPER_ADMIN-only. (This can orphan existing tickets because ticket records are keyed by branchCode.)",
          });
        }
        if (!confirmLoss) {
          return res.status(400).json({
            ok: false,
            error:
              "Branch Code change requires confirmLoss=true. WARNING: existing tickets may not appear after changing branchCode.",
          });
        }
      }

      const nextCode = wantsCodeChange ? requestedCode : currentCode;
      const timezone = String(req.body.timezone || cfg.timezone || "Asia/Manila").trim() || "Asia/Manila";

      const now = Date.now();
      const existing = db.prepare(`SELECT id FROM branch_config WHERE id=1`).get();
      if (!existing) {
        db.prepare(
          `INSERT INTO branch_config(id, branchCode, branchName, timezone, createdAt, updatedAt)
         VALUES(1, ?, ?, ?, ?, ?)`
        ).run(nextCode, branchName, timezone, now, now);
      } else {
        const r = db
          .prepare(`UPDATE branch_config SET branchCode=?, branchName=?, timezone=?, updatedAt=? WHERE id=1`)
          .run(nextCode, branchName, timezone, now);

        if (!r || r.changes === 0) {
          return res.status(500).json({
            ok: false,
            error: "Branch config update failed (0 rows changed). Database row id=1 may be missing/corrupted.",
          });
        }

      }

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_BRANCH_UPDATE",
        JSON.stringify({
          actor: actorFromReq(req),
          prevBranchCode: currentCode,
          branchCode: nextCode,
          branchName,
          timezone,
          codeChanged: wantsCodeChange,
        }),
        now
      );

      emitChanged(app, db, "ADMIN_BRANCH_UPDATE", { branchCode: nextCode });

      res.json({ ok: true, branchCode: nextCode, branchName, timezone });
    } catch (e) {
      console.error("[admin/branch:post]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

    // ---- app_settings helpers (used by media source folder) ----
function getAppSetting(key) {
  try {
    const row = db.prepare(`SELECT value FROM app_settings WHERE key=? LIMIT 1`).get(String(key));
    return row ? String(row.value || "") : "";
  } catch {
    return "";
  }
}

const DISPLAY_PAIR_CODES_KEY = "display.pairCodes";
const DISPLAY_PAIRED_DEVICES_KEY = "display.pairedDevices";
const DISPLAY_LAST_PAIR_CODE_KEY = "display.lastPairCode";

function hashDisplayToken(token) {
  return createHash("sha256").update(String(token || "")).digest("hex");
}

function safeJsonArray(raw) {
  try {
    const v = JSON.parse(String(raw || "[]"));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function getDisplayPairCodes() {
  return safeJsonArray(getAppSetting(DISPLAY_PAIR_CODES_KEY))
    .filter((x) => x && typeof x === "object")
    .filter((x) => !x.usedAt);
}

function saveDisplayPairCodes(list) {
  const clean = (Array.isArray(list) ? list : [])
    .filter((x) => x && typeof x === "object")
    .filter((x) => !x.usedAt)
    .slice(-100);
  setAppSetting(DISPLAY_PAIR_CODES_KEY, JSON.stringify(clean));
}

function getPairedDisplayDevices() {
  return safeJsonArray(getAppSetting(DISPLAY_PAIRED_DEVICES_KEY))
    .filter((x) => x && typeof x === "object")
    .slice(-300);
}

function savePairedDisplayDevices(list) {
  const clean = (Array.isArray(list) ? list : [])
    .filter((x) => x && typeof x === "object")
    .slice(-300);
  setAppSetting(DISPLAY_PAIRED_DEVICES_KEY, JSON.stringify(clean));
}

function getReqIp(req) {
  return String(
    req.headers["x-forwarded-for"] ||
      req.socket?.remoteAddress ||
      req.ip ||
      "",
  )
    .split(",")[0]
    .trim();
}

function getCookieValue(req, name) {
  const raw = String(req.headers.cookie || "");
  if (!raw) return "";
  const key = String(name || "").trim();
  if (!key) return "";
  const parts = raw.split(";");
  for (const p of parts) {
    const i = p.indexOf("=");
    if (i <= 0) continue;
    const k = String(p.slice(0, i)).trim();
    if (k !== key) continue;
    const v = String(p.slice(i + 1)).trim();
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  }
  return "";
}

function isLoopbackIp(value) {
  const ip = String(value || "").trim().toLowerCase();
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function requireLoopbackOnly(req, res, next) {
  const ip = getReqIp(req);
  if (isLoopbackIp(ip)) return next();
  return res.status(403).send("Localhost only");
}

function setDisplayAuthCookie(res, token) {
  const v = encodeURIComponent(String(token || "").trim());
  if (!v) return;
  res.append(
    "Set-Cookie",
    `qsys_display_token=${v}; Max-Age=31536000; Path=/; HttpOnly; SameSite=Lax`,
  );
}

function extractDisplayToken(req) {
  return (
    String(req.headers["x-display-token"] || "").trim() ||
    String(req.query.token || "").trim() ||
    String(getCookieValue(req, "qsys_display_token") || "").trim()
  );
}

function touchDisplayDevice(deviceId, patch) {
  try {
    if (!deviceId) return;
    const now = Date.now();
    const list = getPairedDisplayDevices();
    const idx = list.findIndex((d) => String(d.id || "") === String(deviceId));
    if (idx < 0) return;
    const prev = list[idx] || {};
    const prevSeen = Number(prev.lastSeenAt || 0);
    if (now - prevSeen < 60 * 1000) return;
    list[idx] = { ...prev, ...patch, lastSeenAt: now };
    savePairedDisplayDevices(list);
  } catch {}
}

function requireDisplayAuth(req, res, next) {
  // Local display access no longer requires pairing or device tokens.
  return next();
}

app.get("/api/display/settings", requireDisplayAuth, (req, res) => {
  try {
    const showVideo = String(getAppSetting("display.showVideo") || "false");
    const orientation = String(getAppSetting("display.orientation") || "landscape");

    res.json({
      ok: true,
      settings: {
        "display.showVideo": showVideo,
        "display.orientation": orientation,
      },
    });
  } catch (e) {
    console.error("[display/settings]", e);
    res.status(500).json({ ok: false });
  }
});

function setAppSetting(key, value) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO app_settings(key, value, updatedAt)
     VALUES(?,?,?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updatedAt=excluded.updatedAt`
  ).run(String(key), String(value || ""), now);
}

app.post("/api/admin/display/pair-code", requirePerm("SETTINGS_MANAGE"), express.json(), (req, res) => {
  try {
    const now = Date.now();
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const list = [{
      code,
      createdAt: now,
      createdBy: actorFromReq(req),
    }];
    saveDisplayPairCodes(list);
    setAppSetting(
      DISPLAY_LAST_PAIR_CODE_KEY,
      JSON.stringify({ code, createdAt: now }),
    );

    return res.json({ ok: true, code, createdAt: now });
  } catch (e) {
    console.error("[admin/display/pair-code]", e);
    return res.status(500).json({ ok: false, error: "Failed to create pair code" });
  }
});

app.post("/api/display/pair/complete", rateLimitDisplayPair, express.json(), (req, res) => {
  try {
    const code = String(req.body?.code || "").trim();
    const label = String(req.body?.label || "").trim().slice(0, 80);
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ ok: false, error: "Invalid pairing code" });
    }

    const now = Date.now();
    const codes = getDisplayPairCodes();
    const idx = codes.findIndex((c) => String(c.code || "") === code);
    if (idx < 0) {
      return res.status(400).json({ ok: false, error: "Pairing code invalid" });
    }
    codes.splice(idx, 1);
    saveDisplayPairCodes(codes);
    const nextCode = codes.length ? codes[codes.length - 1] : null;
    setAppSetting(
      DISPLAY_LAST_PAIR_CODE_KEY,
      nextCode ? JSON.stringify({ code: String(nextCode.code || ""), createdAt: Number(nextCode.createdAt || Date.now()) }) : "",
    );

    const token = randomBytes(32).toString("hex");
    const tokenHash = hashDisplayToken(token);
    const deviceId = randomUUID();
    const branchCode = String(getBranchCode() || "").trim();
    const branchName = String(getBranchName() || "").trim();

    const devices = getPairedDisplayDevices();
    devices.push({
      id: deviceId,
      label:
        label ||
        `Display ${new Date(now).toISOString().slice(0, 19).replace("T", " ")}`,
      tokenHash,
      createdAt: now,
      lastSeenAt: now,
      lastIp: getReqIp(req),
      branchCode,
      branchName,
    });
    savePairedDisplayDevices(devices);
    setDisplayAuthCookie(res, token);

    return res.json({
      ok: true,
      token,
      deviceId,
      branchCode,
      branchName,
    });
  } catch (e) {
    console.error("[display/pair/complete]", e);
    return res.status(500).json({ ok: false, error: "Display pairing failed" });
  }
});

app.get("/api/admin/display/devices", requirePerm("SETTINGS_MANAGE"), (_req, res) => {
  try {
    const devices = getPairedDisplayDevices().map((d) => ({
      id: String(d.id || ""),
      label: String(d.label || ""),
      createdAt: Number(d.createdAt || 0),
      lastSeenAt: Number(d.lastSeenAt || 0),
      lastIp: String(d.lastIp || ""),
      branchCode: String(d.branchCode || ""),
      branchName: String(d.branchName || ""),
      revokedAt: Number(d.revokedAt || 0) || 0,
    }));

    const lastPairRaw = String(getAppSetting(DISPLAY_LAST_PAIR_CODE_KEY) || "").trim();
    let lastPairCode = null;
    try {
      const tmp = JSON.parse(lastPairRaw || "{}");
      if (tmp && String(tmp.code || "").trim()) {
        lastPairCode = {
          code: String(tmp.code || ""),
          createdAt: Number(tmp.createdAt || 0),
        };
      }
    } catch {}

    return res.json({ ok: true, devices, lastPairCode });
  } catch (e) {
    console.error("[admin/display/devices]", e);
    return res.status(500).json({ ok: false, error: "Failed to load display devices" });
  }
});

app.post(
  "/api/admin/display/devices/revoke",
  requirePerm("SETTINGS_MANAGE"),
  express.json(),
  (req, res) => {
    try {
      const deviceId = String(req.body?.deviceId || "").trim();
      if (!deviceId) return res.status(400).json({ ok: false, error: "deviceId is required" });

      const now = Date.now();
      const devices = getPairedDisplayDevices();
      const idx = devices.findIndex((d) => String(d.id || "") === deviceId);
      if (idx < 0) return res.status(404).json({ ok: false, error: "Device not found" });

      devices[idx] = { ...devices[idx], revokedAt: now };
      savePairedDisplayDevices(devices);
      return res.json({ ok: true });
    } catch (e) {
      console.error("[admin/display/devices/revoke]", e);
      return res.status(500).json({ ok: false, error: "Failed to revoke display device" });
    }
  },
);

app.post("/api/admin/display/devices/revoke-all", requireSuperAdminApi, (_req, res) => {
  try {
    const now = Date.now();
    const devices = getPairedDisplayDevices().map((d) => ({ ...d, revokedAt: now }));
    savePairedDisplayDevices(devices);
    saveDisplayPairCodes([]);
    setAppSetting(DISPLAY_LAST_PAIR_CODE_KEY, "");
    return res.json({ ok: true, revoked: devices.length });
  } catch (e) {
    console.error("[admin/display/devices/revoke-all]", e);
    return res.status(500).json({ ok: false, error: "Failed to revoke display devices" });
  }
});

  /* ---------- Admin: Settings (key/value) ---------- */

  app.get("/api/admin/settings", requirePerm("SETTINGS_MANAGE"), (_, res) => {
    try {
      const rows = db.prepare(`SELECT key, value, updatedAt FROM app_settings`).all();
      const map = {};
      rows.forEach((r) => (map[r.key] = r.value));
      res.json({ ok: true, settings: map });
    } catch (e) {
      console.error("[admin/settings:get]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.get("/api/super-admin/features", requireSuperAdminApi, (_req, res) => {
    try {
      const features = SUPER_ADMIN_FEATURE_CATALOG.map((item) => ({
        ...item,
        enabled: isFeatureProvisioned(db, item.key),
      }));
      res.json({ ok: true, features });
    } catch (e) {
      console.error("[super-admin/features:get]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.post("/api/super-admin/features", requireSuperAdminApi, express.json(), (req, res) => {
    try {
      const featureMap = req.body?.features;
      if (!featureMap || typeof featureMap !== "object") {
        return res.status(400).json({ ok: false, error: "features object is required." });
      }

      const allowed = new Set(SUPER_ADMIN_FEATURE_CATALOG.map((item) => item.key));
      const now = Date.now();
      const changes = [];
      db.transaction(() => {
        for (const [key, raw] of Object.entries(featureMap)) {
          if (!allowed.has(key)) continue;
          const enabled = !!raw;
          setFeatureProvisioned(db, key, enabled);
          changes.push({ key, enabled });
        }

        db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
          "SUPER_ADMIN_FEATURES_UPDATE",
          JSON.stringify({ actor: actorFromReq(req), changes }),
          now
        );
      })();

      const features = SUPER_ADMIN_FEATURE_CATALOG.map((item) => ({
        ...item,
        enabled: isFeatureProvisioned(db, item.key),
      }));
      res.json({ ok: true, features });
    } catch (e) {
      console.error("[super-admin/features:post]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

/* ---------- Admin: Media Source Folder ---------- */
// Uses Electron native folder picker (preferred).
// If Electron isn't available (running as plain node), it will return an error.

app.post("/api/admin/media/source/select", requirePerm("SETTINGS_MANAGE"), async (req, res) => {
  try {
    let dialog, BrowserWindow;

    try {
      const electron = require("electron");
      dialog = electron.dialog;
      BrowserWindow = electron.BrowserWindow;
    } catch {
      return res.status(400).json({
        ok: false,
        error: "Folder picker requires Electron (this server is not running in Electron context).",
      });
    }

    if (!dialog) {
      return res.status(400).json({ ok: false, error: "Electron dialog is not available." });
    }

    // Replace your current `const win = ...` block with this:
const win = (() => {
  try {
    const wins = (BrowserWindow && BrowserWindow.getAllWindows) ? BrowserWindow.getAllWindows() : [];
    // Prefer the Admin window as parent (so dialog doesn't fight the Display window)
    const adminWin = wins.find(w => {
      try {
        const url = w.webContents && w.webContents.getURL ? w.webContents.getURL() : "";
        return String(url).includes("/admin") || String(url).includes("admin.html");
      } catch { return false; }
    });
    if (adminWin) return adminWin;

    // Fallbacks
    return (BrowserWindow.getFocusedWindow && BrowserWindow.getFocusedWindow()) || wins[0] || null;
  } catch {
    return null;
  }
})();


    // IMPORTANT: don't parent the dialog to the kiosk window,
    // otherwise Windows will focus/minimize/overlay the display.
    const result = await dialog.showOpenDialog({
      title: "Select Media Folder (Videos)",
      properties: ["openDirectory"],
    });


    if (result.canceled) return res.json({ ok: true, canceled: true });

    const folder = String(result.filePaths?.[0] || "").trim();
    if (!folder) return res.status(400).json({ ok: false, error: "No folder selected." });

    // Basic sanity check
    try {
      const st = fs.statSync(folder);
      if (!st.isDirectory()) return res.status(400).json({ ok: false, error: "Selected path is not a folder." });
    } catch {
      return res.status(400).json({ ok: false, error: "Selected folder is not accessible." });
    }

    setAppSetting("media.sourceDir", folder);
    db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
      "ADMIN_MEDIA_SOURCE_UPDATE",
      JSON.stringify({ actor: actorFromReq(req), folder }),
      Date.now()
    );
    emitChanged(app, db, "ADMIN_MEDIA_SOURCE_UPDATE", { folder });

    return res.json({ ok: true, folder });
  } catch (e) {
    console.error("[admin/media/source/select]", e);
    return res.status(500).json({ ok: false, error: "Server error." });
  }
});

app.post("/api/admin/media/source/clear", requirePerm("SETTINGS_MANAGE"), (req, res) => {
  try {
    const now = Date.now();
    setAppSetting("media.sourceDir", "");
    db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
      "ADMIN_MEDIA_SOURCE_UPDATE",
      JSON.stringify({ actor: actorFromReq(req), folder: "" }),
      now
    );
    emitChanged(app, db, "ADMIN_MEDIA_SOURCE_UPDATE", { folder: "" });
    return res.json({ ok: true });
  } catch (e) {
    console.error("[admin/media/source/clear]", e);
    return res.status(500).json({ ok: false, error: "Server error." });
  }
});


/* ---------- Admin: Google Drive Service Account File ---------- */
app.post("/api/admin/gdrive/service-account/select", requireSuperAdminApi, async (req, res) => {
  try {
    let dialog;
    try {
      const electron = require("electron");
      dialog = electron.dialog;
    } catch {
      return res.status(400).json({
        ok: false,
        error: "File picker requires Electron (this server is not running in Electron context).",
      });
    }

    if (!dialog) return res.status(400).json({ ok: false, error: "Electron dialog is not available." });

    const result = await dialog.showOpenDialog({
      title: "Select Google Service Account JSON",
      properties: ["openFile"],
      filters: [{ name: "JSON Files", extensions: ["json"] }],
    });

    if (result.canceled) return res.json({ ok: true, canceled: true });

    const filePath = String(result.filePaths?.[0] || "").trim();
    if (!filePath) return res.status(400).json({ ok: false, error: "No file selected." });
    if (!fs.existsSync(filePath)) return res.status(400).json({ ok: false, error: "Selected file does not exist." });

    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      return res.status(400).json({ ok: false, error: "Invalid JSON file." });
    }
    const clientEmail = String(parsed?.client_email || "").trim();
    const privateKey = String(parsed?.private_key || "").trim();
    if (!clientEmail || !privateKey) {
      return res.status(400).json({ ok: false, error: "JSON file is missing client_email/private_key." });
    }

    setAppSetting("gdrive.serviceAccountFile", filePath);
    db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
      "ADMIN_GDRIVE_SERVICE_ACCOUNT_FILE_SET",
      JSON.stringify({ actor: actorFromReq(req), filePath }),
      Date.now()
    );
    emitChanged(app, db, "ADMIN_GDRIVE_SERVICE_ACCOUNT_FILE_SET", { filePath });

    return res.json({ ok: true, filePath, clientEmail });
  } catch (e) {
    console.error("[admin/gdrive/service-account/select]", e);
    return res.status(500).json({ ok: false, error: "Server error." });
  }
});

app.post("/api/admin/gdrive/service-account/clear", requireSuperAdminApi, (req, res) => {
  try {
    setAppSetting("gdrive.serviceAccountFile", "");
    db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
      "ADMIN_GDRIVE_SERVICE_ACCOUNT_FILE_SET",
      JSON.stringify({ actor: actorFromReq(req), filePath: "" }),
      Date.now()
    );
    emitChanged(app, db, "ADMIN_GDRIVE_SERVICE_ACCOUNT_FILE_SET", { filePath: "" });
    return res.json({ ok: true });
  } catch (e) {
    console.error("[admin/gdrive/service-account/clear]", e);
    return res.status(500).json({ ok: false, error: "Server error." });
  }
});

app.post("/api/admin/gdrive/oauth/start", requireSuperAdminApi, (req, res) => {
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const cfg = resolveDriveConfig(body);
    if (!cfg.oauthClientId || !cfg.oauthClientSecret) {
      return res.status(400).json({ ok: false, error: "OAuth client ID/secret are required." });
    }

    // Persist OAuth config so callback can complete without relying on request-scoped data.
    // Normalize to our callback route to avoid root (/) redirects.
    const redirectUri = /\/api\/admin\/gdrive\/oauth\/callback$/i.test(String(cfg.oauthRedirectUri || ""))
      ? cfg.oauthRedirectUri
      : getDefaultOAuthRedirectUri();
    setAppSetting("gdrive.authMode", "oauth");
    setAppSetting("gdrive.oauthClientId", cfg.oauthClientId);
    setAppSetting("gdrive.oauthClientSecret", cfg.oauthClientSecret);
    setAppSetting("gdrive.oauthRedirectUri", redirectUri);

    const state = `${Date.now()}_${randomUUID()}`;
    setAppSetting("gdrive.oauthState", state);

    const authUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?" +
      new URLSearchParams({
        client_id: cfg.oauthClientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "https://www.googleapis.com/auth/drive",
        access_type: "offline",
        prompt: "consent",
        state,
      }).toString();

    return res.json({
      ok: true,
      authUrl,
      redirectUri,
    });
  } catch (e) {
    console.error("[admin/gdrive/oauth/start]", e);
    return res.status(500).json({ ok: false, error: "Failed to start OAuth flow." });
  }
});

app.post("/api/admin/gdrive/oauth-client/select", requireSuperAdminApi, async (req, res) => {
  try {
    let dialog;
    try {
      const electron = require("electron");
      dialog = electron.dialog;
    } catch {
      return res.status(400).json({
        ok: false,
        error: "File picker requires Electron (this server is not running in Electron context).",
      });
    }
    if (!dialog) return res.status(400).json({ ok: false, error: "Electron dialog is not available." });

    const result = await dialog.showOpenDialog({
      title: "Select Google OAuth Client JSON",
      properties: ["openFile"],
      filters: [{ name: "JSON Files", extensions: ["json"] }],
    });
    if (result.canceled) return res.json({ ok: true, canceled: true });

    const filePath = String(result.filePaths?.[0] || "").trim();
    if (!filePath) return res.status(400).json({ ok: false, error: "No file selected." });
    if (!fs.existsSync(filePath)) return res.status(400).json({ ok: false, error: "Selected file does not exist." });

    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      return res.status(400).json({ ok: false, error: "Invalid JSON file." });
    }

    const oauthObj = (parsed && (parsed.installed || parsed.web)) || null;
    const clientId = String(oauthObj?.client_id || "").trim();
    const clientSecret = String(oauthObj?.client_secret || "").trim();
    const redirects = Array.isArray(oauthObj?.redirect_uris)
      ? oauthObj.redirect_uris.map((x) => String(x || "").trim()).filter(Boolean)
      : [];
    const preferredRedirect =
      redirects.find((u) => /\/api\/admin\/gdrive\/oauth\/callback$/i.test(u)) ||
      getDefaultOAuthRedirectUri();

    if (!clientId || !clientSecret) {
      return res.status(400).json({ ok: false, error: "JSON does not contain OAuth client_id/client_secret." });
    }

    setAppSetting("gdrive.oauthClientId", clientId);
    setAppSetting("gdrive.oauthClientSecret", clientSecret);
    setAppSetting("gdrive.oauthRedirectUri", preferredRedirect);
    setAppSetting("gdrive.oauthClientFile", filePath);

    db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
      "ADMIN_GDRIVE_OAUTH_CLIENT_SET",
      JSON.stringify({ actor: actorFromReq(req), filePath }),
      Date.now()
    );

    return res.json({
      ok: true,
      filePath,
      clientId,
      clientSecret,
      redirectUri: preferredRedirect || "",
    });
  } catch (e) {
    console.error("[admin/gdrive/oauth-client/select]", e);
    return res.status(500).json({ ok: false, error: "Server error." });
  }
});

app.post("/api/admin/gdrive/oauth-client/clear", requireSuperAdminApi, (req, res) => {
  try {
    setAppSetting("gdrive.oauthClientFile", "");
    db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
      "ADMIN_GDRIVE_OAUTH_CLIENT_SET",
      JSON.stringify({ actor: actorFromReq(req), filePath: "" }),
      Date.now()
    );
    return res.json({ ok: true });
  } catch (e) {
    console.error("[admin/gdrive/oauth-client/clear]", e);
    return res.status(500).json({ ok: false, error: "Server error." });
  }
});

app.post("/api/admin/gdrive/oauth/clear", requireSuperAdminApi, (req, res) => {
  try {
    setAppSetting("gdrive.oauthRefreshToken", "");
    setAppSetting("gdrive.oauthState", "");
    db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
      "ADMIN_GDRIVE_OAUTH_TOKEN_CLEAR",
      JSON.stringify({ actor: actorFromReq(req) }),
      Date.now()
    );
    return res.json({ ok: true });
  } catch (e) {
    console.error("[admin/gdrive/oauth/clear]", e);
    return res.status(500).json({ ok: false, error: "Failed to clear OAuth token." });
  }
});

app.get("/api/admin/gdrive/oauth/callback", async (req, res) => {
  try {
    const htmlEsc = (v) =>
      String(v || "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#039;");

    const code = String(req.query.code || "").trim();
    const state = String(req.query.state || "").trim();
    const error = String(req.query.error || "").trim();
    if (error) {
      return res.status(400).send(`<html><body><h3>Google OAuth failed</h3><p>${htmlEsc(error)}</p><p>You can close this window.</p></body></html>`);
    }
    if (!code) {
      return res.status(400).send("<html><body><h3>Google OAuth failed</h3><p>Missing authorization code.</p><p>You can close this window.</p></body></html>");
    }

    const savedState = String(getAppSetting("gdrive.oauthState") || "").trim();
    if (!state || !savedState || state !== savedState) {
      return res.status(400).send("<html><body><h3>Google OAuth failed</h3><p>Invalid OAuth state.</p><p>Restart OAuth from Setup and try again.</p></body></html>");
    }

    const cfg = resolveDriveConfig();
    if (!cfg.oauthClientId || !cfg.oauthClientSecret || !cfg.oauthRedirectUri) {
      return res.status(400).send("<html><body><h3>Google OAuth failed</h3><p>OAuth client configuration is missing.</p><p>Save Setup first, then retry.</p></body></html>");
    }

    const form = new URLSearchParams({
      code,
      client_id: cfg.oauthClientId,
      client_secret: cfg.oauthClientSecret,
      redirect_uri: cfg.oauthRedirectUri,
      grant_type: "authorization_code",
    }).toString();

    const tokenResp = await httpsRequestBuffer({
      method: "POST",
      host: "oauth2.googleapis.com",
      path: "/token",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(form),
      },
      body: Buffer.from(form, "utf8"),
    });

    const raw = tokenResp.body.toString("utf8");
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch {}

    if (tokenResp.status < 200 || tokenResp.status >= 300) {
      const err = parsed.error_description || parsed.error || raw || `HTTP ${tokenResp.status}`;
      return res.status(400).send(`<html><body><h3>Google OAuth failed</h3><p>${htmlEsc(String(err))}</p><p>You can close this window.</p></body></html>`);
    }

    const newRefreshToken = String(parsed.refresh_token || "").trim();
    const existingRefreshToken = String(getAppSetting("gdrive.oauthRefreshToken") || "").trim();
    const refreshTokenToStore = newRefreshToken || existingRefreshToken;
    if (!refreshTokenToStore) {
      return res.status(400).send("<html><body><h3>Google OAuth failed</h3><p>No refresh token returned. Try again with prompt=consent.</p><p>You can close this window.</p></body></html>");
    }

    setAppSetting("gdrive.authMode", "oauth");
    setAppSetting("gdrive.oauthRefreshToken", refreshTokenToStore);
    setAppSetting("gdrive.oauthState", "");

    return res.status(200).send("<html><body><h3>Google OAuth connected</h3><p>Refresh token saved. You can close this window and return to QSys Setup.</p></body></html>");
  } catch (e) {
    console.error("[admin/gdrive/oauth/callback]", e);
    return res.status(500).send("<html><body><h3>Google OAuth failed</h3><p>Server error while processing callback.</p><p>You can close this window.</p></body></html>");
  }
});


  app.post("/api/admin/settings", requirePerm("SETTINGS_MANAGE"), (req, res) => {
    try {
      const updates = req.body && typeof req.body === "object" ? req.body : {};
      const now = Date.now();
      const stmt = db.prepare(
        `INSERT INTO app_settings(key, value, updatedAt)
         VALUES(?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updatedAt=excluded.updatedAt`
      );

      const keys = Object.keys(updates);
      for (const k of keys) {
        stmt.run(String(k), String(updates[k]), now);
      }

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_SETTINGS_UPDATE",
        JSON.stringify({ actor: actorFromReq(req), keys }),
        now
      );

      emitChanged(app, db, "ADMIN_SETTINGS_UPDATE");
      res.json({ ok: true });
    } catch (e) {
      console.error("[admin/settings:post]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- Admin: Users (PIN) ---------- */

  app.get("/api/admin/users", requirePerm("USERS_MANAGE"), (_, res) => {
    try {
      let rows = db
        .prepare(
          `SELECT userId, fullName, roleId, isActive, createdAt, updatedAt, lastLoginAt
         FROM users
         ORDER BY createdAt DESC`
        )
        .all();
      if (!isSuperAdmin(getSessionUser(_))) {
        rows = rows.filter((row) => String(row.roleId || "").toUpperCase() !== "ADMIN" && String(row.roleId || "").toUpperCase() !== "SUPER_ADMIN");
      }
      res.json({ ok: true, users: rows });
    } catch (e) {
      console.error("[admin/users:get]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.post("/api/admin/users/create", requirePerm("USERS_MANAGE"), (req, res) => {
    try {
      const fullName = String(req.body.fullName || "").trim();
      const roleId = String(req.body.roleId || "STAFF").toUpperCase().trim();
      const pin = String(req.body.pin || "").trim();
      const actor = getSessionUser(req);
      const allowedRoles = isSuperAdmin(actor) ? ["STAFF", "SUPERVISOR", "ADMIN"] : ["STAFF", "SUPERVISOR"];

      if (!fullName) return res.status(400).json({ ok: false, error: "Name is required." });
      if (!allowedRoles.includes(roleId))
        return res.status(400).json({ ok: false, error: "Invalid roleId." });
      if (!/^\d{6}$/.test(pin)) return res.status(400).json({ ok: false, error: "PIN must be 6 digits." });

      const userId = randomUUID();
      const pinHash = bcrypt.hashSync(pin, 10);
      const now = Date.now();

      db.prepare(
        `INSERT INTO users(userId, fullName, pinHash, roleId, isActive, createdAt, updatedAt)
         VALUES(?,?,?,?,1,?,?)`
      ).run(userId, fullName, pinHash, roleId, now, now);

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_USER_CREATE",
        JSON.stringify({ actor: actorFromReq(req), userId, fullName, roleId }),
        now
      );

      res.json({ ok: true, userId });
    } catch (e) {
      console.error("[admin/users:create]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.post("/api/admin/users/update", requirePerm("USERS_MANAGE"), (req, res) => {
    try {
      const userId = String(req.body.userId || "").trim();
      const fullName = String(req.body.fullName || "").trim();
      const roleId = String(req.body.roleId || "").toUpperCase().trim();
      const isActive = req.body.isActive;
      const actor = getSessionUser(req);
      const allowedRoles = isSuperAdmin(actor) ? ["STAFF", "SUPERVISOR", "ADMIN"] : ["STAFF", "SUPERVISOR"];

      if (!userId) return res.status(400).json({ ok: false, error: "Missing userId." });

      const now = Date.now();
      const existing = db.prepare(`SELECT userId, roleId FROM users WHERE userId=?`).get(userId);
      if (!existing) return res.status(404).json({ ok: false, error: "User not found." });
      if (!isSuperAdmin(actor) && ["ADMIN", "SUPER_ADMIN"].includes(String(existing.roleId || "").toUpperCase())) {
        return res.status(403).json({ ok: false, error: "Elevated users require SUPER_ADMIN." });
      }

      if (fullName) {
        db.prepare(`UPDATE users SET fullName=?, updatedAt=? WHERE userId=?`).run(fullName, now, userId);
      }
      if (roleId && allowedRoles.includes(roleId)) {
        db.prepare(`UPDATE users SET roleId=?, updatedAt=? WHERE userId=?`).run(roleId, now, userId);
      }
      if (typeof isActive === "boolean" || isActive === 0 || isActive === 1) {
        db.prepare(`UPDATE users SET isActive=?, updatedAt=? WHERE userId=?`).run(isActive ? 1 : 0, now, userId);
      }

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_USER_UPDATE",
        JSON.stringify({ actor: actorFromReq(req), userId, fullName, roleId, isActive }),
        now
      );

      res.json({ ok: true });
    } catch (e) {
      console.error("[admin/users:update]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.post("/api/admin/users/delete", requirePerm("USERS_MANAGE"), (req, res) => {
    try {
      const userId = String(req.body.userId || "").trim();
      if (!userId) return res.status(400).json({ ok: false, error: "Missing userId." });

      const now = Date.now();
      const updated = db.prepare(`UPDATE users SET isActive=0, updatedAt=? WHERE userId=?`).run(now, userId);
      if (!updated.changes) return res.status(404).json({ ok: false, error: "User not found." });

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_USER_DELETE",
        JSON.stringify({ actor: actorFromReq(req), userId }),
        now
      );

      res.json({ ok: true });
    } catch (e) {
      console.error("[admin/users:delete]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.post("/api/admin/users/reset-pin", requirePerm("USERS_MANAGE"), (req, res) =>  {
    try {
      const userId = String(req.body.userId || "").trim();
      const pin = String(req.body.pin || "").trim();
      if (!userId) return res.status(400).json({ ok: false, error: "Missing userId." });
      if (!/^\d{6}$/.test(pin)) return res.status(400).json({ ok: false, error: "PIN must be 6 digits." });

      const now = Date.now();
      const pinHash = bcrypt.hashSync(pin, 10);
      const updated = db.prepare(`UPDATE users SET pinHash=?, updatedAt=? WHERE userId=?`).run(pinHash, now, userId);
      if (!updated.changes) return res.status(404).json({ ok: false, error: "User not found." });

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_USER_RESET_PIN",
        JSON.stringify({ actor: actorFromReq(req), userId }),
        now
      );

      res.json({ ok: true });
    } catch (e) {
      console.error("[admin/users/reset-pin]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- Admin: Permissions matrix (editable) ---------- */

  app.get("/api/admin/permissions", requireSuperAdminApi, (_, res) => {
    try {
      const roles = db.prepare(`SELECT roleId, roleName FROM roles ORDER BY roleId`).all();
      const perms = db.prepare(`SELECT permKey, permName, description FROM permissions ORDER BY permKey`).all();
      const rows = db.prepare(`SELECT roleId, permKey, allowed FROM role_permissions`).all();

      const matrix = {};
      for (const r of roles) matrix[r.roleId] = {};
      for (const rp of rows) {
        if (!matrix[rp.roleId]) matrix[rp.roleId] = {};
        matrix[rp.roleId][rp.permKey] = rp.allowed ? 1 : 0;
      }

      res.json({ ok: true, roles, permissions: perms, matrix });
    } catch (e) {
      console.error("[admin/permissions:get]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.post("/api/admin/permissions", requireSuperAdminApi, (req, res) =>  {
    try {
      const matrix = req.body && req.body.matrix ? req.body.matrix : null;
      if (!matrix || typeof matrix !== "object") {
        return res.status(400).json({ ok: false, error: "Missing matrix." });
      }

      const now = Date.now();
      const upsert = db.prepare(
        `INSERT INTO role_permissions(roleId, permKey, allowed, updatedAt)
         VALUES(?,?,?,?)
         ON CONFLICT(roleId, permKey) DO UPDATE SET allowed=excluded.allowed, updatedAt=excluded.updatedAt`
      );

      const roleIds = Object.keys(matrix);
      for (const roleId of roleIds) {
        const permMap = matrix[roleId] || {};
        for (const permKey of Object.keys(permMap)) {
          const allowed = permMap[permKey] ? 1 : 0;
          upsert.run(String(roleId), String(permKey), allowed, now);
        }
      }

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_PERMISSIONS_UPDATE",
        JSON.stringify({ actor: actorFromReq(req), roles: roleIds }),
        now
      );

      res.json({ ok: true });
    } catch (e) {
      console.error("[admin/permissions:post]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- Admin: Audit list ---------- */

  app.get("/api/admin/audit", requirePerm("AUDIT_VIEW"), (req, res) => {
    try {
      const limit = Math.min(Number(req.query.limit || 100), 500);
      const offset = Math.max(Number(req.query.offset || 0), 0);
      const rows = db
        .prepare(
          `SELECT id, action, payload, createdAt FROM audit_logs
         ORDER BY createdAt DESC
         LIMIT ? OFFSET ?`
        )
        .all(limit, offset);
      res.json({ ok: true, rows, limit, offset });
    } catch (e) {
      console.error("[admin/audit:get]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- health ---------- */

  app.get("/api/health", (_, res) => {
    const bc = getVisibleBranchCode();
    const st = refreshActivationState(db);
    const licenseExpiresAt = Number(st.licenseExpiresAt || 0) || null;
    res.json({
      ok: true,
      activationStatus: String(st.status || ACTIVATION_STATUS_UNACTIVATED).toUpperCase(),
      installId: String(st.installId || ""),
      licenseExpiresAt,
      daysRemaining: licenseExpiresAt ? Math.floor((licenseExpiresAt - Date.now()) / (24 * 60 * 60 * 1000)) : null,
      renewalReminder: isFeatureProvisioned(db, "licensing.renewal_reminders") ? buildLicenseReminder(st) : null,
      branchCode: bc,
      branchName: bc ? getBranchName() : "",
      port,
      currentBusinessDate: ensureBusinessDate(db),
      todayManila: getTodayManila(),
    });
  });

  app.get("/api/admin/ops/health", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("operations.system_health"), (_req, res) => {
    try {
      const st = refreshActivationState(db);
      const dbPath = path.join(baseDir, "data", "qsys.db");
      const backupsDir = getBackupsDir();
      const supportDir = path.join(baseDir, "support-bundles");
      const backups = listBackupFiles();
      const backupCount = backups.length;
      const lastBackupAt = backups[0] ? Number(backups[0].mtime || 0) : 0;
      const supportBundleCount = fs.existsSync(supportDir)
        ? fs.readdirSync(supportDir).filter((f) => /^qsys-support-bundle-.*\.json$/i.test(f)).length
        : 0;
      const lastAudit = db.prepare(`SELECT action, createdAt FROM audit_logs ORDER BY createdAt DESC LIMIT 1`).get() || null;
      const lastRestore = getLastRestoreState();

      return res.json({
        ok: true,
        branchCode: getVisibleBranchCode(),
        branchName: getBranchName(),
        activationStatus: String(st.status || ACTIVATION_STATUS_UNACTIVATED).toUpperCase(),
        licenseExpiresAt: Number(st.licenseExpiresAt || 0) || null,
        currentBusinessDate: ensureBusinessDate(db),
        port,
        dbPath,
        dbSizeBytes: fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0,
        backupCount,
        lastBackupAt,
        lastRestoreAt: Number(lastRestore?.restoredAt || 0) || 0,
        supportBundleCount,
        lastAuditAction: lastAudit ? String(lastAudit.action || "") : "",
        lastAuditAt: lastAudit ? Number(lastAudit.createdAt || 0) : 0,
      });
    } catch (e) {
      console.error("[admin/ops/health]", e);
      return res.status(500).json({ ok: false, error: "Failed to load operations health." });
    }
  });

  app.get("/api/admin/licensing/status", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("licensing.advanced_dashboard", "licensing.renewal_reminders", "licensing.audit_history", "licensing.branch_transfer", "licensing.token_revocation", "licensing.one_time_tokens"), (_req, res) => {
    try {
      const st = refreshActivationState(db);
      const reminder = buildLicenseReminder(st);
      const featureKeys = [
        "licensing.advanced_dashboard",
        "licensing.renewal_reminders",
        "licensing.audit_history",
        "licensing.branch_transfer",
        "licensing.token_revocation",
        "licensing.one_time_tokens",
      ];
      const features = getProvisionedFeatureMap(db, featureKeys);
      const currentRevoked = st.activationTokenHash ? !!findActivationTokenRevocation(db, String(st.activationTokenHash || "")) : false;
      return res.json({
        ok: true,
        features,
        status: String(st.status || ACTIVATION_STATUS_UNACTIVATED).toUpperCase(),
        installId: String(st.installId || getDbSetting(db, "install.id") || "").trim(),
        branchCode: getVisibleBranchCode(),
        branchName: getBranchName(),
        activatedAt: Number(st.activatedAt || 0) || null,
        activatedBy: String(st.activatedBy || ""),
        activationLicenseId: String(st.activationLicenseId || ""),
        licenseIssuedAt: Number(st.licenseIssuedAt || 0) || null,
        licenseExpiresAt: Number(st.licenseExpiresAt || 0) || null,
        lastRenewedAt: Number(st.lastRenewedAt || 0) || null,
        updatedAt: Number(st.updatedAt || 0) || null,
        daysRemaining: reminder.daysRemaining,
        reminder,
        history: getLicenseAuditHistory(db, 20),
        tokenEvents: listActivationTokenEvents(db, 12),
        currentTokenRevoked: currentRevoked,
      });
    } catch (e) {
      console.error("[admin/licensing/status]", e);
      return res.status(500).json({ ok: false, error: "Failed to load licensing status." });
    }
  });

  app.post("/api/admin/licensing/revoke-token", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("licensing.token_revocation"), express.json(), (req, res) => {
    try {
      const token = String(req.body?.token || "").trim();
      const reason = String(req.body?.reason || "").trim();
      if (!token) return res.status(400).json({ ok: false, error: "token is required." });
      const actor = String(getSessionUser(req)?.fullName || "admin").trim() || "admin";
      const payload = decodeActivationPayloadUnsafe(token);
      const tokenHash = hashLicenseToken(token);
      const now = Date.now();
      revokeActivationTokenHash(db, {
        tokenHash,
        installId: String(payload.installId || getDbSetting(db, "install.id") || "").trim(),
        branchCode: String(payload.branchCode || getVisibleBranchCode() || "").trim().toUpperCase(),
        licenseId: String(payload.licenseId || "").trim(),
        reason,
        revokedBy: actor,
        revokedAt: now,
      });
      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "INSTALL_TOKEN_REVOKED",
        JSON.stringify({
          tokenHash,
          installId: String(payload.installId || getDbSetting(db, "install.id") || "").trim(),
          branchCode: String(payload.branchCode || getVisibleBranchCode() || "").trim().toUpperCase(),
          licenseId: String(payload.licenseId || "").trim(),
          reason,
          revokedBy: actor,
        }),
        now,
      );
      return res.json({ ok: true, tokenHash, revokedAt: now });
    } catch (e) {
      console.error("[admin/licensing/revoke-token]", e);
      return res.status(500).json({ ok: false, error: "Failed to revoke licensing token." });
    }
  });

  app.post("/api/admin/licensing/transfer-release", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("licensing.branch_transfer"), express.json(), (req, res) => {
    try {
      const confirmText = String(req.body?.confirmText || "").trim().toUpperCase();
      if (confirmText !== "TRANSFER") {
        return res.status(400).json({ ok: false, error: "Type TRANSFER to confirm release." });
      }
      const st = getActivationState(db);
      const currentStatus = String(st.status || "").toUpperCase();
      if (![ACTIVATION_STATUS_ACTIVATED, ACTIVATION_STATUS_EXPIRED].includes(currentStatus)) {
        return res.status(409).json({ ok: false, error: "Only activated or expired installations can be released." });
      }
      const previousInstallId = String(st.installId || getDbSetting(db, "install.id") || "").trim();
      const previousBranchCode = String(getVisibleBranchCode() || st.activationBranchCode || "").trim().toUpperCase();
      const previousLicenseId = String(st.activationLicenseId || "").trim();
      const nextInstallId = randomUUID();
      const now = Date.now();
      const actor = String(getSessionUser(req)?.fullName || "admin").trim() || "admin";

      db.transaction(() => {
        setDbSetting(db, "install.id", nextInstallId);
        db.prepare(
          `UPDATE installation_state
           SET status=?, installId=?, activatedAt=NULL, activatedBy=NULL, activationLicenseId=NULL,
               licenseIssuedAt=NULL, licenseExpiresAt=NULL, lastRenewedAt=NULL, activationBranchCode=NULL,
               activationTokenHash=NULL, activationPayload=NULL, updatedAt=?
           WHERE id=1`
        ).run(ACTIVATION_STATUS_UNACTIVATED, nextInstallId, now);
        db.prepare(
          `UPDATE branch_config
           SET branchCode=?, branchName=?, updatedAt=?
           WHERE id=1`
        ).run(BRANCH_CODE_PLACEHOLDER, "Unassigned Branch", now);
        db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
          "INSTALL_TRANSFER_RELEASED",
          JSON.stringify({
            previousInstallId,
            nextInstallId,
            branchCode: previousBranchCode,
            licenseId: previousLicenseId,
            releasedBy: actor,
            previousStatus: currentStatus,
          }),
          now,
        );
      })();

      return res.json({
        ok: true,
        previousInstallId,
        nextInstallId,
        branchCode: previousBranchCode,
        releasedAt: now,
      });
    } catch (e) {
      console.error("[admin/licensing/transfer-release]", e);
      return res.status(500).json({ ok: false, error: "Failed to release installation for transfer." });
    }
  });

  /* ---------- admin/system backup + restore ---------- */
  // Creates a deterministic internal DB snapshot under <baseDir>/backups.
  // Other backup flows (export) reuse this so behavior stays consistent.
  function createInternalDbBackup() {
    return createNamedInternalDbBackup("");
  }

  function createNamedInternalDbBackup(kind = "backup") {
    const now = new Date();
    const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
    const backupsDir = getBackupsDir();
    if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });

    const label = safeFilePart(kind || "");
    const fileName = label ? `qsys-backup-${label}-${ts}.db` : `qsys-backup-${ts}.db`;
    const outPath = path.join(backupsDir, fileName);
    const escapedOutPath = outPath.replace(/'/g, "''");

    // Flush WAL pages before creating a compact snapshot.
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.exec(`VACUUM INTO '${escapedOutPath}'`);

    return { fileName, filePath: outPath, sizeBytes: fs.statSync(outPath).size };
  }

  function getBackupsDir() {
    return path.join(baseDir, "backups");
  }

  function listBackupFiles() {
    const backupsDir = getBackupsDir();
    if (!fs.existsSync(backupsDir)) return [];
    return fs
      .readdirSync(backupsDir)
      .filter((f) => /^qsys-backup-.*\.db$/i.test(f))
      .map((f) => {
        const full = path.join(backupsDir, f);
        const stat = fs.statSync(full);
        return {
          name: f,
          full,
          mtime: Number(stat.mtimeMs || 0),
          sizeBytes: Number(stat.size || 0),
        };
      })
      .sort((a, b) => b.mtime - a.mtime);
  }

  function parseBoolSetting(value, fallback = false) {
    const raw = String(value || "").trim().toLowerCase();
    if (!raw) return !!fallback;
    return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
  }

  function normalizeAutoBackupIntervalHours(value) {
    const n = Math.floor(Number(value) || 24);
    return Math.max(1, Math.min(168, n));
  }

  function normalizeBackupRetentionCount(value) {
    const n = Math.floor(Number(value) || 30);
    return Math.max(1, Math.min(120, n));
  }

  function getBackupRetentionCount() {
    return normalizeBackupRetentionCount(getAppSetting(OPS_AUTO_BACKUP_RETENTION_COUNT_KEY) || 30);
  }

  function saveLastRestoreState(payload) {
    setAppSetting(OPS_RESTORE_LAST_RESULT_KEY, JSON.stringify(payload || {}));
  }

  function getLastRestoreState() {
    return safeParseJson(getAppSetting(OPS_RESTORE_LAST_RESULT_KEY), null);
  }

  function persistAppSettingToDbFile(dbFilePath, key, value) {
    let tempDb = null;
    try {
      tempDb = new Database(dbFilePath);
      tempDb.exec(`
        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value TEXT,
          updatedAt INTEGER
        )
      `);
      tempDb.prepare(`
        INSERT INTO app_settings(key, value, updatedAt)
        VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, updatedAt=excluded.updatedAt
      `).run(String(key), String(value), Date.now());
    } finally {
      try { if (tempDb) tempDb.close(); } catch {}
    }
  }

  function pruneBackupFiles({ keepCount, actor = "SYSTEM", trigger = "retention" } = {}) {
    const retentionCount = normalizeBackupRetentionCount(keepCount || getBackupRetentionCount());
    const backups = listBackupFiles();
    const toDelete = backups.slice(retentionCount);
    const deleted = [];
    for (const file of toDelete) {
      try {
        fs.unlinkSync(file.full);
        deleted.push({
          fileName: file.name,
          filePath: file.full,
          sizeBytes: file.sizeBytes,
          deletedAt: Date.now(),
        });
      } catch (e) {
        deleted.push({
          fileName: file.name,
          filePath: file.full,
          sizeBytes: file.sizeBytes,
          error: String(e?.message || e || "Delete failed"),
        });
      }
    }
    if (deleted.length) {
      try {
        db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
          "OPS_BACKUP_CLEANUP",
          JSON.stringify({
            actor,
            trigger,
            retentionCount,
            deleted,
          }),
          Date.now()
        );
      } catch {}
    }
    return {
      retentionCount,
      deleted,
      deletedCount: deleted.filter((row) => !row.error).length,
      failedCount: deleted.filter((row) => !!row.error).length,
      remainingCount: Math.max(0, backups.length - deleted.filter((row) => !row.error).length),
    };
  }

  function verifySqliteFile(filePath) {
    const target = String(filePath || "").trim();
    if (!target) throw new Error("SQLite file path is required.");
    if (!fs.existsSync(target)) throw new Error("SQLite file does not exist.");
    const stat = fs.statSync(target);
    if (!stat.size) throw new Error("SQLite file is empty.");
    let probe = null;
    try {
      probe = new Database(target, { readonly: true, fileMustExist: true });
      const rows = probe.prepare("PRAGMA quick_check").all();
      const details = rows.map((row) => String(row.quick_check || row.integrity_check || Object.values(row || {})[0] || ""));
      const ok = details.length ? details.every((v) => String(v).toLowerCase() === "ok") : true;
      if (!ok) throw new Error(`SQLite quick_check failed: ${details.join(", ")}`);
      return { ok: true, sizeBytes: Number(stat.size || 0), details };
    } finally {
      try { if (probe) probe.close(); } catch {}
    }
  }

  function getAutoBackupState() {
    const last = safeParseJson(getAppSetting(OPS_AUTO_BACKUP_LAST_RESULT_KEY), null);
    const enabled = parseBoolSetting(getAppSetting(OPS_AUTO_BACKUP_ENABLED_KEY), false);
    const intervalHours = normalizeAutoBackupIntervalHours(getAppSetting(OPS_AUTO_BACKUP_INTERVAL_HOURS_KEY) || 24);
    const retentionCount = getBackupRetentionCount();
    const lastRunAt = Number(last?.lastRunAt || 0) || 0;
    const nextDueAt = enabled ? (lastRunAt ? lastRunAt + intervalHours * 60 * 60 * 1000 : Date.now()) : null;
    return {
      enabled,
      intervalHours,
      retentionCount,
      lastResult: last,
      nextDueAt,
    };
  }

  function saveAutoBackupState(patch) {
    const current = safeParseJson(getAppSetting(OPS_AUTO_BACKUP_LAST_RESULT_KEY), {}) || {};
    setAppSetting(OPS_AUTO_BACKUP_LAST_RESULT_KEY, JSON.stringify({ ...current, ...patch }));
  }

  function saveIntegrityCheckState(payload) {
    setAppSetting(OPS_INTEGRITY_LAST_RESULT_KEY, JSON.stringify(payload || {}));
  }

  function getIntegrityCheckState() {
    return safeParseJson(getAppSetting(OPS_INTEGRITY_LAST_RESULT_KEY), null);
  }

  function saveSelfTestState(payload) {
    setAppSetting(OPS_SELF_TEST_LAST_RESULT_KEY, JSON.stringify(payload || {}));
  }

  function getSelfTestState() {
    return safeParseJson(getAppSetting(OPS_SELF_TEST_LAST_RESULT_KEY), null);
  }

  let autoBackupInProgress = false;
  function maybeRunAutoBackup(trigger = "timer") {
    if (autoBackupInProgress) return { ok: false, skipped: true, reason: "in_progress" };
    if (!isFeatureProvisioned(db, "operations.auto_backup")) {
      return { ok: false, skipped: true, reason: "feature_disabled" };
    }

    const cfg = getAutoBackupState();
    if (!cfg.enabled) return { ok: false, skipped: true, reason: "config_disabled" };
    if (cfg.nextDueAt && cfg.nextDueAt > Date.now() && trigger !== "manual") {
      return { ok: false, skipped: true, reason: "not_due", nextDueAt: cfg.nextDueAt };
    }

    autoBackupInProgress = true;
    const startedAt = Date.now();
    try {
      const snap = createInternalDbBackup();
      const cleanup = pruneBackupFiles({ keepCount: getBackupRetentionCount(), actor: "SYSTEM", trigger });
      const payload = {
        ok: true,
        trigger,
        lastRunAt: startedAt,
        fileName: snap.fileName,
        filePath: snap.filePath,
        sizeBytes: snap.sizeBytes,
        retentionCount: cleanup.retentionCount,
        prunedCount: cleanup.deletedCount,
      };
      saveAutoBackupState(payload);
      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "OPS_AUTO_BACKUP_RUN",
        JSON.stringify({ actor: "SYSTEM", ...payload }),
        startedAt
      );
      return payload;
    } catch (e) {
      const payload = {
        ok: false,
        trigger,
        lastRunAt: startedAt,
        error: String(e?.message || e || "Auto backup failed"),
      };
      saveAutoBackupState(payload);
      try {
        db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
          "OPS_AUTO_BACKUP_RUN",
          JSON.stringify({ actor: "SYSTEM", ...payload }),
          startedAt
        );
      } catch {}
      throw e;
    } finally {
      autoBackupInProgress = false;
    }
  }

  function runIntegrityCheck(trigger = "manual", actor = "SYSTEM") {
    const startedAt = Date.now();
    try {
      const rows = db.prepare("PRAGMA quick_check").all();
      const details = rows.map((row) => String(row.quick_check || row.integrity_check || Object.values(row || {})[0] || ""));
      const ok = details.length ? details.every((v) => String(v).toLowerCase() === "ok") : true;
      const payload = {
        ok,
        trigger,
        actor,
        checkedAt: startedAt,
        details,
        dbSizeBytes: (() => {
          const dbPath = path.join(baseDir, "data", "qsys.db");
          return fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
        })(),
      };
      saveIntegrityCheckState(payload);
      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "OPS_INTEGRITY_CHECK_RUN",
        JSON.stringify(payload),
        startedAt
      );
      return payload;
    } catch (e) {
      const payload = {
        ok: false,
        trigger,
        actor,
        checkedAt: startedAt,
        error: String(e?.message || e || "Integrity check failed"),
      };
      saveIntegrityCheckState(payload);
      try {
        db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
          "OPS_INTEGRITY_CHECK_RUN",
          JSON.stringify(payload),
          startedAt
        );
      } catch {}
      throw e;
    }
  }

  function runStartupSelfTest(trigger = "startup", actor = "SYSTEM") {
    const startedAt = Date.now();
    const checks = [];
    const addCheck = (key, label, fn) => {
      try {
        const out = fn() || {};
        checks.push({
          key,
          label,
          status: String(out.status || "PASS").toUpperCase(),
          message: String(out.message || ""),
        });
      } catch (e) {
        checks.push({
          key,
          label,
          status: "FAIL",
          message: String(e?.message || e || "Check failed"),
        });
      }
    };

    addCheck("database_access", "Database Access", () => {
      db.prepare("SELECT 1 AS ok").get();
      return { status: "PASS", message: "SQLite connection is available." };
    });
    addCheck("business_date", "Business Date", () => {
      const d = ensureBusinessDate(db);
      return d ? { status: "PASS", message: `Business date is ${d}.` } : { status: "FAIL", message: "Business date is missing." };
    });
    addCheck("activation_verifier", "Activation Verifier", () => {
      return getActivationVerifier(baseDir)
        ? { status: "PASS", message: "Activation public key is available." }
        : { status: "WARN", message: "Activation public key is missing. Licensing actions will be unavailable." };
    });
    addCheck("backups_directory", "Backups Directory", () => {
      const dir = path.join(baseDir, "backups");
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
      return { status: "PASS", message: "Backups directory is writable." };
    });
    addCheck("support_bundle_directory", "Support Bundle Directory", () => {
      const dir = path.join(baseDir, "support-bundles");
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
      return { status: "PASS", message: "Support bundle directory is writable." };
    });
    addCheck("branch_assignment", "Branch Assignment", () => {
      const code = String(getVisibleBranchCode() || "").trim();
      return code
        ? { status: "PASS", message: `Branch code is ${code}.` }
        : { status: "WARN", message: "Branch code is not assigned yet." };
    });

    const failCount = checks.filter((c) => c.status === "FAIL").length;
    const warnCount = checks.filter((c) => c.status === "WARN").length;
    const payload = {
      ok: failCount === 0,
      status: failCount ? "FAIL" : warnCount ? "WARN" : "PASS",
      trigger,
      actor,
      checkedAt: startedAt,
      checks,
    };
    saveSelfTestState(payload);
    db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
      "OPS_STARTUP_SELF_TEST_RUN",
      JSON.stringify(payload),
      startedAt
    );
    return payload;
  }

  function getOperationsState() {
    return {
      autoBackup: {
        ...getAutoBackupState(),
        running: autoBackupInProgress,
      },
      integrityCheck: getIntegrityCheckState(),
      startupSelfTest: getSelfTestState(),
      lastRestore: getLastRestoreState(),
    };
  }

  let seedTodayInProgress = false;

  function handleSeedToday(req, res) {
    if (seedTodayInProgress) {
      return res.status(409).json({ ok: false, error: "Seed job is already running." });
    }
    seedTodayInProgress = true;

    const seedScript = path.join(__dirname, "seed-demo-today.js");
    const args = [seedScript, baseDir];
    const startedAt = Date.now();

    execFile(
      process.execPath,
      args,
      { windowsHide: true, timeout: 120000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        seedTodayInProgress = false;
        const out = String(stdout || "").trim();
        const errOut = String(stderr || "").trim();
        const durationMs = Date.now() - startedAt;

        if (err) {
          const msg = String(err.message || "Seed failed");
          try {
            db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
              "ADMIN_SEED_TODAY",
              JSON.stringify({
                actor: actorFromReq(req),
                ok: false,
                durationMs,
                error: msg,
                stderr: errOut,
              }),
              Date.now()
            );
          } catch {}
          return res.status(500).json({
            ok: false,
            error: `Seed failed: ${msg}`,
            stderr: errOut,
          });
        }

        try {
          db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
            "ADMIN_SEED_TODAY",
            JSON.stringify({
              actor: actorFromReq(req),
              ok: true,
              durationMs,
              output: out,
            }),
            Date.now()
          );
        } catch {}

        return res.json({
          ok: true,
          message: "Seed completed.",
          durationMs,
          output: out,
        });
      }
    );
  }

  // Seed realistic test queue data for today's business date.
  app.post("/api/admin/system/seed-today", requirePerm("SETTINGS_MANAGE"), (req, res) => {
    return handleSeedToday(req, res);
  });

  app.post("/api/internal/system/seed-today", requireSuperAdminApi, (req, res) => {
    return handleSeedToday(req, res);
  });

  // Backup now: creates an internal snapshot and returns file metadata.
  app.post("/api/admin/system/backup", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("operations.backup_restore"), (req, res) => {
    try {
      const snap = createInternalDbBackup();
      const cleanup = pruneBackupFiles({ keepCount: getBackupRetentionCount(), actor: actorFromReq(req), trigger: "manual_backup" });

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_DB_BACKUP",
        JSON.stringify({
          actor: actorFromReq(req),
          fileName: snap.fileName,
          filePath: snap.filePath,
          sizeBytes: snap.sizeBytes,
          retentionCount: cleanup.retentionCount,
          prunedCount: cleanup.deletedCount,
        }),
        Date.now()
      );

      return res.json({
        ok: true,
        fileName: snap.fileName,
        filePath: snap.filePath,
        sizeBytes: snap.sizeBytes,
        retentionCount: cleanup.retentionCount,
        prunedCount: cleanup.deletedCount,
      });
    } catch (e) {
      console.error("[admin/system/backup]", e);
      return res.status(500).json({ ok: false, error: "Backup failed." });
    }
  });

  // Backup + export: create internal backup first, then copy to a user-selected folder.
  app.post("/api/admin/system/backup/export", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("operations.backup_restore"), async (req, res) => {
    try {
      const snap = createInternalDbBackup();
      const cleanup = pruneBackupFiles({ keepCount: getBackupRetentionCount(), actor: actorFromReq(req), trigger: "manual_export" });

      let dialog, BrowserWindow;
      try {
        const electron = require("electron");
        dialog = electron.dialog;
        BrowserWindow = electron.BrowserWindow;
      } catch {
        return res.status(400).json({ ok: false, error: "Folder picker requires Electron." });
      }

      if (!dialog) {
        return res.status(400).json({ ok: false, error: "Electron dialog is not available." });
      }

      const win = (() => {
        try {
          const wins = (BrowserWindow && BrowserWindow.getAllWindows) ? BrowserWindow.getAllWindows() : [];
          const adminWin = wins.find((w) => {
            try {
              const url = w.webContents && w.webContents.getURL ? w.webContents.getURL() : "";
              return String(url).includes("/admin") || String(url).includes("admin.html");
            } catch {
              return false;
            }
          });
          if (adminWin) return adminWin;
          return (BrowserWindow.getFocusedWindow && BrowserWindow.getFocusedWindow()) || wins[0] || null;
        } catch {
          return null;
        }
      })();

      const result = await dialog.showOpenDialog(win || undefined, {
        title: "Choose Folder for Backup Export",
        properties: ["openDirectory", "createDirectory"],
      });
      if (result.canceled) {
        return res.json({ ok: true, canceled: true, fileName: snap.fileName, filePath: snap.filePath });
      }

      const folder = String(result.filePaths?.[0] || "").trim();
      if (!folder) return res.status(400).json({ ok: false, error: "No folder selected." });

      const exportPath = path.join(folder, snap.fileName);
      fs.copyFileSync(snap.filePath, exportPath);

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_DB_BACKUP_EXPORT",
        JSON.stringify({
          actor: actorFromReq(req),
          internalPath: snap.filePath,
          exportPath,
          fileName: snap.fileName,
          sizeBytes: fs.statSync(exportPath).size,
          retentionCount: cleanup.retentionCount,
          prunedCount: cleanup.deletedCount,
        }),
        Date.now()
      );

      return res.json({
        ok: true,
        fileName: snap.fileName,
        filePath: snap.filePath,
        exportPath,
        retentionCount: cleanup.retentionCount,
        prunedCount: cleanup.deletedCount,
      });
    } catch (e) {
      console.error("[admin/system/backup/export]", e);
      return res.status(500).json({ ok: false, error: "Backup export failed." });
    }
  });

  app.post("/api/admin/system/backup/cleanup", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("operations.backup_restore"), express.json(), (req, res) => {
    try {
      const retentionCount = normalizeBackupRetentionCount(req.body?.retentionCount || getBackupRetentionCount());
      const cleanup = pruneBackupFiles({
        keepCount: retentionCount,
        actor: actorFromReq(req),
        trigger: "manual_cleanup",
      });
      return res.json({ ok: true, cleanup });
    } catch (e) {
      console.error("[admin/system/backup/cleanup]", e);
      return res.status(500).json({ ok: false, error: "Backup cleanup failed." });
    }
  });

  // Opens the local backups directory in the OS file explorer.
  app.post("/api/admin/system/backup/open-folder", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("operations.backup_restore"), async (req, res) => {
    try {
      const backupsDir = path.join(baseDir, "backups");
      if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });

      let shell;
      try {
        const electron = require("electron");
        shell = electron.shell;
      } catch {
        return res.status(400).json({ ok: false, error: "Open folder requires Electron." });
      }
      if (!shell || typeof shell.openPath !== "function") {
        return res.status(400).json({ ok: false, error: "Electron shell is not available." });
      }

      const openErr = await shell.openPath(backupsDir);
      if (openErr) {
        return res.status(500).json({ ok: false, error: `Failed to open folder: ${openErr}` });
      }

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_DB_BACKUP_OPEN_FOLDER",
        JSON.stringify({
          actor: actorFromReq(req),
          folder: backupsDir,
        }),
        Date.now()
      );

      return res.json({ ok: true, folder: backupsDir });
    } catch (e) {
      console.error("[admin/system/backup/open-folder]", e);
      return res.status(500).json({ ok: false, error: "Failed to open backup folder." });
    }
  });

  // Restore latest backup and relaunch app so all processes reopen the restored DB.
  app.post("/api/admin/system/restore", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("operations.backup_restore"), (req, res) => {
    try {
      const backupsDir = getBackupsDir();
      if (!fs.existsSync(backupsDir)) {
        return res.status(400).json({ ok: false, error: "No backups directory found." });
      }

      const candidates = listBackupFiles().filter((f) => f.sizeBytes > 0);

      if (!candidates.length) {
        return res.status(400).json({ ok: false, error: "No backup files found." });
      }

      const latest = candidates[0];
      const dbPath = path.join(baseDir, "data", "qsys.db");
      const walPath = `${dbPath}-wal`;
      const shmPath = `${dbPath}-shm`;
      const now = Date.now();
      const sourceCheck = verifySqliteFile(latest.full);
      const safetySnap = createNamedInternalDbBackup("pre-restore");

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_DB_RESTORE",
        JSON.stringify({
          actor: actorFromReq(req),
          sourceFile: latest.name,
          sourcePath: latest.full,
          sourceSizeBytes: latest.sizeBytes,
          safetyBackupFile: safetySnap.fileName,
          safetyBackupPath: safetySnap.filePath,
        }),
        now
      );

      db.close();
      let verifyResult = null;
      try {
        fs.copyFileSync(latest.full, dbPath);
        try { if (fs.existsSync(walPath)) fs.unlinkSync(walPath); } catch {}
        try { if (fs.existsSync(shmPath)) fs.unlinkSync(shmPath); } catch {}
        verifyResult = verifySqliteFile(dbPath);
      } catch (restoreErr) {
        try {
          fs.copyFileSync(safetySnap.filePath, dbPath);
          try { if (fs.existsSync(walPath)) fs.unlinkSync(walPath); } catch {}
          try { if (fs.existsSync(shmPath)) fs.unlinkSync(shmPath); } catch {}
          verifySqliteFile(dbPath);
        } catch {}
        throw restoreErr;
      }

      const restoreState = {
        ok: true,
        restoredAt: now,
        sourceFile: latest.name,
        sourcePath: latest.full,
        sourceSizeBytes: latest.sizeBytes,
        safetyBackupFile: safetySnap.fileName,
        safetyBackupPath: safetySnap.filePath,
        verifiedAt: Date.now(),
        verificationDetails: verifyResult?.details || sourceCheck.details || [],
      };
      persistAppSettingToDbFile(dbPath, OPS_RESTORE_LAST_RESULT_KEY, JSON.stringify(restoreState));

      // Relaunch app so server/db reopen cleanly with the restored file.
      try {
        const electron = require("electron");
        if (electron && electron.app) {
          setTimeout(() => {
            try {
              electron.app.relaunch();
              electron.app.exit(0);
            } catch {}
          }, 1200);
        }
      } catch {}

        return res.json({
          ok: true,
          restoredFrom: latest.name,
          safetyBackup: safetySnap.fileName,
          message: "Database restored. QSys will restart now.",
        });
    } catch (e) {
      console.error("[admin/system/restore]", e);
      return res.status(500).json({ ok: false, error: "Restore failed." });
    }
  });

  app.post("/api/admin/system/support-bundle", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("operations.support_bundle"), (req, res) => {
    try {
      const now = new Date();
      const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
      const supportDir = path.join(baseDir, "support-bundles");
      if (!fs.existsSync(supportDir)) fs.mkdirSync(supportDir, { recursive: true });

      const health = {
        branchCode: getVisibleBranchCode(),
        branchName: getBranchName(),
        businessDate: ensureBusinessDate(db),
        activationStatus: String(refreshActivationState(db).status || ACTIVATION_STATUS_UNACTIVATED).toUpperCase(),
        port,
      };
      const settingsRows = db.prepare(`SELECT key, updatedAt FROM app_settings ORDER BY key ASC`).all();
      const backupsDir = path.join(baseDir, "backups");
      const backups = fs.existsSync(backupsDir)
        ? fs.readdirSync(backupsDir).filter((f) => /^qsys-backup-.*\.db$/i.test(f)).sort().reverse().slice(0, 10)
        : [];
      const recentAudit = db.prepare(
        `SELECT action, createdAt FROM audit_logs ORDER BY createdAt DESC LIMIT 50`
      ).all();

      const payload = {
        generatedAt: Date.now(),
        type: "QSYS_SUPPORT_BUNDLE",
        health,
        appSettingsKeys: settingsRows.map((row) => ({ key: String(row.key || ""), updatedAt: Number(row.updatedAt || 0) })),
        recentBackups: backups,
        recentAudit,
      };

      const fileName = `qsys-support-bundle-${ts}.json`;
      const filePath = path.join(supportDir, fileName);
      fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), "utf8");

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "ADMIN_SUPPORT_BUNDLE_EXPORT",
        JSON.stringify({ actor: actorFromReq(req), fileName, filePath }),
        Date.now()
      );

      return res.json({ ok: true, fileName, filePath });
    } catch (e) {
      console.error("[admin/system/support-bundle]", e);
      return res.status(500).json({ ok: false, error: "Support bundle export failed." });
    }
  });

  app.get("/api/admin/system/operations", requirePerm("SETTINGS_MANAGE"), (_req, res) => {
    try {
      return res.json({ ok: true, operations: getOperationsState() });
    } catch (e) {
      console.error("[admin/system/operations:get]", e);
      return res.status(500).json({ ok: false, error: "Failed to load operations state." });
    }
  });

  app.post("/api/admin/system/auto-backup/config", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("operations.auto_backup"), express.json(), (req, res) => {
    try {
      const enabled = !!req.body?.enabled;
      const intervalHours = normalizeAutoBackupIntervalHours(req.body?.intervalHours);
      const retentionCount = normalizeBackupRetentionCount(req.body?.retentionCount);
      setAppSetting(OPS_AUTO_BACKUP_ENABLED_KEY, enabled ? "true" : "false");
      setAppSetting(OPS_AUTO_BACKUP_INTERVAL_HOURS_KEY, String(intervalHours));
      setAppSetting(OPS_AUTO_BACKUP_RETENTION_COUNT_KEY, String(retentionCount));
      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "OPS_AUTO_BACKUP_CONFIG_UPDATE",
        JSON.stringify({ actor: actorFromReq(req), enabled, intervalHours, retentionCount }),
        Date.now()
      );
      return res.json({ ok: true, autoBackup: getOperationsState().autoBackup });
    } catch (e) {
      console.error("[admin/system/auto-backup/config]", e);
      return res.status(500).json({ ok: false, error: "Failed to save auto backup settings." });
    }
  });

  app.post("/api/admin/system/auto-backup/run", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("operations.auto_backup"), (req, res) => {
    try {
      const result = maybeRunAutoBackup("manual");
      return res.json({ ok: true, autoBackup: getOperationsState().autoBackup, result });
    } catch (e) {
      console.error("[admin/system/auto-backup/run]", e);
      return res.status(500).json({ ok: false, error: "Auto backup run failed." });
    }
  });

  app.post("/api/admin/system/integrity-check/run", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("operations.integrity_check"), (req, res) => {
    try {
      const result = runIntegrityCheck("manual", actorFromReq(req));
      return res.json({ ok: true, integrityCheck: result });
    } catch (e) {
      console.error("[admin/system/integrity-check/run]", e);
      return res.status(500).json({ ok: false, error: "Integrity check failed." });
    }
  });

  app.post("/api/admin/system/startup-self-test/run", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("operations.startup_self_test"), (req, res) => {
    try {
      const result = runStartupSelfTest("manual", actorFromReq(req));
      return res.json({ ok: true, startupSelfTest: result });
    } catch (e) {
      console.error("[admin/system/startup-self-test/run]", e);
      return res.status(500).json({ ok: false, error: "Startup self-test failed." });
    }
  });
  
  /* ---------- system: display window (Electron host) ---------- */
app.get("/api/system/display/state", requireStaffApi, (req, res) => {
  try {
    const ctrl = global.QSYS_DISPLAY;
    if (!ctrl) return res.json({ ok: true, on: false, note: "Display controller not available" });
    return res.json(ctrl.state());
  } catch (e) {
    console.error("[display/state]", e);
    res.status(500).json({ ok: false, error: "Server error" });
  }
});

app.get("/api/system/display/targets", requireStaffApi, (req, res) => {
  try {
    const ctrl = global.QSYS_DISPLAY;
    if (!ctrl || typeof ctrl.targets !== "function") {
      return res.status(400).json({ ok: false, error: "Display controller not available" });
    }
    return res.json(ctrl.targets());
  } catch (e) {
    console.error("[display/targets]", e);
    res.status(500).json({ ok: false, error: "Server error" });
  }
});

app.post("/api/system/display/open", requireStaffApi, express.json(), (req, res) => {
  try {
    const ctrl = global.QSYS_DISPLAY;
    if (!ctrl) return res.status(400).json({ ok: false, error: "Display controller not available" });
    const displayId = req.body?.displayId != null ? Number(req.body.displayId) : null;
    return res.json(ctrl.open({ displayId }));
  } catch (e) {
    console.error("[display/open]", e);
    res.status(500).json({ ok: false, error: "Server error" });
  }
});

app.post("/api/system/display/close", requireStaffApi, (req, res) => {
  try {
    const ctrl = global.QSYS_DISPLAY;
    if (!ctrl) return res.status(400).json({ ok: false, error: "Display controller not available" });
    return res.json(ctrl.close());
  } catch (e) {
    console.error("[display/close]", e);
    res.status(500).json({ ok: false, error: "Server error" });
  }
});

  function getQueueRecoveryRows({ branchCode, businessDate, groupCode, limit = 10 }) {
    const params = [branchCode, businessDate];
    let sql = `
      SELECT id, groupCode, queueNum, name, pax, status, priorityType,
             createdAtLocal, calledAt, next_calls, calledNote, seatedAt, skippedAt
      FROM queue_items
      WHERE branchCode = ?
        AND businessDate = ?
        AND status IN ('SEATED', 'SKIPPED')
    `;
    if (groupCode) {
      sql += ` AND groupCode = ?`;
      params.push(groupCode);
    }
    sql += `
      ORDER BY COALESCE(seatedAt, skippedAt, calledAt, createdAtLocal) DESC, queueNum DESC
      LIMIT ?
    `;
    params.push(Math.max(1, Math.min(25, Number(limit) || 10)));
    return db.prepare(sql).all(...params);
  }

  function getQueueWaitForecast({ branchCode, businessDate, groupCode }) {
    const avgCalledRow = db.prepare(
      `
      SELECT AVG(calledAt - createdAtLocal) AS avgMs, COUNT(*) AS sampleCount
      FROM queue_items
      WHERE branchCode = ?
        AND businessDate = ?
        AND groupCode = ?
        AND calledAt IS NOT NULL
        AND createdAtLocal IS NOT NULL
        AND calledAt >= createdAtLocal
      `
    ).get(branchCode, businessDate, groupCode) || {};
    const avgSeatedRow = db.prepare(
      `
      SELECT AVG(seatedAt - createdAtLocal) AS avgMs, COUNT(*) AS sampleCount
      FROM queue_items
      WHERE branchCode = ?
        AND businessDate = ?
        AND groupCode = ?
        AND seatedAt IS NOT NULL
        AND createdAtLocal IS NOT NULL
        AND seatedAt >= createdAtLocal
      `
    ).get(branchCode, businessDate, groupCode) || {};
    const counts = db.prepare(
      `
      SELECT
        SUM(CASE WHEN status='WAITING' THEN 1 ELSE 0 END) AS waitingCount,
        SUM(CASE WHEN status='CALLED' THEN 1 ELSE 0 END) AS calledCount
      FROM queue_items
      WHERE branchCode = ?
        AND businessDate = ?
        AND groupCode = ?
      `
    ).get(branchCode, businessDate, groupCode) || {};

    const avgWaitToCalledMinutes = Math.round((Number(avgCalledRow.avgMs || 0) / 60000) || 0);
    const avgWaitToSeatedMinutes = Math.round((Number(avgSeatedRow.avgMs || 0) / 60000) || 0);
    const waitingCount = Number(counts.waitingCount || 0);
    const calledCount = Number(counts.calledCount || 0);

    return {
      groupCode,
      waitingCount,
      calledCount,
      avgWaitToCalledMinutes: avgWaitToCalledMinutes || null,
      avgWaitToSeatedMinutes: avgWaitToSeatedMinutes || null,
      calledSampleCount: Number(avgCalledRow.sampleCount || 0),
      seatedSampleCount: Number(avgSeatedRow.sampleCount || 0),
      projectedMinutesForBacklog: avgWaitToCalledMinutes > 0 ? avgWaitToCalledMinutes * waitingCount : null,
    };
  }

  app.get("/api/staff/queue-tools", requireAuth, (req, res) => {
    try {
      const branchCode = getBranchCode();
      const businessDate = ensureBusinessDate(db);
      const groupCode = normalizeGroup(req.query.groupCode || "B");
      const features = getProvisionedFeatureMap(db, [
        "queue.recovery_tools",
        "queue.reopen_completed",
        "queue.wait_forecast",
      ]);

      const payload = { ok: true, groupCode, businessDate, features };
      if (features["queue.recovery_tools"] || features["queue.reopen_completed"]) {
        payload.recentRecoverable = getQueueRecoveryRows({ branchCode, businessDate, groupCode, limit: 12 });
      }
      if (features["queue.wait_forecast"]) {
        payload.waitForecast = getQueueWaitForecast({ branchCode, businessDate, groupCode });
      }
      return res.json(payload);
    } catch (e) {
      console.error("[staff/queue-tools]", e);
      return res.status(500).json({ ok: false, error: "Failed to load queue tools." });
    }
  });

  /* ---------- state snapshot (DISPLAY + STAFF) ---------- */
  // SECURITY ADDON: must be authenticated
  app.get("/api/state", requireAuth, (_, res) => {
    const businessDate = ensureBusinessDate(db);
    const bc = getBranchCode();

    const rows = db
      .prepare(
        `
    SELECT id, groupCode, queueNum, name, pax, status,
           priorityType, createdAtLocal, calledAt, next_calls, calledNote, seatedAt, skippedAt,
           calledByUserId, calledByName, calledStation
    FROM queue_items
    WHERE branchCode = ?
      AND businessDate = ?
      AND status IN ('WAITING','CALLED')
    ORDER BY
      CASE groupCode
          WHEN 'A' THEN 1
          WHEN 'B' THEN 2
          WHEN 'C' THEN 3
          WHEN 'D' THEN 4
          ELSE 9
      END,
      CASE WHEN (priorityType IS NOT NULL AND priorityType!='NONE') THEN 0 ELSE 1 END,
      queueNum ASC
  `
      )
      .all(bc, businessDate);

    res.json({ ok: true, branchCode: bc, branchName: getBranchName(), businessDate, rows });
  });


/* ---------- state snapshot (DISPLAY AUTHORIZED DEVICE) ---------- */
app.get("/api/display/state", requireDisplayAuth, (req, res) => {

  // Prevent caching on kiosk devices
  res.set("Cache-Control", "no-store");
  res.set("Pragma", "no-cache");

  const businessDate = ensureBusinessDate(db);
  const bc = getBranchCode();

  const rowsRaw = db
    .prepare(
      `
  SELECT id, groupCode, queueNum, name, pax, status,
         priorityType, createdAtLocal, calledAt, next_calls, calledNote, seatedAt, skippedAt,
         calledByUserId, calledByName, calledStation
  FROM queue_items
  WHERE branchCode = ?
    AND businessDate = ?
    AND status IN ('WAITING','CALLED')
  ORDER BY
    CASE groupCode
        WHEN 'A' THEN 1
        WHEN 'B' THEN 2
        WHEN 'C' THEN 3
        WHEN 'D' THEN 4
        ELSE 9
    END,
    CASE WHEN (priorityType IS NOT NULL AND priorityType!='NONE') THEN 0 ELSE 1 END,
    queueNum ASC
`
    )
    .all(bc, businessDate);

  // ---- Display mapping ----
  // Display must see priority as PA/PB/PC/PD (not just A/B/C/D)
  // and must receive a normalized 'priority' field.
  const pad2 = (n) => {
    const x = Number(n);
    if (!Number.isFinite(x)) return "";
    return String(x).padStart(2, "0");
  };

  const rows = (rowsRaw || []).map((r) => {
    const pt = String(r.priorityType || "NONE").toUpperCase();
    const isPriority = pt && pt !== "NONE";
    const baseGroup = String(r.groupCode || "").toUpperCase();
    const displayGroupCode = isPriority ? ("P" + baseGroup) : baseGroup;

    return {
      ...r,
      originalGroupCode: baseGroup,
      groupCode: displayGroupCode,
      isPriority: isPriority ? 1 : 0,
      priority: pt, // for frontend detectors
      code: `${displayGroupCode}-${pad2(r.queueNum)}`,
    };
  });

  // Version marker to confirm the running server code
  const version = "DISPLAY_STATE_PATCH_2026-01-24_DEV_A";

  res.json({ ok: true, version, branchCode: bc, branchName: getBranchName(), businessDate, rows });
});



  /* ---------- Admin: Today stats (all statuses) ---------- */
  app.get("/api/admin/stats/today", requireAuth, (_, res) => {
    try {
      const businessDate = ensureBusinessDate(db);
      const payload = computeAdminTodayStats(db, getBranchCode(), businessDate);
      res.json(payload);
    } catch (e) {
      console.error("[admin/stats/today]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- Admin: EMA(14) from daily_group_stats ---------- */
  app.get("/api/admin/stats/ema14", requireAuth, (_, res) => {
    try {
      const bc = getBranchCode();
      const alpha = 2 / (14 + 1); // 2/15
      const groups = ["P", "A", "B", "C", "D"];

      const result = {};
      for (const g of groups) {
        const rows = db
          .prepare(
            `SELECT businessDate, waitSumMinutes, waitCount
           FROM daily_group_stats
           WHERE branchCode=? AND groupCode=?
           ORDER BY businessDate DESC
           LIMIT 14`
          )
          .all(bc, g);

        // compute EMA from oldest -> newest
        const ordered = rows.slice().reverse().filter((r) => Number(r.waitCount) > 0);
        let ema = null;
        for (const r of ordered) {
          const avg = Number(r.waitSumMinutes) / Number(r.waitCount);
          if (!Number.isFinite(avg)) continue;
          ema = ema === null ? avg : alpha * avg + (1 - alpha) * ema;
        }
        result[g] = ema === null ? null : Math.round(ema * 10) / 10;
      }

      res.json({ ok: true, ema14: result, alpha });
    } catch (e) {
      console.error("[admin/stats/ema14]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- Admin: CSV exports ---------- */
  // Date helpers for Manila-based range filtering and rolling-window cutoffs.
  function manilaDayStartMs(ymd) {
    const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (!y || !mo || !d) return null;
    // Manila midnight in UTC
    return Date.UTC(y, mo - 1, d, -8, 0, 0, 0);
  }

  function manilaDayEndMs(ymd) {
    const start = manilaDayStartMs(ymd);
    if (start == null) return null;
    return start + (24 * 60 * 60 * 1000) - 1;
  }

  function manilaYmdFromMs(ms) {
    try {
      return new Date(Number(ms)).toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
    } catch {
      return "";
    }
  }

  function safeFilePart(v) {
    return String(v || "")
      .trim()
      .replace(/[^A-Za-z0-9._-]/g, "_");
  }

  function fileStampNow() {
    const ts = new Date();
    return (
      `${ts.getFullYear()}${String(ts.getMonth() + 1).padStart(2, "0")}${String(ts.getDate()).padStart(2, "0")}_` +
      `${String(ts.getHours()).padStart(2, "0")}${String(ts.getMinutes()).padStart(2, "0")}${String(ts.getSeconds()).padStart(2, "0")}`
    );
  }

  function reportFileName(reportKey, branchCode, from, to, opts) {
    const o = opts || {};
    const bc = safeFilePart(branchCode || "BRANCH");
    const rk = safeFilePart(reportKey || "report");
    const f = safeFilePart(from || "");
    const t = safeFilePart(to || "");
    const explicitScope = safeFilePart(o.scopeLabel || "");
    const scope = explicitScope || (f && t ? (f === t ? f : `${f}_to_${t}`) : (f || t || "scope"));
    const stamp = safeFilePart(o.stamp || "") || fileStampNow();
    const ext = safeFilePart(o.ext || "csv") || "csv";
    return `${bc}_${scope}_${rk}_${stamp}.${ext}`;
  }

  function formatReportGeneratedAt(ts = Date.now()) {
    try {
      return new Date(Number(ts)).toISOString();
    } catch {
      return String(ts);
    }
  }

  function actorToGeneratedBy(actor) {
    if (!actor) return "SYSTEM";
    if (typeof actor === "string") return actor;
    const name = String(actor.fullName || actor.userId || "").trim();
    const role = String(actor.roleId || "").trim();
    return role ? `${name} (${role})` : (name || "SYSTEM");
  }

  function buildReportCsv(header, rows, meta = {}) {
    const filters = {
      from: meta.from || "",
      to: meta.to || "",
      scopeLabel: meta.scopeLabel || "",
    };
    if (meta.sinceMs) filters.sinceMs = Number(meta.sinceMs);
    if (meta.waitRef) filters.waitRef = String(meta.waitRef);
    const metadataRows = [
      ["metaKey", "metaValue"],
      ["generatedAt", formatReportGeneratedAt(meta.generatedAt || Date.now())],
      ["generatedBy", actorToGeneratedBy(meta.generatedBy)],
      ["branchCode", String(meta.branchCode || "")],
      ["reportKey", String(meta.reportKey || "")],
      ["filters", JSON.stringify(filters)],
      [],
    ];
    return rowsToCsv([], [...metadataRows, header, ...rows]);
  }

  function buildSectionedReportCsv(sectionRows, meta = {}) {
    const metadataRows = [
      ["metaKey", "metaValue"],
      ["generatedAt", formatReportGeneratedAt(meta.generatedAt || Date.now())],
      ["generatedBy", actorToGeneratedBy(meta.generatedBy)],
      ["branchCode", String(meta.branchCode || "")],
      ["reportKey", String(meta.reportKey || "")],
      ["filters", JSON.stringify({
        from: meta.from || "",
        to: meta.to || "",
        scopeLabel: meta.scopeLabel || "",
        sinceMs: meta.sinceMs || null,
        waitRef: meta.waitRef || "",
      })],
      [],
    ];
    return rowsToCsv([], [...metadataRows, ...sectionRows]);
  }

  function getDailySummaryRowsWithFallback(branchCode, from, to, sinceMs) {
    let effectiveFrom = from;
    if (sinceMs) {
      const sinceYmd = manilaYmdFromMs(sinceMs);
      if (sinceYmd && sinceYmd > effectiveFrom) effectiveFrom = sinceYmd;
    }

    const hasTimestamp = tableHasColumn(db, "queue_items", "timestamp");
    const createdExpr = hasTimestamp ? "COALESCE(timestamp, createdAtLocal)" : "createdAtLocal";
    const sinceSql = sinceMs ? ` AND ${createdExpr} >= ?` : "";
    const baseParams = sinceMs
      ? [branchCode, effectiveFrom, to, sinceMs]
      : [branchCode, effectiveFrom, to];

    let rows = db
      .prepare(
        `SELECT businessDate, groupCode, registeredCount, calledCount, seatedCount, skippedCount,
                overrideCalledCount, waitSumMinutes, waitCount
         FROM daily_group_stats
         WHERE branchCode=? AND businessDate BETWEEN ? AND ?
         ORDER BY businessDate ASC,
           CASE groupCode WHEN 'P' THEN 0 WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 WHEN 'D' THEN 4 ELSE 9 END`
      )
      .all(branchCode, effectiveFrom, to);

    if (rows.length) {
      // Normalize Avg Wait to created -> seated (to match Daily Summary definition).
      const waitRows = db
        .prepare(
          `SELECT
             businessDate,
             groupCode,
             SUM(
               CASE
                 WHEN seatedAt IS NOT NULL AND createdAtLocal IS NOT NULL AND seatedAt >= createdAtLocal
                 THEN (seatedAt - createdAtLocal) / 60000.0
                 ELSE 0
               END
             ) AS waitSumMinutes,
             SUM(
               CASE
                 WHEN seatedAt IS NOT NULL AND createdAtLocal IS NOT NULL AND seatedAt >= createdAtLocal
                 THEN 1
                 ELSE 0
               END
             ) AS waitCount
           FROM queue_items
           WHERE branchCode=? AND businessDate BETWEEN ? AND ?
             ${sinceSql}
           GROUP BY businessDate, groupCode`
        )
        .all(...baseParams);
      const waitMap = new Map();
      for (const w of waitRows) {
        waitMap.set(`${w.businessDate}__${w.groupCode}`, {
          waitSumMinutes: Number(w.waitSumMinutes || 0),
          waitCount: Number(w.waitCount || 0),
        });
      }
      rows = rows.map((r) => {
        const w = waitMap.get(`${r.businessDate}__${r.groupCode}`);
        if (!w) return { ...r, waitSumMinutes: 0, waitCount: 0 };
        return { ...r, waitSumMinutes: w.waitSumMinutes, waitCount: w.waitCount };
      });
      return { effectiveFrom, rows };
    }

    rows = db
      .prepare(
        `SELECT
           businessDate,
           groupCode,
           COUNT(*) AS registeredCount,
           SUM(CASE WHEN calledAt IS NOT NULL THEN 1 ELSE 0 END) AS calledCount,
           SUM(CASE WHEN UPPER(COALESCE(status,''))='SEATED' THEN 1 ELSE 0 END) AS seatedCount,
           SUM(CASE WHEN UPPER(COALESCE(status,''))='SKIPPED' THEN 1 ELSE 0 END) AS skippedCount,
            0 AS overrideCalledCount,
            SUM(
              CASE
                WHEN seatedAt IS NOT NULL AND createdAtLocal IS NOT NULL AND seatedAt >= createdAtLocal
                THEN (seatedAt - createdAtLocal) / 60000.0
                ELSE 0
              END
            ) AS waitSumMinutes,
            SUM(
              CASE
                WHEN seatedAt IS NOT NULL AND createdAtLocal IS NOT NULL AND seatedAt >= createdAtLocal
                THEN 1
                ELSE 0
              END
           ) AS waitCount
         FROM queue_items
         WHERE branchCode=? AND businessDate BETWEEN ? AND ?
         ${sinceSql}
         GROUP BY businessDate, groupCode
         ORDER BY businessDate ASC,
           CASE groupCode WHEN 'P' THEN 0 WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 WHEN 'D' THEN 4 ELSE 9 END`
      )
      .all(...baseParams);

    return { effectiveFrom, rows };
  }

  function buildDailyEmaLookup(historyRows) {
    const alpha = 2 / (14 + 1);
    const grouped = new Map();
    const lookup = new Map();

    for (const r of historyRows || []) {
      const g = String(r.groupCode || "").trim();
      const d = String(r.businessDate || "").trim();
      if (!g || !d) continue;
      if (!grouped.has(g)) grouped.set(g, []);
      grouped.get(g).push(r);
    }

    for (const [g, rows] of grouped.entries()) {
      rows.sort((a, b) => String(a.businessDate).localeCompare(String(b.businessDate)));
      let ema = null;
      for (const r of rows) {
        const avg = r.waitCount && Number(r.waitCount) > 0
          ? Number(r.waitSumMinutes) / Number(r.waitCount)
          : null;
        ema = avg === null ? ema : (ema === null ? avg : alpha * avg + (1 - alpha) * ema);
        lookup.set(`${r.businessDate}__${g}`, ema);
      }
    }

    return lookup;
  }

  // Raw ticket export with optional rolling-window filter (sinceMs/sinceHours).
  app.get("/api/admin/reports/tickets", requirePerm("REPORT_EXPORT_CSV"), (req, res) => {
    try {
      const bc = getBranchCode();
      const from = String(req.query.from || "").trim();
      const to = String(req.query.to || "").trim();
      if (!from || !to) return res.status(400).json({ ok: false, error: "from/to required" });
      const sinceMs = parseSinceMs(req);
      const hasTimestamp = tableHasColumn(db, "queue_items", "timestamp");
      const createdExpr = hasTimestamp ? "COALESCE(timestamp, createdAtLocal)" : "createdAtLocal";
      const sinceSql = sinceMs ? ` AND ${createdExpr} >= ?` : "";
      const params = sinceMs ? [bc, from, to, sinceMs] : [bc, from, to];

      const rows = db
        .prepare(
          `SELECT id, branchCode, businessDate, groupCode, queueNum, priorityType, name, pax, status,
              createdAtLocal, calledAt, next_calls, calledNote, seatedAt, skippedAt
       FROM queue_items
       WHERE branchCode=? AND businessDate BETWEEN ? AND ?
       ${sinceSql}
       ORDER BY businessDate ASC,
         CASE groupCode WHEN 'P' THEN 0 WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 WHEN 'D' THEN 4 ELSE 9 END,
         queueNum ASC`
        )
        .all(...params);

      function fmtTs(ms) {
        if (ms === null || ms === undefined || ms === "") return "";
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return "";
        return new Date(n).toLocaleString("en-PH", {
          timeZone: "Asia/Manila",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: true,
        });
      }

      function minsDiff(startMs, endMs) {
        const s = Number(startMs);
        const e = Number(endMs);
        if (!Number.isFinite(s) || !Number.isFinite(e) || s <= 0 || e <= 0) return "";
        const mins = (e - s) / 60000;
        if (!Number.isFinite(mins) || mins < 0) return "";
        return Math.round(mins * 10) / 10;
      }

      function timesCalled(row) {
        if (!row || !row.calledAt) return 0;
        const next = String(row.next_calls || "").trim();
        if (!next) return 1;
        const extra = next.split(",").map((s) => s.trim()).filter(Boolean).length;
        return 1 + extra;
      }

      return res.json({
        ok: true,
        branchCode: bc,
        from,
        to,
        rows: rows.map((r) => ({
          schemaVersion: 1,
          branchCode: r.branchCode,
          businessDate: r.businessDate,
          ticketId: r.id,
          groupCode: r.groupCode,
          queueNum: r.queueNum,
          priorityType: r.priorityType,
          name: r.name,
          pax: r.pax,
          status: r.status,
          createdAtLocalHuman: fmtTs(r.createdAtLocal),
          calledAtHuman: fmtTs(r.calledAt),
          timesCalled: timesCalled(r),
          nextCalls: String(r.next_calls || "").trim(),
          seatedAtHuman: fmtTs(r.seatedAt),
          skippedAtHuman: fmtTs(r.skippedAt),
          calledNote: r.calledNote ?? "",
          waitMinsToCalled: minsDiff(r.createdAtLocal, r.calledAt),
          waitMinsToSeated: minsDiff(r.createdAtLocal, r.seatedAt),
        })),
      });
    } catch (e) {
      console.error("[reports/tickets.json]", e);
      return res.status(500).json({ ok: false, error: "Server error" });
    }
  });

  app.get("/api/admin/reports/tickets.csv", requirePerm("REPORT_EXPORT_CSV"), (req, res) => {
    try {
      const bc = getBranchCode();
      const from = String(req.query.from || "").trim();
      const to = String(req.query.to || "").trim();
      const scopeLabel = String(req.query.scopeLabel || "").trim();
      if (!from || !to) return res.status(400).send("from/to required");
      const sinceMs = parseSinceMs(req);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${reportFileName("tickets", bc, from, to, { scopeLabel })}"`);
      res.send(buildTicketsCsvForRange(from, to, sinceMs, { scopeLabel, generatedBy: actorFromReq(req) }));
    } catch (e) {
      console.error("[reports/tickets]", e);
      res.status(500).send("Server error");
    }
  });

  function queryAuditRowsForRange(from, to, sinceMs) {
    let fromMs = manilaDayStartMs(from);
    const toMs = manilaDayEndMs(to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) throw new Error("invalid from/to");
    if (sinceMs) fromMs = Math.max(fromMs, sinceMs);
    return db.prepare(
      `SELECT action, payload, createdAt
       FROM audit_logs
       WHERE createdAt BETWEEN ? AND ?
       ORDER BY createdAt ASC`
    ).all(fromMs, toMs);
  }

  function buildAuditLogsCsvForRange(from, to, sinceMs, opts = {}) {
    const bc = getBranchCode();
    const rows = queryAuditRowsForRange(from, to, sinceMs);
    const header = ["schemaVersion", "branchCode", "createdAt", "action", "userId", "fullName", "roleId", "businessDate", "payloadJson"];
    const outRows = [];
    for (const r of rows) {
      let actor = null;
      let biz = "";
      try {
        const p = JSON.parse(r.payload || "{}");
        actor = p && p.actor ? p.actor : null;
        if (p.businessDate) biz = String(p.businessDate);
      } catch {}
      outRows.push([
        1,
        bc,
        r.createdAt,
        r.action,
        actor?.userId || "",
        actor?.fullName || "",
        actor?.roleId || "",
        biz,
        r.payload,
      ]);
    }
    return buildReportCsv(header, outRows, {
      reportKey: "audit_logs",
      branchCode: bc,
      from,
      to,
      sinceMs,
      scopeLabel: opts.scopeLabel || "",
      generatedBy: opts.generatedBy || "SYSTEM_UPLOAD",
    });
  }

  function buildStructuredAuditExportCsvForRange(from, to, sinceMs, opts = {}) {
    const bc = getBranchCode();
    const rows = queryAuditRowsForRange(from, to, sinceMs);
    const header = [
      "schemaVersion",
      "branchCode",
      "createdAt",
      "action",
      "actorName",
      "actorRole",
      "businessDate",
      "installId",
      "licenseId",
      "reportKey",
      "targetFile",
      "error",
      "reason",
      "payloadJson",
    ];
    const outRows = rows.map((r) => {
      let payload = {};
      try { payload = JSON.parse(r.payload || "{}"); } catch {}
      const actor = payload && payload.actor ? payload.actor : null;
      return [
        1,
        bc,
        r.createdAt,
        r.action,
        actor?.fullName || actor?.userId || "",
        actor?.roleId || "",
        String(payload.businessDate || ""),
        String(payload.installId || payload.previousInstallId || ""),
        String(payload.licenseId || ""),
        String(payload.reportKey || ""),
        String(payload.fileName || payload.filePath || payload.exportPath || ""),
        String(payload.error || ""),
        String(payload.reason || payload.previousStatus || ""),
        r.payload,
      ];
    });
    return buildReportCsv(header, outRows, {
      reportKey: "audit_export",
      branchCode: bc,
      from,
      to,
      sinceMs,
      scopeLabel: opts.scopeLabel || "",
      generatedBy: opts.generatedBy || "SYSTEM_UPLOAD",
    });
  }

  // Audit export includes actor columns and filters by actual audit timestamp.
  app.get("/api/admin/reports/audit_logs.csv", requirePerm("AUDIT_VIEW"), (req, res) => {
    try {
      const bc = getBranchCode();
      const from = String(req.query.from || "").trim();
      const to = String(req.query.to || "").trim();
      const scopeLabel = String(req.query.scopeLabel || "").trim();
      if (!from || !to) return res.status(400).send("from/to required");
      const sinceMs = parseSinceMs(req);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${reportFileName("audit_logs", bc, from, to, { scopeLabel })}"`);
      res.send(buildAuditLogsCsvForRange(from, to, sinceMs, { scopeLabel, generatedBy: actorFromReq(req) }));
    } catch (e) {
      console.error("[reports/audit]", e);
      res.status(500).send("Server error");
    }
  });

  app.get("/api/admin/reports/audit_export.csv", requirePerm("AUDIT_VIEW"), requireProvisionedFeatureApi("reporting.audit_export"), (req, res) => {
    try {
      const bc = getBranchCode();
      const from = String(req.query.from || "").trim();
      const to = String(req.query.to || "").trim();
      const scopeLabel = String(req.query.scopeLabel || "").trim();
      if (!from || !to) return res.status(400).send("from/to required");
      const sinceMs = parseSinceMs(req);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${reportFileName("audit_export", bc, from, to, { scopeLabel })}"`);
      res.send(buildStructuredAuditExportCsvForRange(from, to, sinceMs, {
        scopeLabel,
        generatedBy: actorFromReq(req),
      }));
    } catch (e) {
      console.error("[reports/audit_export]", e);
      res.status(500).send("Server error");
    }
  });

  // Daily rollup export from pre-aggregated stats table.
  app.get("/api/admin/reports/daily_summary", requirePerm("REPORT_EXPORT_CSV"), (req, res) => {
    try {
      const bc = getBranchCode();
      const from = String(req.query.from || "").trim();
      const to = String(req.query.to || "").trim();
      if (!from || !to) return res.status(400).json({ ok: false, error: "from/to required" });
      const sinceMs = parseSinceMs(req);
      const { effectiveFrom, rows } = getDailySummaryRowsWithFallback(bc, from, to, sinceMs);

      const emaFrom = addDaysYmd(effectiveFrom, -13);
      const emaHistory = getDailySummaryRowsWithFallback(bc, emaFrom, to, null).rows;
      const emaLookup = buildDailyEmaLookup(emaHistory);
      const outRows = [];
      for (const r of rows) {
        const avg = r.waitCount && r.waitCount > 0 ? Number(r.waitSumMinutes) / Number(r.waitCount) : null;
        const ema = emaLookup.get(`${r.businessDate}__${r.groupCode}`);
        outRows.push({
          schemaVersion: 1,
          branchCode: bc,
          businessDate: r.businessDate,
          groupCode: r.groupCode,
          registeredCount: Number(r.registeredCount || 0),
          calledCount: Number(r.calledCount || 0),
          seatedCount: Number(r.seatedCount || 0),
          skippedCount: Number(r.skippedCount || 0),
          overrideCalledCount: Number(r.overrideCalledCount || 0),
          avgWaitMinutes: avg === null ? "" : Math.round(avg),
          ema14WaitMinutes: ema === null ? "" : Math.round(ema),
        });
      }
      return res.json({ ok: true, branchCode: bc, from: effectiveFrom, to, rows: outRows });
    } catch (e) {
      console.error("[reports/daily_summary.json]", e);
      return res.status(500).json({ ok: false, error: "Server error" });
    }
  });

  app.get("/api/admin/reports/daily_summary.csv", requirePerm("REPORT_EXPORT_CSV"), (req, res) => {
    try {
      const bc = getBranchCode();
      const from = String(req.query.from || "").trim();
      const to = String(req.query.to || "").trim();
      const scopeLabel = String(req.query.scopeLabel || "").trim();
      if (!from || !to) return res.status(400).send("from/to required");
      const sinceMs = parseSinceMs(req);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${reportFileName("daily_summary", bc, from, to, { scopeLabel })}"`);
      res.send(buildDailySummaryCsvForRange(from, to, sinceMs, { scopeLabel, generatedBy: actorFromReq(req) }));
    } catch (e) {
      console.error("[reports/daily_summary]", e);
      res.status(500).send("Server error");
    }
  });

  app.post("/api/admin/reports/daily_summary.pdf", requirePerm("REPORT_EXPORT_CSV"), requireProvisionedFeatureApi("reporting.pdf_daily_summary"), express.json(), async (req, res) => {
    let pdfWin = null;
    try {
      let dialog, BrowserWindow;
      try {
        const electron = require("electron");
        dialog = electron.dialog;
        BrowserWindow = electron.BrowserWindow;
      } catch {
        return res.status(400).json({ ok: false, error: "PDF export requires Electron." });
      }
      if (!dialog || !BrowserWindow) {
        return res.status(400).json({ ok: false, error: "Electron PDF export is not available." });
      }

      const bc = getBranchCode();
      const from = String(req.body?.from || "").trim();
      const to = String(req.body?.to || "").trim();
      const scopeLabel = String(req.body?.scopeLabel || "").trim();
      const sinceMs = Number(req.body?.sinceMs || 0) || null;
      if (!from || !to) {
        return res.status(400).json({ ok: false, error: "from/to required" });
      }

      const reportsDir = path.join(baseDir, "reports");
      if (!fs.existsSync(reportsDir)) fs.mkdirSync(reportsDir, { recursive: true });
      const defaultPath = path.join(
        reportsDir,
        reportFileName("daily_summary", bc, from, to, { scopeLabel, ext: "pdf" }),
      );

      const wins = BrowserWindow.getAllWindows ? BrowserWindow.getAllWindows() : [];
      const adminWin = wins.find((w) => {
        try {
          const url = w.webContents && w.webContents.getURL ? w.webContents.getURL() : "";
          return String(url).includes("/admin") || String(url).includes("admin.html");
        } catch {
          return false;
        }
      }) || (BrowserWindow.getFocusedWindow ? BrowserWindow.getFocusedWindow() : null) || null;

      const saveResult = await dialog.showSaveDialog(adminWin || undefined, {
        title: "Save Daily Summary PDF",
        defaultPath,
        filters: [{ name: "PDF Files", extensions: ["pdf"] }],
      });
      if (saveResult.canceled || !String(saveResult.filePath || "").trim()) {
        return res.json({ ok: true, canceled: true });
      }

      const html = buildDailySummaryHtmlForRange(from, to, sinceMs, {
        scopeLabel,
        generatedBy: actorFromReq(req),
      });
      pdfWin = new BrowserWindow({
        show: false,
        width: 1200,
        height: 900,
        webPreferences: {
          sandbox: false,
        },
      });
      await pdfWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      const pdfData = await pdfWin.webContents.printToPDF({
        printBackground: true,
        pageSize: "A4",
        marginsType: 1,
        landscape: false,
        preferCSSPageSize: true,
      });
      fs.writeFileSync(saveResult.filePath, pdfData);

      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "REPORT_DAILY_SUMMARY_PDF_EXPORT",
        JSON.stringify({
          actor: actorFromReq(req),
          branchCode: bc,
          from,
          to,
          scopeLabel,
          sinceMs,
          filePath: saveResult.filePath,
          sizeBytes: pdfData.length,
        }),
        Date.now(),
      );

      return res.json({
        ok: true,
        filePath: saveResult.filePath,
        fileName: path.basename(saveResult.filePath),
        sizeBytes: pdfData.length,
      });
    } catch (e) {
      console.error("[reports/daily_summary.pdf]", e);
      return res.status(500).json({ ok: false, error: "Failed to export Daily Summary PDF." });
    } finally {
      try { if (pdfWin && !pdfWin.isDestroyed()) pdfWin.close(); } catch {}
    }
  });

  /* ---------- Admin: Custom Summary (JSON + CSV) ---------- */

  function pad2(n){ return String(Number(n||0)).padStart(2,"0"); }

  function baseGroupFromRow(r){
    // For priority tickets, we still bucket by pax so they fall under A/B/C/D
    return computeGroupCode({ priorityType: "NONE", pax: r.pax });
  }

  function safeNum(v){ const n = Number(v); return Number.isFinite(n) ? n : 0; }

  function avgMins(sumMs, n){
    if (!n) return 0;
    return Math.round((sumMs / n) / 60000);
  }

  // Shared rolling-window parser used by all report endpoints.
  function parseSinceMs(req){
    const q = req.query || {};
    const sinceMs = q.sinceMs != null ? Number(q.sinceMs) : null;
    if (Number.isFinite(sinceMs) && sinceMs > 0) return sinceMs;
    const sinceHours = q.sinceHours != null ? Number(q.sinceHours) : null;
    if (Number.isFinite(sinceHours) && sinceHours > 0) {
      return Date.now() - (sinceHours * 3600 * 1000);
    }
    return null;
  }

  // Computes A/B/C/D custom summary rows used by JSON preview and CSV export.
  function buildCustomSummary(from, to, sinceMs){
    const bc = getBranchCode();

    // Some deployments store server-side `timestamp`, others only `createdAtLocal`.
    const hasTimestamp = tableHasColumn(db, "queue_items", "timestamp");
    const createdExpr = hasTimestamp ? "COALESCE(timestamp, createdAtLocal)" : "createdAtLocal";

    const params = [bc, from, to];
    let sinceSql = "";
    if (sinceMs) {
      sinceSql = ` AND ${createdExpr} >= ? `;
      params.push(sinceMs);
    }

    const rows = db.prepare(`
      SELECT id, groupCode, pax, priorityType, status,
             createdAtLocal, ${hasTimestamp ? "timestamp" : "NULL AS timestamp"},
             calledAt, seatedAt
      FROM queue_items
      WHERE branchCode=? AND businessDate BETWEEN ? AND ?
      ${sinceSql}
    `).all(...params);

    const groups = { A:null, B:null, C:null, D:null };
    for (const g of Object.keys(groups)){
      groups[g] = {
        groupCode: g,
        waitlistCount: 0,          // total reservations (groups)
        totalPax: 0,               // total pax reserved
        priorityCount: 0,          // total priority reservations
        seatedCount: 0,            // seated count - group
        seatedPax: 0,              // seated count - total pax count
        _sumToCalledMs: 0,
        _nToCalled: 0,
        _sumToSeatedMs: 0,
        _nToSeated: 0,
      };
    }

    for (const r of rows){
      const g = baseGroupFromRow(r); // A/B/C/D
      const bucket = groups[g];
      if (!bucket) continue;

      bucket.waitlistCount += 1;
      bucket.totalPax += safeNum(r.pax);

      const pri = normalizePriority(r.priorityType);
      if (pri !== "NONE") bucket.priorityCount += 1;

      const createdMs = safeNum(r.timestamp) || safeNum(r.createdAtLocal);
      const calledMs = safeNum(r.calledAt);
      const seatedMs = safeNum(r.seatedAt);

      if (calledMs && createdMs && calledMs >= createdMs){
        bucket._sumToCalledMs += (calledMs - createdMs);
        bucket._nToCalled += 1;
      }
      if (seatedMs && createdMs && seatedMs >= createdMs){
        bucket.seatedCount += 1;
        bucket.seatedPax += safeNum(r.pax);
        bucket._sumToSeatedMs += (seatedMs - createdMs);
        bucket._nToSeated += 1;
      }
    }

    // finalize averages + totals
    const outRows = [];
    let paxOverall = 0;
    let priorityTotal = 0;

    for (const g of ["A","B","C","D"]){
      const b = groups[g];
      b.avgToCalledMins = avgMins(b._sumToCalledMs, b._nToCalled);
      b.avgToSeatedMins = avgMins(b._sumToSeatedMs, b._nToSeated);

      paxOverall += b.totalPax;
      priorityTotal += b.priorityCount;

      // remove internals
      delete b._sumToCalledMs; delete b._nToCalled;
      delete b._sumToSeatedMs; delete b._nToSeated;

      outRows.push(b);
    }

    return { rows: outRows, paxOverall, priorityTotal, branchCode: bc, from, to, sinceMs: sinceMs || null };
  }

  app.get("/api/admin/reports/custom_summary", requirePerm("REPORT_EXPORT_CSV"), (req, res) => {
    try {
      const from = String(req.query.from || "").trim();
      const to = String(req.query.to || "").trim();
      if (!from || !to) return res.status(400).json({ ok:false, error:"from/to required" });

      const sinceMs = parseSinceMs(req);
      const result = buildCustomSummary(from, to, sinceMs);

      res.json({ ok:true, ...result });
    } catch (e) {
      console.error("[reports/custom_summary]", e);
      res.status(500).json({ ok:false, error:"Server error." });
    }
  });

  app.get("/api/admin/reports/custom_summary.csv", requirePerm("REPORT_EXPORT_CSV"), (req, res) => {
    try {
      const from = String(req.query.from || "").trim();
      const to = String(req.query.to || "").trim();
      const scopeLabel = String(req.query.scopeLabel || "").trim();
      if (!from || !to) return res.status(400).send("from/to required");

      const sinceMs = parseSinceMs(req);
      const bc = getBranchCode();
      const fn = reportFileName("custom_summary", bc, from, to, { scopeLabel });

      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${fn}"`);
      res.send(buildCustomSummaryCsvForRange(from, to, sinceMs, { scopeLabel, generatedBy: actorFromReq(req) }));
    } catch (e) {
      console.error("[reports/custom_summary.csv]", e);
      res.status(500).send("Server error");
    }
  });


  
/* ---------- Admin: Report Summary (JSON + CSV) ---------- */
function parseWaitRef(str){
  const s = String(str || "").trim();
  if (!s) return { type: "hours", value: 2 };
  const m = s.match(/^(hours|days)\s*:\s*(\d+)$/i);
  if (!m) return { type: "hours", value: 2 };
  const type = m[1].toLowerCase();
  const valueRaw = parseInt(m[2], 10) || 2;
  const value = type === "hours" ? Math.max(1, Math.min(48, valueRaw)) : Math.max(1, Math.min(60, valueRaw));
  return { type, value };
}

function ymdToDate(ymd){
  const parts = String(ymd||"").split("-");
  if (parts.length !== 3) return null;
  const Y = parseInt(parts[0],10), M = parseInt(parts[1],10), D = parseInt(parts[2],10);
  if (!Y || !M || !D) return null;
  // Manila midnight -> UTC = -8
  return new Date(Date.UTC(Y, M-1, D, -8, 0, 0, 0));
}
function dateToYmd(dt){
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth()+1).padStart(2,"0");
  const d = String(dt.getUTCDate()).padStart(2,"0");
  return `${y}-${m}-${d}`;
}
function addDaysYmd(ymd, deltaDays){
  const dt = ymdToDate(ymd);
  if (!dt) return ymd;
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dateToYmd(dt);
}

// Computes multi-section report summary (waitlist, seated, avg wait, pax, priority).
function computeReportSummary(db, branchCode, fromYmd, toYmd, waitRef, sinceMs){
  const from = String(fromYmd || "").trim();
  const to = String(toYmd || "").trim();
  if (!from || !to) throw new Error("from/to required");
  const hasTimestamp = tableHasColumn(db, "queue_items", "timestamp");
  const createdExpr = hasTimestamp ? "COALESCE(timestamp, createdAtLocal)" : "createdAtLocal";
  const hasSince = Number.isFinite(Number(sinceMs)) && Number(sinceMs) > 0;
  const sinceSql = hasSince ? ` AND ${createdExpr} >= ?` : "";
  const withSince = (params) => (hasSince ? [...params, Number(sinceMs)] : params);

  const bucketCase = `
    CASE
      WHEN pax <= 1 THEN '1'
      WHEN pax BETWEEN 2 AND 3 THEN '2-3'
      WHEN pax BETWEEN 4 AND 5 THEN '4-5'
      ELSE '6+'
    END
  `;

  const waitlist = db.prepare(`
    SELECT groupCode, ${bucketCase} AS paxBucket, COUNT(*) AS count
    FROM queue_items
    WHERE branchCode = ?
      AND businessDate BETWEEN ? AND ?
      AND UPPER(status) = 'WAITING'
      ${sinceSql}
    GROUP BY groupCode, paxBucket
    ORDER BY groupCode, paxBucket
  `).all(...withSince([branchCode, from, to]));

  const seatedCounts = db.prepare(`
    SELECT groupCode, ${bucketCase} AS paxBucket, COUNT(*) AS count
    FROM queue_items
    WHERE branchCode = ?
      AND businessDate BETWEEN ? AND ?
      AND UPPER(status) = 'SEATED'
      ${sinceSql}
    GROUP BY groupCode, paxBucket
    ORDER BY groupCode, paxBucket
  `).all(...withSince([branchCode, from, to]));

  const paxByGroup = db.prepare(`
    SELECT groupCode, SUM(COALESCE(pax,0)) AS paxTotal
    FROM queue_items
    WHERE branchCode = ?
      AND businessDate BETWEEN ? AND ?
      AND UPPER(status) <> 'SKIPPED'
      ${sinceSql}
    GROUP BY groupCode
    ORDER BY groupCode
  `).all(...withSince([branchCode, from, to]));

  const paxOverallRow = db.prepare(`
    SELECT SUM(COALESCE(pax,0)) AS paxOverall
    FROM queue_items
    WHERE branchCode = ?
      AND businessDate BETWEEN ? AND ?
      AND UPPER(status) <> 'SKIPPED'
      ${sinceSql}
  `).get(...withSince([branchCode, from, to])) || {};
  const paxOverall = Number(paxOverallRow.paxOverall || 0);

  const prByGroup = db.prepare(`
    SELECT groupCode, COUNT(*) AS priorityCount
    FROM queue_items
    WHERE branchCode = ?
      AND businessDate BETWEEN ? AND ?
      AND UPPER(status) <> 'SKIPPED'
      AND UPPER(COALESCE(priorityType,'NONE')) <> 'NONE'
      ${sinceSql}
    GROUP BY groupCode
    ORDER BY groupCode
  `).all(...withSince([branchCode, from, to]));

  const prTotalRow = db.prepare(`
    SELECT COUNT(*) AS priorityTotal
    FROM queue_items
    WHERE branchCode = ?
      AND businessDate BETWEEN ? AND ?
      AND UPPER(status) <> 'SKIPPED'
      AND UPPER(COALESCE(priorityType,'NONE')) <> 'NONE'
      ${sinceSql}
  `).get(...withSince([branchCode, from, to])) || {};
  const priorityTotal = Number(prTotalRow.priorityTotal || 0);

  const nowMs = Date.now();
  let avgWaitRows = [];
  if (waitRef.type === "hours") {
    const since = nowMs - (waitRef.value * 60 * 60 * 1000);
    avgWaitRows = db.prepare(`
      SELECT groupCode,
             AVG((seatedAt - createdAtLocal)/60000.0) AS avgWaitMins,
             COUNT(*) AS sampleSize
      FROM queue_items
      WHERE branchCode = ?
        AND UPPER(status) = 'SEATED'
        AND createdAtLocal IS NOT NULL
        AND seatedAt IS NOT NULL
        AND seatedAt >= ?
        ${sinceSql}
      GROUP BY groupCode
      ORDER BY groupCode
    `).all(...withSince([branchCode, since]));
  } else {
    const refFrom = addDaysYmd(to, -(waitRef.value - 1));
    avgWaitRows = db.prepare(`
      SELECT groupCode,
             AVG((seatedAt - createdAtLocal)/60000.0) AS avgWaitMins,
             COUNT(*) AS sampleSize
      FROM queue_items
      WHERE branchCode = ?
        AND UPPER(status) = 'SEATED'
        AND createdAtLocal IS NOT NULL
        AND seatedAt IS NOT NULL
        AND businessDate BETWEEN ? AND ?
        ${sinceSql}
      GROUP BY groupCode
      ORDER BY groupCode
    `).all(...withSince([branchCode, refFrom, to]));
  }

  return {
    ok: true,
    branchCode,
    from,
    to,
    waitRef,
    waitlist,
    seatedCounts,
    avgWait: avgWaitRows.map(r => ({
      groupCode: r.groupCode,
      avgWaitMins: r.avgWaitMins == null ? null : Number(r.avgWaitMins),
      sampleSize: Number(r.sampleSize || 0)
    })),
    pax: {
      byGroup: paxByGroup.map(r => ({ groupCode: r.groupCode, paxTotal: Number(r.paxTotal || 0) })),
      overall: paxOverall
    },
    priority: {
      total: priorityTotal,
      byGroup: prByGroup.map(r => ({ groupCode: r.groupCode, priorityCount: Number(r.priorityCount || 0) }))
    }
  };
}

function csvSafePaxBucket(bucket){
  const b = String(bucket || "");
  if (b === "2-3" || b === "4-5") return `="${b}"`;
  return b;
}

// JSON summary endpoint used by on-screen reports preview.
app.get("/api/admin/reports/summary", requirePerm("REPORT_EXPORT_CSV"), (req, res) => {
  try {
    const bc = getBranchCode();
    const from = String(req.query.from || "").trim();
    const to = String(req.query.to || "").trim();
    const waitRef = parseWaitRef(req.query.waitRef);
    const sinceMs = parseSinceMs(req);
    const out = computeReportSummary(db, bc, from, to, waitRef, sinceMs);
    res.json(Object.assign({ ok: true }, out));
  } catch (e) {
    console.error("[reports/summary]", e);
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// CSV summary endpoint with sectioned layout for spreadsheet consumption.
app.get("/api/admin/reports/summary.csv", requirePerm("REPORT_EXPORT_CSV"), (req, res) => {
  try {
    const bc = getBranchCode();
    const from = String(req.query.from || "").trim();
    const to = String(req.query.to || "").trim();
    const scopeLabel = String(req.query.scopeLabel || "").trim();
    const waitRef = parseWaitRef(req.query.waitRef);
    const sinceMs = parseSinceMs(req);
    const out = computeReportSummary(db, bc, from, to, waitRef, sinceMs);

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${reportFileName("report_summary", bc, from, to, { scopeLabel })}"`);
    res.send(buildReportSummaryCsvForRange(from, to, waitRef, sinceMs, { scopeLabel, generatedBy: actorFromReq(req) }));
  } catch (e) {
    console.error("[reports/summary.csv]", e);
    res.status(500).send("Server error");
  }
});

/* ---------- Admin: Upload / Sync (Google Drive via Service Account or OAuth) ---------- */
  function base64UrlEncode(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
    return buf
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  }

  function getDefaultOAuthRedirectUri() {
    return `http://127.0.0.1:${port}/api/admin/gdrive/oauth/callback`;
  }

  function normalizeDriveFolderId(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    const m1 = s.match(/\/folders\/([A-Za-z0-9_-]+)/i);
    if (m1 && m1[1]) return m1[1];
    const m2 = s.match(/[?&]id=([A-Za-z0-9_-]+)/i);
    if (m2 && m2[1]) return m2[1];
    const m3 = s.match(/^([A-Za-z0-9_-]{10,})$/);
    if (m3 && m3[1]) return m3[1];
    return s.replace(/[?#].*$/, "");
  }

  function resolveDriveConfig(overrides = null) {
    const ov = overrides && typeof overrides === "object" ? overrides : {};
    const authModeRaw =
      String(ov.authMode || "").trim() ||
      String(process.env.GDRIVE_AUTH_MODE || "").trim() ||
      String(getAppSetting("gdrive.authMode") || "").trim() ||
      "service_account";
    const authMode = authModeRaw === "oauth" ? "oauth" : "service_account";

    const folderFromEnv =
      String(process.env.GDRIVE_FOLDER_ID || "").trim() ||
      String(process.env.GOOGLE_DRIVE_FOLDER_ID || "").trim();
    const folderFromSettings = String(getAppSetting("gdrive.folderId") || "").trim();
    const folderFromReq = normalizeDriveFolderId(ov.folderId || "");
    const folderId = folderFromReq || normalizeDriveFolderId(folderFromEnv) || normalizeDriveFolderId(folderFromSettings);

    const jsonInline =
      String(ov.serviceAccountJson || "").trim() ||
      String(process.env.GDRIVE_SERVICE_ACCOUNT_JSON || "").trim() ||
      String(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "").trim();
    const jsonPathFromEnv =
      String(process.env.GDRIVE_SERVICE_ACCOUNT_FILE || "").trim() ||
      String(process.env.GOOGLE_APPLICATION_CREDENTIALS || "").trim();
    const jsonPathFromSettings = String(getAppSetting("gdrive.serviceAccountFile") || "").trim();
    const jsonPathFromReq = String(ov.serviceAccountFile || "").trim();
    const jsonPath = jsonPathFromReq || jsonPathFromEnv || jsonPathFromSettings;

    const oauthClientId =
      String(ov.oauthClientId || "").trim() ||
      String(process.env.GDRIVE_OAUTH_CLIENT_ID || "").trim() ||
      String(getAppSetting("gdrive.oauthClientId") || "").trim();
    const oauthClientSecret =
      String(ov.oauthClientSecret || "").trim() ||
      String(process.env.GDRIVE_OAUTH_CLIENT_SECRET || "").trim() ||
      String(getAppSetting("gdrive.oauthClientSecret") || "").trim();
    const oauthRefreshToken =
      String(ov.oauthRefreshToken || "").trim() ||
      String(process.env.GDRIVE_OAUTH_REFRESH_TOKEN || "").trim() ||
      String(getAppSetting("gdrive.oauthRefreshToken") || "").trim();
    const oauthRedirectUri =
      String(ov.oauthRedirectUri || "").trim() ||
      String(process.env.GDRIVE_OAUTH_REDIRECT_URI || "").trim() ||
      String(getAppSetting("gdrive.oauthRedirectUri") || "").trim() ||
      getDefaultOAuthRedirectUri();

    const folderSource = folderFromReq ? "request" : folderFromEnv ? "env" : folderFromSettings ? "settings" : "missing";
    const serviceAccountSource = jsonInline
      ? (ov.serviceAccountJson ? "request_json" : "env_json")
      : jsonPathFromReq
      ? "request_file"
      : jsonPathFromEnv
      ? "env_file"
      : jsonPathFromSettings
      ? "settings_file"
      : "missing";

    return {
      folderId,
      authMode,
      folderSource,
      jsonInline,
      jsonPath,
      jsonPathFromReq,
      jsonPathFromEnv,
      jsonPathFromSettings,
      serviceAccountSource,
      oauthClientId,
      oauthClientSecret,
      oauthRefreshToken,
      oauthRedirectUri,
    };
  }

  function loadDriveServiceAccountFromConfig(overrides = null) {
    const cfg = resolveDriveConfig(overrides);
    const jsonInline = cfg.jsonInline;
    const jsonPath = cfg.jsonPath;

    let raw = "";
    if (jsonInline) raw = jsonInline;
    else if (jsonPath) {
      if (!fs.existsSync(jsonPath)) {
        throw new Error(`Service account file not found: ${jsonPath}`);
      }
      raw = fs.readFileSync(jsonPath, "utf8");
    } else {
      throw new Error("Missing service account credentials. Set GDRIVE_SERVICE_ACCOUNT_FILE or GDRIVE_SERVICE_ACCOUNT_JSON.");
    }

    let sa;
    try {
      sa = JSON.parse(raw);
    } catch {
      throw new Error("Invalid service account JSON.");
    }

    const clientEmail = String(sa.client_email || "").trim();
    const privateKey = String(sa.private_key || "").replace(/\\n/g, "\n").trim();
    if (!clientEmail || !privateKey) {
      throw new Error("Service account JSON is missing client_email/private_key.");
    }
    return {
      client_email: clientEmail,
      private_key: privateKey,
      private_key_id: sa.private_key_id ? String(sa.private_key_id) : "",
    };
  }

  function httpsRequestBuffer({ method, host, path: reqPath, headers, body, timeoutMs = 30000 }) {
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          method,
          host,
          path: reqPath,
          headers: headers || {},
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on("data", (d) => chunks.push(d));
          res.on("end", () => {
            resolve({
              status: Number(res.statusCode || 0),
              headers: res.headers || {},
              body: Buffer.concat(chunks),
            });
          });
        }
      );
      req.on("timeout", () => req.destroy(new Error("Request timed out.")));
      req.on("error", reject);
      if (body && body.length) req.write(body);
      req.end();
    });
  }

  async function googleServiceAccountAccessToken(scope, overrides = null) {
    const sa = loadDriveServiceAccountFromConfig(overrides);
    const now = Math.floor(Date.now() / 1000);
    const header = {
      alg: "RS256",
      typ: "JWT",
    };
    if (sa.private_key_id) header.kid = sa.private_key_id;

    const payload = {
      iss: sa.client_email,
      scope,
      aud: "https://oauth2.googleapis.com/token",
      iat: now - 5,
      exp: now + 3600,
    };

    const unsigned = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
    const signer = createSign("RSA-SHA256");
    signer.update(unsigned);
    signer.end();
    const signature = signer.sign(sa.private_key);
    const assertion = `${unsigned}.${base64UrlEncode(signature)}`;

    const form = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString();

    const tokenResp = await httpsRequestBuffer({
      method: "POST",
      host: "oauth2.googleapis.com",
      path: "/token",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(form),
      },
      body: Buffer.from(form, "utf8"),
    });

    const raw = tokenResp.body.toString("utf8");
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch {}

    if (tokenResp.status < 200 || tokenResp.status >= 300 || !parsed.access_token) {
      const err = parsed.error_description || parsed.error || raw || `HTTP ${tokenResp.status}`;
      throw new Error(`Google token request failed: ${String(err).slice(0, 300)}`);
    }
    return String(parsed.access_token);
  }

  async function googleOAuthAccessToken(scope, overrides = null) {
    const cfg = resolveDriveConfig(overrides);
    if (!cfg.oauthClientId || !cfg.oauthClientSecret || !cfg.oauthRefreshToken) {
      throw new Error("Missing OAuth credentials. Configure client ID/secret and refresh token.");
    }

    const form = new URLSearchParams({
      client_id: cfg.oauthClientId,
      client_secret: cfg.oauthClientSecret,
      refresh_token: cfg.oauthRefreshToken,
      grant_type: "refresh_token",
    }).toString();

    const tokenResp = await httpsRequestBuffer({
      method: "POST",
      host: "oauth2.googleapis.com",
      path: "/token",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(form),
      },
      body: Buffer.from(form, "utf8"),
    });

    const raw = tokenResp.body.toString("utf8");
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch {}

    if (tokenResp.status < 200 || tokenResp.status >= 300 || !parsed.access_token) {
      const err = parsed.error_description || parsed.error || raw || `HTTP ${tokenResp.status}`;
      throw new Error(`Google OAuth token refresh failed: ${String(err).slice(0, 300)}`);
    }
    return String(parsed.access_token);
  }

  async function getDriveAccessToken(scope, overrides = null) {
    const cfg = resolveDriveConfig(overrides);
    if (cfg.authMode === "oauth") {
      return googleOAuthAccessToken(scope, overrides);
    }
    return googleServiceAccountAccessToken(scope, overrides);
  }

  async function uploadBufferToDrive({ accessToken, folderId, fileName, mimeType, fileBuffer }) {
    const boundary = `qsys_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const metadata = folderId
      ? { name: fileName, parents: [folderId] }
      : { name: fileName };

    const pre =
      `--${boundary}\r\n` +
      "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`;
    const post = `\r\n--${boundary}--\r\n`;

    const body = Buffer.concat([
      Buffer.from(pre, "utf8"),
      fileBuffer,
      Buffer.from(post, "utf8"),
    ]);

    const resp = await httpsRequestBuffer({
      method: "POST",
      host: "www.googleapis.com",
      path: "/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": `multipart/related; boundary=${boundary}`,
        "Content-Length": body.length,
      },
      body,
    });

    const raw = resp.body.toString("utf8");
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch {}

    if (resp.status < 200 || resp.status >= 300 || !parsed.id) {
      const err = parsed.error?.message || raw || `HTTP ${resp.status}`;
      throw new Error(`Drive upload failed for ${fileName}: ${String(err).slice(0, 300)}`);
    }
    return {
      id: String(parsed.id),
      name: String(parsed.name || fileName),
      webViewLink: String(parsed.webViewLink || ""),
    };
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
  }

  async function uploadBufferToDriveWithRetry({ accessToken, folderId, fileName, mimeType, fileBuffer, maxAttempts = 3 }) {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await uploadBufferToDrive({ accessToken, folderId, fileName, mimeType, fileBuffer });
      } catch (e) {
        lastErr = e;
        const msg = String((e && e.message) || e || "").toLowerCase();
        const nonRetryable =
          msg.includes("file not found") ||
          msg.includes("not in a shared drive") ||
          msg.includes("insufficient permissions") ||
          msg.includes("invalid") ||
          msg.includes("unauthorized");
        if (nonRetryable || attempt >= maxAttempts) break;
        const waitMs = 600 * Math.pow(2, attempt - 1); // 600ms, 1200ms
        await sleep(waitMs);
      }
    }
    throw lastErr || new Error(`Drive upload failed for ${fileName}`);
  }

  async function getDriveFileMeta({ accessToken, fileId }) {
    const safeId = encodeURIComponent(String(fileId || "").trim());
    const resp = await httpsRequestBuffer({
      method: "GET",
      host: "www.googleapis.com",
      path: `/drive/v3/files/${safeId}?supportsAllDrives=true&fields=id,name,mimeType,driveId,parents`,
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    const raw = resp.body.toString("utf8");
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch {}

    if (resp.status < 200 || resp.status >= 300 || !parsed.id) {
      const err = parsed.error?.message || raw || `HTTP ${resp.status}`;
      throw new Error(`Failed to read Drive folder metadata: ${String(err).slice(0, 300)}`);
    }
    return parsed;
  }

  function escapeDriveQueryValue(v) {
    return String(v || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  }

  async function findDriveChildFolder({ accessToken, parentId, folderName }) {
    const q = [
      `mimeType='application/vnd.google-apps.folder'`,
      `name='${escapeDriveQueryValue(folderName)}'`,
      `'${escapeDriveQueryValue(parentId)}' in parents`,
      "trashed=false",
    ].join(" and ");
    const reqPath =
      `/drive/v3/files?supportsAllDrives=true&includeItemsFromAllDrives=true` +
      `&pageSize=10&fields=files(id,name,mimeType,driveId,parents)` +
      `&q=${encodeURIComponent(q)}`;
    const resp = await httpsRequestBuffer({
      method: "GET",
      host: "www.googleapis.com",
      path: reqPath,
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    const raw = resp.body.toString("utf8");
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch {}
    if (resp.status < 200 || resp.status >= 300) {
      const err = parsed.error?.message || raw || `HTTP ${resp.status}`;
      throw new Error(`Failed to find Drive child folder: ${String(err).slice(0, 300)}`);
    }
    const files = Array.isArray(parsed.files) ? parsed.files : [];
    return files.length ? files[0] : null;
  }

  async function createDriveFolder({ accessToken, parentId, folderName }) {
    const payload = {
      name: String(folderName || "").trim() || "folder",
      mimeType: "application/vnd.google-apps.folder",
      parents: [String(parentId || "").trim()],
    };
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const resp = await httpsRequestBuffer({
      method: "POST",
      host: "www.googleapis.com",
      path: "/drive/v3/files?supportsAllDrives=true&fields=id,name,mimeType,driveId,parents",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
        "Content-Length": body.length,
      },
      body,
    });
    const raw = resp.body.toString("utf8");
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch {}
    if (resp.status < 200 || resp.status >= 300 || !parsed.id) {
      const err = parsed.error?.message || raw || `HTTP ${resp.status}`;
      throw new Error(`Failed to create Drive folder '${folderName}': ${String(err).slice(0, 300)}`);
    }
    return parsed;
  }

  async function ensureDriveChildFolder({ accessToken, parentId, folderName }) {
    const found = await findDriveChildFolder({ accessToken, parentId, folderName });
    if (found && found.id) return { folder: found, created: false };
    const created = await createDriveFolder({ accessToken, parentId, folderName });
    return { folder: created, created: true };
  }

  async function getDriveAbout({ accessToken }) {
    const resp = await httpsRequestBuffer({
      method: "GET",
      host: "www.googleapis.com",
      path: "/drive/v3/about?fields=user(displayName,emailAddress)&supportsAllDrives=true",
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    const raw = resp.body.toString("utf8");
    let parsed = {};
    try { parsed = JSON.parse(raw); } catch {}
    if (resp.status < 200 || resp.status >= 300) {
      const err = parsed.error?.message || raw || `HTTP ${resp.status}`;
      throw new Error(`Failed to read Drive account info: ${String(err).slice(0, 240)}`);
    }
    return parsed;
  }

  function buildTicketsCsvForRange(from, to, sinceMs, opts = {}) {
    const bc = getBranchCode();
    const hasTimestamp = tableHasColumn(db, "queue_items", "timestamp");
    const createdExpr = hasTimestamp ? "COALESCE(timestamp, createdAtLocal)" : "createdAtLocal";
    const sinceSql = sinceMs ? ` AND ${createdExpr} >= ?` : "";
    const params = sinceMs ? [bc, from, to, sinceMs] : [bc, from, to];
    const rows = db
      .prepare(
        `SELECT id, branchCode, businessDate, groupCode, queueNum, priorityType, name, pax, status,
                createdAtLocal, calledAt, next_calls, calledNote, seatedAt, skippedAt
         FROM queue_items
         WHERE branchCode=? AND businessDate BETWEEN ? AND ?
         ${sinceSql}
         ORDER BY businessDate ASC,
           CASE groupCode WHEN 'P' THEN 0 WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 WHEN 'D' THEN 4 ELSE 9 END,
           queueNum ASC`
      )
      .all(...params);

    function fmtTs(ms) {
      if (ms === null || ms === undefined || ms === "") return "";
      const n = Number(ms);
      if (!Number.isFinite(n) || n <= 0) return "";
      return new Date(n).toLocaleString("en-PH", {
        timeZone: "Asia/Manila",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: true,
      });
    }
    function minsDiff(startMs, endMs) {
      const s = Number(startMs);
      const e = Number(endMs);
      if (!Number.isFinite(s) || !Number.isFinite(e) || s <= 0 || e <= 0) return "";
      const mins = (e - s) / 60000;
      if (!Number.isFinite(mins) || mins < 0) return "";
      return Math.round(mins * 10) / 10;
    }

    function timesCalled(row) {
      if (!row || !row.calledAt) return 0;
      const next = String(row.next_calls || "").trim();
      if (!next) return 1;
      const extra = next.split(",").map((s) => s.trim()).filter(Boolean).length;
      return 1 + extra;
    }

    const header = [
      "schemaVersion",
      "branchCode",
      "businessDate",
      "ticketId",
      "groupCode",
      "queueNum",
      "priorityType",
      "name",
      "pax",
      "status",
      "createdAtLocalHuman",
      "calledAtHuman",
      "timesCalled",
      "nextCalls",
      "seatedAtHuman",
      "skippedAtHuman",
      "calledNote",
      "waitMinsToCalled",
      "waitMinsToSeated",
    ];
    const outRows = rows.map((r) => [
      1,
      r.branchCode,
      r.businessDate,
      r.id,
      r.groupCode,
      r.queueNum,
      r.priorityType,
      r.name,
      r.pax,
      r.status,
      fmtTs(r.createdAtLocal),
      fmtTs(r.calledAt),
      timesCalled(r),
      String(r.next_calls || "").trim(),
      fmtTs(r.seatedAt),
      fmtTs(r.skippedAt),
      r.calledNote || "",
      minsDiff(r.createdAtLocal, r.calledAt),
      minsDiff(r.createdAtLocal, r.seatedAt),
    ]);
    return buildReportCsv(header, outRows, {
      reportKey: "tickets",
      branchCode: bc,
      from,
      to,
      sinceMs,
      scopeLabel: opts.scopeLabel || "",
      generatedBy: opts.generatedBy || "SYSTEM_UPLOAD",
    });
  }

  function buildDailySummaryCsvForRange(from, to, sinceMs, opts = {}) {
    const bc = getBranchCode();
    const { effectiveFrom, rows } = getDailySummaryRowsWithFallback(bc, from, to, sinceMs);
    const emaFrom = addDaysYmd(effectiveFrom, -13);
    const emaHistory = getDailySummaryRowsWithFallback(bc, emaFrom, to, null).rows;
    const emaLookup = buildDailyEmaLookup(emaHistory);
    const header = [
      "schemaVersion",
      "branchCode",
      "businessDate",
      "groupCode",
      "registeredCount",
      "calledCount",
      "seatedCount",
      "skippedCount",
      "overrideCalledCount",
      "avgWaitMinutes",
      "ema14WaitMinutes",
    ];
    const outRows = [];
    for (const r of rows) {
      const avg = r.waitCount && r.waitCount > 0 ? Number(r.waitSumMinutes) / Number(r.waitCount) : null;
      const ema = emaLookup.get(`${r.businessDate}__${r.groupCode}`);
      outRows.push([
        1,
        bc,
        r.businessDate,
        r.groupCode,
        r.registeredCount,
        r.calledCount,
        r.seatedCount,
        r.skippedCount,
        r.overrideCalledCount,
        avg === null ? "" : Math.round(avg),
        ema === null ? "" : Math.round(ema),
      ]);
    }
    return buildReportCsv(header, outRows, {
      reportKey: "daily_summary",
      branchCode: bc,
      from: effectiveFrom,
      to,
      sinceMs,
      scopeLabel: opts.scopeLabel || "",
      generatedBy: opts.generatedBy || "SYSTEM_UPLOAD",
    });
  }

  function buildDailySummaryRowsForRange(from, to, sinceMs) {
    const bc = getBranchCode();
    const { effectiveFrom, rows } = getDailySummaryRowsWithFallback(bc, from, to, sinceMs);
    const emaFrom = addDaysYmd(effectiveFrom, -13);
    const emaHistory = getDailySummaryRowsWithFallback(bc, emaFrom, to, null).rows;
    const emaLookup = buildDailyEmaLookup(emaHistory);

    return rows.map((r) => {
      const avg = r.waitCount && r.waitCount > 0 ? Number(r.waitSumMinutes) / Number(r.waitCount) : null;
      const ema = emaLookup.get(`${r.businessDate}__${r.groupCode}`);
      return {
        businessDate: r.businessDate,
        groupCode: r.groupCode,
        registeredCount: Number(r.registeredCount || 0),
        calledCount: Number(r.calledCount || 0),
        seatedCount: Number(r.seatedCount || 0),
        skippedCount: Number(r.skippedCount || 0),
        overrideCalledCount: Number(r.overrideCalledCount || 0),
        avgWaitMinutes: avg === null ? "" : Math.round(avg),
        ema14WaitMinutes: ema === null ? "" : Math.round(ema),
      };
    });
  }

  function htmlEscape(v) {
    return String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function buildDailySummaryHtmlForRange(from, to, sinceMs, opts = {}) {
    const bc = getBranchCode();
    const rows = buildDailySummaryRowsForRange(from, to, sinceMs);
    const generatedAt = new Date().toLocaleString("en-PH", { timeZone: "Asia/Manila", hour12: true });
    const scopeLabel = String(opts.scopeLabel || "").trim() || `${from} to ${to}`;
    const generatedBy = String(opts.generatedBy || "").trim();

    const body = [];
    let prevDate = "";
    for (const r of rows) {
      if (r.businessDate !== prevDate) {
        body.push(
          `<tr class="date-break"><td colspan="9">Date: ${htmlEscape(r.businessDate)}</td></tr>`
        );
        prevDate = r.businessDate;
      }
      body.push(
        `<tr>` +
          `<td class="muted">-</td>` +
          `<td>${htmlEscape(r.groupCode)}</td>` +
          `<td class="num">${htmlEscape(r.registeredCount)}</td>` +
          `<td class="num">${htmlEscape(r.calledCount)}</td>` +
          `<td class="num">${htmlEscape(r.seatedCount)}</td>` +
          `<td class="num">${htmlEscape(r.skippedCount)}</td>` +
          `<td class="num">${htmlEscape(r.overrideCalledCount)}</td>` +
          `<td class="num">${htmlEscape(r.avgWaitMinutes)}</td>` +
          `<td class="num">${htmlEscape(r.ema14WaitMinutes)}</td>` +
        `</tr>`
      );
    }

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Daily Summary - ${htmlEscape(bc)} - ${htmlEscape(from)} to ${htmlEscape(to)}</title>
  <style>
    @page { size: A4 portrait; margin: 12mm; }
    body { font-family: Arial, sans-serif; margin: 20px; color: #1f2937; }
    h1 { margin: 0 0 6px; font-size: 22px; }
    .meta { color: #4b5563; margin-bottom: 14px; font-size: 13px; }
    table { width: 100%; border-collapse: collapse; }
    th, td { border-bottom: 1px solid #e5e7eb; padding: 8px 10px; text-align: left; font-size: 13px; }
    th { background: #f9fafb; position: sticky; top: 0; }
    .date-break td { background: #f3f4f6; font-weight: 700; border-top: 2px solid #d1d5db; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .muted { color: #9ca3af; }
    .meta-grid { display: grid; grid-template-columns: 140px 1fr; gap: 4px 12px; margin-bottom: 14px; font-size: 13px; }
    .meta-grid b { color: #4b5563; }
  </style>
</head>
<body>
  <h1>Daily Summary</h1>
  <div class="meta">Printable branch operations summary.</div>
  <div class="meta-grid">
    <b>Branch</b><div>${htmlEscape(bc)}</div>
    <b>Scope</b><div>${htmlEscape(scopeLabel)}</div>
    <b>Date Range</b><div>${htmlEscape(from)} to ${htmlEscape(to)}</div>
    <b>Generated</b><div>${htmlEscape(generatedAt)}</div>
    <b>Generated By</b><div>${htmlEscape(generatedBy || "-")}</div>
  </div>
  <table>
    <thead>
      <tr>
        <th>Business Date</th>
        <th>Group</th>
        <th>Registered</th>
        <th>Called</th>
        <th>Seated</th>
        <th>Skipped</th>
        <th>Override Called</th>
        <th>Avg Wait (mins)</th>
        <th>EMA14 Wait (mins)</th>
      </tr>
    </thead>
    <tbody>
      ${body.join("") || `<tr><td colspan="9">No data in selected scope.</td></tr>`}
    </tbody>
  </table>
</body>
</html>`;
  }

  function buildCustomSummaryCsvForRange(from, to, sinceMs, opts = {}) {
    const result = buildCustomSummary(from, to, sinceMs);
    const header = [
      "GROUP CODE",
      "Total Reservations (all created tickets)",
      "Total Pax count reserved",
      "Total Priority Reservations",
      "Seated Count - group",
      "Seated Count - total pax count",
      "Waiting Time to be called - Average (mins)",
      "Waiting Time to be seated - Average (mins)",
    ];
    const outRows = result.rows.map((r) => [
      r.groupCode,
      r.waitlistCount,
      r.totalPax,
      r.priorityCount,
      r.seatedCount,
      r.seatedPax,
      r.avgToCalledMins,
      r.avgToSeatedMins,
    ]);
    return buildReportCsv(header, outRows, {
      reportKey: "custom_summary",
      branchCode: result.branchCode,
      from,
      to,
      sinceMs,
      scopeLabel: opts.scopeLabel || "",
      generatedBy: opts.generatedBy || "SYSTEM_UPLOAD",
    });
  }

  function buildReportSummaryCsvForRange(from, to, waitRef, sinceMs, opts = {}) {
    const bc = getBranchCode();
    const out = computeReportSummary(db, bc, from, to, waitRef, sinceMs);
    const rows = [];
    rows.push(["SECTION", "WAITLIST_COUNT", "", ""]);
    rows.push(["groupCode", "paxBucket", "count", ""]);
    for (const r of out.waitlist) rows.push([r.groupCode, csvSafePaxBucket(r.paxBucket), r.count, ""]);
    rows.push(["SECTION", "SEATED_COUNT", "", ""]);
    rows.push(["groupCode", "paxBucket", "count", ""]);
    for (const r of out.seatedCounts) rows.push([r.groupCode, csvSafePaxBucket(r.paxBucket), r.count, ""]);
    rows.push(["SECTION", "AVG_WAIT", "", ""]);
    rows.push(["groupCode", "avgWaitMins", "sampleSize", "reference"]);
    const refLabel = `${out.waitRef.type}:${out.waitRef.value}`;
    for (const r of out.avgWait) rows.push([r.groupCode, r.avgWaitMins == null ? "" : r.avgWaitMins, r.sampleSize, refLabel]);
    rows.push(["SECTION", "PAX_TOTAL", "", ""]);
    rows.push(["groupCode", "paxTotal", "", ""]);
    for (const r of out.pax.byGroup) rows.push([r.groupCode, r.paxTotal, "", ""]);
    rows.push(["OVERALL", out.pax.overall, "", ""]);
    rows.push(["SECTION", "PRIORITY_COUNT", "", ""]);
    rows.push(["groupCode", "priorityCount", "", ""]);
    for (const r of out.priority.byGroup) rows.push([r.groupCode, r.priorityCount, "", ""]);
    rows.push(["TOTAL", out.priority.total, "", ""]);
    return buildSectionedReportCsv(rows, {
      reportKey: "report_summary",
      branchCode: bc,
      from,
      to,
      sinceMs,
      scopeLabel: opts.scopeLabel || "",
      waitRef: `${out.waitRef.type}:${out.waitRef.value}`,
      generatedBy: opts.generatedBy || "SYSTEM_UPLOAD",
    });
  }

  function collectExportableReportFiles({ from, to, sinceMs = null, scopeLabel = "", waitRef = parseWaitRef("hours:2"), reportKeys = [], generatedBy = "SYSTEM_UPLOAD", includeDailyHtml = false } = {}) {
    const bc = getBranchCode();
    const wanted = new Set((Array.isArray(reportKeys) ? reportKeys : []).map((v) => String(v || "").trim()).filter(Boolean));
    const include = (k) => wanted.size === 0 || wanted.has(k);
    const stamp = fileStampNow();
    const files = [];
    if (include("tickets")) {
      files.push({
        key: "tickets",
        name: reportFileName("tickets", bc, from, to, { scopeLabel, stamp, ext: "csv" }),
        mimeType: "text/csv",
        data: Buffer.from(buildTicketsCsvForRange(from, to, sinceMs, { scopeLabel, generatedBy }), "utf8"),
      });
    }
    if (include("daily_summary_csv")) {
      files.push({
        key: "daily_summary_csv",
        name: reportFileName("daily_summary", bc, from, to, { scopeLabel, stamp, ext: "csv" }),
        mimeType: "text/csv",
        data: Buffer.from(buildDailySummaryCsvForRange(from, to, sinceMs, { scopeLabel, generatedBy }), "utf8"),
      });
    }
    if (include("daily_summary_html") && includeDailyHtml) {
      files.push({
        key: "daily_summary_html",
        name: reportFileName("daily_summary_formatted", bc, from, to, { scopeLabel, stamp, ext: "html" }),
        mimeType: "text/html",
        data: Buffer.from(buildDailySummaryHtmlForRange(from, to, sinceMs, { scopeLabel, generatedBy }), "utf8"),
      });
    }
    if (include("custom_summary")) {
      files.push({
        key: "custom_summary",
        name: reportFileName("custom_summary", bc, from, to, { scopeLabel, stamp, ext: "csv" }),
        mimeType: "text/csv",
        data: Buffer.from(buildCustomSummaryCsvForRange(from, to, sinceMs, { scopeLabel, generatedBy }), "utf8"),
      });
    }
    if (include("summary")) {
      files.push({
        key: "summary",
        name: reportFileName("report_summary", bc, from, to, { scopeLabel, stamp, ext: "csv" }),
        mimeType: "text/csv",
        data: Buffer.from(buildReportSummaryCsvForRange(from, to, waitRef, sinceMs, { scopeLabel, generatedBy }), "utf8"),
      });
    }
    if (include("audit_logs")) {
      files.push({
        key: "audit_logs",
        name: reportFileName("audit_logs", bc, from, to, { scopeLabel, stamp, ext: "csv" }),
        mimeType: "text/csv",
        data: Buffer.from(buildAuditLogsCsvForRange(from, to, sinceMs, { scopeLabel, generatedBy }), "utf8"),
      });
    }
    if (include("audit_export") && isFeatureProvisioned(db, "reporting.audit_export")) {
      files.push({
        key: "audit_export",
        name: reportFileName("audit_export", bc, from, to, { scopeLabel, stamp, ext: "csv" }),
        mimeType: "text/csv",
        data: Buffer.from(buildStructuredAuditExportCsvForRange(from, to, sinceMs, { scopeLabel, generatedBy }), "utf8"),
      });
    }
    return files;
  }

  function computeHistoricalInsights(days = 30) {
    const safeDays = Math.max(7, Math.min(Number(days) || 30, 180));
    const to = ensureBusinessDate(db);
    const from = addDaysYmd(to, -(safeDays - 1));
    const rows = buildDailySummaryRowsForRange(from, to, null);
    const perDay = new Map();
    const perGroup = new Map();
    for (const row of rows) {
      const dateKey = String(row.businessDate || "");
      const groupKey = String(row.groupCode || "");
      if (!perDay.has(dateKey)) {
        perDay.set(dateKey, {
          businessDate: dateKey,
          registeredCount: 0,
          calledCount: 0,
          seatedCount: 0,
          skippedCount: 0,
          overrideCalledCount: 0,
          waitWeightedSum: 0,
          waitWeight: 0,
        });
      }
      const daily = perDay.get(dateKey);
      daily.registeredCount += Number(row.registeredCount || 0);
      daily.calledCount += Number(row.calledCount || 0);
      daily.seatedCount += Number(row.seatedCount || 0);
      daily.skippedCount += Number(row.skippedCount || 0);
      daily.overrideCalledCount += Number(row.overrideCalledCount || 0);
      const avgWait = Number(row.avgWaitMinutes);
      const weight = Number(row.seatedCount || 0);
      if (Number.isFinite(avgWait) && weight > 0) {
        daily.waitWeightedSum += avgWait * weight;
        daily.waitWeight += weight;
      }

      if (!perGroup.has(groupKey)) {
        perGroup.set(groupKey, {
          groupCode: groupKey,
          registeredCount: 0,
          seatedCount: 0,
          skippedCount: 0,
        });
      }
      const grp = perGroup.get(groupKey);
      grp.registeredCount += Number(row.registeredCount || 0);
      grp.seatedCount += Number(row.seatedCount || 0);
      grp.skippedCount += Number(row.skippedCount || 0);
    }

    const dailyRows = Array.from(perDay.values())
      .sort((a, b) => String(a.businessDate).localeCompare(String(b.businessDate)))
      .map((row) => ({
        businessDate: row.businessDate,
        registeredCount: row.registeredCount,
        calledCount: row.calledCount,
        seatedCount: row.seatedCount,
        skippedCount: row.skippedCount,
        overrideCalledCount: row.overrideCalledCount,
        avgWaitMinutes: row.waitWeight > 0 ? Math.round((row.waitWeightedSum / row.waitWeight) * 10) / 10 : null,
      }));

    const totalRegistered = dailyRows.reduce((sum, row) => sum + Number(row.registeredCount || 0), 0);
    const totalSeated = dailyRows.reduce((sum, row) => sum + Number(row.seatedCount || 0), 0);
    const totalSkipped = dailyRows.reduce((sum, row) => sum + Number(row.skippedCount || 0), 0);
    const totalCalled = dailyRows.reduce((sum, row) => sum + Number(row.calledCount || 0), 0);
    const weightedWait = dailyRows.reduce((sum, row) => {
      const avg = Number(row.avgWaitMinutes);
      const weight = Number(row.seatedCount || 0);
      return sum + (Number.isFinite(avg) && weight > 0 ? avg * weight : 0);
    }, 0);
    const waitWeight = dailyRows.reduce((sum, row) => sum + Number(row.seatedCount || 0), 0);
    const overallAvgWait = waitWeight > 0 ? Math.round((weightedWait / waitWeight) * 10) / 10 : null;

    const currentWindow = dailyRows.slice(-7);
    const previousWindow = dailyRows.slice(-14, -7);
    const sumWindow = (rowsForWindow) => ({
      registeredCount: rowsForWindow.reduce((sum, row) => sum + Number(row.registeredCount || 0), 0),
      seatedCount: rowsForWindow.reduce((sum, row) => sum + Number(row.seatedCount || 0), 0),
      skippedCount: rowsForWindow.reduce((sum, row) => sum + Number(row.skippedCount || 0), 0),
      avgWaitMinutes: (() => {
        const sumWeighted = rowsForWindow.reduce((sum, row) => {
          const avg = Number(row.avgWaitMinutes);
          const weight = Number(row.seatedCount || 0);
          return sum + (Number.isFinite(avg) && weight > 0 ? avg * weight : 0);
        }, 0);
        const sumWeight = rowsForWindow.reduce((sum, row) => sum + Number(row.seatedCount || 0), 0);
        return sumWeight > 0 ? Math.round((sumWeighted / sumWeight) * 10) / 10 : null;
      })(),
    });
    const currentPeriod = sumWindow(currentWindow);
    const previousPeriod = sumWindow(previousWindow);
    const pctDelta = (current, previous) => {
      const c = Number(current || 0);
      const p = Number(previous || 0);
      if (!Number.isFinite(c) || !Number.isFinite(p)) return null;
      if (p === 0) return c === 0 ? 0 : null;
      return Math.round(((c - p) / p) * 1000) / 10;
    };

    return {
      branchCode: getBranchCode(),
      from,
      to,
      days: safeDays,
      overview: {
        totalRegistered,
        totalCalled,
        totalSeated,
        totalSkipped,
        overallAvgWait,
        seatedRatePct: totalRegistered > 0 ? Math.round((totalSeated / totalRegistered) * 1000) / 10 : 0,
        skipRatePct: totalRegistered > 0 ? Math.round((totalSkipped / totalRegistered) * 1000) / 10 : 0,
      },
      trend: {
        currentPeriod,
        previousPeriod,
        registeredDeltaPct: pctDelta(currentPeriod.registeredCount, previousPeriod.registeredCount),
        seatedDeltaPct: pctDelta(currentPeriod.seatedCount, previousPeriod.seatedCount),
        skipDeltaPct: pctDelta(currentPeriod.skippedCount, previousPeriod.skippedCount),
        avgWaitDeltaMins: (Number(currentPeriod.avgWaitMinutes || 0) - Number(previousPeriod.avgWaitMinutes || 0)) || 0,
      },
      topGroups: Array.from(perGroup.values())
        .sort((a, b) => Number(b.registeredCount || 0) - Number(a.registeredCount || 0))
        .slice(0, 5),
      dailyRows,
    };
  }

  function safeParseJson(text, fallback = null) {
    try {
      return JSON.parse(String(text || ""));
    } catch {
      return fallback;
    }
  }

  function normalizeScheduledReportKeys(keys) {
    const allowed = new Set(["tickets", "daily_summary_csv", "custom_summary", "summary", "audit_logs", "audit_export"]);
    const out = [];
    for (const key of Array.isArray(keys) ? keys : []) {
      const normalized = String(key || "").trim();
      if (allowed.has(normalized) && !out.includes(normalized)) out.push(normalized);
    }
    return out.length ? out : ["daily_summary_csv"];
  }

  function normalizeScheduledReportConfig(raw) {
    const cfg = raw && typeof raw === "object" ? raw : {};
    const frequency = String(cfg.frequency || "daily").trim().toLowerCase() === "hourly" ? "hourly" : "daily";
    const scopePresetRaw = String(cfg.scopePreset || "yesterday").trim().toLowerCase();
    const scopePreset = ["today", "yesterday", "last7", "month_to_date"].includes(scopePresetRaw) ? scopePresetRaw : "yesterday";
    return {
      enabled: !!cfg.enabled,
      frequency,
      hourLocal: Math.max(0, Math.min(Number(cfg.hourLocal) || 6, 23)),
      minuteLocal: Math.max(0, Math.min(Number(cfg.minuteLocal) || 0, 59)),
      scopePreset,
      reportKeys: normalizeScheduledReportKeys(cfg.reportKeys),
      exportFolder: String(cfg.exportFolder || "").trim(),
    };
  }

  function getScheduledReportConfig() {
    return normalizeScheduledReportConfig(safeParseJson(getAppSetting(REPORT_SCHEDULE_CONFIG_KEY), {}));
  }

  function getScheduledReportLastResult() {
    return safeParseJson(getAppSetting(REPORT_SCHEDULE_LAST_RESULT_KEY), null);
  }

  function resolveScheduledReportFolder(config) {
    const explicit = String(config.exportFolder || "").trim();
    return explicit || path.join(baseDir, "reports", "scheduled");
  }

  function computeScheduledReportScope(scopePreset) {
    const today = ensureBusinessDate(db);
    if (scopePreset === "today") {
      return { from: today, to: today, scopeLabel: "Scheduled Today" };
    }
    if (scopePreset === "last7") {
      return { from: addDaysYmd(today, -6), to: today, scopeLabel: "Scheduled Last 7 Days" };
    }
    if (scopePreset === "month_to_date") {
      return { from: `${String(today).slice(0, 8)}01`, to: today, scopeLabel: "Scheduled Month-to-date" };
    }
    const y = addDaysYmd(today, -1);
    return { from: y, to: y, scopeLabel: "Scheduled Yesterday" };
  }

  function getScheduleDueMarker(config, now = new Date()) {
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    const hour = now.getHours();
    const minute = now.getMinutes();
    const ymd = `${y}-${m}-${d}`;
    if (config.frequency === "hourly") {
      if (minute < Number(config.minuteLocal || 0)) return null;
      return `${ymd}T${String(hour).padStart(2, "0")}:${String(config.minuteLocal).padStart(2, "0")}`;
    }
    const targetHour = Number(config.hourLocal || 0);
    const targetMinute = Number(config.minuteLocal || 0);
    if (hour < targetHour) return null;
    if (hour === targetHour && minute < targetMinute) return null;
    return `${ymd}T${String(targetHour).padStart(2, "0")}:${String(targetMinute).padStart(2, "0")}`;
  }

  function getScheduledReportState() {
    const config = getScheduledReportConfig();
    const lastResult = getScheduledReportLastResult();
    return {
      config,
      lastResult,
      exportFolder: resolveScheduledReportFolder(config),
      availableReportKeys: [
        { key: "tickets", label: "Tickets CSV" },
        { key: "daily_summary_csv", label: "Daily Summary CSV" },
        { key: "custom_summary", label: "Custom Summary CSV" },
        { key: "summary", label: "Report Summary CSV" },
        { key: "audit_logs", label: "Audit Logs CSV" },
        { key: "audit_export", label: "Audit Export CSV" },
      ],
    };
  }

  function getUploadConfigStatus() {
    const cfg = resolveDriveConfig();
    const folderId = cfg.folderId;
    const jsonInline = cfg.jsonInline;
    const jsonPath = cfg.jsonPath;
    const fileExists = jsonPath ? fs.existsSync(jsonPath) : false;
    const oauthReady = !!cfg.oauthClientId && !!cfg.oauthClientSecret && !!cfg.oauthRefreshToken;
    const lastSync = safeParseJson(getAppSetting("upload.lastResultJson"), null);
    const ready =
      !!folderId &&
      (cfg.authMode === "oauth" ? oauthReady : (!!jsonInline || fileExists));

    return {
      authMode: cfg.authMode,
      folderIdSet: !!folderId,
      folderId,
      folderSource: cfg.folderSource,
      serviceAccountSource: cfg.serviceAccountSource,
      serviceAccountFile: jsonPath || "",
      serviceAccountFileExists: fileExists,
      oauth: {
        clientIdSet: !!cfg.oauthClientId,
        clientSecretSet: !!cfg.oauthClientSecret,
        refreshTokenSet: !!cfg.oauthRefreshToken,
        redirectUri: cfg.oauthRedirectUri,
      },
      ready,
      lastSync,
    };
  }

  app.get("/api/admin/upload/status", requireAnyPerm("DATA_UPLOAD", "REPORT_EXPORT_CSV"), (req, res) => {
    try {
      const cfg = getUploadConfigStatus();
      return res.json({ ok: true, config: cfg });
    } catch (e) {
      console.error("[admin/upload/status]", e);
      return res.status(500).json({ ok: false, error: "Failed to load upload status." });
    }
  });

  app.post("/api/admin/upload/test", requirePerm("SETTINGS_MANAGE"), async (req, res) => {
    try {
      const cfg = resolveDriveConfig(req.body || {});
      const folderId = normalizeDriveFolderId(cfg.folderId || "");
      if (!folderId) {
        return res.status(400).json({ ok: false, error: "Missing Google Drive folder ID." });
      }

      const accessToken = await getDriveAccessToken("https://www.googleapis.com/auth/drive.file", req.body || {});
      let folderMeta;
      try {
        folderMeta = await getDriveFileMeta({ accessToken, fileId: folderId });
      } catch (e) {
        let about = null;
        try { about = await getDriveAbout({ accessToken }); } catch {}
        return res.status(400).json({
          ok: false,
          error: String((e && e.message) || e || "Failed to read Drive folder metadata."),
          diagnostics: {
            authMode: cfg.authMode,
            folderIdInput: String((req.body && req.body.folderId) || cfg.folderId || ""),
            folderIdNormalized: folderId,
            oauthUserEmail: String(about?.user?.emailAddress || ""),
            oauthUserName: String(about?.user?.displayName || ""),
            hints: [
              "Ensure this exact folder is accessible by the connected Google account.",
              "If you pasted a full URL, re-save folder using only ID or /folders/<id> URL.",
              "If this is a Shared Drive folder, verify the connected account is a member.",
            ],
          },
        });
      }
      if (cfg.authMode === "service_account" && !folderMeta.driveId) {
        return res.status(400).json({
          ok: false,
          error: "Target folder is not in a Shared Drive. Service-account uploads require Shared Drive for this setup.",
          folderMeta: {
            id: String(folderMeta.id || folderId),
            name: String(folderMeta.name || ""),
            mimeType: String(folderMeta.mimeType || ""),
            driveId: "",
          },
        });
      }
      const ts = Date.now();
      const fileName = `qsys_sync_test_${ts}.txt`;
      const content = Buffer.from(`QSys Google Drive sync test\nTimestamp: ${ts}\n`, "utf8");
      const uploaded = await uploadBufferToDrive({
        accessToken,
        folderId,
        fileName,
        mimeType: "text/plain",
        fileBuffer: content,
      });

      return res.json({
        ok: true,
        message: "Connection test succeeded.",
        authMode: cfg.authMode,
        folderMeta: {
          id: String(folderMeta.id || folderId),
          name: String(folderMeta.name || ""),
          driveId: String(folderMeta.driveId || ""),
        },
        uploaded,
      });
    } catch (e) {
      console.error("[admin/upload/test]", e);
      return res.status(500).json({
        ok: false,
        error: String((e && e.message) || e || "Connection test failed."),
      });
    }
  });

  app.get("/api/admin/reports/analytics", requirePerm("REPORT_EXPORT_CSV"), requireProvisionedFeatureApi("reporting.advanced_center", "reporting.historical_analytics", "reporting.branch_trends"), (req, res) => {
    try {
      const days = Number(req.query.days || 30) || 30;
      const insights = computeHistoricalInsights(days);
      return res.json({ ok: true, insights });
    } catch (e) {
      console.error("[reports/analytics]", e);
      return res.status(500).json({ ok: false, error: "Failed to load report analytics." });
    }
  });

  let scheduledReportsInProgress = false;
  async function runScheduledReportExport(trigger = "manual", actor = "SYSTEM") {
    if (scheduledReportsInProgress) {
      return { ok: false, skipped: true, reason: "in_progress" };
    }
    const config = getScheduledReportConfig();
    if (!config.enabled && trigger === "timer") {
      return { ok: false, skipped: true, reason: "disabled" };
    }
    if (trigger === "timer" && !isFeatureProvisioned(db, "reporting.scheduled_csv")) {
      return { ok: false, skipped: true, reason: "feature_disabled" };
    }
    const marker = trigger === "timer" ? getScheduleDueMarker(config) : `manual_${Date.now()}`;
    const lastResult = getScheduledReportLastResult();
    if (trigger === "timer" && !marker) {
      return { ok: false, skipped: true, reason: "not_due" };
    }
    if (trigger === "timer" && String(lastResult?.runMarker || "") === String(marker || "")) {
      return { ok: false, skipped: true, reason: "already_ran" };
    }

    scheduledReportsInProgress = true;
    try {
      const scope = computeScheduledReportScope(config.scopePreset);
      const exportFolder = resolveScheduledReportFolder(config);
      const folderStamp = fileStampNow();
      const targetFolder = path.join(exportFolder, folderStamp);
      fs.mkdirSync(targetFolder, { recursive: true });
      const waitRef = parseWaitRef("hours:2");
      const files = collectExportableReportFiles({
        from: scope.from,
        to: scope.to,
        sinceMs: null,
        scopeLabel: scope.scopeLabel,
        waitRef,
        reportKeys: config.reportKeys,
        generatedBy: actor,
      });
      const written = [];
      for (const file of files) {
        const outPath = path.join(targetFolder, file.name);
        fs.writeFileSync(outPath, file.data);
        written.push({
          key: file.key,
          fileName: file.name,
          filePath: outPath,
          sizeBytes: Buffer.byteLength(file.data),
        });
      }
      const result = {
        ok: true,
        trigger,
        runMarker: marker,
        startedAt: Date.now(),
        from: scope.from,
        to: scope.to,
        scopeLabel: scope.scopeLabel,
        exportFolder: targetFolder,
        files: written,
      };
      setAppSetting(REPORT_SCHEDULE_LAST_RESULT_KEY, JSON.stringify(result));
      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "REPORT_SCHEDULED_EXPORT_RUN",
        JSON.stringify({
          actor,
          trigger,
          runMarker: marker,
          from: scope.from,
          to: scope.to,
          scopeLabel: scope.scopeLabel,
          exportFolder: targetFolder,
          files: written,
        }),
        Date.now(),
      );
      return result;
    } finally {
      scheduledReportsInProgress = false;
    }
  }

  app.get("/api/admin/reports/schedule", requirePerm("REPORT_EXPORT_CSV"), requireProvisionedFeatureApi("reporting.scheduled_csv"), (_req, res) => {
    try {
      return res.json({ ok: true, schedule: getScheduledReportState() });
    } catch (e) {
      console.error("[reports/schedule/get]", e);
      return res.status(500).json({ ok: false, error: "Failed to load scheduled report settings." });
    }
  });

  app.post("/api/admin/reports/schedule", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("reporting.scheduled_csv"), express.json(), (req, res) => {
    try {
      const config = normalizeScheduledReportConfig(req.body || {});
      setAppSetting(REPORT_SCHEDULE_CONFIG_KEY, JSON.stringify(config));
      db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
        "REPORT_SCHEDULED_EXPORT_CONFIG_SAVED",
        JSON.stringify({ actor: actorFromReq(req), config }),
        Date.now(),
      );
      return res.json({ ok: true, schedule: getScheduledReportState() });
    } catch (e) {
      console.error("[reports/schedule/save]", e);
      return res.status(500).json({ ok: false, error: "Failed to save scheduled report settings." });
    }
  });

  app.post("/api/admin/reports/schedule/run", requirePerm("SETTINGS_MANAGE"), requireProvisionedFeatureApi("reporting.scheduled_csv"), async (req, res) => {
    try {
      const result = await runScheduledReportExport("manual", actorFromReq(req));
      return res.json({ ok: true, result, schedule: getScheduledReportState() });
    } catch (e) {
      console.error("[reports/schedule/run]", e);
      return res.status(500).json({ ok: false, error: "Failed to run scheduled report export." });
    }
  });

  app.post("/api/admin/upload", requireAnyPerm("DATA_UPLOAD", "REPORT_EXPORT_CSV"), async (req, res) => {
    try {
      const cfg = resolveDriveConfig();
      const folderId = normalizeDriveFolderId(cfg.folderId || "");
      if (!folderId) {
        return res.status(400).json({
          ok: false,
          error: "Missing Google Drive folder ID. Set GDRIVE_FOLDER_ID or save gdrive.folderId in Setup.",
        });
      }

      const bc = getBranchCode();
      const businessDate = ensureBusinessDate(db);
      const isYmd = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "").trim());
      const bodyFrom = String(req.body?.from || "").trim();
      const bodyTo = String(req.body?.to || "").trim();
      const from = isYmd(bodyFrom) ? bodyFrom : businessDate;
      const to = isYmd(bodyTo) ? bodyTo : from;
      if (from > to) {
        return res.status(400).json({ ok: false, error: "Invalid scope: from cannot be after to." });
      }
      let sinceMs = null;
      const bodySinceMs = Number(req.body?.sinceMs);
      const bodySinceHours = Number(req.body?.sinceHours);
      if (Number.isFinite(bodySinceMs) && bodySinceMs > 0) {
        sinceMs = Math.floor(bodySinceMs);
      } else if (Number.isFinite(bodySinceHours) && bodySinceHours > 0) {
        sinceMs = Date.now() - (bodySinceHours * 3600 * 1000);
      }
      const waitRef = parseWaitRef(String(req.body?.waitRef || "hours:2"));
      const scopeLabel = String(req.body?.scopeLabel || "").trim();
      const wantedReportKeys = new Set(
        (Array.isArray(req.body?.reportKeys) ? req.body.reportKeys : [])
          .map((v) => String(v || "").trim())
          .filter(Boolean)
      );
      const selectedUploadKeys = wantedReportKeys.size
        ? Array.from(wantedReportKeys)
        : ["tickets", "daily_summary_csv", "daily_summary_html", "custom_summary"];
      const files = collectExportableReportFiles({
        from,
        to,
        sinceMs,
        scopeLabel,
        waitRef,
        reportKeys: selectedUploadKeys,
        generatedBy: "SYSTEM_UPLOAD",
        includeDailyHtml: true,
      });
      if (!files.length) {
        return res.status(400).json({ ok: false, error: "No reports selected for upload." });
      }

      const scope = "https://www.googleapis.com/auth/drive.file";
      const accessToken = await getDriveAccessToken(scope);
      const folderMeta = await getDriveFileMeta({ accessToken, fileId: folderId });
      if (cfg.authMode === "service_account" && !folderMeta.driveId) {
        return res.status(400).json({
          ok: false,
          error: "Target folder is not in a Shared Drive. Service-account uploads require Shared Drive for this setup.",
        });
      }
      const branchFolderName = safeFilePart(bc || "BRANCH");
      const dateFolderName = safeFilePart(businessDate || from || "date");
      const branchFolder = await ensureDriveChildFolder({
        accessToken,
        parentId: folderId,
        folderName: branchFolderName,
      });
      const dateFolder = await ensureDriveChildFolder({
        accessToken,
        parentId: String(branchFolder.folder.id || ""),
        folderName: dateFolderName,
      });
      const targetFolderId = String(dateFolder.folder.id || folderId);
      const uploaded = [];
      for (const f of files) {
        const u = await uploadBufferToDriveWithRetry({
          accessToken,
          folderId: targetFolderId,
          fileName: f.name,
          mimeType: f.mimeType,
          fileBuffer: f.data,
          maxAttempts: 3,
        });
        uploaded.push(u);
      }

      const successPayload = {
        ok: true,
        at: Date.now(),
        branchCode: bc,
        businessDate,
        from,
        to,
        scopeLabel: scopeLabel || (from === to ? from : `${from}_to_${to}`),
        sinceMs,
        waitRef: `${waitRef.type}:${waitRef.value}`,
        folderId,
        targetFolderId,
        targetFolderPath: `${branchFolderName}/${dateFolderName}`,
        createdFolders: {
          branch: branchFolder.created,
          date: dateFolder.created,
        },
        uploaded,
      };
      try {
        setAppSetting("upload.lastResultJson", JSON.stringify(successPayload));
      } catch {}

      return res.json({
        ok: true,
        message: `Uploaded ${uploaded.length} report file(s) to Google Drive.`,
        authMode: cfg.authMode,
        branchCode: bc,
        businessDate,
        from,
        to,
        sinceMs,
        waitRef: `${waitRef.type}:${waitRef.value}`,
        folderId,
        targetFolderId,
        targetFolderPath: `${branchFolderName}/${dateFolderName}`,
        uploaded,
      });
    } catch (e) {
      console.error("[admin/upload]", e);
      try {
        setAppSetting(
          "upload.lastResultJson",
          JSON.stringify({
            ok: false,
            at: Date.now(),
            error: String((e && e.message) || e || "Upload failed."),
          })
        );
      } catch {}
      return res.status(500).json({
        ok: false,
        error: String((e && e.message) || e || "Upload failed."),
      });
    }
  });

  /* ---------- GUEST: CREATE QUEUE ---------- */
  app.post("/api/queue/create", rateLimitQueueCreate, (req, res) => {
    try {
      const name = String(req.body.name || "").trim();
      const pax = Number(req.body.pax || 1);
      const priorityType = normalizePriority(req.body.priorityType);

      if (!name) return res.status(400).json({ ok: false, error: "Name is required." });
      if (!Number.isFinite(pax) || pax < 1 || pax > 50)
        return res.status(400).json({ ok: false, error: "Pax must be 1–50." });

      const businessDate = ensureBusinessDate(db);
      const bc = getBranchCode();
      const groupCode = computeGroupCode({ priorityType, pax });

      const isPriority = priorityType !== "NONE";

      // Regular queue numbers: A/B/C/D sequence (shared for non-priority)
      const regRow = db
        .prepare(
          `
        SELECT COALESCE(MAX(queueNum), 0) AS mx
        FROM queue_items
        WHERE branchCode=? AND businessDate=? AND groupCode=?
          AND (priorityType IS NULL OR priorityType='NONE')
      `
        )
        .get(bc, businessDate, groupCode);

      const nextReg = (regRow?.mx || 0) + 1;

      // Priority queue numbers: separate per bucket (PA/PB/PC/PD)
      const prRow = db
        .prepare(
          `
        SELECT COALESCE(MAX(queueNum), 0) AS mx
        FROM queue_items
        WHERE branchCode=? AND businessDate=? AND groupCode=?
          AND (priorityType IS NOT NULL AND priorityType!='NONE')
      `
        )
        .get(bc, businessDate, groupCode);

      const nextPr = (prRow?.mx || 0) + 1;

      // Use independent counters per bucket:
      // - Regular queueNum increments only among regular tickets
      // - Priority queueNum increments only among priority tickets (displayed as P{bucket}-NN)
      const queueNum = isPriority ? nextPr : nextReg;
      const id = randomUUID();
      const createdAtLocal = Date.now();

      db.prepare(
        `
        INSERT INTO queue_items
          (id, branchCode, businessDate, groupCode, queueNum,
           name, pax, status, priorityType, createdAtLocal)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'WAITING', ?, ?)
      `
      ).run(
        id,
        bc,
        businessDate,
        groupCode,
        queueNum,
        name,
        pax,
        priorityType,
        createdAtLocal
      );

      db.prepare(
        `
        INSERT INTO audit_logs (action, payload, createdAt)
        VALUES (?, ?, ?)
      `
      ).run(
        "QUEUE_CREATE",
        JSON.stringify({ id, groupCode, queueNum, name, pax, priorityType, businessDate }),
        Date.now()
      );

      emitChanged(app, db, "QUEUE_CREATE");
      res.json({ ok: true, id, businessDate, groupCode, queueNum });
    } catch (e) {
      console.error("[queue/create]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- STAFF: CLEAR CALLED ---------- */
  app.post("/api/staff/clear-called", requirePerm("QUEUE_CLEAR_CALLED"), (req, res) => {
    const now = Date.now();
    try {
      const groupCode = normalizeGroup(req.body.groupCode);
      if (!groupCode) return res.status(400).json({ ok: false, error: "Invalid group." });

      const businessDate = ensureBusinessDate(db);
      const bc = getBranchCode();
      const actor = actorFromReq(req);

      const called = db
        .prepare(
          `
      SELECT id, groupCode, queueNum, name, status, calledAt, next_calls, calledNote, seatedAt, skippedAt,
             calledByUserId, calledByName, calledStation
      FROM queue_items
      WHERE branchCode=? AND businessDate=? AND groupCode=? AND status='CALLED'
      LIMIT 1
    `
        )
        .get(bc, businessDate, groupCode);

      if (!called) return res.json({ ok: false, error: "No CALLED ticket to clear." });

      // Preserve call history: move current calledAt into next_calls before clearing.
      const currentCalledAt = Number(called.calledAt || 0);
      const prevNextCalls = String(called.next_calls || "").trim();
      const parts = prevNextCalls ? prevNextCalls.split(",").map((s) => s.trim()).filter(Boolean) : [];
      if (Number.isFinite(currentCalledAt) && currentCalledAt > 0) {
        parts.push(String(currentCalledAt));
      }
      const mergedNextCalls = parts.join(",");

      db.prepare(
        `
      UPDATE queue_items
      SET status='WAITING', calledAt=NULL, next_calls=?, calledNote=NULL, calledByUserId=NULL, calledByName=NULL, calledStation=NULL
      WHERE id=?
    `
      ).run(mergedNextCalls, called.id);

      const undoExpiresAt = now + 30 * 1000;
      setStaffUndo(req, {
        action: "QUEUE_CLEAR_CALLED",
        resultingStatus: "WAITING",
        actorUserId: actor?.userId || null,
        branchCode: bc,
        businessDate,
        groupCode,
        ticketId: called.id,
        expiresAt: undoExpiresAt,
        previous: {
          status: called.status,
          calledAt: called.calledAt ?? null,
          next_calls: called.next_calls ?? null,
          calledNote: called.calledNote ?? null,
          seatedAt: called.seatedAt ?? null,
          skippedAt: called.skippedAt ?? null,
          calledByUserId: called.calledByUserId ?? null,
          calledByName: called.calledByName ?? null,
          calledStation: called.calledStation ?? null,
        },
      });

      db.prepare(
        `
      INSERT INTO audit_logs (action, payload, createdAt)
      VALUES (?, ?, ?)
    `
      ).run("QUEUE_CLEAR_CALLED", JSON.stringify({ actor, ...called, businessDate }), now);

      emitChanged(app, db, "QUEUE_CLEAR_CALLED");
      res.json({
        ok: true,
        cleared: called,
        undo: { available: true, action: "QUEUE_CLEAR_CALLED", expiresAt: undoExpiresAt },
      });
    } catch (e) {
      console.error("[staff/clear-called]", e);
      res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- STAFF: CALL NEXT ---------- */
  // Moves the next eligible WAITING ticket to CALLED for one group/bucket.
  app.post("/api/staff/call-next", requirePerm("QUEUE_CALL_NEXT"), (req, res) => {
    const now = Date.now();

    try {
      const groupCode = normalizeGroup(req.body.groupCode);
      if (!groupCode) return res.status(400).json({ ok: false, error: "Invalid group." });
      clearStaffUndo(req);

      // Calling behavior within the same bucket:
      // - AUTO (default): Priority first, then regular (previous behavior)
      // - PRIORITY: Priority-only
      // - REGULAR: Regular-only
      const pick = String(req.body.pick || "AUTO").toUpperCase();
      const wantPriorityOnly = pick === "PRIORITY";
      const wantRegularOnly = pick === "REGULAR";

      const businessDate = ensureBusinessDate(db);
      const bc = getBranchCode();
      const actor = actorFromReq(req);
      const stationRaw = String(req.body.station || "").trim();
      const station = stationRaw ? stationRaw.slice(0, 32) : null;

      const tx = db.transaction(() => {
        const existing = db
          .prepare(
            `
        SELECT id, groupCode, queueNum, name
        FROM queue_items
        WHERE branchCode=? AND businessDate=? AND groupCode=? AND status='CALLED'
        LIMIT 1
      `
          )
          .get(bc, businessDate, groupCode);

        if (existing) {
          const err = new Error("A ticket is already CALLED.");
          err.http = 200;
          throw err;
        }

        const next = db
          .prepare(
            `
        SELECT id, groupCode, queueNum, priorityType, name, pax, status
        FROM queue_items
        WHERE branchCode=? AND businessDate=? AND groupCode=? AND status='WAITING'
          AND (
            CASE
              WHEN ?=1 THEN (priorityType IS NOT NULL AND priorityType!='NONE')
              WHEN ?=1 THEN (priorityType IS NULL OR priorityType='NONE')
              ELSE 1
            END
          )
        ORDER BY
          CASE
            WHEN ?=1 THEN queueNum
            WHEN ?=1 THEN queueNum
            ELSE CASE WHEN (priorityType IS NOT NULL AND priorityType!='NONE') THEN 0 ELSE 1 END
          END ASC,
          queueNum ASC
        LIMIT 1
      `
          )
          .get(
            bc,
            businessDate,
            groupCode,
            wantPriorityOnly ? 1 : 0,
            wantRegularOnly ? 1 : 0,
            wantPriorityOnly ? 1 : 0,
            wantRegularOnly ? 1 : 0
          );

        if (!next) {
          const msg = wantPriorityOnly
            ? "No PRIORITY waiting tickets."
            : wantRegularOnly
              ? "No REGULAR waiting tickets."
              : "No waiting tickets.";
          const err = new Error(msg);
          err.http = 200;
          throw err;
        }

        db.prepare(
          `
        UPDATE queue_items
        SET status='CALLED', calledAt=?, calledNote=NULL, calledByUserId=?, calledByName=?, calledStation=?
        WHERE id=?
      `
        ).run(now, actor?.userId || null, actor?.fullName || null, station, next.id);

        db.prepare(
          `
        INSERT INTO daily_group_stats (
          businessDate, branchCode, groupCode,
          registeredCount, calledCount, seatedCount, skippedCount, overrideCalledCount,
          waitSumMinutes, waitCount,
          createdAt, updatedAt
        ) VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0, 0, ?, ?)
        ON CONFLICT(businessDate, branchCode, groupCode) DO NOTHING
      `
        ).run(businessDate, bc, groupCode, now, now);

        db.prepare(
          `
        UPDATE daily_group_stats
        SET calledCount = calledCount + 1,
            updatedAt = ?
        WHERE businessDate=? AND branchCode=? AND groupCode=?
      `
        ).run(now, businessDate, bc, groupCode);

        db.prepare(
          `
        INSERT INTO audit_logs (action, payload, createdAt)
        VALUES (?, ?, ?)
      `
        ).run(
          "QUEUE_CALL",
          JSON.stringify({ actor, ...next, status: "CALLED", branchCode: bc, businessDate }),
          now
        );

        return {
          ...next,
          status: "CALLED",
          calledByUserId: actor?.userId || null,
          calledByName: actor?.fullName || null,
          calledStation: station,
        };
      });

      const called = tx();
      triggerDisplayAnnouncement(called);
      emitChanged(app, db, "QUEUE_CALL", { groupCode });
      return res.json({ ok: true, called });
    } catch (e) {
      if (e && typeof e.http === "number") {
        return res.status(e.http).json({ ok: false, error: e.message });
      }
      console.error("[staff/call-next]", e);
      return res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  
  /* ---------- STAFF: CALL AGAIN (RE-ANNOUNCE CURRENT CALLED) ---------- */
  // Appends additional "called again" timestamps (Manila local time) to queue_items.next_calls.
  // Initial call remains stored in calledAt (epoch ms) and is NOT modified here.
  app.post("/api/staff/call-again", requirePerm("QUEUE_CALL_NEXT"), (req, res) => {
    const now = Date.now();

    try {
      const groupCode = normalizeGroup(req.body.groupCode);
      if (!groupCode) return res.status(400).json({ ok: false, error: "Invalid group." });
      clearStaffUndo(req);

      const businessDate = ensureBusinessDate(db);
      const bc = getBranchCode();
      const actor = actorFromReq(req);
      const stationRaw = String(req.body.station || "").trim();
      const station = stationRaw ? stationRaw.slice(0, 32) : null;

      const called = db
        .prepare(
          `
        SELECT id, groupCode, queueNum, priorityType, name, pax, status, calledAt, next_calls, calledStation
        FROM queue_items
        WHERE branchCode=? AND businessDate=? AND groupCode=? AND status='CALLED'
        LIMIT 1
      `
        )
        .get(bc, businessDate, groupCode);

      if (!called) return res.json({ ok: false, error: "No CALLED ticket in this group." });

      const t = formatTimeManila(now);
      const prev = String(called.next_calls || "").trim();
      const nextCalls = prev ? `${prev}, ${t}` : t;

      db.prepare(
        `
        UPDATE queue_items
        SET next_calls=?, calledByUserId=?, calledByName=?, calledStation=?
        WHERE id=?
      `
      ).run(nextCalls, actor?.userId || null, actor?.fullName || null, (station || called.calledStation || null), called.id);

      db.prepare(
        `
        INSERT INTO audit_logs (action, payload, createdAt)
        VALUES (?, ?, ?)
      `
      ).run(
        "QUEUE_CALL_AGAIN",
        JSON.stringify({
          actor,
          id: called.id,
          groupCode: called.groupCode,
          queueNum: called.queueNum,
          name: called.name,
          businessDate,
          branchCode: bc,
          time: t,
        }),
        now
      );      // Imperative recall: tell display to replay attention (chime + pulse) without state diffing
      try {
        const io = req.app.get("io");
        if (io) io.emit("display:recall", { id: called.id, groupCode: called.groupCode, at: now });
      } catch {}
      triggerDisplayAnnouncement(called);

      // Also notify other clients that something changed (overview/SSE etc.)
      emitChanged(req.app, db, "QUEUE_CALL_AGAIN", { groupCode, id: called.id });

      return res.json({
        ok: true,
        called: {
          ...called,
          next_calls: nextCalls,
          calledByUserId: actor?.userId || null,
          calledByName: actor?.fullName || null,
          calledStation: station || called.calledStation || null,
        },
        time: t,
      });
    } catch (e) {
      console.error("[staff/call-again]", e);
      return res.status(500).json({ ok: false, error: "Server error." });
    }
  });

/* ---------- STAFF: CALL SPECIFIC (OVERRIDE) ---------- */
  // SECURITY ADDON:
  // - If current user has QUEUE_CALL_OVERRIDE -> allow
  // - Else require supervisorUserId + supervisorPin (step-up)
  app.post("/api/staff/call-specific", requireAuth, (req, res) => {
    const now = Date.now();

    try {
      const groupCode = normalizeGroup(req.body.groupCode);
      if (!groupCode) return res.status(400).json({ ok: false, error: "Invalid group." });
      clearStaffUndo(req);

      const id = String(req.body.id || "").trim();
      if (!id) return res.status(400).json({ ok: false, error: "Missing id." });

      const noteRaw = String(req.body.note || "").trim();
      const note = noteRaw ? noteRaw.slice(0, 200) : null;
      const stationRaw = String(req.body.station || "").trim();
      const station = stationRaw ? stationRaw.slice(0, 32) : null;

      const businessDate = ensureBusinessDate(db);
      const bc = getBranchCode();

      const actor = actorFromReq(req);
      const user = getSessionUser(req);

      let approvedBy = null;

      if (!hasPerm(user, "QUEUE_CALL_OVERRIDE")) {
        const supId = String(
          req.body.supervisorUserId || req.body.supervisorUser || req.body.supervisorName || ""
        ).trim();
        const supPin = String(req.body.supervisorPin || "").trim();
        if (!supId || !supPin) {
          return res.status(403).json({ ok: false, error: "Supervisor approval required" });
        }

        const sup = db
          .prepare(
            `
          SELECT userId, fullName, pinHash, roleId, isActive
          FROM users
          WHERE userId=? OR lower(fullName)=lower(?)
          LIMIT 1
        `
          )
          .get(supId, supId);

        if (!sup || !sup.isActive) return res.status(403).json({ ok: false, error: "Invalid supervisor" });

        const okPin = bcrypt.compareSync(supPin, sup.pinHash);
        if (!okPin) return res.status(403).json({ ok: false, error: "Invalid supervisor PIN" });

        if (!hasPerm({ roleId: sup.roleId }, "QUEUE_CALL_OVERRIDE")) {
          return res.status(403).json({ ok: false, error: "Supervisor not allowed" });
        }

        approvedBy = { userId: sup.userId, fullName: sup.fullName, roleId: String(sup.roleId || "").toUpperCase() };
      }

      const tx = db.transaction(() => {
        const existing = db
          .prepare(
            `
          SELECT id, groupCode, queueNum, name
          FROM queue_items
          WHERE branchCode=? AND businessDate=? AND groupCode=? AND status='CALLED'
          LIMIT 1
        `
          )
          .get(bc, businessDate, groupCode);

        if (existing) {
          const err = new Error(`Already CALLED: ${existing.groupCode}-${existing.queueNum}. Seat/Clear first.`);
          err.http = 200;
          err.code = "ALREADY_CALLED";
          throw err;
        }

        const target = db
          .prepare(
            `
          SELECT id, groupCode, queueNum, name, pax, status
          FROM queue_items
          WHERE id=?
            AND branchCode=?
            AND businessDate=?
            AND groupCode=?
          LIMIT 1
        `
          )
          .get(id, bc, businessDate, groupCode);

        if (!target) {
          const err = new Error("Ticket not found for this group/day.");
          err.http = 404;
          err.code = "NOT_FOUND";
          throw err;
        }

        if (target.status !== "WAITING") {
          const err = new Error("Ticket is not WAITING.");
          err.http = 400;
          err.code = "NOT_WAITING";
          throw err;
        }

        db.prepare(
          `
        UPDATE queue_items
        SET status='CALLED', calledAt=?, calledNote=?, calledByUserId=?, calledByName=?, calledStation=?
        WHERE id=?
      `
        ).run(now, note, actor?.userId || null, actor?.fullName || null, station, id);

        db.prepare(
          `
        INSERT INTO daily_group_stats (
          businessDate, branchCode, groupCode,
          registeredCount, calledCount, seatedCount, skippedCount, overrideCalledCount,
          waitSumMinutes, waitCount,
          createdAt, updatedAt
        ) VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0, 0, ?, ?)
        ON CONFLICT(businessDate, branchCode, groupCode) DO NOTHING
      `
        ).run(businessDate, bc, groupCode, now, now);

        db.prepare(
          `
        UPDATE daily_group_stats
        SET overrideCalledCount = overrideCalledCount + 1,
            calledCount = calledCount + 1,
            updatedAt = ?
        WHERE businessDate = ?
          AND branchCode = ?
          AND groupCode = ?
      `
        ).run(now, businessDate, bc, groupCode);

        db.prepare(
          `
        INSERT INTO audit_logs (action, payload, createdAt)
        VALUES (?, ?, ?)
      `
        ).run(
          "QUEUE_CALL_OVERRIDE",
          JSON.stringify({
            actor,
            approvedBy,
            id,
            branchCode: bc,
            groupCode,
            queueNum: target.queueNum,
            name: target.name,
            pax: target.pax,
            note,
            businessDate,
          }),
          now
        );

        return {
          ...target,
          status: "CALLED",
          calledAt: now,
          calledNote: note,
          calledByUserId: actor?.userId || null,
          calledByName: actor?.fullName || null,
          calledStation: station,
        };
      });

      const called = tx();
      triggerDisplayAnnouncement(called);
      emitChanged(app, db, "QUEUE_CALL", { groupCode });
      return res.json({ ok: true, called });
    } catch (e) {
      if (e && typeof e.http === "number") {
        return res.status(e.http).json({ ok: false, error: e.message || "Error." });
      }
      console.error("[staff/call-specific]", e);
      return res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- STAFF: SEAT CALLED ---------- */
  // Marks current CALLED ticket as SEATED and updates daily counters/audit.
  app.post("/api/staff/seat-called", requirePerm("QUEUE_SEAT"), (req, res) => {
    const now = Date.now();

    try {
      const groupCode = normalizeGroup(req.body.groupCode);
      if (!groupCode) return res.status(400).json({ ok: false, error: "Invalid group." });

      const businessDate = ensureBusinessDate(db);
      const bc = getBranchCode();
      const actor = actorFromReq(req);

      const tx = db.transaction(() => {
        const called = db
          .prepare(
            `
        SELECT id, groupCode, queueNum, name, pax, status, calledAt, next_calls, calledNote, seatedAt, skippedAt,
               calledByUserId, calledByName, calledStation
        FROM queue_items
        WHERE branchCode=? AND businessDate=? AND groupCode=? AND status='CALLED'
        LIMIT 1
      `
          )
          .get(bc, businessDate, groupCode);

        if (!called) {
          const err = new Error("No CALLED ticket.");
          err.http = 200;
          throw err;
        }

        db.prepare(
          `
        UPDATE queue_items
        SET status='SEATED', seatedAt=?
        WHERE id=?
      `
        ).run(now, called.id);

        db.prepare(
          `
        INSERT INTO daily_group_stats (
          businessDate, branchCode, groupCode,
          registeredCount, calledCount, seatedCount, skippedCount, overrideCalledCount,
          waitSumMinutes, waitCount,
          createdAt, updatedAt
        ) VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0, 0, ?, ?)
        ON CONFLICT(businessDate, branchCode, groupCode) DO NOTHING
      `
        ).run(businessDate, bc, groupCode, now, now);

        db.prepare(
          `
        UPDATE daily_group_stats
        SET seatedCount = seatedCount + 1,
            updatedAt = ?
        WHERE businessDate=? AND branchCode=? AND groupCode=?
      `
        ).run(now, businessDate, bc, groupCode);

        db.prepare(
          `
        INSERT INTO audit_logs (action, payload, createdAt)
        VALUES (?, ?, ?)
      `
        ).run(
          "QUEUE_SEAT",
          JSON.stringify({ actor, ...called, status: "SEATED", branchCode: bc, businessDate }),
          now
        );

        return { ...called, status: "SEATED" };
      });

      const seated = tx();
      const undoExpiresAt = now + 30 * 1000;
      setStaffUndo(req, {
        action: "QUEUE_SEAT",
        resultingStatus: "SEATED",
        actorUserId: actor?.userId || null,
        branchCode: bc,
        businessDate,
        groupCode,
        ticketId: seated.id,
        expiresAt: undoExpiresAt,
        previous: {
          status: "CALLED",
          calledAt: seated.calledAt ?? null,
          next_calls: seated.next_calls ?? null,
          calledNote: seated.calledNote ?? null,
          seatedAt: seated.seatedAt ?? null,
          skippedAt: seated.skippedAt ?? null,
          calledByUserId: seated.calledByUserId ?? null,
          calledByName: seated.calledByName ?? null,
          calledStation: seated.calledStation ?? null,
        },
      });
      emitChanged(app, db, "QUEUE_SEAT", { groupCode });
      return res.json({
        ok: true,
        seated,
        undo: { available: true, action: "QUEUE_SEAT", expiresAt: undoExpiresAt },
      });
    } catch (e) {
      if (e && typeof e.http === "number") return res.status(e.http).json({ ok: false, error: e.message });
      console.error("[staff/seat-called]", e);
      return res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- STAFF: SKIP ---------- */
  // Skips current CALLED ticket, or the next WAITING ticket if none is called.
  app.post("/api/staff/skip", requirePerm("QUEUE_SKIP"), (req, res) => {
    const now = Date.now();

    try {
      const groupCode = normalizeGroup(req.body.groupCode);
      if (!groupCode) return res.status(400).json({ ok: false, error: "Invalid group." });

      const businessDate = ensureBusinessDate(db);
      const bc = getBranchCode();
      const actor = actorFromReq(req);

      const tx = db.transaction(() => {
        let target = db
          .prepare(
            `
        SELECT id, groupCode, queueNum, status, name, pax, calledAt, next_calls, calledNote, seatedAt, skippedAt,
               calledByUserId, calledByName, calledStation
        FROM queue_items
        WHERE branchCode=? AND businessDate=? AND groupCode=? AND status='CALLED'
        LIMIT 1
      `
          )
          .get(bc, businessDate, groupCode);

        if (!target) {
          target = db
            .prepare(
              `
          SELECT id, groupCode, queueNum, status, name, pax, calledAt, next_calls, calledNote, seatedAt, skippedAt,
                 calledByUserId, calledByName, calledStation
          FROM queue_items
          WHERE branchCode=? AND businessDate=? AND groupCode=? AND status='WAITING'
          ORDER BY queueNum ASC
          LIMIT 1
        `
            )
            .get(bc, businessDate, groupCode);
        }

        if (!target) {
          const err = new Error("Nothing to skip.");
          err.http = 200;
          throw err;
        }

        db.prepare(
          `
        UPDATE queue_items
        SET status='SKIPPED', skippedAt=?
        WHERE id=?
      `
        ).run(now, target.id);

        db.prepare(
          `
        INSERT INTO daily_group_stats (
          businessDate, branchCode, groupCode,
          registeredCount, calledCount, seatedCount, skippedCount, overrideCalledCount,
          waitSumMinutes, waitCount,
          createdAt, updatedAt
        ) VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0, 0, ?, ?)
        ON CONFLICT(businessDate, branchCode, groupCode) DO NOTHING
      `
        ).run(businessDate, bc, groupCode, now, now);

        db.prepare(
          `
        UPDATE daily_group_stats
        SET skippedCount = skippedCount + 1,
            updatedAt = ?
        WHERE businessDate=? AND branchCode=? AND groupCode=?
      `
        ).run(now, businessDate, bc, groupCode);

        db.prepare(
          `
        INSERT INTO audit_logs (action, payload, createdAt)
        VALUES (?, ?, ?)
      `
        ).run(
          "QUEUE_SKIP",
          JSON.stringify({ actor, ...target, status: "SKIPPED", branchCode: bc, businessDate }),
          now
        );

        return { ...target, status: "SKIPPED" };
      });

      const skipped = tx();
      const undoExpiresAt = now + 30 * 1000;
      setStaffUndo(req, {
        action: "QUEUE_SKIP",
        resultingStatus: "SKIPPED",
        actorUserId: actor?.userId || null,
        branchCode: bc,
        businessDate,
        groupCode,
        ticketId: skipped.id,
        expiresAt: undoExpiresAt,
        previous: {
          status: skipped.status,
          calledAt: skipped.calledAt ?? null,
          next_calls: skipped.next_calls ?? null,
          calledNote: skipped.calledNote ?? null,
          seatedAt: skipped.seatedAt ?? null,
          skippedAt: skipped.skippedAt ?? null,
          calledByUserId: skipped.calledByUserId ?? null,
          calledByName: skipped.calledByName ?? null,
          calledStation: skipped.calledStation ?? null,
        },
      });
      emitChanged(app, db, "QUEUE_SKIP", { groupCode });
      return res.json({
        ok: true,
        skipped,
        undo: { available: true, action: "QUEUE_SKIP", expiresAt: undoExpiresAt },
      });
    } catch (e) {
      if (e && typeof e.http === "number") return res.status(e.http).json({ ok: false, error: e.message });
      console.error("[staff/skip]", e);
      return res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  /* ---------- STAFF: UNDO LAST ACTION (SEAT/SKIP/CLEAR) ---------- */
  app.post("/api/staff/undo-last", requireAuth, (req, res) => {
    const now = Date.now();
    try {
      const actor = actorFromReq(req);
      const undo = getStaffUndo(req);
      if (!undo) return res.status(400).json({ ok: false, error: "Nothing to undo." });
      if (Number(undo.expiresAt || 0) <= now) {
        clearStaffUndo(req);
        return res.status(400).json({ ok: false, error: "Undo window expired." });
      }
      if (undo.actorUserId && actor?.userId && undo.actorUserId !== actor.userId) {
        return res.status(403).json({ ok: false, error: "Undo is locked to the original staff user." });
      }
      if (!["QUEUE_SEAT", "QUEUE_SKIP", "QUEUE_CLEAR_CALLED"].includes(String(undo.action || ""))) {
        clearStaffUndo(req);
        return res.status(400).json({ ok: false, error: "Unsupported undo action." });
      }

      const bc = String(undo.branchCode || getBranchCode());
      const businessDate = String(undo.businessDate || ensureBusinessDate(db));
      const groupCode = normalizeGroup(undo.groupCode);
      const ticketId = String(undo.ticketId || "");
      const previous = undo.previous || {};
      if (!groupCode || !ticketId) {
        clearStaffUndo(req);
        return res.status(400).json({ ok: false, error: "Undo payload is invalid." });
      }

      const tx = db.transaction(() => {
        const cur = db
          .prepare(
            `
          SELECT id, groupCode, status
          FROM queue_items
          WHERE id=? AND branchCode=? AND businessDate=?
          LIMIT 1
        `
          )
          .get(ticketId, bc, businessDate);
        if (!cur) {
          const err = new Error("Ticket not found.");
          err.http = 404;
          throw err;
        }
        if (cur.status !== undo.resultingStatus) {
          const err = new Error("Ticket state changed already. Cannot undo.");
          err.http = 409;
          throw err;
        }

        if (String(previous.status || "") === "CALLED") {
          const existingCalled = db
            .prepare(
              `
            SELECT id
            FROM queue_items
            WHERE branchCode=? AND businessDate=? AND groupCode=? AND status='CALLED' AND id<>?
            LIMIT 1
          `
            )
            .get(bc, businessDate, groupCode, ticketId);
          if (existingCalled) {
            const err = new Error("Another ticket is already CALLED in this group.");
            err.http = 409;
            throw err;
          }
        }

        db.prepare(
          `
          UPDATE queue_items
          SET status=?,
              calledAt=?,
              next_calls=?,
              calledNote=?,
              seatedAt=?,
              skippedAt=?,
              calledByUserId=?,
              calledByName=?,
              calledStation=?
          WHERE id=?
        `
        ).run(
          previous.status || "WAITING",
          previous.calledAt ?? null,
          previous.next_calls ?? null,
          previous.calledNote ?? null,
          previous.seatedAt ?? null,
          previous.skippedAt ?? null,
          previous.calledByUserId ?? null,
          previous.calledByName ?? null,
          previous.calledStation ?? null,
          ticketId
        );

        if (undo.action === "QUEUE_SEAT") {
          db.prepare(
            `
            UPDATE daily_group_stats
            SET seatedCount = CASE WHEN seatedCount > 0 THEN seatedCount - 1 ELSE 0 END,
                updatedAt = ?
            WHERE businessDate=? AND branchCode=? AND groupCode=?
          `
          ).run(now, businessDate, bc, groupCode);
        }
        if (undo.action === "QUEUE_SKIP") {
          db.prepare(
            `
            UPDATE daily_group_stats
            SET skippedCount = CASE WHEN skippedCount > 0 THEN skippedCount - 1 ELSE 0 END,
                updatedAt = ?
            WHERE businessDate=? AND branchCode=? AND groupCode=?
          `
          ).run(now, businessDate, bc, groupCode);
        }

        db.prepare(
          `
          INSERT INTO audit_logs (action, payload, createdAt)
          VALUES (?, ?, ?)
        `
        ).run(
          "QUEUE_UNDO",
          JSON.stringify({
            actor,
            undoneAction: undo.action,
            ticketId,
            groupCode,
            branchCode: bc,
            businessDate,
            restoredStatus: previous.status || "WAITING",
          }),
          now
        );
      });

      tx();
      clearStaffUndo(req);
      emitChanged(app, db, "QUEUE_UNDO", { groupCode });
      return res.json({
        ok: true,
        undoneAction: undo.action,
        restored: { id: ticketId, status: previous.status || "WAITING", groupCode },
      });
    } catch (e) {
      if (e && typeof e.http === "number") return res.status(e.http).json({ ok: false, error: e.message || "Error." });
      console.error("[staff/undo-last]", e);
      return res.status(500).json({ ok: false, error: "Server error." });
    }
  });

  app.post("/api/staff/reopen-ticket", requirePerm("QUEUE_CLEAR_CALLED"), (req, res) => {
    try {
      if (!isFeatureProvisioned(db, "queue.reopen_completed")) {
        return res.status(404).json({ ok: false, error: "Feature not enabled." });
      }

      const ticketId = String(req.body?.id || "").trim();
      if (!ticketId) return res.status(400).json({ ok: false, error: "Ticket id is required." });

      const branchCode = getBranchCode();
      const businessDate = ensureBusinessDate(db);
      const actor = actorFromReq(req);
      const now = Date.now();

      const reopened = db.transaction(() => {
        const row = db.prepare(
          `
          SELECT id, branchCode, businessDate, groupCode, queueNum, name, pax, status, priorityType,
                 createdAtLocal, calledAt, next_calls, calledNote, seatedAt, skippedAt
          FROM queue_items
          WHERE id = ?
            AND branchCode = ?
            AND businessDate = ?
          LIMIT 1
          `
        ).get(ticketId, branchCode, businessDate);
        if (!row) {
          const err = new Error("Ticket not found for the current branch/day.");
          err.http = 404;
          throw err;
        }

        const currentStatus = String(row.status || "").toUpperCase();
        if (!["SEATED", "SKIPPED"].includes(currentStatus)) {
          const err = new Error("Only seated or skipped tickets can be reopened.");
          err.http = 400;
          throw err;
        }

        db.prepare(
          `
          UPDATE queue_items
          SET status='WAITING',
              calledAt=NULL,
              calledNote=NULL,
              seatedAt=NULL,
              skippedAt=NULL,
              calledByUserId=NULL,
              calledByName=NULL,
              calledStation=NULL
          WHERE id=?
          `
        ).run(ticketId);

        if (currentStatus === "SEATED") {
          db.prepare(
            `
            UPDATE daily_group_stats
            SET seatedCount = CASE WHEN seatedCount > 0 THEN seatedCount - 1 ELSE 0 END
            WHERE branchCode=? AND businessDate=? AND groupCode=?
            `
          ).run(branchCode, businessDate, row.groupCode);
        }
        if (currentStatus === "SKIPPED") {
          db.prepare(
            `
            UPDATE daily_group_stats
            SET skippedCount = CASE WHEN skippedCount > 0 THEN skippedCount - 1 ELSE 0 END
            WHERE branchCode=? AND businessDate=? AND groupCode=?
            `
          ).run(branchCode, businessDate, row.groupCode);
        }

        db.prepare(`INSERT INTO audit_logs(action, payload, createdAt) VALUES(?,?,?)`).run(
          "QUEUE_REOPEN_COMPLETED",
          JSON.stringify({
            actor,
            branchCode,
            businessDate,
            ticketId: row.id,
            groupCode: row.groupCode,
            queueNum: row.queueNum,
            priorityType: row.priorityType,
            previousStatus: currentStatus,
          }),
          now
        );

        return {
          ...row,
          previousStatus: currentStatus,
          status: "WAITING",
          calledAt: null,
          calledNote: null,
          seatedAt: null,
          skippedAt: null,
        };
      })();

      emitChanged(app, db, "QUEUE_REOPEN_COMPLETED", {
        id: reopened.id,
        groupCode: reopened.groupCode,
        previousStatus: reopened.previousStatus,
      });
      return res.json({ ok: true, reopened });
    } catch (e) {
      if (e && typeof e.http === "number") return res.status(e.http).json({ ok: false, error: e.message || "Error." });
      console.error("[staff/reopen-ticket]", e);
      return res.status(500).json({ ok: false, error: "Server error." });
    }
  });

function getBundledMediaDir() {
  // 1) Dev: server/static/media
  const p1 = path.join(__dirname, "static", "media");
  if (fs.existsSync(p1)) return p1;

  // 2) Packaged fallback attempts (won’t hurt in dev)
  if (process.resourcesPath) {
    const p2 = path.join(process.resourcesPath, "static", "media");
    if (fs.existsSync(p2)) return p2;

    const p3 = path.join(process.resourcesPath, "app.asar.unpacked", "server", "static", "media");
    if (fs.existsSync(p3)) return p3;

    const p4 = path.join(process.resourcesPath, "server", "static", "media");
    if (fs.existsSync(p4)) return p4;
  }

  return p1; // last resort
}

function listVideoFilesIn(dirAbs) {
  const exts = /\.(mp4|webm|m4v|mov)$/i;
  if (!dirAbs) return [];
  try {
    if (!fs.existsSync(dirAbs)) return [];
    return fs
      .readdirSync(dirAbs)
      .filter((f) => exts.test(f))
      // ignore hidden/system junk
      .filter((f) => !String(f).startsWith("."));
  } catch {
    return [];
  }
}

app.get("/media/custom/:name", requireDisplayAuth, (req, res) => {
  try {
    const base = String(getAppSetting("media.sourceDir") || "").trim();
    if (!base) return res.status(404).end();

    const name = String(req.params.name || "");
    const exts = /\.(mp4|webm|m4v|mov)$/i;
    if (!exts.test(name)) return res.status(400).end();

    // Path traversal defense
    const abs = path.resolve(base, name);
    const baseResolved = path.resolve(base);
    if (!abs.startsWith(baseResolved + path.sep)) return res.status(403).end();

    if (!fs.existsSync(abs)) return res.status(404).end();
    return res.sendFile(abs);
  } catch (e) {
    console.error("[media:custom]", e);
    return res.status(500).end();
  }
});

app.get("/wifi-qr-test", (req, res) => {
  res.sendFile(path.join(__dirname, "static", "wifi-qr-test.html"));
});

  /* ---------- MEDIA LIST ---------- */
app.get("/api/media/list", requireDisplayAuth, (req, res) => {

  try {
    const exts = /\.(mp4|webm|ogg|m4v|mov)$/i;
    const mediaAuthQuery = req.displayToken
      ? `token=${encodeURIComponent(String(req.displayToken || ""))}`
      : (req.query.key ? `key=${encodeURIComponent(String(req.query.key || ""))}` : "");

    // 1) Try custom folder
    const sourceDir = String(getAppSetting("media.sourceDir") || "").trim();
    if (sourceDir) {
      try {
        if (fs.existsSync(sourceDir) && fs.statSync(sourceDir).isDirectory()) {
          const customFiles = fs
            .readdirSync(sourceDir)
            .filter((f) => exts.test(f))
            .map(
              (f) =>
                `/media/custom/${encodeURIComponent(f)}${mediaAuthQuery ? `?${mediaAuthQuery}` : ""}`,
            );

          if (customFiles.length) {
            return res.json({ ok: true, files: customFiles, source: "custom", folder: sourceDir });
          }
          // If folder exists but no videos => fallback to bundled (do NOT return empty)
        }
      } catch (e) {
        // If anything about custom folder fails => fallback to bundled
        console.warn("[media:list] custom folder failed, falling back to bundled:", e.message || e);
      }
    }

    // 2) Bundled fallback
    const mediaDir = path.join(__dirname, "static", "media");
    if (!fs.existsSync(mediaDir)) return res.json({ ok: true, files: [], source: "bundled" });

    const files = fs
      .readdirSync(mediaDir)
      .filter((f) => exts.test(f))
      .map((f) => `/static/media/${encodeURIComponent(f)}`);

    return res.json({ ok: true, files, source: "bundled" });
  } catch (e) {
    console.error("[media:list]", e);
    res.status(500).json({ ok: false, files: [] });
  }
});



  function isAllowedLocalSocketOrigin(origin) {
    if (!origin) return true;
    try {
      const u = new URL(String(origin));
      const host = String(u.hostname || "").toLowerCase();
      if (!host) return false;
      if (host === "127.0.0.1" || host === "localhost" || host === "::1") return true;
      if (host.endsWith(".local")) return true;
      if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
      if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
      if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
      return false;
    } catch {
      return false;
    }
  }

  /* ---------- socket ---------- */
  const server = http.createServer(app);
  const io = new Server(server, {
    cors: {
      origin: (origin, cb) => {
        if (isAllowedLocalSocketOrigin(origin)) return cb(null, true);
        return cb(new Error("Not allowed by CORS"));
      },
    },
  });
  app.set("io", io);

  io.on("connection", (socket) => {
    socket.emit("hello", { ok: true, branchCode: getBranchCode(), branchName: getBranchName() });
    socket.emit("heartbeat", { ts: Date.now() });

    socket.on("ping", () => socket.emit("pong", { ts: Date.now() }));
    socket.on("guest:subscribe-ticket", (payload) => {
      try {
        const ticketId = String(payload?.ticketId || "").trim();
        if (!ticketId) {
          socket.emit("guest:ticket-status", { ok: false, error: "ticketId required" });
          return;
        }
        const statusPayload = buildGuestTicketStatus(ticketId);
        if (!statusPayload) {
          socket.emit("guest:ticket-status", { ok: false, ticketId, error: "not found" });
          return;
        }
        socket.data.guestTicketId = ticketId;
        socket.data.guestGroupCode = statusPayload.groupCode;
        socket.emit("guest:ticket-status", statusPayload);
      } catch (e) {
        socket.emit("guest:ticket-status", { ok: false, error: "subscribe failed" });
      }
    });
    socket.on("guest:unsubscribe-ticket", () => {
      delete socket.data.guestTicketId;
      delete socket.data.guestGroupCode;
    });

    // SECURITY: do not trust arbitrary client-triggered broadcast events.
    // Server-side emitChanged()/broadcast() remains the source of truth.
  });

  // Heartbeat: kiosks can use this to detect stale socket and auto-reload.
  setInterval(() => {
    try { io.emit("heartbeat", { ts: Date.now() }); } catch {}
  }, 10 * 1000);

  server.listen(port, "0.0.0.0", () => {
    console.log(`[QSysLocal] running on http://127.0.0.1:${port}`);
  });

  // Auto rollover watcher (midnight Manila)
  setInterval(() => {
    try {
      maybeAutoRolloverBusinessDate(db, app);
    } catch (e) {
      console.error("[auto-rollover]", e);
    }
  }, 30 * 1000);

  if (isFeatureProvisioned(db, "operations.startup_self_test")) {
    try {
      runStartupSelfTest("startup", "SYSTEM");
    } catch (e) {
      console.error("[ops/startup-self-test]", e);
    }
  }

  setInterval(() => {
    try {
      maybeRunAutoBackup("timer");
    } catch (e) {
      console.error("[ops/auto-backup]", e);
    }
  }, 5 * 60 * 1000).unref?.();

  setInterval(() => {
    try {
      runScheduledReportExport("timer", "SYSTEM");
    } catch (e) {
      console.error("[reports/scheduled-csv]", e);
    }
  }, 60 * 1000).unref?.();

  return { server, io, db };
}

module.exports = { startServer };
