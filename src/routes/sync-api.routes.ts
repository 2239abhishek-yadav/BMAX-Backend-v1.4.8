import { Router, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { publishSyncAvailable } from '../sync/realtime';

const router = Router();
const SERVICE = 'bmax-authoritative-sync-api';
const MAX_BATCH = 25;

function upstreamConfig() {
  const endpoint = String(process.env.BMAX_PHP_ACCOUNT_API_URL || '').trim();
  const token = String(process.env.BMAX_PHP_ACCOUNT_API_TOKEN || '').trim();
  if (!/^https:\/\//i.test(endpoint) || !token) {
    const error: any = new Error('Synchronization service is not configured on the central server.');
    error.status = 503; error.code = 'SYNC_STORAGE_NOT_CONFIGURED'; throw error;
  }
  return { endpoint, token };
}
function session(req: Request) {
  const accountSessionToken = String(req.headers['x-bmax-account-session'] || '').trim();
  const email = String(req.headers['x-bmax-user-email'] || '').trim().toLowerCase();
  const firmId = String(req.headers['x-bmax-firm-id'] || '').trim();
  if (!/^[a-f0-9]{64}$/i.test(accountSessionToken) || !/^\S+@\S+\.\S+$/.test(email) || !/^[a-zA-Z0-9._:-]{1,100}$/.test(firmId)) {
    const error: any = new Error('Please sign in again and select a company before synchronizing.');
    error.status = 401; error.code = 'SYNC_SESSION_REQUIRED'; throw error;
  }
  return { accountSessionToken, email, firmId };
}
async function callDurableStore(action: string, body: Record<string, unknown>, requestId: string) {
  const { endpoint, token } = upstreamConfig();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bmax-api-token': token, 'x-bmax-request-id': requestId },
    body: JSON.stringify({ action, ...body }),
    signal: AbortSignal.timeout(45000),
  });
  const result: any = await response.json().catch(() => null);
  if (!response.ok || result?.success !== true) {
    const error: any = new Error(String(result?.error || `Durable synchronization store returned HTTP ${response.status}.`));
    error.status = response.status >= 400 && response.status < 600 ? response.status : 502;
    error.code = String(result?.code || 'SYNC_STORAGE_REJECTED');
    error.upstreamRequestId = String(result?.requestId || '');
    error.upstreamDiagnostic = result?.diagnostic && typeof result.diagnostic === 'object' ? result.diagnostic : undefined;
    throw error;
  }
  return result.data ?? result;
}
function sendError(res: Response, error: any, requestId: string, stage: string) {
  const status = Number(error?.status || 502);
  const safeStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 502;
  const quotaLimited = String(error?.code || '') === 'BMAX_DB_CONNECTION_QUOTA_EXCEEDED';
  if (quotaLimited) res.setHeader('Retry-After', '3600');
  console.error('[BizzPro Sync API]', { requestId, stage, status: quotaLimited ? 503 : safeStatus, code: String(error?.code || 'SYNC_API_ERROR'), message: String(error?.message || 'Synchronization request failed').slice(0, 240), upstreamRequestId: String(error?.upstreamRequestId || '') || undefined, upstreamDiagnostic: error?.upstreamDiagnostic });
  return res.status(quotaLimited ? 503 : safeStatus).json({ success: false, error: quotaLimited ? 'Cloud storage is temporarily rate-limited by the hosting database. Your local changes are safe and queued; retry after the hosting limit resets.' : String(error?.message || 'Synchronization request failed.'), code: String(error?.code || 'SYNC_API_ERROR'), retryAfterSeconds: quotaLimited ? 3600 : undefined, requestId, stage, upstreamRequestId: String(error?.upstreamRequestId || '') || undefined, diagnostic: error?.upstreamDiagnostic });
}

// Readiness verifies the actual persistent MySQL/account store, not merely that
// the Render process is alive. No tenant or credential data is returned.
router.get('/health', async (_req: Request, res: Response) => {
  const requestId = randomUUID();
  try {
    await callDurableStore('diagnostics', {}, requestId);
    return res.json({ success: true, service: SERVICE, status: 'ready', durableStore: 'reachable', protocol: 'v1', time: new Date().toISOString(), requestId });
  } catch (error: any) { return sendError(res, error, requestId, 'readiness'); }
});

