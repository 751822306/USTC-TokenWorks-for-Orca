import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { chooseModel, isolateText, provider, readOnlyLogin, settings } from './bridge.mjs'
import { patches, permissionMode } from './launch.mjs'
import { chatInput, closeChild, receiveUpdate, runSession, schoolOptions, startupDiagnostic, textEnvironment, withDeadline } from './check.mjs'
import { archiveIndex, releaseFor, verifyRuntime } from './runtime.mjs'

const snapshot = { provider, ready: true, models: [{ id: 'a' }, { id: 'deepseek-flash-example' }] }
const catalog = snapshot.models.map(({ id }) => ({ id, provider }))

test('only routes present on both sides, preferring Flash regardless of version', () => {
  assert.equal(chooseModel(snapshot, catalog), 'deepseek-flash-example')
  assert.equal(chooseModel(snapshot, [catalog[0]]), 'a')
  assert.throws(() => chooseModel(snapshot, [{ id: 'a', provider: 'other' }]))
})

test('fail closed on an empty, foreign or unready directory', () => {
  for (const change of [{ ready: false }, { provider: 'other' }, { models: [] }]) {
    assert.throws(() => chooseModel({ ...snapshot, ...change }, catalog))
  }
})

const school = {
  enabled: true, routeId: provider, profileId: 'example',
  bootstrapUrl: 'https://example.ustc.edu.cn/'
}
const bundle = [{ insert: [
  { name: '@eduwork/dsh-oidc', config: { backend: 'desktop' } },
  { name: '@ustc/tokenworks-bootstrap', config: school }
] }]

test('reject duplicate plugins, non-campus origins and insecure deployment flags', () => {
  assert.equal(settings(bundle).school, school)
  assert.throws(() => settings([...bundle, ...bundle]))
  for (const change of [
    { bootstrapUrl: 'https://example.invalid/' }, { bootstrapUrl: 'http://example.ustc.edu.cn/' },
    { enabled: false }, { allowInsecureDevelopment: true }, { routeId: 'other' }
  ]) {
    const copy = structuredClone(bundle)
    Object.assign(copy[0].insert[1].config, change)
    assert.throws(() => settings(copy))
  }
})

test('refuse session replacement and removal without reaching the desktop store', () => {
  const store = { resolve() { return this === store }, set: assert.fail, unset: assert.fail }
  for (const [method, code] of [['set', 'USTC_LOGIN_SAVE'], ['unset', 'USTC_LOGIN_CLEAR']]) {
    const guard = readOnlyLogin(store, school)
    assert.equal(guard.credentials.resolve(), true)
    assert.throws(() => guard.credentials[method]('example', 'synthetic'), { code, message: code })
    assert.throws(guard.check, { code })
  }
})

test('only the matching bootstrap GET reaches the official account plugin', () => {
  let called = 0
  const guard = readOnlyLogin({ resolve: assert.fail }, school)
  const access = guard.directoryAccess({ backend: { refresh: assert.fail }, authorizedFetch: () => called++ })
  const { profileId, bootstrapUrl } = school
  access.authorizedFetch(profileId, bootstrapUrl)
  assert.throws(() => access.authorizedFetch('other', bootstrapUrl))
  assert.throws(() => access.authorizedFetch(profileId, bootstrapUrl + 'other'))
  assert.throws(() => access.authorizedFetch(profileId, bootstrapUrl, { method: 'POST' }))
  assert.throws(() => access.authorizedFetch(profileId, bootstrapUrl, { body: 'data' }))
  assert.equal(called, 1)
  assert.equal(access.logout, undefined)
  guard.check()
})

test('refuse an unknown OIDC backend before granting directory access', () => {
  const guard = readOnlyLogin({ resolve: assert.fail }, school)
  for (const accounts of [null, {}, { authorizedFetch: assert.fail }, { backend: {}, authorizedFetch: assert.fail }]) {
    assert.throws(() => guard.directoryAccess(accounts), /USTC_OIDC/)
  }
})

