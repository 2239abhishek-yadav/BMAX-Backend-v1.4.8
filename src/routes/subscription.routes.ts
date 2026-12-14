import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../lib/db';
import {
  activateSubscription,
  previewActivation,
  ensureSubscription,
  registerEmailAccount,
  getLicenseServerUrl,
  getLocalSubscriptionState,
  getSubscriptionAccess,
  startTrialAfterCompanyCreation,
  previewAddonActivation,
  activateAddon,
} from '../lib/subscription';
import { getPlanCatalog } from '../lib/plan-entitlements';

const router = Router();

// Public commercial catalog used by the desktop Plans page. Pricing is kept
// server-side as the canonical source; the frontend may cache/display it but
// must not invent add-on rates.
router.get('/plans', (_req: Request, res: Response) => {
  res.json({ success: true, data: getPlanCatalog() });
});


// All customer accounts are authoritative on the PHP account server so the same
// credentials work on every PC through the Render account API proxy.
async function phpAccountRequest(action: 'register'|'login'|'company'|'diagnostics', payload: Record<string, any>) {
  const endpoint = String(process.env.BMAX_PHP_ACCOUNT_API_URL || '').trim();
  const token = String(process.env.BMAX_PHP_ACCOUNT_API_TOKEN || '').trim();
  if (!endpoint || !token) {
    const err: any = new Error('BizzPro central account service is not configured on Render. Check that both BMAX_PHP_ACCOUNT_API_URL and BMAX_PHP_ACCOUNT_API_TOKEN are present; do not change customer passwords or account records.');
    err.status = 503; err.code = 'HOSTINGER_ACCOUNT_API_NOT_CONFIGURED'; err.requestId = uuidv4(); throw err;
  }
  if (!/^https:\/\//i.test(endpoint)) {
    const err: any = new Error('The Hostinger account API URL on Render must use HTTPS. Check BMAX_PHP_ACCOUNT_API_URL.');
    err.status = 503; err.code = 'HOSTINGER_ACCOUNT_API_URL_INVALID'; err.requestId = uuidv4(); throw err;
  }

  // Keep transport failures distinct from a customer authentication failure.
  // A Node fetch TypeError such as "fetch failed" means Render could not reach
  // Hostinger; it does NOT mean the customer's email/password is incorrect.
  let response: globalThis.Response;
  let upstreamHost = 'unresolved';
  try { upstreamHost = new URL(endpoint).hostname; } catch { /* URL validation below handles malformed URLs. */ }
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bmax-api-token': token },
      body: JSON.stringify({ action, ...payload }),
      signal: AbortSignal.timeout(25000),
    });
  } catch (cause: any) {
    const causeCode = String(cause?.cause?.code || cause?.code || '');
    const timedOut = cause?.name === 'TimeoutError' || cause?.name === 'AbortError' || /TIMEOUT/i.test(causeCode);
    const err: any = new Error(timedOut
      ? 'Render reached the BizzPro service, but the Hostinger account API did not respond within 25 seconds. Check Hostinger uptime, PHP/MySQL health and the configured account API URL.'
      : 'Render could not connect to the Hostinger account API. Check BMAX_PHP_ACCOUNT_API_URL on Render, the Hostinger server/DNS and HTTPS certificate. Your customer account and password have not been changed.');
    err.status = 503;
    err.code = timedOut ? 'HOSTINGER_ACCOUNT_API_TIMEOUT' : 'HOSTINGER_ACCOUNT_API_UNREACHABLE';
    err.requestId = uuidv4();
    console.error('[BizzPro account upstream transport]', {
      action, code: err.code, host: upstreamHost, requestId: err.requestId,
      causeName: String(cause?.name || 'Error'), causeCode: causeCode || null,
    });
    throw err;
  }

  const raw = await response.text().catch(() => '');
  let data: any = null;
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const err: any = new Error(`Hostinger account API responded with HTTP ${response.status}, but did not return valid JSON. Verify that BMAX_PHP_ACCOUNT_API_URL points directly to the deployed bmax-account-api.php endpoint and that no hosting/WAF page is replacing the response.`);
    err.status = 502; err.code = 'HOSTINGER_ACCOUNT_API_INVALID_RESPONSE'; err.requestId = uuidv4();
    console.error('[BizzPro account upstream response]', { action, httpStatus: response.status, code: err.code, host: upstreamHost, requestId: err.requestId });
    throw err;
  }
  if (!response.ok || data?.success !== true) {
    let message = String(data?.error || `Hostinger account API returned HTTP ${response.status}.`);
    let code = String(data?.code || 'HOSTINGER_ACCOUNT_API_REJECTED');
    // Hostinger's HTTP 401 "Unauthorized" is the server-to-server API token,
    // not the customer's own password (customer mismatch has a different message).
    if (response.status === 401 && /^unauthorized$/i.test(message.trim())) {
      message = 'Hostinger rejected the Render-to-Hostinger API token. Check that BMAX_PHP_ACCOUNT_API_TOKEN in Render matches BMAX_API_TOKEN in the private Hostinger config.php.';
      code = 'HOSTINGER_API_TOKEN_REJECTED';
    } else if (response.status === 404) {
      message = 'The Hostinger account API returned 404. Check that BMAX_PHP_ACCOUNT_API_URL points directly to the deployed bmax-account-api.php file.';
      code = 'HOSTINGER_ACCOUNT_API_NOT_FOUND';
    }
    const err: any = new Error(message);
    err.status = response.status >= 400 && response.status < 600 ? response.status : 502;
    err.code = code;
    if (typeof data?.requestId === 'string') err.requestId = data.requestId;
    console.error('[BizzPro central account API]', { action, httpStatus: response.status, code: err.code, requestId: err.requestId || null, error: String(err.message).slice(0, 160) });
    throw err;
  }
  return action === 'diagnostics' ? data : (data.data || {});
}

