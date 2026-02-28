import {
  MentionEvent,
  ResponseTurn,
  MessageContext,
  ContextMessage,
  BotNode,
  BanterSession,
  FollowUpRequestPayload,
  FollowUpAckPayload,
} from '../models/types.js';
import { createLogger, Logger } from '../utils/logger.js';
import { BotRegistry } from './BotRegistry.js';
import { v4 as uuidv4 } from 'uuid';

interface CoordinatorConfig {
  maxResponseTurns: number;
  responseTimeoutMs: number;
  banterCooldownMs: number;
  enableBanterSystem: boolean;
  enableResponseCap: boolean;
  enableCrossGuildDetection: boolean;
}

export class ResponseCoordinator {
  private turns: Map<string, ResponseTurn> = new Map();
  private sessions: Map<string, BanterSession> = new Map();
  private conversationHistory: Map<string, ContextMessage[]> = new Map();
  private logger: Logger;
  private config: CoordinatorConfig;
  private botRegistry: BotRegistry;
  private responseCallbacks: Map<string, (turn: ResponseTurn) => void> = new Map();
  private eventBotOrder: Map<string, string[]> = new Map();

  constructor(config: CoordinatorConfig, botRegistry: BotRegistry, logLevel?: string) {
    this.config = config;
    this.botRegistry = botRegistry;
    this.logger = createLogger(logLevel);
    
    this.startCleanupInterval();
  }

  async handleMention(event: MentionEvent): Promise<ResponseTurn[]> {
    this.logger.info(`Handling mention event ${event.id}`, {
      mentionedBots: event.mentionedBotIds,
      guildId: event.guildId,
    });

    // Idempotency: if turns already exist for this event, merge any new bot IDs.
    // Return ONLY newly auto-approved turns (late arrivals when all prior turns
    // are done). Return empty array for duplicate notifications — the original
    // call already dispatched the first approved turn, and advanceToNextTurn
    // handles subsequent ones via callbacks.
    const existingTurns = this.getTurnsForEvent(event.id);
    if (existingTurns.length > 0) {
      // Check if there are new bot IDs not yet in the existing turns
      const existingBotIds = new Set(existingTurns.map(t => t.botId));
      const newBotIds = event.mentionedBotIds.filter(id => !existingBotIds.has(id));
      const newlyApprovedTurns: ResponseTurn[] = [];

      if (newBotIds.length > 0) {
        // Add new bots as additional coordinated turns
        const maxOrder = Math.max(...existingTurns.map(t => t.order));
        const context = existingTurns[0].context;
        const hasActiveTurns = existingTurns.some(t => t.status === 'approved' || t.status === 'pending');

        for (let i = 0; i < newBotIds.length; i++) {
          const bot = this.botRegistry.getBot(newBotIds[i]);
          if (!bot || !bot.isOnline) continue;

          const turn = this.createTurn(event, newBotIds[i], maxOrder + 1 + i, true, context ? { ...context } : undefined);
          
          // If all prior turns are done, auto-approve the first new turn
          if (!hasActiveTurns && i === 0) {
            turn.status = 'approved';
            newlyApprovedTurns.push(turn);
            this.logger.info(`Auto-approved late-arriving bot ${newBotIds[i]} for event ${event.id} (no active turns remain)`);
          }

          this.logger.info(`Added new bot ${newBotIds[i]} to existing event ${event.id} at order ${turn.order}`);
        }
      }

      this.logger.info(`Event ${event.id} already coordinated, returning only newly approved turns`, {
        existingCount: existingTurns.length,
        newBotIds,
        newlyApprovedCount: newlyApprovedTurns.length,
      });
      // Only return newly auto-approved turns that need initial dispatch.
      // Do NOT re-return existing approved turns — they were already dispatched.
      return newlyApprovedTurns;
    }

    // Get all registered bots in this guild
    const registeredBotsInGuild = this.botRegistry.getBotsInGuild(event.guildId);
    this.logger.debug(`Found ${registeredBotsInGuild.length} registered bots in guild ${event.guildId}`, {
      botNames: registeredBotsInGuild.map(b => b.name),
    });

    // Filter to only bots that are mentioned/triggered AND registered in this guild
    const botIdsToCoordinate = event.mentionedBotIds.filter(botId =>
      registeredBotsInGuild.some(registeredBot => registeredBot.id === botId)
    );

    if (botIdsToCoordinate.length === 0) {
      this.logger.warn(`No mentioned bots are registered in orchestrator for guild ${event.guildId}`, {
        eventId: event.id,
        mentionedBotIds: event.mentionedBotIds,
        registeredBotIds: registeredBotsInGuild.map(b => b.id),
      });
      return this.createIndependentTurns(event);
    }

    this.logger.info(`Coordinating with ${botIdsToCoordinate.length} registered bots`, {
      botIds: botIdsToCoordinate,
    });

    // Create modified event with only registered bots
    const filteredEvent: MentionEvent = {
      ...event,
      mentionedBotIds: botIdsToCoordinate,
    };

    const commonGuilds = this.botRegistry.findCommonGuilds(botIdsToCoordinate);
    
    if (this.config.enableCrossGuildDetection && commonGuilds.length === 0) {
      this.logger.warn(`Mentioned bots are not in common guilds`, {
        eventId: event.id,
        botIds: botIdsToCoordinate,
      });
      
      return this.createIndependentTurns(filteredEvent);
    }

    if (botIdsToCoordinate.length === 1) {
      return this.createSingleBotTurn(filteredEvent);
    }

    if (this.config.enableBanterSystem && this.shouldCreateBanterSession(filteredEvent)) {
      return this.createBanterSession(filteredEvent);
    }

    return this.createCoordinatedTurns(filteredEvent);
  }

