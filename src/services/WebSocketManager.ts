import { randomUUID } from 'crypto';
import { WebSocketServer, WebSocket as WSWebSocket } from 'ws';
import { IncomingMessage, Server } from 'http';
import {
  WebSocketMessage,
  BotRegistrationPayload,
  HeartbeatPayload,
  MentionEvent,
  MentionPayload,
  ResponseCompletePayload,
  FollowUpRequestPayload,
  TurnClaimPayload,
  TurnLeaseRenewedPayload,
  BotNode,
  ResponseTurn,
  CollectiveKnowledgeQueryPayload,
  CollectiveKnowledgeLookupRequestPayload,
  CollectiveKnowledgeLookupResponsePayload,
  CollectiveKnowledgeResultPayload,
  CollectiveKnowledgeResult,
} from '../models/types.js';
import { createLogger, Logger } from '../utils/logger.js';
import { BotRegistry } from './BotRegistry.js';
import { OrchestratorKnowledgeService } from './OrchestratorKnowledgeService.js';
import { ResponseCoordinator } from './ResponseCoordinator.js';
import { StateStore } from './StateStore.js';

interface ExtendedWebSocket extends WSWebSocket {
  id: string;
  isAlive: boolean;
  botId?: string;
}

interface PendingCollectiveKnowledgeQuery {
  requesterSocketId: string;
  requesterBotId: string;
  eventId: string;
  turnId: string;
  query: string;
  maxResults: number;
  queriedBotIds: string[];
  respondedBotIds: Set<string>;
  results: CollectiveKnowledgeResult[];
  timeout: ReturnType<typeof setTimeout>;
}

const ORCHESTRATOR_KNOWLEDGE_SOURCE_ID = 'orchestrator';
const ORCHESTRATOR_KNOWLEDGE_SOURCE_NAME = 'Orchestrator';

export class WebSocketManager {
  private wss: WebSocketServer;
  private clients: Map<string, ExtendedWebSocket> = new Map();
  private logger: Logger;
  private botRegistry: BotRegistry;
  private coordinator: ResponseCoordinator;
  private orchestratorKnowledgeService: OrchestratorKnowledgeService;
  private stateStore: StateStore;
  private responseLeaseMs: number;
  private heartbeatInterval: ReturnType<typeof setInterval>;
  private heartbeatIntervalMs: number;
  private pendingCollectiveKnowledgeQueries: Map<string, PendingCollectiveKnowledgeQuery> = new Map();

  constructor(
    server: Server,
    botRegistry: BotRegistry,
    coordinator: ResponseCoordinator,
    orchestratorKnowledgeService: OrchestratorKnowledgeService,
    stateStore: StateStore,
    responseLeaseMs: number,
    heartbeatIntervalMs: number = 30000,
    logLevel?: string
  ) {
    this.botRegistry = botRegistry;
    this.coordinator = coordinator;
    this.orchestratorKnowledgeService = orchestratorKnowledgeService;
    this.stateStore = stateStore;
    this.responseLeaseMs = responseLeaseMs;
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
      case 'turn_claimed':
        this.handleTurnClaimed(message.payload as TurnClaimPayload);
        break;
      case 'turn_lease_renewed':
        this.handleTurnLeaseRenewed(message.payload as TurnLeaseRenewedPayload);
        break;
      case 'response_complete':
        this.handleResponseComplete(ws, message.payload as ResponseCompletePayload);
        break;
      case 'response_ack_received':
        this.handleResponseAckReceived(ws, message.payload as { turnId: string; botId: string; receivedAt: Date });
        break;
      case 'request_follow_up':
        this.handleFollowUpRequest(ws, message.payload as FollowUpRequestPayload);
        break;
      case 'collective_knowledge_query':
        void this.handleCollectiveKnowledgeQuery(ws, message.payload as CollectiveKnowledgeQueryPayload);
        break;
      case 'collective_knowledge_response':
        this.handleCollectiveKnowledgeResponse(message.payload as CollectiveKnowledgeLookupResponsePayload);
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
      instanceId: payload.instanceId,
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

    this.redispatchApprovedTurns(bot.id);
  }

