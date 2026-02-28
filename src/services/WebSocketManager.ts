import { WebSocketServer, WebSocket as WSWebSocket } from 'ws';
import { IncomingMessage, Server } from 'http';
import {
  WebSocketMessage,
  BotRegistrationPayload,
  HeartbeatPayload,
  MentionPayload,
  ResponseCompletePayload,
  FollowUpRequestPayload,
  BotNode,
} from '../models/types.js';
import { createLogger, Logger } from '../utils/logger.js';
import { BotRegistry } from './BotRegistry.js';
import { ResponseCoordinator } from './ResponseCoordinator.js';

interface ExtendedWebSocket extends WSWebSocket {
  id: string;
  isAlive: boolean;
  botId?: string;
}

export class WebSocketManager {
  private wss: WebSocketServer;
  private clients: Map<string, ExtendedWebSocket> = new Map();
  private logger: Logger;
  private botRegistry: BotRegistry;
  private coordinator: ResponseCoordinator;
  private heartbeatInterval: ReturnType<typeof setInterval>;
  private heartbeatIntervalMs: number;

  constructor(
    server: Server,
    botRegistry: BotRegistry,
    coordinator: ResponseCoordinator,
    heartbeatIntervalMs: number = 30000,
    logLevel?: string
  ) {
    this.botRegistry = botRegistry;
    this.coordinator = coordinator;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.logger = createLogger(logLevel);
    this.heartbeatInterval = setInterval(() => {}, this.heartbeatIntervalMs); // Initialize with dummy

    this.wss = new WebSocketServer({ server });
    this.setupWebSocketServer();
    this.setupResponseCallbacks();
    clearInterval(this.heartbeatInterval); // Clear the dummy
    this.startHeartbeat(); // Start the real one
  }

  private setupResponseCallbacks(): void {
    // Note: per-event callbacks are registered in handleMention() when a mention
    // is first received. advanceToNextTurn() dispatches via those event-specific
    // callbacks. A wildcard '*' key was previously registered here but never
    // matched (Map.get uses exact key lookup), so it has been removed.
  }

  private setupWebSocketServer(): void {
    this.wss.on('connection', ((rawWs: any, req: any) => {
      const ws = rawWs as ExtendedWebSocket;
      ws.id = this.generateSocketId();
      ws.isAlive = true;
      
      this.clients.set(ws.id, ws);
      this.logger.info(`WebSocket client connected: ${ws.id}`, {
        ip: req.socket?.remoteAddress,
      });

      ws.on('pong', () => {
        ws.isAlive = true;
      });

      ws.on('message', (data: Buffer) => {
        try {
          const message: WebSocketMessage = JSON.parse(data.toString());
          this.handleMessage(ws, message);
        } catch (error) {
          this.logger.error('Failed to parse WebSocket message', error as Error);
          this.sendError(ws, 'INVALID_MESSAGE', 'Failed to parse message');
        }
      });

      ws.on('close', (code: number, reason: Buffer) => {
        this.handleDisconnect(ws, code, reason.toString());
      });

      ws.on('error', (error: Error) => {
        this.logger.error(`WebSocket error for client ${ws.id}`, error);
      });
    }) as any);
  }

  private handleMessage(ws: ExtendedWebSocket, message: WebSocketMessage): void {
    this.logger.debug(`Received ${message.type} message from ${ws.id}`);

    switch (message.type) {
      case 'register':
        this.handleRegistration(ws, message.payload as BotRegistrationPayload);
        break;
      case 'heartbeat':
        this.handleHeartbeat(ws, message.payload as HeartbeatPayload);
        break;
      case 'mention':
        this.handleMention(ws, message.payload as MentionPayload);
        break;
      case 'response_complete':
        this.handleResponseComplete(ws, message.payload as ResponseCompletePayload);
        break;
      case 'request_follow_up':
        this.handleFollowUpRequest(ws, message.payload as FollowUpRequestPayload);
        break;
      default:
        this.sendError(ws, 'UNKNOWN_TYPE', `Unknown message type: ${(message as any).type}`);
    }
  }

  private handleRegistration(ws: ExtendedWebSocket, payload: BotRegistrationPayload): void {
    const bot: BotNode = {
      id: payload.botId,
      name: payload.name,
      token: payload.token,
      socketId: ws.id,
      guilds: payload.guilds,
      lastHeartbeat: new Date(),
      isOnline: true,
      metadata: payload.metadata || {},
      registeredAt: new Date(),
    };

    this.botRegistry.registerBot(bot);
    ws.botId = bot.id;

    this.sendMessage(ws, {
      type: 'register_ack',
      payload: {
        success: true,
        botId: bot.id,
        registeredAt: bot.registeredAt,
      },
    });

    this.logger.info(`Bot registered via WebSocket: ${payload.name} (${payload.botId})`);
  }

  private handleHeartbeat(ws: ExtendedWebSocket, payload: HeartbeatPayload): void {
    if (!ws.botId) {
      this.sendError(ws, 'NOT_REGISTERED', 'Bot not registered');
      return;
    }

    this.botRegistry.updateBotHeartbeat(ws.botId, payload.guilds);
    ws.isAlive = true;

    this.sendMessage(ws, {
      type: 'heartbeat_ack',
      payload: {
        timestamp: new Date(),
        serverTime: Date.now(),
      },
    });
  }

