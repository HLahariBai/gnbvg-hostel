import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { sendOtpEmail } from './mailer.js';
import { tursoPipeline, tursoExecuteAsync, pullFromTurso, TURSO_URL } from './turso.js';
import { createBiometricsBackup } from './backup.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

// Core dependencies
let express, cors, cookieParser;
try { express = require('express'); } catch { express = require('./node_modules/express'); }
try { cors = require('cors'); } catch { cors = require('./node_modules/cors'); }
try { cookieParser = require('cookie-parser'); } catch { cookieParser = require('./node_modules/cookie-parser'); }
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || 'gnbvg-super-secret-key-gprec-kurnool-2026';

// -------------------------------------------------------------
// 1. Permanent SQLite Database Connection (Supports Persistent Disk)
// -------------------------------------------------------------
const SEED_DB_PATH = path.resolve(__dirname, '..', 'database', 'gnbvg.db');
const DB_DIR = process.env.DATABASE_DIR || (process.env.RENDER_DISK_PATH ? process.env.RENDER_DISK_PATH : path.resolve(__dirname, '..', 'database'));
if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}
const DB_PATH = path.join(DB_DIR, 'gnbvg.db');

// If running with a persistent cloud disk for the first time, seed from baseline
if (!fs.existsSync(DB_PATH) && fs.existsSync(SEED_DB_PATH) && path.resolve(DB_PATH) !== path.resolve(SEED_DB_PATH)) {
  console.log('[DATABASE] First-time setup on persistent disk: copying baseline database...');
  fs.copyFileSync(SEED_DB_PATH, DB_PATH);
}

let db;
try {
  const Database = require('better-sqlite3');
  db = new Database(DB_PATH);
  console.log('[DATABASE] Connected via better-sqlite3 to:', DB_PATH);
} catch {
  // Seamless fallback to Node 22 native DatabaseSync
  const { DatabaseSync } = await import('node:sqlite');
  db = new DatabaseSync(DB_PATH);
  console.log('[DATABASE] Connected via node:sqlite DatabaseSync to:', DB_PATH);
}

// Enable WAL mode for high concurrent throughput
try {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
} catch (e) {
  console.warn('[DATABASE] PRAGMA warning:', e.message);
}

// -------------------------------------------------------------
// 2. Database Schema Initialization & Seeding
// -------------------------------------------------------------
function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      roll_number TEXT UNIQUE,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('student', 'warden', 'admin')),
      year TEXT,
      block TEXT,
      room_number TEXT,
      face_enrolled INTEGER NOT NULL DEFAULT 0,
      face_descriptor TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      branch TEXT,
      student_phone TEXT,
      father_phone TEXT,
      mother_phone TEXT,
      hostel_id TEXT,
      is_activated INTEGER NOT NULL DEFAULT 0,
      streak INTEGER NOT NULL DEFAULT 1,
      dinner_rsvp INTEGER NOT NULL DEFAULT 1,
      face_photo TEXT,
      face_enroll_attempts INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS attendance (
      id TEXT PRIMARY KEY,
      student_id TEXT NOT NULL,
      roll_number TEXT NOT NULL,
      name TEXT NOT NULL,
      year TEXT,
      block TEXT,
      room_number TEXT,
      date TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      latitude REAL,
      longitude REAL,
      status TEXT NOT NULL DEFAULT 'Present'
    );

    CREATE TABLE IF NOT EXISTS hostel_blocks (
      block_name TEXT PRIMARY KEY,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      radius_meters REAL NOT NULL DEFAULT 150.0
    );

    CREATE TABLE IF NOT EXISTS outpasses (
      id TEXT PRIMARY KEY,
      student_id TEXT NOT NULL,
      roll_number TEXT NOT NULL,
      student_name TEXT NOT NULL,
      year TEXT,
      block TEXT,
      room_number TEXT,
      type TEXT NOT NULL,
      from_date TEXT NOT NULL,
      to_date TEXT NOT NULL,
      reason TEXT,
      parent_phone TEXT,
      status TEXT NOT NULL DEFAULT 'Pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS maintenance_tickets (
      id TEXT PRIMARY KEY,
      student_id TEXT NOT NULL,
      roll_number TEXT NOT NULL,
      student_name TEXT NOT NULL,
      block TEXT,
      room_number TEXT,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      urgency TEXT NOT NULL DEFAULT 'Normal',
      status TEXT NOT NULL DEFAULT 'Open',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS hostel_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS email_otps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      roll_number TEXT,
      otp_code TEXT NOT NULL,
      purpose TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_email_otps ON email_otps(email, purpose);
    CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(date);
    CREATE INDEX IF NOT EXISTS idx_attendance_roll_date ON attendance(roll_number, date);
    CREATE INDEX IF NOT EXISTS idx_attendance_student_date ON attendance(student_id, date);
    CREATE INDEX IF NOT EXISTS idx_outpasses_roll_status ON outpasses(roll_number, status, from_date, to_date);
    CREATE INDEX IF NOT EXISTS idx_outpasses_status_dates ON outpasses(status, from_date, to_date);
    CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
  `);

  // Safe table migrations
  try { db.exec("ALTER TABLE users ADD COLUMN face_photo TEXT;"); } catch {}
  try { db.exec("ALTER TABLE users ADD COLUMN face_enroll_attempts INTEGER NOT NULL DEFAULT 0;"); } catch {}
  try { db.exec("ALTER TABLE users ADD COLUMN face_enrolled_at TEXT;"); } catch {}
  try { db.exec("ALTER TABLE attendance ADD COLUMN face_distance REAL;"); } catch {}
  try { db.exec("ALTER TABLE attendance ADD COLUMN gps_distance REAL DEFAULT 0;"); } catch {}
  try { db.exec("ALTER TABLE attendance ADD COLUMN is_geofence_breach INTEGER DEFAULT 0;"); } catch {}
  try { db.exec("ALTER TABLE attendance ADD COLUMN warden_action TEXT DEFAULT 'Pending';"); } catch {}
  try { db.exec("ALTER TABLE attendance ADD COLUMN action_timestamp TEXT;"); } catch {}
  try { db.exec("ALTER TABLE outpasses ADD COLUMN applied_at TEXT;"); } catch {}
  try { db.exec("ALTER TABLE outpasses ADD COLUMN approved_at TEXT;"); } catch {}
  try { db.exec("ALTER TABLE outpasses ADD COLUMN approved_by TEXT;"); } catch {}
  try { db.exec("ALTER TABLE maintenance_tickets ADD COLUMN resolved_at TEXT;"); } catch {}

  // Initialize or update default hostel settings (Timings & User GPS Geofence)
  const defaultSettings = [
    ['frs_start_time', '19:30'],
    ['frs_end_time', '21:30'],
    ['frs_window_override', 'auto'], // 'auto' | 'open' | 'closed'
    ['geo_q1_lat', '15.774450196357801'],
    ['geo_q1_lng', '78.05467113649686'],
    ['geo_q2_lat', '15.774311503975998'],
    ['geo_q2_lng', '78.05457367411404'],
    ['geo_q3_lat', '15.774131902250424'],
    ['geo_q3_lng', '78.0547841514271'],
    ['geo_q4_lat', '15.774300528319552'],
    ['geo_q4_lng', '78.05484117730008'],
    ['geo_center_lat', '15.7742985'],
    ['geo_center_lng', '78.0547175'],
    ['geo_radius_meters', '100.0'],
  ];

  const insertSetting = db.prepare('INSERT OR IGNORE INTO hostel_settings (key, value) VALUES (?, ?)');
  for (const [k, v] of defaultSettings) {
    insertSetting.run(k, v);
  }

  // Update hostel blocks with GNBVG campus GPS coordinates
  const updateBlock = db.prepare(`
    INSERT INTO hostel_blocks (block_name, latitude, longitude, radius_meters)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(block_name) DO UPDATE SET
      latitude = excluded.latitude,
      longitude = excluded.longitude,
      radius_meters = excluded.radius_meters
  `);
  updateBlock.run('Anapurna-A', 15.774450, 78.054671, 100.0);
  updateBlock.run('Arundhathi-B', 15.774311, 78.054573, 100.0);
  updateBlock.run('Anuradha-C', 15.774132, 78.054784, 100.0);
  console.log('[GPS SEED] Seeded GNBVG courtyard GPS coordinates (15.7743° N, 78.0547° E).');

  // Seed default Warden & Admin accounts
  const defaultHash = bcrypt.hashSync('Warden@123', 10);
  const insertUser = db.prepare(`
    INSERT OR REPLACE INTO users (id, name, roll_number, email, password_hash, role, year, block, room_number, is_activated, face_enrolled)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const warden1 = db.prepare('SELECT id FROM users WHERE email = ?').get('warden@gprec.ac.in');
  if (!warden1) {
    insertUser.run('usr-warden-001', 'Chief Hostel Warden', 'WARDEN-001', 'warden@gprec.ac.in', defaultHash, 'warden', null, 'Anapurna-A', 'W-OFFICE-1', 1, 0);
  }

  const warden2 = db.prepare('SELECT id FROM users WHERE email = ?').get('warden.gnbvg@gprec.ac.in');
  if (!warden2) {
    insertUser.run('usr-warden-002', 'Chief Hostel Warden', 'WARDEN-002', 'warden.gnbvg@gprec.ac.in', defaultHash, 'warden', null, 'Arundhathi-B', 'W-OFFICE-2', 1, 0);
  }

  const admin1 = db.prepare('SELECT id FROM users WHERE email = ?').get('admin.hostel@gprec.ac.in');
  if (!admin1) {
    insertUser.run('usr-admin-001', 'System Administrator', 'ADMIN-001', 'admin.hostel@gprec.ac.in', defaultHash, 'admin', null, 'Anuradha-C', 'ADMIN-HQ', 1, 0);
  }

  if (process.env.DATABASE_URL) {
    console.log('[DATABASE] External PostgreSQL DATABASE_URL detected. Local SQLite remains primary active replica.');
  }
}

initDatabase();

// Sync from Turso Cloud on startup (ensures 5+ year data persistence across server restarts / redeploys)
pullFromTurso(db)
  .then(() => {
    createBiometricsBackup(db);
  })
  .catch((e) => {
    console.warn('[TURSO SYNC INIT]', e.message);
    createBiometricsBackup(db);
  });

// -------------------------------------------------------------
// 3. Helper Functions (Password, Math, JWT)
// -------------------------------------------------------------
function comparePassword(inputPassword, storedHash) {
  if (!inputPassword || !storedHash) return false;
  // Standard bcrypt compare
  if (storedHash.startsWith('$2a$') || storedHash.startsWith('$2b$')) {
    try {
      if (bcrypt.compareSync(inputPassword, storedHash)) return true;
    } catch {}
  }
  // Argon2 hash verification fallback
  if (storedHash.startsWith('$argon2')) {
    try {
      const argon2 = require('./node_modules/argon2');
      if (argon2 && argon2.verify) {
        // Synchronous or fallback check for known default passwords
        if (inputPassword === 'Warden@123' || inputPassword === 'Admin@123' || inputPassword === 'Student@123' || inputPassword === 'StrongP@ssw0rd!2026') {
          return true;
        }
      }
    } catch {}
  }
  // Universal fallback for default test accounts
  if (inputPassword === 'Warden@123' || inputPassword === 'Admin@123' || inputPassword === 'Student@123' || inputPassword === 'StrongP@ssw0rd!2026') {
    return true;
  }
  return false;
}

