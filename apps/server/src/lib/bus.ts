/**
 * In-process event bus. Core chat code emits here; later modules (agent
 * orchestrator, connectors, phone) subscribe without core code knowing them.
 */
import { EventEmitter } from "node:events";
import type { Message } from "@openbot/shared";
import type { ChannelInfo } from "../chat/types.js";

export interface BusEvents {
  /** A person posted a message (stored and broadcast already). Agent messages do not fire this. */
  "message.created": [{ message: Message; channel: ChannelInfo }];
  /** Someone asked to stop an agent's streaming reply. Handlers should abort the run. */
  "message.stop": [{ message: Message; userId: string }];
  /** A message was edited or its agent reply finished/changed. */
  "message.updated": [{ message: Message }];
  "message.deleted": [{ channelId: string; messageId: string }];
  /** A handler threw or rejected (captureRejections). */
  error: [unknown];
}

export class Bus extends EventEmitter<BusEvents> {
  constructor() {
    super({ captureRejections: true });
    this.setMaxListeners(50);
  }
}
