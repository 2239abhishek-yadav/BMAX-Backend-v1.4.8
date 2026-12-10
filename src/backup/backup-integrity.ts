import crypto from 'crypto';

const quote = (value: string) => `\`${String(value).replace(/`/g, '``')}\``;
const MANIFEST = 'bmax_backup_integrity_v1';

function tableNames(db: any): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as any[])
    .map(row => String(row.name)).filter(name => name !== MANIFEST);
}

function fingerprintTable(db: any, table: string) {
  const info = db.prepare(`PRAGMA table_info(${quote(table)})`).all() as any[];
  const columns = info.map(column => String(column.name));
  const primary = info.filter(column => Number(column.pk) > 0).sort((a,b) => Number(a.pk)-Number(b.pk)).map(column => String(column.name));
  const order = primary.length ? primary : ['rowid'];
  const hash = crypto.createHash('sha256');
  let rowCount = 0;
  const statement = db.prepare(`SELECT * FROM ${quote(table)} ORDER BY ${order.map(quote).join(',')}`);
  for (const row of statement.iterate()) {
    const stable: Record<string, unknown> = {};
    for (const column of columns) stable[column] = row[column];
    hash.update(JSON.stringify(stable));
    hash.update('\n');
    rowCount++;
  }
  return { tableName: table, rowCount, sha256: hash.digest('hex') };
}

export function createBackupIntegrityManifest(db: any) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${quote(MANIFEST)} (tableName TEXT PRIMARY KEY, rowCount INTEGER NOT NULL, sha256 TEXT NOT NULL, createdAt TEXT NOT NULL)`);
  db.exec(`DELETE FROM ${quote(MANIFEST)}`);
  const insert = db.prepare(`INSERT INTO ${quote(MANIFEST)} (tableName,rowCount,sha256,createdAt) VALUES (?,?,?,?)`);
  const now = new Date().toISOString();
  const records = tableNames(db).map(table => fingerprintTable(db, table));
  const tx = db.transaction(() => { for (const item of records) insert.run(item.tableName,item.rowCount,item.sha256,now); });
  tx();
  return { tableCount: records.length, rowCount: records.reduce((sum,item)=>sum+item.rowCount,0) };
}

export function verifyBackupIntegrityManifest(db: any) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(MANIFEST);
  if (!exists) return { present: false, verified: false, legacy: true, tableCount: 0, rowCount: 0 };
  const records = db.prepare(`SELECT tableName,rowCount,sha256 FROM ${quote(MANIFEST)} ORDER BY tableName`).all() as any[];
  const actualTables = tableNames(db);
  if (!records.length || records.length !== actualTables.length) throw new Error('Backup self-verification failed: the table manifest is incomplete.');
  let totalRows = 0;
  for (const record of records) {
    const table = String(record.tableName);
    if (!actualTables.includes(table)) throw new Error(`Backup self-verification failed: table ${table} is missing.`);
    const actual = fingerprintTable(db, table);
    if (actual.rowCount !== Number(record.rowCount) || actual.sha256 !== String(record.sha256)) {
      throw new Error(`Backup self-verification failed: data mismatch in table ${table}.`);
    }
    totalRows += actual.rowCount;
  }
  return { present: true, verified: true, legacy: false, tableCount: records.length, rowCount: totalRows };
}
