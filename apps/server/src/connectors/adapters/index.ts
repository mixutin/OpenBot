/** Creates adapters by name. Platform libraries are loaded only when used. */
import type { Config } from "../config.js";
import type { Logger } from "../../lib/logger.js";
import type { Adapter } from "../types.js";

export const ADAPTER_NAMES = ["discord", "telegram", "slack", "console"] as const;
export type AdapterName = (typeof ADAPTER_NAMES)[number];

export async function createAdapter(name: AdapterName, config: Config, log: Logger): Promise<Adapter> {
  const a = config.adapters;
  switch (name) {
    case "discord": {
      if (!a.discord.token) throw new Error("Discord needs a bot token: set DISCORD_TOKEN.");
      const { DiscordAdapter } = await import("./discord.js");
      return new DiscordAdapter({ token: a.discord.token, botName: config.botName, log: log.child("discord") });
    }
    case "telegram": {
      if (!a.telegram.token) throw new Error("Telegram needs a bot token: set TELEGRAM_BOT_TOKEN.");
      const { TelegramAdapter } = await import("./telegram.js");
      return new TelegramAdapter({ token: a.telegram.token, botName: config.botName, log: log.child("telegram") });
    }
    case "slack":
      throw new Error("Slack connector is not available yet. Use Discord or Telegram for now.");
    case "console": {
      const { ConsoleAdapter } = await import("./console.js");
      return new ConsoleAdapter({ botName: config.botName });
    }
  }
}
