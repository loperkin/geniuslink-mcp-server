// Existing production OAuth tokens have mcp:read only.
export function productionWriteGranted(ctx, env) {
  return Array.isArray(ctx.auth?.scope) && String(ctx.props?.githubLogin || "").toLowerCase() === "loperkin" &&
    ctx.auth?.scope?.includes("mcp:read") === true && ctx.auth?.scope?.includes("mcp:write") === true &&
    env.GENIUSLINK_PRODUCTION_WRITE_ENABLED === "true";
}