// Synthetic backend mirrors the renewal points of the pinned OIDC clients.
// No desktop store, issued tokens or network calls are needed.
function loginScenario(early, status) {
  const calls = []
  class Backend {
    refresh() { calls.push('POST') }
    async authorizedFetch() {
      if (early) await this.refresh()
      calls.push('GET')
      if (status === 401) await this.refresh()
      return status
    }
  }
  const backend = new Backend()
  const guard = readOnlyLogin({ resolve: assert.fail }, school)
  const access = guard.directoryAccess({ backend, authorizedFetch: backend.authorizedFetch.bind(backend) })
  const get = () => access.authorizedFetch(school.profileId, school.bootstrapUrl)
  return { get, calls, guard, other: new Backend() }
}

test('valid login keeps the authorized GET and preserves other OIDC instances', async () => {
  const { get, calls, guard, other } = loginScenario(false, 200)
  assert.equal(await get(), 200)
  assert.deepEqual(calls, ['GET'])
  guard.check()
  other.refresh()
  assert.deepEqual(calls, ['GET', 'POST'])
})

for (const [reason, early, status, expected] of [
  ['early renewal', true, 200, []], ['401 recovery', false, 401, ['GET']]
]) {
  test('block ' + reason + ' before POST and prevent retries after a refusal', async () => {
    const { get, calls, guard } = loginScenario(early, status)
    await assert.rejects(get(), { code: 'USTC_LOGIN_REFRESH' })
    assert.throws(guard.check, /USTC_LOGIN_REFRESH/)
    assert.throws(get, /USTC_LOGIN_REFRESH/)
    assert.deepEqual(calls, expected)
  })
}

test('report a split login denial even alongside secondary startup errors', () => {
  for (const code of ['USTC_LOGIN_CLEAR', 'USTC_LOGIN_REFRESH', 'USTC_LOGIN_SAVE']) {
    for (let i = 0; i <= code.length; i++) {
      const log = startupDiagnostic()
      log.write('USTC_DIRECTORY ' + code.slice(0, i))
      log.write(code.slice(i) + ' USTC_STARTUP')
      assert.equal(log.result(), code)
    }
  }
})

test('discard unknown stderr codes and never return raw diagnostic text', () => {
  const log = startupDiagnostic()
  log.write('synthetic USTC_UNKNOWN USTC_LOGIN_SAV')
  log.write('E_EXTRA')
  log.write('USTC_LOGIN_REFRESH ')
  assert.equal(log.result(), '')
  log.write(' USTC_STORE')
  assert.equal(log.result(), 'USTC_STORE')
})

test('preserve ordered Orca patches and reject non-ACP invocations', () => {
  const args = ['--profile', 'acp']
  assert.deepEqual(patches([...args, '--patch', 'one file', '--patch', 'two']),
    [resolve('one file'), resolve('two')])
  for (const argv of [[], ['--profile', 'web'], [...args, '--patch'], [...args, '--other']]) {
    assert.throws(() => patches(argv))
  }
})

test('keep probes and inherited read-only sessions read-only', () => {
  assert.equal(permissionMode(false, 'read-only'), 'read-only')
  assert.equal(permissionMode(false, undefined), 'workspace-write')
  assert.equal(permissionMode(true, 'workspace-write'), 'read-only')
  assert.equal(permissionMode(true, undefined), 'read-only')
})

test('exclude desktop providers without dropping Orca instructions or persistence', () => {
  const files = ['session-persistence.patch.json', join('dir', 'Desktop-Providers.patch.json'), 'orca-instructions.patch.json']
  assert.deepEqual(patches(['--profile', 'acp', ...files.flatMap(file => ['--patch', file])]),
    [resolve(files[0]), resolve(files[2])])
})

test('require a real ACP model selection and preserve the wire value', () => {
  const value = JSON.stringify([provider, 'a'])
  const model = { id: 'model', currentValue: value, options: [{ options: [{ value }] }] }
  assert.equal(schoolOptions([model]).choices[0].value, value)
  assert.throws(() => schoolOptions([{ ...model, currentValue: 'missing' }]))
  assert.throws(() => schoolOptions([{ ...model, options: [{ value: '["other","a"]' }] }]))
  assert.throws(() => schoolOptions([]))
})

