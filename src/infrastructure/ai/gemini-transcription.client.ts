import {
  Inject,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ENV, type Environment } from "../../config/env.js";

type GeminiResponse = {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
};

@Injectable()
export class GeminiTranscriptionClient {
  constructor(@Inject(ENV) private readonly env: Environment) {}

  async transcribe(mimeType: string, audioBase64: string): Promise<string> {
    if (!this.env.GEMINI_API_KEY)
      throw new ServiceUnavailableException(
        "Voice transcription is not configured",
      );
    const model = encodeURIComponent(this.env.GEMINI_TRANSCRIBE_MODEL);
    const normalizedMimeType = mimeType.split(";", 1)[0];
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(this.env.GEMINI_API_KEY)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  inline_data: {
                    mime_type: normalizedMimeType,
                    data: audioBase64,
                  },
                },
                {
                  text: "Transcribe this audio exactly. Return only the spoken words, without commentary.",
                },
              ],
            },
          ],
          generationConfig: { temperature: 0 },
        }),
      },
    );
    if (!response.ok)
      throw new ServiceUnavailableException(
        "Voice transcription is unavailable",
      );
    const data = (await response.json()) as GeminiResponse;
    const text = data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? "")
      .join("")
      .trim();
    if (!text) throw new ServiceUnavailableException("No speech was detected");
    return text;
  }
}
