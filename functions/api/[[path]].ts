/**
 * Cloudflare Pages Function (100% Free Tier) para enrutar `/api/*`
 * (Asistente IA: Free-Pi, OpenAI, Anthropic, OpenRouter, Copilot, NVIDIA, Custom)
 * hacia el mismo manejador unificado `server/ai/index.ts`.
 */

import { handleAi } from "../../server/ai/index";
import type { AiEnv } from "../../server/ai/types";

interface PagesContext {
  request: Request;
  env: AiEnv;
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const res = await handleAi(context.request, context.env);
  if (res) return res;
  return new Response(JSON.stringify({ error: "not_found" }), {
    status: 404,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
