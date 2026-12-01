import { defineExtension, hook, ToolTask, type Extension } from "@earendil-works/pi-durable";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { agentShellEnv } from "../shell-env.js";
import { conversationFolder, writablePath } from "./folder.js";

/**
 * pi-durable's read, write, edit and bash. write and edit are held to the conversation's working folder by a
 * beforeTool gate; bash starts in that folder and every call is bounded by a timeout (the built-in has none).
 */
export function filesExtension(bashTimeouts: { readonly defaultSeconds: number; readonly maxSeconds: number }): Extension {
  // pi-durable's NodeExecutionEnv always merges process.env into a command's environment, so `shellEnv` cannot hide
  // anything; only inheritEnv: false with an explicit env keeps credentials out of what bash can print.
  const bash = createBashTool({
    prepare: (execution) => {
      execution.inheritEnv = false;
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(agentShellEnv())) if (v !== undefined) env[k] = v;
      execution.env = { ...env, ...execution.env };
    },
  });
  const boundedBash: typeof bash = {
    ...bash,
    description: `${bash.description} Commands run in the conversation's working folder and are stopped after ${bashTimeouts.defaultSeconds} s unless you pass a timeout (at most ${bashTimeouts.maxSeconds} s).`,
    execute: (args, api, context) => {
      const requested = typeof args.timeout === "number" && args.timeout > 0 ? args.timeout : bashTimeouts.defaultSeconds;
      return bash.execute({ ...args, timeout: Math.min(requested, bashTimeouts.maxSeconds) }, api, context);
    },
  };
  return defineExtension({
    name: "files",
    tools: [createReadTool(), createWriteTool(), createEditTool(), boundedBash],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          if (call.name !== "write" && call.name !== "edit") return undefined;
          const raw = (call.arguments as { path?: unknown }).path;
          if (typeof raw !== "string") return undefined; // the tool's own validation reports it
          try {
            writablePath(await conversationFolder(api, context), raw);
            return undefined;
          } catch (e) {
            return { block: (e as Error).message };
          }
        },
      }),
    ],
  });
}
