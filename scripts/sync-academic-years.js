import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { tursoPipeline } from '../server/turso.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

export function isLateralEntryRoll(roll) {
  const rn = String(roll || '').trim().toUpperCase();
  if (!rn) return false;
  // 1. 11-char format like 269XA054501 (45XX after branch code)
  if (/45\d{2}$/.test(rn)) return true;
  // 2. 10-char GPREC format like 269X105502 / 259XA04501 (last 3 digits 500–599)
  if (/^\d{2}9X[0-9A-Z]{3}5\d{2}$/.test(rn)) return true;
  // 3. Traditional JNTUA Lateral Entry code YY9X5A...
  if (/^\d{2}9X5A/.test(rn)) return true;
  return false;
}

export function computeExpectedYear(roll, currentYear = '1') {
  const rn = String(roll || '').trim().toUpperCase();
  const le = isLateralEntryRoll(rn);
  if (rn.startsWith('269X')) return le ? '2' : '1';
  if (rn.startsWith('259X')) return le ? '3' : '2';
  if (rn.startsWith('249X')) return le ? '4' : '3';
  if (rn.startsWith('239X')) return le ? 'Alumni' : '4';
  const yrStr = String(currentYear || '1').trim();
  if (le && (yrStr === '1' || yrStr.toLowerCase().startsWith('1'))) {
    return '2';
  }
  return yrStr || '1';
}

