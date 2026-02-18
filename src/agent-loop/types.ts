export type AgentTaskStatus = "pending" | "planning" | "executing" | "completed" | "failed";
export type TaskStepType = "think" | "search" | "code" | "write" | "summarize";
export type TaskStepStatus = "pending" | "running" | "done" | "failed";

export interface AgentTask {
  id: string;
  channelId: string;
  messageId: string;
  userMessage: string;
  status: AgentTaskStatus;
  plan: TaskStep[];
  currentStep: number;
  results: StepResult[];
  createdAt: number;
  updatedAt: number;
}

export interface TaskStep {
  id: number;
  description: string;
  type: TaskStepType;
  status: TaskStepStatus;
  result?: string;
}

export interface StepResult {
  stepId: number;
  output: string;
  durationMs: number;
}

export interface AgentLoopConfig {
  maxSteps: number;
  maxDurationMs: number;
  reportEveryNSteps: number;
  model: string;
}

export interface AgentLoopReporter {
  onTaskStarted?(task: AgentTask): Promise<void> | void;
  onPlanning?(task: AgentTask): Promise<void> | void;
  onPlanReady?(task: AgentTask): Promise<void> | void;
  onStepStarted?(task: AgentTask, step: TaskStep): Promise<void> | void;
  onStepCompleted?(task: AgentTask, step: TaskStep, result: StepResult): Promise<void> | void;
  onStepFailed?(task: AgentTask, step: TaskStep, errorText: string): Promise<void> | void;
  onFinal?(task: AgentTask, finalText: string): Promise<void> | void;
  onFailed?(task: AgentTask, errorText: string): Promise<void> | void;
}

export type AnthropicContentBlock = Record<string, unknown>;

export type AnthropicMessage = {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
};

export type AnthropicToolDefinition = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};

export type AnthropicMessageCreateParams = {
  model: string;
  max_tokens: number;
  system?: string;
  messages: AnthropicMessage[];
  tools?: AnthropicToolDefinition[];
  tool_choice?: { type: "auto" | "any" | "none" } | { type: "tool"; name: string };
};

export type AnthropicMessageResponse = {
  content: AnthropicContentBlock[];
  stop_reason?: string | null;
  usage?: Record<string, unknown>;
};

export interface AnthropicClientLike {
  messages: {
    create(params: AnthropicMessageCreateParams): Promise<AnthropicMessageResponse>;
  };
}
