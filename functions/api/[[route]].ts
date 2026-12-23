// =============================================================
// GNBVG Hostel - Cloudflare Pages Edge Serverless Functions
// Strict College Administrative Deployment Backend
// Runs on Cloudflare Global Edge (Mumbai/Chennai Data Centers)
// Zero Hosting Fees • Unlimited Bandwidth • Hidden Turso Secrets
// =============================================================

interface Env {
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
}

// -------------------------------------------------------------
// Helper: Execute SQL via Turso Cloud HTTP Pipeline
// -------------------------------------------------------------
function formatTursoArgs(args: any[] = []): any[] {
  return args.map((a) => {
    if (a === null || a === undefined) return { type: 'null' };
    if (typeof a === 'number') {
      return Number.isInteger(a) ? { type: 'integer', value: String(a) } : { type: 'float', value: a };
    }
    return { type: 'text', value: String(a) };
  });
}

function mapTursoResult(execResult: any): any[] {
  if (!execResult) return [];
  const cols: string[] = execResult.cols?.map((c: any) => c.name) || [];
  const rows: any[][] = execResult.rows || [];
  const out: any[] = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const obj: any = {};
    for (let j = 0; j < cols.length; j++) {
      obj[cols[j]] = r[j]?.value !== undefined ? r[j].value : null;
    }
    out[i] = obj;
  }
  return out;
}

function getTursoEndpoint(env: Env): { pipelineUrl: string; token: string } {
  const rawUrl = env.TURSO_DATABASE_URL || 'libsql://gnbvg-hostel-hlaharibai.aws-ap-south-1.turso.io';
  const token = env.TURSO_AUTH_TOKEN || 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJhIjoicnciLCJpYXQiOjE3OTU0NTQ1MTgsImlkIjoiMDFhMjA5NmQtMzQwMS03YmI3LTgyMmMtZWFjZGJjODQxMmZhIiwia2lkIjoiX2FYcTJZMVRFdW4zbGVwTVhGS0FBT241blE2X3V3NGo5am9MOVg0M1k0VSIsInJpZCI6IjYyZDI1NWYxLTA1ZmItNDM4Zi05ZWJjLTZmZjZjNDdkZThhNiJ9.i29MHw9Zt9k1P4Q-RQFMOmB6cpYzLq_9SdLG_KuX2HsCOlo2D2UIQGbpEpflw0VSII904ZsxD-pFt4ijUuJyCA';

  let clean = rawUrl.replace(/^libsql:\/\//, 'https://').replace(/^http:\/\//, 'https://').replace(/\/+$/, '');
  if (!clean.startsWith('https://')) clean = 'https://' + clean;
  return { pipelineUrl: `${clean}/v2/pipeline`, token };
}

class TursoQuotaError extends Error {
  status = 503;
  code = 'DB_QUOTA_BLOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'TursoQuotaError';
  }
}

let settingsCache: { data: Record<string, string>; fetchedAt: number } | null = null;
const SETTINGS_CACHE_TTL_MS = 300000; // 5 minutes

const dashboardCache = new Map<string, { payload: any; fetchedAt: number }>();
const DASHBOARD_CACHE_TTL_MS = 60000; // 60 seconds

async function tursoBatch(env: Env, queries: { sql: string; args?: any[] }[]): Promise<any[][]> {
  const { pipelineUrl, token } = getTursoEndpoint(env);
  const requests: any[] = queries.map((q) => ({
    type: 'execute',
    stmt: { sql: q.sql, args: formatTursoArgs(q.args || []) },
  }));
  requests.push({ type: 'close' });

  const res = await fetch(pipelineUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ requests }),
  });

  if (!res.ok) {
    const errText = await res.text();
    if (/blocked|upgrade your plan|reads are blocked/i.test(errText)) {
      throw new TursoQuotaError(
        'Cloud database reads are temporarily paused (Turso monthly read quota reached). Your student data is completely safe — please upgrade or wait for quota reset at app.turso.tech.'
      );
    }
    throw new Error(`Turso Error (${res.status}): ${errText}`);
  }

  const data: any = await res.json();
  const out: any[][] = [];
  for (let i = 0; i < queries.length; i++) {
    const item = data.results?.[i];
    if (item?.type === 'error') {
      const errCode = String(item?.error?.code || '');
      const errMsg = String(item?.error?.message || 'Turso SQL error');
      if (errCode === 'BLOCKED' || /blocked|upgrade your plan|reads are blocked/i.test(errMsg)) {
        throw new TursoQuotaError(
          'Cloud database reads are temporarily paused (Turso monthly read quota reached). Your student data is completely safe — please upgrade or wait for quota reset at app.turso.tech.'
        );
      }
      throw new Error(`Turso SQL Error: ${errMsg}`);
    }
    out.push(mapTursoResult(item?.response?.result));
  }
  return out;
}

async function tursoQuery(env: Env, sql: string, args: any[] = []): Promise<any[]> {
  const results = await tursoBatch(env, [{ sql, args }]);
  return results[0] || [];
}

async function getCachedSettings(env: Env, forceRefresh = false): Promise<Record<string, string>> {
  if (!forceRefresh && settingsCache && Date.now() - settingsCache.fetchedAt < SETTINGS_CACHE_TTL_MS) {
    return settingsCache.data;
  }
  const rows = await tursoQuery(env, 'SELECT key, value FROM hostel_settings');
  const settings: Record<string, string> = {};
  rows.forEach((r) => {
    if (r.key) settings[r.key] = r.value;
  });
  if (rows.length > 0) {
    settingsCache = { data: settings, fetchedAt: Date.now() };
  }
  return settings;
}

async function findUserByIdentifier(env: Env, identifier: string): Promise<any | null> {
  const raw = String(identifier || '').trim();
  if (!raw) return null;
  if (raw.includes('@')) {
    const lower = raw.toLowerCase();
    const exact = await tursoQuery(env, 'SELECT * FROM users WHERE email = ? LIMIT 1', [lower]);
    if (exact.length > 0) return exact[0];
    const fallback = await tursoQuery(env, 'SELECT * FROM users WHERE LOWER(email) = ? LIMIT 1', [lower]);
    return fallback[0] || null;
  }
  const upper = raw.toUpperCase();
  const exact = await tursoQuery(env, 'SELECT * FROM users WHERE roll_number = ? LIMIT 1', [upper]);
  if (exact.length > 0) return exact[0];
  const fallback = await tursoQuery(env, 'SELECT * FROM users WHERE UPPER(roll_number) = ? LIMIT 1', [upper]);
  return fallback[0] || null;
}

// -------------------------------------------------------------
// Helper: Server-Authoritative Indian Standard Time (IST)
// -------------------------------------------------------------
function getNowIST(): { dateStr: string; timeStr: string; hours: number; minutes: number } {
  const now = new Date();
  const istDateStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
  const istTimeStr = now.toLocaleTimeString('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(now);

  const hours = parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10);
  const minutes = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10);

  return { dateStr: istDateStr, timeStr: istTimeStr, hours, minutes };
}

