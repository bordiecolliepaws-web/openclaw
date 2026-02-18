import { afterEach, describe, expect, it, vi } from "vitest";

const runEmbeddedPiAgentMock = vi.hoisted(() => vi.fn());

vi.mock("../agents/pi-embedded.js", () => ({
  runEmbeddedPiAgent: (...args: unknown[]) => runEmbeddedPiAgentMock(...args),
}));

import { buildTaskFormulatorPrompt, formulateQueuedTask } from "./formulate.js";

afterEach(() => {
  runEmbeddedPiAgentMock.mockReset();
});

describe("task formulate", () => {
  it("builds a strict json prompt", () => {
    const prompt = buildTaskFormulatorPrompt({
      message: "Investigate API timeouts",
      context: "Channel: discord:123",
    });
    expect(prompt).toContain('"summary"');
    expect(prompt).toContain('"spec"');
    expect(prompt).toContain("Investigate API timeouts");
  });

  it("parses valid formulation output", async () => {
    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [
        {
          text: JSON.stringify({
            summary: "Investigate API timeouts",
            spec: "Collect logs, identify root cause, and propose fix.",
            priority: "high",
            effort: "medium",
            tags: ["analysis", "backend"],
          }),
        },
      ],
    });

    const result = await formulateQueuedTask({
      // oxlint-disable-next-line typescript/no-explicit-any
      cfg: {} as any,
      agentId: "main",
      message: "Investigate API timeouts",
    });

    expect(result).toBeTruthy();
    expect(result?.priority).toBe("high");
    expect(result?.effort).toBe("medium");
    expect(result?.tags).toEqual(["analysis", "backend"]);
  });

  it("returns null for invalid output", async () => {
    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [{ text: "not json" }],
    });

    const result = await formulateQueuedTask({
      // oxlint-disable-next-line typescript/no-explicit-any
      cfg: {} as any,
      agentId: "main",
      message: "Investigate API timeouts",
    });

    expect(result).toBeNull();
  });
});
