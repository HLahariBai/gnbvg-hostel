export interface GeoPoint {
  id: string;
  label: string;
  lat: number;
  lng: number;
  radius?: number;
}

export const MAX_GEO_POINTS = 50;
export const MIN_GEO_RADIUS = 5;
export const MAX_GEO_RADIUS = 5000;
export const DEFAULT_GEO_RADIUS = 100;

export const DEFAULT_GEO_POINTS: GeoPoint[] = [
  { id: 'q1', label: 'Corner Q1 (North-East)', lat: 15.774450196357801, lng: 78.05467113649686 },
  { id: 'q2', label: 'Corner Q2 (North-West)', lat: 15.774311503975998, lng: 78.05457367411404 },
  { id: 'q3', label: 'Corner Q3 (South-West)', lat: 15.773975079692388, lng: 78.05488957846367 },
  { id: 'q4', label: 'Corner Q4 (South-East)', lat: 15.774300528319552, lng: 78.05484117730008 },
];

export function calculateHaversineDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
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

export function looksLikeSwappedIndiaCoords(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat > 50 && lat <= 90 && lng > 5 && lng < 40;
}

export function isValidLatLng(lat: number, lng: number): boolean {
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

export function clampGeoRadius(raw: unknown, fallback = DEFAULT_GEO_RADIUS): number {
  const n = typeof raw === 'number' ? raw : parseFloat(String(raw ?? ''));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_GEO_RADIUS, Math.max(MIN_GEO_RADIUS, Math.round(n)));
}

export function sanitizeGeoPoint(raw: any, idx: number): GeoPoint | null {
  if (!raw || typeof raw !== 'object') return null;
  let lat = typeof raw.lat === 'number' ? raw.lat : parseFloat(String(raw.lat ?? ''));
  let lng = typeof raw.lng === 'number' ? raw.lng : parseFloat(String(raw.lng ?? ''));
  if (!isValidLatLng(lat, lng)) return null;

  // Auto-correct legacy DB entries if lat/lng were stored swapped (e.g., 78.05, 15.77)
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

export function parseGeoPointsFromSettings(
  settings?: Record<string, string> | null,
  rawPoints?: unknown
): GeoPoint[] {
  if (Array.isArray(rawPoints) && rawPoints.length > 0) {
    const cleaned = rawPoints
      .slice(0, MAX_GEO_POINTS)
      .map((p, idx) => sanitizeGeoPoint(p, idx))
      .filter((p): p is GeoPoint => p !== null);
    if (cleaned.length > 0) return cleaned;
  }

  if (settings && settings.geo_points_json) {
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
      // Fall through to legacy keys
    }
  }

  if (settings) {
    const legacyDefs = [
      { id: 'q1', label: 'Corner Q1 (North-East)', latKey: 'geo_q1_lat', lngKey: 'geo_q1_lng' },
      { id: 'q2', label: 'Corner Q2 (North-West)', latKey: 'geo_q2_lat', lngKey: 'geo_q2_lng' },
      { id: 'q3', label: 'Corner Q3 (South-West)', latKey: 'geo_q3_lat', lngKey: 'geo_q3_lng' },
      { id: 'q4', label: 'Corner Q4 (South-East)', latKey: 'geo_q4_lat', lngKey: 'geo_q4_lng' },
    ];
    const legacyPoints: GeoPoint[] = [];
    legacyDefs.forEach((def, idx) => {
      if (settings[def.latKey] !== undefined && settings[def.lngKey] !== undefined) {
        const pt = sanitizeGeoPoint(
          { id: def.id, label: def.label, lat: settings[def.latKey], lng: settings[def.lngKey] },
          idx
        );
        if (pt) legacyPoints.push(pt);
      }
    });
    if (legacyPoints.length > 0) return legacyPoints;
  }

  return DEFAULT_GEO_POINTS.map((p) => ({ ...p }));
}

export function computeGeoCenter(points: GeoPoint[]): { lat: number; lng: number } {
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

export interface GeofenceEvaluation {
  allowed: boolean;
  distance: number;
  exactDistance: number;
  allowedRadius: number;
  nearestPoint: GeoPoint;
  matchedPoint: GeoPoint | null;
  totalZones: number;
}

export function evaluateGeofence(
  userLat: number,
  userLng: number,
  points: GeoPoint[],
  defaultRadius: number = DEFAULT_GEO_RADIUS
): GeofenceEvaluation {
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
      exactDistance: matchedDistance,
      allowedRadius: matchedRadius,
      nearestPoint: matchedPoint,
      matchedPoint,
      totalZones: activePoints.length,
    };
  }

  return {
    allowed: false,
    distance: Math.round(minDistance),
    exactDistance: minDistance,
    allowedRadius: minEffectiveRadius,
    nearestPoint,
    matchedPoint: null,
    totalZones: activePoints.length,
  };
}

export interface PreciseGpsReading {
  latitude: number;
  longitude: number;
  accuracy: number;
  timestamp: number;
}

export function acquirePreciseGps(
  options: { targetAccuracy?: number; sampleMs?: number; timeoutMs?: number } = {}
): Promise<PreciseGpsReading> {
  const targetAccuracy = options.targetAccuracy ?? 20;
  const sampleMs = options.sampleMs ?? 2800;
  const timeoutMs = options.timeoutMs ?? 10000;

  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !navigator.geolocation) {
      reject(Object.assign(new Error('Geolocation not supported'), { code: 2 }));
      return;
    }

    let settled = false;
    let bestPos: GeolocationPosition | null = null;
    let sampleTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    let watchId: number | null = null;

    const cleanup = () => {
      if (watchId !== null) {
        try {
          navigator.geolocation.clearWatch(watchId);
        } catch {
          // ignore cleanup failure
        }
        watchId = null;
      }
      if (sampleTimer !== null) {
        clearTimeout(sampleTimer);
        sampleTimer = null;
      }
      if (hardTimer !== null) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
    };

    const finishWithPos = (pos: GeolocationPosition) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: Math.round(pos.coords.accuracy || 0),
        timestamp: pos.timestamp || Date.now(),
      });
    };

    const finishWithErr = (err: GeolocationPositionError | Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    hardTimer = setTimeout(() => {
      if (bestPos) {
        finishWithPos(bestPos);
      } else {
        finishWithErr(Object.assign(new Error('GPS timeout while acquiring high-accuracy fix.'), { code: 3 }));
      }
    }, timeoutMs);

    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (settled) return;
        const acc = typeof pos.coords.accuracy === 'number' && Number.isFinite(pos.coords.accuracy)
          ? pos.coords.accuracy
          : 9999;
        const bestAcc = bestPos && typeof bestPos.coords.accuracy === 'number'
          ? bestPos.coords.accuracy
          : Infinity;

        // Pick lowest accuracy (tie-break: latest)
        if (!bestPos || acc <= bestAcc) {
          bestPos = pos;
        }

        if (acc <= targetAccuracy) {
          finishWithPos(bestPos);
          return;
        }

        if (sampleTimer === null) {
          sampleTimer = setTimeout(() => {
            if (bestPos) finishWithPos(bestPos);
          }, sampleMs);
        }
      },
      (err) => {
        if (settled) return;
        if (bestPos) {
          finishWithPos(bestPos);
        } else {
          finishWithErr(err);
        }
      },
      {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout: timeoutMs,
      }
    );
  });
}
