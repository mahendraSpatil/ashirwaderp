import { useState, useCallback, lazy, Suspense } from 'react';
import type { Prescription, AuditCategory } from '@/types';
import { api } from '@/services/api';
import { useAuth } from '@/services/AuthContext';
import Header from '@/components/Header';

// Each screen is its own download: a nurse never loads the pharmacy or admin code (or its charts).
const AuthScreen = lazy(() => import('@/components/AuthScreen'));
const DoctorDashboard = lazy(() => import('@/components/dashboards/DoctorDashboard'));
const NurseDashboard = lazy(() => import('@/components/dashboards/NurseDashboard'));
const PharmacyDashboard = lazy(() => import('@/components/dashboards/PharmacyDashboard'));
const AdminDashboard = lazy(() => import('@/components/dashboards/AdminDashboard'));

export default function App() {
  const { user, loading, signOut } = useAuth();
  const [prescriptions, setPrescriptions] = useState<Prescription[]>([]);

  // Clinical actions (registration, triage, e-Rx, dispensing, uploads, stock changes) are written to
  // the blockchain ledger by the server itself. This callback is only for UI-level events that the
  // server cannot see (e.g. an auto-preorder click); the actor is taken from the login token.
  const addAuditEntry = useCallback(
    (action: string, _actor: string, category: AuditCategory): string => {
      api.logAuditEvent(action, category).catch((err) => console.error('Ledger write failed:', err));
      return '';
    },
    []
  );

  const handlePrescriptionSent = useCallback((rx: Prescription) => {
    setPrescriptions((prev) => [rx, ...prev]);
  }, []);

  const handleAdvanceRx = useCallback((id: string) => {
    setPrescriptions((prev) =>
      prev.map((rx) => {
        if (rx.id !== id) return rx;
        const nextStatus =
          rx.status === 'Pending'
            ? 'Approved_Pending_Payment'
            : rx.status === 'Approved_Pending_Payment'
            ? 'Paid_And_Dispensed'
            : 'Paid_And_Dispensed';
        return { ...rx, status: nextStatus };
      })
    );
  }, []);

  const loadingScreen = (
    <div key="loading" className="min-h-screen bg-beige-50 flex items-center justify-center page-transition">
      <div className="flex items-center gap-3 text-ink-400">
        <div className="w-8 h-8 border-2 border-terracotta-200 border-t-terracotta-500 rounded-full animate-spin" />
        <span className="font-serif text-lg">Loading Ashirwad ERP…</span>
      </div>
    </div>
  );

  if (loading) return loadingScreen;

  if (!user) {
    return (
      <div key="auth" className="page-transition">
        <Suspense fallback={loadingScreen}>
          <AuthScreen />
        </Suspense>
      </div>
    );
  }

  return (
    <div key={`dashboard-${user.role}`} className="min-h-screen bg-beige-50 page-transition">
      <Header user={user} onSignOut={signOut} />
      <Suspense
        fallback={
          <div className="flex items-center justify-center py-24 text-ink-400">
            <div className="w-7 h-7 border-2 border-terracotta-200 border-t-terracotta-500 rounded-full animate-spin" />
          </div>
        }
      >
        {user.role === 'doctor' && <DoctorDashboard onPrescriptionSent={handlePrescriptionSent} />}
        {user.role === 'nurse' && <NurseDashboard onAuditLog={addAuditEntry} />}
        {user.role === 'pharmacist' && (
          <PharmacyDashboard
            prescriptions={prescriptions}
            onAdvanceRx={handleAdvanceRx}
            onAuditLog={addAuditEntry}
          />
        )}
        {user.role === 'admin' && <AdminDashboard />}
      </Suspense>
    </div>
  );
}
