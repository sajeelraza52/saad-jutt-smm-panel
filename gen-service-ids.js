// gen-service-ids.js — lib/serviceIds.js banata hai (fsId -> panel serviceId).
// SERVICES index.html mein hain; server (rateCheck) ko provider service id
// se panel service id chahiye. Jab bhi SERVICES badle, dobara chalao:
//   node gen-service-ids.js
const fs = require('fs');
const html = fs.readFileSync('index.html', 'utf8');
const m = html.match(/const SERVICES = (\[[\s\S]*?\n\]);/);
if (!m) { console.error('SERVICES array nahi mila'); process.exit(1); }
const SERVICES = eval(m[1]); // apni file ka data literal hai
const map = {};
for (const s of SERVICES) {
  if (s.fsId) map[String(s.fsId)] = s.id;
}
const out = '// lib/serviceIds.js — GENERATED (gen-service-ids.js se).\n// Provider service id (fsId) -> panel service id. Haath se mat badlo.\nmodule.exports = ' + JSON.stringify(map, null, 0) + ';\n';
fs.writeFileSync('lib/serviceIds.js', out);
console.log('serviceIds.js likha — ' + Object.keys(map).length + ' entries');
