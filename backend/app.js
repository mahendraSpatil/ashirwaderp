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

  const allowedOrigins = [
    'http://localhost:5173',
    'http://localhost:3000',
    process.env.FRONTEND_URL,
  ].filter(Boolean);

  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow requests with no origin (Render health checks, curl, etc.)
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin) || origin.endsWith('.vercel.app')) {
          callback(null, true);
        } else {
          callback(new Error('Not allowed by CORS'));
        }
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