  private createIndependentTurns(event: MentionEvent): ResponseTurn[] {
    const turns: ResponseTurn[] = [];
    
    for (const botId of event.mentionedBotIds) {
      const bot = this.botRegistry.getBot(botId);
      if (!bot || !bot.isOnline) continue;

      const turn = this.createTurn(event, botId, 0, false);
      turn.status = 'approved';
      turns.push(turn);
      
      this.logger.info(`Created independent turn for bot ${botId}`, {
        turnId: turn.id,
        eventId: event.id,
      });
    }

    return turns;
  }

  private createSingleBotTurn(event: MentionEvent): ResponseTurn[] {
    const botId = event.mentionedBotIds[0];
    const bot = this.botRegistry.getBot(botId);
    
    if (!bot || !bot.isOnline) {
      this.logger.warn(`Bot ${botId} not available for single turn`);
      return [];
    }

    const context = this.buildContext(event, []);
    const turn = this.createTurn(event, botId, 0, false, context);
    turn.status = 'approved';

    this.logger.info(`Created single bot turn for ${botId}`, {
      turnId: turn.id,
      eventId: event.id,
    });

    return [turn];
  }

  private createCoordinatedTurns(event: MentionEvent): ResponseTurn[] {
    const turns: ResponseTurn[] = [];
    const availableBots = event.mentionedBotIds
      .map(id => this.botRegistry.getBot(id))
      .filter((bot): bot is BotNode => bot !== undefined && bot.isOnline);

    if (availableBots.length === 0) {
      this.logger.warn('No available bots for coordinated turns');
      return [];
    }

    const sortedBots = this.determineResponseOrder(availableBots, event);
    const conversationId = uuidv4();
    const context = this.buildContext(event, []);
    context.conversationId = conversationId;

    // Store bot order for round-robin auto-continuation
    this.eventBotOrder.set(event.id, sortedBots.map(b => b.id));

    sortedBots.forEach((bot, index) => {
      const turn = this.createTurn(event, bot.id, index, true, { ...context });

      if (index === 0) {
        turn.status = 'approved';
      }

      turns.push(turn);
    });

    this.logger.info(`Created ${turns.length} coordinated turns`, {
      eventId: event.id,
      conversationId,
      botOrder: sortedBots.map(b => b.name),
      maxTurns: this.config.maxResponseTurns,
    });

    // Only return approved turns; pending turns will be dispatched
    // via advanceToNextTurn callbacks when earlier turns complete.
    // After all pre-created turns complete, advanceToNextTurn will
    // auto-create round-robin turns up to maxResponseTurns.
    return turns.filter(t => t.status === 'approved');
  }

