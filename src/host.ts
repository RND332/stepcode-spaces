import { withFileMutationQueue, type ExtensionCommandContext, type ExtensionContext } from "@step-harness/coding-agent";
import type { OperationId, PromptOptionsView } from "./types";

export interface SpacesHost {
  readonly cwd: string;
  isProjectTrusted(): boolean;
  canConfirmInteractively(): boolean;
  getBranch(fromId?: string): readonly unknown[];
  appendSpaceEntry(entry: import("./types").SpaceSessionEntry): void;
  queueApply(operationId: OperationId): void;
  reload(): Promise<void>;
  getPromptOptions(): PromptOptionsView | undefined;
  getSystemPrompt(): string | undefined;
  select(title: string, options: string[]): Promise<string | undefined>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
  editor(title: string, prefill?: string): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  notify(message: string, level: "info" | "warning" | "error"): void;
  withFileMutationQueue<T>(path: string, work: () => Promise<T>): Promise<T>;
}

export function createHost(pi: import("@step-harness/coding-agent").ExtensionAPI, ctx: ExtensionContext, command = false): SpacesHost {
  const commandCtx = ctx as ExtensionCommandContext;
  return {
    cwd: ctx.cwd,
    isProjectTrusted: () => ctx.isProjectTrusted(),
    canConfirmInteractively: () => ctx.hasUI,
    getBranch: fromId => ctx.sessionManager.getBranch(fromId),
    appendSpaceEntry: entry => pi.appendEntry("stepcode.spaces", entry),
    queueApply: operationId => pi.sendUserMessage(`/space-apply ${operationId}`, { deliverAs: "followUp", expandPromptTemplates: true }),
    reload: () => commandCtx.reload(),
    getPromptOptions: () => command ? commandCtx.getSystemPromptOptions() : undefined,
    getSystemPrompt: () => ctx.getSystemPrompt(),
    select: (title, options) => ctx.ui.select(title, options),
    input: (title, placeholder) => ctx.ui.input(title, placeholder),
    editor: (title, prefill) => ctx.ui.editor(title, prefill),
    confirm: (title, message) => ctx.ui.confirm(title, message),
    notify: (message, level) => ctx.ui.notify(message, level),
    withFileMutationQueue: (path, work) => withFileMutationQueue(path, work),
  };
}
