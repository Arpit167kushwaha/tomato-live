export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED' | 'REFUNDED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';

export type DelayReason =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_ACCEPT_DELAY'
  | 'RESTAURANT_PREP_DELAY'
  | 'DISPATCH_NO_RIDERS_AVAILABLE'
  | 'RIDER_OFFER_TIMEOUT'
  | 'RIDER_OFFLINE'
  | 'SURGE_CONGESTION'
  | 'DELIVERY_IN_TRANSIT_SLOW'
  | 'ORDER_CANCELLED';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OrderItem {
  name: string;
  quantity: number;
  unit_price: number;
}

export interface StatusHistoryEntry {
  status: OrderStatus;
  at: string;
  by_role?: UserRole | 'system';
  reason?: string;
}

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  password_hash: string;
  created_at: string;
}

export interface RestaurantRecord {
  id: string;
  owner_id: string;
  name: string;
  lat: number;
  lng: number;
  address: string | null;
  created_at: string;
}

export interface RiderRecord {
  id: string;
  name: string;
  capacity: number;
  active_load: number;
  is_online: boolean;
  lat: number | null;
  lng: number | null;
  heading: number | null;
  speed_mps: number | null;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  batch_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items: OrderItem[];
  subtotal: number;
  surge_multiplier: number;
  total: number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  dropoff_address: string | null;
  notes: string | null;
  status_history: StatusHistoryEntry[];
  eta_seconds: number | null;
  delay_reason: DelayReason | null;
  assigned_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DispatchOfferRecord {
  id: string;
  order_id: string;
  rider_id: string;
  batch_with_order_id: string | null;
  status: OfferStatus;
  distance_km: number;
  score: number;
  attempt: number;
  expires_at: string;
  responded_at: string | null;
  created_at: string;
}

export interface LocationSnapshot {
  rider_id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_mps: number | null;
  timestamp_ms: number;
}

export interface AuthPayload {
  sub: string;
  role: UserRole;
  name: string;
  email?: string;
}

/**
 * Legal Order State Machine transitions (M2).
 * Single source of truth used by both orderService and OpenAPI documentation.
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export const SLA_MINUTES = {
  PAYMENT_AND_ACCEPT: 3,
  RESTAURANT_PREP: 15,
  DISPATCH_ASSIGN: 2,
  PICKUP_TRAVEL: 10,
  DELIVERY_TRANSIT: 20,
} as const;