// Safe, read-only probe for the Render -> Hostinger -> MySQL chain. The PHP
// diagnostics action validates schema presence but returns no credentials,
// customer rows, password hashes, API tokens or record counts here.
const upstreamDiagnosticLastRequest = new Map<string, number>();
router.get('/diagnostics/upstream', async (req: Request, res: Response) => {
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown').slice(0, 120);
  const now = Date.now();
  const previous = upstreamDiagnosticLastRequest.get(ip) || 0;
  if (now - previous < 15000) {
    return res.status(429).json({ success:false, code:'DIAGNOSTIC_RATE_LIMITED', error:'Please wait 15 seconds before running this account-server diagnostic again.' });
  }
  upstreamDiagnosticLastRequest.set(ip, now);
  if (upstreamDiagnosticLastRequest.size > 1000) {
    for (const [key, time] of upstreamDiagnosticLastRequest) if (now - time > 60000) upstreamDiagnosticLastRequest.delete(key);
  }
  try {
    const result: any = await phpAccountRequest('diagnostics', {});
    const sourceTables = result?.tables && typeof result.tables === 'object' ? result.tables : {};
    const tables = Object.fromEntries(Object.entries(sourceTables).map(([name, value]: [string, any]) => [
      name,
      { exists: value?.exists === true, missingColumns: Array.isArray(value?.missingColumns) ? value.missingColumns : [] },
    ]));
    return res.json({
      success:true,
      upstreamReachable:true,
      databaseConnection: result?.databaseConnection === 'ok' ? 'ok' : 'unknown',
      schemaReady: result?.schemaReady === true,
      tables,
      requestId: typeof result?.requestId === 'string' ? result.requestId : uuidv4(),
    });
  } catch (err: any) {
    const status = Number(err?.status || 503);
    return res.status(status >= 400 && status < 600 ? status : 503).json({
      success:false,
      upstreamReachable:false,
      code: String(err?.code || 'HOSTINGER_ACCOUNT_API_CHECK_FAILED'),
      error: String(err?.message || 'Could not verify the Hostinger account API connection.'),
      requestId: typeof err?.requestId === 'string' ? err.requestId : uuidv4(),
    });
  }
});

