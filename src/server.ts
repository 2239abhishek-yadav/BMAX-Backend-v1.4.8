import express from 'express';
import http from 'http';
import { attachRealtimeSync } from './sync/realtime';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import packageJson from '../package.json';
import { initializeDatabase, db } from './lib/db';
import router from './routes';
import subscriptionRouter from './routes/subscription.routes';
import licenseRouter from './routes/license.routes';
import activationRouter from './routes/activation.routes';
import addonRouter from './routes/addon.routes';
import profileRouter from './routes/profile.routes';
import cloudBackupRouter from './routes/cloud-backup.routes';
import syncApiRouter from './routes/sync-api.routes';
import { ensureCrmSchema } from './lib/crm';
import { ensureRoundOffColumn } from './routes/counter-sales.routes';
import { ensureSchema as ensureStockManagementSchema } from './routes/stock-management.routes';
import { ensureSchema as ensureStockTransferSchema } from './routes/stock-transfer.routes';
import { ensureSchema as ensureJobWorkSchema } from './routes/job-work.routes';
import { accessControl } from './middleware/access-control';
import { previewAddonActivation, activateAddon } from './lib/subscription';

import { phoneGuard } from './middleware/phone-guard';

const app = express();
const PORT = Number(process.env.PORT || 4100);

// Middleware
const allowedCorsOrigins = new Set(['http://127.0.0.1:3000', 'http://localhost:3000', 'http://127.0.0.1:4100', 'http://localhost:4100', 'null']);
app.use(cors({ origin: (origin, callback) => {
  // BizzPro is a loopback desktop backend. Allow the packaged file:// renderer
  // (Origin: null) and local development only; never expose API CORS to arbitrary websites.
  if (!origin || allowedCorsOrigins.has(origin)) return callback(null, true);
  return callback(new Error('CORS origin not allowed'));
} }));
// Cloud backup uploads are streamed directly to Hostinger by the dedicated route.
// Do not install express.raw() here: buffering large SQLite files can exhaust Render heap.
app.use(express.json({ limit: '30mb' }));
app.use(express.urlencoded({ limit: '30mb', extended: true }));
app.use(phoneGuard);

