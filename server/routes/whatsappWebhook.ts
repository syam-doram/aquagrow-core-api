/**
 * Meta WhatsApp Cloud API & Coexistence Webhook Route
 * Mounted cleanly BEFORE JWT authentication at:
 *   /api/webhooks/whatsapp and /api/v1/webhooks/whatsapp
 *
 * Security:
 * - GET validates `hub.verify_token` using constant-time equality before echoing `hub.challenge`.
 * - POST validates `X-Hub-Signature-256` against `WHATSAPP_APP_SECRET` over raw unparsed JSON bytes.
 */
import express from 'express';
import {
  verifyWebhookChallenge,
  verifyWebhookSignature,
  WhatsAppService,
} from '../services/whatsappService.js';

const router = express.Router();

router.get('/', (req, res) => {
  const result = verifyWebhookChallenge({
    mode: req.query['hub.mode'] as string,
    token: req.query['hub.verify_token'] as string,
    challenge: req.query['hub.challenge'] as string,
  });
  return res.status(result.statusCode).type('text/plain').send(result.body);
});

router.post('/', async (req: any, res) => {
  const rawBody: Buffer | string | undefined = req.rawBody ?? (Buffer.isBuffer(req.body) ? req.body : undefined);
  const sig = req.headers['x-hub-signature-256'] as string | undefined;

  if (!verifyWebhookSignature(rawBody, sig)) {
    return res.status(401).json({ error: 'Invalid or missing X-Hub-Signature-256 signature.' });
  }

  try {
    const payload = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString('utf8')) : req.body;
    const stats = await WhatsAppService.processWebhookPayload(payload);
    return res.status(200).json({ received: true, ...stats });
  } catch (err: any) {
    console.error('[whatsapp webhook POST error]', err?.message || err);
    return res.status(200).json({ received: true, warning: 'Event logged with processing fallback' });
  }
});

export default router;
