# QSys Activation Workflow (No VS Code Needed)

## GUI EXE (Recommended)

Build once (on a machine with .NET SDK 8):

- `tools/activation/gui/Build-Gui-Activation-Tool.bat`

Output:

- `tools/activation/dist/gui/QSysActivationTool.Gui.exe`

This is the recommended operator app. It provides:

- Generate Keypair (RSA)
- Issue Activation Token (RS256)
- Authorize Branch Installation

## Standalone EXE (No Node Needed)

Build once (on a machine with .NET SDK 8):

- `tools/activation/standalone/Build-Standalone-Activation-Tool.bat`

Output:

- `tools/activation/dist/standalone/QSysActivationTool.exe`

You can copy and run `QSysActivationTool.exe` on Windows machines without Node.
It includes:

- Generate Keypair (RSA)
- Issue Activation Token (RS256)
- Authorize Branch Installation

Use the double-click launcher:

- `tools/activation/QSys-Activation-Tool.bat`

This opens a menu with:

- `Generate Keypair`
- `Issue Activation Token`
- `Authorize Branch Installation`

## Recommended flow

1. On provider machine, run `Generate Keypair` once.
2. Copy verifier key to branch machine:
   - `C:\ProgramData\QSysLocal\activation\public_key.pem`
   - or `C:\ProgramData\QSysLocal\activation\public_key.json`
3. On branch machine, open `http://127.0.0.1:3000/provider-setup` and copy the `Install ID`.
4. On provider machine, run `Issue Activation Token` and input the Install ID.
5. On branch machine, run `Authorize Branch Installation`, paste token, and submit.

## Renewal flow

1. Before/after expiry, issue a new token for the same `Install ID` and same branch code.
2. Apply token again using provider setup page or activation tool.
3. Tool will call activation endpoint first, then automatically fall back to renewal endpoint.
4. Installation returns to `ACTIVATED` with updated expiry.

## Notes

- Keep `private_key.pem` secret (provider side only).
- `Authorize Branch Installation` sends token to `/api/provider/activate`.
- Node.js is only required for the script-based tools. It is not required for `QSysActivationTool.exe`.
- `DEV` and `UNASSIGNED` branch codes are reserved and rejected by tooling/server.
- License expiry is enforced; expired installs lock until renewal token is applied.

## Command-line fallback

If needed, direct commands are still available through:

- `node tools/activation/issuer.js gen-keypair`
- `node tools/activation/issuer.js issue ...`
