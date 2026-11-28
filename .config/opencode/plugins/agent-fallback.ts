import { Plugin } from "@opencode/plugin";

type ModelRef = `${string}/${string}`;

const CHAINS: Record<string, readonly ModelRef[]> = {
  orchestrator: [
    "openai/gpt-6.2-sol",
    "opencode/longcat-2.5-free",
    "vibe/zai-glm-5-3",
    "river-ai/deepseek-ai/DeepSeek-V4.1-Flash-1017",
    "mistral/deepseek-v4-1-flash-1017",
    "opencode/deepseek-v4.1-flash-free",
    "openrouter/deepseek/deepseek-v4.1-flash",
  ],

  quick: [
    "river-ai/deepseek-ai/DeepSeek-V4.1-Flash-1017",
    "mistral/deepseek-v4-1-flash-1017",
    "opencode/deepseek-v4.1-flash-free",
    "openrouter/deepseek/deepseek-v4.1-flash",
  ],

  explore: [
    "agy/gemini-3.8-flash",
    "vibe/zai-glm-5-3-flash",
    "river-ai/deepseek-ai/DeepSeek-V4.1-Flash-1017",
    "openrouter/z-ai/glm-5.3-flash",
    "openrouter/deepseek/deepseek-v4.1-flash",
  ],

  implement: [
    "river-ai/deepseek-ai/DeepSeek-V4.1-Flash-1017",
    "mistral/deepseek-v4-1-flash-1017",
    "opencode/deepseek-v4.1-flash-free",
    "openrouter/deepseek/deepseek-v4.1-flash",
  ],

  "implement-hard": [
    // "vibe/mistral-large-4-0",
    "openai/gpt-6.2-sol",
    "openrouter/baidu/ernie-5.5-flash-preview:free",
    "river-ai/deepseek-ai/DeepSeek-V4.1-Flash-1017",
    "opencode/deepseek-v4.1-flash-free",
    "openrouter/deepseek/deepseek-v4.1-flash",
  ],

  review: [
    "openai/gpt-6.2-sol",
    "opencode/glm-5.3-flash-free",
    "river-ai/deepseek-ai/DeepSeek-V4.1-Flash-1017",
    "opencode/deepseek-v4.1-flash-free",
    "openrouter/z-ai/glm-5.3-flash",
    "openrouter/deepseek/deepseek-v4.1-flash",
  ],
};

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);

/** Claude subscription limit: "You've hit your 5-hour limit." */
const FIVE_HOUR_LIMIT = /(?:5|five)[\s-]?hour[\s-]?limit/i;

const RETRYABLE_TEXT = new RegExp(
  [
    "rate.?limit",
    "usage.?limit",
    "usage.?exceeded",
    "quota",
    "too many requests",
    "high concurrency",
    "overload",
    "service unavailable",
    "temporarily unavailable",
    "capacity",
    "timeout",
    "timed out",
    "try again later",
    FIVE_HOUR_LIMIT.source,
  ].join("|"),
  "i",
);

/** How long to wait for the session to leave the failed run before giving up. */
const IDLE_TIMEOUT = 60_000;

/** Errors that are not tied to a session turn (e.g. title generation) must not replay the prompt. */
const SETTLE_DELAY = 150;

interface StructuredError {
  type?: string;
  message?: string;
  status?: number;
}

function modelRef(providerID: string, modelID: string): ModelRef {
  return `${providerID}/${modelID}`;
}

function parseModel(model: ModelRef) {
  const slash = model.indexOf("/");

  return {
    providerID: model.slice(0, slash),
    id: model.slice(slash + 1),
  };
}

function isRetryable(error: StructuredError | undefined): boolean {
  if (!error) return false;

  if (typeof error.status === "number" && RETRYABLE_STATUS.has(error.status)) {
    return true;
  }

  return RETRYABLE_TEXT.test(`${error.type ?? ""} ${error.message ?? ""}`);
}

function getCooldown(error: StructuredError | undefined): number {
  const text = `${error?.type ?? ""} ${error?.message ?? ""}`;

  // The rolling 5-hour window can take the full window to reset.
  if (FIVE_HOUR_LIMIT.test(text)) {
    return 5 * 60 * 60_000;
  }

  // Usage/quota limits usually take much longer to recover.
  if (/usage.?limit|usage.?exceeded|quota/i.test(text)) {
    return 30 * 60_000;
  }

  if (error?.status === 429 || /rate.?limit/i.test(text)) {
    return 5 * 60_000;
  }

  // timeout / 5xx
  return 30_000;
}

