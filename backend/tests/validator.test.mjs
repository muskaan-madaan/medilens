import test from 'node:test';
import assert from 'node:assert/strict';

import { detectImageMimeFromBytes, validateAnalyzeRequest } from '../validator.mjs';

const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const WEBP_BYTES = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 \x00\x00\x00\x00', 'binary');

test('detectImageMimeFromBytes recognizes JPEG, PNG, and WebP headers', () => {
  assert.equal(detectImageMimeFromBytes(JPEG_BYTES), 'image/jpeg');
  assert.equal(detectImageMimeFromBytes(PNG_BYTES), 'image/png');
  assert.equal(detectImageMimeFromBytes(WEBP_BYTES), 'image/webp');
  assert.equal(detectImageMimeFromBytes(Buffer.from('not an image at all')), null);
  assert.equal(detectImageMimeFromBytes(Buffer.from([0xff, 0xd8])), null);
});

test('validateAnalyzeRequest accepts valid images and normalizes image/jpg', () => {
  const okJpeg = validateAnalyzeRequest({
    mimeType: 'image/jpg',
    base64: JPEG_BYTES.toString('base64'),
  });
  assert.equal(okJpeg.ok, true);
  assert.equal(okJpeg.mimeType, 'image/jpeg');
  assert.equal(okJpeg.sizeBytes, JPEG_BYTES.length);

  const okPng = validateAnalyzeRequest({
    mimeType: 'image/png',
    base64: PNG_BYTES.toString('base64'),
  });
  assert.equal(okPng.ok, true);
  assert.equal(okPng.mimeType, 'image/png');
});

test('validateAnalyzeRequest rejects unsupported MIME, spoofed bytes, data URLs, and invalid base64', () => {
  const badMime = validateAnalyzeRequest({
    mimeType: 'application/pdf',
    base64: JPEG_BYTES.toString('base64'),
  });
  assert.equal(badMime.ok, false);
  assert.equal(badMime.statusCode, 415);

  const spoofed = validateAnalyzeRequest({
    mimeType: 'image/jpeg',
    base64: PNG_BYTES.toString('base64'),
  });
  assert.equal(spoofed.ok, false);
  assert.equal(spoofed.statusCode, 415);
  assert.equal(spoofed.code, 'MIME_SIGNATURE_MISMATCH');

  const dataUrl = validateAnalyzeRequest({
    mimeType: 'image/jpeg',
    base64: `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`,
  });
  assert.equal(dataUrl.ok, false);
  assert.equal(dataUrl.statusCode, 400);

  const badBase64 = validateAnalyzeRequest({
    mimeType: 'image/jpeg',
    base64: '!!!not-base64!!!',
  });
  assert.equal(badBase64.ok, false);
  assert.equal(badBase64.statusCode, 400);
});

test('validateAnalyzeRequest rejects oversized decoded images with 413', () => {
  const tooLarge = validateAnalyzeRequest(
    {
      mimeType: 'image/jpeg',
      base64: Buffer.concat([JPEG_BYTES, Buffer.alloc(2048)]).toString('base64'),
    },
    { maxImageBytes: 1024 }
  );
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.statusCode, 413);
  assert.equal(tooLarge.code, 'IMAGE_TOO_LARGE');
});
