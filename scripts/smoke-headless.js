const { startServer } = require("../server/server");

async function main() {
  const port = 3101;
  const baseDir = process.env.QSYS_BASE_DIR || process.cwd();
  const instance = startServer({ baseDir, port, branchCode: "UNASSIGNED" });
  const base = `http://127.0.0.1:${port}`;
  const results = [];
  const cookieJar = [];

  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function req(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (cookieJar.length) headers.Cookie = cookieJar.join("; ");
    const res = await fetch(base + url, { ...opts, headers });
    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : [];
    if (Array.isArray(setCookies) && setCookies.length) {
      const sid = setCookies.find((part) => /=/.test(String(part)));
      if (sid) {
        cookieJar.length = 0;
        cookieJar.push(String(sid).split(";")[0]);
      }
    } else {
      const single = res.headers.get("set-cookie");
      if (single && /=/.test(String(single))) {
        cookieJar.length = 0;
        cookieJar.push(String(single).split(";")[0]);
      }
    }
    return res;
  }

  try {
    await delay(1200);

    const loginRes = await req("/api/admin/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fullName: "admin", pin: "000000" }),
    });
    const loginJson = await loginRes.json().catch(() => null);
    results.push({
      step: "admin_login",
      ok: loginRes.ok && !!loginJson?.ok,
      status: loginRes.status,
      body: loginJson,
      cookieJar: cookieJar.slice(),
    });

    const meRes = await req("/api/admin/auth/me");
    const meJson = await meRes.json().catch(() => null);
    results.push({
      step: "admin_me",
      ok: meRes.ok && !!meJson?.ok,
      status: meRes.status,
      role: meJson?.user?.roleId || null,
    });

    const opsHealthRes = await req("/api/admin/ops/health");
    const opsHealthJson = await opsHealthRes.json().catch(() => null);
    results.push({
      step: "ops_health",
      ok: opsHealthRes.ok && !!opsHealthJson?.ok,
      status: opsHealthRes.status,
      fields: opsHealthJson
        ? {
            backupCount: opsHealthJson.backupCount,
            lastBackupAt: opsHealthJson.lastBackupAt,
            lastRestoreAt: opsHealthJson.lastRestoreAt,
          }
        : null,
    });

    const opsStateRes = await req("/api/admin/system/operations");
    const opsStateJson = await opsStateRes.json().catch(() => null);
    results.push({
      step: "ops_state",
      ok: opsStateRes.ok && !!opsStateJson?.ok,
      status: opsStateRes.status,
      autoBackup: opsStateJson?.operations?.autoBackup
        ? {
            enabled: opsStateJson.operations.autoBackup.enabled,
            retentionCount: opsStateJson.operations.autoBackup.retentionCount,
          }
        : null,
      lastRestore: opsStateJson?.operations?.lastRestore || null,
    });

    const reportUrls = [
      ["/api/admin/reports/tickets.csv?from=2026-03-01&to=2026-03-14&scopeLabel=range-test", "tickets_csv"],
      ["/api/admin/reports/daily_summary.csv?from=2026-03-01&to=2026-03-14&scopeLabel=range-test", "daily_summary_csv"],
      ["/api/admin/reports/custom_summary.csv?from=2026-03-01&to=2026-03-14&scopeLabel=range-test", "custom_summary_csv"],
      ["/api/admin/reports/audit_logs.csv?from=2026-03-01&to=2026-03-14&scopeLabel=range-test", "audit_logs_csv"],
      ["/api/admin/reports/summary.csv?from=2026-03-01&to=2026-03-14&scopeLabel=range-test&waitRef=hours:2&sinceHours=4", "summary_csv"],
    ];

    for (const [url, label] of reportUrls) {
      const res = await req(url);
      const text = await res.text();
      const lines = text.split(/\r?\n/).slice(0, 8);
      results.push({
        step: label,
        ok: res.ok && lines[0] === "metaKey,metaValue",
        status: res.status,
        preview: lines,
      });
    }

    const backupRes = await req("/api/admin/system/backup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const backupJson = await backupRes.json().catch(() => null);
    results.push({
      step: "manual_backup",
      ok: backupRes.ok && !!backupJson?.ok,
      status: backupRes.status,
      fileName: backupJson?.fileName || null,
      prunedCount: backupJson?.prunedCount ?? null,
    });
  } catch (error) {
    results.push({
      step: "runner_error",
      ok: false,
      error: String(error?.stack || error),
    });
  } finally {
    await delay(300);
    try {
      await new Promise((resolve) => {
        try { instance.server.close(() => resolve()); } catch { resolve(); }
      });
    } catch {}
    try { instance.db.close(); } catch {}
  }

  console.log(JSON.stringify(results, null, 2));
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
