import { Router, Request, Response } from 'express';

const router = Router();
const EMAIL_RE = /^\S+@\S+\.\S+$/;
const FIRM_RE = /^[a-zA-Z0-9._:-]{1,100}$/;
const TOKEN_RE = /^[a-f0-9]{64}$/i;

function accountContext(req: Request) {
  const email = String(req.headers['x-bmax-user-email'] || '').trim().toLowerCase();
  const token = String(req.headers['x-bmax-account-session'] || '').trim();
  const firmId = String(req.headers['x-bmax-firm-id'] || req.body?.firmId || '').trim();
  if (!EMAIL_RE.test(email) || !TOKEN_RE.test(token) || !FIRM_RE.test(firmId)) {
    const error: any = new Error('Please sign in again before using AI Import.'); error.status = 401; throw error;
  }
  return { email, token, firmId };
}

async function verifyAccountFirm(ctx: ReturnType<typeof accountContext>) {
  const endpoint = String(process.env.BMAX_PHP_ACCOUNT_API_URL || '').trim();
  const apiToken = String(process.env.BMAX_PHP_ACCOUNT_API_TOKEN || '').trim();
  if (!endpoint || !apiToken || !/^https:\/\//i.test(endpoint)) {
    const error: any = new Error('Central account verification is not configured on the B-MAX server.'); error.status = 503; throw error;
  }
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bmax-api-token': apiToken },
    body: JSON.stringify({ action: 'company_list', email: ctx.email, accountSessionToken: ctx.token }),
    signal: AbortSignal.timeout(20000),
  });
  const payload: any = await response.json().catch(() => ({}));
  if (!response.ok || payload?.success !== true) {
    const error: any = new Error('Your B-MAX account session could not be verified. Please sign in again.'); error.status = response.status === 401 ? 401 : 503; throw error;
  }
  const companies = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.data?.companies) ? payload.data.companies : [];
  const ownsFirm = companies.some((company: any) => String(company?.firmId || company?.localFirmId || company?.id || '').trim() === ctx.firmId);
  if (!ownsFirm) { const error: any = new Error('This firm is not registered under the signed-in B-MAX account.'); error.status = 403; throw error; }
}

function safeError(err: any, res: Response) {
  const status = Number(err?.status);
  const code = Number.isInteger(status) && status >= 400 && status < 600 ? status : 502;
  return res.status(code).json({ success: false, error: code === 401 || code === 403 ? String(err?.message || 'Account verification failed.') : code === 503 ? String(err?.message || 'AI service is not configured.') : 'AI processing failed. Please retry.', code: code === 401 ? 'ACCOUNT_SESSION_INVALID' : code === 403 ? 'FIRM_ACCESS_DENIED' : code === 503 ? 'AI_SERVICE_UNAVAILABLE' : 'AI_PROCESSING_FAILED' });
}

function nvidiaKey() {
  const key = String(process.env.NVIDIA_API_KEY || '').trim();
  if (!key) { const error: any = new Error('AI Import service is not configured on the server.'); error.status = 503; throw error; }
  return key;
}

// Privacy-first release: hosted AI forwarding is disabled at the gateway.
// These routes intentionally reject payloads before account metadata, prompts,
// invoice images or business records can be forwarded to any model provider.
router.get('/status', (_req, res) => {
  res.json({ success: true, data: {
    provider: 'AI Import',
    chatConfigured: false,
    ocrConfigured: Boolean(process.env.NVIDIA_API_KEY && process.env.NVIDIA_OCR_URL),
    accountVerificationConfigured: Boolean(process.env.BMAX_PHP_ACCOUNT_API_URL && process.env.BMAX_PHP_ACCOUNT_API_TOKEN),
    gatewayReady: Boolean(process.env.NVIDIA_API_KEY && process.env.NVIDIA_OCR_URL && process.env.BMAX_PHP_ACCOUNT_API_URL && process.env.BMAX_PHP_ACCOUNT_API_TOKEN),
    apiKeyStoredOnServer: Boolean(String(process.env.NVIDIA_API_KEY || '').trim()),
    privacyMode: 'invoice-image-only',
  } });
});

router.post('/chat', (_req: Request, res: Response) => {
  return res.status(410).json({
    success: false,
    error: 'XVRO private mode is active. Hosted AI forwarding is disabled; use local B-MAX tools.',
    code: 'HOSTED_AI_DISABLED_FOR_PRIVACY',
  });
});

// AI Import boundary: this endpoint accepts invoice page images only.
// It never accepts customer, party, item, bill, database, or chat-history payloads.
router.post('/ocr', async (req: Request, res: Response) => {
  try {
    const ctx = accountContext(req);
    await verifyAccountFirm(ctx);
    const bodyKeys = Object.keys(req.body || {});
    if (bodyKeys.some(key => key !== 'images')) {
      return res.status(400).json({ success:false, error:'AI Import accepts invoice page images only.', code:'AI_IMPORT_IMAGE_ONLY' });
    }
    const images = Array.isArray(req.body?.images) ? req.body.images : [];
    if (!images.length || images.length > 20) return res.status(400).json({ success: false, error: 'Upload between 1 and 20 invoice page images per request.' });
    for (const image of images) {
      const url = String(image?.url || '');
      if (!/^data:image\/(png|jpeg|jpg);base64,[A-Za-z0-9+/=]+$/i.test(url) || url.length > 181000) return res.status(413).json({ success: false, error: 'Each invoice page must be a JPEG/PNG image within the supported size limit.' });
      if (Object.keys(image || {}).some(key => key !== 'url')) return res.status(400).json({ success:false, error:'Only invoice image data is accepted.', code:'AI_IMPORT_IMAGE_ONLY' });
    }
    const ocrEndpoint = new URL(String(process.env.NVIDIA_OCR_URL || 'https://ai.api.nvidia.com/v1/cv/nvidia/nemotron-ocr-v2').trim());
    if (ocrEndpoint.protocol !== 'https:' || ocrEndpoint.hostname !== 'ai.api.nvidia.com' || ocrEndpoint.pathname !== '/v1/cv/nvidia/nemotron-ocr-v2') { const error: any = new Error('AI Import service is not configured correctly.'); error.status = 503; throw error; }
    ocrEndpoint.search = ''; ocrEndpoint.hash = '';
    const upstream = await fetch(ocrEndpoint.toString(), {
      method: 'POST', headers: { authorization: `Bearer ${nvidiaKey()}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ input: images.map((image: any) => ({ type: 'image_url', url: String(image.url) })), merge_levels: images.map(() => 'word') }),
      signal: AbortSignal.timeout(90000),
    });
    const data: any = await upstream.json().catch(() => ({}));
    if (!upstream.ok) { console.error('[AI Import] upstream HTTP', upstream.status); return res.status(upstream.status === 429 ? 429 : 502).json({ success: false, error: upstream.status === 429 ? 'AI Import is busy right now. Please wait and retry.' : 'AI Import could not process this invoice. Try a clearer image.', code: upstream.status === 429 ? 'AI_RATE_LIMIT' : 'AI_IMPORT_ERROR' }); }
    return res.json({ success: true, data });
  } catch (err: any) { return safeError(err, res); }
});

export default router;
