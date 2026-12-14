/**
 * Errors from the model API that retrying cannot fix: the key, workspace, billing or model is wrong.
 * The harness stops on these at once with a hint, instead of spending attempts and blaming the stage.
 */
const RULES: [RegExp, string][] = [
  [/anthropic-workspace-id|not scoped to a workspace/i, "This API key belongs to the organization, not a workspace. Either create a key inside a workspace (Claude Console > Workspaces > your workspace > API keys), or keep this key and add to .env: ANTHROPIC_CUSTOM_HEADERS=anthropic-workspace-id: wrkspc_... (your workspace ID)."],
  [/credit balance|billing|payment required|API Error: 402/i, "The API account has no credit. Add credits or billing in the Claude Console."],
  [/invalid x-api-key|invalid api key|authentication_error|API Error: 401/i, "ANTHROPIC_API_KEY was rejected. Check the key in .env (no quotes or spaces) or create a new one."],
  [/permission_error|API Error: 403|organization (has been )?disabled/i, "The key is not allowed to make this request. Check the key's workspace and the organization's status in the Claude Console."],
  [/not_found_error[^]*model|model[^]*not found|model_not_found|API Error: 404/i, "The configured model is not available to this key. Check models.default (and any stage model) in the config."],
];

/** A hint when the error is a model access problem, otherwise undefined. */
export function modelAccessError(error?: string): string | undefined {
  if (!error) return undefined;
  return RULES.find(([re]) => re.test(error))?.[1];
}

/** ANTHROPIC_CUSTOM_HEADERS ("Name: Value" per line), as Claude Code reads it. */
export function customHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (env.ANTHROPIC_CUSTOM_HEADERS ?? "").split(/\r?\n|\\n/)) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}