// Device registration is an authenticated, idempotent empty exchange. The
// persistent store verifies account + company membership and device revocation.
router.post('/devices/register', async (req: Request, res: Response) => {
  const requestId = randomUUID();
  try {
    const identity = session(req);
    const deviceId = String(req.body?.deviceId || '').trim();
    if (!/^(?:BMAX-[A-Za-z0-9][A-Za-z0-9._:-]{11,123}|[A-Za-z0-9][A-Za-z0-9._:-]{19,127})$/i.test(deviceId)) return res.status(400).json({ success: false, error: 'A valid BizzPro device identity is required.', code: 'INVALID_DEVICE_IDENTITY', requestId });
    const data = await callDurableStore('sync_exchange', { ...identity, deviceId, cursor: 0, baselineCursor: 0, changes: [] }, requestId);
    return res.json({ success: true, data: { ...data, deviceId, firmId: identity.firmId, registered: true }, requestId });
  } catch (error: any) { return sendError(res, error, requestId, 'device-registration'); }
});

// Incremental bidirectional exchange: accept a bounded local outbox page and
// return remote events after the caller's durable cursors.
router.post('/exchange', async (req: Request, res: Response) => {
  const requestId = randomUUID();
  try {
    const identity = session(req);
    const changes = Array.isArray(req.body?.changes) ? req.body.changes : [];
    if (changes.length > MAX_BATCH) return res.status(413).json({ success: false, error: `A maximum of ${MAX_BATCH} changes can be exchanged in one batch.`, code: 'SYNC_BATCH_TOO_LARGE', requestId });
    const cursor = Math.max(0, Math.floor(Number(req.body?.cursor) || 0));
    const baselineCursor = Math.max(0, Math.floor(Number(req.body?.baselineCursor) || 0));
    const deviceId = String(req.body?.deviceId || '').trim();
    if (!/^(?:BMAX-[A-Za-z0-9][A-Za-z0-9._:-]{11,123}|[A-Za-z0-9][A-Za-z0-9._:-]{19,127})$/i.test(deviceId)) return res.status(400).json({ success: false, error: 'A valid BizzPro device identity is required.', code: 'INVALID_DEVICE_IDENTITY', requestId });
    const ids = Array.from(new Set(changes.map((change: any) => String(change?.deviceId || '').trim()).filter(Boolean)));
    if (ids.some(id => id !== deviceId)) return res.status(400).json({ success: false, error: 'Every event in a batch must originate from the authenticated device.', code: 'DEVICE_IDENTITY_MISMATCH', requestId });
    // Company metadata registration is folded into the same public exchange
    // request so the desktop has no second account endpoint dependency.
    // Company registration is folded into the same PHP sync_exchange request;
    // do not open a second Hostinger MySQL connection for every manual sync.
    const registration: Record<string, unknown> = {};
    if (req.body?.registerCompany === true) {
      const firmName = String(req.body?.firmName || '').trim();
      const company = req.body?.company;
      if (!firmName || firmName.length > 200 || (!company || typeof company !== 'object' || Array.isArray(company))) {
        return res.status(400).json({ success: false, error: 'Valid company metadata is required for first synchronization.', code: 'INVALID_COMPANY_METADATA', requestId });
      }
      registration.registerCompany = true;
      registration.firmName = firmName;
      registration.company = company;
    }
    const data: any = await callDurableStore('sync_exchange', { ...identity, ...registration, deviceId, cursor, baselineCursor, changes }, requestId);
    // Only wake other company devices after the durable MySQL transaction has
    // accepted the event IDs. WebSocket frames contain IDs/cursor, never payloads.
    const acceptedIds = Array.isArray(data?.acceptedChangeIds) ? data.acceptedChangeIds.map((id: any) => String(id)).filter(Boolean) : [];
    if (acceptedIds.length) publishSyncAvailable(identity.firmId, deviceId, acceptedIds, Number(data?.cloudCursor || 0));
    return res.json({ success: true, data, requestId });
  } catch (error: any) { return sendError(res, error, requestId, 'incremental-exchange'); }
});

// Acknowledgement is idempotent; callers send it only after local SQLite import
// and cursor commit have succeeded.
router.post('/events/ack', async (req: Request, res: Response) => {
  const requestId = randomUUID();
  try {
    const identity = session(req);
    const deviceId = String(req.body?.deviceId || '').trim();
    const changeIds = Array.isArray(req.body?.changeIds) ? req.body.changeIds : [];
    if (!/^(?:BMAX-[A-Za-z0-9][A-Za-z0-9._:-]{11,123}|[A-Za-z0-9][A-Za-z0-9._:-]{19,127})$/i.test(deviceId) || changeIds.length > 100 || changeIds.some((id: any) => typeof id !== 'string' || id.length > 128)) {
      return res.status(400).json({ success: false, error: 'Invalid event acknowledgement.', code: 'INVALID_EVENT_ACK', requestId });
    }
    const data = await callDurableStore('sync_ack', { ...identity, deviceId, changeIds }, requestId);
    return res.json({ success: true, data, requestId });
  } catch (error: any) { return sendError(res, error, requestId, 'event-acknowledgement'); }
});

export default router;
