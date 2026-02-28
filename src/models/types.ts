// Core types for Lumia Orchestrator

export interface BotNode {
  id: string;
  name: string;
  token: string;
  socketId?: string;
  guilds: string[];
  lastHeartbeat: Date;
  isOnline: boolean;
  metadata: Record<string, any>;
  registeredAt: Date;
}

export interface GuildInfo {
  id: string;
  name: string;
  memberCount: number;
  bots: string[];
  channels: ChannelInfo[];
}

export interface ChannelInfo {
  id: string;
  name: string;
  type: 'text' | 'voice' | 'category';
}

export interface MentionEvent {
  id: string;
  messageId: string;
  channelId: string;
  guildId: string;
  authorId: string;
  authorName: string;
  content: string;
  mentionedBotIds: string[];
  timestamp: Date;
  context?: MessageContext;
  triggerKeywords?: string[]; // Which trigger keywords were matched (optional)
}

export interface BotPresence {
  botId: string;
  botName: string;
  isOnline: boolean;
}

export interface MessageContext {
  previousMessages: ContextMessage[];
  conversationId: string;
  turnCount: number;
  maxTurns: number;
  isBanter: boolean;
  respondingBotId?: string;
  // Who this bot is replying to (for natural conversational context)
  replyingToBotId?: string;
  replyingToBotName?: string;
  // Discord message ID to reply to (for threading bot responses)
  replyToMessageId?: string;
  // Spatial awareness: other bots in the same guild
  nearbyBots?: BotPresence[];
}

export interface ContextMessage {
  id: string;
  authorId: string;
  authorName: string;
  content: string;
  timestamp: Date;
  isBot: boolean;
}

export interface ResponseTurn {
  id: string;
  eventId: string;
  botId: string;
  status: 'pending' | 'approved' | 'responded' | 'skipped' | 'timeout';
  order: number;
  context: MessageContext;
  responseContent?: string;
  responseMessageId?: string; // Discord message ID of the bot's response
  respondedAt?: Date;
  timeoutAt: Date;
}

export interface BanterSession {
  id: string;
  guildId: string;
  channelId: string;
  botIds: string[];
  currentTurnIndex: number;
  turns: ResponseTurn[];
  startedAt: Date;
  lastActivityAt: Date;
  maxTurns: number;
  isActive: boolean;
}

export interface OrchestratorConfig {
  port: number;
  host: string;
  apiKey: string;
  maxResponseTurns: number;
  responseTimeoutMs: number;
  banterCooldownMs: number;
  wsHeartbeatIntervalMs: number;
  enableBanterSystem: boolean;
  enableResponseCap: boolean;
  enableCrossGuildDetection: boolean;
}

export interface MemoryUsageInfo {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
}

export interface HealthStatus {
  status: 'healthy' | 'degraded' | 'unhealthy';
  uptime: number;
  connectedBots: number;
  activeSessions: number;
  memoryUsage: MemoryUsageInfo;
  timestamp: Date;
}

// WebSocket message types
export type WebSocketMessage =
  | { type: 'register'; payload: BotRegistrationPayload }
  | { type: 'register_ack'; payload: { success: boolean; botId: string; registeredAt: Date } }
  | { type: 'heartbeat'; payload: HeartbeatPayload }
  | { type: 'heartbeat_ack'; payload: { timestamp: Date; serverTime: number } }
  | { type: 'mention'; payload: MentionPayload }
  | { type: 'mention_ack'; payload: { eventId: string; turnCount: number; coordinated: boolean } }
  | { type: 'response_request'; payload: ResponseRequestPayload }
  | { type: 'response_complete'; payload: ResponseCompletePayload }
  | { type: 'response_ack'; payload: { turnId: string; status: string; nextBotId?: string } }
  | { type: 'request_follow_up'; payload: FollowUpRequestPayload }
  | { type: 'follow_up_ack'; payload: FollowUpAckPayload }
  | { type: 'banter_invite'; payload: BanterInvitePayload }
  | { type: 'error'; payload: ErrorPayload };

export interface BotRegistrationPayload {
  botId: string;
  name: string;
  token: string;
  guilds: string[];
  metadata?: Record<string, any>;
}

export interface HeartbeatPayload {
  botId: string;
  timestamp: Date;
  guilds?: string[];
  status: 'online' | 'idle' | 'dnd';
}

export interface MentionPayload {
  eventId: string;
  messageId: string;
  channelId: string;
  guildId: string;
  authorId: string;
  authorName: string;
  content: string;
  mentionedBotIds: string[];
  timestamp: Date;
  triggerKeywords?: string[]; // Which trigger keywords were matched (optional)
}

export interface ResponseRequestPayload {
  turnId: string;
  eventId: string;
  botId: string;
  context: MessageContext;
  timeoutAt: Date;
  originalMessageId?: string;
  channelId?: string;
  guildId?: string;
}

export interface ResponseCompletePayload {
  turnId: string;
  botId: string;
  responseContent: string;
  responseMessageId?: string; // Discord message ID of the bot's response
  nextBotId?: string;
}

export interface FollowUpRequestPayload {
  eventId: string;
  botId: string;
  targetBotId?: string; // Specific bot to reply to (optional, orchestrator picks if omitted)
  reason?: string; // Why the bot wants a follow-up (for logging/debugging)
}

export interface FollowUpAckPayload {
  eventId: string;
  botId: string;
  approved: boolean;
  reason: string; // e.g. "queued", "max_turns_exceeded", "event_not_found"
  turnId?: string; // The new turn ID if approved
  queuePosition?: number; // Position in the turn queue if approved
}

export interface BanterInvitePayload {
  sessionId: string;
  inviterBotId: string;
  inviteeBotIds: string[];
  channelId: string;
  guildId: string;
  topic?: string;
}

export interface ErrorPayload {
  code: string;
  message: string;
  details?: Record<string, any>;
}
