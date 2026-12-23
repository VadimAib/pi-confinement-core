// Guard extension for pi-confinement-core.
// Blocks write/edit on protected paths: src/, package.json, LICENSE.
// Edit under .dev/ instead.
//
// The ExtensionAPI and isToolCallEventType types are defined here locally because
// @earendil-works/pi-coding-agent is the Pi Coding Agent SDK, installed in Pi itself,
// not as a dependency of this package. The shapes match the SDK API.

type ExtensionAPI = {
  on: (event: string, handler: (event: any) => void) => void;
};

type ToolCallEvent<T extends string> = {
  type: "tool_call";
  input: { tool: T; path: string };
} & { block?: boolean; reason?: string };

function isToolCallEventType<T extends "write" | "edit">(
  type: T,
  event: any
): event is ToolCallEvent<T> {
  return event && event.type === "tool_call" && event.input?.tool === type;
}

const PROTECTED = ["src/", "package.json", "LICENSE"];

function isProtected(path: string): boolean {
  return PROTECTED.some((p) => path === p || path.startsWith(p + "/"));
}

export default function guard(api: ExtensionAPI): void {
  api.on("tool_call", (event) => {
    if (!isToolCallEventType("write", event) && !isToolCallEventType("edit", event)) {
      return;
    }
    const path = event.input.path as string;
    if (isProtected(path)) {
      event.block = true;
      event.reason = `"${path}" is protected — edit under .dev/ instead`;
    }
  });
}
