import { afterEach, describe, expect, it, vi } from "vitest";
import { getGuideIndex } from "../../shared/gideon/guideIndex";
import { createTestContext } from "../../shared/gideon/testContext";
import worker from "./index";

const origin = "https://guidinggrace.netlify.app";
const body = {
  question: "Onde encontro Blaidd?", context: createTestContext(), previousSourceIds: [], history: [],
  indexVersion: getGuideIndex().version, turnstileToken: "token-simulado-apenas-no-teste",
};
const setup = () => {
  const run = vi.fn()
    .mockResolvedValueOnce({ choices: [{ message: { content: "PERGUNTA: Onde encontro Blaidd?\nTIPO: busca\nASSUNTO: Blaidd\nDETALHE: normal" } }] })
    .mockResolvedValue({ choices: [{ message: { content: "Blaidd foi visto em Limgrave Inferior [1]." } }] });
  const limit = vi.fn().mockResolvedValue({ success: true });
  const verify = vi.fn().mockImplementation(async () => Response.json({ success: true }));
  vi.stubGlobal("fetch", verify);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const env = {
    AI: { run } as unknown as Ai, ALLOWED_ORIGINS: origin, GIDEON_MODEL: "@cf/google/gemma-4-26b-a4b-it",
    TURNSTILE_SECRET_KEY: "secret-simulada-apenas-no-teste", ASK_LIMITER: { limit },
  };
  const ask = (payload: unknown = body, requestOrigin = origin) => worker.fetch(new Request("https://worker.example/ask", {
    method: "POST", headers: { Origin: requestOrigin, "CF-Connecting-IP": "192.0.2.1" }, body: JSON.stringify(payload),
  }), env);
  return { run, limit, verify, env, ask };
};

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("endpoint do Gideon (binding e Turnstile simulados, sem consumo)", () => {
  it("integra validação, Turnstile, índice e as duas gerações no contrato ai", async () => {
    const { ask, run, verify } = setup();
    const response = await ask();
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    expect(await response.json()).toMatchObject({ mode: "ai", status: "answered", message: "Blaidd foi visto em Limgrave Inferior." });
    expect(verify).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.every(([model]) => model === "@cf/google/gemma-4-26b-a4b-it")).toBe(true);
  });

  it("health não executa nem comprova uma inferência", async () => {
    const { env, run, verify } = setup();
    expect((await worker.fetch(new Request("https://worker.example/health"), env)).status).toBe(200);
    expect(run).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it("rejeita origem não autorizada antes de usar serviços", async () => {
    const { ask, run, verify } = setup();
    expect((await ask(body, "https://untrusted.example")).status).toBe(403);
    expect(run).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it("preserva o preflight CORS restrito", async () => {
    const { env } = setup();
    for (const [requestOrigin, status] of [[origin, 204], ["https://untrusted.example", 403]] as const) {
      const response = await worker.fetch(new Request("https://worker.example/ask", { method: "OPTIONS", headers: { Origin: requestOrigin } }), env);
      expect(response.status).toBe(status);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(status === 204 ? origin : null);
    }
  });

  it("bloqueia rajadas antes de Turnstile e IA", async () => {
    const { ask, limit, verify, run } = setup();
    limit.mockResolvedValue({ success: false });
    const response = await ask();
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: "rate_limited", retryAt: expect.any(String) });
    expect(verify).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("fecha o endpoint quando falta a secret", async () => {
    const { ask, env, run } = setup();
    env.TURNSTILE_SECRET_KEY = "";
    expect((await ask()).status).toBe(503);
    expect(run).not.toHaveBeenCalled();
  });

  it("rejeita token ausente ou inválido sem gerar texto", async () => {
    const { ask, verify, run } = setup();
    expect((await ask({ ...body, turnstileToken: undefined })).status).toBe(403);
    expect(verify).not.toHaveBeenCalled();
    verify.mockResolvedValue(Response.json({ success: false }));
    expect((await ask()).status).toBe(403);
    expect(run).not.toHaveBeenCalled();
  });

  it("rejeita corpo inválido e grande antes da inferência", async () => {
    const { ask, run } = setup();
    expect((await ask({ question: "Blaidd" })).status).toBe(400);
    expect((await ask({ ...body, question: "x".repeat(16_001) })).status).toBe(413);
    expect(run).not.toHaveBeenCalled();
  });

  it("recusa índice divergente sem gastar IA", async () => {
    const { ask, run } = setup();
    expect((await ask({ ...body, indexVersion: "antiga" })).status).toBe(409);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([1, 2])("sinaliza cota na etapa %i e não tenta outra geração", async (stage) => {
    const { ask, run } = setup();
    if (stage === 1) run.mockReset();
    run.mockRejectedValue(new Error("4006: daily free allocation exceeded"));
    const response = await ask();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "ai_quota_exceeded", retryAt: expect.stringMatching(/T00:00:00.000Z$/) });
    expect(run).toHaveBeenCalledTimes(stage);
  });

  it("distingue indisponibilidade de fallback local por resposta inválida", async () => {
    const { ask, run } = setup();
    run.mockRejectedValue(new Error("Service unavailable"));
    const unavailable = await ask();
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: "ai_unavailable" });
    run.mockResolvedValue({ choices: [{ message: { content: "Texto sem citação" } }] });
    const fallback = await ask();
    expect(await fallback.json()).toMatchObject({ mode: "local", fallbackReason: "invalid_answer" });
  });
});
