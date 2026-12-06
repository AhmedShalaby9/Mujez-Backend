import { KimiClient } from "./kimi.client.js";
export const KIMI_CHAT_CLIENT = Symbol("KIMI_CHAT_CLIENT");
export type KimiChatClient = Pick<KimiClient, "chat">;
/** Reads the Kimi settings on each send, not at app startup -- a missing
 * KIMI_API_KEY must only fail an actual chat send, never boot the app. */
class EnvironmentKimiChatClient implements KimiChatClient {
  chat: KimiChatClient["chat"] = (input) =>
    KimiClient.fromEnvironment({
      ...process.env,
      KIMI_TIMEOUT_MS: "120000",
      KIMI_REASONING_EFFORT: "low",
    }).chat(input);
}
export const kimiChatClientProvider = {
  provide: KIMI_CHAT_CLIENT,
  useClass: EnvironmentKimiChatClient,
};
