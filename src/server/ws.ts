import type { Server as HttpServer } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { verifySessionToken } from '../lib/auth-utils.ts';
import { adminAuth } from '../lib/firebase-admin.ts';
import { getSupabaseAdmin } from '../lib/supabase-admin.ts';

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
          const supabaseAdmin = getSupabaseAdmin();
          if (!supabaseAdmin) {
            ws.send(JSON.stringify({ type: 'auth:error', error: 'Supabase not configured' }));
            return;
          }

          let profileId: number | null = null;
          let role: 'student' | 'driver' | 'admin' | null = null;

          // 1. Server-signed HMAC session token (required for Admin)
          const session = verifySessionToken(msg.token);
          if (session) {
            if (session.role === 'admin') {
              const { data: cred } = await supabaseAdmin
                .from('admin_credentials')
                .select('token_version')
                .eq('profile_id', session.profileId)
                .maybeSingle();
              if (cred && typeof session.tokenVersion === 'number' && session.tokenVersion === cred.token_version) {
                profileId = session.profileId;
                role = 'admin';
              }
            } else {
              profileId = session.profileId;
              role = session.role;
            }
          } else {
            // 2. Supabase Auth JWT (Student / Driver)
            try {
              const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(msg.token);
              if (!userErr && userData?.user) {
                const email = (userData.user.email || '').trim().toLowerCase();
                let { data: prof } = await supabaseAdmin
                  .from('profiles')
                  .select('id, role')
                  .eq('auth_user_id', userData.user.id)
                  .maybeSingle();

                if (!prof && email) {
                  const { data: byEmail } = await supabaseAdmin
                    .from('profiles')
                    .select('id, role')
                    .eq('email', email)
                    .maybeSingle();
                  prof = byEmail;
                }

                if (prof && prof.role !== 'admin') {
                  profileId = prof.id;
                  role = prof.role as 'student' | 'driver';
                }
              }
            } catch {
              // ignore and try Firebase fallback
            }

            // 3. Firebase ID token fallback (Student / Driver)
            if (!profileId) {
              try {
                const decoded = await adminAuth.verifyIdToken(msg.token);
                if (decoded.email) {
                  const { data: prof } = await supabaseAdmin
                    .from('profiles')
                    .select('id, role')
                    .eq('email', decoded.email.toLowerCase())
                    .maybeSingle();
                  if (prof && prof.role !== 'admin') {
                    profileId = prof.id;
                    role = prof.role as 'student' | 'driver';
                  }
                }
              } catch {
                // ignore invalid firebase token
              }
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
            const { data: st } = await supabaseAdmin
              .from('students')
              .select('id')
              .eq('profile_id', profileId)
              .maybeSingle();
            studentId = st?.id;
          } else if (role === 'driver') {
            const { data: dr } = await supabaseAdmin
              .from('drivers')
              .select('id')
              .eq('profile_id', profileId)
              .maybeSingle();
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
