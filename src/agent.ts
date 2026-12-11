/**
 * Standby on Keiki. `bun run sync` pushes this definition (prompt, tools, the
 * daily loop and the Monid key as a Keiki secret) to the platform, which then
 * hosts and runs the agent. Nothing here stays running on your machine.
 */

import { create } from '@onkeiki/agents'
import { DAILY_DEAL_CHECK, SYSTEM_PROMPT } from './prompt.js'
import { tools } from './tools.js'

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) {
    console.error(`${name} is not set. Copy .env.example to .env and fill it in.`)
    process.exit(1)
  }
  return value
}

const kit = create({
  apiKey: requireEnv('KEIKI_API_KEY'),
  name: 'Standby',
  // Stored encrypted on Keiki; tools read it with ctx.secrets.get().
  secrets: { MONID_API_KEY: requireEnv('MONID_API_KEY') },
  agent: {
    // A fixed model id turns off Maru, Keiki's per-turn router. Set this to
    // 'keiki:maru' to let Keiki choose the model again.
    model: 'anthropic/claude-sonnet-5.5',
    maxSteps: 10,
    historyLimit: 40,
    systemPrompt: () => SYSTEM_PROMPT,
    tools,
    loops: { enabled: true, presets: [DAILY_DEAL_CHECK] },
  },
})

await kit.sync()