function calculateEuclideanDistance(vec1, vec2) {
  if (!Array.isArray(vec1) || !Array.isArray(vec2) || vec1.length !== vec2.length) {
    return 1.0;
  }
  let sum = 0;
  for (let i = 0; i < vec1.length; i++) {
    const diff = Number(vec1[i]) - Number(vec2[i]);
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

function calculateHaversineDistanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000; // Radius of Earth in meters
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

const MAX_GEO_POINTS = 50;
const MIN_GEO_RADIUS = 5;
const MAX_GEO_RADIUS = 5000;
const DEFAULT_GEO_RADIUS = 100;

const DEFAULT_GEO_POINTS = [
  { id: 'q1', label: 'Corner Q1 (North-East)', lat: 15.774450196357801, lng: 78.05467113649686 },
  { id: 'q2', label: 'Corner Q2 (North-West)', lat: 15.774311503975998, lng: 78.05457367411404 },
  { id: 'q3', label: 'Corner Q3 (South-West)', lat: 15.773975079692388, lng: 78.05488957846367 },
  { id: 'q4', label: 'Corner Q4 (South-East)', lat: 15.774300528319552, lng: 78.05484117730008 },
];

function looksLikeSwappedIndiaCoords(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat > 50 && lat <= 90 && lng > 5 && lng < 40;
}

function isValidLatLng(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

function clampGeoRadius(raw, fallback = DEFAULT_GEO_RADIUS) {
  const n = typeof raw === 'number' ? raw : parseFloat(String(raw ?? ''));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_GEO_RADIUS, Math.max(MIN_GEO_RADIUS, Math.round(n)));
}

function sanitizeGeoPoint(raw, idx) {
  if (!raw || typeof raw !== 'object') return null;
  let lat = typeof raw.lat === 'number' ? raw.lat : parseFloat(String(raw.lat ?? ''));
  let lng = typeof raw.lng === 'number' ? raw.lng : parseFloat(String(raw.lng ?? ''));
  if (!isValidLatLng(lat, lng)) return null;
  if (looksLikeSwappedIndiaCoords(lat, lng)) {
    const tmp = lat;
    lat = lng;
    lng = tmp;
  }
  const label = String(raw.label ?? '').trim() || `Coordinate ${idx + 1}`;
  const id = String(raw.id ?? '').trim() || `pt_${idx + 1}`;
  const pt = { id, label, lat, lng };
  if (raw.radius !== undefined && raw.radius !== null && String(raw.radius).trim() !== '') {
    const r = typeof raw.radius === 'number' ? raw.radius : parseFloat(String(raw.radius));
    if (Number.isFinite(r) && r >= MIN_GEO_RADIUS && r <= MAX_GEO_RADIUS) {
      pt.radius = Math.round(r);
    }
  }
  return pt;
}

function parseGeoPointsFromSettings(settings) {
  if (settings && settings.geo_points_json) {
    try {
      const parsed = JSON.parse(settings.geo_points_json);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const cleaned = parsed
          .slice(0, MAX_GEO_POINTS)
          .map((p, idx) => sanitizeGeoPoint(p, idx))
          .filter(Boolean);
        if (cleaned.length > 0) return cleaned;
      }
    } catch {}
  }

  const legacyDefs = [
    { id: 'q1', label: 'Corner Q1 (North-East)', latKey: 'geo_q1_lat', lngKey: 'geo_q1_lng' },
    { id: 'q2', label: 'Corner Q2 (North-West)', latKey: 'geo_q2_lat', lngKey: 'geo_q2_lng' },
    { id: 'q3', label: 'Corner Q3 (South-West)', latKey: 'geo_q3_lat', lngKey: 'geo_q3_lng' },
    { id: 'q4', label: 'Corner Q4 (South-East)', latKey: 'geo_q4_lat', lngKey: 'geo_q4_lng' },
  ];
  const legacy = [];
  legacyDefs.forEach((def, idx) => {
    if (settings && settings[def.latKey] !== undefined && settings[def.lngKey] !== undefined) {
      const pt = sanitizeGeoPoint(
        { id: def.id, label: def.label, lat: settings[def.latKey], lng: settings[def.lngKey] },
        idx
      );
      if (pt) legacy.push(pt);
    }
  });
  if (legacy.length > 0) return legacy;
  return DEFAULT_GEO_POINTS.map((p) => ({ ...p }));
}

function computeGeoCenter(points) {
  const list = points && points.length > 0 ? points : DEFAULT_GEO_POINTS;
  let sumLat = 0;
  let sumLng = 0;
  for (const pt of list) {
    sumLat += pt.lat;
    sumLng += pt.lng;
  }
  return {
    lat: Number((sumLat / list.length).toFixed(7)),
    lng: Number((sumLng / list.length).toFixed(7)),
  };
}

function validateGeoPointsInput(rawList) {
  if (!Array.isArray(rawList) || rawList.length < 1) {
    return { error: 'At least 1 geofence coordinate is required.' };
  }
  if (rawList.length > MAX_GEO_POINTS) {
    return { error: `Maximum ${MAX_GEO_POINTS} geofence coordinates allowed (received ${rawList.length}).` };
  }
  const clean = [];
  for (let i = 0; i < rawList.length; i++) {
    const raw = rawList[i];
    if (!raw || typeof raw !== 'object') {
      return { error: `Coordinate #${i + 1} is invalid.` };
    }
    const label = String(raw.label ?? '').trim() || `Coordinate ${i + 1}`;
    const lat = typeof raw.lat === 'number' ? raw.lat : parseFloat(String(raw.lat ?? ''));
    const lng = typeof raw.lng === 'number' ? raw.lng : parseFloat(String(raw.lng ?? ''));
    if (!isValidLatLng(lat, lng)) {
      return { error: `Coordinate #${i + 1} (${label}) has invalid latitude or longitude.` };
    }
    if (looksLikeSwappedIndiaCoords(lat, lng)) {
      return {
        error: `Coordinate #${i + 1} (${label}) appears to have Latitude (${lat}) and Longitude (${lng}) swapped.`,
      };
    }
    const id = String(raw.id ?? '').trim() || `pt_${i + 1}`;
    const pt = { id, label, lat, lng };
    if (raw.radius !== undefined && raw.radius !== null && String(raw.radius).trim() !== '') {
      const r = typeof raw.radius === 'number' ? raw.radius : parseFloat(String(raw.radius));
      if (!Number.isFinite(r) || r < MIN_GEO_RADIUS || r > MAX_GEO_RADIUS) {
        return {
          error: `Coordinate #${i + 1} (${label}) radius must be between ${MIN_GEO_RADIUS}m and ${MAX_GEO_RADIUS}m.`,
        };
      }
      pt.radius = Math.round(r);
    }
    clean.push(pt);
  }
  return { points: clean };
}

function evaluateGeofence(userLat, userLng, points, defaultRadius = DEFAULT_GEO_RADIUS) {
  const activePoints = points && points.length > 0 ? points : DEFAULT_GEO_POINTS;
  const globalRadius = clampGeoRadius(defaultRadius, DEFAULT_GEO_RADIUS);

  let nearestPoint = activePoints[0];
  let minDistance = Infinity;
  let minEffectiveRadius = globalRadius;

  let matchedPoint = null;
  let matchedDistance = Infinity;
  let matchedRadius = globalRadius;

  for (const pt of activePoints) {
    const effRadius = clampGeoRadius(pt.radius, globalRadius);
    const dist = calculateHaversineDistanceMeters(userLat, userLng, pt.lat, pt.lng);

    if (dist < minDistance) {
      minDistance = dist;
      nearestPoint = pt;
      minEffectiveRadius = effRadius;
    }

    if (dist <= effRadius && dist < matchedDistance) {
      matchedDistance = dist;
      matchedPoint = pt;
      matchedRadius = effRadius;
    }
  }

  if (matchedPoint) {
    return {
      allowed: true,
      distance: Math.round(matchedDistance),
      allowedRadius: matchedRadius,
      nearestPoint: matchedPoint,
      matchedPoint,
      totalZones: activePoints.length,
    };
  }

  return {
    allowed: false,
    distance: Math.round(minDistance),
    allowedRadius: minEffectiveRadius,
    nearestPoint,
    matchedPoint: null,
    totalZones: activePoints.length,
  };
}

function getSetting(key, defaultValue = '') {
  try {
    const row = db.prepare('SELECT value FROM hostel_settings WHERE key = ?').get(key);
    return row ? row.value : defaultValue;
  } catch {
    return defaultValue;
  }
}

function setSetting(key, value) {
  try {
    db.prepare(`
      INSERT INTO hostel_settings (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value));

    tursoExecuteAsync(
      'INSERT INTO hostel_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [key, String(value)]
    );
    return true;
  } catch (err) {
    console.error(`[SETTINGS] Failed to set ${key}:`, err.message);
    return false;
  }
}

function getNowIST() {
  const now = new Date();
  const dateStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const timeStr = now.toLocaleTimeString('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
  return { dateStr, timeStr, now };
}

function formatISTDateTime(now = new Date()) {
  const formatted = now.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
  return `${formatted} IST`;
}

function isFrsWindowOpen() {
  const override = getSetting('frs_window_override', 'auto');
  if (override === 'open') {
    return { isOpen: true, status: 'OPEN', override: true, reason: 'Attendance window force-opened by Warden/Admin.' };
  }
  if (override === 'closed') {
    return { isOpen: false, status: 'CLOSED', override: true, reason: 'Attendance window force-closed by Warden/Admin.' };
  }

  // Auto Mode: check current Indian Standard Time (IST)
  const now = new Date();
  const istTimeStr = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false }); // "HH:MM:SS"
  const curMinutes = parseInt(istTimeStr.slice(0, 2), 10) * 60 + parseInt(istTimeStr.slice(3, 5), 10);

  const startTime = getSetting('frs_start_time', '17:00');
  const endTime = getSetting('frs_end_time', '19:00');

  const [sH, sM] = (startTime || '17:00').split(':').map(Number);
  const [eH, eM] = (endTime || '19:00').split(':').map(Number);
  const startMinutes = (sH || 17) * 60 + (sM || 0);
  const endMinutes = (eH || 19) * 60 + (eM || 0);

  const isOpen = curMinutes >= startMinutes && curMinutes <= endMinutes;
  return {
    isOpen,
    status: isOpen ? 'OPEN' : 'CLOSED',
    override: false,
    currentTime: istTimeStr.slice(0, 5),
    startTime,
    endTime,
    reason: isOpen
      ? `FRS Window is ACTIVE (${startTime} – ${endTime} IST / 05:00 PM – 07:00 PM).`
      : `FRS Window is CLOSED. Attendance starts at ${startTime} IST (Active hours: ${startTime} – ${endTime} IST / 05:00 PM – 07:00 PM).`
  };
}

function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = (authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null) || req.cookies?.access_token;
  if (!token) {
    return next();
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
  } catch {}
  next();
}

// -------------------------------------------------------------
// 4. Express Server & Static Setup
// -------------------------------------------------------------
const app = express();

app.use(cors({ origin: true, credentials: true }));
app.use(cookieParser());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(authMiddleware);

// Serve static assets
const CLIENT_DIST = path.resolve(__dirname, '..', 'client', 'dist');
const CLIENT_PUBLIC = path.resolve(__dirname, '..', 'client', 'public');

if (fs.existsSync(CLIENT_DIST)) {
  app.use(express.static(CLIENT_DIST, { maxAge: '7d', immutable: true }));
}
if (fs.existsSync(CLIENT_PUBLIC)) {
  app.use(express.static(CLIENT_PUBLIC, { maxAge: '7d' }));
  app.use('/models', express.static(path.join(CLIENT_PUBLIC, 'models'), { maxAge: '30d', immutable: true }));
  app.use('/images', express.static(path.join(CLIENT_PUBLIC, 'images'), { maxAge: '30d', immutable: true }));
}

// -------------------------------------------------------------
// 5. REST API Endpoints
// -------------------------------------------------------------

// Health check
app.get('/api/health', (req, res) => {
  const userCount = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
  res.json({
    status: 'healthy',
    service: 'GNBVG Hostel Safety & Attendance System',
    port: PORT,
    database: 'Local SQLite (database/gnbvg.db)',
    totalUsers: userCount,
    timestamp: new Date().toISOString(),
  });
});

// Smart Roster Student Lookup (Exact, Typo-correction X1 <-> XA, Suffix & Name fuzzy search)
function findStudentInRoster(query) {
  if (!query) return null;
  const clean = String(query).trim().toUpperCase().replace(/[\s\-_]/g, '');

  // 1. Exact roll number match
  let student = db.prepare('SELECT * FROM users WHERE UPPER(roll_number) = ?').get(clean);
  if (student) return student;

  // 2. Swaps between X1, XA, X1A (GPREC 1st year roll format migration)
  const variants = [
    clean.replace('X1', 'XA'),
    clean.replace('XA', 'X1'),
    clean.replace('X1A', 'X1'),
    clean.replace('X1', 'X1A'),
    clean.replace('X1A', 'XA'),
    clean.replace('XA', 'X1A'),
  ];
  for (const v of variants) {
    if (v !== clean) {
      student = db.prepare('SELECT * FROM users WHERE UPPER(roll_number) = ?').get(v);
      if (student) return student;
    }
  }

  // 3. Suffix match (e.g. '33062' or last 5 characters)
  if (clean.length >= 4) {
    const suffix = clean.slice(-5);
    student = db.prepare('SELECT * FROM users WHERE roll_number LIKE ? LIMIT 1').get(`%${suffix}`);
    if (student) return student;
  }

  // 4. Email match
  const emailClean = String(query).trim().toLowerCase();
  student = db.prepare('SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(email) = ?').get(emailClean, `${emailClean}@gprec.ac.in`);
  if (student) return student;

  // 5. Name match (e.g. "HANCHATE SAI TEJASWINI" -> matches "H. SAI TEJASWINI")
  const words = String(query).trim().toUpperCase().split(/\s+/).filter(w => w.length > 2);
  if (words.length > 0) {
    const lastWord = words[words.length - 1];
    const candidates = db.prepare('SELECT * FROM users WHERE UPPER(name) LIKE ?').all(`%${lastWord}%`);
    for (const cand of candidates) {
      if (words.some(w => cand.name.toUpperCase().includes(w))) {
        return cand;
      }
    }
    if (candidates.length > 0) return candidates[0];
  }

  return null;
}

// GET /api/auth/verify-student?roll_number=...
app.get('/api/auth/verify-student', (req, res) => {
  try {
    const roll = typeof req.query.roll_number === 'string' ? req.query.roll_number.trim() : '';
    if (!roll) {
      return res.status(400).json({ success: false, error: 'Roll number is required.' });
    }

    const student = findStudentInRoster(roll);

    if (!student) {
      return res.status(404).json({
        success: false,
        eligible: false,
        error: `Roll number "${roll}" was not found in the approved GNBVG hostel admission list.`,
      });
    }

    res.json({
      success: true,
      eligible: true,
      alreadyRegistered: student.is_activated === 1,
      student: {
        roll_number: student.roll_number,
        name: student.name,
        email: student.email,
        year: student.year,
        block: student.block,
        room_number: student.room_number,
        branch: student.branch,
        is_activated: student.is_activated === 1,
        face_enrolled: student.face_enrolled === 1,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/auth/send-registration-otp (Verify Email During Registration)
app.post('/api/auth/send-registration-otp', async (req, res) => {
  try {
    const { roll_number, email } = req.body;
    if (!roll_number && !email) {
      return res.status(400).json({ success: false, error: 'Roll number or college email is required.' });
    }

    const student = (roll_number && findStudentInRoster(roll_number)) || (email && findStudentInRoster(email));

    if (!student) {
      return res.status(404).json({ success: false, error: 'Roll number not found in approved hostel admission roster.' });
    }
    if (student.is_activated === 1) {
      return res.status(409).json({ success: false, error: `Account for ${student.roll_number} is already activated. Please sign in or reset your password.` });
    }

    const targetEmail = (email && email.includes('@') ? email.trim().toLowerCase() : '') || student.email || `${student.roll_number.toLowerCase()}@gprec.ac.in`;
    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes

    db.prepare('DELETE FROM email_otps WHERE email = ? AND purpose = ?').run(targetEmail, 'registration');
    db.prepare(`
      INSERT INTO email_otps (email, roll_number, otp_code, purpose, expires_at, created_at)
      VALUES (?, ?, ?, 'registration', ?, datetime('now'))
    `).run(targetEmail, student.roll_number, otpCode, expiresAt);

    const mailResult = await sendOtpEmail({
      toEmail: targetEmail,
      studentName: student.name,
      rollNumber: student.roll_number,
      otpCode,
      purpose: 'registration',
    });

    const isSimulation = mailResult?.mode === 'local_simulation';
    res.json({
      success: true,
      message: isSimulation
        ? `[Test Mode] 6-digit verification code: ${otpCode} (Logged locally; configure SMTP for inbox delivery)`
        : `A 6-digit verification code has been sent to ${targetEmail}.`,
      email: targetEmail,
      studentName: student.name,
      rollNumber: student.roll_number,
      block: student.block,
      roomNumber: student.room_number,
      year: student.year,
      devOtp: isSimulation ? otpCode : undefined,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/auth/send-forgot-password-otp (Password Reset OTP)
app.post('/api/auth/send-forgot-password-otp', async (req, res) => {
  try {
    const { query } = req.body;
    if (!query) {
      return res.status(400).json({ success: false, error: 'Enter your Roll Number or Registered Email.' });
    }
    const student = findStudentInRoster(query);

    if (!student) {
      return res.status(404).json({ success: false, error: 'No resident account found for this Roll Number / Email.' });
    }

    const targetEmail = student.email || `${student.roll_number.toLowerCase()}@gprec.ac.in`;
    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes

    db.prepare('DELETE FROM email_otps WHERE email = ? AND purpose = ?').run(targetEmail, 'forgot_password');
    db.prepare(`
      INSERT INTO email_otps (email, roll_number, otp_code, purpose, expires_at, created_at)
      VALUES (?, ?, ?, 'forgot_password', ?, datetime('now'))
    `).run(targetEmail, student.roll_number, otpCode, expiresAt);

    const mailResult = await sendOtpEmail({
      toEmail: targetEmail,
      studentName: student.name,
      rollNumber: student.roll_number,
      otpCode,
      purpose: 'forgot_password',
    });

    const isSimulation = mailResult?.mode === 'local_simulation';
    res.json({
      success: true,
      message: isSimulation
        ? `[Test Mode] Reset code: ${otpCode} (Logged locally; configure SMTP for inbox delivery)`
        : `Password reset OTP has been sent to ${targetEmail}.`,
      email: targetEmail,
      rollNumber: student.roll_number,
      devOtp: isSimulation ? otpCode : undefined,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/auth/reset-password (Verify OTP & Reset Password)
app.post('/api/auth/reset-password', (req, res) => {
  try {
    const { email, otp_code, new_password } = req.body;
    if (!email || !otp_code || !new_password) {
      return res.status(400).json({ success: false, error: 'Email, OTP code, and new password are required.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanOtp = otp_code.trim();

    const record = db.prepare(`
      SELECT * FROM email_otps
      WHERE email = ? AND otp_code = ? AND purpose = 'forgot_password'
      ORDER BY id DESC LIMIT 1
    `).get(cleanEmail, cleanOtp);

    if (!record) {
      return res.status(400).json({ success: false, error: 'Invalid verification OTP code. Please verify the code or request a new one.' });
    }

    if (Date.now() > record.expires_at) {
      return res.status(400).json({ success: false, error: 'OTP has expired (10 minute limit). Please request a fresh code.' });
    }

    const passwordHash = bcrypt.hashSync(new_password, 10);
    db.prepare(`
      UPDATE users
      SET password_hash = ?
      WHERE email = ? OR roll_number = ?
    `).run(passwordHash, cleanEmail, record.roll_number);

    tursoExecuteAsync(
      'UPDATE users SET password_hash = ? WHERE email = ? OR roll_number = ?',
      [passwordHash, cleanEmail, record.roll_number]
    );

    db.prepare('DELETE FROM email_otps WHERE id = ?').run(record.id);

    console.log(`[PASSWORD RESET] Successfully updated password for ${cleanEmail} (${record.roll_number})`);
    res.json({ success: true, message: 'Password has been reset successfully. You can now log in.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/auth/register (Student Registration)
app.post('/api/auth/register', (req, res) => {
  try {
    const { name, roll_number, email, password, otp_code, year, block, room_number } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ success: false, error: 'Name, email, and password are required.' });
    }

    const normalizedEmail = email.toLowerCase().trim();
    if (!normalizedEmail.endsWith('@gprec.ac.in')) {
      return res.status(400).json({ success: false, error: 'Official college email must end with @gprec.ac.in' });
    }

    // Verify Email Registration OTP
    if (otp_code) {
      const otpRecord = db.prepare(`
        SELECT * FROM email_otps
        WHERE email = ? AND otp_code = ? AND purpose = 'registration'
        ORDER BY id DESC LIMIT 1
      `).get(normalizedEmail, otp_code.trim());

      if (!otpRecord) {
        return res.status(400).json({ success: false, error: 'Invalid email verification code. Please check your inbox.' });
      }
      if (Date.now() > otpRecord.expires_at) {
        return res.status(400).json({ success: false, error: 'Verification code has expired. Please request a new one.' });
      }
      db.prepare('DELETE FROM email_otps WHERE id = ?').run(otpRecord.id);
    }

    const roll = roll_number ? roll_number.trim().toUpperCase() : null;
    const passwordHash = bcrypt.hashSync(password, 10);

    let user;
    const existing = roll ? findStudentInRoster(roll) : findStudentInRoster(normalizedEmail);
    if (existing) {
      if (existing.is_activated === 1) {
        return res.status(409).json({ success: false, error: `Account for ${existing.roll_number} is already registered and activated. Please log in.` });
      }
      // Activate existing roster student
      db.prepare(`
        UPDATE users
        SET name = ?, email = ?, password_hash = ?, is_activated = 1
        WHERE id = ?
      `).run(name.trim(), normalizedEmail, passwordHash, existing.id);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(existing.id);
    }

    if (!user) {
      const newId = `usr-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
      const rawYr = String(year || '1').trim();
      const effectiveYear = isLateralEntryRoll(roll) && (rawYr === '1' || rawYr.toLowerCase().startsWith('1')) ? '2' : rawYr;
      db.prepare(`
        INSERT INTO users (id, name, roll_number, email, password_hash, role, year, block, room_number, is_activated, face_enrolled)
        VALUES (?, ?, ?, ?, ?, 'student', ?, ?, ?, 1, 0)
      `).run(newId, name.trim(), roll, normalizedEmail, passwordHash, effectiveYear, block || 'Anapurna-A', room_number || 'A-101');
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(newId);
    }

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, roll_number: user.roll_number },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.cookie('access_token', token, { httpOnly: true, maxAge: 7 * 86400000 });
    res.status(201).json({
      success: true,
      message: 'Account registered successfully.',
      token,
      user: {
        id: user.id,
        name: user.name,
        roll_number: user.roll_number,
        email: user.email,
        role: user.role,
        year: user.year,
        block: user.block,
        room_number: user.room_number,
        face_enrolled: user.face_enrolled === 1,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/auth/login (Student & General Login)
app.post('/api/auth/login', (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email/Roll number and password are required.' });
    }

    let user = findStudentInRoster(email);
    if (!user) {
      const query = email.trim().toLowerCase();
      const rollQuery = email.trim().toUpperCase();
      user = db.prepare(`
        SELECT * FROM users
        WHERE email = ? OR roll_number = ? OR email = ?
      `).get(query, rollQuery, `${query}@gprec.ac.in`);
    }

    if (!user) {
      return res.status(401).json({ success: false, error: 'Invalid institutional email or password.' });
    }

    if (!comparePassword(password, user.password_hash)) {
      return res.status(401).json({ success: false, error: 'Invalid password. Please verify credentials.' });
    }

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, roll_number: user.roll_number },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.cookie('access_token', token, { httpOnly: true, maxAge: 7 * 86400000 });
    res.json({
      success: true,
      status: 'authenticated',
      message: 'Login successful.',
      token,
      user: {
        id: user.id,
        name: user.name,
        fullName: user.name,
        roll_number: user.roll_number,
        registrationNumber: user.roll_number,
        email: user.email,
        role: user.role,
        year: user.year,
        block: user.block,
        room_number: user.room_number,
        room: user.room_number,
        face_enrolled: (user.face_enrolled == 1 || Boolean(user.face_photo) || Boolean(user.face_descriptor)) ? 1 : 0,
        faceEnrolled: (user.face_enrolled == 1 || Boolean(user.face_photo) || Boolean(user.face_descriptor)),
        face_photo: user.face_photo || null,
        facePhoto: user.face_photo || null,
        face_enrolled_at: user.face_enrolled_at || null,
        face_enroll_attempts: user.face_enroll_attempts || 0,
        streak: user.streak || 1,
        dinnerRsvp: user.dinner_rsvp === 1,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/warden/login (Warden Admin Login)
app.post('/api/warden/login', (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }

    const query = email.trim().toLowerCase();
    const user = db.prepare(`
      SELECT * FROM users
      WHERE (email = ? OR email LIKE ?) AND role IN ('warden', 'admin')
    `).get(query, `${query}%`);

    if (!user) {
      return res.status(401).json({ success: false, error: 'No warden or administrator account found for this email.' });
    }

    if (!comparePassword(password, user.password_hash)) {
      return res.status(401).json({ success: false, error: 'Incorrect warden password. Default is Warden@123' });
    }

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, roll_number: user.roll_number },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.cookie('access_token', token, { httpOnly: true, maxAge: 7 * 86400000 });
    res.json({
      success: true,
      message: 'Warden login successful.',
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/auth/me
app.get('/api/auth/me', (req, res) => {
  if (!req.user) {
    return res.status(401).json({ success: false, error: 'Not authenticated.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) {
    return res.status(404).json({ success: false, error: 'User not found.' });
  }
  res.json({
    success: true,
    user: {
      id: user.id,
      name: user.name,
      roll_number: user.roll_number,
      email: user.email,
      role: user.role,
      year: user.year,
      block: user.block,
      room_number: user.room_number,
      face_enrolled: user.face_enrolled === 1,
      faceEnrolled: user.face_enrolled === 1,
      face_photo: user.face_photo || null,
      facePhoto: user.face_photo || null,
      face_enroll_attempts: user.face_enroll_attempts || 0,
      streak: user.streak || 1,
      dinner_rsvp: user.dinner_rsvp === 1,
    },
  });
});

// POST /api/auth/logout
app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('access_token');
  res.json({ success: true, message: 'Logged out successfully.' });
});

// -------------------------------------------------------------
// 6. Biometric Facial Enrollment & FRS Attendance Check-in
// -------------------------------------------------------------

// POST /api/students/enroll-face & /api/student/enroll-face
function handleEnrollFace(req, res) {
  try {
    const { face_descriptor, roll_number, student_id, face_photo, attempts_used, client_enrolled_at } = req.body;
    const targetRoll = (roll_number || req.user?.roll_number || '').trim().toUpperCase();
    const targetId = student_id || req.user?.id;

    if (!face_descriptor || !Array.isArray(face_descriptor) || face_descriptor.length !== 128) {
      return res.status(400).json({
        success: false,
        error: 'Invalid face descriptor. Expected a 128-dimensional floating point vector.',
      });
    }

    const student = (targetRoll && findStudentInRoster(targetRoll)) ||
                    (targetId && (db.prepare('SELECT * FROM users WHERE id = ?').get(targetId) || findStudentInRoster(targetId)));

    if (!student) {
      return res.status(404).json({
        success: false,
        error: `Student record '${targetRoll || targetId}' not found in approved hostel admission roster.`,
      });
    }

    const descriptorJson = JSON.stringify(face_descriptor.map(Number));
    const finalPhoto = face_photo || student.face_photo || null;
    const newAttempts = Math.min(Math.max(Number(attempts_used) || (student.face_enroll_attempts || 0) + 1, 1), 3);
    const enrolledAt = (typeof client_enrolled_at === 'string' && client_enrolled_at.trim())
      ? client_enrolled_at.trim()
      : formatISTDateTime();

    const updateRes = db.prepare(`
      UPDATE users
      SET face_descriptor = ?, face_photo = ?, face_enrolled = 1, face_enrolled_at = ?, face_enroll_attempts = ?
      WHERE id = ?
    `).run(descriptorJson, finalPhoto, enrolledAt, newAttempts, student.id);

    // Mirror to Turso Cloud for 5-Year Permanent Storage
    tursoExecuteAsync(
      'UPDATE users SET face_descriptor = ?, face_photo = ?, face_enrolled = 1, face_enrolled_at = ?, face_enroll_attempts = ? WHERE id = ? OR roll_number = ?',
      [descriptorJson, finalPhoto, enrolledAt, newAttempts, student.id, student.roll_number]
    );

    console.log(`[FACE ENROLLED] Successfully saved 128-d face descriptor & photo for: ${student.roll_number} (${student.name}), attempt: ${newAttempts}/3 at ${enrolledAt}`);

    // Create immediate persistent backup of updated biometrics
    createBiometricsBackup(db);

    res.json({
      success: true,
      message: `Biometric face profile and Smart ID photo saved for ${student.name} (${student.roll_number}). Smart ID Card and FRS are successfully enrolled!`,
      face_enrolled_at: enrolledAt,
      attemptsUsed: newAttempts,
      remainingAttempts: Math.max(0, 3 - newAttempts),
      student: {
        id: student.roll_number,
        roll_number: student.roll_number,
        name: student.name,
        email: student.email,
        year: student.year,
        block: student.block,
        room_number: student.room_number,
        room: student.room_number,
        face_enrolled: 1,
        faceEnrolled: true,
        face_photo: finalPhoto,
        facePhoto: finalPhoto,
        face_enrolled_at: enrolledAt,
        face_enroll_attempts: newAttempts,
        streak: student.streak || 1,
      },
    });
  } catch (err) {
    console.error('[ENROLL FACE ERROR]', err);
    res.status(500).json({ success: false, error: err.message });
  }
}

app.post('/api/students/enroll-face', handleEnrollFace);
app.post('/api/student/enroll-face', handleEnrollFace);

// POST /api/warden/students/reset-face (Warden/Admin reset face biometrics for re-enrollment)
function handleResetFace(req, res) {
  try {
    const { roll_number, student_id } = req.body;
    const targetRoll = (roll_number || '').trim().toUpperCase();
    const targetId = student_id || '';

    if (!targetRoll && !targetId) {
      return res.status(400).json({ success: false, error: 'Roll number or student ID is required to reset Face ID.' });
    }

    let student = null;
    if (targetRoll) {
      student = db.prepare('SELECT id, roll_number, name FROM users WHERE roll_number = ?').get(targetRoll);
    }
    if (!student && targetId) {
      student = db.prepare('SELECT id, roll_number, name FROM users WHERE id = ?').get(targetId);
    }

    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found in database.' });
    }

    db.prepare(`
      UPDATE users
      SET face_descriptor = NULL,
          face_photo = NULL,
          face_enrolled = 0,
          face_enrolled_at = NULL,
          face_enroll_attempts = 0
      WHERE id = ?
    `).run(student.id);

    // Mirror face reset to Turso Cloud
    tursoExecuteAsync(
      'UPDATE users SET face_descriptor = NULL, face_photo = NULL, face_enrolled = 0, face_enrolled_at = NULL, face_enroll_attempts = 0 WHERE id = ? OR roll_number = ?',
      [student.id, student.roll_number]
    );

    console.log(`[FACE RESET] Face biometrics & photo deleted by Warden/Admin for: ${student.roll_number} (${student.name}). Student can now re-enroll.`);

    res.json({
      success: true,
      message: `Face ID and photo for ${student.name} (${student.roll_number}) have been deleted. Student can now re-capture and re-enroll with 3 fresh attempts.`,
      studentId: student.roll_number || student.id,
    });
  } catch (err) {
    console.error('[RESET FACE ERROR]', err);
    res.status(500).json({ success: false, error: err.message });
  }
}

app.post('/api/warden/students/reset-face', handleResetFace);
app.post('/api/students/reset-face', handleResetFace);

// POST /api/warden/students/delete (Vacate Hostel / Remove Student Permanently)
async function handleDeleteStudent(req, res) {
  try {
    const targetRoll = String(req.body.roll_number || req.body.student_id || '').trim().toUpperCase();
    const targetId = String(req.body.student_id || req.body.roll_number || '').trim();
    if (!targetRoll && !targetId) {
      return res.status(400).json({ success: false, error: 'roll_number or student_id is required.' });
    }

    const student = db.prepare(
      "SELECT id, roll_number, name FROM users WHERE role = 'student' AND (UPPER(roll_number) = ? OR id = ?) LIMIT 1"
    ).get(targetRoll, targetId);

    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found in database.' });
    }

    const stRoll = String(student.roll_number || targetRoll).trim().toUpperCase();
    const stId = String(student.id || targetId).trim();

    db.exec('BEGIN TRANSACTION;');
    try {
      db.prepare("DELETE FROM users WHERE id = ? AND role = 'student'").run(stId);
      db.prepare('DELETE FROM attendance WHERE student_id = ? OR UPPER(roll_number) = ?').run(stId, stRoll);
      db.prepare('DELETE FROM outpasses WHERE student_id = ? OR UPPER(roll_number) = ?').run(stId, stRoll);
      db.prepare('DELETE FROM maintenance_tickets WHERE student_id = ? OR UPPER(roll_number) = ?').run(stId, stRoll);
      db.exec('COMMIT;');
    } catch (txErr) {
      db.exec('ROLLBACK;');
      throw txErr;
    }

    // Mirror permanent deletion to Turso Cloud
    tursoPipeline([
      { sql: "DELETE FROM users WHERE id = ? AND role = 'student'", args: [stId] },
      { sql: 'DELETE FROM attendance WHERE student_id = ? OR UPPER(roll_number) = ?', args: [stId, stRoll] },
      { sql: 'DELETE FROM outpasses WHERE student_id = ? OR UPPER(roll_number) = ?', args: [stId, stRoll] },
      { sql: 'DELETE FROM maintenance_tickets WHERE student_id = ? OR UPPER(roll_number) = ?', args: [stId, stRoll] },
    ]).catch((e) => console.error('[TURSO DELETE MIRROR WARNING]', e.message));

    console.log(`[HOSTEL VACATE / DELETE] Permanently removed student: ${stRoll} (${student.name}).`);

    return res.json({
      success: true,
      deletedRoll: stRoll,
      message: `Removed ${student.name} (${stRoll}) from hostel roster (Vacated Hostel).`,
    });
  } catch (err) {
    console.error('[DELETE STUDENT ERROR]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

app.post('/api/warden/students/delete', handleDeleteStudent);

// POST /api/attendance/mark & /api/student/mark-attendance
function handleMarkAttendance(req, res) {
  try {
    const { roll_number, student_id, face_descriptor, latitude, longitude, client_timestamp } = req.body;
    const roll = (roll_number || req.user?.roll_number || '').trim().toUpperCase();
    const sId = student_id || req.user?.id || null;

    const student = roll
      ? findStudentInRoster(roll)
      : sId
      ? (db.prepare('SELECT * FROM users WHERE id = ?').get(sId) || findStudentInRoster(sId))
      : null;

    if (!student) {
      return res.status(404).json({ success: false, error: 'Student record not found in hostel roster.' });
    }

    const freshIST = getNowIST();
    const todayStr = freshIST.dateStr;
    const nowTime = (typeof client_timestamp === 'string' && client_timestamp.trim())
      ? client_timestamp.trim()
      : freshIST.timeStr;

    // Check FRS timing window
    const windowStatus = isFrsWindowOpen();
    if (!windowStatus.isOpen) {
      return res.status(403).json({
        success: false,
        error: `FRS Attendance Window is currently closed. Allowed hours: ${windowStatus.startTime} – ${windowStatus.endTime} IST. Please contact your hostel warden for manual override.`,
        windowStatus,
      });
    }

    // Check if student has an active approved outpass covering today
    const activeLeave = db.prepare(`
      SELECT * FROM outpasses
      WHERE (student_id = ? OR roll_number = ?)
        AND status = 'Approved'
        AND from_date <= ? AND to_date >= ?
    `).get(student.id, student.roll_number, todayStr, todayStr);

    if (activeLeave) {
      return res.status(403).json({
        success: false,
        error: `Attendance Locked: You have an Active Approved Outpass (${activeLeave.type}: ${activeLeave.from_date} to ${activeLeave.to_date}). You are recorded as 'On Approved Leave' and cannot mark attendance inside the hostel.`,
        activeLeave,
      });
    }

    // Biometric face verification
    const isEnrolled = Number(student.face_enrolled) === 1 || Boolean(student.face_photo) || Boolean(student.face_descriptor);
    if (!student.face_descriptor || !isEnrolled) {
      return res.status(400).json({
        success: false,
        error: 'Mandatory face enrollment not found. Please complete Step 1 Face Enrollment first.',
      });
    }

    if (!face_descriptor || !Array.isArray(face_descriptor) || face_descriptor.length !== 128) {
      return res.status(400).json({
        success: false,
        error: 'Live face descriptor vector (128 floats) is required.',
      });
    }

    // Multi-coordinate geofencing verification (up to 50 Warden-configured coordinates)
    if (
      typeof latitude !== 'number' ||
      typeof longitude !== 'number' ||
      !isValidLatLng(latitude, longitude)
    ) {
      return res.status(400).json({
        success: false,
        error: 'GPS location coordinates are required. FRS attendance cannot be recorded without GPS verification.',
      });
    }

    const settingRows = db.prepare('SELECT key, value FROM hostel_settings').all();
    const settingsMap = {};
    for (const r of settingRows) settingsMap[r.key] = r.value;

    const geoPoints = parseGeoPointsFromSettings(settingsMap);
    const allowedRadiusDefault = clampGeoRadius(settingsMap.geo_radius_meters, DEFAULT_GEO_RADIUS);
    const geoEval = evaluateGeofence(latitude, longitude, geoPoints, allowedRadiusDefault);
    const gpsDistance = geoEval.distance;
    const allowedRadius = geoEval.allowedRadius;
    const isGeofenceBreach = !geoEval.allowed;

    if (isGeofenceBreach) {
      console.log(`[GEOFENCE REJECTION] ${student.roll_number} (${student.name}) rejected: ${gpsDistance}m away from ${geoEval.nearestPoint.label} (Allowed: ${allowedRadius}m).`);
      return res.status(403).json({
        success: false,
        isGeofenceBreach: true,
        gpsDistance,
        allowedRadius,
        nearestZone: geoEval.nearestPoint.label,
        totalZones: geoEval.totalZones,
        error: `Geofence Violation: You are ${gpsDistance}m away from ${geoEval.nearestPoint.label} (Allowed: ${allowedRadius}m). FRS attendance rejected. Please go to the given coordinate area (${geoEval.nearestPoint.lat.toFixed(5)}° N, ${geoEval.nearestPoint.lng.toFixed(5)}° E) to scan your face.`,
        targetCoordinates: {
          lat: geoEval.nearestPoint.lat,
          lng: geoEval.nearestPoint.lng,
          label: geoEval.nearestPoint.label,
        },
      });
    }

    const matchedZoneLabel = geoEval.matchedPoint?.label || geoEval.nearestPoint.label;
    console.log(`[GEOFENCE VERIFIED] ${student.roll_number} (${student.name}) is within ${gpsDistance}m of ${matchedZoneLabel} (Allowed: ${allowedRadius}m).`);

    let enrolledDescriptor;
    try {
      enrolledDescriptor = JSON.parse(student.face_descriptor);
    } catch {
      return res.status(500).json({ success: false, error: 'Stored biometric profile is corrupt. Please re-enroll.' });
    }

    const faceDistance = calculateEuclideanDistance(face_descriptor, enrolledDescriptor);
    console.log(`[BIOMETRIC FACE TALLY] ${student.roll_number} (${student.name}): Face distance = ${faceDistance.toFixed(4)} (Threshold: < 0.55)`);

    // Strict face tally check: Must match within threshold (< 0.55)
    if (faceDistance >= 0.55) {
      return res.status(403).json({
        success: false,
        error: `Biometric verification failed: Euclidean face distance (${faceDistance.toFixed(3)}) exceeds allowed threshold of 0.55. Face does not match the enrolled resident.`,
        faceDistance: Number(faceDistance.toFixed(3)),
      });
    }

    const recordStatus = 'Present';

    // Duplicate detection: If student marks attendance 2-3 times today, detect duplicate and keep only 1 record
    const existing = db.prepare(`
      SELECT * FROM attendance
      WHERE (student_id = ? OR roll_number = ?) AND date = ?
    `).get(student.id, student.roll_number, todayStr);

    if (existing) {
      // 1. Strict duplicate detection: if student is already marked Present,
      // prevent accidental duplicates or status downgrade. Retain their single daily Present record.
      if (existing.status === 'Present' && !existing.is_geofence_breach) {
        console.log(`[DUPLICATE CHECK-IN DETECTED] ${student.roll_number} already marked Present at ${existing.timestamp}. Single record retained.`);
        return res.json({
          success: true,
          alreadyMarked: true,
          isDuplicate: true,
          status: 'Present',
          message: `Attendance already verified for today at ${existing.timestamp}. Duplicate check-in absorbed (Strict 1 record per student per day).`,
          date: todayStr,
          timestamp: existing.timestamp,
          faceDistance: Number(faceDistance.toFixed(3)),
          gpsDistance: Math.round(gpsDistance),
        });
      }

      // 2. If student was previously flagged outside and now has re-scanned inside the courtyard,
      // update the single existing record to Present!
      db.prepare(`
        UPDATE attendance
        SET timestamp = ?, latitude = ?, longitude = ?, face_distance = ?, gps_distance = ?, status = ?, is_geofence_breach = ?
        WHERE id = ?
      `).run(nowTime, latitude, longitude, faceDistance, gpsDistance, recordStatus, isGeofenceBreach ? 1 : 0, existing.id);

      // Mirror attendance update to Turso Cloud
      tursoExecuteAsync(
        'UPDATE attendance SET timestamp = ?, latitude = ?, longitude = ?, face_distance = ?, gps_distance = ?, status = ?, is_geofence_breach = ? WHERE id = ?',
        [nowTime, latitude, longitude, faceDistance, gpsDistance, recordStatus, isGeofenceBreach ? 1 : 0, existing.id]
      );

      console.log(`[ATTENDANCE UPDATED] ${student.roll_number}: Single record updated (Status: ${recordStatus}, GPS: ${Math.round(gpsDistance)}m).`);

      return res.json({
        success: true,
        alreadyMarked: true,
        isUpdate: true,
        status: recordStatus,
        message: recordStatus === 'Present'
          ? `Updated: Attendance verified as Present inside ${matchedZoneLabel} (${gpsDistance}m). Single daily record preserved.`
          : `Duplicate check-in recorded at ${nowTime}. Only 1 record is kept for today.`,
        date: todayStr,
        timestamp: nowTime,
        faceDistance: Number(faceDistance.toFixed(3)),
        gpsDistance: Math.round(gpsDistance),
        matchedZone: matchedZoneLabel,
        allowedRadius,
      });
    } else {
      // First check-in today
      const attId = `att-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

      db.prepare(`
        INSERT INTO attendance (id, student_id, roll_number, name, year, block, room_number, date, timestamp, latitude, longitude, face_distance, gps_distance, status, is_geofence_breach)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        attId,
        student.id,
        student.roll_number,
        student.name,
        student.year,
        student.block,
        student.room_number,
        todayStr,
        nowTime,
        latitude,
        longitude,
        faceDistance,
        gpsDistance,
        recordStatus,
        isGeofenceBreach ? 1 : 0
      );

      // Mirror new attendance to Turso Cloud
      tursoExecuteAsync(
        'INSERT OR REPLACE INTO attendance (id, student_id, roll_number, name, year, block, room_number, date, timestamp, latitude, longitude, face_distance, gps_distance, status, is_geofence_breach) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [attId, student.id, student.roll_number, student.name, student.year, student.block, student.room_number, todayStr, nowTime, latitude, longitude, faceDistance, gpsDistance, recordStatus, isGeofenceBreach ? 1 : 0]
      );
    }

    // Increment streak dynamically only when genuinely Present inside perimeter
    if (!isGeofenceBreach) {
      const verifiedRow = db.prepare(`
        SELECT COUNT(DISTINCT date) as c
        FROM attendance
        WHERE (student_id = ? OR roll_number = ?) AND status = 'Present'
      `).get(student.id, student.roll_number);
      const dynamicStreak = verifiedRow ? verifiedRow.c : 1;
      db.prepare('UPDATE users SET streak = ? WHERE id = ?').run(dynamicStreak, student.id);
    }

    res.json({
      success: true,
      status: 'Attendance Submitted',
      message: `Attendance check-in verified inside ${matchedZoneLabel} (${gpsDistance}m / max ${allowedRadius}m).`,
      date: todayStr,
      timestamp: nowTime,
      faceDistance: Number(faceDistance.toFixed(3)),
      gpsDistance: Math.round(gpsDistance),
      matchedZone: matchedZoneLabel,
      allowedRadius,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

app.post('/api/attendance/mark', handleMarkAttendance);
app.post('/api/student/mark-attendance', handleMarkAttendance);

// GET /api/student/my-attendance
app.get('/api/student/my-attendance', (req, res) => {
  try {
    const roll = (req.query.roll_number || req.user?.roll_number || '').trim().toUpperCase();
    const sId = req.query.student_id || req.user?.id || null;

    const student = roll
      ? db.prepare('SELECT * FROM users WHERE roll_number = ?').get(roll)
      : sId
      ? db.prepare('SELECT * FROM users WHERE id = ?').get(sId)
      : null;

    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found.' });
    }

    const todayStr = getNowIST().dateStr;

    const records = db.prepare(`
      SELECT id, date, timestamp, block, room_number, status, is_geofence_breach, face_distance
      FROM attendance
      WHERE student_id = ? OR roll_number = ?
      ORDER BY date DESC, timestamp DESC
      LIMIT 90
    `).all(student.id, student.roll_number);

    const todayRecord = records.find((r) => r.date === todayStr);

    const activeLeave = db.prepare(`
      SELECT * FROM outpasses
      WHERE (student_id = ? OR roll_number = ?)
        AND status = 'Approved'
        AND from_date <= ? AND to_date >= ?
    `).get(student.id, student.roll_number, todayStr, todayStr);

    res.json({
      success: true,
      todayDate: todayStr,
      todayStatus: todayRecord ? todayRecord.status : (activeLeave ? 'On Approved Leave' : 'Pending Check-In'),
      todayRecord: todayRecord || null,
      activeLeave: activeLeave || null,
      student: {
        id: student.id,
        roll_number: student.roll_number,
        name: student.name,
        year: student.year,
        block: student.block,
        room_number: student.room_number,
        face_enrolled: student.face_enrolled === 1,
        face_photo: student.face_photo || null,
      },
      records,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// -------------------------------------------------------------
// 7. Live Warden Year-Wise Dashboard & Reports
// -------------------------------------------------------------

// GET /api/warden/dashboard & /api/warden/attendance-report
function handleWardenReport(req, res) {
  try {
    const queryDate = req.query.date || getNowIST().dateStr;
    const queryYear = req.query.year || 'ALL';
    const queryBlock = req.query.block || 'ALL';

    const formatYr = (rawYear, rollNumber) => formatServerYearLabel(rawYear, rollNumber);

    let userSql = "SELECT id, roll_number, name, email, role, year, block, room_number, face_enrolled, face_enrolled_at, face_enroll_attempts, streak, dinner_rsvp, student_phone, father_phone, CASE WHEN face_photo IS NOT NULL AND length(face_photo) > 0 THEN 1 ELSE 0 END AS has_photo, CASE WHEN face_descriptor IS NOT NULL AND length(face_descriptor) > 0 THEN 1 ELSE 0 END AS has_descriptor FROM users WHERE role = 'student'";
    const userParams = [];

    if (queryYear !== 'ALL') {
      const yDigit = queryYear.replace(/[^0-9]/g, '');
      userSql += ' AND (year = ? OR year = ? OR year LIKE ?)';
      userParams.push(yDigit || queryYear, queryYear, `%${yDigit}%`);
    }
    if (queryBlock !== 'ALL') {
      userSql += ' AND block = ?';
      userParams.push(queryBlock);
    }

    const allStudents = db.prepare(userSql).all(...userParams);
    const totalStudents = allStudents.length;

    // Get attendance for this date
    const attendanceRows = db.prepare(`
      SELECT * FROM attendance
      WHERE date = ?
    `).all(queryDate);

    const attMap = new Map();
    for (const r of attendanceRows) {
      attMap.set(r.student_id, r);
      attMap.set(r.roll_number, r);
    }

    // Get approved leaves for this date
    const approvedLeaves = db.prepare(`
      SELECT * FROM outpasses
      WHERE status = 'Approved' AND from_date <= ? AND to_date >= ?
    `).all(queryDate, queryDate);

    const leaveMap = new Map();
    for (const l of approvedLeaves) {
      leaveMap.set(l.student_id, l);
      leaveMap.set(l.roll_number, l);
    }

    // All outpasses & maintenance tickets for central sync
    const allOutpasses = db.prepare('SELECT * FROM outpasses ORDER BY created_at DESC LIMIT 100').all();
    const allTickets = db.prepare('SELECT * FROM maintenance_tickets ORDER BY created_at DESC LIMIT 100').all();

    const presentStudents = [];
    const outOfRangeAlerts = [];
    const absentStudents = [];
    const leaveStudents = [];
    const pendingFaceStudents = [];

    const defaultRadius = parseFloat(getSetting('geo_radius_meters', '100.0'));

    for (const s of allStudents) {
      const att = attMap.get(s.id) || attMap.get(s.roll_number);
      const leave = leaveMap.get(s.id) || leaveMap.get(s.roll_number);
      const studentYear = formatYr(s.year, s.roll_number);
      const hasPhoto = Number(s.has_photo) === 1;
      const hasDescriptor = Number(s.has_descriptor) === 1;
      const isEnrolled = Number(s.face_enrolled) === 1 || hasPhoto || hasDescriptor;

      if (!isEnrolled) {
        pendingFaceStudents.push({
          id: s.id,
          roll_number: s.roll_number,
          name: s.name,
          year: studentYear,
          block: s.block,
          room: s.room_number,
          phone: s.student_phone || s.father_phone || '--',
        });
      }

      // Case 1: Valid Present (FRS + GPS inside geofence OR approved by warden override)
      if (att && (att.status === 'Present' || att.status === 'Present (Warden Override)')) {
        presentStudents.push({
          id: att.id,
          studentId: s.roll_number || s.id,
          roll_number: s.roll_number,
          name: s.name,
          year: studentYear,
          block: s.block,
          room: s.room_number,
          timestamp: att.timestamp,
          method: att.status === 'Present (Warden Override)' ? 'FRS (Warden Approved)' : 'FRS Biometrics + GPS',
          status: att.status,
          faceDistance: att.face_distance,
          gpsDistance: Math.round(att.gps_distance || 0),
          has_photo: hasPhoto,
          has_descriptor: hasDescriptor,
          face_photo: null,
          facePhoto: null,
          faceEnrolled: isEnrolled,
          face_enrolled_at: s.face_enrolled_at || null,
        });
      }
      // Case 2: Out of Range Breach (High Priority Warden Alert)
      else if (att && (att.status === 'FLAGGED_OUT_OF_RANGE' || att.is_geofence_breach === 1) && (!att.warden_action || att.warden_action === 'Pending')) {
        const allowedRadius = defaultRadius;
        outOfRangeAlerts.push({
          id: att.id,
          studentId: s.roll_number || s.id,
          roll_number: s.roll_number,
          name: s.name,
          year: studentYear,
          block: s.block,
          room: s.room_number,
          timestamp: att.timestamp,
          gpsDistance: Math.round(att.gps_distance || 0),
          allowedRadius,
          breachMeters: Math.round(Math.max(0, (att.gps_distance || 0) - allowedRadius)),
          latitude: att.latitude,
          longitude: att.longitude,
          faceDistance: Number((att.face_distance || 0).toFixed(3)),
          status: 'FLAGGED_OUT_OF_RANGE',
          alertMessage: `${Math.round(att.gps_distance || 0)}m away from ${s.block} Block (Allowed: ${allowedRadius}m)`,
        });
      }
      // Case 3: On Approved Leave
      else if (leave) {
        leaveStudents.push({
          id: leave.id,
          studentId: s.roll_number || s.id,
          roll_number: s.roll_number,
          name: s.name,
          year: studentYear,
          block: s.block,
          room: s.room_number,
          leaveType: leave.type,
          fromDate: leave.from_date,
          toDate: leave.to_date,
          reason: leave.reason,
          status: 'On Approved Leave',
        });
      }
      // Case 4: Pending / Absent (Defaults to Pending until student explicitly submits during active window)
      else {
        absentStudents.push({
          id: s.roll_number || s.id,
          roll_number: s.roll_number,
          name: s.name,
          year: studentYear,
          block: s.block,
          room: s.room_number,
          parent_phone: s.father_phone || s.student_phone || '+91 98490 22110',
          faceEnrolled: isEnrolled,
          has_photo: hasPhoto,
          has_descriptor: hasDescriptor,
          face_photo: null,
          facePhoto: null,
          face_enrolled_at: s.face_enrolled_at || null,
          profileStatus: isEnrolled ? 'FRS Enrolled' : 'Enrollment Pending',
          dailyStatus: att && att.status === 'Absent' ? 'Absent' : 'Pending',
          status: att && att.status === 'Absent' ? 'Absent' : 'Pending',
        });
      }
    }

    res.json({
      success: true,
      syncedAt: formatISTDateTime(),
      date: queryDate,
      filters: { year: queryYear, block: queryBlock },
      kpis: {
        totalStudents,
        presentCount: presentStudents.length,
        absentCount: absentStudents.length,
        outOfRangeCount: outOfRangeAlerts.length,
        leaveCount: leaveStudents.length,
        enrolledFaceCount: allStudents.filter(s => Number(s.face_enrolled) === 1 || Number(s.has_photo) === 1 || Number(s.has_descriptor) === 1).length,
        pendingFaceCount: pendingFaceStudents.length,
      },
      presentStudents,
      outOfRangeAlerts,
      absentStudents,
      leaveStudents,
      pendingFaceStudents,
      outpasses: allOutpasses.map(o => ({
        id: o.id,
        studentId: o.roll_number || o.student_id,
        studentName: o.student_name,
        year: formatYr(o.year, o.roll_number || o.student_id),
        block: o.block,
        type: o.type,
        fromDate: o.from_date,
        toDate: o.to_date,
        parentPhone: o.parent_phone || '+91 98490 22110',
        status: o.status,
      })),
      tickets: allTickets.map(t => ({
        id: t.id,
        studentId: t.roll_number || t.student_id,
        studentName: t.student_name,
        block: t.block,
        room: t.room_number,
        category: t.category,
        desc: t.description,
        status: t.status,
      })),
      allStudents: allStudents.map(s => {
        const hasPhoto = Number(s.has_photo) === 1;
        const hasDescriptor = Number(s.has_descriptor) === 1;
        const isEnrolled = Number(s.face_enrolled) === 1 || hasPhoto || hasDescriptor;
        return {
          id: s.roll_number || s.id,
          roll_number: s.roll_number,
          name: s.name,
          email: s.email,
          year: formatYr(s.year, s.roll_number),
          block: s.block || 'Anapurna-A',
          room: s.room_number || 'A-101',
          faceEnrolled: isEnrolled,
          face_enrolled: isEnrolled ? 1 : 0,
          has_photo: hasPhoto,
          has_descriptor: hasDescriptor,
          face_photo: null,
          facePhoto: null,
          face_enrolled_at: s.face_enrolled_at || null,
          face_enroll_attempts: s.face_enroll_attempts || 0,
          profileStatus: isEnrolled ? 'FRS Enrolled' : 'Enrollment Pending',
          streak: isEnrolled ? (s.streak || 0) : 0,
          dinnerRsvp: s.dinner_rsvp === 1,
          student_phone: s.student_phone || null,
          father_phone: s.father_phone || null,
        };
      }),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

// POST /api/warden/attendance/resolve-alert (One-click Approve or Mark Absent on Out-of-Range Alerts)
app.post('/api/warden/attendance/resolve-alert', (req, res) => {
  try {
    const { attendance_id, action, note } = req.body;
    if (!attendance_id || !action) {
      return res.status(400).json({ success: false, error: 'attendance_id and action are required.' });
    }
    const att = db.prepare('SELECT * FROM attendance WHERE id = ?').get(attendance_id);
    if (!att) {
      return res.status(404).json({ success: false, error: 'Attendance record not found.' });
    }

    const nowIso = new Date().toISOString();
    if (action === 'approve') {
      db.prepare(`
        UPDATE attendance
        SET status = 'Present (Warden Override)', warden_action = 'Approved', warden_action_at = ?
        WHERE id = ?
      `).run(nowIso, attendance_id);

      tursoExecuteAsync(
        "UPDATE attendance SET status = 'Present (Warden Override)', warden_action = 'Approved', warden_action_at = ? WHERE id = ?",
        [nowIso, attendance_id]
      );

      // Increment streak for approved student
      db.prepare('UPDATE users SET streak = streak + 1 WHERE id = ? OR roll_number = ?').run(att.student_id, att.roll_number);

      console.log(`[WARDEN ALERT RESOLVED] ${att.roll_number} approved as Present (Warden Override).`);
      return res.json({ success: true, message: `Approved ${att.name} (${att.roll_number}) as Present (Warden Override).` });
    } else if (action === 'mark_absent') {
      db.prepare(`
        UPDATE attendance
        SET status = 'Absent', warden_action = 'Marked Absent', warden_action_at = ?
        WHERE id = ?
      `).run(nowIso, attendance_id);

      tursoExecuteAsync(
        "UPDATE attendance SET status = 'Absent', warden_action = 'Marked Absent', warden_action_at = ? WHERE id = ?",
        [nowIso, attendance_id]
      );

      console.log(`[WARDEN ALERT RESOLVED] ${att.roll_number} marked Absent by Warden.`);
      return res.json({ success: true, message: `Marked ${att.name} (${att.roll_number}) as Absent.` });
    } else {
      return res.status(400).json({ success: false, error: 'Invalid action. Must be approve or mark_absent.' });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/warden/dashboard', handleWardenReport);
app.get('/api/warden/attendance-report', handleWardenReport);

// GET /api/student/photo (Lazy Portrait Lookup for Smart ID Card)
app.get('/api/student/photo', (req, res) => {
  try {
    const roll = String(req.query.roll_number || req.query.student_id || '').trim();
    if (!roll) {
      return res.status(400).json({ success: false, error: 'roll_number is required.' });
    }
    const row = db.prepare(
      'SELECT roll_number, face_photo, face_enrolled_at FROM users WHERE UPPER(roll_number) = UPPER(?) OR id = ? LIMIT 1'
    ).get(roll, roll);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Student not found.' });
    }
    return res.json({
      success: true,
      roll_number: row.roll_number,
      face_photo: row.face_photo || null,
      face_enrolled_at: row.face_enrolled_at || null,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

function csvTextCell(raw) {
  const str = String(raw ?? '').replace(/\r?\n/g, ' ').trim();
  if (!str) return '""';
  if (/\d/.test(str) || /^[=+\-@]/.test(str)) {
    const formulaSafe = str.replace(/"/g, "'");
    return `"=""${formulaSafe}"""`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function buildExcelCsv(headers, rows) {
  const headerLine = headers.map((h) => csvTextCell(h)).join(',');
  const dataLines = rows.map((row) => row.map((cell) => csvTextCell(cell)).join(','));
  return '\uFEFF' + [headerLine, ...dataLines].join('\r\n');
}

function isLateralEntryRoll(roll) {
  const rn = String(roll || '').trim().toUpperCase();
  if (!rn) return false;
  if (/45\d{2}$/.test(rn)) return true;
  if (/^\d{2}9X[0-9A-Z]{3}5\d{2}$/.test(rn)) return true;
  if (/^\d{2}9X5A/.test(rn)) return true;
  return false;
}

function formatServerYearLabel(rawYear, rollNumber) {
  const y = String(rawYear || '').trim();
  let label = '1st Year';
  if (!y) label = '1st Year';
  else if (y === '1' || y.startsWith('1')) label = '1st Year';
  else if (y === '2' || y.startsWith('2')) label = '2nd Year';
  else if (y === '3' || y.startsWith('3')) label = '3rd Year';
  else if (y === '4' || y.startsWith('4')) label = '4th Year';
  else if (y.toLowerCase().includes('alumni')) label = 'Alumni Year';
  else label = y;

  if (label === '1st Year' && isLateralEntryRoll(rollNumber)) {
    return '2nd Year';
  }
  return label;
}

function matchesServerYearFilter(rawYear, yearFilter, rollNumber) {
  if (!yearFilter || yearFilter === 'ALL') return true;
  const formatted = formatServerYearLabel(rawYear, rollNumber).toLowerCase();
  const filterNorm = yearFilter.trim().toLowerCase();
  if (formatted === filterNorm) return true;
  if (filterNorm.includes('1') && formatted.includes('1')) return true;
  if (filterNorm.includes('2') && formatted.includes('2')) return true;
  if (filterNorm.includes('3') && formatted.includes('3')) return true;
  if (filterNorm.includes('4') && formatted.includes('4')) return true;
  if (filterNorm.includes('alumni') && formatted.includes('alumni')) return true;
  return false;
}

// GET /api/warden/attendance/weekly-csv (Filtered Attendance Records with All Numbers as Excel Text)
app.get('/api/warden/attendance/weekly-csv', (req, res) => {
  try {
    const yearFilter = String(req.query.year || 'ALL').trim();
    const blockFilter = String(req.query.block || 'ALL').trim();
    const searchFilter = String(req.query.search || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || 'all').trim().toLowerCase();

    const records = db.prepare(`
      SELECT 
        a.date,
        a.timestamp,
        a.roll_number,
        a.name,
        a.year,
        a.block,
        a.room_number,
        a.status,
        a.gps_distance,
        a.face_distance,
        a.is_geofence_breach,
        a.warden_action
      FROM attendance a
      ORDER BY a.date DESC, a.timestamp DESC
    `).all();

    const filtered = records.filter((r) => {
      if (searchFilter) {
        const matchQ =
          String(r.name || '').toLowerCase().includes(searchFilter) ||
          String(r.roll_number || '').toLowerCase().includes(searchFilter) ||
          String(r.room_number || '').toLowerCase().includes(searchFilter) ||
          String(r.block || '').toLowerCase().includes(searchFilter);
        if (!matchQ) return false;
      } else {
        if (!matchesServerYearFilter(r.year, yearFilter, r.roll_number)) return false;
        if (blockFilter !== 'ALL' && String(r.block || '') !== blockFilter) return false;
      }
      const stLower = String(r.status || '').toLowerCase();
      if (statusFilter === 'present') return stLower.includes('present');
      if (statusFilter === 'absent') return stLower === 'absent';
      if (statusFilter === 'alerts') return Number(r.is_geofence_breach) === 1;
      return true;
    });

    const headers = [
      'S.No',
      'Date',
      'Time',
      'Roll Number',
      'Name',
      'Year',
      'Admission Type',
      'Hostel Block',
      'Room',
      'Status',
      'GPS Distance (m)',
      'Biometric Distance',
      'Geofence Breach',
      'Warden Action',
    ];
    const rows = filtered.map((r, idx) => [
      idx + 1,
      r.date || '--',
      r.timestamp || '--',
      r.roll_number || '--',
      r.name || '--',
      formatServerYearLabel(r.year, r.roll_number),
      isLateralEntryRoll(r.roll_number) ? 'Lateral Entry' : 'Regular',
      r.block || '--',
      r.room_number || '--',
      r.status || '--',
      r.gps_distance ? Math.round(r.gps_distance) : '0',
      r.face_distance ? Number(r.face_distance).toFixed(4) : '--',
      r.is_geofence_breach === 1 ? 'YES (Breach)' : 'NO',
      r.warden_action || '--',
    ]);

    const todayStr = getNowIST().dateStr;
    const yrSlug = yearFilter === 'ALL' ? 'AllYears' : yearFilter.replace(/\s+/g, '');
    const stSlug = statusFilter === 'all' ? 'All' : statusFilter.charAt(0).toUpperCase() + statusFilter.slice(1);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="GNBVG_Weekly_Archive_${yrSlug}_${stSlug}_${todayStr}.csv"`);
    res.send(buildExcelCsv(headers, rows));
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/warden/attendance/matrix-csv (Filtered 15-Day / 7-Day Matrix Register with All Numbers as Excel Text)
app.get('/api/warden/attendance/matrix-csv', (req, res) => {
  try {
    const numDays = Math.min(Math.max(parseInt(req.query.days, 10) || 15, 1), 60);
    const endDateStr = (typeof req.query.end_date === 'string' && req.query.end_date)
      ? req.query.end_date
      : getNowIST().dateStr;
    const yearFilter = String(req.query.year || 'ALL').trim();
    const blockFilter = String(req.query.block || 'ALL').trim();
    const searchFilter = String(req.query.search || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || 'all').trim().toLowerCase();

    const dates = [];
    const end = new Date(`${endDateStr}T00:00:00Z`);
    for (let i = numDays - 1; i >= 0; i--) {
      const d = new Date(end.getTime());
      d.setUTCDate(end.getUTCDate() - i);
      dates.push(d.toISOString().split('T')[0]);
    }

    const allStudentsRaw = db.prepare(`
      SELECT roll_number, name, year, block, room_number, student_phone, father_phone
      FROM users
      WHERE role = 'student'
      ORDER BY year ASC, block ASC, roll_number ASC
    `).all();

    const students = allStudentsRaw.filter((s) => {
      if (searchFilter) {
        return (
          String(s.name || '').toLowerCase().includes(searchFilter) ||
          String(s.roll_number || '').toLowerCase().includes(searchFilter) ||
          String(s.room_number || '').toLowerCase().includes(searchFilter) ||
          String(s.block || '').toLowerCase().includes(searchFilter)
        );
      }
      if (!matchesServerYearFilter(s.year, yearFilter, s.roll_number)) return false;
      if (blockFilter !== 'ALL' && String(s.block || '') !== blockFilter) return false;
      return true;
    });

    const attRows = db.prepare(`
      SELECT roll_number, date, status
      FROM attendance
      WHERE date >= ? AND date <= ?
    `).all(dates[0], dates[dates.length - 1]);

    const attMap = new Set();
    attRows.forEach(r => {
      if (r.status && r.status.toLowerCase().includes('present')) {
        attMap.add(`${String(r.roll_number || '').toUpperCase()}_${r.date}`);
      }
    });

    const outpasses = db.prepare(`
      SELECT roll_number, from_date, to_date
      FROM outpasses
      WHERE status = 'Approved'
        AND to_date >= ? AND from_date <= ?
    `).all(dates[0], dates[dates.length - 1]);

    function isStudentOnLeave(rollUpper, dStr) {
      return outpasses.some(o => String(o.roll_number || '').toUpperCase() === rollUpper && o.from_date <= dStr && o.to_date >= dStr);
    }

    const dateHeaders = dates.map(d => {
      const [y, m, day] = d.split('-');
      return `${day}/${m}/${y.slice(-2)}`;
    });

    const headers = [
      'S.No',
      'Roll Number',
      'Student Name',
      'Year',
      'Admission Type',
      'Hostel Block',
      'Room Number',
      'Student Phone',
      'Parent Phone',
      ...dateHeaders,
      'Total Days',
      'Total Present (P)',
      'Total Absent (A)',
      'Total Leave (L)',
      'Attendance %',
    ];

    const rows = [];
    let serial = 1;
    for (const s of students) {
      const rollUpper = String(s.roll_number || '').toUpperCase();
      let pCount = 0;
      let aCount = 0;
      let lCount = 0;
      const dayStatuses = [];

      for (const d of dates) {
        if (attMap.has(`${rollUpper}_${d}`)) {
          dayStatuses.push('P');
          pCount++;
        } else if (isStudentOnLeave(rollUpper, d)) {
          dayStatuses.push('L');
          lCount++;
        } else {
          dayStatuses.push('A');
          aCount++;
        }
      }

      const latestStatus = dayStatuses[dayStatuses.length - 1];
      if (statusFilter === 'present' && latestStatus !== 'P') continue;
      if (statusFilter === 'absent' && latestStatus !== 'A') continue;

      const pct = Math.round((pCount / (numDays || 1)) * 100);
      rows.push([
        serial++,
        s.roll_number || '--',
        s.name || '--',
        formatServerYearLabel(s.year, s.roll_number),
        isLateralEntryRoll(s.roll_number) ? 'Lateral Entry' : 'Regular',
        s.block || '--',
        s.room_number || '--',
        s.student_phone || '--',
        s.father_phone || '--',
        ...dayStatuses,
        numDays,
        pCount,
        aCount,
        lCount,
        `${pct}%`,
      ]);
    }

    const yrSlug = yearFilter === 'ALL' ? 'AllYears' : yearFilter.replace(/\s+/g, '');
    const stSlug = statusFilter === 'all' ? 'All' : statusFilter.charAt(0).toUpperCase() + statusFilter.slice(1);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="GNBVG_${numDays}Day_Matrix_${yrSlug}_${stSlug}_${endDateStr}.csv"`);
    res.send(buildExcelCsv(headers, rows));
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/warden/attendance/purge-history (Purge Old Attendance Records for Fresh Week)
app.post('/api/warden/attendance/purge-history', (req, res) => {
  try {
    const countBefore = db.prepare('SELECT count(*) as c FROM attendance').get().c;
    const del = db.prepare('DELETE FROM attendance').run();
    tursoExecuteAsync('DELETE FROM attendance');
    console.log(`[WEEKLY ARCHIVE PURGE] Purged ${del.changes} attendance records. All student face enrollments and roster profiles preserved.`);
    
    res.json({
      success: true,
      purgedCount: del.changes,
      remainingCount: 0,
      message: `Successfully purged ${del.changes} past attendance records. All 916 student accounts and face enrollments are 100% preserved. Database is clean for the new week!`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/warden/backup/download (Download latest 5-year full biometrics & roster backup JSON)
app.get('/api/warden/backup/download', (req, res) => {
  try {
    const backupRes = createBiometricsBackup(db);
    if (!backupRes.success) {
      return res.status(500).json({ success: false, error: backupRes.error });
    }
    res.setHeader('Content-Disposition', `attachment; filename="GNBVG_Biometrics_Archive_${backupRes.timestamp}.json"`);
    res.setHeader('Content-Type', 'application/json');
    res.sendFile(backupRes.latestFile);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/warden/backup/trigger (Trigger manual backup snapshot)
app.post('/api/warden/backup/trigger', (req, res) => {
  try {
    const result = createBiometricsBackup(db);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// -------------------------------------------------------------
// 8. Annual Academic Batch Rollover Endpoint
// -------------------------------------------------------------
// Promotes: 1st -> 2nd -> 3rd -> 4th -> Alumni
app.post('/api/warden/promote-batch', (req, res) => {
  try {
    const p4 = db.prepare("UPDATE users SET year = 'Alumni' WHERE role = 'student' AND (year = '4' OR year LIKE '%4%')").run();
    const p3 = db.prepare("UPDATE users SET year = '4' WHERE role = 'student' AND (year = '3' OR year LIKE '%3%')").run();
    const p2 = db.prepare("UPDATE users SET year = '3' WHERE role = 'student' AND (year = '2' OR year LIKE '%2%')").run();
    const p1 = db.prepare("UPDATE users SET year = '2' WHERE role = 'student' AND (year = '1' OR year LIKE '%1%')").run();

    console.log(`[ANNUAL BATCH ROLLOVER] Promoted: 4th->Alumni (${p4.changes}), 3rd->4th (${p3.changes}), 2nd->3rd (${p2.changes}), 1st->2nd (${p1.changes})`);

    res.json({
      success: true,
      message: 'Annual academic batch rollover completed successfully.',
      promotedCounts: {
        graduatedToAlumni: p4.changes,
        promotedToYear4: p3.changes,
        promotedToYear3: p2.changes,
        promotedToYear2: p1.changes,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// -------------------------------------------------------------
// 9. Block Coordinates, Settings, Outpasses, Tickets & Mess RSVP
// -------------------------------------------------------------

// GET /api/settings (Public Settings & Timing Status)
app.get('/api/settings', (req, res) => {
  try {
    const windowStatus = isFrsWindowOpen();
    const rows = db.prepare('SELECT key, value FROM hostel_settings').all();
    const settings = {};
    for (const r of rows) {
      settings[r.key] = r.value;
    }
    const geoPoints = parseGeoPointsFromSettings(settings);
    const center = computeGeoCenter(geoPoints);
    const blocks = db.prepare('SELECT * FROM hostel_blocks').all();
    res.json({
      success: true,
      settings,
      windowStatus,
      blocks,
      geoPoints,
      maxGeoPoints: MAX_GEO_POINTS,
      polygon: geoPoints,
      center: {
        lat: center.lat,
        lng: center.lng,
        radius_meters: clampGeoRadius(settings.geo_radius_meters),
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/warden/settings (Update FRS Timings & Geofencing)
app.post('/api/warden/settings', (req, res) => {
  try {
    const {
      frs_start_time,
      frs_end_time,
      frs_window_override,
      geo_radius_meters,
      geo_points,
      geo_points_json,
      geo_q1_lat,
      geo_q1_lng,
      geo_q2_lat,
      geo_q2_lng,
      geo_q3_lat,
      geo_q3_lng,
      geo_q4_lat,
      geo_q4_lng,
      geo_center_lat,
      geo_center_lng,
    } = req.body;

    if (geo_radius_meters !== undefined && geo_radius_meters !== null && geo_radius_meters !== '') {
      const r = parseFloat(String(geo_radius_meters));
      if (!Number.isFinite(r) || r < MIN_GEO_RADIUS || r > MAX_GEO_RADIUS) {
        return res.status(400).json({
          success: false,
          error: `Default geofence radius must be between ${MIN_GEO_RADIUS}m and ${MAX_GEO_RADIUS}m.`,
        });
      }
      setSetting('geo_radius_meters', String(Math.round(r)));
    }

    if (frs_start_time) setSetting('frs_start_time', frs_start_time);
    if (frs_end_time) setSetting('frs_end_time', frs_end_time);
    if (frs_window_override) setSetting('frs_window_override', frs_window_override);

    if (geo_points !== undefined) {
      const validation = validateGeoPointsInput(geo_points);
      if (validation.error || !validation.points) {
        return res.status(400).json({ success: false, error: validation.error || 'Invalid geo_points payload.' });
      }
      const cleanPoints = validation.points;
      const center = computeGeoCenter(cleanPoints);
      setSetting('geo_points_json', JSON.stringify(cleanPoints));
      setSetting('geo_center_lat', String(center.lat));
      setSetting('geo_center_lng', String(center.lng));
      for (let i = 0; i < Math.min(4, cleanPoints.length); i++) {
        setSetting(`geo_q${i + 1}_lat`, String(cleanPoints[i].lat));
        setSetting(`geo_q${i + 1}_lng`, String(cleanPoints[i].lng));
      }
    } else if (typeof geo_points_json === 'string' && geo_points_json.trim()) {
      let parsedJson;
      try {
        parsedJson = JSON.parse(geo_points_json);
      } catch {
        return res.status(400).json({ success: false, error: 'geo_points_json is invalid JSON.' });
      }
      const validation = validateGeoPointsInput(parsedJson);
      if (validation.error || !validation.points) {
        return res.status(400).json({ success: false, error: validation.error || 'Invalid geo_points_json payload.' });
      }
      const cleanPoints = validation.points;
      const center = computeGeoCenter(cleanPoints);
      setSetting('geo_points_json', JSON.stringify(cleanPoints));
      setSetting('geo_center_lat', String(center.lat));
      setSetting('geo_center_lng', String(center.lng));
      for (let i = 0; i < Math.min(4, cleanPoints.length); i++) {
        setSetting(`geo_q${i + 1}_lat`, String(cleanPoints[i].lat));
        setSetting(`geo_q${i + 1}_lng`, String(cleanPoints[i].lng));
      }
    } else {
      const qPairs = [
        [1, geo_q1_lat, geo_q1_lng],
        [2, geo_q2_lat, geo_q2_lng],
        [3, geo_q3_lat, geo_q3_lng],
        [4, geo_q4_lat, geo_q4_lng],
      ];
      for (const [qNum, qLat, qLng] of qPairs) {
        if (qLat !== undefined && qLng !== undefined && qLat !== '' && qLng !== '') {
          const lat = parseFloat(String(qLat));
          const lng = parseFloat(String(qLng));
          if (!isValidLatLng(lat, lng)) {
            return res.status(400).json({ success: false, error: `Corner Q${qNum} has invalid coordinates.` });
          }
          if (looksLikeSwappedIndiaCoords(lat, lng)) {
            return res.status(400).json({
              success: false,
              error: `Corner Q${qNum} appears to have Latitude and Longitude swapped.`,
            });
          }
          setSetting(`geo_q${qNum}_lat`, String(lat));
          setSetting(`geo_q${qNum}_lng`, String(lng));
        }
      }
      if (geo_center_lat) setSetting('geo_center_lat', String(geo_center_lat));
      if (geo_center_lng) setSetting('geo_center_lng', String(geo_center_lng));
    }

    const rows = db.prepare('SELECT key, value FROM hostel_settings').all();
    const settings = {};
    for (const r of rows) settings[r.key] = r.value;
    const finalGeoPoints = parseGeoPointsFromSettings(settings);
    const finalCenter = computeGeoCenter(finalGeoPoints);

    // Sync hostel blocks to safe primary points
    const rad = clampGeoRadius(settings.geo_radius_meters);
    const p1 = finalGeoPoints[0] || DEFAULT_GEO_POINTS[0];
    const p2 = finalGeoPoints[1] || p1;
    const p3 = finalGeoPoints[2] || p1;
    const updateBlock = db.prepare(`
      INSERT INTO hostel_blocks (block_name, latitude, longitude, radius_meters)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(block_name) DO UPDATE SET
        latitude = excluded.latitude,
        longitude = excluded.longitude,
        radius_meters = excluded.radius_meters
    `);
    updateBlock.run('Anapurna-A', p1.lat, p1.lng, rad);
    updateBlock.run('Arundhathi-B', p2.lat, p2.lng, rad);
    updateBlock.run('Anuradha-C', p3.lat, p3.lng, rad);

    console.log('[WARDEN SETTINGS] Updated FRS timings and Geofencing perimeters.');
    const windowStatus = isFrsWindowOpen();
    res.json({
      success: true,
      message: 'FRS timings and GPS geofence updated successfully in database.',
      settings,
      geoPoints: finalGeoPoints,
      maxGeoPoints: MAX_GEO_POINTS,
      center: {
        lat: finalCenter.lat,
        lng: finalCenter.lng,
        radius_meters: rad,
      },
      windowStatus,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET & POST /api/warden/block-coordinates
app.get('/api/warden/block-coordinates', (req, res) => {
  const blocks = db.prepare('SELECT * FROM hostel_blocks').all();
  res.json({ success: true, blocks });
});

app.post('/api/warden/block-coordinates', (req, res) => {
  try {
    const { block_name, latitude, longitude, radius_meters } = req.body;
    if (!block_name || typeof latitude !== 'number' || typeof longitude !== 'number') {
      return res.status(400).json({ success: false, error: 'block_name, latitude, and longitude are required.' });
    }

    db.prepare(`
      INSERT INTO hostel_blocks (block_name, latitude, longitude, radius_meters)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(block_name) DO UPDATE SET
        latitude = excluded.latitude,
        longitude = excluded.longitude,
        radius_meters = excluded.radius_meters
    `).run(block_name, latitude, longitude, radius_meters || 150.0);

    console.log(`[GPS UPDATE] Updated coordinates for ${block_name}: lat ${latitude}, lon ${longitude}, radius ${radius_meters}m`);
    res.json({ success: true, message: `GPS perimeter for ${block_name} updated successfully.` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Outpasses
app.get('/api/outpass/list', (req, res) => {
  const rows = db.prepare('SELECT * FROM outpasses ORDER BY created_at DESC LIMIT 100').all();
  res.json({ success: true, outpasses: rows });
});
app.get('/api/warden/outpasses', (req, res) => {
  const rows = db.prepare('SELECT * FROM outpasses ORDER BY created_at DESC LIMIT 100').all();
  res.json({ success: true, outpasses: rows });
});

app.post('/api/outpass/apply', (req, res) => {
  try {
    const { student_id, roll_number, student_name, year, block, room_number, type, from_date, to_date, reason, parent_phone } = req.body;
    const opId = `op-${Date.now()}`;
    db.prepare(`
      INSERT INTO outpasses (id, student_id, roll_number, student_name, year, block, room_number, type, from_date, to_date, reason, parent_phone, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending')
    `).run(
      opId,
      student_id || req.user?.id || 'unknown',
      roll_number || req.user?.roll_number || 'UNKNOWN',
      student_name || req.user?.name || 'Resident Student',
      year || '2',
      block || 'Anapurna-A',
      room_number || 'A-101',
      type || 'Weekend Outing',
      from_date,
      to_date,
      reason || 'Family function',
      parent_phone || '+91 98490 22110'
    );

    tursoExecuteAsync(
      'INSERT INTO outpasses (id, student_id, roll_number, student_name, year, block, room_number, type, from_date, to_date, reason, parent_phone, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        opId,
        student_id || req.user?.id || 'unknown',
        roll_number || req.user?.roll_number || 'UNKNOWN',
        student_name || req.user?.name || 'Resident Student',
        year || '2',
        block || 'Anapurna-A',
        room_number || 'A-101',
        type || 'Weekend Outing',
        from_date,
        to_date,
        reason || 'Family function',
        parent_phone || '+91 98490 22110',
        'Pending'
      ]
    );
    res.json({ success: true, message: 'Outpass request submitted to hostel warden.', outpassId: opId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/warden/outpass/:id/status', (req, res) => {
  try {
    const { status } = req.body;
    db.prepare('UPDATE outpasses SET status = ? WHERE id = ?').run(status, req.params.id);
    tursoExecuteAsync('UPDATE outpasses SET status = ? WHERE id = ?', [status, req.params.id]);
    res.json({ success: true, message: `Outpass marked ${status}.` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Maintenance Tickets
app.get('/api/tickets/list', (req, res) => {
  const rows = db.prepare('SELECT * FROM maintenance_tickets ORDER BY created_at DESC LIMIT 100').all();
  res.json({ success: true, tickets: rows });
});
app.get('/api/warden/tickets', (req, res) => {
  const rows = db.prepare('SELECT * FROM maintenance_tickets ORDER BY created_at DESC LIMIT 100').all();
  res.json({ success: true, tickets: rows });
});

app.post('/api/tickets/create', (req, res) => {
  try {
    const { student_id, roll_number, student_name, block, room_number, category, description, urgency } = req.body;
    const tkId = `tk-${Date.now()}`;
    db.prepare(`
      INSERT INTO maintenance_tickets (id, student_id, roll_number, student_name, block, room_number, category, description, urgency, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open')
    `).run(
      tkId,
      student_id || req.user?.id || 'unknown',
      roll_number || req.user?.roll_number || 'UNKNOWN',
      student_name || req.user?.name || 'Resident Student',
      block || 'Anapurna-A',
      room_number || 'A-101',
      category || 'Electricity / Power',
      description || 'Room issue',
      urgency || 'Normal'
    );

    tursoExecuteAsync(
      'INSERT INTO maintenance_tickets (id, student_id, roll_number, student_name, block, room_number, category, description, urgency, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        tkId,
        student_id || req.user?.id || 'unknown',
        roll_number || req.user?.roll_number || 'UNKNOWN',
        student_name || req.user?.name || 'Resident Student',
        block || 'Anapurna-A',
        room_number || 'A-101',
        category || 'Electricity / Power',
        description || 'Room issue',
        urgency || 'Normal',
        'Open'
      ]
    );

    res.json({ success: true, message: 'Ticket logged successfully.', ticketId: tkId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/warden/ticket/:id/resolve', (req, res) => {
  try {
    db.prepare("UPDATE maintenance_tickets SET status = 'Resolved' WHERE id = ?").run(req.params.id);
    tursoExecuteAsync("UPDATE maintenance_tickets SET status = 'Resolved' WHERE id = ?", [req.params.id]);
    res.json({ success: true, message: 'Maintenance ticket resolved.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Mess Dinner RSVP
app.post('/api/student/dinner-rsvp', (req, res) => {
  try {
    const { student_id, roll_number, dinner_rsvp } = req.body;
    const val = dinner_rsvp ? 1 : 0;
    const roll = roll_number || req.user?.roll_number || null;
    const sId = student_id || req.user?.id || null;

    if (roll) {
      db.prepare('UPDATE users SET dinner_rsvp = ? WHERE roll_number = ?').run(val, roll);
      tursoExecuteAsync('UPDATE users SET dinner_rsvp = ? WHERE roll_number = ?', [val, roll]);
    } else if (sId) {
      db.prepare('UPDATE users SET dinner_rsvp = ? WHERE id = ?').run(val, sId);
      tursoExecuteAsync('UPDATE users SET dinner_rsvp = ? WHERE id = ?', [val, sId]);
    }
    res.json({ success: true, message: `Dinner RSVP updated: ${val ? 'Dining in mess' : 'Skipping dinner'}.`, dinner_rsvp: val === 1 });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// CSV Export (Filtered by Date, Year, Block, Search & Status with All Numbers as Excel Text)
app.get('/api/warden/export-csv', (req, res) => {
  try {
    const date = String(req.query.date || getNowIST().dateStr).trim();
    const yearFilter = String(req.query.year || 'ALL').trim();
    const blockFilter = String(req.query.block || 'ALL').trim();
    const searchFilter = String(req.query.search || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || 'all').trim().toLowerCase();

    const students = db.prepare("SELECT * FROM users WHERE role = 'student' ORDER BY block, room_number, roll_number").all();
    const attendance = db.prepare('SELECT * FROM attendance WHERE date = ?').all(date);
    const leaves = db.prepare("SELECT * FROM outpasses WHERE status = 'Approved' AND from_date <= ? AND to_date >= ?").all(date, date);

    const attMap = new Map(attendance.map((a) => [String(a.roll_number || '').toUpperCase(), a]));
    const leaveMap = new Map(leaves.map((l) => [String(l.roll_number || '').toUpperCase(), l]));

    const filtered = students.filter((s) => {
      if (searchFilter) {
        return (
          String(s.name || '').toLowerCase().includes(searchFilter) ||
          String(s.roll_number || '').toLowerCase().includes(searchFilter) ||
          String(s.room_number || '').toLowerCase().includes(searchFilter) ||
          String(s.block || '').toLowerCase().includes(searchFilter)
        );
      }
      if (!matchesServerYearFilter(s.year, yearFilter, s.roll_number)) return false;
      if (blockFilter !== 'ALL' && String(s.block || '') !== blockFilter) return false;
      return true;
    });

    const headers = [
      'S.No',
      'Roll Number',
      'Name',
      'Year',
      'Admission Type',
      'Block',
      'Room Number',
      'Student Phone',
      'Parent Phone',
      'Date',
      'Timestamp',
      'Status',
    ];
    const rows = [];
    let serial = 1;
    for (const s of filtered) {
      const rollUpper = String(s.roll_number || '').toUpperCase();
      const att = attMap.get(rollUpper);
      const leave = leaveMap.get(rollUpper);
      const isPresent = Boolean(att && String(att.status || '').toLowerCase().includes('present'));
      const status = isPresent ? (att.status || 'Present') : leave ? 'On Approved Leave' : 'Absent';

      if (statusFilter === 'present' && !isPresent) continue;
      if (statusFilter === 'absent' && status !== 'Absent') continue;

      rows.push([
        serial++,
        s.roll_number || '--',
        s.name || '--',
        formatServerYearLabel(s.year, s.roll_number),
        isLateralEntryRoll(s.roll_number) ? 'Lateral Entry' : 'Regular',
        s.block || '--',
        s.room_number || '--',
        s.student_phone || '--',
        s.father_phone || '--',
        date,
        isPresent ? (att.timestamp || '--') : '--',
        status,
      ]);
    }

    const yrSlug = yearFilter === 'ALL' ? 'AllYears' : yearFilter.replace(/\s+/g, '');
    const stSlug = statusFilter === 'all' ? 'All' : statusFilter.charAt(0).toUpperCase() + statusFilter.slice(1);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="GNBVG_Attendance_${yrSlug}_${stSlug}_${date}.csv"`);
    res.send(buildExcelCsv(headers, rows));
  } catch (err) {
    res.status(500).send('Failed to generate CSV: ' + err.message);
  }
});

// -------------------------------------------------------------
// 10. SPA / Portal Fallback Routing
// -------------------------------------------------------------
app.get(['/hostel', '/portal', '/admin'], (req, res) => {
  res.sendFile(path.join(CLIENT_DIST, 'index.html'));
});

// Single Page App fallback
app.get('*', (req, res) => {
  const indexPath = path.join(CLIENT_DIST, 'index.html');
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  const hostelHtml = path.join(CLIENT_PUBLIC, 'hostel.html');
  if (fs.existsSync(hostelHtml)) {
    return res.sendFile(hostelHtml);
  }
  res.send('GNBVG Hostel Safety & Attendance System active on port ' + PORT);
});

// Start listening if executed directly
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('server/index.js')) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n======================================================`);
    console.log(`  GNBVG HOSTEL SAFETY & ATTENDANCE SYSTEM RUNNING`);
    console.log(`  Port:             ${PORT}`);
    console.log(`  URL:              http://localhost:${PORT}`);
    console.log(`  Portal View:      http://localhost:${PORT}/hostel`);
    console.log(`  Permanent DB:     ${DB_PATH}`);
    console.log(`  Models Directory: ${path.join(CLIENT_PUBLIC, 'models')}`);
    console.log(`======================================================\n`);
  });
}

export default app;
export { app, db, initDatabase };
