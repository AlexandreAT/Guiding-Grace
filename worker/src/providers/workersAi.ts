import type { GideonGenerationRequest, GideonGenerationResult, GideonLlmProvider } from "./types";

// Baixa: a resposta deve parafrasear os trechos, não criar
const TEMPERATURE = 0.2;
const GEMMA_MODEL = "@cf/google/gemma-4-26b-a4b-it";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

// Gemma pode agrupar fontes ([1, 2]). Convertemos só a sintaxe para o contrato [1] [2]:
// parseCitedAnswer ainda decide se cada índice existe e valida o conteúdo normalmente.
const normalizeCitations = (text: string): string =>
  text.replace(/\[(\d{1,2}(?:\s*,\s*\d{1,2})+)\]/g, (_, indexes: string) =>
    indexes.split(",").map((index) => `[${index.trim()}]`).join(" "),
  );

// Modelos do Workers AI respondem em formatos diferentes ({ response } ou estilo OpenAI)
const extractText = (result: unknown): string => {
  if (isRecord(result)) {
    if (typeof result.response === "string") return result.response;

    const [choice] = Array.isArray(result.choices) ? result.choices : [];
    if (isRecord(choice) && isRecord(choice.message) && typeof choice.message.content === "string") {
      return choice.message.content;
    }
  }
  throw new Error("Resposta do Workers AI em formato inesperado");
};

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Tempo esgotado no Workers AI")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
};

export const createWorkersAiProvider = (ai: Ai, model: string): GideonLlmProvider => ({
  async generate({ system, prompt, maxTokens, timeoutMs }: GideonGenerationRequest): Promise<GideonGenerationResult> {
    // Gemma pensa por padrão. Desligar pelo parâmetro documentado reserva os limites curtos
    // (140/380/800 tokens) para a resposta; os prompts e as regras do Gideon ficam intactos.
    // https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/sync-input.json
    const generationOptions = model === GEMMA_MODEL
      ? { max_completion_tokens: maxTokens, chat_template_kwargs: { enable_thinking: false } }
      : { max_tokens: maxTokens };

    const result = await withTimeout(
      ai.run(model as keyof AiModels, {
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        ...generationOptions,
        temperature: TEMPERATURE,
      } as never),
      timeoutMs,
    );

    const text = extractText(result);
    return { text: model === GEMMA_MODEL ? normalizeCitations(text) : text };
  },
});