function parseCsvRow(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

function summarize(rows) {
  const totalByYear = {};
  const leByYear = {};
  for (const r of rows) {
    const y = String(r.year || '');
    totalByYear[y] = (totalByYear[y] || 0) + 1;
    if (isLateralEntryRoll(r.roll_number)) {
      leByYear[y] = (leByYear[y] || 0) + 1;
    }
  }
  return { totalByYear, leByYear };
}

async function runBatchedTursoUpdates(stmts) {
  const CHUNK = 80;
  for (let i = 0; i < stmts.length; i += CHUNK) {
    await tursoPipeline(stmts.slice(i, i + CHUNK));
  }
}

async function main() {
  // 1. Update Local SQLite (database/gnbvg.db)
  const dbPath = path.join(projectRoot, 'database', 'gnbvg.db');
  const db = new DatabaseSync(dbPath);
  const localUsers = db.prepare("SELECT id, roll_number, year FROM users WHERE role = 'student'").all();
  console.log('[LOCAL BEFORE]', summarize(localUsers));

  const localUserUpdates = [];
  for (const u of localUsers) {
    const exp = computeExpectedYear(u.roll_number, u.year);
    if (String(u.year || '') !== exp) {
      localUserUpdates.push({ id: u.id, roll: u.roll_number, from: u.year, to: exp });
    }
  }

  db.exec('BEGIN TRANSACTION;');
  const updUser = db.prepare('UPDATE users SET year = ? WHERE id = ?');
  for (const u of localUserUpdates) {
    updUser.run(u.to, u.id);
  }
  const localAtt = db.prepare('SELECT id, roll_number, year FROM attendance').all();
  const updAtt = db.prepare('UPDATE attendance SET year = ? WHERE id = ?');
  let localAttUpdated = 0;
  for (const a of localAtt) {
    const exp = computeExpectedYear(a.roll_number, a.year);
    if (String(a.year || '') !== exp) {
      updAtt.run(exp, a.id);
      localAttUpdated++;
    }
  }
  const localOps = db.prepare('SELECT id, roll_number, year FROM outpasses').all();
  const updOp = db.prepare('UPDATE outpasses SET year = ? WHERE id = ?');
  let localOpsUpdated = 0;
  for (const o of localOps) {
    const exp = computeExpectedYear(o.roll_number, o.year);
    if (String(o.year || '') !== exp) {
      updOp.run(exp, o.id);
      localOpsUpdated++;
    }
  }
  db.exec('COMMIT;');

  const localAfter = db.prepare("SELECT id, roll_number, year FROM users WHERE role = 'student'").all();
  console.log(`[LOCAL UPDATED] users=${localUserUpdates.length}, attendance=${localAttUpdated}, outpasses=${localOpsUpdated}`);
  console.log('[LOCAL AFTER]', summarize(localAfter));

  // 2. Update server/data/students_roster.json
  const jsonPath = path.join(projectRoot, 'server', 'data', 'students_roster.json');
  if (fs.existsSync(jsonPath)) {
    const roster = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    let jsonUpdated = 0;
    for (const s of roster) {
      const exp = computeExpectedYear(s.roll_number, s.year);
      if (String(s.year || '') !== exp) {
        s.year = exp;
        jsonUpdated++;
      }
    }
    fs.writeFileSync(jsonPath, JSON.stringify(roster, null, 2), 'utf-8');
    console.log(`[ROSTER JSON] Updated ${jsonUpdated} rows in students_roster.json`);
  }

  // 3. Update server/data/students_roster.csv
  const csvPath = path.join(projectRoot, 'server', 'data', 'students_roster.csv');
  if (fs.existsSync(csvPath)) {
    const raw = fs.readFileSync(csvPath, 'utf-8');
    const lines = raw.split(/\r?\n/);
    let csvUpdated = 0;
    const outLines = lines.map((line, idx) => {
      if (idx === 0 || !line.trim()) return line;
      const fields = parseCsvRow(line);
      if (fields.length >= 3) {
        const exp = computeExpectedYear(fields[0], fields[2]);
        if (fields[2] !== exp) {
          fields[2] = exp;
          csvUpdated++;
        }
        return fields.map((f) => `"${String(f).replace(/"/g, '""')}"`).join(',');
      }
      return line;
    });
    fs.writeFileSync(csvPath, outLines.join('\n'), 'utf-8');
    console.log(`[ROSTER CSV] Updated ${csvUpdated} rows in students_roster.csv`);
  }

  // 4. Update Turso Cloud (users, attendance, outpasses)
  const cloudRes = await tursoPipeline([
    { sql: "SELECT id, roll_number, year FROM users WHERE role = 'student'" },
    { sql: 'SELECT id, roll_number, year FROM attendance' },
    { sql: 'SELECT id, roll_number, year FROM outpasses' },
  ]);
  const mapRows = (resItem) => {
    const r = resItem?.response?.result;
    if (!r) return [];
    const cols = r.cols.map((c) => c.name);
    return r.rows.map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i]?.value ?? null])));
  };
  const cloudUsers = mapRows(cloudRes[0]);
  const cloudAtt = mapRows(cloudRes[1]);
  const cloudOps = mapRows(cloudRes[2]);
  console.log('\n[CLOUD BEFORE]', summarize(cloudUsers));

  const cloudStmts = [];
  let cloudUserUpdates = 0;
  let cloudAttUpdates = 0;
  let cloudOpUpdates = 0;

  for (const u of cloudUsers) {
    const exp = computeExpectedYear(u.roll_number, u.year);
    if (String(u.year || '') !== exp) {
      cloudStmts.push({ sql: 'UPDATE users SET year = ? WHERE id = ?', args: [exp, u.id] });
      cloudUserUpdates++;
    }
  }
  for (const a of cloudAtt) {
    const exp = computeExpectedYear(a.roll_number, a.year);
    if (String(a.year || '') !== exp) {
      cloudStmts.push({ sql: 'UPDATE attendance SET year = ? WHERE id = ?', args: [exp, a.id] });
      cloudAttUpdates++;
    }
  }
  for (const o of cloudOps) {
    const exp = computeExpectedYear(o.roll_number, o.year);
    if (String(o.year || '') !== exp) {
      cloudStmts.push({ sql: 'UPDATE outpasses SET year = ? WHERE id = ?', args: [exp, o.id] });
      cloudOpUpdates++;
    }
  }

  if (cloudStmts.length > 0) {
    await runBatchedTursoUpdates(cloudStmts);
  }
  console.log(`[CLOUD UPDATED] users=${cloudUserUpdates}, attendance=${cloudAttUpdates}, outpasses=${cloudOpUpdates}`);

  const cloudVerifyRes = await tursoPipeline([{ sql: "SELECT id, roll_number, year FROM users WHERE role = 'student'" }]);
  const cloudAfter = mapRows(cloudVerifyRes[0]);
  console.log('[CLOUD AFTER]', summarize(cloudAfter));
}

if (process.argv[1] && process.argv[1].endsWith('sync-academic-years.js')) {
  main().catch((err) => {
    console.error('[SYNC ACADEMIC YEARS ERROR]', err);
    process.exit(1);
  });
}
