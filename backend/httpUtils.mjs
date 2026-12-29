/**
 * Shared HTTP utilities, privacy-safe logger, and in-memory rate limiter.
 * Zero external dependencies — uses Node.js built-ins only.
 */

import crypto from 'node:crypto';

// Keys that must NEVER appear in server logs (PHI, image data, credentials)
const REDACTED_LOG_KEYS = new Set([
  'base64',
  'image',
  'imagedataurl',
  'patientname',
  'doctorname',
  'apikey',
  'gemini_api_key',
  'authorization',
  'prompt',
  'rawwrittentext',
]);

export function createRequestId() {
  return crypto.randomUUID();
}

export function setNoCacheHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

export function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf-8');
  setNoCacheHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * Create a typed HTTP error with a statusCode and optional machine-readable code.
 */
export function createHttpError(statusCode, message, code = 'REQUEST_ERROR', extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * Read and parse a JSON request body while strictly enforcing maxBytes.
 */
export function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(
          createHttpError(
            413,
            'Request payload is too large. Please upload a smaller prescription photo (max 10 MB).',
            'PAYLOAD_TOO_LARGE'
          )
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        reject(createHttpError(400, 'Request body cannot be empty.', 'EMPTY_BODY'));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(createHttpError(400, 'Invalid JSON request body.', 'INVALID_JSON'));
      }
    });

    req.on('error', (err) => {
      fail(createHttpError(400, err?.message || 'Failed to read request body.', 'STREAM_ERROR'));
    });
  });
}

function sanitizeLogMeta(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const clean = {};
  for (const [key, value] of Object.entries(meta)) {
    if (REDACTED_LOG_KEYS.has(key.toLowerCase())) {
      clean[key] = '[REDACTED]';
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      clean[key] = sanitizeLogMeta(value);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

/**
 * Privacy-safe structured logger: only emits operational metadata, never PHI or images.
 */
export function logEvent(level, event, meta = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...sanitizeLogMeta(meta),
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function getClientIp(req) {
  return req.socket?.remoteAddress || 'unknown';
}

/**
 * Simple in-memory sliding-window rate limiter keyed by client IP.
 * No persistent storage — resets on process restart.
 */
export function createRateLimiter({ windowMs = 60000, maxRequests = 15, maxTrackedKeys = 2000 } = {}) {
  const buckets = new Map();

  function prune(now) {
    const cutoff = now - windowMs;
    for (const [key, timestamps] of buckets.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        buckets.delete(key);
      } else {
        buckets.set(key, fresh);
      }
    }
  }

  return {
    check(key) {
      const now = Date.now();
      const cutoff = now - windowMs;

      if (buckets.size > maxTrackedKeys) {
        prune(now);
      }

      const existing = (buckets.get(key) || []).filter((t) => t > cutoff);
      if (existing.length >= maxRequests) {
        const oldestInWindow = existing[0];
        const retryAfterSec = Math.max(1, Math.ceil((oldestInWindow + windowMs - now) / 1000));
        buckets.set(key, existing);
        return { allowed: false, retryAfterSec, remaining: 0 };
      }

      existing.push(now);
      buckets.set(key, existing);
      return { allowed: true, retryAfterSec: 0, remaining: Math.max(0, maxRequests - existing.length) };
    },
    size() {
      return buckets.size;
    },
  };
}