// Uploads directory
const uploadDir = process.env.UPLOADS_DIR || path.join(process.env.DB_PATH || path.join(process.cwd(), 'data'), 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
app.use('/uploads', express.static(uploadDir));

// API Routes
// Exact add-on activation endpoints are declared at server level as a hard
// contract. This prevents a packaged/legacy router mount mismatch from ever
// turning a valid add-on request into the global 404 response.
const handleAddonPreview = (req: express.Request, res: express.Response) => {
  try {
    const addonCode = String(req.body?.addonCode || '').trim().toUpperCase();
    const addonType = String(req.body?.addonType || 'ADDITIONAL_USER').trim().toUpperCase();
    if (!addonCode) return res.status(400).json({ success:false, error:'Add-on activation code is required.' });
    return res.json({ success:true, data: previewAddonActivation(addonCode, addonType) });
  } catch (err:any) {
    const status=Number(err?.status||0);
    return res.status(status>=400&&status<600?status:400).json({success:false,error:err?.message||'Unable to verify the add-on activation code.',code:err?.code||undefined});
  }
};
const handleAddonActivate = (req: express.Request, res: express.Response) => {
  try {
    const addonCode = String(req.body?.addonCode || '').trim().toUpperCase();
    const addonType = String(req.body?.addonType || 'ADDITIONAL_USER').trim().toUpperCase();
    if (!addonCode) return res.status(400).json({ success:false, error:'Add-on activation code is required.' });
    if (req.body?.confirmApply !== true) return res.status(409).json({success:false,error:'Please confirm the add-on activation before applying it.',code:'CONFIRM_ADDON_REQUIRED'});
    return res.json({success:true,data:activateAddon(addonCode, addonType)});
  } catch (err:any) {
    const status=Number(err?.status||0);
    return res.status(status>=400&&status<600?status:400).json({success:false,error:err?.message||'Unable to activate the add-on.',code:err?.code||undefined});
  }
};
app.post('/api/addon/preview', handleAddonPreview);
app.post('/api/addon/activate', handleAddonActivate);
app.post('/api/addon/preview-addon', handleAddonPreview);
app.post('/api/addon/activate-addon', handleAddonActivate);

app.use('/api/subscription', subscriptionRouter);
// Central licensing proxy: desktop -> Render -> Hostinger PHP/MySQL.
app.use('/api/license', licenseRouter);
// Stable dedicated activation API for packaged desktop builds.
app.use('/api/activation', activationRouter);
// Canonical add-on activation root for packaged builds.
app.use('/api/addon', addonRouter);
app.use('/api/addons', activationRouter);
// Extra stable compatibility mounts for packaged renderers and legacy builds.
app.use('/api/bmax/activation', activationRouter);
app.use('/bmax/activation', activationRouter);
// Compatibility mount for packaged/static renderers whose API base omits /api.
// Canonical API remains /api/subscription.
app.use('/subscription', subscriptionRouter);
app.use('/activation', activationRouter);
app.use('/addon', addonRouter);
app.use('/addons', activationRouter);
app.use('/api/profile', profileRouter);
// Customer cloud backups are authorized by a short-lived Hostinger account session.
app.use('/api/cloud-backup', cloudBackupRouter);
// Canonical public synchronization API. Legacy cloud-sync aliases remain temporarily
// for already-shipped desktop builds; new builds use only /api/v1/sync.
app.use('/api/v1/sync', syncApiRouter);
app.use(accessControl);
// AI document/chat gateway: validates the central account session and firm ownership before forwarding requests.
app.use('/api', router);


// Health check
app.get('/', (req, res) => {
  res.json({
    name: 'BizzPro',
    status: 'running',
    version: packageJson.version,
    time: new Date().toISOString(),
  });
});

// Safe diagnostics endpoint for deployment checks. Never return tokens, passwords, or DB credentials.
app.get('/__bmax/diagnostics', (_req: express.Request, res: express.Response) => {
  res.json({
    name: 'BizzPro',
    status: 'running',
    version: packageJson.version,
    routes: {
      registration: ['POST /subscription/register', 'POST /api/subscription/register'],
      login: ['POST /subscription/login', 'POST /api/subscription/login'],
      companyCreated: ['POST /subscription/company-created', 'POST /api/subscription/company-created'],
      plans: ['GET /subscription/plans', 'GET /api/subscription/plans'],
      syncApiV1: ['GET /api/v1/sync/health', 'POST /api/v1/sync/devices/register', 'POST /api/v1/sync/exchange', 'POST /api/v1/sync/events/ack'],
      cloudBackup: ['GET /api/cloud-backup/health', 'POST /api/cloud-backup/upload', 'POST /api/cloud-backup/chain/checkpoint', 'GET /api/cloud-backup/chain/status', 'POST /api/cloud-backup/chain/baseline', 'POST /api/cloud-backup/chain/deltas', 'GET /api/cloud-backup/list', 'GET /api/cloud-backup/:backupId/download', 'DELETE /api/cloud-backup/:backupId'],
    },
    accountServerConfigured: Boolean(String(process.env.BMAX_PHP_ACCOUNT_API_URL || '').trim() && String(process.env.BMAX_PHP_ACCOUNT_API_TOKEN || '').trim()),
    centralLicenseServerEnabled: String(process.env.BMAX_USE_CENTRAL_LICENSE_SERVER || '') === '1',
    time: new Date().toISOString(),
  });
});

// 404 handler
app.use((req: express.Request, res: express.Response) => {
  res.status(404).json({ error: 'Route not found' });
});

// Error handler
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  const status = Number(err?.status);
  const safeStatus = Number.isInteger(status) && status >= 400 && status < 500 ? status : 500;
  // Keep implementation details in server logs only; never expose stack, paths or SQL.
  console.error('[API] Request failed:', { method: req.method, path: req.path, status: safeStatus, error: err?.stack || err?.message || String(err) });
  res.status(safeStatus).json({ error: safeStatus === 500 ? 'An unexpected error occurred. Please try again or contact BizzPro support.' : 'The request could not be completed.', code: safeStatus === 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR' });
});

// Initialize DB and start. Render startup diagnostics include the exact SQL statement
// that fails (never bound values), so a SQLite migration error cannot be reduced to
// an opaque SQLITE_ERROR code in the deployment log.
let startupPhase = 'database initialization';
const dbDiagnostics: any = db as any;
const originalExec = dbDiagnostics.exec.bind(dbDiagnostics);
dbDiagnostics.exec = (sql: string) => {
  try { return originalExec(sql); }
  catch (error: any) {
    console.error('[DB STARTUP SQL FAILURE] exec', { phase: startupPhase, code: error?.code, message: error?.message, sql: String(sql).slice(0, 4000) });
    throw error;
  }
};
const originalPrepare = dbDiagnostics.prepare.bind(dbDiagnostics);
dbDiagnostics.prepare = (sql: string) => {
  let statement: any;
  try { statement = originalPrepare(sql); }
  catch (error: any) {
    console.error('[DB STARTUP SQL FAILURE] prepare', { phase: startupPhase, code: error?.code, message: error?.message, sql: String(sql).slice(0, 4000) });
    throw error;
  }
  return new Proxy(statement, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function' || !['run', 'get', 'all', 'iterate', 'pluck', 'bind', 'columns', 'raw', 'safeIntegers'].includes(String(property))) return value;
      return (...args: any[]) => {
        try { return value.apply(target, args); }
        catch (error: any) {
          console.error('[DB STARTUP SQL FAILURE] statement', { phase: startupPhase, method: String(property), code: error?.code, message: error?.message, sql: String(sql).slice(0, 4000) });
          throw error;
        }
      };
    }
  });
};
try {
  startupPhase = 'initializeDatabase';
  console.log('[STARTUP] Beginning initializeDatabase');
  initializeDatabase();
  // Route-specific tables must be created only after the core schema exists.
  // Route modules are imported above, so these hooks must never run at module load.
  ensureRoundOffColumn();
  ensureStockManagementSchema();
  ensureStockTransferSchema();
  ensureJobWorkSchema();
  // Preserve customer document-format settings across startup and upgrades.
  startupPhase = 'counter-sales schema';
  console.log('[STARTUP] Beginning counter-sales schema');
  ensureRoundOffColumn();
  startupPhase = 'stock-management schema';
  console.log('[STARTUP] Beginning stock-management schema');
  ensureStockManagementSchema();
  startupPhase = 'stock-transfer schema';
  console.log('[STARTUP] Beginning stock-transfer schema');
  ensureStockTransferSchema();
  startupPhase = 'job-work schema';
  console.log('[STARTUP] Beginning job-work schema');
  ensureJobWorkSchema();
  startupPhase = 'ensureCrmSchema';
  console.log('[STARTUP] Beginning ensureCrmSchema');
  ensureCrmSchema();
  startupPhase = 'server listen';
  // Render public web services must bind to 0.0.0.0.
  // Keep the packaged Electron/local backend bound to loopback.
  const HOST =
    process.env.RENDER === 'true' || Boolean(process.env.RENDER_SERVICE_ID)
      ? '0.0.0.0'
      : '127.0.0.1';

  const server = http.createServer(app);
  attachRealtimeSync(server);
  server.listen(PORT, HOST, () => {
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : PORT;
    console.log(`BMAX_BACKEND_READY:${actualPort}`);
    console.log(`✅ BizzPro Server running at http://${HOST}:${actualPort}`);
  });
  server.on('error', (err) => {
    console.error('❌ BizzPro Server listen error:', err);
    // Let Electron's startup handler surface the real error instead of
    // silently terminating the entire packaged application.
    throw err;
  });
} catch (err) {
  console.error(`❌ Failed to initialize during ${startupPhase}:`, { code: (err as any)?.code, message: (err as any)?.message, stack: (err as any)?.stack || err });
  // This backend is loaded in-process by Electron in packaged builds.
  // Throw so the main process can show a visible startup error and log it.
  throw err;
}

export default app;



