import { Server as HttpServer } from 'http';
import { Server, Socket } from 'socket.io';
import admin from 'firebase-admin';
import { Vps } from '../models/Vps';
import { OrganizationMember } from '../models/Organization';
import { isOtpVerified } from './authSessionCache';
import { terminalDenialReason, TerminalClient } from './terminalAccess';
import { logger } from '../utils/logger';

// Map to track active agents: vpsId -> socketId
const agentSockets = new Map<string, string>();

// How soon an open terminal closes after its user loses access.
const ACCESS_RECHECK_MS = 30 * 1000;

export const initSocketServer = (httpServer: HttpServer) => {
  const io = new Server(httpServer, {
    cors: {
      origin: true,
      methods: ["GET", "POST"],
      credentials: true
    },
    path: '/api/socket',
  });

  // --- Middleware ---
  io.use(async (socket, next) => {
    const { type } = socket.handshake.auth;

    try {
      // 1. Agent Auth
      if (type === 'agent') {
        const { vpsId, apiKey } = socket.handshake.auth;
        if (typeof vpsId !== 'string' || typeof apiKey !== 'string') return next(new Error('Invalid Agent Credentials'));
        const vps = await Vps.findOne({ _id: vpsId }).select('+apiKey');

        if (!vps || vps.apiKey !== apiKey) return next(new Error('Invalid Agent Credentials'));

        socket.data.vpsId = vpsId;
        socket.data.role = 'agent';
        return next();
      }

      // 2. Client Auth
      if (type === 'client') {
        const { token, orgId } = socket.handshake.auth;
        if (!token) return next(new Error('Missing Auth Token'));
        if (orgId && typeof orgId !== 'string') return next(new Error('Invalid organization'));

        // Demo sessions may connect, but terminalDenialReason refuses them a shell:
        // this token is a public constant and proves nothing about the caller.
        if (token === 'demo-token') {
          socket.data.uid = 'demo-user';
          socket.data.role = 'client';
          socket.data.isDemo = true;
          return next();
        }

        const decodedToken = await admin.auth().verifyIdToken(token);
        // Same second factor as the REST API; a shell must not be easier to reach.
        const authTime = Number(decodedToken.auth_time) || 0;
        if (!await isOtpVerified(decodedToken.uid, authTime)) {
          return next(new Error('Verification required'));
        }
        socket.data.uid = decodedToken.uid;
        socket.data.authTime = authTime;
        socket.data.role = 'client';

        if (orgId) {
          const member = await OrganizationMember.findOne({ orgId, userId: decodedToken.uid }).lean();
          if (!member) return next(new Error('Not a member of this organization'));
          socket.data.orgId = orgId;
        }

        return next();
      }

      return next(new Error('Unknown Connection Type'));
    } catch (err) {
      logger.error('Socket Auth Error', err);
      return next(new Error('Authentication Failed'));
    }
  });

  io.on('connection', (socket) => {
    if (socket.data.role === 'agent') {
      handleAgentConnection(socket);
    } else {
      handleClientConnection(socket, io);
    }
  });

  return io;
};

// --- Agent Logic ---
const handleAgentConnection = (socket: Socket) => {
  const vpsId = socket.data.vpsId;
  agentSockets.set(vpsId, socket.id);
  logger.info(`[Socket] Agent connected: ${vpsId}`);

  socket.join(`vps:${vpsId}`);

  socket.on('disconnect', () => {
    // A late disconnect must not remove the connection that replaced this one.
    if (agentSockets.get(vpsId) === socket.id) agentSockets.delete(vpsId);
    logger.info(`[Socket] Agent disconnected: ${vpsId}`);
  });

  socket.on('term:output', (data) => {
    socket.to(`vps:${vpsId}`).emit('term:output', data);
  });
};

