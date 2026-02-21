import WebSocket from 'ws';
import {
  BotNode,
  MentionEvent,
  ResponseTurn,
  MessageContext,
  WebSocketMessage,
  BotRegistrationPayload,
  HeartbeatPayload,
  MentionPayload,
  ResponseCompletePayload,
  ResponseRequestPayload,
} from '../models/types.js';
import { createLogger, Logger } from '../utils/logger.js';

export interface LumiaBotConfig {
  orchestratorUrl: string;
  apiKey: string;
  botId: string;
  botName: string;
  token: string;
  guilds: string[];
  metadata?: Record<string, any>;
  reconnectIntervalMs?: number;
  maxReconnectAttempts?: number;
}

export type ResponseHandler = (context: MessageContext) => Promise<string>;

export class LumiaBotIntegration {
  private ws: WebSocket | null = null;
  private config: LumiaBotConfig;
  private logger: Logger;
  private isConnected: boolean = false;
  private reconnectAttempts: number = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private responseHandler: ResponseHandler | null = null;
  private pendingTurns: Map<string, ResponseTurn> = new Map();

  constructor(config: LumiaBotConfig, logLevel?: string) {
    this.config = {
      reconnectIntervalMs: 5000,
      maxReconnectAttempts: 10,
      ...config,
    };
    this.logger = createLogger(logLevel);
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.isConnected) {
        this.logger.warn('Already connected to orchestrator');
        resolve();
        return;
      }

      const wsUrl = `${this.config.orchestratorUrl.replace(/^http/, 'ws')}/ws`;
      
      this.logger.info(`Connecting to orchestrator at ${wsUrl}`);
      
      this.ws = new WebSocket(wsUrl, {
        headers: {
          'X-API-Key': this.config.apiKey,
        },
      });

      this.ws.on('open', () => {
        this.logger.info('Connected to orchestrator');
        this.isConnected = true;
        this.reconnectAttempts = 0;
        
        this.register();
        this.startHeartbeat();
        
        resolve();
      });

      this.ws.on('message', (data: Buffer) => {
        try {
          const message: WebSocketMessage = JSON.parse(data.toString());
          this.handleMessage(message);
        } catch (error) {
          this.logger.error('Failed to parse message', error as Error);
        }
      });

      this.ws.on('close', (code: number, reason: Buffer) => {
        this.logger.info(`Connection closed: ${code} - ${reason.toString()}`);
        this.handleDisconnect();
      });

      this.ws.on('error', (error: Error) => {
        this.logger.error('WebSocket error', error);
        reject(error);
      });

      setTimeout(() => {
        if (!this.isConnected) {
          reject(new Error('Connection timeout'));
        }
      }, 10000);
    });
  }

  disconnect(): void {
    this.logger.info('Disconnecting from orchestrator');
    
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    
    this.isConnected = false;
    this.reconnectAttempts = 0;
  }

  setResponseHandler(handler: ResponseHandler): void {
    this.responseHandler = handler;
  }

  updateGuilds(guilds: string[]): void {
    if (!this.isConnected || !this.ws) {
      this.logger.warn('Cannot update guilds: not connected');
      return;
    }

    const payload: HeartbeatPayload = {
      botId: this.config.botId,
      timestamp: new Date(),
      guilds,
      status: 'online',
    };

    this.sendMessage({
      type: 'heartbeat',
      payload,
    });
  }

  private register(): void {
    if (!this.ws) return;

    const payload: BotRegistrationPayload = {
      botId: this.config.botId,
      name: this.config.botName,
      token: this.config.token,
      guilds: this.config.guilds,
      metadata: this.config.metadata,
    };

    this.sendMessage({
      type: 'register',
      payload,
    });

    this.logger.info(`Registering bot: ${this.config.botName} (${this.config.botId})`);
  }

  private startHeartbeat(): void {
    this.heartbeatInterval = setInterval(() => {
      if (!this.isConnected || !this.ws) return;

      const payload: HeartbeatPayload = {
        botId: this.config.botId,
        timestamp: new Date(),
        status: 'online',
      };

      this.sendMessage({
        type: 'heartbeat',
        payload,
      });
    }, 30000);
  }

  private handleMessage(message: WebSocketMessage): void {
    switch (message.type) {
      case 'register_ack':
        this.logger.info('Registration acknowledged by orchestrator');
        break;
      case 'heartbeat_ack':
        break;
      case 'response_request':
        this.handleResponseRequest(message.payload as any);
        break;
      case 'banter_invite':
        this.handleBanterInvite(message.payload as any);
        break;
      case 'error':
        this.logger.error('Error from orchestrator', new Error((message.payload as any).message));
        break;
      default:
        this.logger.warn(`Unknown message type: ${(message as any).type}`);
    }
  }

  private async handleResponseRequest(payload: any): Promise<void> {
    const { turnId, context } = payload;
    
    this.logger.info(`Received response request for turn ${turnId}`);
    
    if (!this.responseHandler) {
      this.logger.warn('No response handler set');
      this.sendResponseComplete(turnId, '');
      return;
    }

    try {
      const response = await this.responseHandler(context);
      this.sendResponseComplete(turnId, response);
    } catch (error) {
      this.logger.error('Response handler failed', error as Error);
      this.sendResponseComplete(turnId, '');
    }
  }

  private handleBanterInvite(payload: any): void {
    this.logger.info(`Received banter invite for session ${payload.sessionId}`);
  }

  private sendResponseComplete(turnId: string, responseContent: string): void {
    const payload: ResponseCompletePayload = {
      turnId,
      botId: this.config.botId,
      responseContent,
    };

    this.sendMessage({
      type: 'response_complete',
      payload,
    });
  }

  private sendMessage(message: any): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  private handleDisconnect(): void {
    this.isConnected = false;
    
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }

    if (this.reconnectAttempts < (this.config.maxReconnectAttempts || 10)) {
      this.reconnectAttempts++;
      this.logger.info(`Attempting to reconnect (${this.reconnectAttempts}/${this.config.maxReconnectAttempts})...`);
      
      this.reconnectTimer = setTimeout(() => {
        this.connect().catch(error => {
          this.logger.error('Reconnection failed', error);
        });
      }, this.config.reconnectIntervalMs);
    } else {
      this.logger.error('Max reconnection attempts reached');
    }
  }

  isConnectedToOrchestrator(): boolean {
    return this.isConnected;
  }

  getPendingTurns(): ResponseTurn[] {
    return Array.from(this.pendingTurns.values());
  }
}