  private createBanterSession(event: MentionEvent): ResponseTurn[] {
    const sessionId = uuidv4();
    const availableBots = event.mentionedBotIds
      .map(id => this.botRegistry.getBot(id))
      .filter((bot): bot is BotNode => bot !== undefined && bot.isOnline);

    if (availableBots.length < 2) {
      return this.createCoordinatedTurns(event);
    }

    const conversationId = uuidv4();
    const context = this.buildContext(event, []);
    context.conversationId = conversationId;
    context.isBanter = true;
    context.maxTurns = this.config.maxResponseTurns;

    const session: BanterSession = {
      id: sessionId,
      guildId: event.guildId,
      channelId: event.channelId,
      botIds: availableBots.map(b => b.id),
      currentTurnIndex: 0,
      turns: [],
      startedAt: new Date(),
      lastActivityAt: new Date(),
      maxTurns: this.config.maxResponseTurns,
      isActive: true,
    };

    const sortedBots = this.determineResponseOrder(availableBots, event);

    // Store bot order for round-robin auto-continuation
    this.eventBotOrder.set(event.id, sortedBots.map(b => b.id));

    sortedBots.forEach((bot, index) => {
      const turn = this.createTurn(event, bot.id, index, true, { ...context });
      turn.status = index === 0 ? 'approved' : 'pending';
      session.turns.push(turn);
    });

    this.sessions.set(sessionId, session);

    this.logger.info(`Created banter session ${sessionId}`, {
      eventId: event.id,
      botCount: availableBots.length,
      maxTurns: this.config.maxResponseTurns,
    });

    return session.turns.filter(t => t.status === 'approved');
  }

  private createTurn(
    event: MentionEvent,
    botId: string,
    order: number,
    isCoordinated: boolean,
    context?: MessageContext
  ): ResponseTurn {
    const turn: ResponseTurn = {
      id: uuidv4(),
      eventId: event.id,
      botId,
      status: isCoordinated ? 'pending' : 'approved',
      order,
      context: context || this.buildContext(event, []),
      timeoutAt: new Date(Date.now() + this.config.responseTimeoutMs),
    };

    this.turns.set(turn.id, turn);
    return turn;
  }

  private buildContext(event: MentionEvent, previousMessages: ContextMessage[]): MessageContext {
    const conversationId = uuidv4();
    
    // Get all registered bots in this guild for spatial awareness
    const nearbyBots = this.buildNearbyBots(event.guildId, event.mentionedBotIds);
    
    return {
      previousMessages: [
        ...previousMessages,
        {
          id: event.messageId,
          authorId: event.authorId,
          authorName: event.authorName,
          content: event.content,
          timestamp: event.timestamp,
          isBot: false,
        },
      ],
      conversationId,
      turnCount: 0,
      maxTurns: this.config.maxResponseTurns,
      isBanter: false,
      nearbyBots,
    };
  }

  private buildNearbyBots(guildId: string, excludeBotIds: string[]): import('../models/types.js').BotPresence[] {
    const botsInGuild = this.botRegistry.getBotsInGuild(guildId);
    
    return botsInGuild
      .filter(bot => !excludeBotIds.includes(bot.id))
      .map(bot => ({
        botId: bot.id,
        botName: bot.name,
        isOnline: bot.isOnline,
      }));
  }

  private determineResponseOrder(bots: BotNode[], event: MentionEvent): BotNode[] {
    // If trigger keywords are present, order by trigger word appearance in message
    if (event.triggerKeywords && event.triggerKeywords.length > 0) {
      return this.determineOrderByTriggerKeywords(bots, event);
    }

    // Otherwise, use mention-based ordering
    const shuffled = [...bots].sort(() => Math.random() - 0.5);

    const mentionedFirst = event.mentionedBotIds
      .map(id => shuffled.find(b => b.id === id))
      .filter((b): b is BotNode => b !== undefined);

    const others = shuffled.filter(b => !event.mentionedBotIds.includes(b.id));

    return [...mentionedFirst, ...others];
  }

