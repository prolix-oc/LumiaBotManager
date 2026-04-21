import { BotNode, GuildInfo } from '../models/types.js';
import { createLogger, Logger } from '../utils/logger.js';

export class BotRegistry {
  private bots: Map<string, BotNode> = new Map();
  private guilds: Map<string, GuildInfo> = new Map();
  private socketToBot: Map<string, string> = new Map();
  private logger: Logger;

  constructor(logLevel?: string) {
    this.logger = createLogger(logLevel);
  }

  registerBot(bot: BotNode): boolean {
    if (this.bots.has(bot.id)) {
      this.logger.warn(`Bot ${bot.id} is already registered, updating connection`);
      const existing = this.bots.get(bot.id)!;
      if (existing.socketId) {
        this.socketToBot.delete(existing.socketId);
      }
    }

    this.bots.set(bot.id, bot);
    
    if (bot.socketId) {
      this.socketToBot.set(bot.socketId, bot.id);
    }

    this.updateGuildMembership(bot);
    
    this.logger.info(`Bot registered: ${bot.name} (${bot.id})`, {
      guilds: bot.guilds.length,
      socketId: bot.socketId,
    });

    return true;
  }

  unregisterBot(botId: string): boolean {
    const bot = this.bots.get(botId);
    if (!bot) {
      return false;
    }

    if (bot.socketId) {
      this.socketToBot.delete(bot.socketId);
    }

    this.removeBotFromGuilds(bot);
    this.bots.delete(botId);

    this.logger.info(`Bot unregistered: ${bot.name} (${botId})`);
    return true;
  }

  getBot(botId: string): BotNode | undefined {
    return this.bots.get(botId);
  }

  getBotBySocket(socketId: string): BotNode | undefined {
    const botId = this.socketToBot.get(socketId);
    if (!botId) return undefined;
    return this.bots.get(botId);
  }

  getAllBots(): BotNode[] {
    return Array.from(this.bots.values());
  }

  getOnlineBots(): BotNode[] {
    return this.getAllBots().filter(bot => bot.isOnline);
  }

  updateBotSocket(botId: string, socketId: string | undefined): void {
    const bot = this.bots.get(botId);
    if (!bot) return;

    if (bot.socketId) {
      this.socketToBot.delete(bot.socketId);
    }

    bot.socketId = socketId;
    
    if (socketId) {
      this.socketToBot.set(socketId, botId);
      bot.isOnline = true;
      bot.lastHeartbeat = new Date();
    } else {
      bot.isOnline = false;
    }
  }

  updateBotHeartbeat(botId: string, guilds?: string[], instanceId?: string): void {
    const bot = this.bots.get(botId);
    if (!bot) return;

    bot.lastHeartbeat = new Date();
    bot.isOnline = true;

    if (instanceId) {
      bot.instanceId = instanceId;
    }

    if (guilds && JSON.stringify(guilds) !== JSON.stringify(bot.guilds)) {
      this.removeBotFromGuilds(bot);
      const oldGuilds = [...bot.guilds];
      bot.guilds = guilds;
      this.updateGuildMembership(bot);
      
      this.logger.info(`Bot ${botId} guild membership updated`, { 
        guilds,
        oldGuildCount: oldGuilds.length,
        newGuildCount: guilds.length,
      });
    }
  }

  getGuild(guildId: string): GuildInfo | undefined {
    return this.guilds.get(guildId);
  }

  getGuildsForBot(botId: string): GuildInfo[] {
    const bot = this.bots.get(botId);
    if (!bot) return [];
    
    return bot.guilds
      .map(guildId => this.guilds.get(guildId))
      .filter((g): g is GuildInfo => g !== undefined);
  }

  getBotsInGuild(guildId: string): BotNode[] {
    const guild = this.guilds.get(guildId);
    if (!guild) return [];
    
    return guild.bots
      .map(botId => this.bots.get(botId))
      .filter((b): b is BotNode => b !== undefined && b.isOnline);
  }

  findCommonGuilds(botIds: string[]): string[] {
    if (botIds.length === 0) return [];
    if (botIds.length === 1) {
      const bot = this.bots.get(botIds[0]);
      if (!bot) {
        this.logger.warn(`findCommonGuilds: Bot ${botIds[0]} not found in registry`);
        return [];
      }
      if (bot.guilds.length === 0) {
        this.logger.warn(`findCommonGuilds: Bot ${botIds[0]} has no guilds registered`, {
          botName: bot.name,
          isOnline: bot.isOnline,
          lastHeartbeat: bot.lastHeartbeat,
        });
      }
      return [...bot.guilds];
    }

    const guildSets = botIds.map(botId => {
      const bot = this.bots.get(botId);
      if (!bot) {
        this.logger.warn(`findCommonGuilds: Bot ${botId} not found in registry`);
      }
      return bot ? new Set(bot.guilds) : new Set<string>();
    });

    const commonGuilds = [...guildSets[0]].filter(guildId =>
      guildSets.every(set => set.has(guildId))
    );

    if (commonGuilds.length === 0) {
      this.logger.warn(`findCommonGuilds: No common guilds found`, {
        botIds,
        botGuilds: botIds.map(id => {
          const bot = this.bots.get(id);
          return { id, name: bot?.name, guildCount: bot?.guilds.length || 0 };
        }),
      });
    }

    return commonGuilds;
  }

  private updateGuildMembership(bot: BotNode): void {
    for (const guildId of bot.guilds) {
      let guild = this.guilds.get(guildId);
      
      if (!guild) {
        guild = {
          id: guildId,
          name: `Guild-${guildId}`,
          memberCount: 0,
          bots: [],
          channels: [],
        };
        this.guilds.set(guildId, guild);
      }

      if (!guild.bots.includes(bot.id)) {
        guild.bots.push(bot.id);
      }
    }
  }

  private removeBotFromGuilds(bot: BotNode): void {
    for (const guildId of bot.guilds) {
      const guild = this.guilds.get(guildId);
      if (guild) {
        guild.bots = guild.bots.filter(id => id !== bot.id);
        
        if (guild.bots.length === 0) {
          this.guilds.delete(guildId);
        }
      }
    }
  }

  cleanupOfflineBots(maxOfflineMs: number = 300000): number {
    const now = Date.now();
    let cleaned = 0;

    for (const [botId, bot] of this.bots) {
      if (!bot.isOnline && now - bot.lastHeartbeat.getTime() > maxOfflineMs) {
        this.unregisterBot(botId);
        cleaned++;
      }
    }

    if (cleaned > 0) {
      this.logger.info(`Cleaned up ${cleaned} offline bots`);
    }

    return cleaned;
  }
}
