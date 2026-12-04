const API_BASE = import.meta.env.VITE_API_URL ?? 'http://localhost:5000/api';

const TOKEN_KEY = 'medichain_token';

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

/** Lightweight ping used to wake the backend (Render free plan sleeps when idle). */
export async function pingServer(): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/health`);
    return res.ok;
  } catch {
    return false;
  }
}

async function apiRequest<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`${API_BASE}${path}`, { ...options, headers });

  if (res.status === 401 && token && !path.startsWith('/auth/sign')) {
    // Token expired or revoked: drop it and let AuthContext send the user back to sign-in.
    clearToken();
    window.dispatchEvent(new Event('auth:expired'));
  }

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {
      // ignore JSON parse errors
    }
    throw new Error(message);
  }

  return res.json() as Promise<T>;
}

export interface AuthUser {
  id: string;
  name: string;
  role: string;
  title: string;
  avatarInitials: string;
  email: string;
}

export interface AuthResponse {
  token: string;
  user: AuthUser;
}

export const api = {
  signUp: (email: string, password: string, fullName: string, role: string, inviteCode?: string) =>
    apiRequest<AuthResponse>('/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email, password, fullName, role, inviteCode }),
    }),

  signIn: (email: string, password: string) =>
    apiRequest<AuthResponse>('/auth/signin', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),

  getMe: () => apiRequest<{ user: AuthUser }>('/auth/me'),
  
  // --- INVENTORY FUNCTIONS ---
  
  // Fetch live inventory
  getInventory: () => apiRequest<any[]>('/inventory'),

  // Add new medicine and stock batch
  addMedicine: (data: {
    medicineName: string;
    category?: string;
    unit?: string;
    rate?: number;
    batchId: string;
    quantity: number;
    expiryDate: string;
    reorderLevel?: number;
    supplier?: string;
  }) =>
    apiRequest<any>('/inventory/add', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  // Update existing batch
  updateBatch: (id: string, data: { quantity?: number; rate?: number; expiryDate?: string; supplier?: string }) =>
    apiRequest<any>(`/inventory/batch/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  // Delete a batch
  deleteBatch: (id: string) =>
    apiRequest<any>(`/inventory/batch/${id}`, {
      method: 'DELETE',
    }),

  // Deduct stock
  deductInventory: (medicineName: string, quantity: number) =>
    apiRequest('/inventory/deduct', {
      method: 'POST',
      body: JSON.stringify({ medicineName, quantity }),
    }),
    // --- DOCTOR & PATIENT FUNCTIONS ---
  
  // Fetch all patients for the doctor's queue
  getPatients: () => apiRequest<any[]>('/patients'),

  // Create a new patient
  createPatient: (patientData: any) =>
    apiRequest<any>('/patients', {
      method: 'POST',
      body: JSON.stringify(patientData),
    }),

  // Fetch all prescriptions (or a specific patient's history)
  getPrescriptions: () => apiRequest<any[]>('/prescriptions'),

  // Create a new E-Rx (Prescription)
  createPrescription: (prescriptionData: any) =>
    apiRequest('/prescriptions', {
      method: 'POST',
      body: JSON.stringify(prescriptionData),
    }),
    // Update patient vitals or triage notes
  updatePatient: (id: string, data: any) =>
    apiRequest(`/patients/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  // Upload document for a patient
  uploadPatientDocument: (id: string, docData: any) =>
    apiRequest(`/patients/${id}/documents`, {
      method: 'POST',
      body: JSON.stringify(docData),
    }),

  // Advance prescription status in the 3-step lock. The dispense step deducts stock (FIFO)
  // and creates the bill on the server, so pass the quantity and payment method there.
  advancePrescription: (id: string, opts: { dispenseQuantity?: number; paymentMethod?: string } = {}) =>
    apiRequest<any>(`/prescriptions/${id}/advance`, {
      method: 'PATCH',
      body: JSON.stringify(opts),
    }),

  // Re-hash a stored document on the server and compare with the ledger
  verifyDocument: (patientId: string, docId: string) =>
    apiRequest<DocumentVerification>(`/patients/${patientId}/documents/${docId}/verify`),

  // The file behind a document, fetched only when it is opened (the patient list carries no files)
  getDocumentFile: async (patientId: string, docId: string): Promise<Blob | null> => {
    const token = getToken();
    const res = await fetch(`${API_BASE}/patients/${patientId}/documents/${docId}/file`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Could not load the file (${res.status})`);
    return res.blob();
  },

  getPatientRisk: (patientId: string) =>
    apiRequest<{ level: string; reasons: string[] }>(`/patients/${patientId}/risk`),

  // --- AI FORECAST ---
  getInventoryForecast: () => apiRequest<InventoryForecast>('/inventory/forecast'),

  // --- BLOCKCHAIN LEDGER ---
  getAuditLog: (limit = 100) => apiRequest<LedgerBlock[]>(`/audit?limit=${limit}`),
  logAuditEvent: (action: string, category: string) =>
    apiRequest<LedgerBlock>('/audit', { method: 'POST', body: JSON.stringify({ action, category }) }),
  verifyLedger: () => apiRequest<LedgerVerification>('/audit/verify'),
  getAnchors: () => apiRequest<{ chainEnabled: boolean; anchors: LedgerAnchor[] }>('/audit/anchors'),
  anchorLedger: () => apiRequest<LedgerAnchor>('/audit/anchor', { method: 'POST' }),
  getBlockProof: (blockNumber: number) => apiRequest<any>(`/audit/proof/${blockNumber}`),

  // --- FINANCE FUNCTIONS ---
  getRevenue: () => apiRequest<any[]>('/finance/revenue'),
  getForecast: () => apiRequest<any[]>('/finance/forecast'),
  getForecasts: () => apiRequest<any[]>('/finance/forecast'),

  // --- REVENUE REGISTRIES ---
  getClinicalRevenue: () => apiRequest<any[]>('/finance/clinical-revenue'),
  addClinicalRevenue: (data: any) => apiRequest<any>('/finance/clinical-revenue', { method: 'POST', body: JSON.stringify(data) }),
  deleteClinicalRevenue: (id: string) => apiRequest<any>(`/finance/clinical-revenue/${id}`, { method: 'DELETE' }),
  getPharmacyRevenue: () => apiRequest<any[]>('/finance/pharmacy-revenue'),
  addPharmacyRevenue: (data: any) => apiRequest<any>('/finance/pharmacy-revenue', { method: 'POST', body: JSON.stringify(data) }),
  deletePharmacyRevenue: (id: string) => apiRequest<any>(`/finance/pharmacy-revenue/${id}`, { method: 'DELETE' }),
};