router.post('/register', async (req: Request, res: Response) => {
  try {
    const name = String(req.body?.name || '').trim();
    const phone = String(req.body?.phone || '').replace(/\D/g, '');
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const confirmPassword = String(req.body?.confirmPassword || '');
    // Optional free-form referral code; preserve user-entered text, bounded for storage safety.
    const referralCode = String(req.body?.referralCode || '').trim().slice(0, 500);
    if (name.length < 2) return res.status(400).json({ success:false, error:'Please enter your full name.' });
    if (!/^\d{10,15}$/.test(phone)) return res.status(400).json({ success:false, error:'Please enter a valid mobile number with country code if required.' });
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ success:false, error:'Please enter a valid email address.' });
    if (password.length < 8) return res.status(400).json({ success:false, error:'Password must be at least 8 characters.' });
    if (password !== confirmPassword) return res.status(400).json({ success:false, error:'Passwords do not match.' });
    // PHP stores a password_hash() hash; plaintext is sent only over HTTPS and never logged.
    const account = await phpAccountRequest('register', { name, phone, email, password, referralCode });
    const id = String(account.id || uuidv4());
    const now = new Date().toISOString();
    const existing: any = db.prepare('SELECT id FROM users WHERE email=? LIMIT 1').get(email);
    if (!existing) {
      db.prepare('INSERT INTO users (id,name,email,phone,isActive,createdAt,updatedAt) VALUES (?,?,?,?,1,?,?)')
        .run(id, name, email, phone, now, now);
    } else {
      db.prepare('UPDATE users SET name=?,phone=?,updatedAt=? WHERE email=?').run(name, phone, now, email);
    }
    return res.status(201).json({ success:true, data:{ id, name, phone, email, registered:true, otpRequired:false } });
  } catch (err: any) {
    return res.status(Number(err?.status || 503)).json({ success:false, error:err?.message || 'Registration failed. Please try again.' });
  }
});

router.post('/login', async (req: Request, res: Response) => {
  let stage = 'validate';
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ success:false, error:'Please enter a valid email address.' });
    if (!password) return res.status(400).json({ success:false, error:'Password is required.' });
    stage = 'hostinger_authentication';
    const account = await phpAccountRequest('login', { email, password });
    stage = 'render_local_user_sync';
    const now = new Date().toISOString();
    const id = String(account.id || uuidv4());
    const name = String(account.name || email.split('@')[0]);
    const phone = String(account.phone || '');
    let user: any = db.prepare('SELECT * FROM users WHERE email=? LIMIT 1').get(email);
    if (!user) {
      db.prepare('INSERT INTO users (id,name,email,phone,isActive,createdAt,updatedAt) VALUES (?,?,?,?,1,?,?)')
        .run(id, name, email, phone || null, now, now);
      user = db.prepare('SELECT * FROM users WHERE id=?').get(id);
    } else {
      db.prepare('UPDATE users SET name=?,phone=COALESCE(?,phone),updatedAt=? WHERE id=?').run(name, phone || null, now, user.id);
      user = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    }
    res.json({ success:true, data:{ ...account, localUser:user, subscription:account?.subscription || getLocalSubscriptionState() } });
  } catch (err: any) {
    console.error('[BizzPro account login]', {
      stage,
      httpStatus: Number(err?.status || 503),
      code: typeof err?.code === 'string' ? err.code : null,
      requestId: typeof err?.requestId === 'string' ? err.requestId : null,
      error: String(err?.message || 'Sign-in failed').slice(0, 200),
    });
    res.status(Number(err?.status || 503)).json({
      success:false,
      error:err?.message || 'Sign-in failed. Check your email and password.',
      ...(typeof err?.code === 'string' ? { code: err.code } : {}),
      ...(typeof err?.requestId === 'string' ? { requestId: err.requestId } : {}),
    });
  }
});

