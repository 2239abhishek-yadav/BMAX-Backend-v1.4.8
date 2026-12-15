import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { BACKUP_IMPLICIT_RELATIONS } from './backup-relations';
import { createBackupIntegrityManifest } from './backup-integrity';

function safeFileNameStamp(){ return new Date().toISOString().replace(/[:.]/g,'-'); }

export function snapshotOpenDatabase(db:any, destinationRoot?:string){
  const dbDir=process.env.DB_PATH || path.join(process.cwd(),'data');
  const root=destinationRoot || path.join(dbDir,'backups');
  fs.mkdirSync(root,{recursive:true});
  const out=path.join(root,`bmax-pre-sync-${safeFileNameStamp()}.db`);
  const escaped=out.replace(/'/g,"''");
  db.exec(`VACUUM INTO '${escaped}'`);
  return {created:true,path:out,size:fs.statSync(out).size};
}

/** Create an isolated backup containing exactly one existing BizzPro firm.
 * The live database is never modified: filtering happens only in a VACUUM copy.
 * Global account/license tables are preserved; sync queues/history are cleared.
 */
export function snapshotFirmDatabase(db:any, firmIdRaw:string, destinationRoot?:string){
  const firmId=String(firmIdRaw||'').trim();
  if(!firmId || firmId.length>100) throw new Error('A valid company ID is required for a company backup.');
  const snapshot=snapshotOpenDatabase(db,destinationRoot);
  let copy:any=null;
  try {
    copy=new Database(snapshot.path);
    // Tenant isolation deletes rows from several related tables. SQLite enforces
    // immediate FK checks in statement order when enabled, which can reject a
    // valid child/parent pruning sequence. Disable enforcement ONLY on this
    // disposable snapshot while pruning, then remove orphaned dependent rows
    // and run a full foreign_key_check before accepting the file. The live DB
    // is never modified and the exported snapshot is rejected if any FK remains.
    copy.pragma('foreign_keys = OFF');
    const firm=copy.prepare('SELECT id,name FROM firms WHERE id=?').get(firmId) as any;
    const baselineVersion=copy.prepare("SELECT COALESCE(MAX(version),0) AS v FROM sync_changes WHERE firmId=?").get(firmId) as any;
    if(!firm) throw new Error('The selected company does not exist on this PC. Refresh the company list and try again.');
    const tables=(copy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as any[]).map(x=>String(x.name));
    const columns=new Map<string,Set<string>>();
    for(const table of tables){
      const cols=copy.prepare(`PRAGMA table_info(\`${table.replace(/`/g,'``')}\`)`).all() as any[];
      columns.set(table,new Set(cols.map(c=>String(c.name))));
    }
    const tx=copy.transaction(()=>{
      // Remove rows belonging to other firms from every tenant-scoped table.
      for(const table of tables){
        if(table==='firms') continue;
        if(columns.get(table)?.has('firmId')){
          const safe=table.replace(/`/g,'``');
          copy.prepare(`DELETE FROM \`${safe}\` WHERE firmId IS NULL OR firmId<>?`).run(firmId);
        }
      }
      // Keep only users who are members of the selected firm. User records are
      // global identities; their firm membership and roles remain firm-scoped.
      if(tables.includes('firm_users') && tables.includes('users')){
        copy.prepare('DELETE FROM users WHERE id NOT IN (SELECT userId FROM firm_users WHERE firmId=?)').run(firmId);
      }
      // Licensing is installation/account scoped, not company business data.
      for(const table of ['subscription_state','subscription_addons']) if(tables.includes(table)) copy.exec(`DELETE FROM \`${table}\``);
      // Sync metadata is device-specific, not company business data. Do not
      // transfer another PC's queue, conflicts, tombstones, or device registry.
      for(const table of ['sync_changes','sync_queue','sync_checkpoints','sync_conflicts','sync_tombstones','sync_files','sync_devices']){
        if(tables.includes(table)) copy.exec(`DELETE FROM \`${table}\``);
      }
      if(tables.includes('sync_settings')) copy.prepare('DELETE FROM sync_settings WHERE firmId<>? OR firmId IS NULL').run(firmId);
      if(tables.includes('sync_runtime')) copy.prepare('UPDATE sync_runtime SET suppressTriggers=0,currentRemoteDeviceId=NULL WHERE id=1').run();
      copy.prepare('DELETE FROM firms WHERE id<>?').run(firmId);
    });
    tx();

    // Legacy child tables without firmId and without declared SQLite foreign
    // keys must also be isolated. Their relationship map is explicit and shared
    // with restore. Prune only rows whose referenced parent ID is absent from
    // this selected-firm snapshot; never touch the live database.
    const quote=(value:string)=>'`'+value.replace(/`/g,'``')+'`';
    for(let pass=0; pass<Math.max(2,tables.length*2); pass++){
      let removed=0;
      for(const childTable of tables){
        if(!columns.get(childTable)?.has('firmId')){
          for(const [childColumn,parentTable] of Object.entries(BACKUP_IMPLICIT_RELATIONS)){
            if(!columns.get(childTable)?.has(childColumn) || !tables.includes(parentTable)) continue;
            const sql=`DELETE FROM ${quote(childTable)} WHERE ${quote(childColumn)} IS NOT NULL AND ${quote(childColumn)} NOT IN (SELECT id FROM ${quote(parentTable)})`;
            const result=copy.prepare(sql).run();
            removed+=Number(result.changes||0);
          }
        }
        const fks=copy.prepare(`PRAGMA foreign_key_list(${quote(childTable)})`).all() as any[];
        const groups=new Map<number,any[]>();
        for(const fk of fks){ const list=groups.get(Number(fk.id))||[]; list.push(fk); groups.set(Number(fk.id),list); }
        for(const group of groups.values()){
          const parent=String(group[0].table||'');
          if(!parent || !tables.includes(parent)) continue;
          const parentInfo=copy.prepare(`PRAGMA table_info(${quote(parent)})`).all() as any[];
          const primaryKeys=parentInfo.filter(col=>Number(col.pk)>0).sort((a,b)=>Number(a.pk)-Number(b.pk));
          const pairs=group.map(fk=>({child:String(fk.from||''),parent:String(fk.to||'') || String(primaryKeys[Number(fk.seq)||0]?.name||'')}));
          if(pairs.some(pair=>!pair.child || !pair.parent)) continue;
          const allPresent=pairs.map(pair=>`${quote(pair.child)} IS NOT NULL`).join(' AND ');
          const match=pairs.map(pair=>`p.${quote(pair.parent)} = c.${quote(pair.child)}`).join(' AND ');
          const sql=`DELETE FROM ${quote(childTable)} AS c WHERE ${allPresent} AND NOT EXISTS (SELECT 1 FROM ${quote(parent)} AS p WHERE ${match})`;
          const result=copy.prepare(sql).run(); removed+=Number(result.changes||0);
        }
      }
      if(!removed) break;
    }
    copy.pragma('foreign_keys = ON');
    const firmsLeft=copy.prepare('SELECT id,name FROM firms').all() as any[];
    if(firmsLeft.length!==1 || String(firmsLeft[0].id)!==firmId) throw new Error('Company backup isolation check failed.');
    const integrity=copy.pragma('integrity_check') as any[];
    if(!integrity.length || String(integrity[0].integrity_check).toLowerCase()!=='ok') throw new Error('Company backup integrity check failed.');
    const fk=copy.pragma('foreign_key_check') as any[];
    if(fk.length){ const first=fk[0]; throw new Error(`Company backup relationship check failed in table ${String(first.table||'unknown')} (row ${String(first.rowid??'unknown')}, parent ${String(first.parent||'unknown')}). Backup was not uploaded.`); }
    // Compact the filtered snapshot BEFORE hashing it. The previous sequence
    // hashed every row, re-read every row to verify those hashes, and then ran
    // another full VACUUM. That repeated full-database work and added minutes
    // on large company files. The manifest is now generated once from the final
    // compacted snapshot; its persisted row count is checked without rescanning
    // every business table. Restore still performs the full SHA-256 verification.
    copy.pragma('wal_checkpoint(TRUNCATE)');
    copy.exec('VACUUM');
    const manifestSummary=createBackupIntegrityManifest(copy);
    const manifestRows=Number(copy.prepare('SELECT COUNT(*) AS count FROM bmax_backup_integrity_v1').get()?.count||0);
    if(!manifestSummary.tableCount || manifestRows!==manifestSummary.tableCount) {
      throw new Error('Company backup SHA-256 manifest could not be sealed.');
    }
    copy.close(); copy=null;
    return {created:true,verified:true,path:snapshot.path,size:fs.statSync(snapshot.path).size,firmId,firmName:String(firm.name),baselineVersion:Number(baselineVersion?.v||0)};
  } catch(error){
    if(copy) try{copy.close()}catch{}
    try{fs.rmSync(snapshot.path,{force:true})}catch{}
    throw error;
  }
}
