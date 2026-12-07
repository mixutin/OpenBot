/**
 * Phone module: outbound and inbound voice calls between members and agents
 * (Twilio Programmable Voice + ConversationRelay; see docs/phone.md).
 * Sets ctx.phone. Nothing connects anywhere until a call is placed or the
 * provider calls a webhook, so loading it without phone settings is free.
 */
import type { ServerExtension } from "../index.js";
import { phoneRoutes } from "./routes.js";
import { PhoneServiceImpl, type PhoneServiceOptions } from "./service.js";

export { PhoneServiceImpl, type PhoneServiceOptions, type PhoneStatus } from "./service.js";

declare module "../context.js" {
  interface ServerContext {
    /** The phone module's full service (ctx.phone is the PhoneService view of it). */
    phoneService?: PhoneServiceImpl;
  }
}

/** Build the extension; tests pass a fake fetch and short delays. */
export function createPhoneExtension(options: PhoneServiceOptions = {}): ServerExtension {
  return async (ctx, app) => {
    const phone = new PhoneServiceImpl(ctx, options);
    ctx.phone = phone;
    ctx.phoneService = phone;
    await phoneRoutes(app, ctx, phone);
    ctx.onClose(() => phone.close());
  };
}

export const register: ServerExtension = createPhoneExtension();
