import fs from 'fs';
import path from 'path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { UPLOAD_DIR, ensureUploadDir } from '../lib/auth-utils.ts';
import { getPublicSettings } from './helpers.ts';
import { adminRouter } from './routes-admin.ts';
import { driverRouter } from './routes-driver.ts';
import { studentRouter } from './routes-student.ts';

function getAllowedCorsOrigins(): Set<string> {
  const origins = new Set<string>();
  const raw = [process.env.APP_URL, process.env.ALLOWED_ORIGINS, process.env.ALLOWED_ORIGIN]
    .filter(Boolean)
    .join(',');
  for (const item of raw.split(',')) {
    const trimmed = item.trim().replace(/\/+$/, '');
    if (trimmed && /^https?:\/\//i.test(trimmed)) {
      origins.add(trimmed);
    }
  }
  return origins;
}

export function createApiApp() {
  const app = express();
  app.set('trust proxy', 1);

  if (!process.env.VERCEL) {
    ensureUploadDir();
  }

  const allowedOrigins = getAllowedCorsOrigins();
  if (allowedOrigins.size > 0) {
    app.use('/api', (req, res, next) => {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin.replace(/\/+$/, '') : '';
      if (origin && allowedOrigins.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
        if (req.method === 'OPTIONS') {
          return res.status(204).end();
        }
      }
      return next();
    });
  }

  // Guard against serverless platforms (like @vercel/node) that pre-consume req.body before Express runs
  app.use((req, _res, next) => {
    const anyReq = req as unknown as { _body?: boolean; body?: unknown; readableEnded?: boolean };
    if (anyReq.body !== undefined && anyReq.readableEnded && !anyReq._body) {
      anyReq._body = true;
    }
    next();
  });

  app.use(express.json({ limit: '15mb' }));

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err && typeof err === 'object' && 'status' in err) {
      const status = Number((err as { status?: number }).status) || 400;
      const message =
        status === 413
          ? 'Uploaded images are too large. Please upload smaller or compressed photos.'
          : 'Invalid JSON request payload.';
      return res.status(status).json({ error: message });
    }
    return next(err);
  });

  // Safe static upload serving with path confinement & nosniff
  app.get('/api/uploads/:filename', (req, res) => {
    const rawName = path.basename(req.params.filename || '');
    const resolved = path.resolve(UPLOAD_DIR, rawName);
    if (!resolved.startsWith(UPLOAD_DIR + path.sep) || !fs.existsSync(resolved)) {
      return res.status(404).json({ error: 'File not found' });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.sendFile(resolved);
  });

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'UNIQRIDE', runtime: process.env.VERCEL ? 'vercel' : 'node' });
  });

  app.get('/api/settings/public', async (_req, res) => {
    try {
      const settings = await getPublicSettings();
      res.json(settings);
    } catch {
      res.status(500).json({ error: 'Failed to load public settings' });
    }
  });

  app.use('/api/student', studentRouter);
  app.use('/api/driver', driverRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('Unhandled API error:', err);
    if (res.headersSent) return;
    const message = err instanceof Error ? err.message : 'Internal server error';
    res.status(500).json({ error: message });
  });

  return app;
}
