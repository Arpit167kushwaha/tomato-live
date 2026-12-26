import {
  SUPPORT_TOOL_DECLARATIONS,
  SupportToolContext,
  ToolExecutionRecord,
  runSupportTool,
} from './supportTools';

const SYSTEM_PROMPT = `You are Tomato Live's order support assistant.
STRICT GROUNDING RULES:
1. Always call tools before stating any order status, payment status, rider state, ETA, or delay reason.
2. Quote ONLY exact facts returned by tool calls. NEVER invent, guess, or assume a status, ETA, or rider location.
3. If an order is not found, explicitly say it was not found.
4. Keep answers concise, clear, and helpful.`;

export interface SupportAskResult {
  answer: string;
  order_id: string;
  grounded_status: string | null;
  delay_reason: string | null;
  eta_minutes: number | null;
  tool_calls: ToolExecutionRecord[];
  provider: 'gemini' | 'openai' | 'deterministic';
}

export class SupportService {
  constructor(private readonly ctx: SupportToolContext) {}

  async ask(params: { orderId: string; question: string }): Promise<SupportAskResult> {
    const { orderId, question } = params;

    // 1. Try Gemini tool-calling if GEMINI_API_KEY is configured.
    if (this.ctx.config.geminiApiKey) {
      try {
        return await this.askWithGemini(orderId, question);
      } catch (err) {
        console.warn('[support] Gemini call failed, falling back to deterministic tools:', (err as Error).message);
      }
    }

    // 2. Try OpenAI tool-calling if OPENAI_API_KEY is configured.
    if (this.ctx.config.openaiApiKey) {
      try {
        return await this.askWithOpenAI(orderId, question);
      } catch (err) {
        console.warn('[support] OpenAI call failed, falling back to deterministic tools:', (err as Error).message);
      }
    }

    // 3. Deterministic grounded tool-calling engine (always reliable, zero hallucination).
    return this.askDeterministic(orderId, question);
  }

  private async askDeterministic(orderId: string, question: string): Promise<SupportAskResult> {
    const toolCalls: ToolExecutionRecord[] = [];
    const call = async (tool: string) => {
      const result = await runSupportTool(this.ctx, tool, { order_id: orderId });
      toolCalls.push({ tool, args: { order_id: orderId }, result });
      return result;
    };

    const statusData = await call('get_order_status');
    if (!statusData.found) {
      return {
        answer: `I could not find order ${orderId} in the system.`,
        order_id: orderId,
        grounded_status: null,
        delay_reason: null,
        eta_minutes: null,
        tool_calls: toolCalls,
        provider: 'deterministic',
      };
    }

    const riderData = await call('get_rider_and_eta');
    const offersData = await call('get_dispatch_offers');
    const delayData = await call('classify_delay_reason');

    const status = String(statusData.status);
    const paymentStatus = String(statusData.payment_status);
    const delayReason = String(delayData.delay_reason ?? 'ON_TIME');
    const explanation = String(delayData.explanation ?? '');
    const etaMinutes =
      typeof riderData.eta_minutes === 'number' ? riderData.eta_minutes : null;
    const isLateQuestion = /late|delay|slow|why|wait|long/i.test(question);

    const parts: string[] = [];
    parts.push(`Order ${orderId} is currently ${status} (payment: ${paymentStatus}, total: ${statusData.total}).`);

    if (status === 'DELIVERED') {
      parts.push(`Delivered at ${statusData.delivered_at}.`);
    } else if (status === 'CANCELLED') {
      parts.push(`This order has been cancelled.`);
    } else {
      if (riderData.rider_assigned) {
        parts.push(
          `Assigned rider ${riderData.rider_id} is ${riderData.rider_online ? 'online' : 'offline'}${
            typeof riderData.heartbeat_age_seconds === 'number'
              ? ` (last ping ${riderData.heartbeat_age_seconds}s ago)`
              : ''
          }.`
        );
      } else {
        const offerCounts = (offersData.offer_counts ?? {}) as Record<string, number>;
        if ((offerCounts.PENDING ?? 0) > 0) {
          parts.push(`Dispatch is waiting for a nearby rider to accept a pending offer.`);
        } else if (status === 'READY') {
          parts.push(`No rider is assigned yet (${offerCounts.EXPIRED ?? 0} expired, ${offerCounts.REJECTED ?? 0} rejected offers).`);
        } else {
          parts.push(`No rider has been assigned yet because the order is not READY.`);
        }
      }

      if (etaMinutes !== null) {
        parts.push(`Estimated arrival: ~${etaMinutes} min (phase: ${riderData.phase}).`);
      }
    }

    if (statusData.batch_id) {
      parts.push(`Note: this order is batched (${statusData.batch_id}) with a nearby order on the same route.`);
    }

    if (isLateQuestion || Boolean(delayData.is_delayed)) {
      parts.push(`Delay classification: ${delayReason} — ${explanation}`);
    }

    return {
      answer: parts.join(' '),
      order_id: orderId,
      grounded_status: status,
      delay_reason: delayReason,
      eta_minutes: etaMinutes,
      tool_calls: toolCalls,
      provider: 'deterministic',
    };
  }

