import AsyncStorage from '@react-native-async-storage/async-storage';
import type {
  AddItemPayload,
  CatalogItem,
  Mecanico,
  Order,
  OrderAdminUser,
  OrderClient,
  OrderItem,
  PinVerificationResult,
  Vehicle,
} from '@/types';

const BASE_URL = process.env.EXPO_PUBLIC_API_URL ?? 'https://4rodas.tritecnologias.com.br/api';

export const AUTH_TOKEN_KEY = '@auth_token';

// ─── Helper ──────────────────────────────────────────────────────────────────

function decodeJwtTenantId(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    let base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4 !== 0) {
      base64 += '=';
    }
    let jsonStr = '';
    if (typeof atob === 'function') {
      try {
        jsonStr = atob(base64);
      } catch {
        jsonStr = '';
      }
    }
    if (!jsonStr) {
      const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
      for (let i = 0; i < base64.length; i += 4) {
        const b1 = chars.indexOf(base64[i]);
        const b2 = chars.indexOf(base64[i + 1]);
        const b3 = chars.indexOf(base64[i + 2]);
        const b4 = chars.indexOf(base64[i + 3]);
        if (b1 === -1 || b2 === -1) break;
        jsonStr += String.fromCharCode((b1 << 2) | (b2 >> 4));
        if (b3 !== 64 && b3 !== -1) jsonStr += String.fromCharCode(((b2 & 15) << 4) | (b3 >> 2));
        if (b4 !== 64 && b4 !== -1) jsonStr += String.fromCharCode(((b3 & 3) << 6) | b4);
      }
    }
    const payload = JSON.parse(jsonStr);
    return payload.tenantId ?? null;
  } catch {
    return null;
  }
}

