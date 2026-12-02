// The host version is diagnostic metadata, not an API allowlist.
export function compatibility(_version, lifecycleEnforced) {
  return { core: "NOT VERIFIED", lifecycle: lifecycleEnforced ? "API PRESENT" : "NOT VERIFIED",
    rpc: "NOT VERIFIED", lsp: "NOT VERIFIED", subagents: "NOT VERIFIED", evolution: "NOT VERIFIED" };
}

export function lifecycleContext(pi, ctx) {
  return typeof pi?.appendEntry === "function" && typeof ctx?.abort === "function" &&
    typeof ctx.sessionManager?.getSessionId === "function" && typeof ctx.sessionManager?.getBranch === "function";
}
