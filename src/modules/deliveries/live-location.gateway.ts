import { HttpException, Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { MAX_PAGE_SIZE } from '../../common/dto/pagination.dto';
import { AuthGuard } from '../auth/guards/auth.guard';
import {
  LiveLocationService,
  type LocationScope,
} from './live-location.service';

type Connection = {
  refresh: (id?: string, statusChanged?: boolean) => void;
  alive: boolean;
};

@Injectable()
export class LiveLocationGateway implements OnModuleDestroy {
  private readonly connections = new Map<WebSocket, Connection>();
  private server?: WebSocketServer;
  private heartbeat?: NodeJS.Timeout;

  constructor(
    private readonly config: ConfigService,
    private readonly auth: AuthGuard,
    private readonly location: LiveLocationService,
  ) {}

  attach(http: Server) {
    const server = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    this.server = server;
    const origins = this.config.get<string[]>('app.corsOrigins') ?? [];
    http.on('upgrade', (request, socket, head) => {
      if (
        request.url !== '/ws/live-location' ||
        !request.headers.origin ||
        !origins.includes(request.headers.origin) ||
        server.clients.size >= 500
      ) {
        socket.destroy();
        return;
      }
      server.handleUpgrade(request, socket, head, (client) =>
        this.connect(client),
      );
    });
    this.location.listen(
      (id, statusChanged) => {
        for (const connection of this.connections.values())
          connection.refresh(id, statusChanged);
      },
      () => {
        for (const connection of this.connections.values())
          connection.refresh();
      },
      () => {
        for (const socket of this.connections.keys()) socket.close(1013);
      },
    );
    this.heartbeat = setInterval(() => {
      for (const [socket, connection] of this.connections) {
        if (!connection.alive) {
          socket.terminate();
          continue;
        }
        connection.alive = false;
        socket.ping();
        connection.refresh();
      }
    }, 10_000);
    this.heartbeat.unref();
  }

  private connect(socket: WebSocket) {
    const deadline = setTimeout(() => socket.close(1008), 5_000);
    let received = false;
    let expiry: NodeJS.Timeout | undefined;
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearTimeout(deadline);
      clearTimeout(expiry);
      this.connections.delete(socket);
    });
    socket.on('message', (raw, binary) => {
      if (received || binary) {
        socket.close(1008);
        return;
      }
      received = true;
      try {
        const message = JSON.parse(raw.toString()) as {
          token?: unknown;
          deliveryId?: unknown;
          take?: unknown;
          skip?: unknown;
        };
        if (!message || typeof message.token !== 'string' || !message.token) {
          socket.close(1008);
          return;
        }
        const scope = this.scope(message);
        if (!scope) {
          socket.close(1008);
          return;
        }
        const token = message.token;
        let generation = 0;
        let running = false;
        let pending = false;
        let visible = new Set<string>();
        const send = (data: unknown) => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (socket.bufferedAmount > 128 * 1024) {
            socket.terminate();
            return;
          }
          socket.send(JSON.stringify(data));
        };
        const sendSnapshot = async () => {
          running = true;
          try {
            while (pending && socket.readyState === WebSocket.OPEN) {
              pending = false;
              const started = generation;
              const user = await this.auth.authenticate(token);
              if (!Number.isFinite(user.exp)) {
                socket.close(4001);
                return;
              }
              expiry ??= setTimeout(
                () => socket.close(4001),
                Math.max(0, user.exp * 1_000 - Date.now()),
              );
              const snapshot = await this.location.snapshot(
                user.user.id,
                scope,
              );
              if (socket.readyState !== WebSocket.OPEN) return;
              clearTimeout(deadline);
              if (generation === started) {
                visible = new Set(snapshot.items.map((item) => item.id));
                send({ type: 'snapshot', ...snapshot });
              }
            }
          } catch (error) {
            const status =
              error instanceof HttpException ? error.getStatus() : 503;
            socket.close(
              status === 401
                ? 4001
                : status === 403 || status === 404
                  ? 4003
                  : 1013,
            );
          } finally {
            running = false;
          }
        };
        const connection: Connection = {
          alive: true,
          refresh: (id, statusChanged) => {
            if (
              id &&
              ('deliveryId' in scope
                ? scope.deliveryId !== id
                : !statusChanged && !visible.has(id))
            )
              return;
            if (id && statusChanged) {
              generation += 1;
              if (visible.has(id)) send({ type: 'clear', id });
            }
            pending = true;
            if (!running) void sendSnapshot();
          },
        };
        socket.on('pong', () => {
          connection.alive = true;
        });
        this.connections.set(socket, connection);
        connection.refresh();
      } catch {
        socket.close(1008);
      }
    });
  }

  private scope(message: {
    deliveryId?: unknown;
    take?: unknown;
    skip?: unknown;
  }): LocationScope | null {
    if (
      typeof message.deliveryId === 'string' &&
      isUUID(message.deliveryId) &&
      message.take === undefined &&
      message.skip === undefined
    ) {
      return { deliveryId: message.deliveryId.toLowerCase() };
    }
    const { take, skip } = message;
    if (
      message.deliveryId === undefined &&
      typeof take === 'number' &&
      Number.isSafeInteger(take) &&
      take >= 1 &&
      take <= MAX_PAGE_SIZE &&
      typeof skip === 'number' &&
      Number.isSafeInteger(skip) &&
      skip >= 0 &&
      skip <= 2_147_483_647
    ) {
      return { take, skip };
    }
    return null;
  }

  onModuleDestroy() {
    clearInterval(this.heartbeat);
    for (const socket of this.server?.clients ?? []) socket.terminate();
    this.server?.close();
  }
}
