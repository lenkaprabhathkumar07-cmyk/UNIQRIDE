import type { Server as HttpServer } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { adminCredentials, drivers, profiles, students } from '../db/schema.ts';
import { verifySessionToken } from '../lib/auth-utils.ts';
import { adminAuth } from '../lib/firebase-admin.ts';

interface AuthenticatedClient {
  ws: WebSocket;
  role: 'student' | 'driver' | 'admin';
  profileId: number;
  studentId?: number;
  driverId?: number;
}

const clients = new Set<AuthenticatedClient>();

export function setupWebSocketServer(httpServer: HttpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  wss.on('connection', (ws) => {
    let registeredClient: AuthenticatedClient | null = null;

    const timeout = setTimeout(() => {
      if (!registeredClient && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'auth:required' }));
      }
    }, 3000);

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg?.type === 'auth' && typeof msg.token === 'string') {
          let profileId: number | null = null;
          let role: 'student' | 'driver' | 'admin' | null = null;

          const session = verifySessionToken(msg.token);
          if (session) {
            if (session.role === 'admin') {
              const [cred] = await db
                .select()
                .from(adminCredentials)
                .where(eq(adminCredentials.profileId, session.profileId))
                .limit(1);
              if (cred && typeof session.tokenVersion === 'number' && session.tokenVersion === cred.tokenVersion) {
                profileId = session.profileId;
                role = 'admin';
              }
            } else {
              profileId = session.profileId;
              role = session.role;
            }
          } else {
            try {
              const decoded = await adminAuth.verifyIdToken(msg.token);
              if (decoded.email) {
                const [prof] = await db
                  .select()
                  .from(profiles)
                  .where(eq(profiles.email, decoded.email.toLowerCase()))
                  .limit(1);
                if (prof && prof.role !== 'admin') {
                  profileId = prof.id;
                  role = prof.role as 'student' | 'driver';
                }
              }
            } catch {
              // ignore invalid firebase token
            }
          }

          if (!profileId || !role) {
            ws.send(JSON.stringify({ type: 'auth:error', error: 'Invalid token' }));
            return;
          }

          if (registeredClient) {
            clients.delete(registeredClient);
          }

          let studentId: number | undefined;
          let driverId: number | undefined;

          if (role === 'student') {
            const [st] = await db
              .select({ id: students.id })
              .from(students)
              .where(eq(students.profileId, profileId))
              .limit(1);
            studentId = st?.id;
          } else if (role === 'driver') {
            const [dr] = await db
              .select({ id: drivers.id })
              .from(drivers)
              .where(eq(drivers.profileId, profileId))
              .limit(1);
            driverId = dr?.id;
          }

          registeredClient = { ws, role, profileId, studentId, driverId };
          clients.add(registeredClient);
          clearTimeout(timeout);
          ws.send(JSON.stringify({ type: 'auth:ok', role, studentId, driverId }));
        } else if (msg?.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      } catch {
        // ignore malformed frames
      }
    });

    ws.on('close', () => {
      clearTimeout(timeout);
      if (registeredClient) {
        clients.delete(registeredClient);
        registeredClient = null;
      }
    });
  });

  return wss;
}

export function broadcastToStudent(studentId: number, type: string, payload: unknown) {
  const data = JSON.stringify({ type, payload });
  for (const client of clients) {
    if (
      client.role === 'student' &&
      client.studentId === studentId &&
      client.ws.readyState === WebSocket.OPEN
    ) {
      client.ws.send(data);
    }
  }
}

export function broadcastToDriver(driverId: number, type: string, payload: unknown) {
  const data = JSON.stringify({ type, payload });
  for (const client of clients) {
    if (
      client.role === 'driver' &&
      client.driverId === driverId &&
      client.ws.readyState === WebSocket.OPEN
    ) {
      client.ws.send(data);
    }
  }
}

export function broadcastToAdmin(type: string, payload: unknown) {
  const data = JSON.stringify({ type, payload });
  for (const client of clients) {
    if (client.role === 'admin' && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(data);
    }
  }
}

export function broadcastToAllStudents(type: string, payload: unknown) {
  const data = JSON.stringify({ type, payload });
  for (const client of clients) {
    if (client.role === 'student' && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(data);
    }
  }
}