// ---------- types for the AI + blockchain endpoints ----------
export interface LedgerBlock {
  _id: string;
  blockNumber: number;
  timestamp?: string;
  createdAt: string;
  action: string;
  actor: string;
  category: 'imaging' | 'prescription' | 'triage' | 'system' | 'payment' | 'inventory';
  hash: string;
  previousHash: string;
  dataHash?: string;
  version?: number;
}

export interface LedgerAnchor {
  _id: string;
  fromBlock: number;
  toBlock: number;
  leafCount: number;
  merkleRoot: string;
  status: 'anchored' | 'local';
  network?: string;
  txHash?: string;
  explorerUrl?: string;
  createdAt: string;
}

export interface LedgerVerification {
  valid: boolean;
  totalBlocks: number;
  headHash?: string;
  invalidBlock?: number;
  reason?: string;
  lastAnchor?: LedgerAnchor | null;
  checkedAt?: string;
}

export interface DocumentVerification {
  documentId: string;
  name: string;
  storedHash: string;
  recomputedHash: string | null;
  ledgerHash: string | null;
  ledgerBlock: number | null;
  fileIntact: boolean | null;
  matchesLedger: boolean | null;
  verified: boolean;
}

export interface ForecastItem {
  medicineId: string;
  medicine: string;
  supplement: string;
  category: string;
  unit: string;
  currentStock: number;
  expiredStock: number;
  history: number[];
  weeklyForecast: number[];
  predictedDemand: number;
  dailyRate: number;
  daysOfCover: number | null;
  stockoutDate: string | null;
  safetyStock: number;
  reorderLevel: number;
  reorderQty: number;
  needsReorder: boolean;
  expiryRisk: { quantity: number; batches: { batchId: string; expiryDate: string; quantity: number }[] };
  method: 'holt-damped' | 'average' | 'none';
  params?: { alpha: number; beta: number; phi: number };
  rmse: number;
}

export interface InventoryForecast {
  generatedAt: string;
  model: string;
  horizonWeeks: number;
  demandWeeks: number;
  leadTimeDays: number;
  items: ForecastItem[];
  summary: { week: string; actualDemand?: number; forecastedDemand?: number; currentStock: number; projected?: boolean }[];
  upcomingDeliveries: { next4Weeks: number; next8Weeks: number };
}
