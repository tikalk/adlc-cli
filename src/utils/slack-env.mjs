// 288: Slack variables the agent must never see. The runtime keeps its own
// copy; prompt injection via issue text must not reach a token.
export const SLACK_ENV_VARS = [
  "SLACK_BOT_TOKEN",
  "SLACK_TEAM_ID",
  "SLACK_CHANNEL_IDS",
  "SLACK_THREAD_TS",
  "SLACK_THREAD_CHANNEL",
];

// Strip in place, return the same object for chaining. Deletes on a plain
// object never throw, so no try/catch — fail-soft by construction.
export function stripSlackEnv(env) {
  for (const k of SLACK_ENV_VARS) delete env[k];
  return env;
}
