import {
  MentionEvent,
  ResponseTurn,
  MessageContext,
  ContextMessage,
  BotNode,
  BanterSession,
  FollowUpRequestPayload,
  FollowUpAckPayload,
  BotScratchpad,
  BotImpulse,
} from '../models/types.js';
import { createLogger, Logger } from '../utils/logger.js';
import { BotRegistry } from './BotRegistry.js';
import { StateStore } from './StateStore.js';
import { v4 as uuidv4 } from 'uuid';

interface CoordinatorConfig {
  councilFamilyName: string;
  maxResponseTurns: number;
  responseTimeoutMs: number;
  responseLeaseMs: number;
  banterCooldownMs: number;
  sessionInactivityMs: number;
  silencePassLimit: number;
  impulseSpeakThreshold: number;
  enableBanterSystem: boolean;
  enableResponseCap: boolean;
  enableCrossGuildDetection: boolean;
}

interface SessionEndDecision {
  shouldEnd: boolean;
  reason?: string;
}

const STOP_SIGNAL_PATTERNS = [
  /\b(?:wrap(?:ping)?\s+up|that's all|that is all|we'?re done|we are done|done here|moving on|goodnight|gn|gg)\b/i,
  /\b(?:nothing else|no more|that's it|that is it|end of story)\b/i,
];

const NOVELTY_STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'than', 'that', 'this', 'those', 'these',
  'to', 'of', 'for', 'from', 'in', 'on', 'at', 'by', 'with', 'about', 'into', 'over', 'after',
  'before', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its', 'you', 'your', 'yours',
  'me', 'my', 'mine', 'we', 'our', 'ours', 'they', 'them', 'their', 'theirs', 'he', 'she', 'his',
  'her', 'hers', 'as', 'so', 'just', 'very', 'really', 'like', 'can', 'could', 'would', 'should',
  'do', 'does', 'did', 'have', 'has', 'had', 'not', 'no', 'yes', 'yeah', 'yep', 'okay', 'ok'
]);