  /**
   * Determine response order based on trigger keyword appearance in message
   * Bots whose trigger words appear earlier in the message go first
   */
  private determineOrderByTriggerKeywords(bots: BotNode[], event: MentionEvent): BotNode[] {
    if (!event.triggerKeywords || event.triggerKeywords.length === 0) {
      return bots;
    }

    const content = event.content.toLowerCase();
    const keywordPositions = new Map<string, number>();

    // Find the position of each trigger keyword in the message
    for (const keyword of event.triggerKeywords) {
      const pos = content.indexOf(keyword.toLowerCase());
      if (pos !== -1) {
        keywordPositions.set(keyword, pos);
      }
    }

    // Sort bots based on their trigger keyword positions
    // Bots without trigger keywords get random order at the end
    const shuffled = [...bots].sort(() => Math.random() - 0.5);

    return shuffled.sort((a, b) => {
      // For now, we assume bot ID corresponds to trigger keywords
      // In a real implementation, you'd map bot IDs to their trigger keywords
      const posA = keywordPositions.get(a.id) ?? Infinity;
      const posB = keywordPositions.get(b.id) ?? Infinity;
      return posA - posB;
    });
  }

  private shouldCreateBanterSession(event: MentionEvent): boolean {
    if (event.mentionedBotIds.length < 2) return false;
    
    const recentBanter = Array.from(this.sessions.values()).some(session =>
      session.guildId === event.guildId &&
      session.channelId === event.channelId &&
      Date.now() - session.lastActivityAt.getTime() < this.config.banterCooldownMs
    );
    
    return !recentBanter;
  }

  completeTurn(turnId: string, responseContent: string, responseMessageId?: string): ResponseTurn | undefined {
    const turn = this.turns.get(turnId);
    if (!turn) return undefined;

    turn.status = 'responded';
    turn.responseContent = responseContent;
    turn.responseMessageId = responseMessageId;
    turn.respondedAt = new Date();

    this.advanceToNextTurn(turn);

    this.logger.info(`Turn ${turnId} completed by bot ${turn.botId}`, {
      eventId: turn.eventId,
      nextBotId: turn.context?.respondingBotId,
    });

    return turn;
  }

  private advanceToNextTurn(completedTurn: ResponseTurn): void {
    // Enforce maxTurns cap: count how many turns have already been responded/approved
    if (this.config.enableResponseCap) {
      const completedCount = Array.from(this.turns.values())
        .filter(t => t.eventId === completedTurn.eventId && (t.status === 'responded' || t.status === 'approved'))
        .length;

      if (completedCount >= this.config.maxResponseTurns) {
        // Skip all remaining pending turns for this event
        const pendingTurns = Array.from(this.turns.values())
          .filter(t => t.eventId === completedTurn.eventId && t.status === 'pending');

        for (const pendingTurn of pendingTurns) {
          pendingTurn.status = 'skipped';
          this.logger.info(`Turn ${pendingTurn.id} skipped due to maxTurns cap (${completedCount}/${this.config.maxResponseTurns})`);
        }
        return;
      }
    }

    // Update banter session activity timestamp
    for (const session of this.sessions.values()) {
      if (session.isActive && session.turns.some(t => t.eventId === completedTurn.eventId)) {
        session.lastActivityAt = new Date();
      }
    }

    const eventTurns = Array.from(this.turns.values())
      .filter(t => t.eventId === completedTurn.eventId && t.status === 'pending')
      .sort((a, b) => a.order - b.order);

    if (eventTurns.length > 0) {
      const nextTurn = eventTurns[0];
      nextTurn.status = 'approved';

      if (completedTurn.context) {
        // Deep copy previousMessages to avoid shared mutation across turns
        nextTurn.context = {
          ...completedTurn.context,
          previousMessages: [...completedTurn.context.previousMessages],
          respondingBotId: nextTurn.botId,
          replyingToBotId: completedTurn.botId,
          replyingToBotName: this.botRegistry.getBot(completedTurn.botId)?.name || 'Unknown',
          replyToMessageId: completedTurn.responseMessageId,
          turnCount: completedTurn.context.turnCount + 1,
        };

        if (completedTurn.responseContent) {
          nextTurn.context.previousMessages.push({
            id: completedTurn.id,
            authorId: completedTurn.botId,
            authorName: this.botRegistry.getBot(completedTurn.botId)?.name || 'Unknown',
            content: completedTurn.responseContent,
            timestamp: completedTurn.respondedAt || new Date(),
            isBot: true,
          });
        }
      }

      this.logger.info(`Advanced to next turn ${nextTurn.id} for bot ${nextTurn.botId}`);

      const callback = this.responseCallbacks.get(nextTurn.eventId);
      if (callback) {
        callback(nextTurn);
      }
    } else {
      // No pending turns remain — auto-create next round-robin turn
      this.autoCreateNextTurn(completedTurn);
    }
  }

