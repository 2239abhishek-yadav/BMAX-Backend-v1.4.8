import { SYNC_PERFORMANCE, boundedBatchSize, retryDelayMs, runWithSyncPermit } from './performance';
import { conflictPolicyFor, conflictReason } from './conflict-policy';
import { db } from '../lib/db';
import { getDeviceIdentity } from './device';
import { enqueuePendingChanges, getSyncStats } from './queue';
import { SYNC_TABLES } from './schema';

const ALLOWED_SYNC_TABLES = new Set<string>(SYNC_TABLES);

const identity = getDeviceIdentity();

function rowPayload(tableName: string, recordId: string) {
  if (!ALLOWED_SYNC_TABLES.has(tableName)) throw new Error('Unsupported synchronization table.');
  const row = db.prepare(`SELECT * FROM ${tableName} WHERE id=?`).get(recordId) as any;
  return row || null;
}

export function listChanges(sinceVersion: number = 0, limit: number = SYNC_PERFORMANCE.batchSize) {
  const changes = db.prepare(`SELECT * FROM sync_changes WHERE version>? AND deviceId<>? ORDER BY version LIMIT ?`).all(sinceVersion, identity.deviceId, limit) as any[];
  return changes.map(c => ({ ...c, payload: c.operation === 'DELETE' ? null : rowPayload(c.tableName,c.recordId) }));
}

