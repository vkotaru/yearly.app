import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import authRouter from './routes/auth.js';
import entriesRouter from './routes/entries.js';
import settingsRouter from './routes/settings.js';
import backupRouter from './routes/backup.js';
import syncRouter from './routes/sync.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3001;

// CORS: allow localhost for dev, Railway domain and FRONTEND_URL in production
const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN;
const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:5174',
  process.env.FRONTEND_URL,
  railwayDomain ? `https://${railwayDomain}` : null,
].filter(Boolean) as string[];

console.log('Allowed CORS origins:', allowedOrigins);

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (same-origin, mobile apps, curl)
    if (!origin) {
      callback(null, true);
    } else if (allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      console.log('CORS rejected origin:', origin);
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
}));
app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());

app.use('/api/auth', authRouter);
app.use('/api/entries', entriesRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/backup', backupRouter);
app.use('/api/sync', syncRouter);

// Unauthenticated on purpose: deploy.sh polls it for the commit it just shipped.
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', commit: process.env.GIT_SHA || 'unknown' });
});

// In production, serve the built frontend
if (process.env.NODE_ENV === 'production') {
  const clientDist = path.join(__dirname, '../../client/dist');
  console.log('Serving static files from:', clientDist);
  app.use(express.static(clientDist));
  // SPA fallback - only for non-API routes
  app.get('*', (_req, res) => {
    if (_req.path.startsWith('/api')) {
      res.status(404).json({ error: 'Not found' });
    } else {
      res.sendFile(path.join(clientDist, 'index.html'));
    }
  });
}

// PORT=unix:/path.sock serves on a unix socket instead of TCP. Self-hosting uses
// this behind a Tailscale sidecar (SELF_HOSTING.md): with nothing listening on
// TCP there is no port to reach except through Tailscale Serve.
if (String(PORT).startsWith('unix:')) {
  const socketPath = String(PORT).slice('unix:'.length);
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  // A socket left by an unclean exit makes listen() fail with EADDRINUSE.
  fs.rmSync(socketPath, { force: true });
  app.listen(socketPath, () => {
    // The sidecar runs as another user; the shared volume is the boundary.
    fs.chmodSync(socketPath, 0o666);
    console.log(`Server running on unix:${socketPath}`);
  });
} else {
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}
