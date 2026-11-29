import type { IncomingMessage, ServerResponse } from 'http';
import { createApiApp } from '../src/server/app.ts';

const app = createApiApp();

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
  } catch {
    // Keep original req.url if URL parsing fails
  }

  return app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
}