// --- Client Logic ---
const handleClientConnection = (socket: Socket, io: Server) => {
  // Track which VPS this user is currently viewing to handle cleanup
  let currentVpsId: string | null = null;
  let accessCheck: NodeJS.Timeout | undefined;

  const leaveTerminal = () => {
    clearInterval(accessCheck);
    if (!currentVpsId) return;
    const vpsId = currentVpsId;
    currentVpsId = null;
    socket.leave(`vps:${vpsId}`);

    // Kill the shell once no client is left. The agent itself is in the room too.
    const agentSocketId = agentSockets.get(vpsId);
    const room = io.sockets.adapter.rooms.get(`vps:${vpsId}`) ?? new Set<string>();
    const clientsLeft = [...room].some((id) => id !== agentSocketId);
    if (!clientsLeft && agentSocketId) {
      logger.info(`[Socket] Room vps:${vpsId} empty. Killing PTY.`);
      io.to(agentSocketId).emit('term:destroy');
    }
  };

  // Joining is not a permanent grant: close the shell when the user is removed
  // from the organization, demoted, or signed out everywhere while it is open.
  const recheckAccess = async (vpsId: string) => {
    try {
      const denied = await terminalDenialReason(socket.data as TerminalClient, vpsId)
        ?? (await isOtpVerified(socket.data.uid, socket.data.authTime) ? null : 'Your session has ended. Please sign in again.');
      if (!denied || currentVpsId !== vpsId) return;
      logger.warn(`[Socket] Terminal closed for ${socket.data.uid}: ${denied}`);
      leaveTerminal();
      socket.emit('term:error', denied);
    } catch (err) {
      logger.error('[Socket] Terminal access re-check failed; retrying', err);
    }
  };

  socket.on('term:connect', async (payload) => {
    const vpsId = payload?.vpsId;
    try {
      const denied = await terminalDenialReason(socket.data as TerminalClient, vpsId);
      if (denied) {
        logger.warn(`[Socket] Terminal refused for ${socket.data.uid}: ${denied}`);
        socket.emit('term:error', denied);
        return;
      }
    } catch (err) {
      logger.error('[Socket] Terminal authorization failed', err);
      socket.emit('term:error', 'Could not verify access. Please try again.');
      return;
    }

    if (!agentSockets.has(vpsId)) {
      socket.emit('term:error', 'Agent is offline');
      return;
    }

    // The checks above are async: the client may be gone by now.
    if (!socket.connected) return;
    if (currentVpsId !== vpsId) leaveTerminal();

    // 2. Join Room
    socket.join(`vps:${vpsId}`);
    currentVpsId = vpsId;
    clearInterval(accessCheck);
    accessCheck = setInterval(() => recheckAccess(vpsId), ACCESS_RECHECK_MS);

    // 3. Trigger Spawn
    // We send this to the specific agent socket ID to be safe
    const agentSocketId = agentSockets.get(vpsId);
    if (agentSocketId) {
      io.to(agentSocketId).emit('term:spawn', { cols: 80, rows: 24 });
    }

    logger.info(`[Socket] User ${socket.data.uid} joined terminal ${vpsId}`);
  });

  // Payloads are untrusted. A null one, or an id that cannot become a string, would
  // throw out of the handler and take the whole API process down.
  socket.on('term:input', (payload) => {
    const { vpsId, data } = payload ?? {};
    if (typeof vpsId === 'string' && socket.rooms.has(`vps:${vpsId}`)) {
      const agentSocketId = agentSockets.get(vpsId);
      if (agentSocketId) io.to(agentSocketId).emit('term:input', data);
    }
  });

  socket.on('term:resize', (payload) => {
    const { vpsId, cols, rows } = payload ?? {};
    if (typeof vpsId === 'string' && socket.rooms.has(`vps:${vpsId}`)) {
      const agentSocketId = agentSockets.get(vpsId);
      if (agentSocketId) io.to(agentSocketId).emit('term:resize', { cols, rows });
    }
  });

  socket.on('disconnect', leaveTerminal);
};