router.post('/company-created', async (req: Request, res: Response) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const accountSessionToken = String(req.body?.accountSessionToken || '').trim();
    const firmId = String(req.body?.firmId || '').trim();
    const firmName = String(req.body?.firmName || '').trim();
    if (!/^\S+@\S+\.\S+$/.test(email) || !/^[a-f0-9]{64}$/i.test(accountSessionToken) || !/^[a-zA-Z0-9._:-]{1,100}$/.test(firmId) || !firmName || firmName.length > 200) {
      return res.status(400).json({ success:false, error:'A valid signed-in account session, company ID and company name are required.' });
    }
    const data = await phpAccountRequest('company', {
      email, accountSessionToken, firmId, firmName,
      company: req.body?.company && typeof req.body.company === 'object' ? req.body.company : {},
    });
    return res.json({ success:true, data });
  } catch (err: any) {
    return res.status(Number(err?.status || 503)).json({ success:false, error:err?.message || 'Unable to sync company details to the central account server.' });
  }
});

router.post('/bootstrap', async (req: Request, res: Response) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const state = await ensureSubscription(email || undefined);
    res.json({ success: true, data: state, licenseServerUrl: getLicenseServerUrl() });
  } catch (err: any) {
    const state = getLocalSubscriptionState();
    res.status(503).json({
      success: false,
      error: err?.message || 'Unable to verify BizzPro subscription.',
      code: err?.code || 'SUBSCRIPTION_ERROR',
      data: state,
    });
  }
});

router.get('/status', async (req: Request, res: Response) => {
  // Refresh the authoritative central license before returning status. Prefer the
  // currently signed-in account from the request header over a stale local cached
  // email; otherwise switching accounts can keep showing the previous account's trial.
  const local = getLocalSubscriptionState();
  const requestEmail = String(req.headers['x-bmax-user-email'] || '').trim().toLowerCase();
  const email = requestEmail || String(local?.email || '').trim().toLowerCase();
  try {
    const refreshed = await ensureSubscription(email || undefined);
    const access = getSubscriptionAccess();
    return res.json({
      success: true,
      data: access.state || refreshed,
      allowed: access.allowed,
      readOnly: access.readOnly,
      reason: access.reason,
      licenseServerUrl: getLicenseServerUrl(),
    });
  } catch (err: any) {
    const access = getSubscriptionAccess();
    return res.status(503).json({
      success: false,
      error: err?.message || 'Unable to refresh the central BizzPro license.',
      data: access.state,
      allowed: access.allowed,
      readOnly: access.readOnly,
      reason: access.reason,
      licenseServerUrl: getLicenseServerUrl(),
    });
  }
});

// Account-level live usage for the Plans overview. Counts active companies and
// distinct active users across the account so the UI can show used/available
// capacity without guessing from a single selected company.
router.get('/usage', (_req: Request, res: Response) => {
  try {
    const access = getSubscriptionAccess();
    const usedFirms = Number((db.prepare('SELECT COUNT(*) AS c FROM firms').get() as any)?.c || 0);
    const usedUsers = Number((db.prepare(`SELECT COUNT(DISTINCT fu.userId) AS c FROM firm_users fu JOIN users u ON u.id=fu.userId WHERE fu.isActive=1 AND u.isActive=1`).get() as any)?.c || 0);
    const maxFirms = Number(access.state?.maxFirms || 0);
    const maxUsers = Number(access.state?.maxUsers || 0);
    res.json({ success: true, data: {
      usedFirms, usedUsers, maxFirms, maxUsers,
      remainingFirms: Math.max(0, maxFirms - usedFirms),
      remainingUsers: Math.max(0, maxUsers - usedUsers),
      additionalFirms: Number(access.state?.additionalFirms || 0),
      additionalUsers: Number(access.state?.additionalUsers || 0),
      planName: access.state?.planName || null,
      durationCode: access.state?.durationCode || null,
      activatedAt: access.state?.activatedAt || null,
      expiresAt: access.state?.expiresAt || null,
      status: access.state?.status || null,
    }});
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected error occurred. Please try again or contact BizzPro support.' });
  }
});