function stripUrls(text: string): string {
  let stripped = text.replace(/\[([^\]]*)\]\(https?:\/\/[^\s)]+\)/gi, '$1');
  stripped = stripped.replace(/https?:\/\/[^\s<>"'\)\]]+/gi, '');
  return stripped;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export class ResponseCoordinator {
  private turns: Map<string, ResponseTurn> = new Map();
  private sessions: Map<string, BanterSession> = new Map();
  private eventToSession: Map<string, string> = new Map();
  private logger: Logger;
  private config: CoordinatorConfig;
  private botRegistry: BotRegistry;
  private stateStore?: StateStore;
  private responseCallbacks: Map<string, (turn: ResponseTurn) => void> = new Map();
  private followUpAcksBySourceTurn: Map<string, FollowUpAckPayload> = new Map();

  constructor(config: CoordinatorConfig, botRegistry: BotRegistry, logLevel?: string, stateStore?: StateStore) {
    this.config = config;
    this.botRegistry = botRegistry;
    this.logger = createLogger(logLevel);
    this.stateStore = stateStore;

    this.startCleanupInterval();
  }

  async handleMention(event: MentionEvent): Promise<ResponseTurn[]> {
    this.logger.info(`Handling mention event ${event.id}`, {
      mentionedBots: event.mentionedBotIds,
      guildId: event.guildId,
    });

    const existingTurns = this.getTurnsForEvent(event.id);
    if (existingTurns.length > 0) {
      return this.handleExistingEvent(event, existingTurns);
    }

    const registeredBotsInGuild = this.botRegistry.getBotsInGuild(event.guildId);
    const keywordTriggeredBotIds = this.findKeywordTriggeredBotIds(event, registeredBotsInGuild);
    const coordinatedBotIds = Array.from(new Set([...event.mentionedBotIds, ...keywordTriggeredBotIds]));
    if (keywordTriggeredBotIds.length > 0) {
      this.logger.info(`Expanded orchestration targets from keyword matches`, {
        eventId: event.id,
        keywordTriggeredBotIds,
        explicitBotIds: event.mentionedBotIds,
      });
    }
    const botIdsToCoordinate = coordinatedBotIds.filter((botId) =>
      registeredBotsInGuild.some((registeredBot) => registeredBot.id === botId)
    );

    if (botIdsToCoordinate.length === 0) {
      this.logger.warn(`No mentioned bots are registered in orchestrator for guild ${event.guildId}`, {
        eventId: event.id,
        mentionedBotIds: event.mentionedBotIds,
        registeredBotIds: registeredBotsInGuild.map((bot) => bot.id),
      });
      return this.createIndependentTurns(event);
    }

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

    return this.createDynamicSession(filteredEvent);
  }

  private findKeywordTriggeredBotIds(event: MentionEvent, botsInGuild: BotNode[]): string[] {
    const normalizedContent = stripUrls(event.content).toLowerCase().trim();
    if (!normalizedContent) {
      return [];
    }

    return botsInGuild
      .filter((bot) => bot.isOnline)
      .filter((bot) => this.botMatchesKeywordTrigger(bot, normalizedContent))
      .map((bot) => bot.id);
  }

  private botMatchesKeywordTrigger(bot: BotNode, normalizedContent: string): boolean {
    const keywords = Array.isArray(bot.metadata?.triggerKeywords)
      ? bot.metadata.triggerKeywords.filter((keyword: unknown): keyword is string => typeof keyword === 'string' && keyword.trim().length > 0)
      : [];

    return keywords.some((keyword) => {
      const escapedKeyword = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = new RegExp(`\\b${escapedKeyword}\\b`, 'i');
      return pattern.test(normalizedContent);
    });
  }

  private handleExistingEvent(event: MentionEvent, existingTurns: ResponseTurn[]): ResponseTurn[] {
    const session = this.getSessionForEvent(event.id);
    if (!session) {
      this.logger.info(`Event ${event.id} already coordinated without session state; returning no new turns`);
      return [];
    }

    const currentBotIds = new Set(session.botIds);
    const newlyAddedBotIds = event.mentionedBotIds.filter((botId) => !currentBotIds.has(botId));
    for (const botId of newlyAddedBotIds) {
      const bot = this.botRegistry.getBot(botId);
      if (!bot || !bot.isOnline) {
        continue;
      }

      session.botIds.push(botId);
      session.botScratchpads[botId] = this.createScratchpad(bot);
      this.logger.info(`Added bot ${bot.name} to active session ${session.id}`, {
        eventId: event.id,
      });
    }

    const hasActiveTurn = existingTurns.some((turn) => turn.status === 'approved');
    if (hasActiveTurn) {
      return [];
    }

    const nextTurn = this.selectAndDispatchNextTurn(session);
    return nextTurn ? [nextTurn] : [];
  }

  private createIndependentTurns(event: MentionEvent): ResponseTurn[] {
    const turns: ResponseTurn[] = [];

    for (const botId of event.mentionedBotIds) {
      const bot = this.botRegistry.getBot(botId);
      if (!bot || !bot.isOnline) {
        continue;
      }

      const turn = this.createStandaloneTurn(event, botId);
      turn.status = 'approved';
      this.persistTurn(turn);
      turns.push(turn);
    }

    return turns;
  }

  private createSingleBotTurn(event: MentionEvent): ResponseTurn[] {
    const botId = event.mentionedBotIds[0];
    const bot = this.botRegistry.getBot(botId);
    if (!bot || !bot.isOnline) {
      return [];
    }

    const turn = this.createStandaloneTurn(event, botId);
    turn.status = 'approved';
    this.persistTurn(turn);
    return [turn];
  }

  private createDynamicSession(event: MentionEvent): ResponseTurn[] {
    const availableBots = event.mentionedBotIds
      .map((id) => this.botRegistry.getBot(id))
      .filter((bot): bot is BotNode => bot !== undefined && bot.isOnline);

    if (availableBots.length < 2) {
      return this.createIndependentTurns(event);
    }

    const mode: 'coordinated' | 'banter' = this.config.enableBanterSystem && this.shouldCreateBanterSession(event)
      ? 'banter'
      : 'coordinated';
    const orderedBots = this.determineResponseOrder(availableBots, event);
    const sessionId = uuidv4();
    const transcript: ContextMessage[] = [
      {
        id: event.messageId,
        authorId: event.authorId,
        authorName: event.authorName,
        content: event.content,
        timestamp: event.timestamp,
        isBot: false,
      },
    ];

    const botScratchpads: Record<string, BotScratchpad> = {};
    for (const bot of orderedBots) {
      botScratchpads[bot.id] = this.createScratchpad(bot);
    }

    const session: BanterSession = {
      id: sessionId,
      eventId: event.id,
      guildId: event.guildId,
      channelId: event.channelId,
      mode,
      botIds: orderedBots.map((bot) => bot.id),
      currentTurnIndex: 0,
      turns: [],
      transcript,
      botScratchpads,
      recentImpulses: [],
      silencePasses: 0,
      closingSignals: 0,
      openQuestionCount: this.containsQuestion(event.content) ? 1 : 0,
      momentumScore: this.estimateMomentum(event.content),
      startedAt: new Date(),
      lastActivityAt: new Date(),
      maxTurns: this.config.maxResponseTurns,
      isActive: true,
    };

    this.sessions.set(sessionId, session);
    this.eventToSession.set(event.id, sessionId);
    this.updateScratchpadsFromMessage(session, transcript[0]);

    const openingTurn = this.createSessionTurn(session, orderedBots[0].id, 'seed');
    openingTurn.status = 'approved';
    this.persistTurn(openingTurn);

    for (const bot of orderedBots.slice(1)) {
      this.createSessionTurn(session, bot.id, 'seed');
    }

    this.logger.info(`Created ${mode} session ${sessionId}`, {
      eventId: event.id,
      botOrder: orderedBots.map((bot) => bot.name),
    });

    return [openingTurn];
  }

  private createScratchpad(bot: BotNode): BotScratchpad {
    return {
      botId: bot.id,
      botName: bot.name,
      turnsTaken: 0,
      lastSpokeTurn: -1,
      lastSeenTurn: 0,
      wasDirectlyAddressed: false,
      unansweredQuestionsSeen: 0,
      suppressedResponses: 0,
      noveltyPressure: 0,
      lastImpulseScore: 0,
      lastImpulseReasons: [],
      lastNoveltyReasons: [],
      privateNotes: [],
    };
  }

  private createStandaloneTurn(event: MentionEvent, botId: string): ResponseTurn {
    const turn: ResponseTurn = {
      id: uuidv4(),
      eventId: event.id,
      botId,
      status: 'pending',
      order: this.getTurnsForEvent(event.id).length,
      kind: 'seed',
      context: {
        previousMessages: [
          {
            id: event.messageId,
            authorId: event.authorId,
            authorName: event.authorName,
            content: event.content,
            timestamp: event.timestamp,
            isBot: false,
          },
        ],
        conversationId: uuidv4(),
        turnCount: 0,
        maxTurns: this.config.maxResponseTurns,
        isBanter: false,
        councilFamilyName: this.config.councilFamilyName || undefined,
        nearbyBots: this.buildNearbyBots(event.guildId, [botId]),
      },
      timeoutAt: new Date(Date.now() + this.config.responseTimeoutMs),
    };

    this.turns.set(turn.id, turn);
    this.persistTurn(turn);
    return turn;
  }

  private createSessionTurn(
    session: BanterSession,
    botId: string,
    kind: 'seed' | 'impulse' | 'follow_up',
    requestedByBotId?: string
  ): ResponseTurn {
    const order = session.turns.length;
    const lastRespondedTurn = this.getLastRespondedTurn(session);

    const turn: ResponseTurn = {
      id: uuidv4(),
      eventId: session.eventId,
      botId,
      status: 'pending',
      order,
      kind,
      requestedByBotId,
      context: this.buildSessionContext(session, botId, lastRespondedTurn),
      timeoutAt: new Date(Date.now() + this.config.responseTimeoutMs),
    };

    this.turns.set(turn.id, turn);
    session.turns.push(turn);
    this.persistTurn(turn);
    return turn;
  }

  private buildSessionContext(
    session: BanterSession,
    botId: string,
    lastRespondedTurn?: ResponseTurn
  ): MessageContext {
    const botName = this.botRegistry.getBot(botId)?.name || 'Unknown';
    const scratchpad = session.botScratchpads[botId];

    return {
      previousMessages: [...session.transcript],
      conversationId: session.id,
      turnCount: session.currentTurnIndex,
      maxTurns: session.maxTurns,
      isBanter: session.mode === 'banter',
      councilFamilyName: this.config.councilFamilyName || undefined,
      sessionId: session.id,
      sessionMode: session.mode,
      sessionPhase: this.getSessionPhase(session),
      sessionSummary: this.buildSessionSummary(session, botName),
      shouldWrapUp: this.shouldWrapUp(session),
      scratchpad: this.cloneScratchpad(scratchpad),
      recentImpulses: session.recentImpulses.slice(0, 4).map((impulse) => ({ ...impulse })),
      respondingBotId: botId,
      replyingToBotId: lastRespondedTurn?.botId,
      replyingToBotName: lastRespondedTurn ? this.botRegistry.getBot(lastRespondedTurn.botId)?.name || 'Unknown' : undefined,
      replyToMessageId: lastRespondedTurn?.responseMessageId,
      nearbyBots: this.buildNearbyBots(session.guildId, [botId]),
    };
  }

  private cloneScratchpad(scratchpad?: BotScratchpad): BotScratchpad | undefined {
    if (!scratchpad) {
      return undefined;
    }

    return {
      ...scratchpad,
      privateNotes: [...scratchpad.privateNotes],
      lastImpulseReasons: [...scratchpad.lastImpulseReasons],
    };
  }

  private buildNearbyBots(guildId: string, excludeBotIds: string[]): import('../models/types.js').BotPresence[] {
    return this.botRegistry.getBotsInGuild(guildId)
      .filter((bot) => !excludeBotIds.includes(bot.id))
      .map((bot) => ({
        botId: bot.id,
        botName: bot.name,
        isOnline: bot.isOnline,
      }));
  }

  private determineResponseOrder(bots: BotNode[], event: MentionEvent): BotNode[] {
    if (event.triggerKeywords && event.triggerKeywords.length > 0) {
      return this.determineOrderByTriggerKeywords(bots, event);
    }

    const shuffled = [...bots].sort(() => Math.random() - 0.5);
    const mentionedFirst = event.mentionedBotIds
      .map((id) => shuffled.find((bot) => bot.id === id))
      .filter((bot): bot is BotNode => bot !== undefined);
    const others = shuffled.filter((bot) => !event.mentionedBotIds.includes(bot.id));

    return [...mentionedFirst, ...others];
  }

  private determineOrderByTriggerKeywords(bots: BotNode[], event: MentionEvent): BotNode[] {
    if (!event.triggerKeywords || event.triggerKeywords.length === 0) {
      return bots;
    }

    const content = event.content.toLowerCase();
    const keywordPositions = new Map<string, number>();
    for (const keyword of event.triggerKeywords) {
      const position = content.indexOf(keyword.toLowerCase());
      if (position !== -1) {
        keywordPositions.set(keyword, position);
      }
    }

    const shuffled = [...bots].sort(() => Math.random() - 0.5);
    return shuffled.sort((a, b) => {
      const posA = keywordPositions.get(a.id) ?? Infinity;
      const posB = keywordPositions.get(b.id) ?? Infinity;
      return posA - posB;
    });
  }

  private shouldCreateBanterSession(event: MentionEvent): boolean {
    if (event.mentionedBotIds.length < 2) {
      return false;
    }

    const recentBanter = Array.from(this.sessions.values()).some((session) =>
      session.isActive &&
      session.mode === 'banter' &&
      session.guildId === event.guildId &&
      session.channelId === event.channelId &&
      Date.now() - session.lastActivityAt.getTime() < this.config.banterCooldownMs
    );

    return !recentBanter;
  }

  completeTurn(turnId: string, responseContent: string, responseMessageId?: string): ResponseTurn | undefined {
    const turn = this.turns.get(turnId);
    if (!turn) {
      return undefined;
    }

    if (turn.status === 'responded') {
      this.logger.warn(`Duplicate response_complete ignored for already-responded turn ${turnId}`, {
        eventId: turn.eventId,
        botId: turn.botId,
      });
      return turn;
    }

    if (turn.status === 'timeout' || turn.status === 'skipped') {
      this.logger.warn(`Late response_complete ignored for terminal turn ${turnId}`, {
        eventId: turn.eventId,
        botId: turn.botId,
        status: turn.status,
      });
      return turn;
    }

    if (turn.status !== 'approved') {
      this.logger.warn(`Unexpected response_complete ignored for non-approved turn ${turnId}`, {
        eventId: turn.eventId,
        botId: turn.botId,
        status: turn.status,
      });
      return turn;
    }

    turn.status = 'responded';
    turn.responseContent = responseContent;
    turn.responseMessageId = responseMessageId;
    turn.respondedAt = new Date();
    turn.leaseId = undefined;
    turn.leaseExpiresAt = undefined;
    turn.claimedAt = undefined;
    this.persistTurn(turn);

    const session = this.getSessionForEvent(turn.eventId);
    if (session) {
      this.recordCompletedTurn(session, turn);
    }

    this.advanceToNextTurn(turn);
    return turn;
  }

  markResponseAckSent(turnId: string): ResponseTurn | undefined {
    const turn = this.turns.get(turnId);
    if (!turn) {
      return undefined;
    }

    turn.responseAckSentAt = new Date();
    this.persistTurn(turn);
    return turn;
  }

  markResponseAckReceived(turnId: string, botId: string, receivedAt: Date): ResponseTurn | undefined {
    const turn = this.turns.get(turnId);
    if (!turn || turn.botId !== botId) {
      return undefined;
    }

    turn.responseAckReceivedAt = receivedAt;
    this.persistTurn(turn);
    return turn;
  }

  markTurnClaimed(turnId: string, botId: string, instanceId: string, leaseId: string, leaseExpiresAt: Date): ResponseTurn | undefined {
    const turn = this.turns.get(turnId);
    if (!turn || turn.botId !== botId || turn.status !== 'approved') {
      return undefined;
    }

    if (turn.leaseId && turn.leaseId !== leaseId) {
      return undefined;
    }

    if (turn.assignedInstanceId && turn.assignedInstanceId !== instanceId) {
      return undefined;
    }

    turn.assignedInstanceId = instanceId;
    turn.leaseId = leaseId;
    turn.leaseExpiresAt = leaseExpiresAt;
    turn.claimedAt = new Date();
    this.persistTurn(turn);
    return turn;
  }

  renewTurnLease(turnId: string, botId: string, instanceId: string, leaseId: string, leaseExpiresAt: Date): ResponseTurn | undefined {
    const turn = this.turns.get(turnId);
    if (!turn || turn.botId !== botId || turn.status !== 'approved') {
      return undefined;
    }

    if (turn.leaseId && turn.leaseId !== leaseId) {
      return undefined;
    }

    if (turn.assignedInstanceId && turn.assignedInstanceId !== instanceId) {
      return undefined;
    }

    turn.assignedInstanceId = instanceId;
    turn.leaseId = leaseId;
    turn.leaseExpiresAt = leaseExpiresAt;
    this.persistTurn(turn);
    return turn;
  }

  private recordCompletedTurn(session: BanterSession, turn: ResponseTurn): void {
    session.lastActivityAt = new Date();
    session.currentTurnIndex = session.turns.filter((candidate) => candidate.status === 'responded').length;
    session.lastSpeakerId = turn.botId;

    const botName = this.botRegistry.getBot(turn.botId)?.name || 'Unknown';
    const scratchpad = session.botScratchpads[turn.botId];
    scratchpad.turnsTaken += 1;
    scratchpad.lastSpokeTurn = session.currentTurnIndex;
    scratchpad.lastSpokeAt = turn.respondedAt;
    scratchpad.wasDirectlyAddressed = false;
    scratchpad.unansweredQuestionsSeen = 0;
    this.pushPrivateNote(scratchpad, 'You just spoke. Only jump back in if you can genuinely move the conversation forward.');

    const responseContent = turn.responseContent || '';
    if (responseContent.trim()) {
      const contextMessage: ContextMessage = {
        id: turn.id,
        authorId: turn.botId,
        authorName: botName,
        content: responseContent,
        timestamp: turn.respondedAt || new Date(),
        isBot: true,
      };
      session.transcript.push(contextMessage);
      this.updateScratchpadsFromMessage(session, contextMessage);
      session.openQuestionCount = this.containsQuestion(responseContent) ? 1 : Math.max(0, session.openQuestionCount - 1);
      session.closingSignals = this.hasStopSignal(responseContent)
        ? Math.min(3, session.closingSignals + 1)
        : Math.max(0, session.closingSignals - 1);
      session.momentumScore = this.estimateMomentum(responseContent);
    } else {
      session.momentumScore = clamp(session.momentumScore - 0.15, 0, 1);
    }
  }

  private updateScratchpadsFromMessage(session: BanterSession, message: ContextMessage): void {
    const directTargets = this.detectDirectTargets(session, message.content);
    const hasQuestion = this.containsQuestion(message.content);

    for (const botId of session.botIds) {
      const scratchpad = session.botScratchpads[botId];
      scratchpad.lastSeenTurn = session.currentTurnIndex;
      scratchpad.lastSeenMessageId = message.id;

      if (botId === message.authorId) {
        continue;
      }

      scratchpad.wasDirectlyAddressed = directTargets.includes(botId);
      if (scratchpad.wasDirectlyAddressed) {
        const authorName = message.authorName || 'Someone';
        this.pushPrivateNote(scratchpad, `${authorName} directly addressed you.`);
      }

      if (hasQuestion) {
        scratchpad.unansweredQuestionsSeen = Math.min(3, scratchpad.unansweredQuestionsSeen + 1);
        if (scratchpad.wasDirectlyAddressed) {
          this.pushPrivateNote(scratchpad, 'There is an unanswered question hanging on your name.');
        } else {
          this.pushPrivateNote(scratchpad, 'There is a live question in the room. Speak only if you have a sharper answer.');
        }
      } else {
        scratchpad.unansweredQuestionsSeen = Math.max(0, scratchpad.unansweredQuestionsSeen - 1);
      }
    }
  }

  private pushPrivateNote(scratchpad: BotScratchpad, note: string): void {
    if (scratchpad.privateNotes[0] === note) {
      return;
    }

    scratchpad.privateNotes = [note, ...scratchpad.privateNotes.filter((item) => item !== note)].slice(0, 4);
  }

  private detectDirectTargets(session: BanterSession, content: string): string[] {
    const lowerContent = content.toLowerCase();
    return session.botIds.filter((botId) => {
      const bot = this.botRegistry.getBot(botId);
      if (!bot) {
        return false;
      }

      return lowerContent.includes(bot.name.toLowerCase());
    });
  }

  private containsQuestion(content: string): boolean {
    return content.includes('?');
  }

  private tokenizeForNovelty(content: string): string[] {
    return content
      .toLowerCase()
      .replace(/<[^>]+>/g, ' ')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((token) => token.length >= 4 && !NOVELTY_STOP_WORDS.has(token));
  }

  private jaccardSimilarity(left: string, right: string): number {
    const leftTokens = new Set(this.tokenizeForNovelty(left));
    const rightTokens = new Set(this.tokenizeForNovelty(right));

    if (leftTokens.size === 0 || rightTokens.size === 0) {
      return 0;
    }

    let intersection = 0;
    for (const token of leftTokens) {
      if (rightTokens.has(token)) {
        intersection += 1;
      }
    }

    const union = new Set([...leftTokens, ...rightTokens]).size;
    return union === 0 ? 0 : intersection / union;
  }

  private getRecentBotStreak(session: BanterSession): number {
    let count = 0;
    for (let index = session.transcript.length - 1; index >= 0; index -= 1) {
      if (!session.transcript[index]?.isBot) {
        break;
      }
      count += 1;
    }
    return count;
  }

  private getLastBotMessageForBot(session: BanterSession, botId: string): ContextMessage | undefined {
    for (let index = session.transcript.length - 1; index >= 0; index -= 1) {
      const message = session.transcript[index];
      if (message?.isBot && message.authorId === botId) {
        return message;
      }
    }
    return undefined;
  }

  private getRecentBotMessages(session: BanterSession, limit: number, excludeBotId?: string): ContextMessage[] {
    return [...session.transcript]
      .reverse()
      .filter((message) => message.isBot && (!excludeBotId || message.authorId !== excludeBotId))
      .slice(0, limit);
  }

  private evaluateNoveltyPressure(
    session: BanterSession,
    botId: string,
    directTargets: string[],
    hasQuestion: boolean
  ): { delta: number; noveltyScore: number; reasons: string[] } {
    const lastMessage = session.transcript[session.transcript.length - 1];
    const recentBotStreak = this.getRecentBotStreak(session);
    const lastOwnMessage = this.getLastBotMessageForBot(session, botId);
    const recentOtherBotMessages = this.getRecentBotMessages(session, 2, botId);
    let delta = 0;
    const reasons: string[] = [];

    if (lastMessage?.isBot) {
      if (directTargets.includes(botId)) {
        delta += 0.16;
        reasons.push('the latest bot message points at you, so a reply can add a new angle');
      } else if (hasQuestion) {
        delta += 0.08;
        reasons.push('a bot left an open question that may justify a fresh answer');
      } else if (recentBotStreak >= 2) {
        delta -= 0.28;
        reasons.push('too many bots have already piled onto the same thread');
      } else {
        delta -= 0.14;
        reasons.push('another bot just spoke, so you need a genuinely new contribution');
      }
    }

    if (lastOwnMessage && lastMessage && lastOwnMessage.id !== lastMessage.id) {
      const ownSimilarity = this.jaccardSimilarity(lastOwnMessage.content, lastMessage.content);
      if (ownSimilarity >= 0.45) {
        delta -= 0.18;
        reasons.push('your last contribution overlaps heavily with the current lane');
      }
    }

    if (recentOtherBotMessages.length >= 2) {
      const convergence = this.jaccardSimilarity(recentOtherBotMessages[0]!.content, recentOtherBotMessages[1]!.content);
      if (convergence >= 0.34 && !directTargets.includes(botId) && !hasQuestion) {
        delta -= 0.14;
        reasons.push('recent bot replies are converging, so another similar take is low-value');
      }
    }

    const scratchpad = session.botScratchpads[botId];
    if (scratchpad.turnsTaken > 0 && scratchpad.lastSpokeTurn >= session.currentTurnIndex - 2 && !directTargets.includes(botId)) {
      delta -= 0.1;
      reasons.push('your perspective is still fresh in the room');
    }

    if (directTargets.includes(botId) || hasQuestion) {
      delta += 0.06;
    }

    const noveltyScore = clamp(0.5 + delta, 0, 1);
    return { delta, noveltyScore, reasons };
  }

  private hasStopSignal(content: string): boolean {
    return STOP_SIGNAL_PATTERNS.some((pattern) => pattern.test(content));
  }

  private estimateMomentum(content: string): number {
    let score = 0.3;
    if (content.length > 120) {
      score += 0.15;
    }
    if (content.includes('?')) {
      score += 0.2;
    }
    if (content.includes('!')) {
      score += 0.05;
    }
    if (this.hasStopSignal(content)) {
      score -= 0.35;
    }
    return clamp(score, 0, 1);
  }

  private advanceToNextTurn(completedTurn: ResponseTurn): void {
    const session = this.getSessionForEvent(completedTurn.eventId);

    if (this.reachedResponseCap(completedTurn.eventId)) {
      this.skipPendingTurnsForEvent(completedTurn.eventId, 'max_turns_reached');
      if (session) {
        this.endSession(session.id, 'max_turns_reached');
      }
      return;
    }

    if (!session || !session.isActive) {
      return;
    }

    this.selectAndDispatchNextTurn(session);
  }

  private selectAndDispatchNextTurn(session: BanterSession): ResponseTurn | undefined {
    const evaluations = this.evaluateImpulses(session);
    session.recentImpulses = evaluations;

    const nextTurn = this.pickNextTurn(session, evaluations);
    if (!nextTurn) {
      const decision = this.shouldNaturallyEndSession(session, evaluations[0]?.score || 0);
      if (decision.shouldEnd) {
        this.endSession(session.id, decision.reason || 'natural_stop');
      }
      return undefined;
    }

    nextTurn.status = 'approved';
    nextTurn.context = this.buildSessionContext(session, nextTurn.botId, this.getLastRespondedTurn(session));
    nextTurn.timeoutAt = new Date(Date.now() + this.config.responseTimeoutMs);
    session.silencePasses = 0;
    session.lastActivityAt = new Date();
    this.persistTurn(nextTurn);

    const callback = this.responseCallbacks.get(nextTurn.eventId);
    if (callback) {
      callback(nextTurn);
    }

    return nextTurn;
  }

  private evaluateImpulses(session: BanterSession): BotImpulse[] {
    const lastMessage = session.transcript[session.transcript.length - 1];
    const directTargets = lastMessage ? this.detectDirectTargets(session, lastMessage.content) : [];
    const hasQuestion = lastMessage ? this.containsQuestion(lastMessage.content) : false;
    const minTurnsTaken = Math.min(...session.botIds.map((botId) => session.botScratchpads[botId]?.turnsTaken || 0));

    const evaluations: BotImpulse[] = session.botIds
      .map((botId): BotImpulse | undefined => {
        const bot = this.botRegistry.getBot(botId);
        if (!bot || !bot.isOnline) {
          return undefined;
        }

        const scratchpad = session.botScratchpads[botId];
        const pendingTurn = this.getPendingTurnForBot(session, botId);
        let score = 0.16 + session.momentumScore * 0.15;
        const reasons: string[] = [];

        if (botId === session.lastSpeakerId) {
          score -= 0.45;
          reasons.push('you just spoke');
        }

        if (directTargets.includes(botId)) {
          score += 0.38;
          reasons.push('you were directly addressed');
        }

        if (hasQuestion) {
          score += 0.22;
          reasons.push('there is an open question');
        }

        if (scratchpad.turnsTaken === 0) {
          score += 0.2;
          reasons.push('you have not entered yet');
        }

        if (scratchpad.turnsTaken === minTurnsTaken) {
          score += 0.08;
          reasons.push('you are due to speak');
        }

        if (scratchpad.suppressedResponses > 0) {
          score += Math.min(0.12, scratchpad.suppressedResponses * 0.04);
          reasons.push('you held back earlier');
        }

        const novelty = this.evaluateNoveltyPressure(session, botId, directTargets, hasQuestion);
        score += novelty.delta;
        scratchpad.noveltyPressure = 1 - novelty.noveltyScore;
        scratchpad.lastNoveltyReasons = [...novelty.reasons];
        if (novelty.reasons.length > 0) {
          reasons.push(...novelty.reasons);
        }

        if (session.mode === 'banter') {
          score += 0.08;
          reasons.push('banter mode keeps the thread open');
        } else {
          score -= 0.04;
        }

        if (session.closingSignals > 0) {
          score -= 0.18;
          reasons.push('the room feels like it is winding down');
        }

        if (pendingTurn) {
          score += 0.3;
          reasons.push('an explicit follow-up is queued for you');
        }

        if (scratchpad.unansweredQuestionsSeen > 0 && botId !== session.lastSpeakerId) {
          score += Math.min(0.12, scratchpad.unansweredQuestionsSeen * 0.05);
        }

        score = clamp(score, 0, 1.4);
        scratchpad.lastImpulseScore = score;
        scratchpad.lastImpulseReasons = [...reasons];

        return {
          botId,
          botName: bot.name,
          score,
          noveltyScore: novelty.noveltyScore,
          reasons,
        };
      })
      .filter((evaluation): evaluation is BotImpulse => evaluation !== undefined)
      .sort((a, b) => b.score - a.score);

    const speakThreshold = this.getSpeakThreshold(session);
    for (const evaluation of evaluations) {
      if (evaluation.score >= speakThreshold * 0.55 && evaluation.score < speakThreshold) {
        const scratchpad = session.botScratchpads[evaluation.botId];
        scratchpad.suppressedResponses = Math.min(5, scratchpad.suppressedResponses + 1);
        const noveltyLead = scratchpad.lastNoveltyReasons[0];
        this.pushPrivateNote(
          scratchpad,
          noveltyLead
            ? `You almost jumped in, but the room wanted more novelty: ${noveltyLead}.`
            : 'You almost jumped in, but the opening was not strong enough yet. Wait for a cleaner angle.'
        );
      }
    }

    return evaluations;
  }

  private getSpeakThreshold(session: BanterSession): number {
    return session.mode === 'banter'
      ? this.config.impulseSpeakThreshold
      : this.config.impulseSpeakThreshold + 0.08;
  }

  private pickNextTurn(session: BanterSession, evaluations: BotImpulse[]): ResponseTurn | undefined {
    const pendingTurns = session.turns.filter((turn) => turn.status === 'pending');
    const threshold = this.getSpeakThreshold(session);

    if (pendingTurns.length > 0) {
      const rankedPending = [...pendingTurns].sort((a, b) => {
        const scoreA = evaluations.find((evaluation) => evaluation.botId === a.botId)?.score || 0;
        const scoreB = evaluations.find((evaluation) => evaluation.botId === b.botId)?.score || 0;
        return scoreB - scoreA || a.order - b.order;
      });
      const selectedPending = rankedPending[0];
      const selectedScore = evaluations.find((evaluation) => evaluation.botId === selectedPending.botId)?.score || 0;
      const shouldHonorOpeningSeed = selectedPending.kind === 'seed' && session.currentTurnIndex < session.botIds.length;
      if (selectedScore >= threshold - 0.15 || selectedPending.kind === 'follow_up' || shouldHonorOpeningSeed) {
        return selectedPending;
      }
    }

    const bestEvaluation = evaluations[0];
    if (!bestEvaluation || bestEvaluation.score < threshold) {
      session.silencePasses += 1;
      return undefined;
    }

    const existingPending = this.getPendingTurnForBot(session, bestEvaluation.botId);
    if (existingPending) {
      return existingPending;
    }

    const newTurn = this.createSessionTurn(session, bestEvaluation.botId, 'impulse');
    return newTurn;
  }

  private shouldNaturallyEndSession(session: BanterSession, topScore: number): SessionEndDecision {
    const threshold = this.getSpeakThreshold(session);

    if (this.reachedResponseCap(session.eventId)) {
      return { shouldEnd: true, reason: 'max_turns_reached' };
    }

    if (session.closingSignals >= 2 && session.openQuestionCount === 0) {
      return { shouldEnd: true, reason: 'closing_signal_consensus' };
    }

    if (session.silencePasses >= this.config.silencePassLimit && topScore < threshold) {
      if (session.currentTurnIndex >= session.botIds.length || session.openQuestionCount === 0 || session.mode === 'coordinated') {
        return { shouldEnd: true, reason: 'natural_silence' };
      }
    }

    return { shouldEnd: false };
  }

  private shouldWrapUp(session: BanterSession): boolean {
    if (!this.config.enableResponseCap) {
      return session.closingSignals > 0;
    }

    const turnsRemaining = this.config.maxResponseTurns - this.getActiveTurnCount(session.eventId);
    return turnsRemaining <= 1 || session.closingSignals > 0;
  }

  private buildSessionSummary(session: BanterSession, botName: string): string {
    const lastMessage = session.transcript[session.transcript.length - 1];
    const pieces = [
      `${botName} is in a ${session.mode} multi-bot session.`,
      `Momentum is ${session.momentumScore >= 0.55 ? 'high' : session.momentumScore >= 0.3 ? 'medium' : 'cooling'}.`,
    ];

    if (lastMessage) {
      pieces.push(`Latest speaker: ${lastMessage.authorName}.`);
    }

    if (session.openQuestionCount > 0) {
      pieces.push('There is still at least one open question on the table.');
    }

    if (session.closingSignals > 0) {
      pieces.push('The conversation is showing wrap-up signals.');
    }

    if (session.silencePasses > 0) {
      pieces.push(`The room has already passed through ${session.silencePasses} low-energy selection cycle(s).`);
    }

    return pieces.join(' ');
  }

  private getSessionPhase(session: BanterSession): 'opening' | 'active' | 'cooldown' | 'closing' {
    if (session.closingSignals > 0 || this.shouldWrapUp(session)) {
      return 'closing';
    }
    if (session.silencePasses > 0 || session.momentumScore < 0.25) {
      return 'cooldown';
    }
    if (session.currentTurnIndex < session.botIds.length) {
      return 'opening';
    }
    return 'active';
  }

  private getPendingTurnForBot(session: BanterSession, botId: string): ResponseTurn | undefined {
    return session.turns.find((turn) => turn.status === 'pending' && turn.botId === botId);
  }

  private getLastRespondedTurn(session: BanterSession): ResponseTurn | undefined {
    return [...session.turns]
      .filter((turn) => turn.status === 'responded')
      .sort((a, b) => b.order - a.order)[0];
  }

  private getSessionForEvent(eventId: string): BanterSession | undefined {
    const sessionId = this.eventToSession.get(eventId);
    return sessionId ? this.sessions.get(sessionId) : undefined;
  }

  private reachedResponseCap(eventId: string): boolean {
    return this.config.enableResponseCap && this.getActiveTurnCount(eventId) >= this.config.maxResponseTurns;
  }

  private skipPendingTurnsForEvent(eventId: string, reason: string): void {
    for (const turn of this.turns.values()) {
      if (turn.eventId === eventId && turn.status === 'pending') {
        turn.status = 'skipped';
        this.persistTurn(turn);
        this.logger.info(`Turn ${turn.id} skipped`, { eventId, botId: turn.botId, reason });
      }
    }
  }

  handleFollowUpRequest(payload: FollowUpRequestPayload): FollowUpAckPayload {
    const { eventId, turnId, botId, targetBotId } = payload;

    const existingAck = this.followUpAcksBySourceTurn.get(turnId);
    if (existingAck) {
      return existingAck;
    }

    const sourceTurn = this.turns.get(turnId);
    if (!sourceTurn) {
      const ack: FollowUpAckPayload = { eventId, botId, approved: false, reason: 'source_turn_not_found' };
      this.followUpAcksBySourceTurn.set(turnId, ack);
      return ack;
    }

    if (sourceTurn.eventId !== eventId || sourceTurn.botId !== botId) {
      const ack: FollowUpAckPayload = { eventId, botId, approved: false, reason: 'source_turn_mismatch' };
      this.followUpAcksBySourceTurn.set(turnId, ack);
      return ack;
    }

    const session = this.getSessionForEvent(eventId);
    if (!session || !session.isActive) {
      const ack: FollowUpAckPayload = { eventId, botId, approved: false, reason: 'event_not_found' };
      this.followUpAcksBySourceTurn.set(turnId, ack);
      return ack;
    }

    if (this.reachedResponseCap(eventId)) {
      const ack: FollowUpAckPayload = { eventId, botId, approved: false, reason: 'max_turns_exceeded' };
      this.followUpAcksBySourceTurn.set(turnId, ack);
      return ack;
    }

    const requestedBotId = targetBotId || botId;
    const requestedBot = this.botRegistry.getBot(requestedBotId);
    if (!requestedBot || !requestedBot.isOnline || !session.botIds.includes(requestedBotId)) {
      const ack: FollowUpAckPayload = { eventId, botId, approved: false, reason: 'target_bot_unavailable' };
      this.followUpAcksBySourceTurn.set(turnId, ack);
      return ack;
    }

    const existingPending = this.getPendingTurnForBot(session, requestedBotId);
    if (existingPending) {
      const ack: FollowUpAckPayload = {
        eventId,
        botId,
        approved: true,
        reason: 'queued',
        turnId: existingPending.id,
        queuePosition: 0,
      };
      this.followUpAcksBySourceTurn.set(turnId, ack);
      return ack;
    }

    const newTurn = this.createSessionTurn(session, requestedBotId, 'follow_up', botId);
    const hasApprovedTurn = session.turns.some((turn) => turn.status === 'approved');
    if (!hasApprovedTurn) {
      newTurn.status = 'approved';
      newTurn.context = this.buildSessionContext(session, newTurn.botId, this.getLastRespondedTurn(session));
      const callback = this.responseCallbacks.get(eventId);
      if (callback) {
        callback(newTurn);
      }
    }

    const pendingAhead = session.turns.filter((turn) => turn.status === 'pending' && turn.order < newTurn.order).length;
    const ack: FollowUpAckPayload = {
      eventId,
      botId,
      approved: true,
      reason: hasApprovedTurn ? 'queued' : 'approved',
      turnId: newTurn.id,
      queuePosition: pendingAhead,
    };
    this.followUpAcksBySourceTurn.set(turnId, ack);
    return ack;
  }

  skipTurn(turnId: string, reason?: string): ResponseTurn | undefined {
    const turn = this.turns.get(turnId);
    if (!turn || turn.status !== 'pending') {
      return undefined;
    }

    turn.status = 'skipped';
    this.persistTurn(turn);
    this.logger.info(`Turn ${turnId} skipped`, { reason, botId: turn.botId });
    const session = this.getSessionForEvent(turn.eventId);
    if (session) {
      this.selectAndDispatchNextTurn(session);
    }
    return turn;
  }

  timeoutTurn(turnId: string): ResponseTurn | undefined {
    const turn = this.turns.get(turnId);
    if (!turn || turn.status !== 'approved') {
      return undefined;
    }

    if (Date.now() <= turn.timeoutAt.getTime()) {
      return undefined;
    }

    turn.status = 'timeout';
    this.persistTurn(turn);
    const session = this.getSessionForEvent(turn.eventId);
    if (session) {
      session.momentumScore = clamp(session.momentumScore - 0.2, 0, 1);
      session.closingSignals = Math.min(3, session.closingSignals + 1);
    }
    this.advanceToNextTurn(turn);
    return turn;
  }

  onResponseApproved(eventId: string, callback: (turn: ResponseTurn) => void): void {
    this.responseCallbacks.set(eventId, callback);
  }

  getTurn(turnId: string): ResponseTurn | undefined {
    return this.turns.get(turnId);
  }

  getCollectiveKnowledgeParticipants(eventId: string | undefined, requestingBotId: string, guildId?: string): string[] {
    const session = eventId ? this.getSessionForEvent(eventId) : undefined;
    if (!session || !session.isActive || session.botIds.length < 2) {
      if (guildId && guildId !== 'dm') {
        return this.botRegistry.getBotsInGuild(guildId)
          .filter((bot) => bot.id !== requestingBotId && bot.isOnline)
          .map((bot) => bot.id);
      }

      return this.botRegistry.getOnlineBots()
        .filter((bot) => bot.id !== requestingBotId)
        .map((bot) => bot.id);
    }

    return session.botIds.filter((botId) => botId !== requestingBotId && !!this.botRegistry.getBot(botId)?.isOnline);
  }

  getTurnsForEvent(eventId: string): ResponseTurn[] {
    return Array.from(this.turns.values())
      .filter((turn) => turn.eventId === eventId)
      .sort((a, b) => a.order - b.order);
  }

  getApprovedTurnsForBot(botId: string): ResponseTurn[] {
    return Array.from(this.turns.values())
      .filter((turn) => turn.botId === botId && turn.status === 'approved')
      .sort((a, b) => a.order - b.order);
  }

  getRecoverableTurnsForBot(botId: string, instanceId?: string, now: number = Date.now()): ResponseTurn[] {
    return Array.from(this.turns.values())
      .filter((turn) => {
        if (turn.botId !== botId || turn.status !== 'approved') {
          return false;
        }

        if (!turn.leaseId || !turn.leaseExpiresAt) {
          return true;
        }

        if (instanceId && turn.assignedInstanceId === instanceId) {
          return true;
        }

        return turn.leaseExpiresAt.getTime() <= now;
      })
      .sort((a, b) => a.order - b.order);
  }

  getActiveSessions(): BanterSession[] {
    return Array.from(this.sessions.values()).filter((session) => session.isActive);
  }

  endSession(sessionId: string, reason?: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }

    session.isActive = false;
    session.naturalEndReason = reason;
    this.skipPendingTurnsForEvent(session.eventId, reason || 'session_ended');
    this.logger.info(`Session ${sessionId} ended`, { eventId: session.eventId, reason });
    return true;
  }

  private getActiveTurnCount(eventId: string): number {
    return Array.from(this.turns.values())
      .filter((turn) => turn.eventId === eventId && (turn.status === 'responded' || turn.status === 'approved'))
      .length;
  }

  private startCleanupInterval(): void {
    setInterval(() => {
      const now = Date.now();

      for (const [turnId, turn] of this.turns.entries()) {
        if (turn.status === 'approved' && now > turn.timeoutAt.getTime()) {
          this.timeoutTurn(turnId);
          continue;
        }

        if (turn.status === 'approved' && turn.leaseExpiresAt && now > turn.leaseExpiresAt.getTime()) {
          this.logger.warn(`Turn lease expired for ${turnId}`, {
            eventId: turn.eventId,
            botId: turn.botId,
            assignedInstanceId: turn.assignedInstanceId,
          });

          turn.leaseId = undefined;
          turn.leaseExpiresAt = undefined;
          turn.claimedAt = undefined;
          turn.assignedInstanceId = undefined;
          this.persistTurn(turn);

          const callback = this.responseCallbacks.get(turn.eventId);
          if (callback && this.botRegistry.getBot(turn.botId)?.isOnline) {
            callback(turn);
          }
        }
      }

      for (const [sessionId, session] of this.sessions.entries()) {
        if (session.isActive && now - session.lastActivityAt.getTime() > this.config.sessionInactivityMs) {
          this.endSession(sessionId, 'session_inactive');
        }

        const allTerminal = session.turns.length > 0 && session.turns.every((turn) =>
          turn.status === 'responded' || turn.status === 'skipped' || turn.status === 'timeout'
        );
        if (allTerminal && !session.isActive) {
          this.eventToSession.delete(session.eventId);
          this.responseCallbacks.delete(session.eventId);
          for (const turn of session.turns) {
            this.followUpAcksBySourceTurn.delete(turn.id);
          }
        }
      }
    }, 10000);
  }

  private persistTurn(turn: ResponseTurn): void {
    this.stateStore?.saveTurn(turn);
  }
}
