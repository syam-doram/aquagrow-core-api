import { ErpError } from '../services/erpErrors.js';

const ALLOWED_DATA_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

const MAX_ATTACHMENT_URL_LENGTH = 2048;
const MAX_DATA_URI_LENGTH = 4_200_000; // ~3 MB base64-encoded binary limit

export function sanitizeAttachmentName(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const clean = String(raw)
    .replace(/[\r\n\t/\\:*?"<>|]/g, '_')
    .trim()
    .slice(0, 180);
  return clean || undefined;
}

/**
 * Validates supplier invoice PDF/photo attachment URLs strictly to prevent XSS,
 * unsafe schemes (javascript:, file:, vbscript:, data:text/html, data:image/svg+xml),
 * and oversized inline payloads.
 */
export function validateSafeAttachmentInput(params: {
  attachmentUrl?: string | null;
  attachmentName?: string | null;
}): { attachmentUrl?: string; attachmentName?: string } {
  const cleanName = sanitizeAttachmentName(params.attachmentName);
  const rawUrl = params.attachmentUrl != null ? String(params.attachmentUrl).trim() : '';

  if (!rawUrl) {
    return { attachmentUrl: undefined, attachmentName: cleanName };
  }

  // Reject control characters or embedded newlines immediately
  if (/[\u0000-\u001F\u007F]/.test(rawUrl)) {
    throw new ErpError(400, 'INVALID_ATTACHMENT', 'Attachment URL contains invalid control characters.');
  }

  if (rawUrl.toLowerCase().startsWith('data:')) {
    if (rawUrl.length > MAX_DATA_URI_LENGTH) {
      throw new ErpError(
        400,
        'ATTACHMENT_TOO_LARGE',
        'Attached invoice file exceeds the maximum allowed size (2.5 MB).'
      );
    }
    const match = /^data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(rawUrl);
    if (!match) {
      throw new ErpError(
        400,
        'INVALID_ATTACHMENT_TYPE',
        'Attached file must be a base64-encoded PDF, PNG, JPEG, or WebP image.'
      );
    }
    const mime = match[1].toLowerCase();
    if (!ALLOWED_DATA_MIME_TYPES.has(mime)) {
      throw new ErpError(
        400,
        'INVALID_ATTACHMENT_TYPE',
        `Unsupported attachment type "${mime}". Only PDF, JPG, PNG, or WebP attachments are permitted.`
      );
    }
    return {
      attachmentUrl: rawUrl,
      attachmentName: cleanName,
    };
  }

  if (rawUrl.length > MAX_ATTACHMENT_URL_LENGTH) {
    throw new ErpError(400, 'INVALID_ATTACHMENT', 'Attachment URL exceeds 2048 characters.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ErpError(
      400,
      'INVALID_ATTACHMENT',
      'Attachment must be a valid https:// / http:// link or uploaded PDF/image file.'
    );
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ErpError(
      400,
      'UNSAFE_ATTACHMENT_SCHEME',
      `Attachment protocol "${parsed.protocol}" is not permitted. Use HTTPS URLs or PDF/image uploads.`
    );
  }

  return {
    attachmentUrl: parsed.toString(),
    attachmentName: cleanName,
  };
}