export default Plugin.define({
  id: "agent-fallback",
  async setup(ctx) {
    // model -> timestamp when it can be tried again.
    const cooldown = new Map<ModelRef, number>();

    // Prevents two failures from triggering a fallback for the same session.
    const handling = new Set<string>();

    // OpenCode may report the same failure more than once (retry hook + events).
    const recentlyHandled = new Map<string, number>();

    const log = async (
      level: "debug" | "info" | "warn" | "error",
      message: string,
      extra?: Record<string, unknown>,
    ) => {
      console[level === "debug" ? "log" : level](`[agent-fallback] ${message}`, extra ?? "");
    };

    const available = (model: ModelRef) => {
      const until = cooldown.get(model);

      if (!until) return true;

      if (Date.now() >= until) {
        cooldown.delete(model);
        return true;
      }

      return false;
    };

    const findNextModel = (agent: string, current: ModelRef): ModelRef | undefined => {
      const chain = CHAINS[agent];

      if (!chain) return;

      const currentIndex = chain.indexOf(current);

      // If the current model is not in the chain, start from the beginning.
      const start = currentIndex === -1 ? 0 : currentIndex + 1;

      for (let i = start; i < chain.length; i++) {
        const candidate = chain[i];

        if (available(candidate)) {
          return candidate;
        }
      }
    };

    const settle = async (sessionID: string) => {
      await Promise.race([
        ctx.session.wait({ sessionID }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("session did not become idle")), IDLE_TIMEOUT),
        ),
      ]);

      // Give the session time to transition from busy/retry to idle.
      await new Promise((resolve) => setTimeout(resolve, SETTLE_DELAY));
    };

    const fallback = async (input: {
      sessionID: string;
      agent: string;
      from: ModelRef;
      to: ModelRef;
      error: StructuredError | undefined;
    }) => {
      const { sessionID, agent, from, to, error } = input;

      if (handling.has(sessionID)) return;

      const dedupeKey = `${sessionID}:${from}`;
      const previous = recentlyHandled.get(dedupeKey);

      if (previous && Date.now() - previous < 5000) return;

      handling.add(sessionID);
      recentlyHandled.set(dedupeKey, Date.now());

      // Cool down before anything awaits, so a concurrent failure skips this model too.
      cooldown.set(from, Date.now() + getCooldown(error));

      try {
        await settle(sessionID);

        const messages = await ctx.session.context({ sessionID });

        const lastUser = [...messages].reverse().find((message: any) => message.type === "user");
        const userText = (lastUser as any)?.text as string | undefined;

        if (!userText) {
          await log("warn", "Cannot replay fallback: user message has no text", { sessionID });

          return;
        }

        if (((lastUser as any).files ?? []).length > 0) {
          await log("warn", "Fallback replay drops file attachments", { sessionID });
        }

        await log("warn", "Switching fallback model", {
          sessionID,
          agent,
          from,
          to,
        });

        await ctx.session.switchModel({ sessionID, model: parseModel(to) });

        console.warn(`[agent-fallback] ${agent}: ${from} → ${to}`);

        /*
         * The failed assistant turn stays in history: the V2 plugin context has
         * no revert API, so the original user turn is replayed on the new model.
         */
        await ctx.session.prompt({
          sessionID,
          text: userText,
        });
      } catch (failure) {
        await log("error", "Fallback failed", {
          sessionID,
          error: failure instanceof Error ? failure.message : String(failure),
        });

        console.error(
          `[agent-fallback] Fallback failed: ${failure instanceof Error ? failure.message : String(failure)}`,
        );
      } finally {
        handling.delete(sessionID);
      }
    };

    /*
     * The retry hook is the only place where V2 reports a classified provider
     * failure together with the agent and model that produced it. Vetoing the
     * retry keeps OpenCode from hammering the exhausted model while the fallback
     * replays the turn on the next one.
     */
    const registration = await ctx.session.hook("retry", (event) => {
      const error = event.error as StructuredError | undefined;

      if (!isRetryable(error)) return;

      const from = modelRef(event.model.providerID, event.model.id);

      if (!CHAINS[event.agent]) {
        void log("debug", "No fallback chain for agent", {
          sessionID: event.sessionID,
          agent: event.agent,
          model: from,
        });

        return;
      }

      const to = findNextModel(event.agent, from);

      // Chain exhausted: keep OpenCode's own retry policy.
      if (!to) {
        void log("error", "Fallback chain exhausted", {
          sessionID: event.sessionID,
          agent: event.agent,
          model: from,
        });

        return;
      }

      event.decision = { retry: false };

      // Deferred: the hook must return before the session can go idle.
      void fallback({
        sessionID: event.sessionID,
        agent: event.agent,
        from,
        to,
        error,
      });
    });

    return async () => {
      await registration.dispose();
    };
  },
});
