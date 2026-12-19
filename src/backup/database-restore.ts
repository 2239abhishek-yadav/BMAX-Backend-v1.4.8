import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import Database from 'better-sqlite3';
import { BACKUP_IMPLICIT_RELATIONS } from './backup-relations';
import { verifyBackupIntegrityManifest } from './backup-integrity';

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const cryptoSafeStamp = () => `${stamp()}-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;

export function validateBackupFile(filePath: string) {
  if (!fs.existsSync(filePath)) throw new Error('Backup file not found.');
  const stat = fs.statSync(filePath);
  if (stat.size < 100 || stat.size > 1024 * 1024 * 1024) throw new Error('Backup file size is invalid (must be under 1 GB).');
  const fd = fs.openSync(filePath, 'r');
  const header = Buffer.alloc(16);
  try { fs.readSync(fd, header, 0, 16, 0); } finally { fs.closeSync(fd); }
  if (header.toString('binary') !== 'SQLite format 3\u0000') throw new Error('This is not a valid BizzPro SQLite database backup.');
  const checkDb = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    const integrity = checkDb.pragma('integrity_check') as any[];
    if (!integrity.length || String(integrity[0].integrity_check).toLowerCase() !== 'ok') throw new Error('Backup integrity check failed.');
    const sourceFkIssues=checkDb.pragma('foreign_key_check') as any[];
    if(sourceFkIssues.length){
      const first=sourceFkIssues[0]||{};
      throw new Error(`The downloaded cloud backup itself contains a broken relationship: table ${String(first.table||'unknown')}, row ${String(first.rowid??'unknown')}, missing parent ${String(first.parent||'unknown')}. No local company data was changed.`);
    }
    const selfCheck=verifyBackupIntegrityManifest(checkDb);
    if(selfCheck.present && !selfCheck.verified) throw new Error('Backup self-verification failed.');
    const tables = new Set((checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map(x => String(x.name)));
    if (!tables.has('firms') || !tables.has('items') || !tables.has('documents')) throw new Error('Backup does not contain the required BizzPro business tables.');
  } finally { checkDb.close(); }
  return { size: stat.size };
}

// Restore is staged and applied before the SQLite connection opens on next launch.
// The current database is copied to a rollback backup before replacement.
export function applyPendingDatabaseRestore(dbPath: string) {
  const dir = path.dirname(dbPath);
  const pending = path.join(dir, 'bmax-restore-pending.db');
  if (!fs.existsSync(pending)) return { applied: false };
  // Never replace the entire SQLite database from a legacy pending import.
  // Such a file can contain several companies and would overwrite unrelated
  // firms when the user intended to restore only the currently selected firm.
  // Preserve it for recovery, but require the company-scoped import workflow.
  const quarantineDir = path.join(dir, 'backups', 'blocked-whole-database-restores');
  fs.mkdirSync(quarantineDir, { recursive: true });
  const quarantined = path.join(quarantineDir, `bmax-restore-pending-${stamp()}.db`);
  fs.renameSync(pending, quarantined);
  return {
    applied: false,
    blocked: true,
    quarantinedFile: path.basename(quarantined),
    reason: 'Company-scoped restore is required. Import the backup into the selected company from Data Backup.'
  };
}



function restoreFirmImageAssets(source:any, sourceFirmId:string, targetFirmId:string){
  const exists=source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bmax_backup_assets'").get();
  if(!exists) return {restored:0,bytes:0,pathMap:new Map<string,string>(),createdFiles:[] as string[]};
  const uploadRoot=process.env.UPLOADS_DIR || path.join(process.env.DB_PATH || path.join(process.cwd(),'data'),'uploads');
  const rows=source.prepare('SELECT relativePath,content,sha256 FROM bmax_backup_assets WHERE firmId=?').all(sourceFirmId) as any[];
  const root=path.resolve(uploadRoot); const pathMap=new Map<string,string>(); const createdFiles:string[]=[];
  let restored=0,bytes=0;
  for(const row of rows){
    const relative=String(row.relativePath||'');
    if(!/^items\/[A-Za-z0-9._-]+$/.test(relative)) throw new Error('Backup contains an unsafe image path. Restore was stopped.');
    const content=Buffer.from(row.content||[]);
    if(!content.length || content.length>5*1024*1024) throw new Error('Backup contains an invalid or oversized item image.');
    const expectedHash=String(row.sha256||'').trim().toLowerCase();
    if(expectedHash && crypto.createHash('sha256').update(content).digest('hex')!==expectedHash) throw new Error('Backup item image failed SHA-256 verification. Restore was stopped.');
    const ext=path.extname(relative).toLowerCase();
    const safeFirm=targetFirmId.replace(/[^A-Za-z0-9_-]/g,'').slice(0,20)||'firm';
    const fileName=`${safeFirm}-${crypto.createHash('sha256').update(content).digest('hex').slice(0,24)}${ext}`;
    const targetRelative=`items/${fileName}`; const target=path.resolve(root,targetRelative);
    if(!target.startsWith(root+path.sep)) throw new Error('Backup image path escaped the upload directory.');
    fs.mkdirSync(path.dirname(target),{recursive:true});
    if(!fs.existsSync(target)){
      const temp=`${target}.restore-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(temp,content,{flag:'wx'});
      try{fs.renameSync(temp,target);createdFiles.push(target);}catch(error){try{fs.rmSync(temp,{force:true})}catch{};if(!fs.existsSync(target))throw error;}
    }
    pathMap.set(`/uploads/${relative}`,`/uploads/${targetRelative}`);
    restored++; bytes+=content.length;
  }
  return {restored,bytes,pathMap,createdFiles};
}

