const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '../../..');
const phpFiles = ['php-server/bmax-account-api.php', 'HOSTINGER_UPLOAD/bmax-account-api.php'];
const checks = [];
for (const rel of phpFiles) {
  const source = fs.readFileSync(path.join(root, rel), 'utf8');
  const validators = source.match(/\/\^\(\?:BMAX-\)\?\[a-z0-9-\]\{20,64\}\$\/i/g) || [];
  checks.push([`${rel} accepts prefixed and legacy bare UUID-style device IDs in all three actions`, validators.length === 3]);
  checks.push([`${rel} no longer requires BMAX- prefix for cloud sync`, !source.includes("/^BMAX-[a-f0-9-]{20,}$/i")]);
}
const frontend = fs.readFileSync(path.join(root, 'frontend/src/components/refactored/app/Shell.tsx'), 'utf8');
checks.push(['frontend bare UUID device identity format is supported by central PHP validator', /deviceIdentity = typeof crypto[\s\S]{0,220}crypto\.randomUUID\(\)/.test(frontend)]);
let failed = 0;
for (const [name, pass] of checks) { console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`); if (!pass) failed++; }
console.log(`CENTRAL_DEVICE_IDENTITY_COMPATIBILITY ${checks.length - failed}/${checks.length}`);
if (failed) process.exit(1);
