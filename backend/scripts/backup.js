#!/usr/bin/env node
/**
 * ERP Backup Script
 * Creates timestamped backups of index.html in /backups folder.
 * Run manually:  node backup.js
 * Or schedule:   node backup.js --auto   (keeps last 20 backups)
 */

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', '..', 'frontend', 'legacy', 'index.html');
const BACKUP_DIR = path.join(__dirname, '..', '..', 'backups');
const MAX_BACKUPS = 20;

function timestamp() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function backup() {
  if (!fs.existsSync(SRC)) {
    console.error('ERROR: index.html not found at', SRC);
    process.exit(1);
  }

  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }

  const dest = path.join(BACKUP_DIR, `index_${timestamp()}.html`);
  fs.copyFileSync(SRC, dest);

  const size = fs.statSync(dest).size;
  const lines = fs.readFileSync(dest, 'utf8').split('\n').length;
  console.log(`Backup created: ${path.basename(dest)} (${lines} lines, ${(size/1024).toFixed(1)} KB)`);

  // Prune old backups if over limit
  const all = fs.readdirSync(BACKUP_DIR)
    .filter(f => f.startsWith('index_') && f.endsWith('.html'))
    .sort();

  if (all.length > MAX_BACKUPS) {
    const toDelete = all.slice(0, all.length - MAX_BACKUPS);
    toDelete.forEach(f => {
      fs.unlinkSync(path.join(BACKUP_DIR, f));
      console.log(`Pruned old backup: ${f}`);
    });
  }

  console.log(`Total backups: ${Math.min(all.length, MAX_BACKUPS)}`);
  return dest;
}

// List existing backups
function list() {
  if (!fs.existsSync(BACKUP_DIR)) { console.log('No backups yet.'); return; }
  const all = fs.readdirSync(BACKUP_DIR)
    .filter(f => f.startsWith('index_') && f.endsWith('.html'))
    .sort().reverse();
  if (!all.length) { console.log('No backups yet.'); return; }
  console.log('Existing backups (newest first):');
  all.forEach((f, i) => {
    const stat = fs.statSync(path.join(BACKUP_DIR, f));
    console.log(`  ${i+1}. ${f}  (${(stat.size/1024).toFixed(1)} KB)`);
  });
}

// Restore a backup by name or number
function restore(nameOrNum) {
  if (!fs.existsSync(BACKUP_DIR)) { console.error('No backups directory.'); process.exit(1); }
  const all = fs.readdirSync(BACKUP_DIR)
    .filter(f => f.startsWith('index_') && f.endsWith('.html'))
    .sort().reverse();

  let target;
  if (/^\d+$/.test(nameOrNum)) {
    target = all[parseInt(nameOrNum) - 1];
  } else {
    target = all.find(f => f.includes(nameOrNum));
  }

  if (!target) { console.error('Backup not found:', nameOrNum); process.exit(1); }

  // Backup current before restoring
  console.log('Backing up current file before restore...');
  backup();

  fs.copyFileSync(path.join(BACKUP_DIR, target), SRC);
  const lines = fs.readFileSync(SRC, 'utf8').split('\n').length;
  console.log(`Restored: ${target} -> index.html (${lines} lines)`);
}

const cmd = process.argv[2];
if (cmd === 'list') {
  list();
} else if (cmd === 'restore') {
  const which = process.argv[3];
  if (!which) { console.error('Usage: node backup.js restore <number|name>'); process.exit(1); }
  restore(which);
} else {
  // Default: create backup
  backup();
}