test('drop a retired default and preserve directory order across a model refresh', () => {
  const next = ['deepseek-b', 'deepseek-a'].map(id => ({ provider, id }))
  assert.equal(chooseModel({ ...snapshot, models: next }, [...catalog, ...next.toReversed()]), 'deepseek-b')
  assert.throws(() => chooseModel(snapshot, next), /USTC_NO_MODEL/)
})

test('keep the original cache and select a separate signed release for rc.5', () => {
  const old = releaseFor('0.3.3.1106')
  const current = releaseFor('0.3.4.1210')
  assert.equal(old.runtimeDir, 'dsh-cdf8ccbca17ad2c8')
  assert.equal(old.dsh, '0.3.0-rc.3')
  assert.equal(current.runtimeDir, 'dsh-b9fe26e1a74ded2c')
  assert.equal(current.dsh, '0.3.0-rc.5')
  assert.notEqual(current.digest, old.digest)
})

test('reject absent, partial, unknown and mixed build numbers before selecting a cache', () => {
  for (const id of [undefined, '', '0.3.4', '0.3.4.1106', '0.3.3.1210', '0.3.4.1211', 'constructor']) {
    assert.throws(() => releaseFor(id), /USTC_BUILD/)
  }
})

test('reject an unknown archive before parsing its header for either build', () => {
  for (const id of ['0.3.3.1106', '0.3.4.1210']) {
    assert.throws(() => archiveIndex(Buffer.from('synthetic'), id), /USTC_ARCHIVE/)
  }
})

test('reject changed, missing and additional files in an existing runtime', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'entry.js')
  const entries = new Map([['entry.js', { digest: createHash('sha256').update('a').digest('hex') }]])
  await assert.rejects(verifyRuntime(dir, entries), /USTC_CACHE/)
  writeFileSync(file, 'a')
  await verifyRuntime(dir, entries)
  writeFileSync(file, 'b')
  await assert.rejects(verifyRuntime(dir, entries), /USTC_CACHE/)
  writeFileSync(file, 'a')
  writeFileSync(join(dir, 'extra.js'), '')
  await assert.rejects(verifyRuntime(dir, entries), /USTC_CACHE/)
})

function textListeners() {
  const listeners = {}
  let guarded
  isolateText({
    tools: { guard: fn => { guarded = fn } },
    on: (event, fn) => { listeners[event] = fn }
  })
  assert.ok(guarded())
  return listeners
}

const prompt = {
  role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }]
}
const request = {
  provider, model: 'example', messages: [prompt], tools: [], toolHistory: { tools: [], updates: [] }
}

test('text mode strips runtime context, masks tools and rejects unexpected routes', () => {
  const listeners = textListeners()
  let mask
  listeners['agent/created']({ agent: { ctx: { tools: { restrict: value => { mask = value } } } } })
  assert.deepEqual(mask, { allow: [] })
  const presentation = listeners['system-prompt/assemble']({ contexts: ['private'], sections: ['instruction'] })
  assert.deepEqual(presentation, { contexts: [], sections: [] })
  const stream = listeners['llm/stream']
  assert.throws(() => stream({ ...request, provider: 'other' }, assert.fail), /USTC_PROBE/)
  assert.throws(() => stream({ ...request, model: '' }, assert.fail), /USTC_PROBE/)
  assert.throws(() => stream({ ...request, tools: [{}] }, assert.fail), /USTC_PROBE/)
  assert.equal(stream(request, () => 'sent'), 'sent')
})

