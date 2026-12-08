import express from 'express';
import cors from 'cors';
import compression from 'compression';
import financeRoutes from './routes/finance.js';
import authRoutes from './routes/auth.js';
import prescriptionRoutes from './routes/prescriptions.js';
import inventoryRoutes from './routes/inventory.js';
import patientRoutes from './routes/patients.js';
import auditRoutes from './routes/audit.js';
import { requireAuth } from './middleware/auth.js';

export function createApp() {
  const app = express();

  // FRONTEND_URL may list several sites, comma-separated (e.g. the Cloudflare Pages address).
  // Preview builds on a subdomain of an allowed site (abc123.ashirwad-erp.pages.dev) are allowed too.
  const frontends = String(process.env.FRONTEND_URL || '')
    .split(',')
    .map((u) => u.trim().replace(/\/$/, ''))
    .filter(Boolean);
  const allowedOrigins = ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:4173', ...frontends];
  const allowedHosts = frontends.map((u) => {
    try {
      return new URL(u).host;
    } catch {
      return null;
    }
  }).filter(Boolean);

  const isAllowed = (origin) => {
    if (allowedOrigins.includes(origin)) return true;
    let host;
    try {
      host = new URL(origin).host;
    } catch {
      return false;
    }
    if (allowedHosts.some((h) => host.endsWith('.' + h))) return true;
    return host.endsWith('.vercel.app'); // old deployment, kept until it is switched off
  };

  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow requests with no origin (Render health checks, curl, etc.)
        if (!origin) return callback(null, true);
        if (isAllowed(origin)) callback(null, true);
        else callback(new Error('Not allowed by CORS'));
      },
      credentials: true,
    })
  );
  // gzip every response (JSON shrinks ~5-10x)
  app.use(compression());
  // Large limit because PCPNDT scans are uploaded as base64 data URLs.
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));

  // Public routes
  app.use('/api/auth', authRoutes);
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  // Everything below requires a valid login token; role checks live in each router.
  app.use('/api/prescriptions', requireAuth, prescriptionRoutes);
  app.use('/api/inventory', requireAuth, inventoryRoutes);
  app.use('/api/patients', requireAuth, patientRoutes);
  app.use('/api/audit', requireAuth, auditRoutes);
  app.use('/api/finance', requireAuth, financeRoutes);

  return app;
}