  private async askWithGemini(orderId: string, question: string): Promise<SupportAskResult> {
    const apiKey = this.ctx.config.geminiApiKey!;
    const model = this.ctx.config.geminiModel;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const toolCalls: ToolExecutionRecord[] = [];
    const contents: unknown[] = [
      {
        role: 'user',
        parts: [{ text: `Order ID: ${orderId}\nCustomer question: ${question}` }],
      },
    ];

    const tools = [
      {
        functionDeclarations: SUPPORT_TOOL_DECLARATIONS.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      },
    ];

    let finalAnswer = '';
    for (let turn = 0; turn < 5; turn++) {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents,
          tools,
          generationConfig: { temperature: 0.1 },
        }),
      });
      if (!resp.ok) {
        throw new Error(`Gemini HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as {
        candidates?: Array<{
          content?: {
            role?: string;
            parts?: Array<{
              text?: string;
              functionCall?: { name: string; args?: Record<string, unknown> };
            }>;
          };
        }>;
      };

      const candidateContent = data.candidates?.[0]?.content;
      const parts = candidateContent?.parts ?? [];
      const calls = parts.filter((p) => p.functionCall);

      if (calls.length === 0) {
        finalAnswer = parts
          .map((p) => p.text ?? '')
          .join('')
          .trim();
        break;
      }

      contents.push(candidateContent);
      const responseParts: unknown[] = [];
      for (const c of calls) {
        const fn = c.functionCall!;
        const args = { ...(fn.args ?? {}), order_id: orderId };
        const result = await runSupportTool(this.ctx, fn.name, args);
        toolCalls.push({ tool: fn.name, args, result });
        responseParts.push({
          functionResponse: {
            name: fn.name,
            response: result,
          },
        });
      }
      contents.push({ role: 'user', parts: responseParts });
    }

    if (!finalAnswer) {
      return this.askDeterministic(orderId, question);
    }

    // Ensure authoritative fields are always extracted from real tool outputs (or queried fresh).
    const statusRec =
      toolCalls.find((t) => t.tool === 'get_order_status')?.result ??
      (await runSupportTool(this.ctx, 'get_order_status', { order_id: orderId }));
    const delayRec =
      toolCalls.find((t) => t.tool === 'classify_delay_reason')?.result ??
      (await runSupportTool(this.ctx, 'classify_delay_reason', { order_id: orderId }));
    const etaRec =
      toolCalls.find((t) => t.tool === 'get_rider_and_eta')?.result ??
      (await runSupportTool(this.ctx, 'get_rider_and_eta', { order_id: orderId }));

    return {
      answer: finalAnswer,
      order_id: orderId,
      grounded_status: statusRec.found === false ? null : String(statusRec.status ?? ''),
      delay_reason: delayRec.delay_reason ? String(delayRec.delay_reason) : null,
      eta_minutes: typeof etaRec.eta_minutes === 'number' ? etaRec.eta_minutes : null,
      tool_calls: toolCalls,
      provider: 'gemini',
    };
  }

  private async askWithOpenAI(orderId: string, question: string): Promise<SupportAskResult> {
    const apiKey = this.ctx.config.openaiApiKey!;
    const model = this.ctx.config.openaiModel;
    const toolCalls: ToolExecutionRecord[] = [];

    const messages: unknown[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `Order ID: ${orderId}\nCustomer question: ${question}` },
    ];

    const tools = SUPPORT_TOOL_DECLARATIONS.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));

    let finalAnswer = '';
    for (let turn = 0; turn < 5; turn++) {
      const resp = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          messages,
          tools,
        }),
      });
      if (!resp.ok) {
        throw new Error(`OpenAI HTTP ${resp.status}`);
      }

      const data = (await resp.json()) as {
        choices?: Array<{
          message?: {
            role: string;
            content?: string | null;
            tool_calls?: Array<{
              id: string;
              function: { name: string; arguments: string };
            }>;
          };
        }>;
      };

      const msg = data.choices?.[0]?.message;
      if (!msg) break;
      const calls = msg.tool_calls ?? [];

      if (calls.length === 0) {
        finalAnswer = (msg.content ?? '').trim();
        break;
      }

      messages.push(msg);
      for (const tc of calls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
        } catch {
          parsedArgs = {};
        }
        const args = { ...parsedArgs, order_id: orderId };
        const result = await runSupportTool(this.ctx, tc.function.name, args);
        toolCalls.push({ tool: tc.function.name, args, result });
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(result),
        });
      }
    }

    if (!finalAnswer) {
      return this.askDeterministic(orderId, question);
    }

    const statusRec =
      toolCalls.find((t) => t.tool === 'get_order_status')?.result ??
      (await runSupportTool(this.ctx, 'get_order_status', { order_id: orderId }));
    const delayRec =
      toolCalls.find((t) => t.tool === 'classify_delay_reason')?.result ??
      (await runSupportTool(this.ctx, 'classify_delay_reason', { order_id: orderId }));
    const etaRec =
      toolCalls.find((t) => t.tool === 'get_rider_and_eta')?.result ??
      (await runSupportTool(this.ctx, 'get_rider_and_eta', { order_id: orderId }));

    return {
      answer: finalAnswer,
      order_id: orderId,
      grounded_status: statusRec.found === false ? null : String(statusRec.status ?? ''),
      delay_reason: delayRec.delay_reason ? String(delayRec.delay_reason) : null,
      eta_minutes: typeof etaRec.eta_minutes === 'number' ? etaRec.eta_minutes : null,
      tool_calls: toolCalls,
      provider: 'openai',
    };
  }
}