test('reject late system and runtime messages even when labeled as user input', () => {
  const stream = textListeners()['llm/stream']
  assert.throws(() => stream({ ...request, system: 'synthetic' }, assert.fail), /USTC_PROBE/)
  for (const kind of ['runtime-context', 'working-directory', 'skill-invocation', 'system-prompt', 'tool-registry']) {
    const injected = { ...prompt, source: { kind } }
    assert.throws(() => stream({ ...request, messages: [injected, prompt] }, assert.fail), /USTC_PROBE/)
  }
  for (const messages of [[], undefined, [{ ...prompt, source: undefined }], [{ ...prompt, role: 'developer' }, prompt]]) {
    assert.throws(() => stream({ ...request, messages }, assert.fail), /USTC_PROBE/)
  }
})

test('reject tool history, tool calls and attachments at the stream boundary', () => {
  const stream = textListeners()['llm/stream']
  for (const toolHistory of [{ tools: [{}], updates: [] }, { tools: [], updates: [{}] }, {}]) {
    assert.throws(() => stream({ ...request, toolHistory }, assert.fail), /USTC_PROBE/)
  }
  for (const type of ['file', 'image', 'tool-call', 'tool-addition', 'reasoning']) {
    const message = { ...prompt, content: [...prompt.content, { type, text: 'synthetic' }] }
    assert.throws(() => stream({ ...request, messages: [message] }, assert.fail), /USTC_PROBE/)
  }
})

test('preserve text conversation only with replies from the selected school model', () => {
  const stream = textListeners()['llm/stream']
  const reply = {
    role: 'assistant', source: { kind: 'model', provider, model: request.model },
    content: [{ type: 'reasoning', text: 'synthetic' }, { type: 'text', text: 'OK' }]
  }
  const conversation = message => ({ ...request, messages: [prompt, message, prompt] })
  assert.equal(stream(conversation(reply), () => 'sent'), 'sent')
  for (const change of [{ provider: 'other' }, { model: 'other' }, { kind: 'tool' }]) {
    const message = { ...reply, source: { ...reply.source, ...change } }
    assert.throws(() => stream(conversation(message), assert.fail), /USTC_PROBE/)
  }
})

test('a silent ACP request times out even with no transport response', async () => {
  await assert.rejects(withDeadline(new Promise(() => {}), 30), /USTC_TIMEOUT/)
  assert.equal(await withDeadline(Promise.resolve('done')), 'done')
})

function sessionCase(t) {
  const calls = []
  const errors = []
  const reply = {}
  const value = JSON.stringify([provider, 'synthetic'])
  const configOptions = [{ id: 'model', currentValue: value, options: [{ value }] }]
  const sessionId = 'test-session'
  const client = {
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }),
    newSession: async () => {
      calls.push('new')
      return { sessionId, configOptions }
    },
    setSessionConfigOption: async () => {
      calls.push('set')
      return { configOptions }
    },
    prompt: async () => {
      calls.push('prompt')
      reply.answer = 'OK'
      return { stopReason: 'end_turn' }
    },
    closeSession: async params => { calls.push(['close', params.sessionId]) }
  }
  t.mock.method(console, 'log', () => {})
  const run = () => runSession(client, {
    mode: 'test', cwd: 'empty', reply, closeGrace: 30,
    report: (stage, error) => errors.push([stage, error.message])
  })
  const notify = (options, id = sessionId) => receiveUpdate(reply, {
    sessionId: id, update: { sessionUpdate: 'config_option_update', configOptions: options }
  })
  return { client, run, calls, errors, closed: ['close', sessionId], model: configOptions[0], notify }
}

test('require ACP close support before opening a session', async t => {
  const { client, run, calls, errors } = sessionCase(t)
  client.initialize = async () => ({ protocolVersion: 1, agentCapabilities: {} })
  await run()
  assert.deepEqual(calls, [])
  assert.match(errors[0][0], /initialize.*session\/close/)
})

test('a rejected session/new does not close an unrelated session', async t => {
  const { client, run, calls, errors } = sessionCase(t)
  client.newSession = async () => { throw Error('refused') }
  await run()
  assert.deepEqual(calls, [])
  assert.deepEqual(errors, [['session/new', 'refused']])
})

