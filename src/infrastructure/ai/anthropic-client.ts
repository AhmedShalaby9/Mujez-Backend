import Anthropic from "@anthropic-ai/sdk";
export const ANTHROPIC_CLIENT = Symbol("ANTHROPIC_CLIENT");
export interface AnthropicClient {
  messages: {
    create(
      params: Anthropic.MessageCreateParamsNonStreaming,
    ): Promise<Anthropic.Message>;
  };
}
/** Builds the real SDK client on first use, not at app startup -- a missing
 * ANTHROPIC_API_KEY must only fail an actual chat send, never boot the app. */
class LazyAnthropicClient implements AnthropicClient {
  #client?: Anthropic;
  private real() {
    this.#client ??= new Anthropic();
    return this.#client;
  }
  readonly messages: AnthropicClient["messages"] = {
    create: (params) => this.real().messages.create(params),
  };
}
export const anthropicClientProvider = {
  provide: ANTHROPIC_CLIENT,
  useClass: LazyAnthropicClient,
};
