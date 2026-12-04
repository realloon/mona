import { formatLocalDateTime } from "../schedule/cron.ts";
import type { ScheduleJob } from "../schedule/store.ts";
import { parseObject, rejectUnknownProperties, requiredString } from "./args.ts";
import type { FunctionToolDefinition, ToolCall } from "./types.ts";

export const SCHEDULE_TOOL_NAME = "schedule";

export type ScheduleToolCreateParams =
  | { cron: string; delaySeconds?: undefined; prompt: string }
  | { delaySeconds: number; cron?: undefined; prompt: string };

export interface ScheduleToolContext {
  create(params: ScheduleToolCreateParams): Promise<{ job: ScheduleJob; nextRunAt: Date | null }>;
  list(): Promise<ScheduleJob[]>;
  delete(id: string): Promise<boolean>;
}

export const scheduleToolDefinition: FunctionToolDefinition = {
  type: "function",
  name: SCHEDULE_TOOL_NAME,
  description:
    "Manage scheduled tasks (create, list, delete) that proactively trigger Mona to message the user in QQ. Supports recurring 5-field cron tasks and one-shot countdown tasks.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["create", "list", "delete"],
        description: "Operation to perform.",
      },
      cron: {
        type: "string",
        description:
          "5-field local-time cron expression (minute hour day-of-month month day-of-week), e.g. '0 7 * * *' for 07:00 daily. Mutually exclusive with delaySeconds.",
      },
      delaySeconds: {
        type: "integer",
        minimum: 1,
        description:
          "Countdown delay in seconds for a one-shot task (auto-deleted after triggering), e.g. 600 for 10 minutes from now. Mutually exclusive with cron.",
      },
      prompt: {
        type: "string",
        description:
          "Instruction telling Mona what to do or say when the schedule triggers. Required for 'create'.",
      },
      id: {
        type: "string",
        description: "Schedule job ID to remove. Required for 'delete'.",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

export async function executeScheduleTool(
  call: ToolCall,
  context: ScheduleToolContext | undefined,
): Promise<string> {
  if (!context) {
    throw new Error("schedule is unavailable in this environment");
  }

  const root = parseObject(call.arguments, SCHEDULE_TOOL_NAME);
  rejectUnknownProperties(root, SCHEDULE_TOOL_NAME, [
    "action",
    "cron",
    "delaySeconds",
    "prompt",
    "id",
  ]);
  const action = requiredString(root, SCHEDULE_TOOL_NAME, "action");

  switch (action) {
    case "create": {
      const prompt = requiredString(root, SCHEDULE_TOOL_NAME, "prompt");
      const hasCron = "cron" in root && root.cron !== undefined;
      const hasDelay = "delaySeconds" in root && root.delaySeconds !== undefined;

      if (hasCron && hasDelay) {
        throw new Error("schedule create accepts either 'cron' or 'delaySeconds', not both");
      }
      if (!hasCron && !hasDelay) {
        throw new Error("schedule create requires either 'cron' or 'delaySeconds'");
      }

      if (hasCron) {
        const cron = requiredString(root, SCHEDULE_TOOL_NAME, "cron");
        const { job, nextRunAt } = await context.create({ cron, prompt });
        const nextText = nextRunAt ? formatLocalDateTime(nextRunAt) : "unknown";
        return `Created recurring schedule ${job.id} (${cron.trim()}), next run: ${nextText}`;
      }

      const rawDelay = root.delaySeconds;
      if (typeof rawDelay !== "number" || !Number.isInteger(rawDelay) || rawDelay < 1) {
        throw new Error("schedule field 'delaySeconds' must be a positive integer");
      }

      const { job, nextRunAt } = await context.create({ delaySeconds: rawDelay, prompt });
      const nextText = nextRunAt ? formatLocalDateTime(nextRunAt) : "unknown";
      return `Created one-shot schedule ${job.id}, runs at ${nextText} (auto-deleted after running)`;
    }

    case "list": {
      const jobs = await context.list();
      if (jobs.length === 0) {
        return "No active schedules.";
      }
      return jobs
        .map((job) =>
          job.kind === "cron"
            ? `${job.id} | cron ${job.cron} | ${job.prompt}`
            : `${job.id} | once ${formatLocalDateTime(new Date(job.runAt))} | ${job.prompt}`,
        )
        .join("\n");
    }

    case "delete": {
      const id = requiredString(root, SCHEDULE_TOOL_NAME, "id").trim();
      if (!id) {
        throw new Error("schedule field 'id' must not be empty");
      }
      const deleted = await context.delete(id);
      if (!deleted) {
        throw new Error(`schedule '${id}' not found`);
      }
      return `Deleted schedule ${id}`;
    }

    default:
      throw new Error(`schedule field 'action' must be 'create', 'list', or 'delete'`);
  }
}