test('close the session even when its initial catalog is unusable', async t => {
  const { client, run, calls, errors, closed } = sessionCase(t)
  const open = client.newSession
  client.newSession = async () => ({ ...await open(), configOptions: [] })
  await run()
  assert.deepEqual(calls, ['new', closed])
  assert.deepEqual(errors, [['session/new', 'invalid default']])
})

test('close without prompting when the model selection was not confirmed', async t => {
  const { client, run, calls, errors, closed } = sessionCase(t)
  client.setSessionConfigOption = async () => ({ configOptions: [] })
  await run()
  assert.deepEqual(calls, ['new', closed])
  assert.deepEqual(errors, [['session/set_config_option', 'selection']])
})

const alternate = { value: JSON.stringify([provider, 'alternate']) }
const foreign = { value: JSON.stringify(['other', 'synthetic']) }

for (const [reason, change] of [
  ['a foreign option', model => [{ ...model, options: [...model.options, foreign] }]],
  ['a missing selection', model => [{ ...model, options: [alternate] }]],
  ['conflicting model fields', model => [model, { ...model, currentValue: foreign.value, options: [foreign] }]]
]) {
  test('refuse a matching currentValue with ' + reason + ' before prompting', async t => {
    const { client, run, calls, errors, closed, model } = sessionCase(t)
    client.setSessionConfigOption = async () => ({ configOptions: change(model) })
    await run()
    assert.deepEqual(calls, ['new', closed])
    assert.deepEqual(errors, [['session/set_config_option', 'selection']])
  })
}

test('accept reordered campus options and ignore changes from a different session', async t => {
  const { client, run, calls, errors, closed, model, notify } = sessionCase(t)
  client.setSessionConfigOption = async () => {
    const configOptions = [{ ...model, options: [{ options: [alternate, ...model.options] }] }]
    notify([], 'different-session')
    notify(configOptions)
    return { configOptions }
  }
  await run()
  assert.deepEqual(calls, ['new', 'prompt', closed])
  assert.deepEqual(errors, [])
})

test('an unsolicited model switch during selection stops the prompt even if restored', async t => {
  const { client, run, calls, errors, closed, model, notify } = sessionCase(t)
  client.setSessionConfigOption = async () => {
    notify([{ ...model, currentValue: alternate.value, options: [alternate, ...model.options] }])
    notify([model])
    return { configOptions: [model] }
  }
  await run()
  assert.deepEqual(calls, ['new', closed])
  assert.deepEqual(errors, [['config_option_update', 'selection']])
})

test('discard a reply if the refreshed catalog includes another provider mid-turn', async t => {
  const { client, run, calls, errors, closed, model, notify } = sessionCase(t)
  const prompt = client.prompt
  client.prompt = async () => {
    const result = await prompt()
    notify([{ ...model, options: [{ options: [...model.options, foreign] }] }])
    return result
  }
  await run()
  assert.deepEqual(calls, ['new', 'set', 'prompt', closed])
  assert.deepEqual(errors, [['config_option_update', 'selection']])
})

test('only the active session can contribute response text or tool events', () => {
  const reply = { sessionId: 'active', answer: '', tool: false }
  const message = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } }
  const tool = { sessionUpdate: 'tool_call' }
  receiveUpdate(reply, { sessionId: 'other', update: message })
  receiveUpdate(reply, { sessionId: 'other', update: tool })
  receiveUpdate(reply, { sessionId: 'active', update: message })
  assert.equal(reply.answer, 'OK')
  assert.equal(reply.tool, false)
  receiveUpdate(reply, { sessionId: 'active', update: tool })
  assert.equal(reply.tool, true)
})

test('bound cleanup after a prompt failure and retain both errors', async t => {
  const { client, run, calls, errors, closed } = sessionCase(t)
  client.prompt = async () => { throw Error('refused') }
  const close = client.closeSession
  client.closeSession = async params => {
    await close(params)
    return new Promise(() => {})
  }
  await withDeadline(run(), 1000)
  assert.deepEqual(calls, ['new', 'set', closed])
  assert.deepEqual(errors, [['session/prompt', 'refused'], ['session/close', 'USTC_TIMEOUT']])
})

