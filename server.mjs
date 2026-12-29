/**
 * Zero-dependency Node.js server for MediLens.
 *
 * - Serves static frontend assets with proper ES module MIME types and no-store headers
 * - Blocks dotfiles (.env, .git), backend source files (/backend/*), and server.mjs
 * - Exposes:
 *     GET  /api/health                  -> operational & configuration status
 *     POST /api/prescriptions/analyze   -> multi-step Vision + RxNorm + OpenFDA pipeline
 *     POST /api/gemini                  -> 410 Gone (prompt ownership moved server-side)
 * - Stateless & privacy-first: zero persistence of prescription images or PHI.
 */

import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONFIG, ROOT_DIR } from './backend/config.mjs';
import {
  createRequestId,
  setNoCacheHeaders,
  sendJson,
  readJsonBody,
  logEvent,
  getClientIp,
  createRateLimiter,
} from './backend/httpUtils.mjs';
import { runPrescriptionAnalysisPipeline } from './backend/analyzePipeline.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.ics': 'text/calendar; charset=utf-8',
};

// Server-only paths that must never be served statically to browsers
const BLOCKED_TOP_LEVEL = new Set(['backend', 'server.mjs', 'package.json', 'package-lock.json', 'medilens.code-workspace']);

async function handleStaticFile(req, res, pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return sendJson(res, 400, { error: 'Bad request path' });
  }

  const segments = decodedPath.split('/').filter(Boolean);
  if (
    segments.some((seg) => seg.startsWith('.') || seg === '..') ||
    (segments.length > 0 && BLOCKED_TOP_LEVEL.has(segments[0].toLowerCase()))
  ) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }

  const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const fullPath = path.resolve(ROOT_DIR, relPath);

  if (!fullPath.startsWith(ROOT_DIR + path.sep) && fullPath !== ROOT_DIR) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }

  try {
    const stat = await fsp.stat(fullPath);
    const targetFile = stat.isDirectory() ? path.join(fullPath, 'index.html') : fullPath;
    const ext = path.extname(targetFile).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const fileBytes = await fsp.readFile(targetFile);

    setNoCacheHeaders(res);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': fileBytes.length,
    });
    res.end(fileBytes);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return sendJson(res, 404, { error: 'Not found' });
    }
    return sendJson(res, 500, { error: 'Internal server error' });
  }
}

export function createAppServer({
  config = CONFIG,
  pipelineFn = runPrescriptionAnalysisPipeline,
} = {}) {
  const rateLimiter = createRateLimiter({
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitMaxRequests,
  });

  return http.createServer(async (req, res) => {
    const requestId = createRequestId();
    const startedAt = Date.now();
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      return sendJson(res, 400, { error: 'Malformed request URL', requestId }, { 'X-Request-Id': requestId });
    }

    const { pathname } = url;

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(
        res,
        200,
        {
          status: 'ok',
          runtime: 'node',
          nodeVersion: process.version,
          configured: Boolean(config.geminiApiKey),
          model: config.defaultModel,
          reviewConfidenceThreshold: config.reviewConfidenceThreshold,
          features: {
            multiStepVerification: true,
            rxNorm: true,
            openFda: true,
            magicByteValidation: true,
            stateless: true,
          },
        },
        { 'X-Request-Id': requestId }
      );
    }

    if (req.method === 'POST' && pathname === '/api/prescriptions/analyze') {
      const clientIp = getClientIp(req);
      const rate = rateLimiter.check(clientIp);
      if (!rate.allowed) {
        logEvent('warn', 'rate_limit_exceeded', { requestId, retryAfterSec: rate.retryAfterSec });
        return sendJson(
          res,
          429,
          {
            error: `Too many prescription scans. Please wait ${rate.retryAfterSec} seconds and try again.`,
            code: 'RATE_LIMITED',
            requestId,
          },
          { 'Retry-After': String(rate.retryAfterSec), 'X-Request-Id': requestId }
        );
      }

      const abortController = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      });

      try {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const result = await pipelineFn({
          body,
          config,
          requestId,
          signal: abortController.signal,
        });

        logEvent('info', 'prescription_analyzed', {
          requestId,
          statusCode: 200,
          durationMs: Date.now() - startedAt,
          imageQuality: result.imageQuality,
          medicationCount: result.pipelineSummary?.medicationCount ?? 0,
          reviewRequiredCount: result.pipelineSummary?.reviewRequiredCount ?? 0,
          dbStatus: result.pipelineSummary?.dbStatus ?? 'unknown',
          pass2Executed: Boolean(result.pipelineSummary?.pass2Executed),
        });

        return sendJson(res, 200, result, { 'X-Request-Id': requestId });
      } catch (err) {
        const statusCode = Number(err?.statusCode) || 500;
        const code = err?.code || 'INTERNAL_ERROR';
        const message =
          statusCode >= 500 && statusCode !== 502 && statusCode !== 504
            ? err?.message || 'Internal server error while analyzing prescription.'
            : err?.message || 'Could not analyze this prescription photo.';

        logEvent(statusCode >= 500 ? 'error' : 'warn', 'prescription_analyze_failed', {
          requestId,
          statusCode,
          code,
          durationMs: Date.now() - startedAt,
        });

        if (res.writableEnded || res.destroyed) return;

        const payload = { error: message, code, requestId };
        if (Array.isArray(err?.tips)) payload.tips = err.tips;
        return sendJson(res, statusCode === 499 ? 499 : statusCode, payload, { 'X-Request-Id': requestId });
      }
    }

    if (req.method === 'POST' && pathname === '/api/gemini') {
      return sendJson(
        res,
        410,
        {
          error: 'This endpoint has been retired. Use POST /api/prescriptions/analyze instead.',
          code: 'ENDPOINT_RETIRED',
          requestId,
        },
        { 'X-Request-Id': requestId }
      );
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      return handleStaticFile(req, res, pathname);
    }

    return sendJson(res, 405, { error: 'Method not allowed', requestId }, { 'X-Request-Id': requestId });
  });
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  const server = createAppServer({ config: CONFIG });
  server.listen(CONFIG.port, CONFIG.host, () => {
    logEvent('info', 'server_started', {
      url: `http://${CONFIG.host}:${CONFIG.port}`,
      model: CONFIG.defaultModel,
      configured: Boolean(CONFIG.geminiApiKey),
      reviewConfidenceThreshold: CONFIG.reviewConfidenceThreshold,
    });
  });
}
