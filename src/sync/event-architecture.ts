import crypto from 'crypto';

/** Phase 6: durable event/outbox/inbox metadata. Kept additive for existing v1.4.13 databases. */
export function initializeEventArchitecture(db: any) {
  const addColumn = (table: string, name: string, definition: string) => {
    const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as any[]).map(c => String(c.name)));
    if (!columns.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  };

  addColumn('sync_changes', 'eventVersion', 'INTEGER NOT NULL DEFAULT 1');
  addColumn('sync_changes', 'schemaVersion', 'INTEGER NOT NULL DEFAULT 1');
  addColumn('sync_changes', 'idempotencyKey', 'TEXT');
  addColumn('sync_changes', 'integrityHash', 'TEXT');
  addColumn('sync_changes', 'payloadJson', 'TEXT');
  addColumn('sync_changes', 'serverCursor', 'INTEGER');
  addColumn('sync_changes', 'originDeviceId', 'TEXT');

  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_company_devices (
      companyId TEXT NOT NULL, deviceId TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member',
      authorized INTEGER NOT NULL DEFAULT 1 CHECK(authorized IN (0,1)),
      pairedAt TEXT NOT NULL, revokedAt TEXT, lastSeenAt TEXT,
      PRIMARY KEY(companyId,deviceId)
    );
    CREATE INDEX IF NOT EXISTS idx_sync_company_devices_device ON sync_company_devices(deviceId,authorized);

    CREATE TABLE IF NOT EXISTS sync_events (
      eventId TEXT PRIMARY KEY, companyId TEXT NOT NULL, deviceId TEXT NOT NULL,
      entityType TEXT NOT NULL, entityId TEXT NOT NULL,
      operationType TEXT NOT NULL CHECK(operationType IN ('CREATE','UPDATE','DELETE')),
      eventVersion INTEGER NOT NULL, occurredAt TEXT NOT NULL,
      payload TEXT, schemaVersion INTEGER NOT NULL DEFAULT 1,
      idempotencyKey TEXT NOT NULL UNIQUE, integrityAlgorithm TEXT NOT NULL DEFAULT 'SHA-256',
      integrityHash TEXT, serverCursor INTEGER, createdAt TEXT NOT NULL,
      UNIQUE(companyId,deviceId,eventVersion)
    );
    CREATE INDEX IF NOT EXISTS idx_sync_events_company_cursor ON sync_events(companyId,serverCursor,eventVersion);
    CREATE INDEX IF NOT EXISTS idx_sync_events_entity ON sync_events(companyId,entityType,entityId,eventVersion);

    CREATE TABLE IF NOT EXISTS sync_event_outbox (
      eventId TEXT PRIMARY KEY REFERENCES sync_events(eventId) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','IN_FLIGHT','ACKNOWLEDGED','FAILED')),
      attempts INTEGER NOT NULL DEFAULT 0, nextRetryAt TEXT, lastError TEXT,
      createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sync_event_outbox_ready ON sync_event_outbox(status,nextRetryAt,createdAt);

    CREATE TABLE IF NOT EXISTS sync_event_inbox (
      eventId TEXT PRIMARY KEY, companyId TEXT NOT NULL, sourceDeviceId TEXT NOT NULL,
      integrityHash TEXT NOT NULL, appliedAt TEXT NOT NULL, localCursor INTEGER,
      UNIQUE(companyId,eventId)
    );
    CREATE INDEX IF NOT EXISTS idx_sync_event_inbox_company ON sync_event_inbox(companyId,appliedAt);

    CREATE TABLE IF NOT EXISTS sync_event_acknowledgements (
      eventId TEXT NOT NULL, deviceId TEXT NOT NULL, companyId TEXT NOT NULL,
      acknowledgementType TEXT NOT NULL DEFAULT 'APPLIED', acknowledgedAt TEXT NOT NULL,
      serverCursor INTEGER, PRIMARY KEY(eventId,deviceId)
    );
    CREATE INDEX IF NOT EXISTS idx_sync_event_ack_device ON sync_event_acknowledgements(companyId,deviceId,serverCursor);

    CREATE TABLE IF NOT EXISTS sync_device_cursors (
      companyId TEXT NOT NULL, deviceId TEXT NOT NULL,
      lastReceivedCursor INTEGER NOT NULL DEFAULT 0, lastAppliedCursor INTEGER NOT NULL DEFAULT 0,
      lastAcknowledgedCursor INTEGER NOT NULL DEFAULT 0, updatedAt TEXT NOT NULL,
      PRIMARY KEY(companyId,deviceId),
      CHECK(lastAppliedCursor <= lastReceivedCursor OR lastReceivedCursor=0),
      CHECK(lastAcknowledgedCursor <= lastAppliedCursor OR lastAppliedCursor=0)
    );

    CREATE TABLE IF NOT EXISTS sync_event_deliveries (
      eventId TEXT NOT NULL, deviceId TEXT NOT NULL, companyId TEXT NOT NULL,
      transport TEXT NOT NULL CHECK(transport IN ('CLOUD','LAN')),
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','SENT','RECEIVED','APPLIED','ACKNOWLEDGED','FAILED')),
      attempts INTEGER NOT NULL DEFAULT 0, lastAttemptAt TEXT, deliveredAt TEXT,
      acknowledgedAt TEXT, lastError TEXT, PRIMARY KEY(eventId,deviceId,transport)
    );
    CREATE INDEX IF NOT EXISTS idx_sync_event_deliveries_pending ON sync_event_deliveries(companyId,deviceId,status);

    CREATE TABLE IF NOT EXISTS sync_connection_status (
      deviceId TEXT NOT NULL, companyId TEXT NOT NULL, transport TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'offline', connectedAt TEXT, lastSeenAt TEXT,
      lastError TEXT, updatedAt TEXT NOT NULL,
      PRIMARY KEY(deviceId,companyId,transport)
    );

    CREATE TABLE IF NOT EXISTS sync_retry_metadata (
      eventId TEXT NOT NULL, deviceId TEXT NOT NULL, transport TEXT NOT NULL,
      attemptCount INTEGER NOT NULL DEFAULT 0, nextAttemptAt TEXT,
      lastAttemptAt TEXT, lastErrorCode TEXT, lastError TEXT,
      PRIMARY KEY(eventId,deviceId,transport)
    );
    CREATE INDEX IF NOT EXISTS idx_sync_retry_due ON sync_retry_metadata(transport,nextAttemptAt);

    CREATE TABLE IF NOT EXISTS sync_event_conflicts (
      conflictId TEXT PRIMARY KEY, companyId TEXT NOT NULL, entityType TEXT NOT NULL,
      entityId TEXT NOT NULL, localEventId TEXT NOT NULL, remoteEventId TEXT NOT NULL,
      conflictKind TEXT NOT NULL, localVersion INTEGER, remoteVersion INTEGER,
      resolution TEXT NOT NULL DEFAULT 'PENDING', detailsJson TEXT,
      createdAt TEXT NOT NULL, resolvedAt TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sync_event_conflicts_pending ON sync_event_conflicts(companyId,resolution,createdAt);
    CREATE TABLE IF NOT EXISTS sync_entity_versions (
      companyId TEXT NOT NULL, entityType TEXT NOT NULL, entityId TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0, lastEventId TEXT, lastDeviceId TEXT,
      lastIntegrityHash TEXT, updatedAt TEXT NOT NULL,
      PRIMARY KEY(companyId,entityType,entityId)
    );
    CREATE TABLE IF NOT EXISTS sync_conflict_audit (
      auditId TEXT PRIMARY KEY, conflictId TEXT NOT NULL, companyId TEXT NOT NULL,
      entityType TEXT NOT NULL, entityId TEXT NOT NULL, sourceDeviceId TEXT NOT NULL,
      sourceEventId TEXT NOT NULL, sourceVersion INTEGER, sourceOccurredAt TEXT,
      sourcePayload TEXT, sourceIntegrityHash TEXT, policy TEXT NOT NULL,
      decision TEXT NOT NULL, recordedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sync_conflict_audit_entity ON sync_conflict_audit(companyId,entityType,entityId,recordedAt);
  `);

  // Backfill additive metadata for pre-Phase-6 rows without changing their IDs/cursors.
  db.exec(`
    UPDATE sync_changes SET eventVersion=version WHERE eventVersion IS NULL OR eventVersion=1;
    UPDATE sync_changes SET idempotencyKey=changeId WHERE idempotencyKey IS NULL;
    UPDATE sync_changes SET originDeviceId=deviceId WHERE originDeviceId IS NULL;
    INSERT OR IGNORE INTO sync_events(eventId,companyId,deviceId,entityType,entityId,operationType,eventVersion,occurredAt,payload,schemaVersion,idempotencyKey,integrityHash,serverCursor,createdAt)
      SELECT changeId,COALESCE(firmId,gstRegistrationId,'UNSCOPED'),deviceId,tableName,recordId,operation,version,changedAt,payloadJson,COALESCE(schemaVersion,1),COALESCE(idempotencyKey,changeId),integrityHash,serverCursor,changedAt FROM sync_changes;
    INSERT OR IGNORE INTO sync_event_outbox(eventId,status,createdAt,updatedAt)
      SELECT e.eventId,CASE WHEN c.syncStatus='SYNCED' THEN 'ACKNOWLEDGED' ELSE 'PENDING' END,e.createdAt,e.createdAt
      FROM sync_events e JOIN sync_changes c ON c.changeId=e.eventId WHERE c.syncStatus<>'SYNCED';
    INSERT OR IGNORE INTO sync_company_devices(companyId,deviceId,pairedAt)
      SELECT DISTINCT COALESCE(firmId,gstRegistrationId,'UNSCOPED'),deviceId,changedAt FROM sync_changes WHERE firmId IS NOT NULL OR gstRegistrationId IS NOT NULL;
  `);

  // This trigger is part of the same SQLite transaction as the business-table trigger
  // that inserts sync_changes: a committed business write cannot miss its outbox row.
  db.exec(`
    DROP TRIGGER IF EXISTS trg_sync_event_outbox_ai;
    CREATE TRIGGER trg_sync_event_outbox_ai AFTER INSERT ON sync_changes
    WHEN NEW.firmId IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO sync_events(eventId,companyId,deviceId,entityType,entityId,operationType,eventVersion,occurredAt,payload,schemaVersion,idempotencyKey,integrityHash,serverCursor,createdAt)
      VALUES(NEW.changeId,NEW.firmId,NEW.deviceId,NEW.tableName,NEW.recordId,NEW.operation,NEW.version,NEW.changedAt,NEW.payloadJson,COALESCE(NEW.schemaVersion,1),COALESCE(NEW.idempotencyKey,NEW.changeId),NEW.integrityHash,NEW.serverCursor,NEW.changedAt);
      INSERT OR IGNORE INTO sync_event_outbox(eventId,status,createdAt,updatedAt)
      VALUES(NEW.changeId,'PENDING',NEW.changedAt,NEW.changedAt);
      INSERT OR IGNORE INTO sync_company_devices(companyId,deviceId,pairedAt)
      VALUES(NEW.firmId,NEW.deviceId,NEW.changedAt);
      INSERT OR IGNORE INTO sync_device_cursors(companyId,deviceId,updatedAt)
      VALUES(NEW.firmId,NEW.deviceId,NEW.changedAt);
    END;
  `);
}


function stableEventJson(value: any): string {
  if (Array.isArray(value)) return `[${value.map(stableEventJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableEventJson(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

/** Persist a canonical payload and SHA-256 envelope hash before an event is transmitted. */
export function sealSyncEvent(db: any, eventId: string, payload: any) {
  const event = db.prepare('SELECT * FROM sync_events WHERE eventId=?').get(eventId) as any;
  if (!event) throw new Error(`Sync event ${eventId} is missing from the event ledger.`);
  const canonicalPayload = payload == null ? null : stableEventJson(payload);
  const envelope = {
    eventId: event.eventId, companyId: event.companyId, deviceId: event.deviceId,
    entityType: event.entityType, entityId: event.entityId, operationType: event.operationType,
    eventVersion: event.eventVersion, occurredAt: event.occurredAt,
    payload: payload == null ? null : JSON.parse(canonicalPayload!), schemaVersion: event.schemaVersion,
    idempotencyKey: event.idempotencyKey,
  };
  const integrityHash = crypto.createHash('sha256').update(stableEventJson(envelope)).digest('hex');
  db.transaction(() => {
    db.prepare('UPDATE sync_events SET payload=?,integrityHash=? WHERE eventId=?').run(canonicalPayload, integrityHash, eventId);
    db.prepare('UPDATE sync_changes SET payloadJson=?,integrityHash=? WHERE changeId=?').run(canonicalPayload, integrityHash, eventId);
  })();
  return { ...event, payload: payload == null ? null : JSON.parse(canonicalPayload!), integrityAlgorithm: 'SHA-256', integrityHash };
}
