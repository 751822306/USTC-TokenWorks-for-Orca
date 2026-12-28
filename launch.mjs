import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load, mountStore, provider } from './bridge.mjs'

export function patches(args) {
  if (args[0] !== '--profile' || args[1] !== 'acp') throw Error('USTC_PROFILE')
  const files = []
  for (let i = 2; i < args.length; i += 2) {
    if (args[i] !== '--patch' || !args[i + 1] || args[i + 1].startsWith('-')) {
      throw Error('USTC_ARGUMENTS')
    }
    // Orca can also export accounts from DSH Desktop. Only the campus
    // deployment should register model providers in this profile.
    const path = resolve(args[i + 1])
    if (basename(path).toLowerCase() !== 'desktop-providers.patch.json') files.push(path)
  }
  return files
}

export function permissionMode(probe, inherited) {
  return probe || inherited === 'read-only' ? 'read-only' : 'workspace-write'
}

function overlay(state, probe) {
  const disabled = [
    'llm-pi-ai', 'llm-deepseek', 'llm-deepseek-account', 'agent-default-model',
    'session-title-llm', 'llm-retry', 'session-query-sqlite', 'otel', 'session-telemetry-otel'
  ]
  if (probe) disabled.push(
    'agent-instructions', 'skill-filesystem', 'upstream-skills', 'working-directory-context',
    'mcp-resources', 'tool-skill', 'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork',
    'tool-agent-team', 'tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search', 'tool-web', 'tool-jobs',
    'tool-todo', 'tool-goal', 'tool-workflow'
  )
  const rows = disabled.map(id => ({ id, disabled: true }))
  if (!probe) rows.push({ id: 'session-persistence-jsonl', config: { root: join(state, 'sessions') } })
  rows.push({
    insert: [
      { id: 'ustc-desktop', name: '@ustc/tokenworks-desktop', config: { allowPluginAuthoring: false } },
      { id: 'ustc-services', name: '@eduwork/dsh-desktop-pet/desktop-services' },
      { id: 'ustc-ready', name: join(import.meta.dirname, 'bridge.mjs') }
    ]
  })
  // Gate startup, not the acp row. Orca can add its own permission dependency
  // to acp without overwriting this barrier. The expression is constant.
  rows.push({ id: 'acp-app-startup', inject: ['ustcReady'] })
  return rows.map(row => '- ' + JSON.stringify(row)).join('\n') + `
- id: acp
  config:
    provider: ${provider}
    model: !!js "ctx.get('ustcReady').model"
`
}

async function main(args) {
  if (args.length === 1 && ['--version', '-V'].includes(args[0])) {
    const { getDshRuntimeVersion } = await load('@deepseek-ai/dsh-app-boot')
    process.stdout.write(getDshRuntimeVersion() + '\n')
    return
  }
  // Stdout is reserved for ACP. Do not send plugin diagnostics to the client.
  console.log = console.info = console.error
  if (args.length === 1 && args[0] === '--check-store') {
    if (!process.permission || process.permission.has('fs.write')) throw Error('USTC_PERMISSION')
    const { Context } = await load('@deepseek-ai/cordis')
    const ctx = new Context()
    try { await mountStore(ctx) } finally { await ctx.fiber.dispose() }
    return
  }

  const extra = patches(args)
  const state = process.env.USTC_ORCA_STATE
  if (!state || !isAbsolute(state)) throw Error('USTC_STATE')
  const probe = process.env.USTC_ORCA_PROBE === '1'
  // Every launch gets a clean profile and a fresh signed deployment. Nothing
  // from a user's global profiles or custom ACP patches is imported here.
  const run = mkdtempSync(join(state, 'runtime-'))
  process.once('exit', () => {
    if (dirname(run) === state && basename(run).startsWith('runtime-')) {
      try { rmSync(run, { recursive: true, force: true }) } catch { /* Windows file lock */ }
    }
  })
  process.env.DSH_HOME = run
  process.env.DSH_PERMISSION_MODE = permissionMode(probe, process.env.DSH_PERMISSION_MODE)
  const check = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=*', fileURLToPath(import.meta.url), '--check-store'
  ], { stdio: 'ignore', timeout: 12000, windowsHide: true })
  if (check.status !== 0) throw Error('USTC_STORE')

  const file = join(run, 'overlay.yml')
  writeFileSync(file, overlay(state, probe), { flag: 'wx' })
  const { runProfile } = await load('@deepseek-ai/dsh/profile-boot')
  const { createLaunchEnvironmentSnapshot } = await load('@deepseek-ai/dsh-launch-environment')
  const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }])
  await runProfile({ environment, profile: 'acp', args: [], patchFiles: [file, ...extra] })
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    const code = /^USTC_[A-Z_]+$/.test(error.message) ? error.message : 'USTC_STARTUP'
    console.error(code + ' — check TokenWorks version, login, campus access and model availability.')
    process.exit(1)
  }
}
