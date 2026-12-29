/**
 * Request and image payload validator for POST /api/prescriptions/analyze.
 * Performs MIME allowlisting, strict base64 decoding, decoded byte-size checks,
 * and magic-byte header verification to block spoofed or corrupted files.
 */

import { ALLOWED_MIME_TYPES } from './config.mjs';

const ALLOWED_MIME_SET = new Set(ALLOWED_MIME_TYPES);
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Inspect leading binary bytes ("magic numbers") to determine the true image format.
 * Returns 'image/jpeg' | 'image/png' | 'image/webp' | null.
 */
export function detectImageMimeFromBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: bytes 0..3 = "RIFF", bytes 8..11 = "WEBP"
  const riff = buffer.toString('ascii', 0, 4);
  const webp = buffer.toString('ascii', 8, 12);
  if (riff === 'RIFF' && webp === 'WEBP') {
    return 'image/webp';
  }

  return null;
}

function normalizeDeclaredMime(rawMime) {
  const mime = String(rawMime || '').trim().toLowerCase();
  if (mime === 'image/jpg') return 'image/jpeg';
  return mime;
}

/**
 * Validate an analyze request payload.
 * Accepts `{ mimeType: string, base64: string }`.
 * Note: Any client-supplied prompt or responseSchema fields are intentionally ignored.
 */
export function validateAnalyzeRequest(body, { maxImageBytes = 10 * 1024 * 1024 } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_BODY',
      error: 'Request body must be a JSON object containing mimeType and base64 image data.',
    };
  }

  const declaredMime = normalizeDeclaredMime(body.mimeType);
  if (!ALLOWED_MIME_SET.has(declaredMime)) {
    return {
      ok: false,
      statusCode: 415,
      code: 'UNSUPPORTED_MIME_TYPE',
      error: 'Unsupported image format. Please upload a JPG, PNG, or WebP photograph.',
    };
  }

  if (typeof body.base64 !== 'string') {
    return {
      ok: false,
      statusCode: 400,
      code: 'MISSING_IMAGE',
      error: 'Image data (base64) is required.',
    };
  }

  // Allow accidental whitespace/newlines in base64 strings, reject non-base64 chars
  const cleanBase64 = body.base64.replace(/\s+/g, '');
  if (!cleanBase64) {
    return {
      ok: false,
      statusCode: 400,
      code: 'MISSING_IMAGE',
      error: 'Image data cannot be empty.',
    };
  }

  if (cleanBase64.startsWith('data:')) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_BASE64',
      error: 'Send raw base64 image data without a data URL prefix.',
    };
  }

  if (cleanBase64.length % 4 !== 0 || !BASE64_PATTERN.test(cleanBase64)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_BASE64',
      error: 'Image data is not valid base64.',
    };
  }

  // Fast pre-check before allocating buffer
  const paddingBytes = cleanBase64.endsWith('==') ? 2 : cleanBase64.endsWith('=') ? 1 : 0;
  const estimatedBytes = Math.floor((cleanBase64.length * 3) / 4) - paddingBytes;
  if (estimatedBytes > maxImageBytes) {
    const maxMb = Math.round((maxImageBytes / (1024 * 1024)) * 10) / 10;
    return {
      ok: false,
      statusCode: 413,
      code: 'IMAGE_TOO_LARGE',
      error: `Image is too large. Please upload a photo smaller than ${maxMb} MB.`,
    };
  }

  const imageBuffer = Buffer.from(cleanBase64, 'base64');
  if (imageBuffer.length === 0 || imageBuffer.length > maxImageBytes) {
    const maxMb = Math.round((maxImageBytes / (1024 * 1024)) * 10) / 10;
    return {
      ok: false,
      statusCode: imageBuffer.length === 0 ? 400 : 413,
      code: imageBuffer.length === 0 ? 'EMPTY_IMAGE' : 'IMAGE_TOO_LARGE',
      error:
        imageBuffer.length === 0
          ? 'Decoded image is empty.'
          : `Image is too large. Please upload a photo smaller than ${maxMb} MB.`,
    };
  }

  const detectedMime = detectImageMimeFromBytes(imageBuffer);
  if (!detectedMime) {
    return {
      ok: false,
      statusCode: 415,
      code: 'INVALID_IMAGE_SIGNATURE',
      error: 'The uploaded file does not appear to be a valid JPG, PNG, or WebP image.',
    };
  }

  if (detectedMime !== declaredMime) {
    return {
      ok: false,
      statusCode: 415,
      code: 'MIME_SIGNATURE_MISMATCH',
      error: `Declared image type (${declaredMime}) does not match the actual file format (${detectedMime}).`,
    };
  }

  return {
    ok: true,
    mimeType: detectedMime,
    base64: cleanBase64,
    sizeBytes: imageBuffer.length,
  };
}
