import type { IncomingMessage, ServerResponse } from 'http';
import { createApiApp } from './app.ts';

let cachedApp: ReturnType<typeof createApiApp> | null = null;

function getApp() {
  if (!cachedApp) {
    cachedApp = createApiApp();
  }
  return cachedApp;
}

export default function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    const rewrittenPath = parsedUrl.searchParams.get('__path');
    if (rewrittenPath !== null) {
      parsedUrl.searchParams.delete('__path');
      const cleanSub = rewrittenPath.replace(/^\/+/, '');
      const qs = parsedUrl.searchParams.toString();
      req.url = `/api/${cleanSub}${qs ? `?${qs}` : ''}`;
    } else if (parsedUrl.pathname === '/api/index') {
      const qs = parsedUrl.searchParams.toString();
      req.url = `/api${qs ? `?${qs}` : ''}`;
    }

    const app = getApp();
    return app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
  } catch (err) {
    console.error('Vercel API handler error:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : 'Serverless API initialization failed',
        })
      );
    }
  }
}
