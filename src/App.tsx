import React, { useCallback, useEffect, useState } from 'react';
import { APIProvider } from '@vis.gl/react-google-maps';
import StudentPortal from './pages/StudentPortal.tsx';
import AdminPortal from './pages/AdminPortal.tsx';
import AdminLoginPage, { type AdminSession } from './pages/AdminLoginPage.tsx';
import DriverPortal from './pages/DriverPortal.tsx';

type AppRoute = 'student' | 'driver' | 'admin_login' | 'admin_dashboard';

function normalizePath(pathname: string): string {
  const clean = pathname.toLowerCase().replace(/\/+$/, '');
  return clean || '/';
}

function resolvePortalRoute(pathname: string): AppRoute {
  const clean = normalizePath(pathname);
  // TEMPORARY VISUAL PREVIEW: show Admin Login page at '/' while preserving /admin, /admin/dashboard, /student, and /driver
  if (clean === '/' || clean === '/admin') return 'admin_login';
  if (clean.startsWith('/admin/')) return 'admin_dashboard';
  if (clean === '/driver' || clean.startsWith('/driver/')) return 'driver';
  return 'student';
}

export default function App() {
  const [pathname, setPathname] = useState<string>(() => normalizePath(window.location.pathname));
  const [adminSession, setAdminSession] = useState<AdminSession | null>(null);
  const [adminLoginNotice, setAdminLoginNotice] = useState<string | null>(null);
  const [quotaExceeded, setQuotaExceeded] = useState(false);

  const navigate = useCallback((targetPath: string, replace = false) => {
    const normalized = normalizePath(targetPath);
    if (replace) {
      window.history.replaceState(null, '', normalized);
    } else if (normalizePath(window.location.pathname) !== normalized) {
      window.history.pushState(null, '', normalized);
    }
    setPathname(normalized);
  }, []);

  useEffect(() => {
    const onPopState = () => setPathname(normalizePath(window.location.pathname));
    const onQuotaExceeded = () => setQuotaExceeded(true);
    window.addEventListener('popstate', onPopState);
    window.addEventListener('gmp-quota-exceeded', onQuotaExceeded);
    return () => {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('gmp-quota-exceeded', onQuotaExceeded);
    };
  }, []);

  const route = resolvePortalRoute(pathname);

  // Protect /admin/dashboard from unauthorized access: redirect to /admin login page
  useEffect(() => {
    if (route === 'admin_dashboard' && !adminSession?.token) {
      setAdminLoginNotice('Please sign in at /admin to access the Admin Dashboard.');
      navigate('/admin', true);
    }
  }, [route, adminSession, navigate]);

  const handleAdminLoginSuccess = useCallback(
    (session: AdminSession) => {
      setAdminLoginNotice(null);
      setAdminSession(session);
      navigate('/admin/dashboard');
    },
    [navigate]
  );

  const handleAdminLogout = useCallback(
    (reason?: string) => {
      setAdminSession(null);
      setAdminLoginNotice(reason || 'Signed out securely.');
      navigate('/admin', true);
    },
    [navigate]
  );

  const mapsApiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined;

  let portalView: React.ReactNode;
  if (route === 'admin_dashboard' && adminSession?.token) {
    portalView = <AdminPortal session={adminSession} onLogout={handleAdminLogout} />;
  } else if (route === 'admin_login' || route === 'admin_dashboard') {
    portalView = (
      <AdminLoginPage
        onLoginSuccess={handleAdminLoginSuccess}
        initialNotice={adminLoginNotice}
      />
    );
  } else if (route === 'driver') {
    portalView = <DriverPortal />;
  } else {
    portalView = <StudentPortal />;
  }

  const content = (
    <div className="min-h-screen flex flex-col">
      {quotaExceeded && (
        <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm">
          <span>
            Google Maps Platform quota reached. If you are the app owner, visit{' '}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-amber-950 hover:text-amber-800"
            >
              maps developer site
            </a>{' '}
            for instructions to update your account.
          </span>
        </div>
      )}
      <div className="flex-1">{portalView}</div>
    </div>
  );

  if (mapsApiKey) {
    return (
      <APIProvider apiKey={mapsApiKey} language="en" region="IN">
        {content}
      </APIProvider>
    );
  }

  return content;
}
