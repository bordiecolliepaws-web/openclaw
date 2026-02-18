import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyWithTriage } from "./triage.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("classifyWithTriage", () => {
  it("forces queue with queue: prefix", async () => {
    const result = await classifyWithTriage({
      message: "queue: refactor the payment pipeline",
      config: { enabled: true },
    });

    expect(result.classification).toBe("queue");
    expect(result.source).toBe("override");
    expect(result.message).toBe("refactor the payment pipeline");
  });

  it("forces immediate with now: prefix", async () => {
    const result = await classifyWithTriage({
      message: "now: quick summary please",
      config: { enabled: true },
    });

    expect(result.classification).toBe("immediate");
    expect(result.source).toBe("override");
    expect(result.message).toBe("quick summary please");
  });

  it("defaults to immediate when triage is disabled", async () => {
    const result = await classifyWithTriage({
      message: "hello there",
      config: { enabled: false },
    });

    expect(result.classification).toBe("immediate");
    expect(result.source).toBe("fallback");
  });

  it("uses ollama response when triage is enabled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ response: "QUEUE" }),
      })) as unknown,
    );

    const result = await classifyWithTriage({
      message: "implement feature with migration and tests",
      config: { enabled: true, timeoutMs: 500 },
    });

    expect(result.classification).toBe("queue");
    expect(result.source).toBe("model");
  });

  it("falls back to immediate when ollama errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connection refused");
      }) as unknown,
    );

    const result = await classifyWithTriage({
      message: "analyze this",
      config: { enabled: true, timeoutMs: 100 },
    });

    expect(result.classification).toBe("immediate");
    expect(result.source).toBe("fallback");
  });
});
