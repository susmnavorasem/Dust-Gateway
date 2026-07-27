import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const keytar = require("keytar");

const baseDir = path.dirname(fileURLToPath(import.meta.url));
const statePath = path.join(baseDir, "state.json");
const modelsPath = path.join(baseDir, "models.json");
const host = process.env.DUST_GATEWAY_HOST || "127.0.0.1";
const port = Number(process.env.DUST_GATEWAY_PORT || "8792");
const workdir = path.resolve(process.env.DUST_GATEWAY_WORKDIR || process.cwd());
const maxThreads = Number(process.env.DUST_GATEWAY_MAX_THREADS || "200");
const answerTimeoutMs = Number(process.env.DUST_GATEWAY_ANSWER_TIMEOUT_MS || "300000");
const pollIntervalMs = Number(process.env.DUST_GATEWAY_POLL_INTERVAL_MS || "1200");

// Dust auth + web API.
// Authentication details are provided via environment variables or keytar (credential store).
// Do NOT commit real values here — use .env file (gitignored) or the OS keychain.
const SERVICE_NAME = "dust-cli";
const WORKOS_CLIENT_ID = process.env.WORKOS_CLIENT_ID || "";
const dustRegionUrl = process.env.DUST_GATEWAY_REGION_URL || "https://dust.tt";
