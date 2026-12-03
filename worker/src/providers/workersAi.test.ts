import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkersAiProvider } from "./workersAi";
import { parseCitedAnswer } from "../../../shared/gideon/citations";

const model = "@cf/google/gemma-4-26b-a4b-it";
const request = { system: "Regras do Gideon", prompt: "TRECHOS\n[1] Blaidd", maxTokens: 380, timeoutMs: 12_000 };
const binding = (run: ReturnType<typeof vi.fn>) => ({ run }) as unknown as Ai;

afterEach(() => vi.useRealTimers());

describe("Workers AI / Gemma 4", () => {
  it.each([140, 380, 800])("preserva os prompts e reserva %i tokens para texto, sem pensamento", async (maxTokens) => {
    const run = vi.fn().mockResolvedValue({ choices: [{ message: { content: "Blaidd [1]." } }] });
    expect(await createWorkersAiProvider(binding(run), model).generate({ ...request, maxTokens })).toEqual({ text: "Blaidd [1]." });
    expect(run).toHaveBeenCalledExactlyOnceWith(model, {
      messages: [{ role: "system", content: request.system }, { role: "user", content: request.prompt }],
      max_completion_tokens: maxTokens,
      temperature: 0.2,
      chat_template_kwargs: { enable_thinking: false },
    });
  });

  it("extrai apenas content, nunca reasoning_content", async () => {
    const run = vi.fn().mockResolvedValue({ choices: [{ message: { content: "Resposta [1].", reasoning_content: "Análise interna" } }] });
    expect(await createWorkersAiProvider(binding(run), model).generate(request)).toEqual({ text: "Resposta [1]." });
  });

  it("normaliza citações agrupadas sem validar fontes inexistentes nem alterar fatos", async () => {
    const run = vi.fn().mockResolvedValue({ choices: [{ message: { content: "Blaidd nas ruínas [1, 2, 99]." } }] });
    const { text } = await createWorkersAiProvider(binding(run), model).generate(request);
    expect(text).toBe("Blaidd nas ruínas [1] [2] [99].");
    expect(parseCitedAnswer(text, 2)).toEqual({ text: "Blaidd nas ruínas.", citedIndexes: [0, 1], hasNoBasis: false });
  });

  it("preserva a recusa SEM_BASE", async () => {
    const run = vi.fn().mockResolvedValue({ response: "[SEM_BASE]" });
    const { text } = await createWorkersAiProvider(binding(run), model).generate(request);
    expect(parseCitedAnswer(text, 2).hasNoBasis).toBe(true);
  });

  it("mantém compatibilidade com o formato response e parâmetros de outros modelos", async () => {
    const run = vi.fn().mockResolvedValue({ response: "Resposta [1]." });
    const otherModel = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    expect(await createWorkersAiProvider(binding(run), otherModel).generate(request)).toEqual({ text: "Resposta [1]." });
    expect(run.mock.calls[0][1]).toEqual({
      messages: [{ role: "system", content: request.system }, { role: "user", content: request.prompt }],
      max_tokens: 380, temperature: 0.2,
    });
  });

  it.each([null, {}, { choices: [] }, { choices: [{ message: { content: null, reasoning_content: "Só pensamento" } }] }])(
    "rejeita formato sem texto final: %j", async (response) => {
      const run = vi.fn().mockResolvedValue(response);
      await expect(createWorkersAiProvider(binding(run), model).generate(request)).rejects.toThrow("formato inesperado");
    },
  );

  it.each(["4006: daily free allocation", "410 Gone: 5028", "Service unavailable"])(
    "propaga falhas sem repetir inferências: %s", async (message) => {
      vi.useFakeTimers();
      const error = new Error(message);
      const run = vi.fn().mockRejectedValue(error);
      await expect(createWorkersAiProvider(binding(run), model).generate(request)).rejects.toBe(error);
      expect(run).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("limita a espera e limpa o timer quando o modelo não responde", async () => {
    vi.useFakeTimers();
    const run = vi.fn(() => new Promise(() => {}));
    const result = createWorkersAiProvider(binding(run), model).generate(request);
    const assertion = expect(result).rejects.toThrow("Tempo esgotado");
    await vi.advanceTimersByTimeAsync(request.timeoutMs);
    await assertion;
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("limpa o timer quando a resposta chega antes do prazo", async () => {
    vi.useFakeTimers();
    const run = vi.fn().mockResolvedValue({ response: "Resposta [1]." });
    await createWorkersAiProvider(binding(run), model).generate(request);
    expect(vi.getTimerCount()).toBe(0);
  });
});
