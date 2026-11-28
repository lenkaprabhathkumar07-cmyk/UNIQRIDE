import 'dotenv/config';
import http from 'http';
import fs from 'fs';
import path from 'path';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { UPLOAD_DIR, ensureUploadDir } from './src/lib/auth-utils.ts';
import { getPublicSettings } from './src/server/helpers.ts';
import { adminRouter } from './src/server/routes-admin.ts';
import { driverRouter } from './src/server/routes-driver.ts';
import { studentRouter } from './src/server/routes-student.ts';
import { setupWebSocketServer } from './src/server/ws.ts';

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  ensureUploadDir();

  app.use(express.json({ limit: '15mb' }));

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
    res.json({ status: 'ok', service: 'UNIQRIDE' });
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

  const server = http.createServer(app);
  setupWebSocketServer(server);

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`UNIQRIDE server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start UNIQRIDE server:', err);
  process.exit(1);
});
