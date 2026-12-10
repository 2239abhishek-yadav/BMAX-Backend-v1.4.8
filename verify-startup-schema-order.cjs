const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'src/server.ts'), 'utf8');
const checks = [
  ['core database initialization occurs before route schema hooks', server.indexOf('initializeDatabase();') >= 0 && server.indexOf('initializeDatabase();') < server.indexOf('ensureRoundOffColumn();')],
  ['counter-sales schema is initialized centrally', server.includes('ensureRoundOffColumn();')],
  ['stock-management schema is initialized centrally', server.includes('ensureStockManagementSchema();')],
  ['stock-transfer schema is initialized centrally', server.includes('ensureStockTransferSchema();')],
  ['job-work schema is initialized centrally', server.includes('ensureJobWorkSchema();')],
  ['CRM schema remains after core and route schema initialization', server.indexOf('ensureCrmSchema();') > server.indexOf('ensureJobWorkSchema();')],
];
for (const name of ['counter-sales','stock-management','stock-transfer','job-work']) {
  const file = fs.readFileSync(path.join(root, `src/routes/${name}.routes.ts`), 'utf8');
  checks.push([`${name} route has no module-load schema execution`, !/^\s*ensure(?:Schema|RoundOffColumn)\(\);\s*$/m.test(file)]);
}
let failed = 0;
for (const [name, ok] of checks) { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); if (!ok) failed++; }
console.log(`RENDER_STARTUP_SCHEMA_ORDER ${checks.length-failed}/${checks.length}`);
if (failed) process.exit(1);
