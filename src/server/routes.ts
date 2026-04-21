import { Router, Express, Request, Response } from 'express';
import { BotRegistry } from '../services/BotRegistry.js';
import { ResponseCoordinator } from '../services/ResponseCoordinator.js';
import { WebSocketManager } from '../services/WebSocketManager.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger(process.env.LOG_LEVEL);

export function setupRoutes(
  app: Express,
  botRegistry: BotRegistry,
  coordinator: ResponseCoordinator,
  wsManager: WebSocketManager,
  apiKeyAuth: (req: Request, res: Response, next: () => void) => void
): void {
  const router = Router();

  router.get('/bots', apiKeyAuth, (req: Request, res: Response) => {
    const bots = botRegistry.getAllBots().map(bot => ({
      id: bot.id,
      name: bot.name,
      isOnline: bot.isOnline,
      guilds: bot.guilds.length,
      lastHeartbeat: bot.lastHeartbeat,
      registeredAt: bot.registeredAt,
    }));
    
    res.json({ bots, count: bots.length });
  });

  router.get('/bots/:botId', apiKeyAuth, (req: Request, res: Response) => {
    const bot = botRegistry.getBot(req.params.botId);
    
    if (!bot) {
      return res.status(404).json({ error: 'Bot not found' });
    }

    const guilds = botRegistry.getGuildsForBot(bot.id);
    
    res.json({
      id: bot.id,
      name: bot.name,
      isOnline: bot.isOnline,
      guilds: guilds.map(g => ({
        id: g.id,
        name: g.name,
        memberCount: g.memberCount,
      })),
      lastHeartbeat: bot.lastHeartbeat,
      registeredAt: bot.registeredAt,
      metadata: bot.metadata,
    });
  });

  router.get('/guilds', apiKeyAuth, (req: Request, res: Response) => {
    const botId = req.query.botId as string;
    
    let guilds;
    if (botId) {
      guilds = botRegistry.getGuildsForBot(botId);
    } else {
      guilds = botRegistry.getAllBots()
        .flatMap(bot => botRegistry.getGuildsForBot(bot.id));
    }
    
    const uniqueGuilds = Array.from(new Map(guilds.map(g => [g.id, g])).values());
    
    res.json({
      guilds: uniqueGuilds.map(g => ({
        id: g.id,
        name: g.name,
        memberCount: g.memberCount,
        botCount: g.bots.length,
      })),
      count: uniqueGuilds.length,
    });
  });

  router.get('/guilds/:guildId/bots', apiKeyAuth, (req: Request, res: Response) => {
    const bots = botRegistry.getBotsInGuild(req.params.guildId);
    
    res.json({
      bots: bots.map(bot => ({
        id: bot.id,
        name: bot.name,
        isOnline: bot.isOnline,
      })),
      count: bots.length,
    });
  });

  router.post('/mention', apiKeyAuth, async (req: Request, res: Response) => {
    try {
      const event = req.body;
      
      if (!event.messageId || !event.channelId || !event.guildId || !event.mentionedBotIds) {
        return res.status(400).json({
          error: 'Missing required fields',
          required: ['messageId', 'channelId', 'guildId', 'mentionedBotIds'],
        });
      }

      const turns = await coordinator.handleMention(event);
      
      res.json({
        success: true,
        eventId: event.id,
        turns: turns.map(t => ({
          id: t.id,
          botId: t.botId,
          status: t.status,
          order: t.order,
        })),
        coordinated: turns.length > 1,
      });
    } catch (error) {
      logger.error('Failed to process mention', error as Error);
      res.status(500).json({ error: 'Failed to process mention' });
    }
  });

  router.get('/turns/:turnId', apiKeyAuth, (req: Request, res: Response) => {
    const turn = coordinator.getTurn(req.params.turnId);
    
    if (!turn) {
      return res.status(404).json({ error: 'Turn not found' });
    }

    res.json({
      id: turn.id,
      eventId: turn.eventId,
      botId: turn.botId,
      status: turn.status,
      order: turn.order,
      context: turn.context,
      responseContent: turn.responseContent,
      respondedAt: turn.respondedAt,
      responseAckSentAt: turn.responseAckSentAt,
      responseAckReceivedAt: turn.responseAckReceivedAt,
      timeoutAt: turn.timeoutAt,
    });
  });

  router.post('/turns/:turnId/complete', apiKeyAuth, (req: Request, res: Response) => {
    const { responseContent } = req.body;
    
    if (!responseContent) {
      return res.status(400).json({ error: 'Missing responseContent' });
    }

    const turn = coordinator.completeTurn(req.params.turnId, responseContent);
    
    if (!turn) {
      return res.status(404).json({ error: 'Turn not found or already completed' });
    }

    res.json({
      success: true,
      turnId: turn.id,
      status: turn.status,
      nextBotId: turn.context?.respondingBotId,
    });
  });

  router.get('/sessions', apiKeyAuth, (req: Request, res: Response) => {
    const sessions = coordinator.getActiveSessions();
    
    res.json({
      sessions: sessions.map(s => ({
        id: s.id,
        guildId: s.guildId,
        channelId: s.channelId,
        botIds: s.botIds,
        currentTurnIndex: s.currentTurnIndex,
        maxTurns: s.maxTurns,
        isActive: s.isActive,
        startedAt: s.startedAt,
        lastActivityAt: s.lastActivityAt,
      })),
      count: sessions.length,
    });
  });

  router.post('/sessions/:sessionId/end', apiKeyAuth, (req: Request, res: Response) => {
    const success = coordinator.endSession(req.params.sessionId);
    
    if (!success) {
      return res.status(404).json({ error: 'Session not found' });
    }

    res.json({ success: true, sessionId: req.params.sessionId });
  });

  router.get('/stats', apiKeyAuth, (req: Request, res: Response) => {
    const wsStats = wsManager.getStats();
    
    res.json({
      bots: {
        total: botRegistry.getAllBots().length,
        online: botRegistry.getOnlineBots().length,
      },
      websockets: wsStats,
      sessions: {
        active: coordinator.getActiveSessions().length,
      },
      uptime: process.uptime(),
    });
  });

  app.use('/api/v1', router);

  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });
}
