import { db } from '../lib/db';
import { getDeviceIdentity } from './device';

/** Durable local connectivity/retry state. Business writes never depend on this state. */
export function initializeOfflineFirst(dbHandle:any=db) {
  dbHandle.exec(`
    CREATE TABLE IF NOT EXISTS sync_offline_sessions (
      deviceId TEXT PRIMARY KEY, connectivity TEXT NOT NULL DEFAULT 'UNKNOWN',
      wentOfflineAt TEXT, lastOnlineAt TEXT, lastReconnectAt TEXT,
      lastSuccessfulExchangeAt TEXT, lastError TEXT, updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sync_reconnect_attempts (
      id TEXT PRIMARY KEY, deviceId TEXT NOT NULL, firmId TEXT NOT NULL,
      attemptNo INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'PENDING',
      stage TEXT, lastError TEXT, nextAttemptAt TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
      UNIQUE(deviceId,firmId)
    );
    CREATE INDEX IF NOT EXISTS idx_sync_reconnect_due ON sync_reconnect_attempts(status,nextAttemptAt);
  `);
  const identity=getDeviceIdentity(); const now=new Date().toISOString();
  dbHandle.prepare(`INSERT OR IGNORE INTO sync_offline_sessions(deviceId,connectivity,updatedAt) VALUES(?,'UNKNOWN',?)`).run(identity.deviceId,now);
}

export function recordConnectivity(online:boolean, error?:string) {
  const identity=getDeviceIdentity(); const now=new Date().toISOString();
  db.prepare(`INSERT INTO sync_offline_sessions(deviceId,connectivity,wentOfflineAt,lastOnlineAt,lastReconnectAt,lastError,updatedAt)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(deviceId) DO UPDATE SET
    connectivity=excluded.connectivity,
    wentOfflineAt=CASE WHEN excluded.connectivity='OFFLINE' THEN COALESCE(sync_offline_sessions.wentOfflineAt,excluded.wentOfflineAt) ELSE NULL END,
    lastOnlineAt=CASE WHEN excluded.connectivity='ONLINE' THEN excluded.lastOnlineAt ELSE sync_offline_sessions.lastOnlineAt END,
    lastReconnectAt=CASE WHEN excluded.connectivity='ONLINE' THEN excluded.lastReconnectAt ELSE sync_offline_sessions.lastReconnectAt END,
    lastError=excluded.lastError,updatedAt=excluded.updatedAt`).run(
      identity.deviceId,online?'ONLINE':'OFFLINE',online?null:now,online?now:null,online?now:null,error?String(error).slice(0,240):null,now
    );
}

export function getOfflineFirstStatus(firmId?:string) {
  const identity=getDeviceIdentity();
  const session=db.prepare('SELECT * FROM sync_offline_sessions WHERE deviceId=?').get(identity.deviceId) as any;
  const pending=firmId?db.prepare(`SELECT COUNT(*) AS n FROM sync_event_outbox o JOIN sync_events e ON e.eventId=o.eventId WHERE e.companyId=? AND o.status IN ('PENDING','FAILED')`).get(firmId) as any:null;
  const conflicts=firmId?db.prepare(`SELECT COUNT(*) AS n FROM sync_event_conflicts WHERE companyId=? AND resolution IN ('PENDING','HELD_PENDING_MANUAL_RESOLUTION')`).get(firmId) as any:null;
  return {deviceId:identity.deviceId,connectivity:session?.connectivity||'UNKNOWN',wentOfflineAt:session?.wentOfflineAt||null,lastOnlineAt:session?.lastOnlineAt||null,lastReconnectAt:session?.lastReconnectAt||null,lastSuccessfulExchangeAt:session?.lastSuccessfulExchangeAt||null,lastError:session?.lastError||null,pendingEvents:Number(pending?.n||0),pendingConflicts:Number(conflicts?.n||0),strategy:'INCREMENTAL_EVENT_CURSOR'};
}

export function recordSuccessfulExchange(firmId:string) {
  const identity=getDeviceIdentity(); const now=new Date().toISOString();
  db.prepare("UPDATE sync_offline_sessions SET lastSuccessfulExchangeAt=?,lastError=NULL,connectivity='ONLINE',updatedAt=? WHERE deviceId=?").run(now,now,identity.deviceId);
  db.prepare(`INSERT INTO sync_reconnect_attempts(id,deviceId,firmId,attemptNo,status,stage,lastError,nextAttemptAt,createdAt,updatedAt) VALUES(lower(hex(randomblob(16))),?,?,0,'SUCCEEDED','complete',NULL,NULL,?,?) ON CONFLICT(deviceId,firmId) DO UPDATE SET status='SUCCEEDED',stage='complete',lastError=NULL,nextAttemptAt=NULL,updatedAt=excluded.updatedAt`).run(identity.deviceId,firmId,now,now);
}