  /**
   * Auto-create the next turn in round-robin order when all pre-created
   * turns have been consumed. This enables multi-round banter up to
   * maxResponseTurns without requiring bots to explicitly request follow-ups.
   */
  private autoCreateNextTurn(completedTurn: ResponseTurn): void {
    let botOrder = this.eventBotOrder.get(completedTurn.eventId);

    if (!botOrder || botOrder.length < 2) {
      // Derive bot order from existing turns — handles cases where eventBotOrder
      // wasn't set (e.g., bots added via the idempotency merge path, or initial
      // mention only matched one registered bot via createSingleBotTurn).
      const allEventTurns = Array.from(this.turns.values())
        .filter(t => t.eventId === completedTurn.eventId)
        .sort((a, b) => a.order - b.order);
      const uniqueBotIds = [...new Set(allEventTurns.map(t => t.botId))];

      if (uniqueBotIds.length < 2) {
        this.logger.debug(`Auto-continuation skipped: only ${uniqueBotIds.length} bot(s) in event ${completedTurn.eventId}`);
        return;
      }

      botOrder = uniqueBotIds;
      this.eventBotOrder.set(completedTurn.eventId, botOrder);
      this.logger.info(`Derived bot order from existing turns for event ${completedTurn.eventId}`, {
        botOrder,
      });
    }

    // Check max turns cap
    const activeTurnCount = this.getActiveTurnCount(completedTurn.eventId);
    if (this.config.enableResponseCap && activeTurnCount >= this.config.maxResponseTurns) {
      this.logger.info(`Auto-continuation stopped: max turns reached (${activeTurnCount}/${this.config.maxResponseTurns})`, {
        eventId: completedTurn.eventId,
      });
      return;
    }

    // Determine next bot in round-robin
    const currentBotIndex = botOrder.indexOf(completedTurn.botId);
    const nextBotIndex = (currentBotIndex + 1) % botOrder.length;
    const nextBotId = botOrder[nextBotIndex];

    // Verify bot is still online
    const nextBot = this.botRegistry.getBot(nextBotId);
    if (!nextBot || !nextBot.isOnline) {
      this.logger.warn(`Auto-continuation skipped: bot ${nextBotId} is offline`);
      return;
    }

    // Build context with full conversation history (deep copy)
    const newContext: MessageContext = {
      ...completedTurn.context,
      previousMessages: [...completedTurn.context.previousMessages],
      respondingBotId: nextBotId,
      replyingToBotId: completedTurn.botId,
      replyingToBotName: this.botRegistry.getBot(completedTurn.botId)?.name || 'Unknown',
      replyToMessageId: completedTurn.responseMessageId,
      turnCount: completedTurn.context.turnCount + 1,
    };

    if (completedTurn.responseContent) {
      newContext.previousMessages.push({
        id: completedTurn.id,
        authorId: completedTurn.botId,
        authorName: this.botRegistry.getBot(completedTurn.botId)?.name || 'Unknown',
        content: completedTurn.responseContent,
        timestamp: completedTurn.respondedAt || new Date(),
        isBot: true,
      });
    }

    // Create and auto-approve the new turn
    const allEventTurns = Array.from(this.turns.values())
      .filter(t => t.eventId === completedTurn.eventId);
    const maxOrder = Math.max(...allEventTurns.map(t => t.order));

    const eventStub: MentionEvent = {
      id: completedTurn.eventId,
      messageId: '',
      channelId: '',
      guildId: '',
      authorId: '',
      authorName: '',
      content: '',
      mentionedBotIds: [nextBotId],
      timestamp: new Date(),
    };

    const newTurn = this.createTurn(eventStub, nextBotId, maxOrder + 1, true, newContext);
    newTurn.status = 'approved';

    this.logger.info(`Auto-created round-robin turn for bot ${nextBotId}`, {
      turnId: newTurn.id,
      eventId: completedTurn.eventId,
      turnCount: newContext.turnCount,
      maxTurns: this.config.maxResponseTurns,
    });

    const callback = this.responseCallbacks.get(completedTurn.eventId);
    if (callback) {
      callback(newTurn);
    }
  }

