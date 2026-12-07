/** Creates platform adapters. Platform libraries are loaded only when a bot of that kind starts. */
import type { ConnectorPlatform } from "@openbot/shared";
import type { Adapter, AdapterOptions } from "../types.js";

export async function createAdapter(platform: ConnectorPlatform, options: AdapterOptions): Promise<Adapter> {
  switch (platform) {
    case "discord": {
      const { DiscordAdapter } = await import("./discord.js");
      return new DiscordAdapter(options);
    }
    case "telegram": {
      const { TelegramAdapter } = await import("./telegram.js");
      return new TelegramAdapter(options);
    }
    case "slack": {
      const { SlackAdapter } = await import("./slack.js");
      return new SlackAdapter(options);
    }
  }
}