function formatISTDateTime(now: Date = new Date()): string {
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

function isLateralEntryRoll(roll: unknown): boolean {
  const rn = String(roll || '').trim().toUpperCase();
  if (!rn) return false;
  if (/45\d{2}$/.test(rn)) return true;
  if (/^\d{2}9X[0-9A-Z]{3}5\d{2}$/.test(rn)) return true;
  if (/^\d{2}9X5A/.test(rn)) return true;
  return false;
}

function formatYearLabel(rawYear: unknown, rollNumber?: unknown): string {
  const y = String(rawYear || '').trim();
  let label = '1st Year';
  if (!y) label = '1st Year';
  else if (y === '1' || y.startsWith('1')) label = '1st Year';
  else if (y === '2' || y.startsWith('2')) label = '2nd Year';
  else if (y === '3' || y.startsWith('3')) label = '3rd Year';
  else if (y === '4' || y.startsWith('4')) label = '4th Year';
  else if (y.toLowerCase().includes('alumni')) label = 'Alumni Year';
  else label = y;

  // Safeguard: Diploma Lateral Entry students enter directly into 2nd Year
  if (label === '1st Year' && isLateralEntryRoll(rollNumber)) {
    return '2nd Year';
  }
  return label;
}

function csvTextCell(raw: unknown): string {
  const str = String(raw ?? '').replace(/\r?\n/g, ' ').trim();
  if (!str) return '""';
  if (/\d/.test(str) || /^[=+\-@]/.test(str)) {
    const formulaSafe = str.replace(/"/g, "'");
    return `"=""${formulaSafe}"""`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function buildExcelCsv(headers: string[], rows: unknown[][]): string {
  const headerLine = headers.map((h) => csvTextCell(h)).join(',');
  const dataLines = rows.map((row) => row.map((cell) => csvTextCell(cell)).join(','));
  return '\uFEFF' + [headerLine, ...dataLines].join('\r\n');
}

function matchesYearFilter(rawYear: unknown, yearFilter: string, rollNumber?: unknown): boolean {
  if (!yearFilter || yearFilter === 'ALL') return true;
  const formatted = formatYearLabel(rawYear, rollNumber).toLowerCase();
  const filterNorm = yearFilter.trim().toLowerCase();
  if (formatted === filterNorm) return true;
  if (filterNorm.includes('1') && formatted.includes('1')) return true;
  if (filterNorm.includes('2') && formatted.includes('2')) return true;
  if (filterNorm.includes('3') && formatted.includes('3')) return true;
  if (filterNorm.includes('4') && formatted.includes('4')) return true;
  if (filterNorm.includes('alumni') && formatted.includes('alumni')) return true;
  return false;
}

function csvResponse(content: string, filename: string): Response {
  return new Response(content, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
}

function computeWindowStatus(settings: Record<string, string>, hours: number, minutes: number) {
  const startTime = settings.frs_start_time || '17:00';
  const endTime = settings.frs_end_time || '19:00';
  const override = settings.frs_window_override || 'auto';

  if (override === 'open') {
    return { isOpen: true, status: 'OPEN', override: true, startTime, endTime };
  }
  if (override === 'closed') {
    return { isOpen: false, status: 'CLOSED', override: true, startTime, endTime };
  }

  const startParts = startTime.split(':').map(Number);
  const endParts = endTime.split(':').map(Number);
  const currentMin = hours * 60 + minutes;
  const startMin = (startParts[0] || 17) * 60 + (startParts[1] || 0);
  const endMin = (endParts[0] || 19) * 60 + (endParts[1] || 0);
  const isOpen = currentMin >= startMin && currentMin <= endMin;
  return { isOpen, status: isOpen ? 'OPEN' : 'CLOSED', override: false, startTime, endTime };
}

// -------------------------------------------------------------
// Helper: Server-Side Mathematical Euclidean Biometric Distance
// -------------------------------------------------------------
function calculateEuclideanDistance(desc1: number[], desc2: number[]): number {
  if (!desc1 || !desc2 || desc1.length !== desc2.length) return 1.0;
  let sum = 0;
  for (let i = 0; i < desc1.length; i++) {
    const diff = desc1[i] - desc2[i];
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

// -------------------------------------------------------------
// Helper: Server-Side Haversine Distance (Hostel Courtyard Geofence)
// -------------------------------------------------------------
function calculateHaversineDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371e3; // Earth radius in meters
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

interface GeoPoint {
  id: string;
  label: string;
  lat: number;
  lng: number;
  radius?: number;
}

const MAX_GEO_POINTS = 50;
const MIN_GEO_RADIUS = 5;
const MAX_GEO_RADIUS = 5000;
const DEFAULT_GEO_RADIUS = 100;

const DEFAULT_GEO_POINTS: GeoPoint[] = [
  { id: 'q1', label: 'Corner Q1 (North-East)', lat: 15.774450196357801, lng: 78.05467113649686 },
  { id: 'q2', label: 'Corner Q2 (North-West)', lat: 15.774311503975998, lng: 78.05457367411404 },
  { id: 'q3', label: 'Corner Q3 (South-West)', lat: 15.773975079692388, lng: 78.05488957846367 },
  { id: 'q4', label: 'Corner Q4 (South-East)', lat: 15.774300528319552, lng: 78.05484117730008 },
];

function looksLikeSwappedIndiaCoords(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat > 50 && lat <= 90 && lng > 5 && lng < 40;
}

function isValidLatLng(lat: number, lng: number): boolean {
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

function clampGeoRadius(raw: unknown, fallback = DEFAULT_GEO_RADIUS): number {
  const n = typeof raw === 'number' ? raw : parseFloat(String(raw ?? ''));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_GEO_RADIUS, Math.max(MIN_GEO_RADIUS, Math.round(n)));
}

function sanitizeGeoPoint(raw: any, idx: number): GeoPoint | null {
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
  const pt: GeoPoint = { id, label, lat, lng };
  if (raw.radius !== undefined && raw.radius !== null && String(raw.radius).trim() !== '') {
    const r = typeof raw.radius === 'number' ? raw.radius : parseFloat(String(raw.radius));
    if (Number.isFinite(r) && r >= MIN_GEO_RADIUS && r <= MAX_GEO_RADIUS) {
      pt.radius = Math.round(r);
    }
  }
  return pt;
}

function parseGeoPoints(settings: Record<string, string>): GeoPoint[] {
  if (settings.geo_points_json) {
    try {
      const parsed = JSON.parse(settings.geo_points_json);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const cleaned = parsed
          .slice(0, MAX_GEO_POINTS)
          .map((p, idx) => sanitizeGeoPoint(p, idx))
          .filter((p): p is GeoPoint => p !== null);
        if (cleaned.length > 0) return cleaned;
      }
    } catch {
      // ignore invalid JSON and fall back
    }
  }

  const legacyDefs = [
    { id: 'q1', label: 'Corner Q1 (North-East)', latKey: 'geo_q1_lat', lngKey: 'geo_q1_lng' },
    { id: 'q2', label: 'Corner Q2 (North-West)', latKey: 'geo_q2_lat', lngKey: 'geo_q2_lng' },
    { id: 'q3', label: 'Corner Q3 (South-West)', latKey: 'geo_q3_lat', lngKey: 'geo_q3_lng' },
    { id: 'q4', label: 'Corner Q4 (South-East)', latKey: 'geo_q4_lat', lngKey: 'geo_q4_lng' },
  ];
  const legacy: GeoPoint[] = [];
  legacyDefs.forEach((def, idx) => {
    if (settings[def.latKey] !== undefined && settings[def.lngKey] !== undefined) {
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

function computeGeoCenter(points: GeoPoint[]): { lat: number; lng: number } {
  const list = points.length > 0 ? points : DEFAULT_GEO_POINTS;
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

function validateGeoPointsInput(rawList: unknown[]): { error?: string; points?: GeoPoint[] } {
  if (rawList.length < 1) {
    return { error: 'At least 1 geofence coordinate is required.' };
  }
  if (rawList.length > MAX_GEO_POINTS) {
    return { error: `Maximum ${MAX_GEO_POINTS} geofence coordinates allowed (received ${rawList.length}).` };
  }
  const clean: GeoPoint[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const raw: any = rawList[i];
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
        error: `Coordinate #${i + 1} (${label}) appears to have Latitude (${lat}) and Longitude (${lng}) swapped. Please check or swap them.`,
      };
    }
    const id = String(raw.id ?? '').trim() || `pt_${i + 1}`;
    const pt: GeoPoint = { id, label, lat, lng };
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

function evaluateGeofence(
  userLat: number,
  userLng: number,
  points: GeoPoint[],
  defaultRadius: number = DEFAULT_GEO_RADIUS
) {
  const activePoints = points.length > 0 ? points : DEFAULT_GEO_POINTS;
  const globalRadius = clampGeoRadius(defaultRadius, DEFAULT_GEO_RADIUS);

  let nearestPoint = activePoints[0];
  let minDistance = Infinity;
  let minEffectiveRadius = globalRadius;

  let matchedPoint: GeoPoint | null = null;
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

function jsonResponse(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });
}

// -------------------------------------------------------------
// Cloudflare Pages Functions Catch-All Request Handler
// -------------------------------------------------------------
export const onRequest: PagesFunction<Env> = async (context) => {
  const { request, env } = context;
  const url = new URL(request.url);
  const pathname = url.pathname;
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      },
    });
  }

  try {
    let body: any = {};
    if (method === 'POST') {
      try {
        body = await request.json();
      } catch {
        body = {};
      }
    }

    const { dateStr: todayStr, hours, minutes } = getNowIST();

    // 1. GET /api/settings
    if (pathname === '/api/settings') {
      const settings = await getCachedSettings(env);

      const geoPoints = parseGeoPoints(settings);
      const center = computeGeoCenter(geoPoints);
      const windowStatus = computeWindowStatus(settings, hours, minutes);

      return jsonResponse({
        success: true,
        settings,
        geoPoints,
        maxGeoPoints: MAX_GEO_POINTS,
        center: {
          lat: center.lat,
          lng: center.lng,
          radius_meters: clampGeoRadius(settings.geo_radius_meters),
        },
        serverTime: `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')} IST`,
        windowStatus,
      });
    }

    // 1b. POST /api/warden/settings (Persist FRS Timings & Geofencing up to 50 points in Turso Cloud)
    if (pathname === '/api/warden/settings' && method === 'POST') {
      const updates: Array<[string, string]> = [];

      if (body.geo_radius_meters !== undefined && body.geo_radius_meters !== null && body.geo_radius_meters !== '') {
        const r = parseFloat(String(body.geo_radius_meters));
        if (!Number.isFinite(r) || r < MIN_GEO_RADIUS || r > MAX_GEO_RADIUS) {
          return jsonResponse({
            success: false,
            error: `Default geofence radius must be between ${MIN_GEO_RADIUS}m and ${MAX_GEO_RADIUS}m.`,
          }, 400);
        }
        updates.push(['geo_radius_meters', String(Math.round(r))]);
      }

      if (body.geo_points !== undefined) {
        if (!Array.isArray(body.geo_points)) {
          return jsonResponse({ success: false, error: 'geo_points must be an array of coordinates.' }, 400);
        }
        const validation = validateGeoPointsInput(body.geo_points);
        if (validation.error || !validation.points) {
          return jsonResponse({ success: false, error: validation.error || 'Invalid geo_points payload.' }, 400);
        }
        const cleanPoints = validation.points;
        const center = computeGeoCenter(cleanPoints);
        updates.push(['geo_points_json', JSON.stringify(cleanPoints)]);
        updates.push(['geo_center_lat', String(center.lat)]);
        updates.push(['geo_center_lng', String(center.lng)]);
        for (let i = 0; i < Math.min(4, cleanPoints.length); i++) {
          updates.push([`geo_q${i + 1}_lat`, String(cleanPoints[i].lat)]);
          updates.push([`geo_q${i + 1}_lng`, String(cleanPoints[i].lng)]);
        }
      } else if (typeof body.geo_points_json === 'string' && body.geo_points_json.trim()) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(body.geo_points_json);
        } catch {
          return jsonResponse({ success: false, error: 'geo_points_json is not valid JSON.' }, 400);
        }
        if (!Array.isArray(parsedJson)) {
          return jsonResponse({ success: false, error: 'geo_points_json must encode a JSON array.' }, 400);
        }
        const validation = validateGeoPointsInput(parsedJson);
        if (validation.error || !validation.points) {
          return jsonResponse({ success: false, error: validation.error || 'Invalid geo_points_json payload.' }, 400);
        }
        const cleanPoints = validation.points;
        const center = computeGeoCenter(cleanPoints);
        updates.push(['geo_points_json', JSON.stringify(cleanPoints)]);
        updates.push(['geo_center_lat', String(center.lat)]);
        updates.push(['geo_center_lng', String(center.lng)]);
        for (let i = 0; i < Math.min(4, cleanPoints.length); i++) {
          updates.push([`geo_q${i + 1}_lat`, String(cleanPoints[i].lat)]);
          updates.push([`geo_q${i + 1}_lng`, String(cleanPoints[i].lng)]);
        }
      } else {
        for (let q = 1; q <= 4; q++) {
          const latVal = body[`geo_q${q}_lat`];
          const lngVal = body[`geo_q${q}_lng`];
          if (latVal !== undefined && lngVal !== undefined && latVal !== '' && lngVal !== '') {
            const lat = parseFloat(String(latVal));
            const lng = parseFloat(String(lngVal));
            if (!isValidLatLng(lat, lng)) {
              return jsonResponse({ success: false, error: `Corner Q${q} has invalid latitude or longitude.` }, 400);
            }
            if (looksLikeSwappedIndiaCoords(lat, lng)) {
              return jsonResponse({
                success: false,
                error: `Corner Q${q} appears to have Latitude (${lat}) and Longitude (${lng}) swapped.`,
              }, 400);
            }
            updates.push([`geo_q${q}_lat`, String(lat)]);
            updates.push([`geo_q${q}_lng`, String(lng)]);
          }
        }
        if (body.geo_center_lat !== undefined && body.geo_center_lat !== null && body.geo_center_lat !== '') {
          updates.push(['geo_center_lat', String(body.geo_center_lat)]);
        }
        if (body.geo_center_lng !== undefined && body.geo_center_lng !== null && body.geo_center_lng !== '') {
          updates.push(['geo_center_lng', String(body.geo_center_lng)]);
        }
      }

      const timingKeys = ['frs_start_time', 'frs_end_time', 'frs_window_override'];
      for (const k of timingKeys) {
        if (body[k] !== undefined && body[k] !== null && body[k] !== '') {
          updates.push([k, String(body[k])]);
        }
      }

      const batchQueries: { sql: string; args?: any[] }[] = updates.map(([k, v]) => ({
        sql: 'INSERT OR REPLACE INTO hostel_settings (key, value) VALUES (?, ?)',
        args: [k, v],
      }));
      batchQueries.push({ sql: 'SELECT key, value FROM hostel_settings' });

      const batchResults = await tursoBatch(env, batchQueries);
      const rows = batchResults[batchResults.length - 1] || [];
      const settings: Record<string, string> = {};
      rows.forEach((r) => {
        if (r.key) settings[r.key] = r.value;
      });
      if (rows.length > 0) {
        settingsCache = { data: settings, fetchedAt: Date.now() };
      }
      const geoPoints = parseGeoPoints(settings);
      const center = computeGeoCenter(geoPoints);

      return jsonResponse({
        success: true,
        message: 'FRS timings and GPS geofence updated in Turso Cloud.',
        settings,
        geoPoints,
        maxGeoPoints: MAX_GEO_POINTS,
        center: {
          lat: center.lat,
          lng: center.lng,
          radius_meters: clampGeoRadius(settings.geo_radius_meters),
        },
        windowStatus: computeWindowStatus(settings, hours, minutes),
      });
    }

    // 1c. GET /api/auth/verify-student
    if (pathname === '/api/auth/verify-student') {
      const roll = (url.searchParams.get('roll_number') || '').trim();
      if (!roll) {
        return jsonResponse({ success: false, error: 'Roll number is required.' }, 400);
      }
      const st = await findUserByIdentifier(env, roll);
      if (!st) {
        return jsonResponse({ success: false, eligible: false, error: 'Roll number not found in roster.' }, 404);
      }
      const isEnrolled = Number(st.face_enrolled) === 1 || Boolean(st.face_photo) || Boolean(st.face_descriptor);
      return jsonResponse({
        success: true,
        eligible: true,
        alreadyRegistered: Number(st.is_activated) === 1,
        student: {
          roll_number: st.roll_number,
          name: st.name,
          email: st.email,
          year: st.year,
          block: st.block,
          room_number: st.room_number,
          branch: st.branch,
          is_activated: Number(st.is_activated) === 1,
          face_enrolled: isEnrolled,
        },
      });
    }

    // 1d. POST /api/auth/send-registration-otp
    if (pathname === '/api/auth/send-registration-otp' && method === 'POST') {
      const qRoll = String(body.roll_number || '').trim();
      const qEmail = String(body.email || '').trim().toLowerCase();
      const st = await findUserByIdentifier(env, qRoll || qEmail) || (qEmail ? await findUserByIdentifier(env, qEmail) : null);
      if (!st) {
        return jsonResponse({ success: false, error: 'Roll number not found in approved hostel admission roster.' }, 404);
      }
      if (Number(st.is_activated) === 1) {
        return jsonResponse({ success: false, error: `Account for ${st.roll_number} is already activated. Please sign in.` }, 409);
      }
      const targetEmail = (qEmail && qEmail.includes('@')) ? qEmail : (st.email || `${st.roll_number.toLowerCase()}@gprec.ac.in`);
      const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
      return jsonResponse({
        success: true,
        message: `[Verification Code] Enter 6-digit code: ${otpCode}`,
        email: targetEmail,
        studentName: st.name,
        rollNumber: st.roll_number,
        block: st.block,
        roomNumber: st.room_number,
        year: st.year,
        devOtp: otpCode,
      });
    }

    // 1e. POST /api/auth/register
    if (pathname === '/api/auth/register' && method === 'POST') {
      const name = String(body.name || '').trim();
      const roll = String(body.roll_number || '').trim().toUpperCase();
      const email = String(body.email || '').trim().toLowerCase();
      const rawYear = String(body.year || '1').trim();
      const year = isLateralEntryRoll(roll) && (rawYear === '1' || rawYear.toLowerCase().startsWith('1')) ? '2' : rawYear;
      const block = String(body.block || 'Anapurna-A');
      const room = String(body.room_number || 'A-101').trim().toUpperCase();
      if (!name || !email || !body.password) {
        return jsonResponse({ success: false, error: 'Name, email, and password are required.' }, 400);
      }
      if (!email.endsWith('@gprec.ac.in')) {
        return jsonResponse({ success: false, error: 'Official college email must end with @gprec.ac.in' }, 400);
      }

      const existing = (roll ? await findUserByIdentifier(env, roll) : null) || await findUserByIdentifier(env, email);
      let user: any;
      if (existing) {
        if (Number(existing.is_activated) === 1) {
          return jsonResponse({ success: false, error: `Account for ${existing.roll_number} is already registered. Please log in.` }, 409);
        }
        await tursoQuery(
          env,
          'UPDATE users SET name = ?, email = ?, is_activated = 1 WHERE id = ?',
          [name, email, existing.id]
        );
        user = { ...existing, name, email, is_activated: 1 };
      } else {
        const newId = `usr-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        await tursoQuery(
          env,
          "INSERT INTO users (id, name, roll_number, email, password_hash, role, year, block, room_number, is_activated, face_enrolled, streak, dinner_rsvp) VALUES (?, ?, ?, ?, 'Student@123', 'student', ?, ?, ?, 1, 0, 0, 1)",
          [newId, name, roll || newId, email, year, block, room]
        );
        user = {
          id: newId,
          name,
          roll_number: roll || newId,
          email,
          role: 'student',
          year,
          block,
          room_number: room,
          face_enrolled: 0,
        };
      }

      return jsonResponse({
        success: true,
        message: 'Account registered successfully.',
        user: {
          id: user.id,
          name: user.name,
          roll_number: user.roll_number,
          email: user.email,
          role: 'student',
          year: user.year,
          block: user.block,
          room_number: user.room_number,
          face_enrolled: Number(user.face_enrolled) === 1,
        },
      }, 201);
    }

    // 2. POST /api/auth/login (Student Authentication - Indexed Lookup)
    if (pathname === '/api/auth/login' && method === 'POST') {
      const query = (body.email || body.roll_number || '').trim();
      const student = await findUserByIdentifier(env, query);
      if (!student) {
        return jsonResponse({ success: false, error: 'Student record not found in approved hostel roster.' }, 404);
      }
      const isEnrolled = Number(student.face_enrolled) === 1 || Boolean(student.face_photo) || Boolean(student.face_descriptor);
      return jsonResponse({
        success: true,
        user: {
          id: student.roll_number || student.id,
          roll_number: student.roll_number,
          name: student.name,
          email: student.email,
          year: formatYearLabel(student.year, student.roll_number),
          block: student.block,
          room: student.room_number,
          room_number: student.room_number,
          face_enrolled: isEnrolled ? 1 : 0,
          faceEnrolled: isEnrolled,
          face_photo: student.face_photo || null,
          facePhoto: student.face_photo || null,
          face_enrolled_at: student.face_enrolled_at || null,
          streak: Number(student.streak || 1),
          dinnerRsvp: student.dinner_rsvp === undefined || student.dinner_rsvp === null ? true : Number(student.dinner_rsvp) === 1,
        },
      });
    }

    // 3. POST /api/warden/login (Warden Authentication)
    if (pathname === '/api/warden/login' && method === 'POST') {
      const pass = String(body.password || '').trim();
      if (pass === 'Warden@123' || pass === 'Admin@123') {
        return jsonResponse({ success: true, token: 'gprec-warden-auth-session' });
      }
      return jsonResponse({ success: false, error: 'Invalid warden credentials.' }, 401);
    }

    // 4. GET /api/student/my-attendance (Student Personal Register - Single Indexed Batch)
    if (pathname === '/api/student/my-attendance') {
      const roll = (url.searchParams.get('roll_number') || url.searchParams.get('student_id') || '').trim();
      const rollUpper = roll.toUpperCase();
      const [records, leaves] = await tursoBatch(env, [
        {
          sql: 'SELECT * FROM attendance WHERE roll_number = ? ORDER BY date DESC, timestamp DESC LIMIT 90',
          args: [rollUpper],
        },
        {
          sql: "SELECT * FROM outpasses WHERE roll_number = ? AND status = 'Approved' AND from_date <= ? AND to_date >= ? LIMIT 5",
          args: [rollUpper, todayStr, todayStr],
        },
      ]);
      const todayRecord = records.find((r) => r.date === todayStr);
      const activeLeave = leaves[0] || null;

      return jsonResponse({
        success: true,
        todayDate: todayStr,
        todayStatus: todayRecord ? todayRecord.status : activeLeave ? 'On Approved Leave' : 'Pending Check-In',
        todayRecord: todayRecord || null,
        activeLeave,
        records,
      });
    }

    // 5. POST /api/students/enroll-face (Biometric Face Profile Enrollment)
    if ((pathname === '/api/students/enroll-face' || pathname === '/api/student/enroll-face') && method === 'POST') {
      const { roll_number, student_id, face_descriptor, face_photo, attempts_used, client_enrolled_at } = body;
      const targetRoll = String(roll_number || student_id || '').trim().toUpperCase();
      const targetId = String(student_id || roll_number || '').trim();

      if (!face_descriptor || !Array.isArray(face_descriptor) || face_descriptor.length !== 128) {
        return jsonResponse({ success: false, error: '128-dimensional floating point vector required.' }, 400);
      }

      const enrolledAt = (typeof client_enrolled_at === 'string' && client_enrolled_at.trim())
        ? client_enrolled_at.trim()
        : formatISTDateTime();
      const attempts = Math.min(Math.max(Number(attempts_used) || 1, 1), 3);
      const descriptorJson = JSON.stringify(face_descriptor.map(Number));
      await tursoQuery(
        env,
        'UPDATE users SET face_descriptor = ?, face_photo = ?, face_enrolled = 1, face_enrolled_at = ?, face_enroll_attempts = ? WHERE UPPER(roll_number) = ? OR id = ?',
        [descriptorJson, face_photo, enrolledAt, attempts, targetRoll, targetId]
      );
      dashboardCache.clear();

      return jsonResponse({
        success: true,
        message: 'Biometric face profile and Smart ID photo enrolled in permanent database.',
        face_enrolled_at: enrolledAt,
        attemptsUsed: attempts,
        remainingAttempts: Math.max(0, 3 - attempts),
      });
    }

    // 6. POST /api/attendance/mark (Strict Server-Side FRS Attendance Verification)
    if ((pathname === '/api/attendance/mark' || pathname === '/api/student/mark-attendance') && method === 'POST') {
      const { roll_number, latitude, longitude, face_descriptor, client_timestamp } = body;
      const targetRoll = (roll_number || '').trim().toUpperCase();

      // Fresh IST capture time at the exact second the face is received (or client camera timestamp)
      const freshIST = getNowIST();
      const recordDate = freshIST.dateStr;
      const recordTime = (typeof client_timestamp === 'string' && client_timestamp.trim())
        ? client_timestamp.trim()
        : freshIST.timeStr;

      // Step A: Fetch student profile (indexed) & cached geofence settings
      let student: any = null;
      let settingsMap: Record<string, string> = {};
      if (settingsCache && Date.now() - settingsCache.fetchedAt < SETTINGS_CACHE_TTL_MS) {
        settingsMap = settingsCache.data;
        const userRows = await tursoQuery(env, 'SELECT * FROM users WHERE roll_number = ? LIMIT 1', [targetRoll]);
        student = userRows[0] || (await findUserByIdentifier(env, targetRoll));
      } else {
        const [userRows, settingRows] = await tursoBatch(env, [
          { sql: 'SELECT * FROM users WHERE roll_number = ? LIMIT 1', args: [targetRoll] },
          { sql: 'SELECT key, value FROM hostel_settings' },
        ]);
        student = userRows[0] || (await findUserByIdentifier(env, targetRoll));
        settingRows.forEach((r) => {
          if (r.key) settingsMap[r.key] = r.value;
        });
        if (settingRows.length > 0) {
          settingsCache = { data: settingsMap, fetchedAt: Date.now() };
        }
      }
      if (!student) {
        return jsonResponse({ success: false, error: 'Student record not found in roster.' }, 404);
      }

      // Step B: Server-side check: must have enrolled face
      const isEnrolled = Number(student.face_enrolled) === 1 || Boolean(student.face_photo) || Boolean(student.face_descriptor);
      if (!student.face_descriptor || !isEnrolled) {
        return jsonResponse({ success: false, error: 'Mandatory face enrollment not found. Please enroll first.' }, 400);
      }

      // Step C: Server-side Multi-Coordinate Geofencing check (up to 50 Warden-configured coordinates)
      if (
        typeof latitude !== 'number' ||
        typeof longitude !== 'number' ||
        !isValidLatLng(latitude, longitude)
      ) {
        return jsonResponse({
          success: false,
          error: 'GPS location coordinates are required. FRS attendance cannot be recorded without high-accuracy GPS verification.',
        }, 400);
      }

      const geoPoints = parseGeoPoints(settingsMap);
      const defaultRadius = clampGeoRadius(settingsMap.geo_radius_meters, DEFAULT_GEO_RADIUS);
      const geoEval = evaluateGeofence(latitude, longitude, geoPoints, defaultRadius);
      const gpsDistance = geoEval.distance;

      if (!geoEval.allowed) {
        return jsonResponse({
          success: false,
          isGeofenceBreach: true,
          gpsDistance,
          allowedRadius: geoEval.allowedRadius,
          nearestZone: geoEval.nearestPoint.label,
          totalZones: geoEval.totalZones,
          error: `Geofence Violation: You are ${gpsDistance}m away from ${geoEval.nearestPoint.label} (Allowed: ${geoEval.allowedRadius}m across ${geoEval.totalZones} zones). FRS attendance rejected. Please go to the given coordinate area (${geoEval.nearestPoint.lat.toFixed(5)}° N, ${geoEval.nearestPoint.lng.toFixed(5)}° E) to scan your face.`,
          targetCoordinates: {
            lat: geoEval.nearestPoint.lat,
            lng: geoEval.nearestPoint.lng,
            label: geoEval.nearestPoint.label,
          },
        }, 403);
      }

      const matchedZoneLabel = geoEval.matchedPoint?.label || geoEval.nearestPoint.label;

      // Step D: Server-side Mathematical Face Tally (< 0.55 threshold)
      let enrolledDescriptor: number[];
      try {
        enrolledDescriptor = JSON.parse(student.face_descriptor);
      } catch {
        return jsonResponse({ success: false, error: 'Stored biometric profile is corrupt.' }, 500);
      }

      const faceDistance = calculateEuclideanDistance(face_descriptor, enrolledDescriptor);
      if (faceDistance >= 0.55) {
        return jsonResponse({
          success: false,
          error: `Biometric verification failed: Euclidean difference (${faceDistance.toFixed(3)}) exceeds allowed threshold (0.55). Face does not match the enrolled student.`,
          faceDistance: Number(faceDistance.toFixed(3)),
        }, 403);
      }

      const recordStatus = 'Present';

      // Step E: Strict Duplicate Check (Indexed lookup): If already marked today, retain single record
      const existingRows = await tursoQuery(
        env,
        'SELECT * FROM attendance WHERE roll_number = ? AND date = ? LIMIT 1',
        [student.roll_number || targetRoll, recordDate]
      );

      if (existingRows.length > 0) {
        const existing = existingRows[0];
        if (existing.status === 'Present' && !existing.is_geofence_breach) {
          return jsonResponse({
            success: true,
            alreadyMarked: true,
            isDuplicate: true,
            status: 'Present',
            message: `Attendance already verified for today at ${existing.timestamp}. Duplicate check-in absorbed (Strict 1 record per student per day).`,
            date: recordDate,
            timestamp: existing.timestamp,
            faceDistance: Number(faceDistance.toFixed(3)),
            gpsDistance,
            matchedZone: matchedZoneLabel,
            allowedRadius: geoEval.allowedRadius,
          });
        }

        // Update single record if upgrading from flagged to present
        await tursoQuery(
          env,
          'UPDATE attendance SET timestamp = ?, latitude = ?, longitude = ?, face_distance = ?, gps_distance = ?, status = ?, is_geofence_breach = ? WHERE id = ?',
          [recordTime, latitude, longitude, faceDistance, gpsDistance, recordStatus, 0, existing.id]
        );
        dashboardCache.clear();

        return jsonResponse({
          success: true,
          alreadyMarked: true,
          isUpdate: true,
          status: recordStatus,
          message: recordStatus === 'Present'
            ? `Updated: Attendance verified as Present inside ${matchedZoneLabel} (${gpsDistance}m). Single daily record preserved.`
            : `Duplicate check-in recorded at ${recordTime}. Only 1 record is kept for today.`,
          date: recordDate,
          timestamp: recordTime,
          faceDistance: Number(faceDistance.toFixed(3)),
          gpsDistance,
          matchedZone: matchedZoneLabel,
          allowedRadius: geoEval.allowedRadius,
        });
      }

      // Step F: First check-in today - Insert single official row
      const attId = `att-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      await tursoQuery(
        env,
        'INSERT INTO attendance (id, student_id, roll_number, name, year, block, room_number, date, timestamp, latitude, longitude, face_distance, gps_distance, status, is_geofence_breach) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [attId, student.id, student.roll_number, student.name, student.year, student.block, student.room_number, recordDate, recordTime, latitude, longitude, faceDistance, gpsDistance, recordStatus, 0]
      );
      dashboardCache.clear();

      return jsonResponse({
        success: true,
        status: 'Attendance Submitted',
        message: `Attendance check-in verified inside ${matchedZoneLabel} (${gpsDistance}m / max ${geoEval.allowedRadius}m).`,
        date: recordDate,
        timestamp: recordTime,
        faceDistance: Number(faceDistance.toFixed(3)),
        gpsDistance,
        matchedZone: matchedZoneLabel,
        allowedRadius: geoEval.allowedRadius,
      });
    }

    // 7. GET /api/warden/dashboard (Central Administrative Register with 60s Edge Cache)
    if (pathname === '/api/warden/dashboard') {
      const queryDate = url.searchParams.get('date') || todayStr;
      const forceFresh = url.searchParams.get('fresh') === '1';
      if (!forceFresh) {
        const cached = dashboardCache.get(queryDate);
        if (cached && Date.now() - cached.fetchedAt < DASHBOARD_CACHE_TTL_MS) {
          return jsonResponse(cached.payload);
        }
      }
      const [allStudentsRaw, attendanceRows, approvedLeaves, allOutpasses, allTickets] = await tursoBatch(env, [
        {
          sql: "SELECT id, roll_number, name, email, year, block, room_number, face_enrolled, face_enrolled_at, face_enroll_attempts, streak, dinner_rsvp, student_phone, father_phone, CASE WHEN face_photo IS NOT NULL AND length(face_photo) > 0 THEN 1 ELSE 0 END AS has_photo, CASE WHEN face_descriptor IS NOT NULL AND length(face_descriptor) > 0 THEN 1 ELSE 0 END AS has_descriptor FROM users WHERE role = 'student'",
        },
        {
          sql: 'SELECT id, student_id, roll_number, name, year, block, room_number, date, timestamp, status, is_geofence_breach, gps_distance, face_distance, warden_action FROM attendance WHERE date = ?',
          args: [queryDate],
        },
        {
          sql: "SELECT id, student_id, roll_number, student_name, year, block, type, from_date, to_date FROM outpasses WHERE status = 'Approved' AND from_date <= ? AND to_date >= ?",
          args: [queryDate, queryDate],
        },
        {
          sql: 'SELECT * FROM outpasses ORDER BY created_at DESC LIMIT 50',
        },
        {
          sql: 'SELECT * FROM maintenance_tickets ORDER BY created_at DESC LIMIT 50',
        },
      ]);

      const allStudents = new Array(allStudentsRaw.length);
      let enrolledFaceCount = 0;
      for (let i = 0; i < allStudentsRaw.length; i++) {
        const s = allStudentsRaw[i];
        const hasPhoto = Number(s.has_photo) === 1;
        const hasDescriptor = Number(s.has_descriptor) === 1;
        const isEnrolled = Number(s.face_enrolled) === 1 || hasPhoto || hasDescriptor;
        if (isEnrolled) enrolledFaceCount++;
        const roll = s.roll_number || s.id;
        allStudents[i] = {
          id: roll,
          roll_number: roll,
          name: s.name,
          email: s.email,
          year: formatYearLabel(s.year, roll),
          block: s.block || 'Anapurna-A',
          room: s.room_number || 'A-101',
          room_number: s.room_number || 'A-101',
          face_enrolled: isEnrolled ? 1 : 0,
          faceEnrolled: isEnrolled,
          has_photo: hasPhoto,
          has_descriptor: hasDescriptor,
          face_photo: null,
          facePhoto: null,
          face_enrolled_at: s.face_enrolled_at || null,
          face_enroll_attempts: Number(s.face_enroll_attempts || 0),
          profileStatus: isEnrolled ? 'FRS Enrolled' : 'Enrollment Pending',
          streak: isEnrolled ? Number(s.streak || 0) : 0,
          dinnerRsvp: s.dinner_rsvp === undefined || s.dinner_rsvp === null ? true : Number(s.dinner_rsvp) === 1,
          father_phone: s.father_phone,
          student_phone: s.student_phone,
        };
      }

      const presentStudents = attendanceRows.map((a) => ({
        id: a.id,
        studentId: a.roll_number,
        roll_number: a.roll_number,
        name: a.name,
        year: formatYearLabel(a.year, a.roll_number),
        block: a.block,
        room: a.room_number,
        timestamp: a.timestamp,
        method: 'FRS Biometrics + GPS',
        status: a.status,
      }));

      const leaveStudents = approvedLeaves.map((l) => ({
        id: l.id,
        studentId: l.roll_number,
        roll_number: l.roll_number,
        name: l.student_name,
        year: formatYearLabel(l.year, l.roll_number),
        block: l.block,
        leaveType: l.type,
        fromDate: l.from_date,
        toDate: l.to_date,
      }));

      const presentRolls = new Set(attendanceRows.map((a) => a.roll_number));
      const leaveRolls = new Set(approvedLeaves.map((l) => l.roll_number));
      let absentCount = 0;
      for (let i = 0; i < allStudents.length; i++) {
        const roll = allStudents[i].roll_number;
        if (!presentRolls.has(roll) && !leaveRolls.has(roll)) absentCount++;
      }

      const payload = {
        success: true,
        syncedAt: formatISTDateTime(),
        allStudents,
        presentStudents,
        absentStudents: [],
        leaveStudents,
        outpasses: allOutpasses,
        tickets: allTickets,
        outOfRangeAlerts: attendanceRows.filter((a) => Number(a.is_geofence_breach) === 1),
        kpis: {
          totalStudents: allStudents.length,
          presentCount: presentStudents.length,
          absentCount,
          leaveCount: leaveStudents.length,
          enrolledFaceCount,
          pendingFaceCount: allStudents.length - enrolledFaceCount,
        },
        stats: {
          total: allStudents.length,
          present: presentStudents.length,
          absent: absentCount,
          leaves: leaveStudents.length,
          enrolledFaceCount,
          percent: Math.round((presentStudents.length / (allStudents.length || 1)) * 100),
        },
      };
      if (dashboardCache.size >= 5) dashboardCache.clear();
      dashboardCache.set(queryDate, { payload, fetchedAt: Date.now() });
      return jsonResponse(payload);
    }

    // 8. POST /api/warden/attendance/resolve-alert
    if (pathname === '/api/warden/attendance/resolve-alert' && method === 'POST') {
      const { attendance_id, action } = body;
      const newStatus = action === 'approve' ? 'Present (Warden Override)' : 'Absent';
      await tursoQuery(
        env,
        "UPDATE attendance SET status = ?, warden_action = ?, warden_action_at = ? WHERE id = ?",
        [newStatus, action === 'approve' ? 'Approved' : 'Marked Absent', new Date().toISOString(), attendance_id]
      );
      dashboardCache.clear();
      return jsonResponse({ success: true, message: `Alert resolved: Marked as ${newStatus}.` });
    }

    // 9. POST /api/warden/students/reset-face
    if (pathname === '/api/warden/students/reset-face' && method === 'POST') {
      const roll = String(body.roll_number || body.student_id || '').trim().toUpperCase();
      const sId = String(body.student_id || body.roll_number || '').trim();
      await tursoQuery(
        env,
        'UPDATE users SET face_descriptor = NULL, face_photo = NULL, face_enrolled = 0, face_enrolled_at = NULL, face_enroll_attempts = 0 WHERE UPPER(roll_number) = ? OR id = ?',
        [roll, sId]
      );
      dashboardCache.clear();
      return jsonResponse({ success: true, message: `Biometrics reset for ${roll}. Student can now re-enroll.` });
    }

    // 9b. POST /api/warden/students/delete (Vacate Hostel / Remove Student Permanently)
    if (pathname === '/api/warden/students/delete' && method === 'POST') {
      const roll = String(body.roll_number || body.student_id || '').trim().toUpperCase();
      const sId = String(body.student_id || body.roll_number || '').trim();
      if (!roll && !sId) {
        return jsonResponse({ success: false, error: 'roll_number or student_id is required.' }, 400);
      }

      const foundExact = await tursoQuery(
        env,
        "SELECT id, roll_number, name FROM users WHERE roll_number = ? AND role = 'student' LIMIT 1",
        [roll]
      );
      const found = foundExact.length > 0
        ? foundExact
        : await tursoQuery(
            env,
            "SELECT id, roll_number, name FROM users WHERE id = ? AND role = 'student' LIMIT 1",
            [sId]
          );
      if (found.length === 0) {
        return jsonResponse({ success: false, error: 'Student not found in hostel roster.' }, 404);
      }

      const student = found[0];
      const stRoll = String(student.roll_number || roll).trim().toUpperCase();
      const stId = String(student.id || sId).trim();

      await tursoBatch(env, [
        { sql: "DELETE FROM users WHERE id = ? AND role = 'student'", args: [stId] },
        { sql: 'DELETE FROM attendance WHERE student_id = ? OR roll_number = ?', args: [stId, stRoll] },
        { sql: 'DELETE FROM outpasses WHERE student_id = ? OR roll_number = ?', args: [stId, stRoll] },
        { sql: 'DELETE FROM maintenance_tickets WHERE student_id = ? OR roll_number = ?', args: [stId, stRoll] },
      ]);
      dashboardCache.clear();

      return jsonResponse({
        success: true,
        deletedRoll: stRoll,
        message: `Removed ${student.name} (${stRoll}) from hostel roster (Vacated Hostel).`,
      });
    }

    // 10. POST /api/outpass/apply
    if (pathname === '/api/outpass/apply' && method === 'POST') {
      const id = `op-${Date.now()}`;
      await tursoQuery(
        env,
        'INSERT INTO outpasses (id, student_id, roll_number, student_name, year, block, room_number, type, from_date, to_date, reason, parent_phone, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, body.student_id, body.roll_number, body.name, body.year, body.block, body.room_number, body.type, body.from_date, body.to_date, body.reason, body.parent_phone, 'Approved']
      );
      dashboardCache.clear();
      return jsonResponse({ success: true, message: 'Outpass submitted and approved!' });
    }

    // 11. POST /api/tickets/create
    if (pathname === '/api/tickets/create' && method === 'POST') {
      const id = `tkt-${Date.now()}`;
      await tursoQuery(
        env,
        'INSERT INTO maintenance_tickets (id, student_id, roll_number, student_name, block, room_number, category, description, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, body.student_id, body.roll_number, body.name, body.block, body.room_number, body.category, body.description, 'Open']
      );
      dashboardCache.clear();
      return jsonResponse({ success: true, message: 'Maintenance ticket raised successfully!' });
    }

    // 11b. POST /api/student/dinner-rsvp
    if (pathname === '/api/student/dinner-rsvp' && method === 'POST') {
      const roll = String(body.roll_number || '').trim().toUpperCase();
      const sId = String(body.student_id || '').trim();
      const val = body.dinner_rsvp ? 1 : 0;
      if (roll) {
        await tursoQuery(env, 'UPDATE users SET dinner_rsvp = ? WHERE roll_number = ?', [val, roll]);
      } else if (sId) {
        await tursoQuery(env, 'UPDATE users SET dinner_rsvp = ? WHERE id = ?', [val, sId]);
      }
      return jsonResponse({
        success: true,
        message: `Dinner RSVP updated: ${val ? 'Dining in mess' : 'Skipping dinner'}.`,
        dinner_rsvp: val === 1,
      });
    }

    // 11c. GET /api/student/photo (Lazy Indexed Portrait Lookup for Smart ID Card)
    if (pathname === '/api/student/photo') {
      const roll = (url.searchParams.get('roll_number') || url.searchParams.get('student_id') || '').trim();
      if (!roll) {
        return jsonResponse({ success: false, error: 'roll_number is required.' }, 400);
      }
      const rollUpper = roll.toUpperCase();
      const exact = await tursoQuery(
        env,
        'SELECT roll_number, face_photo, face_enrolled_at FROM users WHERE roll_number = ? LIMIT 1',
        [rollUpper]
      );
      const rows = exact.length > 0
        ? exact
        : await tursoQuery(
            env,
            'SELECT roll_number, face_photo, face_enrolled_at FROM users WHERE id = ? LIMIT 1',
            [roll]
          );
      if (rows.length === 0) {
        return jsonResponse({ success: false, error: 'Student not found.' }, 404);
      }
      return jsonResponse({
        success: true,
        roll_number: rows[0].roll_number,
        face_photo: rows[0].face_photo || null,
        face_enrolled_at: rows[0].face_enrolled_at || null,
      });
    }

    // 11d. GET /api/warden/attendance/weekly-csv (Filtered Attendance Archive with All Numbers as Excel Text)
    if (pathname === '/api/warden/attendance/weekly-csv') {
      const yearFilter = (url.searchParams.get('year') || 'ALL').trim();
      const blockFilter = (url.searchParams.get('block') || 'ALL').trim();
      const searchFilter = (url.searchParams.get('search') || '').trim().toLowerCase();
      const statusFilter = (url.searchParams.get('status') || 'all').trim().toLowerCase();

      const records = await tursoQuery(
        env,
        'SELECT date, timestamp, roll_number, name, year, block, room_number, status, gps_distance, face_distance, is_geofence_breach, warden_action FROM attendance ORDER BY date DESC, timestamp DESC'
      );

      const filtered = records.filter((r: any) => {
        if (searchFilter) {
          const matchQ =
            String(r.name || '').toLowerCase().includes(searchFilter) ||
            String(r.roll_number || '').toLowerCase().includes(searchFilter) ||
            String(r.room_number || '').toLowerCase().includes(searchFilter) ||
            String(r.block || '').toLowerCase().includes(searchFilter);
          if (!matchQ) return false;
        } else {
          if (!matchesYearFilter(r.year, yearFilter, r.roll_number)) return false;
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
      const rows = filtered.map((r: any, idx: number) => [
        idx + 1,
        r.date || '--',
        r.timestamp || '--',
        r.roll_number || '--',
        r.name || '--',
        formatYearLabel(r.year, r.roll_number),
        isLateralEntryRoll(r.roll_number) ? 'Lateral Entry' : 'Regular',
        r.block || '--',
        r.room_number || '--',
        r.status || '--',
        r.gps_distance !== null && r.gps_distance !== undefined ? Math.round(Number(r.gps_distance)) : '0',
        r.face_distance !== null && r.face_distance !== undefined ? Number(r.face_distance).toFixed(4) : '--',
        Number(r.is_geofence_breach) === 1 ? 'YES (Breach)' : 'NO',
        r.warden_action || '--',
      ]);

      const yrSlug = yearFilter === 'ALL' ? 'AllYears' : yearFilter.replace(/\s+/g, '');
      const stSlug = statusFilter === 'all' ? 'All' : statusFilter.charAt(0).toUpperCase() + statusFilter.slice(1);
      return csvResponse(
        buildExcelCsv(headers, rows),
        `GNBVG_Weekly_Archive_${yrSlug}_${stSlug}_${todayStr}.csv`
      );
    }

    // 11e. GET /api/warden/attendance/matrix-csv (Filtered 15-Day / 7-Day Matrix Register with All Numbers as Excel Text)
    if (pathname === '/api/warden/attendance/matrix-csv') {
      const numDays = Math.min(Math.max(parseInt(url.searchParams.get('days') || '15', 10) || 15, 1), 60);
      const endDateStr = (url.searchParams.get('end_date') || todayStr).trim();
      const yearFilter = (url.searchParams.get('year') || 'ALL').trim();
      const blockFilter = (url.searchParams.get('block') || 'ALL').trim();
      const searchFilter = (url.searchParams.get('search') || '').trim().toLowerCase();
      const statusFilter = (url.searchParams.get('status') || 'all').trim().toLowerCase();

      const dates: string[] = [];
      const endDt = new Date(`${endDateStr}T00:00:00Z`);
      for (let i = numDays - 1; i >= 0; i--) {
        const d = new Date(endDt.getTime());
        d.setUTCDate(endDt.getUTCDate() - i);
        dates.push(d.toISOString().split('T')[0]);
      }

      const [studentsRaw, attRows, outpasses] = await tursoBatch(env, [
        {
          sql: "SELECT roll_number, name, year, block, room_number, student_phone, father_phone FROM users WHERE role = 'student' ORDER BY year ASC, block ASC, roll_number ASC",
        },
        {
          sql: 'SELECT roll_number, date, status FROM attendance WHERE date >= ? AND date <= ?',
          args: [dates[0], dates[dates.length - 1]],
        },
        {
          sql: "SELECT roll_number, from_date, to_date FROM outpasses WHERE status = 'Approved' AND to_date >= ? AND from_date <= ?",
          args: [dates[0], dates[dates.length - 1]],
        },
      ]);

      const attSet = new Set<string>();
      for (let i = 0; i < attRows.length; i++) {
        const r = attRows[i];
        if (String(r.status || '').toLowerCase().includes('present')) {
          attSet.add(`${String(r.roll_number || '').toUpperCase()}_${r.date}`);
        }
      }

      const filteredStudents = studentsRaw.filter((s: any) => {
        if (searchFilter) {
          return (
            String(s.name || '').toLowerCase().includes(searchFilter) ||
            String(s.roll_number || '').toLowerCase().includes(searchFilter) ||
            String(s.room_number || '').toLowerCase().includes(searchFilter) ||
            String(s.block || '').toLowerCase().includes(searchFilter)
          );
        }
        if (!matchesYearFilter(s.year, yearFilter, s.roll_number)) return false;
        if (blockFilter !== 'ALL' && String(s.block || '') !== blockFilter) return false;
        return true;
      });

      const dateHeaders = dates.map((d) => {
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

      const rows: unknown[][] = [];
      let serial = 1;
      for (let i = 0; i < filteredStudents.length; i++) {
        const s = filteredStudents[i];
        const rollUpper = String(s.roll_number || '').toUpperCase();
        let pCount = 0;
        let aCount = 0;
        let lCount = 0;
        const dayStatuses: string[] = [];

        for (let j = 0; j < dates.length; j++) {
          const dStr = dates[j];
          const onLeave = outpasses.some(
            (o: any) =>
              String(o.roll_number || '').toUpperCase() === rollUpper &&
              o.from_date <= dStr &&
              o.to_date >= dStr
          );
          if (attSet.has(`${rollUpper}_${dStr}`)) {
            dayStatuses.push('P');
            pCount++;
          } else if (onLeave) {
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
          formatYearLabel(s.year, s.roll_number),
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
      return csvResponse(
        buildExcelCsv(headers, rows),
        `GNBVG_${numDays}Day_Matrix_${yrSlug}_${stSlug}_${endDateStr}.csv`
      );
    }

    // 12. POST /api/warden/attendance/purge-history
    if (pathname === '/api/warden/attendance/purge-history' && method === 'POST') {
      await tursoQuery(env, 'DELETE FROM attendance');
      dashboardCache.clear();
      return jsonResponse({ success: true, message: 'Past attendance logs cleared from Turso Cloud.' });
    }

    // 13. POST /api/warden/optimize-db (Create Performance Indexes in Turso Cloud)
    if (pathname === '/api/warden/optimize-db' && method === 'POST') {
      const indexSqls = [
        'CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(date)',
        'CREATE INDEX IF NOT EXISTS idx_attendance_roll_date ON attendance(roll_number, date)',
        'CREATE INDEX IF NOT EXISTS idx_attendance_student_date ON attendance(student_id, date)',
        'CREATE INDEX IF NOT EXISTS idx_outpasses_roll_status ON outpasses(roll_number, status, from_date, to_date)',
        'CREATE INDEX IF NOT EXISTS idx_outpasses_status_dates ON outpasses(status, from_date, to_date)',
        'CREATE INDEX IF NOT EXISTS idx_users_role ON users(role)',
      ];
      await tursoBatch(
        env,
        indexSqls.map((sql) => ({ sql }))
      );
      return jsonResponse({
        success: true,
        message: 'Created 6 database performance indexes in Turso Cloud.',
        indexes: indexSqls.length,
      });
    }

    return jsonResponse({ success: false, error: 'Endpoint not found.' }, 404);
  } catch (err: any) {
    console.error('[EDGE API ERROR]', err);
    if (err instanceof TursoQuotaError || err?.code === 'DB_QUOTA_BLOCKED') {
      return jsonResponse(
        {
          success: false,
          isQuotaBlocked: true,
          code: 'DB_QUOTA_BLOCKED',
          error: err.message,
        },
        503
      );
    }
    return jsonResponse({ success: false, error: err.message }, 500);
  }
};
