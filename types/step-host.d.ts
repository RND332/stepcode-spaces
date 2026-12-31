declare module "@step-harness/coding-agent" {
  export const CONFIG_DIR_NAME: string;
  export function withFileMutationQueue<T>(path: string, work: () => Promise<T>): Promise<T>;
  export interface ExtensionAPI {
    registerCommand(name: string, options: {
      description: string;
      getArgumentCompletions?: (prefix: string) => AutocompleteItem[] | null;
      handler: (args: string, ctx: ExtensionCommandContext) => void | Promise<void>;
    }): void;
    registerTool(tool: unknown): void;
    on(name: string, handler: (event: any, ctx: any) => any): void;
    appendEntry(customType: string, data: unknown): void;
    sendUserMessage(message: string, options: { deliverAs: "followUp"; expandPromptTemplates: true }): void;
  }
  export interface AutocompleteItem { value: string; label: string; description?: string }
  export interface ExtensionUIContext {
    notify(message: string, level?: "info" | "warning" | "error"): void;
    select(title: string, options: string[]): Promise<string | undefined>;
    input(title: string, placeholder?: string): Promise<string | undefined>;
    editor(title: string, prefill?: string): Promise<string | undefined>;
    confirm(title: string, message: string): Promise<boolean>;
  }
  export interface ExtensionContext {
    cwd: string;
    mode: "tui" | "rpc" | "json" | "print";
    hasUI: boolean;
    ui: ExtensionUIContext;
    sessionManager: { getBranch(fromId?: string): readonly unknown[] };
    isProjectTrusted(): boolean;
    getSystemPrompt(): string;
  }
  export interface ExtensionCommandContext extends ExtensionContext {
    reload(): Promise<void>;
    getSystemPromptOptions(): PromptOptionsView | undefined;
  }
  export interface HostSkillView {
    name: string; description: string; filePath?: string; baseDir?: string;
  }
  export interface PromptOptionsView { skills?: readonly HostSkillView[] }
}