router.post('/start-trial-after-company', async (req: Request, res: Response) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase() || undefined;
    const state = await startTrialAfterCompanyCreation(email);
    res.json({ success: true, data: state });
  } catch (err: any) {
    res.status(err?.status && Number(err.status) >= 400 ? Number(err.status) : 503).json({
      success: false,
      error: err?.message || 'Unable to start the BizzPro trial.',
      data: getLocalSubscriptionState(),
    });
  }
});

router.post('/preview-activation', async (req: Request, res: Response) => {
  try {
    const licenseKey = String(req.body?.licenseKey || '').trim().toUpperCase();
    if (!licenseKey) return res.status(400).json({ success: false, error: 'License key is required.' });
    const preview = previewActivation(licenseKey);
    res.json({ success: true, data: preview });
  } catch (err: any) {
    res.status(err?.status && Number(err.status) >= 400 ? Number(err.status) : 400).json({
      success: false,
      error: err?.code === 'INVALID_ACTIVATION_CODE' || Number(err?.status) === 400
        ? 'Invalid activation code. Please check the code and try again.'
        : (err?.message || 'Unable to preview the activation. Please try again.'),
    });
  }
});


router.post('/preview-addon', (_req: Request, res: Response) => {
  try {
    const addonCode = String(_req.body?.addonCode || '').trim().toUpperCase();
    const addonType = String(_req.body?.addonType || 'ADDITIONAL_USER').trim().toUpperCase();
    if (!addonCode) return res.status(400).json({ success: false, error: 'Add-on activation code is required.' });
    const preview = previewAddonActivation(addonCode, addonType);
    return res.json({ success: true, data: preview });
  } catch (err: any) {
    const status = Number(err?.status || 0);
    return res.status(status >= 400 && status < 600 ? status : 400).json({ success: false, error: err?.message || 'Unable to preview the add-on activation.' });
  }
});

router.post('/activate-addon', (_req: Request, res: Response) => {
  try {
    const addonCode = String(_req.body?.addonCode || '').trim().toUpperCase();
    const addonType = String(_req.body?.addonType || 'ADDITIONAL_USER').trim().toUpperCase();
    if (!addonCode) return res.status(400).json({ success: false, error: 'Add-on activation code is required.' });
    if (_req.body?.confirmApply !== true) return res.status(409).json({ success: false, error: 'Please confirm the add-on activation before applying it.', code: 'CONFIRM_ADDON_REQUIRED' });
    const state = activateAddon(addonCode, addonType);
    return res.json({ success: true, data: state });
  } catch (err: any) {
    const status = Number(err?.status || 0);
    return res.status(status >= 400 && status < 600 ? status : 400).json({ success: false, error: err?.message || 'Unable to activate the add-on.' });
  }
});

router.post('/activate', async (req: Request, res: Response) => {
  try {
    const licenseKey = String(req.body?.licenseKey || '').trim().toUpperCase();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!licenseKey) return res.status(400).json({ success: false, error: 'License key is required.' });
    const state = await activateSubscription(licenseKey, email || undefined, req.body?.confirmReplace === true);
    res.json({ success: true, data: state });
  } catch (err: any) {
    res.status(err?.status && Number(err.status) >= 400 ? Number(err.status) : 400).json({
      success: false,
      error: err?.code === 'INVALID_ACTIVATION_CODE' || Number(err?.status) === 400
        ? 'Invalid activation code. Please check the code and try again.'
        : (err?.message || 'Unable to verify the activation code. Please try again.'),
      data: getLocalSubscriptionState(),
    });
  }
});

export default router;



