import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claimNextPendingTask,
  closeTaskQueue,
  createTask,
  getTaskById,
  initTaskQueue,
  markTaskCompleted,
  reprioritizeTask,
  requeueWorkingTasks,
} from "./tasks.js";

let testDir: string | null = null;

function setup() {
  testDir = mkdtempSync(join(tmpdir(), "openclaw-task-queue-test-"));
  initTaskQueue(join(testDir, "tasks.sqlite"));
}

afterEach(() => {
  closeTaskQueue();
  if (testDir) {
    rmSync(testDir, { recursive: true, force: true });
    testDir = null;
  }
});

describe("task queue", () => {
  it("creates and retrieves a task", () => {
    setup();

    const task = createTask({
      summary: "Review API latency",
      spec: "Collect p95 over 7 days",
      originChannel: "discord:123",
      tags: ["analysis"],
    });

    const found = getTaskById(task.id);
    expect(found?.summary).toBe("Review API latency");
    expect(found?.tags).toEqual(["analysis"]);
    expect(found?.status).toBe("pending");
  });

  it("claims highest priority first", () => {
    setup();

    createTask({
      summary: "Normal task",
      spec: "Do normal thing",
      priority: "normal",
      originChannel: "discord:123",
    });
    const urgent = createTask({
      summary: "Urgent task",
      spec: "Do urgent thing",
      priority: "urgent",
      originChannel: "discord:123",
    });

    const claimed = claimNextPendingTask("worker-1");
    expect(claimed?.id).toBe(urgent.id);
    expect(claimed?.status).toBe("working");
  });

  it("requeues working tasks on restart", () => {
    setup();

    createTask({
      summary: "Task",
      spec: "Spec",
      originChannel: "discord:123",
    });
    const claimed = claimNextPendingTask("worker-1");
    expect(claimed?.status).toBe("working");

    const changed = requeueWorkingTasks();
    expect(changed).toBe(1);

    const claimedAgain = claimNextPendingTask("worker-2");
    expect(claimedAgain?.id).toBe(claimed?.id);
    expect(claimedAgain?.status).toBe("working");
  });

  it("marks tasks completed", () => {
    setup();

    const task = createTask({
      summary: "Task",
      spec: "Spec",
      originChannel: "discord:123",
    });

    markTaskCompleted(task.id, "Done result");
    const found = getTaskById(task.id);
    expect(found?.status).toBe("completed");
    expect(found?.result).toBe("Done result");
  });

  it("reprioritizes tasks", () => {
    setup();

    const task = createTask({
      summary: "Task",
      spec: "Spec",
      originChannel: "discord:123",
    });

    const ok = reprioritizeTask(task.id, "high");
    expect(ok).toBe(true);
    expect(getTaskById(task.id)?.priority).toBe("high");
  });
});
