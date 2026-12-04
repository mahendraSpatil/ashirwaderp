// Start downloading a role's dashboard before it is needed (e.g. while the user types a password),
// so it opens instantly after sign-in. Vite reuses the same chunk the lazy() import in App.tsx loads.
export function preloadDashboard(role: string | null | undefined) {
  if (role === 'doctor') import('@/components/dashboards/DoctorDashboard');
  else if (role === 'nurse') import('@/components/dashboards/NurseDashboard');
  else if (role === 'pharmacist') import('@/components/dashboards/PharmacyDashboard');
  else if (role === 'admin') import('@/components/dashboards/AdminDashboard');
}
