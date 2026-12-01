/**
 * The environment of the agent's bash: the process's, without keys, tokens, secrets and passwords. Whatever a command
 * prints goes to the LLM provider and into the trace files, so credentials must not be readable there.
 */
export function agentShellEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (/(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i.test(k)) continue;
    if (/^(AWS_|AZURE_|LITELLM_|GOOGLE_CLOUD_|OPENAI_|ANTHROPIC_)/.test(k)) continue;
    env[k] = v;
  }
  return env;
}
