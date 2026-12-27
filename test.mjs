import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { chooseModel, directoryAccess, isolateText, provider, settings } from './bridge.mjs'
import { patches } from './launch.mjs'
import { chatInput, closeChild, schoolOptions, textEnvironment, withDeadline } from './check.mjs'
import { archiveIndex, verifyRuntime } from './runtime.mjs'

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

test('only the matching bootstrap GET reaches the official account plugin', () => {
  let called = 0
  const access = directoryAccess({ authorizedFetch: () => called++ }, school)
  const { profileId, bootstrapUrl } = school
  access.authorizedFetch(profileId, bootstrapUrl)
  assert.throws(() => access.authorizedFetch('other', bootstrapUrl))
  assert.throws(() => access.authorizedFetch(profileId, bootstrapUrl + 'other'))
  assert.throws(() => access.authorizedFetch(profileId, bootstrapUrl, { method: 'POST' }))
  assert.throws(() => access.authorizedFetch(profileId, bootstrapUrl, { body: 'data' }))
  assert.equal(called, 1)
  assert.equal(access.logout, undefined)
})

test('preserve ordered Orca patches and reject non-ACP invocations', () => {
  const args = ['--profile', 'acp']
  assert.deepEqual(patches([...args, '--patch', 'one file', '--patch', 'two']),
    [resolve('one file'), resolve('two')])
  for (const argv of [[], ['--profile', 'web'], [...args, '--patch'], [...args, '--other']]) {
    assert.throws(() => patches(argv))
  }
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

test('reject an unknown archive before parsing its header', () => {
  assert.throws(() => archiveIndex(Buffer.from('synthetic')), /USTC_ARCHIVE/)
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

test('text checks use an empty home and exclude inherited providers and hooks', () => {
  const env = textEnvironment('empty', {
    SystemRoot: 'system', PATH: 'other', USERPROFILE: 'private', APPDATA: 'login',
    NODE_OPTIONS: 'hook', DSH_HOME: 'history', USTC_ORCA_STATE: 'state', PRIVATE_PROVIDER: 'test'
  })
  assert.equal(env.HOME, 'empty')
  assert.equal(env.USERPROFILE, 'empty')
  assert.equal(env.APPDATA, 'login')
  assert.equal(env.DSH_HOME, 'state')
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