  private handleHeartbeat(ws: ExtendedWebSocket, payload: HeartbeatPayload): void {
    if (!ws.botId) {
      this.sendError(ws, 'NOT_REGISTERED', 'Bot not registered');
      return;
    }

    this.botRegistry.updateBotHeartbeat(ws.botId, payload.guilds, payload.instanceId);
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
    const event: MentionEvent = {
      id: payload.eventId,
      messageId: payload.messageId,
      channelId: payload.channelId,
      guildId: payload.guildId,
      authorId: payload.authorId,
      authorName: payload.authorName,
      content: payload.content,
      mentionedBotIds: payload.mentionedBotIds,
      timestamp: payload.timestamp,
      triggerKeywords: payload.triggerKeywords,
      replyContext: payload.replyContext,
      imageUrls: payload.imageUrls,
      videoUrls: payload.videoUrls,
      textAttachments: payload.textAttachments,
    };

    try {
      this.stateStore.saveMentionEvent(event);

      // Register the advanceToNextTurn callback only once per event.
      // Multiple bots may send 'mention' for the same eventId; the first
      // registration is sufficient since the callback uses the original
      // event metadata (channelId, guildId, etc.) for all subsequent turns.
      const existingTurns = this.coordinator.getTurnsForEvent(event.id);
      if (existingTurns.length === 0) {
        this.coordinator.onResponseApproved(event.id, (turn) => {
          this.logger.info(`Turn approved for bot ${turn.botId}, sending response_request`);
          this.dispatchResponseRequest(turn);
        });
      }

      const turns = await this.coordinator.handleMention(event);
      
      // Send initial response_request to approved bot(s) only
      for (const turn of turns) {
        if (turn.status !== 'approved') continue; // Guard: only dispatch approved turns
        this.dispatchResponseRequest(turn);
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

    this.coordinator.markResponseAckSent(payload.turnId);
  }

  private handleTurnClaimed(payload: TurnClaimPayload): void {
    const leaseExpiresAt = new Date(Date.now() + this.responseLeaseMs);
    const turn = this.coordinator.markTurnClaimed(
      payload.turnId,
      payload.botId,
      payload.instanceId,
      payload.leaseId,
      leaseExpiresAt,
    );

    if (!turn) {
      this.logger.warn(`Rejected turn_claimed for ${payload.turnId}`, {
        botId: payload.botId,
        instanceId: payload.instanceId,
      });
      return;
    }

    this.logger.info(`Turn ${payload.turnId} claimed`, {
      eventId: payload.eventId,
      botId: payload.botId,
      instanceId: payload.instanceId,
      leaseExpiresAt,
    });
  }

  private handleTurnLeaseRenewed(payload: TurnLeaseRenewedPayload): void {
    const leaseExpiresAt = new Date(Date.now() + this.responseLeaseMs);
    const turn = this.coordinator.renewTurnLease(
      payload.turnId,
      payload.botId,
      payload.instanceId,
      payload.leaseId,
      leaseExpiresAt,
    );

    if (!turn) {
      this.logger.warn(`Rejected turn_lease_renewed for ${payload.turnId}`, {
        botId: payload.botId,
        instanceId: payload.instanceId,
      });
      return;
    }

    this.logger.debug(`Turn ${payload.turnId} lease renewed`, {
      eventId: payload.eventId,
      botId: payload.botId,
      instanceId: payload.instanceId,
      leaseExpiresAt,
    });
  }

  private handleResponseAckReceived(ws: ExtendedWebSocket, payload: { turnId: string; botId: string; receivedAt: Date }): void {
    const turn = this.coordinator.markResponseAckReceived(
      payload.turnId,
      payload.botId,
      new Date(payload.receivedAt)
    );

    if (!turn) {
      this.logger.warn(`Received response_ack_received for unknown or mismatched turn ${payload.turnId}`, {
        botId: payload.botId,
      });
      return;
    }

    this.logger.info(`End-to-end acknowledgement recorded for turn ${payload.turnId}`, {
      eventId: turn.eventId,
      botId: turn.botId,
    });
  }

  private handleFollowUpRequest(ws: ExtendedWebSocket, payload: FollowUpRequestPayload): void {
    this.logger.info(`Follow-up request from bot ${payload.botId} for event ${payload.eventId}`, {
      turnId: payload.turnId,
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

  private async handleCollectiveKnowledgeQuery(ws: ExtendedWebSocket, payload: CollectiveKnowledgeQueryPayload): Promise<void> {
    const requesterBot = ws.botId;
    if (!requesterBot || requesterBot !== payload.botId) {
      this.sendError(ws, 'INVALID_COLLECTIVE_KNOWLEDGE_QUERY', 'Collective knowledge query bot mismatch');
      return;
    }

    const candidateBotIds = this.coordinator.getCollectiveKnowledgeParticipants(payload.eventId, payload.botId, payload.guildId);
    const queriedBotIds = candidateBotIds.filter((botId) => !!this.findBotSocket(botId));
    const maxResults = Math.max(1, Math.min(payload.maxResults || 5, 10));
    const orchestratorResults = (await this.orchestratorKnowledgeService.findCandidates(payload.query, maxResults)).map((result) => ({
      ...result,
      sourceBotId: ORCHESTRATOR_KNOWLEDGE_SOURCE_ID,
      sourceBotName: ORCHESTRATOR_KNOWLEDGE_SOURCE_NAME,
    }));
    const queriedSourceIds = [...queriedBotIds];
    const respondedSourceIds = new Set<string>();

    if (this.orchestratorKnowledgeService.hasDocuments()) {
      queriedSourceIds.push(ORCHESTRATOR_KNOWLEDGE_SOURCE_ID);
      respondedSourceIds.add(ORCHESTRATOR_KNOWLEDGE_SOURCE_ID);
    }

    if (queriedBotIds.length === 0 && orchestratorResults.length === 0) {
      this.sendCollectiveKnowledgeResult(ws, {
        queryId: payload.queryId,
        eventId: payload.eventId,
        turnId: payload.turnId,
        botId: payload.botId,
        query: payload.query,
        results: [],
        queriedBotIds: [],
        respondedBotIds: [],
      });
      return;
    }

    if (queriedBotIds.length === 0) {
      this.sendCollectiveKnowledgeResult(ws, {
        queryId: payload.queryId,
        eventId: payload.eventId,
        turnId: payload.turnId,
        botId: payload.botId,
        query: payload.query,
        results: this.deduplicateCollectiveKnowledgeResults(orchestratorResults).slice(0, maxResults),
        queriedBotIds: queriedSourceIds,
        respondedBotIds: Array.from(respondedSourceIds),
      });
      return;
    }

    const timeout = setTimeout(() => {
      this.finalizeCollectiveKnowledgeQuery(payload.queryId);
    }, 5000);

    this.pendingCollectiveKnowledgeQueries.set(payload.queryId, {
      requesterSocketId: ws.id,
      requesterBotId: payload.botId,
      eventId: payload.eventId,
      turnId: payload.turnId,
      query: payload.query,
      maxResults,
      queriedBotIds: queriedSourceIds,
      respondedBotIds: respondedSourceIds,
      results: [...orchestratorResults],
      timeout,
    });

    for (const botId of queriedBotIds) {
      const targetWs = this.findBotSocket(botId)!;

      const requestPayload: CollectiveKnowledgeLookupRequestPayload = {
        queryId: payload.queryId,
        eventId: payload.eventId,
        turnId: payload.turnId,
        requestingBotId: payload.botId,
        query: payload.query,
        maxResults,
        guildId: payload.guildId,
      };

      this.sendMessage(targetWs, {
        type: 'collective_knowledge_request',
        payload: requestPayload,
      });
    }
  }

  private handleCollectiveKnowledgeResponse(payload: CollectiveKnowledgeLookupResponsePayload): void {
    const pending = this.pendingCollectiveKnowledgeQueries.get(payload.queryId);
    if (!pending) {
      return;
    }

    if (!pending.queriedBotIds.includes(payload.botId)) {
      return;
    }

    pending.respondedBotIds.add(payload.botId);
    pending.results.push(
      ...payload.results.map((result) => ({
        ...result,
        sourceBotId: payload.botId,
        sourceBotName: payload.botName,
      }))
    );

    if (pending.respondedBotIds.size >= pending.queriedBotIds.length) {
      this.finalizeCollectiveKnowledgeQuery(payload.queryId);
    }
  }

  private finalizeCollectiveKnowledgeQuery(queryId: string): void {
    const pending = this.pendingCollectiveKnowledgeQueries.get(queryId);
    if (!pending) {
      return;
    }

    clearTimeout(pending.timeout);
    this.pendingCollectiveKnowledgeQueries.delete(queryId);

    const requesterWs = this.clients.get(pending.requesterSocketId);
    if (!requesterWs) {
      return;
    }

    const results = this.deduplicateCollectiveKnowledgeResults(pending.results)
      .sort((a, b) => b.relevanceScore - a.relevanceScore)
      .slice(0, pending.maxResults);

    this.sendCollectiveKnowledgeResult(requesterWs, {
      queryId,
      eventId: pending.eventId,
      turnId: pending.turnId,
      botId: pending.requesterBotId,
      query: pending.query,
      results,
      queriedBotIds: pending.queriedBotIds,
      respondedBotIds: Array.from(pending.respondedBotIds),
    });
  }

  private deduplicateCollectiveKnowledgeResults(results: CollectiveKnowledgeResult[]): CollectiveKnowledgeResult[] {
    const deduplicated = new Map<string, CollectiveKnowledgeResult>();

    for (const result of results) {
      const fingerprint = this.buildKnowledgeFingerprint(result);
      const existing = deduplicated.get(fingerprint);
      if (!existing) {
        deduplicated.set(fingerprint, { ...result });
        continue;
      }

      if (result.relevanceScore > existing.relevanceScore) {
        existing.title = result.title;
        existing.topic = result.topic;
        existing.type = result.type;
        existing.url = result.url;
        existing.relevanceScore = result.relevanceScore;
        existing.preview = result.preview;
        existing.excerpt = result.excerpt;
      }

      existing.matchedKeywords = Array.from(new Set([...existing.matchedKeywords, ...result.matchedKeywords]));
      existing.sourceBotId = this.mergeSourceValues(existing.sourceBotId, result.sourceBotId);
      existing.sourceBotName = this.mergeSourceValues(existing.sourceBotName, result.sourceBotName);
    }

    return Array.from(deduplicated.values());
  }

  private buildKnowledgeFingerprint(result: CollectiveKnowledgeResult): string {
    if (result.url) {
      return `url:${result.url.trim().toLowerCase()}`;
    }

    return `title:${this.normalizeKnowledgeValue(result.topic)}::${this.normalizeKnowledgeValue(result.title)}`;
  }

  private normalizeKnowledgeValue(value: string): string {
    return value
      .toLowerCase()
      .replace(/<[^>]+>/g, ' ')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private mergeSourceValues(existing: string, incoming: string): string {
    return Array.from(new Set([...existing.split(',').map((value) => value.trim()).filter(Boolean), incoming.trim()])).join(', ');
  }

  private sendCollectiveKnowledgeResult(ws: ExtendedWebSocket, payload: CollectiveKnowledgeResultPayload): void {
    this.sendMessage(ws, {
      type: 'collective_knowledge_result',
      payload,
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

  private dispatchResponseRequest(turn: ResponseTurn): void {
    const botWs = this.findBotSocket(turn.botId);
    if (!botWs) {
      this.logger.warn(`Bot ${turn.botId} not connected, cannot send response_request`);
      return;
    }

    const bot = this.botRegistry.getBot(turn.botId);
    const eventSnapshot = this.stateStore.getMentionEvent(turn.eventId);
    const deliveryAttempt = this.stateStore.incrementDeliveryAttempt(turn.id, bot?.instanceId);
    const leaseId = randomUUID();
    const leaseExpiresAt = new Date(Date.now() + this.responseLeaseMs);
    turn.deliveryAttemptCount = deliveryAttempt;
    turn.assignedInstanceId = bot?.instanceId;
    turn.lastDeliveryAt = new Date();
    turn.leaseId = leaseId;
    turn.leaseExpiresAt = leaseExpiresAt;
    turn.claimedAt = undefined;
    this.stateStore.saveTurn(turn);

    this.sendMessage(botWs, {
      type: 'response_request',
      payload: {
        turnId: turn.id,
        eventId: turn.eventId,
        botId: turn.botId,
        context: turn.context,
        timeoutAt: turn.timeoutAt,
        originalMessageId: eventSnapshot?.messageId,
        channelId: eventSnapshot?.channelId,
        guildId: eventSnapshot?.guildId,
        eventSnapshot: eventSnapshot
          ? {
              ...eventSnapshot,
              eventId: eventSnapshot.id,
            }
          : undefined,
        deliveryAttempt,
        leaseId,
        leaseExpiresAt,
      },
    });
    this.logger.info(`Sent response_request to ${turn.botId} for event ${turn.eventId}`, {
      deliveryAttempt,
      instanceId: bot?.instanceId,
    });
  }

  private redispatchApprovedTurns(botId: string): void {
    const instanceId = this.botRegistry.getBot(botId)?.instanceId;
    const approvedTurns = this.coordinator.getRecoverableTurnsForBot(botId, instanceId);
    for (const turn of approvedTurns) {
      this.logger.info(`Redispatching approved turn ${turn.id} to reconnected bot ${botId}`);
      this.dispatchResponseRequest(turn);
    }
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