/** Import a single-firm backup into the explicitly selected destination firm.
 * Source and destination Firm IDs may differ. All tenant rows are re-scoped to
 * the destination; imported row primary keys are regenerated and declared FKs
 * remapped so importing the same backup cannot replace another firm's records.
 * Only the selected destination firm's existing rows are replaced.
 */
export function mergeFirmBackupIntoDatabase(targetDb:any, backupPath:string, targetFirmIdRaw:string){
  const targetFirmId=String(targetFirmIdRaw||'').trim();
  if(!targetFirmId || targetFirmId.length>100) throw new Error('A valid destination company ID is required for restore.');
  validateBackupFile(backupPath);
  const source=new Database(backupPath,{readonly:true,fileMustExist:true});
  const excluded=new Set(['bmax_backup_assets','sync_devices','sync_changes','sync_queue','sync_checkpoints','sync_conflicts','sync_tombstones','sync_files','sync_settings','sync_runtime','sync_cloud_outbox','sync_cloud_outbox','subscription_state','subscription_addons']);
  try{
    const sourceFirmRows=source.prepare('SELECT id,name FROM firms').all() as any[];
    if(sourceFirmRows.length!==1 || !String(sourceFirmRows[0].id||'')) throw new Error('The backup must contain exactly one identifiable company.');
    const sourceFirmId=String(sourceFirmRows[0].id);
    const targetFirm=targetDb.prepare('SELECT id,name FROM firms WHERE id=?').get(targetFirmId) as any;
    if(!targetFirm) throw new Error('The selected destination company does not exist on this PC. Refresh the company list and try again.');
    const otherFirmIdsBefore=(targetDb.prepare('SELECT id FROM firms WHERE id<>? ORDER BY id').all(targetFirmId) as any[]).map(row=>String(row.id));
    const sourceTables=(source.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as any[]).map(x=>String(x.name)).filter(x=>!excluded.has(x));
    const sourceCols=new Map<string,Set<string>>();
    const sourceFks=new Map<string,any[]>();
    for(const table of sourceTables){
      sourceCols.set(table,new Set((source.prepare(`PRAGMA table_info(\`${table.replace(/`/g,'``')}\`)`).all() as any[]).map(c=>String(c.name))));
      sourceFks.set(table,source.prepare(`PRAGMA foreign_key_list(\`${table.replace(/`/g,'``')}\`)`).all() as any[]);
    }
    // The destination can have newer/stricter FK declarations than the cloud
    // snapshot. Use both schemas for relationship discovery and ID remapping,
    // so legacy backups remain compatible with current destination constraints.
    const targetTables=new Set((targetDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as any[]).map(x=>String(x.name)));
    const targetCols=new Map<string,Set<string>>();
    const targetColumnInfo=new Map<string,Map<string,any>>();
    for(const table of targetTables){
      const info=targetDb.prepare(`PRAGMA table_info(\`${table.replace(/`/g,'``')}\`)`).all() as any[];
      targetCols.set(table,new Set(info.map((c:any)=>String(c.name))));
      targetColumnInfo.set(table,new Map(info.map((c:any)=>[String(c.name),c])));
    }
    const targetFks=new Map<string,any[]>();
    for(const table of targetTables) targetFks.set(table,targetDb.prepare(`PRAGMA foreign_key_list(\`${table.replace(/`/g,'``')}\`)`).all() as any[]);
    const relationshipFks=(table:string)=>{
      const unique=new Map<string,any>();
      for(const fk of [...(sourceFks.get(table)||[]),...(targetFks.get(table)||[])]){
        const key=[String(fk.table||''),String(fk.from||''),String(fk.to||'id')].join('|');
        if(key!=='||id') unique.set(key,fk);
      }
      return [...unique.values()];
    };
    const included=new Set<string>(['firms']);
    for(const table of sourceTables) if(sourceCols.get(table)?.has('firmId')) included.add(table);
    // Include child tables without firmId (for example payroll_items) only when
    // their declared FK points into an already selected firm-scoped table.
    let changed=true;
    while(changed){
      changed=false;
      for(const table of sourceTables){
        if(included.has(table) || table==='users') continue;
        const declared=relationshipFks(table).some(fk=>included.has(String(fk.table)));
        const implicit=Object.entries(BACKUP_IMPLICIT_RELATIONS).some(([column,parent])=>sourceCols.get(table)?.has(column)&&included.has(parent));
        if(declared||implicit){included.add(table);changed=true;}
      }
    }
    if(included.has('firm_users') && sourceTables.includes('users')) included.add('users');
    const order:string[]=[]; const pending=new Set([...included]);
    while(pending.size){
      let progressed=false;
      for(const table of Array.from(pending)){
        const parents=relationshipFks(table).map(fk=>String(fk.table)).filter(parent=>included.has(parent)&&parent!==table);
        if(parents.every(parent=>order.includes(parent) || !pending.has(parent))){order.push(table);pending.delete(table);progressed=true;}
      }
      if(!progressed) throw new Error('Backup table relationships could not be safely ordered.');
    }
    const getRows=(table:string)=>{
      const cols=sourceCols.get(table)||new Set<string>();
      if(table==='firms') return source.prepare('SELECT * FROM firms WHERE id=?').all(sourceFirmId) as any[];
      if(table==='users') return source.prepare('SELECT * FROM users WHERE id IN (SELECT userId FROM firm_users WHERE firmId=?)').all(sourceFirmId) as any[];
      if(cols.has('firmId')) return source.prepare(`SELECT * FROM \`${table.replace(/`/g,'``')}\` WHERE firmId=?`).all(sourceFirmId) as any[];
      const predicates=relationshipFks(table).filter(fk=>included.has(String(fk.table))).map(fk=>{
        const child=String(fk.from).replace(/"/g,'""'); const parent=String(fk.table).replace(/"/g,'""'); const parentCol=String(fk.to||'id').replace(/"/g,'""');
        return `\`${child}\` IN (SELECT \`${parentCol}\` FROM \`${parent}\`)`;
      });
      for(const [childColumn,parentTable] of Object.entries(BACKUP_IMPLICIT_RELATIONS)){
        if(!cols.has(childColumn)||!included.has(parentTable)||!sourceTables.includes(parentTable)) continue;
        predicates.push(`\`${childColumn}\` IN (SELECT id FROM \`${parentTable}\`)`);
      }
      if(!predicates.length) return [];
      return source.prepare(`SELECT * FROM \`${table.replace(/`/g,'``')}\` WHERE ${predicates.join(' OR ')}`).all() as any[];
    };
    // Never silently downgrade a backup by skipping tables or dropping columns.
    // That behavior is a direct cause of apparently successful restores with
    // missing item attributes, stock detail, or transaction fields.
    for(const table of included){
      if(!targetTables.has(table)) throw new Error(`This backup contains the business table ${table}, which this BizzPro version cannot restore. Update BizzPro before restoring.`);
      const sourceColumns=sourceCols.get(table)||new Set<string>();
      const destinationColumns=targetCols.get(table)||new Set<string>();
      const missing=[...sourceColumns].filter(column=>!destinationColumns.has(column));
      if(missing.length) throw new Error(`Backup restore stopped safely: table ${table} has fields not supported by this BizzPro version (${missing.slice(0,5).join(', ')}). Update BizzPro before restoring.`);
    }
    const targetFirmTables=[...targetTables].filter(table=>targetCols.get(table)?.has('firmId')&&!excluded.has(table));
    // Allocate fresh primary keys for imported tenant rows. This prevents an
    // import into a second company on the same PC from replacing rows owned by
    // the original company when UUIDs in the backup are identical.
    const rowIdMaps=new Map<string,Map<string,string>>();
    for(const table of included){
      if(table==='firms'||table==='users'||!sourceTables.includes(table)) continue;
      const pk=(source.prepare(`PRAGMA table_info(\`${table.replace(/`/g,'``')}\`)`).all() as any[]).filter(c=>Number(c.pk)>0).sort((a,b)=>Number(a.pk)-Number(b.pk));
      if(pk.length!==1 || /INT/i.test(String(pk[0].type||''))) continue;
      const map=new Map<string,string>();
      for(const row of getRows(table)){ const old=String(row[pk[0].name]??''); if(old && !map.has(old)) map.set(old,crypto.randomUUID()); }
      rowIdMaps.set(table,map);
    }
    const importedRowCounts=new Map<string,number>();
    const expectedRowCounts=new Map<string,number>();
    // Track the last mutation so deferred FK failures (which SQLite may report
    // only when the transaction commits) are not reduced to a generic message.
    let restoreStage='transaction-start';
    let restoreContext='';
    const tx=targetDb.transaction(()=>{
      restoreStage='defer-foreign-keys';
      targetDb.pragma('defer_foreign_keys = ON');
      if(targetTables.has('sync_runtime')) { restoreStage='suppress-sync-triggers'; restoreContext='sync_runtime.id=1'; targetDb.prepare('UPDATE sync_runtime SET suppressTriggers=1 WHERE id=1').run(); }
      if(targetTables.has('sync_changes')){
        if(targetTables.has('sync_queue')) targetDb.prepare('DELETE FROM sync_queue WHERE changeId IN (SELECT changeId FROM sync_changes WHERE firmId=?)').run(targetFirmId);
        targetDb.prepare('DELETE FROM sync_changes WHERE firmId=?').run(targetFirmId);
      }
      for(const table of ['sync_conflicts','sync_tombstones','sync_files']) if(targetTables.has(table)) { restoreStage='clear-firm-sync-state'; restoreContext=`table=${table}, firmId=${targetFirmId}`; targetDb.prepare(`DELETE FROM \`${table}\` WHERE firmId=?`).run(targetFirmId); }
      // Remove legacy child rows that have no firmId and no declared FK.
      // They must be cleared by selected-company parent IDs before those
      // parents are replaced, otherwise old transaction/stock sidecars remain
      // and can duplicate or contradict restored totals.
      for(const table of targetTables){
        if(targetCols.get(table)?.has('firmId')) continue;
        const clauses:string[]=[];
        for(const [childColumn,parent] of Object.entries(BACKUP_IMPLICIT_RELATIONS)){
          if(!targetCols.get(table)?.has(childColumn)||!targetTables.has(parent)) continue;
          const parentCols=targetCols.get(parent)||new Set<string>();
          if(parent==='firms') clauses.push(`\`${childColumn}\` IN (SELECT id FROM firms WHERE id=?)`);
          else if(parentCols.has('firmId')) clauses.push(`\`${childColumn}\` IN (SELECT id FROM \`${parent.replace(/`/g,'``')}\` WHERE firmId=?)`);
        }
        if(clauses.length){
          const sql=`DELETE FROM \`${table.replace(/`/g,'``')}\` WHERE ${clauses.join(' OR ')}`;
          restoreStage='clear-legacy-firm-child-rows'; restoreContext=`table=${table}, firmId=${targetFirmId}`;
          targetDb.prepare(sql).run(...Array(clauses.length).fill(targetFirmId));
        }
      }
      // Remove every existing tenant-scoped row for this Firm ID, including
      // newer tables absent from an older backup. FK cascades remove declared
      // dependent rows; the explicit pass above handles legacy undeclared links.
      for(const table of targetFirmTables){
        restoreStage='delete-existing-firm-rows'; restoreContext=`table=${table}, firmId=${targetFirmId}`;
        targetDb.prepare(`DELETE FROM \`${table.replace(/`/g,'``')}\` WHERE firmId=?`).run(targetFirmId);
      }
      if(targetTables.has('firms')) { restoreStage='delete-target-firm'; restoreContext=`firms.id=${targetFirmId}`; targetDb.prepare('DELETE FROM firms WHERE id=?').run(targetFirmId); }
      // Users are global identities and can be shared by multiple firms. Map
      // source user IDs to existing local users by email so recovery-workspace
      // users created on a fresh PC are not duplicated or orphaned.
      const userIdMap=new Map<string,string>();
      for(const table of order){
        if(!targetTables.has(table)) continue;
        restoreStage='prepare-import-table'; restoreContext=`table=${table}`;
        const rows=getRows(table); expectedRowCounts.set(table,rows.length); if(!rows.length) continue;
        const destCols=targetCols.get(table)||new Set<string>();
        const names=Object.keys(rows[0]).filter(name=>destCols.has(name));
        if(!names.length) continue;
        const sql=`INSERT ${table==='users'?'OR IGNORE':''} INTO \`${table.replace(/`/g,'``')}\` (${names.map(n=>`\`${n.replace(/`/g,'``')}\``).join(',')}) VALUES (${names.map(()=>'?').join(',')})`;
        const stmt=targetDb.prepare(sql);
        for(const originalRow of rows){
          const row={...originalRow};
          if(table==='firms') row.id=targetFirmId;
          if(table==='users'){
            let existing=targetDb.prepare('SELECT id,email FROM users WHERE id=? LIMIT 1').get(String(row.id||'')) as any;
            if(existing && row.email && String(existing.email||'').toLowerCase()!==String(row.email).toLowerCase()) existing=null;
            if(!existing && row.email) existing=targetDb.prepare('SELECT id,email FROM users WHERE lower(email)=lower(?) LIMIT 1').get(String(row.email)) as any;
            if(existing?.id){userIdMap.set(String(row.id),String(existing.id));continue;}
            const userInsert=stmt.run(...names.map(name=>row[name]));
            if(Number(userInsert.changes||0)>0) importedRowCounts.set(table,(importedRowCounts.get(table)||0)+Number(userInsert.changes||0));
            const inserted=targetDb.prepare('SELECT id FROM users WHERE id=? LIMIT 1').get(String(row.id||'')) as any;
            const byEmail=!inserted&&row.email?targetDb.prepare('SELECT id FROM users WHERE lower(email)=lower(?) LIMIT 1').get(String(row.email)) as any:null;
            const actual=inserted||byEmail;
            if(!actual?.id) throw new Error('A company user could not be restored safely.');
            userIdMap.set(String(row.id),String(actual.id));
            continue;
          }
          // Repoint tenant columns and declared foreign keys to the destination
          // firm and to the freshly allocated IDs of imported parent rows.
          if(Object.prototype.hasOwnProperty.call(row,'firmId')) row.firmId=targetFirmId;
          for(const fk of relationshipFks(table)){
            const parent=String(fk.table); const from=String(fk.from);
            if(!Object.prototype.hasOwnProperty.call(row,from)) continue;
            const rawValue=row[from];
            // SQLite treats '' as a real FK value, not as an absent relation.
            // Normalize only optional destination FK columns to NULL; required
            // references remain strict and are never bypassed.
            if(typeof rawValue==='string' && rawValue.trim()===''){
              const columnInfo=targetColumnInfo.get(table)?.get(from);
              if(columnInfo && Number(columnInfo.notnull)!==1 && Number(columnInfo.pk)===0){ row[from]=null; continue; }
            }
            const oldId=String(rawValue??'');
            if(!oldId) continue;
            if(parent==='firms' && oldId===sourceFirmId){ row[from]=targetFirmId; continue; }
            if(parent==='users' && userIdMap.has(oldId)){ row[from]=userIdMap.get(oldId); continue; }
            const parentMap=rowIdMaps.get(parent); if(parentMap?.has(oldId)) row[from]=parentMap.get(oldId);
          }
          // Remap known legacy links that do not declare SQLite FOREIGN KEYs.
          for(const [column,parent] of Object.entries(BACKUP_IMPLICIT_RELATIONS)){
            if(!Object.prototype.hasOwnProperty.call(row,column)) continue;
            const oldId=String(row[column]??'');
            const parentMap=rowIdMaps.get(parent);
            if(oldId && parentMap?.has(oldId)) row[column]=parentMap.get(oldId);
            else if(oldId && parent==='firms' && oldId===sourceFirmId) row[column]=targetFirmId;
          }
          // Several legacy business tables store unit references without declared
          // SQLite FOREIGN KEY constraints. Their Unit master rows are still
          // tenant-scoped and receive fresh IDs during restore, so explicitly
          // remap every known unit reference or restored items lose Unit 1/2
          // (and price-unit) links even though the units themselves were copied.
          const unitIdMap=rowIdMaps.get('units');
          if(unitIdMap){
            for(const unitColumn of ['unitId','secondaryUnitId','priceUnitId','defaultUnitId']){
              if(Object.prototype.hasOwnProperty.call(row,unitColumn)){
                const oldUnitId=String(row[unitColumn]??'');
                if(oldUnitId && unitIdMap.has(oldUnitId)) row[unitColumn]=unitIdMap.get(oldUnitId);
              }
            }
          }
          const pk=(source.prepare(`PRAGMA table_info(\`${table.replace(/`/g,'``')}\`)`).all() as any[]).filter(c=>Number(c.pk)>0);
          if(pk.length===1 && rowIdMaps.get(table)?.has(String(row[pk[0].name]??''))) row[pk[0].name]=rowIdMaps.get(table)!.get(String(row[pk[0].name]));
          let insertResult:any;
          const keyColumns=pk.map((column:any)=>String(column.name));
          const keyLabel=keyColumns.length ? keyColumns.map((column:string)=>`${column}=${String(row[column]??'NULL')}`).join(', ') : 'primary key unavailable';
          restoreStage='insert-backup-row'; restoreContext=`table=${table}, ${keyLabel}`;
          try {
            insertResult=stmt.run(...names.map(name=>row[name]));
          } catch (error:any) {
            const message=String(error?.message||'');
            if (/FOREIGN KEY constraint failed|SQLITE_CONSTRAINT_FOREIGNKEY/i.test(message)) {
              throw new Error(`Cloud backup restore stopped at table ${table} (${keyLabel}): a referenced parent row is missing or its ID could not be mapped. No restore changes were committed. Original SQLite error: ${message}`);
            }
            throw error;
          }
          if(Number(insertResult.changes||0)!==1) throw new Error(`Backup restore row verification failed in table ${table}.`);
          importedRowCounts.set(table,(importedRowCounts.get(table)||0)+1);
        }
        if(table!=='users' && (importedRowCounts.get(table)||0)!==rows.length) throw new Error(`Backup restore count mismatch in table ${table}: expected ${rows.length}, restored ${importedRowCounts.get(table)||0}.`);
      }
      // High-value business invariants are compared before the transaction can
      // commit. This catches missing item masters, invoice rows, stock balances,
      // or altered transaction totals even when SQLite itself is structurally OK.
      const compareAggregate=(table:string,sourceSql:string,targetSql:string,paramsSource:any[]=[],paramsTarget:any[]=[])=>{
        if(!sourceTables.includes(table)||!targetTables.has(table)) return;
        const expected=source.prepare(sourceSql).get(...paramsSource) as any;
        const actual=targetDb.prepare(targetSql).get(...paramsTarget) as any;
        for(const key of Object.keys(expected||{})){
          const a=Number(expected[key]||0), b=Number(actual?.[key]||0);
          if(Number.isFinite(a)&&Number.isFinite(b)){ if(Math.abs(a-b)>Math.max(0.000001,Math.abs(a)*1e-9)) throw new Error(`Backup restore data mismatch in ${table}.${key}: backup ${a}, restored ${b}.`); }
          else if(String(expected[key]??'')!==String(actual?.[key]??'')) throw new Error(`Backup restore data mismatch in ${table}.${key}.`);
        }
      };
      compareAggregate('items','SELECT COUNT(*) AS rowCount,COALESCE(SUM(openingStock),0) AS openingStock,COALESCE(SUM(currentStock),0) AS currentStock FROM items WHERE firmId=?','SELECT COUNT(*) AS rowCount,COALESCE(SUM(openingStock),0) AS openingStock,COALESCE(SUM(currentStock),0) AS currentStock FROM items WHERE firmId=?',[sourceFirmId],[targetFirmId]);
      compareAggregate('documents','SELECT COUNT(*) AS rowCount,COALESCE(SUM(total),0) AS total,COALESCE(SUM(paidAmount),0) AS paidAmount,COALESCE(SUM(balanceAmount),0) AS balanceAmount FROM documents WHERE firmId=?','SELECT COUNT(*) AS rowCount,COALESCE(SUM(total),0) AS total,COALESCE(SUM(paidAmount),0) AS paidAmount,COALESCE(SUM(balanceAmount),0) AS balanceAmount FROM documents WHERE firmId=?',[sourceFirmId],[targetFirmId]);
      compareAggregate('document_items','SELECT COUNT(*) AS rowCount,COALESCE(SUM(quantity),0) AS quantity,COALESCE(SUM(amount),0) AS amount FROM document_items WHERE firmId=?','SELECT COUNT(*) AS rowCount,COALESCE(SUM(quantity),0) AS quantity,COALESCE(SUM(amount),0) AS amount FROM document_items WHERE firmId=?',[sourceFirmId],[targetFirmId]);
      if(targetTables.has('items')){
        const missingNames=targetDb.prepare("SELECT COUNT(*) AS c FROM items WHERE firmId=? AND (name IS NULL OR trim(name)='')").get(targetFirmId) as any;
        if(Number(missingNames?.c||0)>0) throw new Error('Backup restore validation failed: one or more item names are missing.');
      }
      if(targetTables.has('documents')){
        const missingNumbers=targetDb.prepare("SELECT COUNT(*) AS c FROM documents WHERE firmId=? AND (documentNumber IS NULL OR trim(documentNumber)='')").get(targetFirmId) as any;
        if(Number(missingNumbers?.c||0)>0) throw new Error('Backup restore validation failed: one or more invoice/document numbers are missing.');
      }
      if(targetTables.has('sync_runtime')) targetDb.prepare('UPDATE sync_runtime SET suppressTriggers=0 WHERE id=1').run();
      restoreStage='foreign-key-audit'; restoreContext=`destinationFirmId=${targetFirmId}`;
      const fk=targetDb.pragma('foreign_key_check') as any[];
      if(fk.length) {
        const first=fk[0]||{};
        const table=String(first.table||'unknown');
        const parent=String(first.parent||'unknown');
        const rowid=first.rowid===null||first.rowid===undefined?'unknown':String(first.rowid);
        const fkIndex=first.fkid===null||first.fkid===undefined?'unknown':String(first.fkid);
        throw new Error(`Company restore relationship check failed: table ${table}, row ${rowid}, missing parent ${parent}, foreign-key index ${fkIndex}. Restore was rolled back; other companies and the original backup remain unchanged.`);
      }
      restoreStage='verify-restored-firm'; restoreContext=`firms.id=${targetFirmId}`;
      const verify=targetDb.prepare('SELECT id FROM firms WHERE id=?').get(targetFirmId) as any;
      if(!verify) throw new Error('Company restore verification failed.');
      const otherFirmIdsAfter=(targetDb.prepare('SELECT id FROM firms WHERE id<>? ORDER BY id').all(targetFirmId) as any[]).map((row:any)=>String(row.id));
      if(JSON.stringify(otherFirmIdsAfter)!==JSON.stringify(otherFirmIdsBefore)) throw new Error('Company restore isolation check failed: another company was changed. The restore transaction was rolled back.');
      restoreStage='transaction-commit'; restoreContext=`destinationFirmId=${targetFirmId}`;
    });
    try {
      tx();
    } catch (error:any) {
      const message=String(error?.message||error||'Unknown SQLite restore failure');
      if(/FOREIGN KEY constraint failed|SQLITE_CONSTRAINT_FOREIGNKEY/i.test(message)) {
        let violations:any[]=[];
        try { violations=targetDb.pragma('foreign_key_check') as any[]; } catch {}
        const detail=violations.slice(0,10).map((fk:any)=>`table=${String(fk.table||'unknown')}, row=${String(fk.rowid??'unknown')}, parent=${String(fk.parent||'unknown')}, fkid=${String(fk.fkid??'unknown')}`).join(' | ');
        throw new Error(`Cloud backup restore FK failure at stage ${restoreStage}; context ${restoreContext||'unavailable'}.${detail?` FK audit: ${detail}.`:''} Transaction was rolled back; other firms and the original backup are preserved. Original SQLite error: ${message}`);
      }
      throw error;
    }
    const imageAssets=restoreFirmImageAssets(source,sourceFirmId,targetFirmId);
    if(imageAssets.pathMap.size && targetTables.has('items') && targetCols.get('items')?.has('imageUrl')){
      const update=targetDb.prepare('UPDATE items SET imageUrl=? WHERE firmId=? AND imageUrl=?');
      const applyImages=targetDb.transaction(()=>{ for(const [oldUrl,newUrl] of imageAssets.pathMap) update.run(newUrl,targetFirmId,oldUrl); });
      applyImages();
    }
    return {restored:true,sourceFirmId,sourceFirmName:String(sourceFirmRows[0].name||''),targetFirmId,firmId:targetFirmId,firmName:String(targetFirm.name||''),tables:order.length,rowsRestored:[...importedRowCounts.values()].reduce((a,b)=>a+b,0),integrityVerified:true,itemsVerified:importedRowCounts.has('items'),documentsVerified:importedRowCounts.has('documents'),documentItemsVerified:importedRowCounts.has('document_items'),imagesRestored:imageAssets.restored,imageBytes:imageAssets.bytes,idsRemapped:true,otherCompaniesPreserved:true};
  } finally { source.close(); }
}
