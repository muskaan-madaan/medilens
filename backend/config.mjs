/**
 * Central configuration and environment loader for the MediLens backend.
 * Zero external dependencies — uses Node.js built-ins only.
 *
 * Env load priority (never overrides already-set process.env variables):
 *   1. backend/.env
 *   2. <repo-root>/.env
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const BACKEND_DIR = path.resolve(__dirname);
export const ROOT_DIR = path.resolve(__dirname, '..');

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf-8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const eqIdx = line.indexOf('=');
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

// Load backend/.env first so it takes precedence over root .env
loadEnvFile(path.join(BACKEND_DIR, '.env'));
loadEnvFile(path.join(ROOT_DIR, '.env'));

function parsePositiveInt(raw, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const num = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(num) || num < min || num > max) return fallback;
  return num;
}

export const STATIC_DISCLAIMER =
  'MediLens is an organizational aid and does not provide medical advice. Always verify every medicine name, strength, dosage, timing, and potential interaction against your original prescription or with a licensed pharmacist before taking medication.';

export const ALLOWED_MIME_TYPES = Object.freeze([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export const DEFAULT_FALLBACK_MODELS = Object.freeze([
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
]);

export const CONFIG = {
  get host() {
    return process.env.HOST || '127.0.0.1';
  },
  get port() {
    return parsePositiveInt(process.argv[2] || process.env.PORT, 8080, { min: 1, max: 65535 });
  },
  get geminiApiKey() {
    return (process.env.GEMINI_API_KEY || '').trim();
  },
  get defaultModel() {
    return (process.env.GEMINI_MODEL || DEFAULT_FALLBACK_MODELS[0]).trim() || DEFAULT_FALLBACK_MODELS[0];
  },
  get fallbackModels() {
    const primary = this.defaultModel;
    return [primary, ...DEFAULT_FALLBACK_MODELS.filter((m) => m !== primary)];
  },
  get reviewConfidenceThreshold() {
    return parsePositiveInt(process.env.REVIEW_CONFIDENCE_THRESHOLD, 80, { min: 0, max: 100 });
  },
  get maxImageBytes() {
    return parsePositiveInt(process.env.MAX_IMAGE_BYTES, 10 * 1024 * 1024, { min: 1024 }); // 10 MB decoded
  },
  get maxBodyBytes() {
    return parsePositiveInt(process.env.MAX_BODY_BYTES, 15 * 1024 * 1024, { min: 2048 }); // 15 MB JSON envelope
  },
  get geminiTimeoutMs() {
    return parsePositiveInt(process.env.GEMINI_TIMEOUT_MS, 60000, { min: 1000, max: 180000 });
  },
  get drugDbTimeoutMs() {
    return parsePositiveInt(process.env.DRUG_DB_TIMEOUT_MS, 6000, { min: 500, max: 30000 });
  },
  get drugCacheTtlMs() {
    return parsePositiveInt(process.env.DRUG_CACHE_TTL_MS, 6 * 60 * 60 * 1000, { min: 1000 }); // 6 hours
  },
  get drugCacheMaxEntries() {
    return parsePositiveInt(process.env.DRUG_CACHE_MAX_ENTRIES, 500, { min: 10, max: 10000 });
  },
  get rateLimitWindowMs() {
    return parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60 * 1000, { min: 1000 }); // 1 min
  },
  get rateLimitMaxRequests() {
    return parsePositiveInt(process.env.RATE_LIMIT_MAX_REQUESTS, 15, { min: 1, max: 1000 });
  },
  get rxNormBaseUrl() {
    return (process.env.RXNORM_BASE_URL || 'https://rxnav.nlm.nih.gov/REST').replace(/\/+$/, '');
  },
  get openFdaBaseUrl() {
    return (process.env.OPENFDA_BASE_URL || 'https://api.fda.gov/drug/label.json').replace(/\/+$/, '');
  },
  allowedMimeTypes: ALLOWED_MIME_TYPES,
  staticDisclaimer: STATIC_DISCLAIMER,
};