function applyRemoteChange(change: any) {
  // Never interpolate a peer-supplied SQL identifier. Remote/LAN change payloads
  // must use the same explicit table allowlist as local change capture.
  if (!change || typeof change !== 'object' || Array.isArray(change)) return { status:'rejected' };
  if (typeof change.tableName !== 'string' || !ALLOWED_SYNC_TABLES.has(change.tableName)) return { status:'rejected' };
  if (!['CREATE','UPDATE','DELETE'].includes(String(change.operation))) return { status:'rejected' };
  if (typeof change.changeId !== 'string' || !change.changeId || change.changeId.length > 128) return { status:'rejected' };
  if (typeof change.deviceId !== 'string' || !change.deviceId || change.deviceId.length > 128) return { status:'rejected' };
  if (typeof change.recordId !== 'string' || !change.recordId || change.recordId.length > 256) return { status:'rejected' };
  if (!Number.isSafeInteger(Number(change.version)) || Number(change.version) < 1) return { status:'rejected' };
  if (typeof change.changedAt !== 'string' || !change.changedAt || change.changedAt.length > 64) return { status:'rejected' };
  if (change.firmId != null && (typeof change.firmId !== 'string' || change.firmId.length > 100)) return { status:'rejected' };
  if (change.operation === 'DELETE') {
    if (change.payload != null) return { status:'rejected' };
  } else {
    if (!change.payload || typeof change.payload !== 'object' || Array.isArray(change.payload)) return { status:'rejected' };
    if (String(change.payload.id || '') !== change.recordId) return { status:'rejected' };
    if (change.payload.firmId != null && change.firmId != null && String(change.payload.firmId) !== String(change.firmId)) return { status:'rejected' };
  }
  if (change.tableName === 'firms' && String(change.firmId || '') !== change.recordId) return { status:'rejected' };

  const duplicate = db.prepare('SELECT 1 FROM sync_changes WHERE changeId=? LIMIT 1').get(change.changeId);
  if (duplicate) return { status:'ignored' };
  const now = new Date().toISOString();
  // Scope guard: a remote change must belong to a firm already present locally,
  // except the firm record itself (used during controlled initial setup).
  if (change.firmId && change.tableName !== 'firms') {
    const known = db.prepare('SELECT 1 FROM firms WHERE id=?').get(change.firmId);
    if (!known) return { status:'conflict' };
  }
  const existing = db.prepare(`SELECT * FROM sync_changes WHERE tableName=? AND recordId=? AND COALESCE(firmId,'')=COALESCE(?,'') ORDER BY changedAt DESC,version DESC LIMIT 1`).get(change.tableName, change.recordId, change.firmId||null) as any;
  const existingRecord = db.prepare(`SELECT * FROM ${change.tableName} WHERE id=?`).get(change.recordId) as any;
  const remoteIsOlder = !!existing && existing.deviceId !== change.deviceId && (Date.parse(String(existing.changedAt||''))||0) > (Date.parse(String(change.changedAt||''))||0);
  const policy=conflictPolicyFor(change.tableName);
  const reason=conflictReason({tableName:change.tableName,operation:String(change.operation),existingRecord:!!existingRecord,samePayload:false,concurrentLocalEdit:!!existing&&existing.deviceId!==change.deviceId&&existing.syncStatus!=='SYNCED',remoteIsOlder,existingChangeFromOtherDevice:!!existing&&existing.deviceId!==change.deviceId});
  if(reason){
    const prior=db.prepare(`SELECT id FROM sync_conflicts WHERE remoteChangeId=? AND resolution='PENDING' LIMIT 1`).get(change.changeId) as any;
    if(!prior){
      const localPayload=existing?.operation==='DELETE'?null:rowPayload(change.tableName,change.recordId);
      const conflictRow=db.prepare(`INSERT INTO sync_conflicts(id,firmId,gstRegistrationId,tableName,recordId,localChangeId,remoteChangeId,localVersion,remoteVersion,localPayload,remotePayload,createdAt,errorCode,errorMessage) VALUES(lower(hex(randomblob(16))),?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`).get(change.firmId||null,change.gstRegistrationId||null,change.tableName,change.recordId,existing?.changeId||change.changeId,change.changeId,existing?.version||0,change.version,JSON.stringify(localPayload),JSON.stringify(change.payload),now,reason,`Held for controlled resolution by ${policy} policy.`) as {id?:string}|undefined;
      const conflictId=String(conflictRow?.id||'');
      if(!conflictId) throw new Error('Failed to create sync conflict record.');
      const companyId=String(change.firmId||change.gstRegistrationId||'UNSCOPED');
      db.prepare(`INSERT OR IGNORE INTO sync_event_conflicts(conflictId,companyId,entityType,entityId,localEventId,remoteEventId,conflictKind,localVersion,remoteVersion,detailsJson,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(conflictId,companyId,change.tableName,change.recordId,String(existing?.changeId||change.changeId),String(change.changeId),reason,Number(existing?.version||0),Number(change.version||0),JSON.stringify({policy,sourceDeviceId:change.deviceId,sourceChangedAt:change.changedAt,sourcePayload:change.payload,sourceIntegrityHash:change.integrityHash||null}),now);
      db.prepare(`INSERT INTO sync_conflict_audit(auditId,conflictId,companyId,entityType,entityId,sourceDeviceId,sourceEventId,sourceVersion,sourceOccurredAt,sourcePayload,sourceIntegrityHash,policy,decision,recordedAt) VALUES(lower(hex(randomblob(16))),?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(conflictId,companyId,change.tableName,change.recordId,String(change.deviceId),String(change.changeId),Number(change.version||0),String(change.changedAt),JSON.stringify(change.payload),change.integrityHash||null,policy,'HELD_PENDING_MANUAL_RESOLUTION',now);
    }
    return {status:'conflict'};
  }

  db.transaction(() => {
    db.prepare('UPDATE sync_runtime SET suppressTriggers=1,currentRemoteDeviceId=? WHERE id=1').run(change.deviceId);
    try {
      if (change.operation === 'DELETE') {
        db.prepare(`DELETE FROM ${change.tableName} WHERE id=?`).run(change.recordId);
      } else if (change.payload) {
        const cols = db.prepare(`PRAGMA table_info(${change.tableName})`).all() as any[];
        const names = cols.map(c=>c.name).filter((n:string)=>Object.prototype.hasOwnProperty.call(change.payload,n));
        const values = names.map(n=>change.payload[n]);
        const placeholders = names.map(()=>'?').join(',');
        db.prepare(`INSERT OR REPLACE INTO ${change.tableName} (${names.map((n:string)=>`[${n}]`).join(',')}) VALUES (${placeholders})`).run(...values);
      }
      db.prepare('UPDATE sync_runtime SET suppressTriggers=0,currentRemoteDeviceId=NULL WHERE id=1').run();
    } catch (e) {
      db.prepare('UPDATE sync_runtime SET suppressTriggers=0,currentRemoteDeviceId=NULL WHERE id=1').run();
      throw e;
    }
    db.prepare(`INSERT OR IGNORE INTO sync_changes(id,changeId,deviceId,firmId,gstRegistrationId,tableName,recordId,operation,version,changedAt,syncStatus,payloadHash) VALUES(lower(hex(randomblob(16))),?,?,?,?,?,?,?,?,?,'SYNCED',NULL)`).run(
      change.changeId, change.deviceId, change.firmId || null, change.gstRegistrationId || null, change.tableName, change.recordId, change.operation, change.version, change.changedAt
    );
    if (change.operation === 'DELETE') {
      db.prepare(`INSERT OR REPLACE INTO sync_tombstones(id,firmId,gstRegistrationId,tableName,recordId,deletedByDevice,deletedAt,version) VALUES(lower(hex(randomblob(16))),?,?,?,?,?,?,?)`).run(
        change.firmId || null, change.gstRegistrationId || null, change.tableName, change.recordId, change.deviceId, change.changedAt, change.version
      );
    }
    db.prepare(`INSERT INTO sync_entity_versions(companyId,entityType,entityId,revision,lastEventId,lastDeviceId,lastIntegrityHash,updatedAt) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(companyId,entityType,entityId) DO UPDATE SET revision=MAX(sync_entity_versions.revision,excluded.revision),lastEventId=excluded.lastEventId,lastDeviceId=excluded.lastDeviceId,lastIntegrityHash=excluded.lastIntegrityHash,updatedAt=excluded.updatedAt`).run(String(change.firmId||change.gstRegistrationId||'UNSCOPED'),change.tableName,change.recordId,Number(change.version||1),change.changeId,change.deviceId,change.integrityHash||null,now);
  })();
  return { status:'applied' };
}

export function importChanges(changes:any[]) {
  let applied=0, conflicts=0, rejected=0;
  for (const change of changes) {
    if (change?.deviceId === identity.deviceId) continue;
    const result = applyRemoteChange(change);
    if (result.status === 'applied') applied++;
    else if (result.status === 'conflict') conflicts++;
    else if (result.status === 'rejected') rejected++;
  }
  return { applied, conflicts, rejected };
}

export function markChangesSynced(changeIds:string[]) {
  if (!changeIds.length) return;
  const stmt = db.prepare("UPDATE sync_changes SET syncStatus='SYNCED' WHERE changeId=?");
  db.transaction(()=>{for(const id of changeIds)stmt.run(id)})();
  db.prepare('UPDATE sync_devices SET lastSyncAt=?,lastSeenAt=?,status=\'online\',updatedAt=? WHERE deviceId=?').run(new Date().toISOString(),new Date().toISOString(),new Date().toISOString(),identity.deviceId);
}

export function syncLocalQueue() {
  enqueuePendingChanges();
  return getSyncStats();
}

async function syncWithPeerUnlocked(peer:{deviceId:string,host:string,port:number,deviceName?:string}) {
  const target=`LAN:${peer.deviceId}`; const current=db.prepare('SELECT * FROM sync_checkpoints WHERE deviceId=? AND target=?').get(identity.deviceId,target) as any;
  const since=Number(current?.lastPulledVersion||0); const base=`http://${peer.host}:${peer.port}/api/sync`;
  const lanHeaders:any={}; if(process.env.BMAX_LAN_SECRET) lanHeaders['x-bmax-lan-secret']=process.env.BMAX_LAN_SECRET;
  const remoteRes=await fetch(`${base}/changes?since=${since}&limit=${SYNC_PERFORMANCE.batchSize}`,{headers:lanHeaders}); const remote=await remoteRes.json() as any; if(!remoteRes.ok) throw new Error(remote.error||`Peer ${peer.deviceName} rejected changes`);
  const imported=importChanges(remote.data||[]);
  const localRows=db.prepare(`SELECT * FROM sync_changes WHERE version>? AND deviceId=? ORDER BY version LIMIT ?`).all(Number(current?.lastPushedVersion||0),identity.deviceId,SYNC_PERFORMANCE.batchSize) as any[];
  const localChanges=localRows.map(c=>({...c,payload:c.operation==='DELETE'?null:rowPayload(c.tableName,c.recordId)}));
  if(localChanges.length){
    const push=await fetch(`${base}/changes/import`,{method:'POST',headers:{'Content-Type':'application/json',...lanHeaders},body:JSON.stringify({changes:localChanges})});
    const pushData=await push.json() as any; if(!push.ok) throw new Error(pushData.error||`Peer ${peer.deviceName} rejected upload`);
    await fetch(`${base}/changes/ack`,{method:'POST',headers:{'Content-Type':'application/json',...lanHeaders},body:JSON.stringify({changeIds:localChanges.map((c:any)=>c.changeId)})});
  }
  const maxRemote=(remote.data||[]).reduce((m:any,c:any)=>Math.max(m,Number(c.version||0)),since);
  const maxLocal=localChanges.reduce((m:any,c:any)=>Math.max(m,Number(c.version||0)),Number(current?.lastPushedVersion||0));
  const now=new Date().toISOString();
  db.prepare(`INSERT INTO sync_checkpoints(id,deviceId,target,lastPulledVersion,lastPushedVersion,updatedAt) VALUES(lower(hex(randomblob(16))),?,?,?,?,?) ON CONFLICT(deviceId,target) DO UPDATE SET lastPulledVersion=excluded.lastPulledVersion,lastPushedVersion=excluded.lastPushedVersion,updatedAt=excluded.updatedAt`).run(identity.deviceId,target,maxRemote,maxLocal,now);
  return {peer:peer.deviceName,imported,uploaded:localChanges.length};
}




export async function syncWithPeer(peer:{deviceId:string,host:string,port:number,deviceName?:string}) {
  return runWithSyncPermit(() => syncWithPeerUnlocked(peer));
}
