# QSys Release Notes - March 14, 2026

## Scope

This update completes the current operations and reporting hardening pass for the local offline deployment.

Primary areas covered:
- backup and restore safety
- backup retention and housekeeping
- admin diagnostics visibility
- report export consistency
- permission-aware admin and staff behavior

## Operator-Facing Changes

### Backup / Restore

- Manual backup now returns more operational detail and participates in retention cleanup.
- Automatic local backups now support a retention count so old backup files do not grow without limit.
- Admin System now includes a `Cleanup Old Backups` action to remove older backup snapshots and keep only the configured latest count.
- Restore now performs extra safety steps:
  - validates the selected/latest backup file is readable and non-empty
  - creates a pre-restore safety backup of the current database
  - verifies the restored database before restart
- System diagnostics now show:
  - backup count
  - last backup time
  - last restore time

### Reporting

- CSV report exports now include consistent metadata rows at the top of the file:
  - `generatedAt`
  - `generatedBy`
  - `branchCode`
  - `reportKey`
  - `filters`
- Summary CSV export now preserves rolling-window filters such as `last_hours`, matching the on-screen report scope more closely.
- Report export behavior is now more consistent across:
  - tickets
  - daily summary
  - custom summary
  - audit logs
  - report summary

### Permissions / Access

- Admin and Staff screens continue to respect backend permission results.
- Restricted actions remain disabled or rejected consistently from both UI and API paths.

## Admin Instructions

### Configure Backup Retention

1. Open Admin.
2. Go to `System`.
3. In `Automatic Local Backups`, set:
   - whether auto backup is enabled
   - interval
   - how many latest backups to keep
4. Save Auto Backup.

### Manual Backup Cleanup

1. Open Admin `System`.
2. Review the current retention value.
3. Click `Cleanup Old Backups`.
4. Confirm the action.

This deletes older backup files beyond the configured retention count.

### Restore Behavior

When `Restore` is used:
- QSys restores from the latest internal backup
- a safety copy of the current DB is created first
- the app restarts after restore verification

## Smoke Test Notes

A headless smoke script was added at:
- `scripts/smoke-headless.js`

Current limitation in this workspace:
- runtime verification of authenticated Admin endpoints is blocked by installation activation
- the app currently returns `423 INSTALLATION_NOT_ACTIVATED` for Admin/API flows until activation is completed

## Recommended Post-Activation Checklist

Run these after activation is available:

1. Log in to Admin with an activated installation.
2. Verify `System` loads and shows backup diagnostics.
3. Run Manual Backup.
4. Run Cleanup Old Backups.
5. Export these CSVs and confirm metadata rows:
   - tickets
   - daily summary
   - custom summary
   - audit logs
   - summary
6. Verify `last_hours` exports match filtered on-screen results.
7. Perform one supervised restore test on a safe non-production copy.

## Risk Notes

- Restore remains a sensitive operation and should still be tested on a safe branch copy before production use.
- Backup cleanup deletes older snapshots by design; operators should confirm retention policy before running cleanup.
