import { LatLng, OrderStatus } from '../types/domain';

const EARTH_RADIUS_KM = 6371;
const ROAD_WINDING_FACTOR = 1.28;
const DEFAULT_CITY_SPEED_MPS = 6.1; // ~22 km/h urban average
const MIN_SPEED_MPS = 3.0; // ~10.8 km/h heavy traffic floor
const MAX_SPEED_MPS = 18.0; // ~64.8 km/h realistic cap
const AVG_PREP_BUFFER_SECONDS = 480; // 8 min remaining prep estimate before READY
const PICKUP_HANDOFF_SECONDS = 90;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineDistanceKm(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function estimateRoadDistanceKm(a: LatLng, b: LatLng): number {
  return haversineDistanceKm(a, b) * ROAD_WINDING_FACTOR;
}

export function bearingDegrees(from: LatLng, to: LatLng): number {
  const dLng = toRad(to.lng - from.lng);
  const lat1 = toRad(from.lat);
  const lat2 = toRad(to.lat);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function normalizeSpeedMps(speedMps: number | null | undefined): number {
  if (speedMps === null || speedMps === undefined || !Number.isFinite(speedMps) || speedMps <= 0.5) {
    return DEFAULT_CITY_SPEED_MPS;
  }
  return Math.max(MIN_SPEED_MPS, Math.min(MAX_SPEED_MPS, speedMps));
}

export interface EtaResult {
  eta_seconds: number;
  eta_minutes: number;
  distance_km: number;
  phase: 'PREPARING' | 'TO_PICKUP' | 'TO_DROPOFF' | 'DELIVERED' | 'CANCELLED';
}

export function calculateEta(params: {
  status: OrderStatus;
  pickup: LatLng;
  dropoff: LatLng;
  riderLocation?: LatLng | null;
  riderSpeedMps?: number | null;
  surgeMultiplier?: number;
}): EtaResult {
  const { status, pickup, dropoff, riderLocation, riderSpeedMps, surgeMultiplier = 1 } = params;

  if (status === 'DELIVERED') {
    return { eta_seconds: 0, eta_minutes: 0, distance_km: 0, phase: 'DELIVERED' };
  }
  if (status === 'CANCELLED') {
    return { eta_seconds: 0, eta_minutes: 0, distance_km: 0, phase: 'CANCELLED' };
  }

  const speedMps = normalizeSpeedMps(riderSpeedMps);
  // Higher surge correlates lightly with urban congestion.
  const congestionFactor = 1 + Math.max(0, surgeMultiplier - 1) * 0.25;
  const effectiveSpeedMps = speedMps / congestionFactor;

  const legToDropoffKm = estimateRoadDistanceKm(pickup, dropoff);

  if (status === 'PICKED_UP') {
    const currentPos = riderLocation ?? pickup;
    const remainingKm = estimateRoadDistanceKm(currentPos, dropoff);
    const seconds = Math.max(30, Math.round((remainingKm * 1000) / effectiveSpeedMps));
    return {
      eta_seconds: seconds,
      eta_minutes: Math.max(1, Math.ceil(seconds / 60)),
      distance_km: round2(remainingKm),
      phase: 'TO_DROPOFF',
    };
  }

  if (riderLocation) {
    const toPickupKm = estimateRoadDistanceKm(riderLocation, pickup);
    const totalKm = toPickupKm + legToDropoffKm;
    const prepBuffer = status === 'READY' ? 0 : AVG_PREP_BUFFER_SECONDS;
    const travelSec = Math.round((totalKm * 1000) / effectiveSpeedMps);
    const seconds = Math.max(60, travelSec + PICKUP_HANDOFF_SECONDS + prepBuffer);
    return {
      eta_seconds: seconds,
      eta_minutes: Math.max(1, Math.ceil(seconds / 60)),
      distance_km: round2(totalKm),
      phase: status === 'READY' ? 'TO_PICKUP' : 'PREPARING',
    };
  }

  // No rider assigned yet: estimate prep + pickup buffer + delivery travel.
  const prepBuffer = status === 'READY' ? 180 : AVG_PREP_BUFFER_SECONDS;
  const travelSec = Math.round((legToDropoffKm * 1000) / effectiveSpeedMps);
  const seconds = Math.max(120, prepBuffer + PICKUP_HANDOFF_SECONDS + travelSec);
  return {
    eta_seconds: seconds,
    eta_minutes: Math.max(1, Math.ceil(seconds / 60)),
    distance_km: round2(legToDropoffKm),
    phase: 'PREPARING',
  };
}

/**
 * Bonus: Determine whether a candidate order can be batched onto a rider's existing active order.
 * Checks restaurant proximity AND dropoff proximity/corridor alignment so detour stays bounded.
 */
export function areOrdersBatchCompatible(params: {
  existingPickup: LatLng;
  existingDropoff: LatLng;
  candidatePickup: LatLng;
  candidateDropoff: LatLng;
  maxPickupDistKm: number;
  maxDropoffDistKm: number;
}): { compatible: boolean; pickupDistKm: number; dropoffDistKm: number; detourKm: number } {
  const pickupDistKm = haversineDistanceKm(params.existingPickup, params.candidatePickup);
  const dropoffDistKm = haversineDistanceKm(params.existingDropoff, params.candidateDropoff);

  const soloExisting = haversineDistanceKm(params.existingPickup, params.existingDropoff);
  const soloCandidate = haversineDistanceKm(params.candidatePickup, params.candidateDropoff);
  const batchedRoute =
    pickupDistKm +
    haversineDistanceKm(params.candidatePickup, params.existingDropoff) +
    dropoffDistKm;
  const detourKm = Math.max(0, batchedRoute - Math.max(soloExisting, soloCandidate));

  const compatible =
    pickupDistKm <= params.maxPickupDistKm &&
    dropoffDistKm <= params.maxDropoffDistKm &&
    detourKm <= params.maxDropoffDistKm * 1.25;

  return {
    compatible,
    pickupDistKm: round2(pickupDistKm),
    dropoffDistKm: round2(dropoffDistKm),
    detourKm: round2(detourKm),
  };
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