  /**
   * Get the total number of turns for an event (all statuses).
   */
  getTotalTurnCount(eventId: string): number {
    return Array.from(this.turns.values())
      .filter(t => t.eventId === eventId)
      .length;
  }

  /**
   * Get the number of active turns for an event (responded + approved only).
   * This matches the counting used in advanceToNextTurn for maxTurns enforcement.
   * Skipped/timed-out turns do not count — they represent unused slots.
   */
  private getActiveTurnCount(eventId: string): number {
    return Array.from(this.turns.values())
      .filter(t => t.eventId === eventId && (t.status === 'responded' || t.status === 'approved'))
      .length;
  }

  /**
   * Handle a follow-up request from a bot that wants another turn.
   * Creates a new pending turn if maxTurns has not been exceeded.
   * Returns a FollowUpAckPayload indicating approval or denial.
   */
  handleFollowUpRequest(payload: FollowUpRequestPayload): FollowUpAckPayload {
    const { eventId, botId, targetBotId, reason } = payload;

    this.logger.info(`Follow-up requested by bot ${botId} for event ${eventId}`, {
      targetBotId,
      reason,
    });

    // Verify the event exists
    const eventTurns = this.getTurnsForEvent(eventId);
    if (eventTurns.length === 0) {
      this.logger.warn(`Follow-up denied: event ${eventId} not found`);
      return {
        eventId,
        botId,
        approved: false,
        reason: 'event_not_found',
      };
    }

    // Check if the requesting bot has actually participated in this event
    const botTurns = eventTurns.filter(t => t.botId === botId);
    if (botTurns.length === 0) {
      this.logger.warn(`Follow-up denied: bot ${botId} has no turns in event ${eventId}`);
      return {
        eventId,
        botId,
        approved: false,
        reason: 'bot_not_in_event',
      };
    }

    // Check maxTurns cap (only if enableResponseCap is true).
    // Use the same counting method as advanceToNextTurn: count turns that have
    // responded or are approved (actively in progress). Skipped/timed-out turns
    // do NOT count against the cap — they represent wasted slots, not actual responses.
    const activeTurnCount = this.getActiveTurnCount(eventId);
    if (this.config.enableResponseCap && activeTurnCount >= this.config.maxResponseTurns) {
      this.logger.info(`Follow-up denied: max turns reached (${activeTurnCount}/${this.config.maxResponseTurns}) for event ${eventId}`);
      return {
        eventId,
        botId,
        approved: false,
        reason: 'max_turns_exceeded',
      };
    }

    // Create the follow-up turn
    // Use the last completed turn's context as the basis for the new turn
    const lastCompletedTurn = [...eventTurns]
      .filter(t => t.status === 'responded')
      .sort((a, b) => b.order - a.order)[0];

    const maxOrder = Math.max(...eventTurns.map(t => t.order));
    const baseContext = lastCompletedTurn?.context || eventTurns[0].context;

    // Build a fresh context with all previous messages accumulated
    const newContext: MessageContext = {
      ...baseContext,
      respondingBotId: botId,
      turnCount: baseContext.turnCount, // Will be incremented by advanceToNextTurn if pending
    };

    // If the last completed turn has a response, ensure it's in previousMessages
    if (lastCompletedTurn?.responseContent) {
      const alreadyIncluded = newContext.previousMessages.some(m => m.id === lastCompletedTurn.id);
      if (!alreadyIncluded) {
        newContext.previousMessages = [
          ...newContext.previousMessages,
          {
            id: lastCompletedTurn.id,
            authorId: lastCompletedTurn.botId,
            authorName: this.botRegistry.getBot(lastCompletedTurn.botId)?.name || 'Unknown',
            content: lastCompletedTurn.responseContent,
            timestamp: lastCompletedTurn.respondedAt || new Date(),
            isBot: true,
          },
        ];
      }
    }

    // Reconstruct the event metadata needed for createTurn
    const eventStub: MentionEvent = {
      id: eventId,
      messageId: eventTurns[0].context.previousMessages[0]?.id || '',
      channelId: '', // Not needed for turn creation
      guildId: '', // Not needed for turn creation
      authorId: '',
      authorName: '',
      content: '',
      mentionedBotIds: [botId],
      timestamp: new Date(),
    };

    const newTurn = this.createTurn(eventStub, botId, maxOrder + 1, true, newContext);

    // If no active (approved/pending) turns remain, auto-approve this turn immediately
    const hasActiveTurns = eventTurns.some(t => t.status === 'approved' || t.status === 'pending');
    if (!hasActiveTurns) {
      newTurn.status = 'approved';
      newTurn.context.turnCount = activeTurnCount; // Reflect the actual position
      this.logger.info(`Follow-up turn ${newTurn.id} auto-approved (no active turns remain)`);

      // Fire the callback so WebSocketManager dispatches the response_request
      const callback = this.responseCallbacks.get(eventId);
      if (callback) {
        callback(newTurn);
      }
    } else {
      this.logger.info(`Follow-up turn ${newTurn.id} queued at order ${newTurn.order} (active turns still in progress)`);
    }

    // Calculate queue position (pending turns ahead of this one)
    const pendingAhead = Array.from(this.turns.values())
      .filter(t => t.eventId === eventId && t.status === 'pending' && t.order < newTurn.order)
      .length;

    return {
      eventId,
      botId,
      approved: true,
      reason: hasActiveTurns ? 'queued' : 'approved',
      turnId: newTurn.id,
      queuePosition: pendingAhead,
    };
  }