async function request<T>(path: string, options?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const token = await AsyncStorage.getItem(AUTH_TOKEN_KEY).catch(() => null);
  const activeTenantId = token ? decodeJwtTenantId(token) : null;

  const timeoutMs = options?.timeoutMs ?? 25000;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${BASE_URL}${path}`, {
      ...options,
      signal: options?.signal ?? controller.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(activeTenantId ? { 'x-tenant-id': String(activeTenantId) } : {}),
        ...options?.headers,
      },
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error((body as { message?: string }).message ?? `HTTP ${res.status}`);
    }

    if (res.status === 204) return undefined as T;

    return res.json() as Promise<T>;
  } catch (err: any) {
    const msg = String(err?.message || '').toLowerCase();
    if (err?.name === 'AbortError' || msg.includes('canceled') || msg.includes('cancelled') || msg.includes('aborted')) {
      throw new Error('Tempo limite de conexão esgotado. Verifique o Wi-Fi/internet e tente novamente.');
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

export interface LoginResult {
  token: string;
  user: {
    id: number;
    nome: string;
    email: string;
    role: string;
    mecanicoId?: number | null;
    mecanicoNome?: string | null;
  };
  tenants: { id: number; nome: string; slug: string }[];
}

async function authRequest<T>(path: string, options?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? 25000;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${BASE_URL}${path}`, {
      ...options,
      signal: options?.signal ?? controller.signal,
      headers: { 'Content-Type': 'application/json', ...options?.headers },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error((body as { message?: string }).message ?? `HTTP ${res.status}`);
    }
    return res.json() as Promise<T>;
  } catch (err: any) {
    const msg = String(err?.message || '').toLowerCase();
    if (err?.name === 'AbortError' || msg.includes('canceled') || msg.includes('cancelled') || msg.includes('aborted')) {
      throw new Error('Tempo limite de conexão esgotado. Verifique o Wi-Fi/internet e tente novamente.');
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

export const authApi = {
  login: (email: string, password: string) =>
    authRequest<LoginResult>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),

  me: () => request<{ user: LoginResult['user']; tenants: LoginResult['tenants'] }>('/auth/me'),

  selectTenant: (tenantId: number) =>
    request<{ token: string }>('/auth/select-tenant', {
      method: 'POST',
      body: JSON.stringify({ tenantId }),
    }),
};

// ─── Ordens ──────────────────────────────────────────────────────────────────

export const api = {
  lookupPlate: (plate: string) =>
    request<{
      found: boolean;
      vehicle?: Vehicle;
      client?: OrderClient;
      source?: string;
    }>(`/orders/lookup-plate/${encodeURIComponent(plate)}`),

  listMecanicos: (apenasAtivos: boolean = true, tenantId?: number | null) => {
    const params = new URLSearchParams();
    if (apenasAtivos) params.append('ativo', '1');
    if (tenantId && tenantId > 0) params.append('tenant_id', String(tenantId));
    const qs = params.toString();
    return request<Mecanico[]>(`/erp/mecanicos${qs ? `?${qs}` : ''}`);
  },

  createOrder: (
    vehicle: Vehicle,
    status: 'quote' | 'open' = 'open',
    client?: OrderClient,
    mecanicoId?: number | null,
    auxiliarId?: number | null,
  ) =>
    request<Order>('/orders', {
      method: 'POST',
      body: JSON.stringify({ vehicle, status, client, mecanicoId, auxiliarId }),
    }),

  updateOrderClient: (id: string, client: { name: string; phone: string; document?: string; cep?: string; address?: string }) =>
    request<Order>(`/orders/${id}/client`, {
      method: 'PATCH',
      body: JSON.stringify(client),
    }),

  approveQuote: (id: string) =>
    request<Order>(`/orders/${id}/approve`, {
      method: 'POST',
    }),

  listOrders: (search?: string, status?: string, mecanicoId?: string | number) => {
    const params = new URLSearchParams();
    if (search) params.append('search', search);
    if (status && status !== 'all') params.append('status', status);
    if (mecanicoId !== undefined && mecanicoId !== null && mecanicoId !== '') {
      params.append('mecanico_id', String(mecanicoId));
    }
    const qs = params.toString();
    return request<Order[]>(qs ? `/orders?${qs}` : '/orders');
  },

  updateOrderMechanic: (id: string, mecanicoId: number | null, aplicarAosItens: boolean = true) =>
    request<Order>(`/orders/${id}/mecanico`, {
      method: 'PATCH',
      body: JSON.stringify({ mecanicoId, aplicarAosItens }),
    }),

  updateOrderAuxiliar: (id: string, auxiliarId: number | null) =>
    request<Order>(`/orders/${id}/auxiliar`, {
      method: 'PATCH',
      body: JSON.stringify({ auxiliarId }),
    }),

  getOrder: (id: string) => request<Order>(`/orders/${id}`),

  updateOrderStatus: (
    id: string,
    status: string,
    options?: { supervisorPin?: string; adminPassword?: string; isBalcao?: boolean }
  ) =>
    request<Order>(`/orders/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status, ...options }),
    }),

  getAdministradores: (tenantId?: number | null) =>
    request<OrderAdminUser[]>(`/orders/administradores${tenantId ? `?tenantId=${tenantId}` : ''}`),

  finalizarOrder: (
    id: string,
    auth: {
      adminPassword: string;
      adminUserId?: number;
      adminEmail?: string;
      client?: {
        name?: string;
        document?: string;
        phone?: string;
        cep?: string;
        address?: string;
      };
    },
  ) =>
    request<Order>(`/orders/${id}/finalizar`, {
      method: 'POST',
      body: JSON.stringify(auth),
    }),

  // ─── Catálogo ──────────────────────────────────────────────────────────────

  searchCatalog: (search: string, tenantId?: number | null) =>
    request<CatalogItem[]>(`/items?search=${encodeURIComponent(search)}`, {
      ...(tenantId && tenantId > 0 ? { headers: { 'x-tenant-id': String(tenantId) } } : {}),
    }),

  // ─── Itens da Ordem ────────────────────────────────────────────────────────

  addItem: (orderId: string, payload: AddItemPayload) =>
    request<OrderItem>(`/orders/${orderId}/items`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateItemQuantity: (orderId: string, itemId: string, quantity: number) =>
    request<OrderItem>(`/orders/${orderId}/items/${itemId}`, {
      method: 'PATCH',
      body: JSON.stringify({ quantity }),
    }),

  updateItemPrice: (
    orderId: string,
    itemId: string,
    payload: {
      unitPrice?: number;
      total?: number;
      quantity?: number;
      adminPassword?: string;
      adminUserId?: number;
      adminEmail?: string;
    }
  ) =>
    request<OrderItem>(`/orders/${orderId}/items/${itemId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  removeItem: (orderId: string, itemId: string) =>
    request<void>(`/orders/${orderId}/items/${itemId}`, { method: 'DELETE' }),

  updateItemLabor: (orderId: string, itemId: string, laborPrice: number) =>
    request<Order>(`/orders/${orderId}/items/${itemId}/labor`, {
      method: 'PATCH',
      body: JSON.stringify({ laborPrice }),
    }),

  updateItemMechanic: (orderId: string, itemId: string, mecanicoId: number | null) =>
    request<Order>(`/orders/${orderId}/items/${itemId}/mecanico`, {
      method: 'PATCH',
      body: JSON.stringify({ mecanicoId }),
    }),

  // ─── Autenticação (PIN de supervisor) ─────────────────────────────────────

  verifySupervisorPin: (pin: string) =>
    request<PinVerificationResult>('/auth/verify-supervisor-pin', {
      method: 'POST',
      body: JSON.stringify({ pin }),
    }),
};
