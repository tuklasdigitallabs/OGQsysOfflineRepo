#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { generateKeyPairSync, createPrivateKey, sign } = require("crypto");

function toBase64Url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] || "");
    if (!a.startsWith("--")) {
      args._.push(a);
      continue;
    }
    const k = a.slice(2);
    const v = argv[i + 1];
    if (typeof v === "undefined" || String(v).startsWith("--")) {
      args[k] = "true";
      continue;
    }
    args[k] = String(v);
    i += 1;
  }
  return args;
}

function usage() {
  const text = `
QSys Activation Issuer

Commands:
  gen-keypair [--out-dir <dir>]
  issue --private-key <pemPath> --install-id <id> --branch-code <code> --license-id <id> [--branch-name <name>] [--issuer <name>] [--days <n>]

Examples:
  node tools/activation/issuer.js gen-keypair --out-dir ./activation-keys
  node tools/activation/issuer.js issue --private-key ./activation-keys/private_key.pem --install-id 8d9... --branch-code MOA --license-id LIC-2026-0001 --days 365 --issuer provider.ops
`;
  process.stdout.write(text.trim() + "\n");
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function cmdGenKeypair(args) {
  const outDir = path.resolve(process.cwd(), String(args["out-dir"] || "activation-keys"));
  ensureDir(outDir);

  const kp = generateKeyPairSync("ed25519");
  const privatePem = kp.privateKey.export({ type: "pkcs8", format: "pem" });
  const publicPem = kp.publicKey.export({ type: "spki", format: "pem" });

  const privPath = path.join(outDir, "private_key.pem");
  const pubPath = path.join(outDir, "public_key.pem");

  fs.writeFileSync(privPath, privatePem, "utf8");
  fs.writeFileSync(pubPath, publicPem, "utf8");

  process.stdout.write(`Generated keypair:\n- Private: ${privPath}\n- Public : ${pubPath}\n`);
}

function cmdIssue(args) {
  const privateKeyPath = String(args["private-key"] || "").trim();
  const installId = String(args["install-id"] || "").trim();
  const branchCode = String(args["branch-code"] || "").trim().toUpperCase();
  const licenseId = String(args["license-id"] || "").trim();
  const branchName = String(args["branch-name"] || "").trim();
  const issuer = String(args["issuer"] || "provider").trim();
  const days = Number(args.days || 365);

  if (!privateKeyPath || !installId || !branchCode || !licenseId) {
    throw new Error("Missing required args. See usage.");
  }
  if (!/^[A-Z0-9][A-Z0-9_-]{1,24}$/.test(branchCode)) {
    throw new Error("branch-code must match ^[A-Z0-9][A-Z0-9_-]{1,24}$");
  }
  if (branchCode === "DEV" || branchCode === "UNASSIGNED") {
    throw new Error("branch-code DEV/UNASSIGNED is reserved and not allowed.");
  }
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error("--days must be a positive number.");
  }

  const privatePem = fs.readFileSync(path.resolve(process.cwd(), privateKeyPath), "utf8");
  const privateKey = createPrivateKey(privatePem);

  const issuedAt = Date.now();
  const expiresAt = issuedAt + Math.floor(days * 24 * 60 * 60 * 1000);
  const payload = {
    typ: "QSYS_ACTIVATION",
    installId,
    branchCode,
    branchName,
    licenseId,
    issuer,
    issuedAt,
    expiresAt,
  };

  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const sig = sign(null, payloadBytes, privateKey);
  const token = `${toBase64Url(payloadBytes)}.${toBase64Url(sig)}`;

  process.stdout.write("Activation token:\n");
  process.stdout.write(token + "\n\n");
  process.stdout.write("Payload:\n");
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = String(args._[0] || "").trim();
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    usage();
    return;
  }

  if (cmd === "gen-keypair") return cmdGenKeypair(args);
  if (cmd === "issue") return cmdIssue(args);

  throw new Error(`Unknown command: ${cmd}`);
}

try {
  main();
} catch (e) {
  process.stderr.write(`Error: ${String(e && e.message ? e.message : e)}\n`);
  process.exitCode = 1;
}