  skipTurn(turnId: string, reason?: string): ResponseTurn | undefined {
    const turn = this.turns.get(turnId);
    if (!turn || turn.status !== 'pending') return undefined;

    turn.status = 'skipped';
    
    this.logger.info(`Turn ${turnId} skipped`, { reason, botId: turn.botId });
    
    this.advanceToNextTurn(turn);
    
    return turn;
  }

  timeoutTurn(turnId: string): ResponseTurn | undefined {
    const turn = this.turns.get(turnId);
    if (!turn || turn.status !== 'approved') return undefined;

    if (Date.now() > turn.timeoutAt.getTime()) {
      turn.status = 'timeout';
      
      this.logger.warn(`Turn ${turnId} timed out`, { botId: turn.botId });
      
      this.advanceToNextTurn(turn);
      
      return turn;
    }

    return undefined;
  }

  onResponseApproved(eventId: string, callback: (turn: ResponseTurn) => void): void {
    this.responseCallbacks.set(eventId, callback);
  }

  getTurn(turnId: string): ResponseTurn | undefined {
    return this.turns.get(turnId);
  }

  getTurnsForEvent(eventId: string): ResponseTurn[] {
    return Array.from(this.turns.values())
      .filter(t => t.eventId === eventId)
      .sort((a, b) => a.order - b.order);
  }

  getActiveSessions(): BanterSession[] {
    return Array.from(this.sessions.values())
      .filter(s => s.isActive);
  }

  endSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    session.isActive = false;
    this.logger.info(`Session ${sessionId} ended`);
    
    return true;
  }

  private startCleanupInterval(): void {
    setInterval(() => {
      const now = Date.now();
      
      for (const [turnId, turn] of this.turns) {
        if (turn.status === 'approved' && now > turn.timeoutAt.getTime()) {
          this.timeoutTurn(turnId);
        }
      }
      
      for (const [sessionId, session] of this.sessions) {
        if (session.isActive && now - session.lastActivityAt.getTime() > 3600000) {
          this.endSession(sessionId);
        }
      }

      // Clean up eventBotOrder for fully completed events
      for (const [eventId] of this.eventBotOrder) {
        const eventTurns = Array.from(this.turns.values())
          .filter(t => t.eventId === eventId);
        const allTerminal = eventTurns.length > 0 && eventTurns.every(
          t => t.status === 'responded' || t.status === 'skipped' || t.status === 'timeout'
        );
        if (allTerminal) {
          this.eventBotOrder.delete(eventId);
        }
      }
    }, 10000);
  }
}
