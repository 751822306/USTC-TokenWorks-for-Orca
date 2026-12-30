// Cordis plugin loaded only by the private ACP profile. All package imports
// resolve against the verified DSH copy, never a mutable resources/app.
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { releaseFor } from './runtime.mjs'

const state = process.env.USTC_ORCA_STATE
const app = state && isAbsolute(state)
  ? join(state, releaseFor(process.env.USTC_ORCA_BUILD).runtimeDir, 'dsh') : undefined
export const load = spec => {
  if (!app) throw Error('USTC_STATE')
  return import(pathToFileURL(createRequire(join(app, 'package.json')).resolve(spec)))
}
export const provider = 'ustc-llm'
export const name = 'ustc-ready'
export const inject = ['llm', 'tools', 'desktopServices', 'tokenworksConfiguration']

// Retain the publisher's order within each family. No pinned model or fallback
// to a personal provider. A listed route must also exist in the live adapter.
export function chooseModel(snapshot, catalog) {
  if (snapshot?.provider !== provider || snapshot.ready !== true) throw Error('USTC_DIRECTORY')
  const ids = new Set(catalog.filter(r => r.provider === provider).map(r => r.id))
  const options = snapshot.models.map(r => r.id).filter(id => typeof id === 'string' && id && ids.has(id))
  const choice = options.find(id => /^deepseek.*flash/i.test(id))
    ?? options.find(id => /^deepseek/i.test(id)) ?? options[0]
  if (!choice) throw Error('USTC_NO_MODEL')
  return choice
}

export function settings(bundle) {
  const rows = bundle.flatMap(layer => layer.insert ?? [])
  function config(spec) {
    const matches = rows.filter(row => row.name === spec)
    if (matches.length !== 1 || matches[0].disabled) throw Error('USTC_BUNDLE')
    return matches[0].config
  }
  const oidc = config('@eduwork/dsh-oidc')
  const school = config('@ustc/tokenworks-bootstrap')
  const endpoint = new URL(school.bootstrapUrl)
  if (oidc.backend !== 'desktop' || school.enabled !== true || school.routeId !== provider ||
      school.allowInsecureDevelopment || !school.profileId || endpoint.protocol !== 'https:' ||
      !endpoint.hostname.endsWith('.ustc.edu.cn') || endpoint.username || endpoint.password) {
    throw Error('USTC_POLICY')
  }
  return { oidc, school }
}

// The provider owns the file format. Never parse its store or call a method
// that returns credentials here. Run once with writes denied before mounting.
export async function mountStore(scope) {
  const { default: Store } = await load('@deepseek-ai/dsh-credentials-local')
  await scope.plugin(Store, {
    dshHome: join(process.env.APPDATA, 'tokenworks-desktop-harness'),
    watch: false
  })
  const service = scope.get('credentials')
  if (!service) throw Error('USTC_STORE')
  return service
}

// The two pinned OIDC backends call refresh() before posting a renewal, both
// for early expiry and after a 401. Refusing a later store write alone could
// leave the official desktop with a rotated session it never received.
export function readOnlyLogin(store, school) {
  let failure
  const deny = code => () => {
    failure ??= Object.assign(Error(code), { code })
    throw failure
  }
  return {
    credentials: {
      resolve: store.resolve.bind(store),
      set: deny('USTC_LOGIN_SAVE'),
      unset: deny('USTC_LOGIN_CLEAR')
    },
    directoryAccess(accounts) {
      const backend = accounts?.backend
      if (typeof accounts?.authorizedFetch !== 'function' || typeof backend?.refresh !== 'function') {
        throw Error('USTC_OIDC')
      }
      // Only this launch's isolated instance. Keep the official authorization
      // checks and never change the plugin prototype or the desktop process.
      Object.defineProperty(backend, 'refresh', { value: deny('USTC_LOGIN_REFRESH') })
      return {
        authorizedFetch(profile, endpoint, init) {
          if (failure) throw failure
          if (profile !== school.profileId || endpoint !== school.bootstrapUrl ||
              (init?.method ?? 'GET') !== 'GET' || init?.body != null) throw Error('USTC_ROUTE')
          return accounts.authorizedFetch(profile, endpoint, init)
        }
      }
    },
    // The bootstrapper absorbs errors and can schedule a retry. Only trust
    // refusals observed here, never error strings supplied by a remote host.
    check() {
      if (failure) throw failure
    }
  }
}

// DSH can add context after prompt assembly, including messages with role
// "user". Check the source and blocks on the final request, not just the role.
function textOnly(request) {
  const { messages, system, tools, toolHistory, model } = request
  const empty = list => Array.isArray(list) && list.length === 0
  if (request.provider !== provider || typeof model !== 'string' || !model) return false
  if (system !== undefined && system !== '') return false
  if (tools !== undefined && !empty(tools)) return false
  if (toolHistory !== undefined && (!empty(toolHistory?.tools) || !empty(toolHistory?.updates))) return false
  if (!Array.isArray(messages) || messages.at(-1)?.role !== 'user') return false
  return messages.every(message => {
    const { role, source, content } = message ?? {}
    const user = role === 'user' && source?.kind === 'user'
    const reply = role === 'assistant' && source?.kind === 'model' &&
      source.provider === provider && source.model === model
    return (user || reply) && Array.isArray(content) && content.length > 0 &&
      content.every(block => typeof block?.text === 'string' &&
        (block.type === 'text' || (reply && block.type === 'reasoning')))
  })
}

export function isolateText(ctx) {
  ctx.tools.guard(() => 'Tools disabled for text checks.')
  // A guard prevents execution but does not remove the tool schemas.
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.tools.restrict({ allow: [] })
  })
  // The stock ACP profile contributes instructions and runtime context even
  // when the workspace is empty. Text checks need only the user's messages.
  ctx.on('system-prompt/assemble', assembly => ({
    ...assembly, sections: [], contexts: []
  }))
  ctx.on('llm/stream', (request, next) => {
    if (!textOnly(request)) throw Error('USTC_PROBE')
    return next()
  })
}

export async function apply(ctx) {
  if (process.env.USTC_ORCA_PROBE === '1') isolateText(ctx)
  const patch = join(app, 'node_modules/@ustc/tokenworks-desktop/cordis.patch.yml')
  const { oidc, school } = settings(JSON.parse(await readFile(patch, 'utf8')))

  // Keep the desktop store separate from the ACP profile. The official OIDC
  // plugin receives only its resolution capability, never a write interface.
  const store = await mountStore(ctx.isolate('credentials'))
  const guard = readOnlyLogin(store, school)
  const login = ctx.isolate('credentials').isolate('oidcAccounts')
  await login.plugin(scope => {
    scope.provide('credentials', guard.credentials)
  })
  await login.plugin((await load('@eduwork/dsh-oidc')).default, oidc)
  const access = guard.directoryAccess(login.get('oidcAccounts'))

  // Do not grant the directory plugin account management or logout on a 401.
  const campus = login.isolate('oidcAccounts')
  await campus.plugin(scope => {
    scope.provide('oidcAccounts', access)
  })
  await campus.plugin(await load('@ustc/tokenworks-bootstrap'), {
    ...school, reportUrl: '', usageUrl: '', quotaResetUrl: '', failureUrl: ''
  })
  const directory = campus.get('tokenworksBootstrap')
  if (!directory) throw Error('USTC_BOOTSTRAP')
  await directory.refresher.refresh()
  guard.check()
  const model = chooseModel(directory.snapshot(), await ctx.llm.listModels(provider))
  await ctx.llm.resolveCallConfig({ provider, model })
  ctx.provide('ustcReady', { model })
}