  private async handleMention(ws: ExtendedWebSocket, payload: MentionPayload): Promise<void> {
    const event = {
      id: payload.eventId,
      messageId: payload.messageId,
      channelId: payload.channelId,
      guildId: payload.guildId,
      authorId: payload.authorId,
      authorName: payload.authorName,
      content: payload.content,
      mentionedBotIds: payload.mentionedBotIds,
      timestamp: payload.timestamp,
    };

    try {
      // Register the advanceToNextTurn callback only once per event.
      // Multiple bots may send 'mention' for the same eventId; the first
      // registration is sufficient since the callback uses the original
      // event metadata (channelId, guildId, etc.) for all subsequent turns.
      const existingTurns = this.coordinator.getTurnsForEvent(event.id);
      if (existingTurns.length === 0) {
        this.coordinator.onResponseApproved(event.id, (turn) => {
          this.logger.info(`Turn approved for bot ${turn.botId}, sending response_request`);
          
          const botWs = this.findBotSocket(turn.botId);
          if (botWs) {
            this.sendMessage(botWs, {
              type: 'response_request',
              payload: {
                turnId: turn.id,
                eventId: turn.eventId,
                botId: turn.botId,
                context: turn.context,
                timeoutAt: turn.timeoutAt,
                originalMessageId: event.messageId,
                channelId: event.channelId,
                guildId: event.guildId,
              },
            });
            
            this.logger.info(`Sent response_request to ${turn.botId} for event ${turn.eventId}`);
          } else {
            this.logger.warn(`Bot ${turn.botId} not connected, cannot send response_request`);
          }
        });
      }

      const turns = await this.coordinator.handleMention(event);
      
      // Send initial response_request to approved bot(s) only
      for (const turn of turns) {
        if (turn.status !== 'approved') continue; // Guard: only dispatch approved turns
        const botWs = this.findBotSocket(turn.botId);
        if (botWs) {
          this.sendMessage(botWs, {
            type: 'response_request',
            payload: {
              turnId: turn.id,
              eventId: turn.eventId,
              botId: turn.botId,
              context: turn.context,
              timeoutAt: turn.timeoutAt,
              originalMessageId: event.messageId,
              channelId: event.channelId,
              guildId: event.guildId,
            },
          });
          
          this.logger.info(`Sent initial response_request to ${turn.botId} for event ${turn.eventId}`);
        }
      }

      this.sendMessage(ws, {
        type: 'mention_ack',
        payload: {
          eventId: event.id,
          turnCount: turns.length,
          coordinated: turns.length > 1,
        },
      });
    } catch (error) {
      this.logger.error('Failed to handle mention', error as Error);
      this.sendError(ws, 'COORDINATION_ERROR', 'Failed to coordinate response');
    }
  }

  private handleResponseComplete(ws: ExtendedWebSocket, payload: ResponseCompletePayload): void {
    const turn = this.coordinator.completeTurn(payload.turnId, payload.responseContent, payload.responseMessageId);
    
    if (!turn) {
      this.sendError(ws, 'TURN_NOT_FOUND', `Turn ${payload.turnId} not found`);
      return;
    }

    this.sendMessage(ws, {
      type: 'response_ack',
      payload: {
        turnId: payload.turnId,
        status: 'completed',
        nextBotId: payload.nextBotId,
      },
    });
  }

  private handleFollowUpRequest(ws: ExtendedWebSocket, payload: FollowUpRequestPayload): void {
    this.logger.info(`Follow-up request from bot ${payload.botId} for event ${payload.eventId}`, {
      targetBotId: payload.targetBotId,
      reason: payload.reason,
    });

    const ack = this.coordinator.handleFollowUpRequest(payload);

    this.sendMessage(ws, {
      type: 'follow_up_ack',
      payload: ack,
    });

    this.logger.info(`Follow-up ${ack.approved ? 'approved' : 'denied'} for bot ${payload.botId}: ${ack.reason}`, {
      turnId: ack.turnId,
      queuePosition: ack.queuePosition,
    });
  }

  private handleDisconnect(ws: ExtendedWebSocket, code: number, reason: string): void {
    this.logger.info(`WebSocket client disconnected: ${ws.id}`, {
      code,
      reason,
      botId: ws.botId,
    });

    if (ws.botId) {
      this.botRegistry.updateBotSocket(ws.botId, undefined);
    }

    this.clients.delete(ws.id);
  }

  private findBotSocket(botId: string): ExtendedWebSocket | undefined {
    const bot = this.botRegistry.getBot(botId);
    if (!bot || !bot.socketId) return undefined;
    return this.clients.get(bot.socketId);
  }

  private sendMessage(ws: ExtendedWebSocket, message: any): void {
    if (ws.readyState === 1) { // OPEN
      ws.send(JSON.stringify(message));
    }
  }

  private sendError(ws: ExtendedWebSocket, code: string, message: string): void {
    this.sendMessage(ws, {
      type: 'error',
      payload: {
        code,
        message,
      },
    });
  }

  private generateSocketId(): string {
    return `ws_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  private startHeartbeat(): void {
    this.heartbeatInterval = setInterval(() => {
      for (const [id, ws] of this.clients) {
        if (!ws.isAlive) {
          this.logger.warn(`Terminating inactive WebSocket: ${id}`);
          ws.terminate();
          this.clients.delete(id);
          continue;
        }

        ws.isAlive = false;
        ws.ping();
      }
    }, this.heartbeatIntervalMs);
  }

  stop(): void {
    clearInterval(this.heartbeatInterval);
    
    for (const ws of this.clients.values()) {
      ws.close();
    }
    
    this.wss.close();
    this.logger.info('WebSocket manager stopped');
  }

  getStats(): { connections: number; bots: number } {
    return {
      connections: this.clients.size,
      bots: this.botRegistry.getOnlineBots().length,
    };
  }
}
