const fs=require('fs');
let s=fs.readFileSync('seed.js','utf8');
s=s.replace("INSERT INTO users (name,email,password_hash,role)","INSERT OR IGNORE INTO users (name,email,password_hash,role)");
s=s.replace("uids[u.email] = r.lastInsertRowid;","uids[u.email] = db.prepare('SELECT id FROM users WHERE email=?').get(u.email).id;");
fs.writeFileSync('seed.js',s);
console.log('seed.js patched');