for (const code of [undefined, -32002, -32603]) {
  test('close once after end_turn, treating only an absent session as already closed (' + (code ?? 'OK') + ')', async t => {
    const { client, run, calls, errors, closed } = sessionCase(t)
    const close = client.closeSession
    client.closeSession = async params => {
      await close(params)
      if (code) throw Object.assign(Error('close failed'), { code })
    }
    await run()
    assert.deepEqual(calls, ['new', 'set', 'prompt', closed])
    assert.deepEqual(errors, code === -32603 ? [['session/close', 'close failed']] : [])
  })
}

test('text checks use an empty home and exclude inherited providers and hooks', () => {
  const env = textEnvironment('empty', {
    SystemRoot: 'system', PATH: 'other', USERPROFILE: 'private', APPDATA: 'login',
    NODE_OPTIONS: 'hook', DSH_HOME: 'history', USTC_ORCA_STATE: 'state', USTC_ORCA_BUILD: '0.3.4.1210',
    EDUWORK_OIDC_PROFILE: 'other', DSH_OIDC_ENTERPRISE_PROFILE: 'other', PRIVATE_PROVIDER: 'test'
  })
  assert.equal(env.HOME, 'empty')
  assert.equal(env.USERPROFILE, 'empty')
  assert.equal(env.APPDATA, 'login')
  assert.equal(env.DSH_HOME, 'state')
  assert.equal(env.USTC_ORCA_BUILD, '0.3.4.1210')
  assert.equal(env.EDUWORK_OIDC_PROFILE, undefined)
  assert.equal(env.DSH_OIDC_ENTERPRISE_PROFILE, undefined)
  assert.equal(env.NODE_OPTIONS, undefined)
  assert.equal(env.PRIVATE_PROVIDER, undefined)
  assert.ok(!env.PATH.split(';').includes('other'))
})

test('EOF while choosing a model cancels the pending question', async t => {
  const stdin = new PassThrough()
  const input = chatInput(stdin, new PassThrough())
  t.after(() => input.close())
  const pending = input.question('model')
  stdin.end()
  assert.equal(await withDeadline(pending, 1000), '/exit')
})

test('EOF at the chat prompt discards unfinished text and ends the session', async t => {
  const stdin = new PassThrough()
  const input = chatInput(stdin, new PassThrough())
  t.after(() => input.close())
  const pick = input.question('model')
  stdin.write(' 2\r\n')
  assert.equal(await withDeadline(pick, 1000), '2')
  const pending = input.question('message')
  stdin.end('unfinished text')
  assert.equal(await withDeadline(pending, 1000), '/exit')
})

test('blank selection, normal messages and closure between questions stay distinct', async t => {
  const stdin = new PassThrough()
  const input = chatInput(stdin, new PassThrough())
  t.after(() => input.close())
  for (const line of ['', 'hello', 'world']) {
    const pending = input.question('input')
    stdin.write(line + '\n')
    assert.equal(await withDeadline(pending, 1000), line)
  }
  stdin.end()
  await once(stdin, 'end')
  assert.equal(await withDeadline(input.question('next'), 1000), '/exit')
})

test('stdin EOF closes a responsive child without forcing it', async () => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { windowsHide: true })
  const [code] = await closeChild(child, once(child, 'close'))
  assert.equal(code, 0)
})

test('bound shutdown of a Windows child tree ignoring EOF', { skip: process.platform !== 'win32' }, async () => {
  const child = spawn(process.execPath, ['-e',
    'const leaf = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {windowsHide:true}); console.log(leaf.pid)'
  ], { windowsHide: true })
  const finished = once(child, 'close')
  const [line] = await withDeadline(once(child.stdout, 'data'), 5000)
  const leaf = Number(String(line).trim())
  assert.ok(Number.isSafeInteger(leaf) && leaf > 0)
  await assert.rejects(closeChild(child, finished, 1500), /USTC_SHUTDOWN/)
  assert.throws(() => process.kill(leaf, 0), { code: 'ESRCH' })
  assert.notEqual(child.exitCode, null)
})
