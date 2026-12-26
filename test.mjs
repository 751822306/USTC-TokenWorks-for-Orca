import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chooseModel, directoryAccess, isolateText, provider, settings } from './bridge.mjs'
import { patches } from './launch.mjs'
import { closeChild, schoolOptions, textEnvironment, withDeadline } from './check.mjs'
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

test('text mode strips runtime context, masks tools and rejects unexpected routes', () => {
  const listeners = {}
  let mask
  isolateText({
    tools: { guard: fn => assert.ok(fn()) },
    on: (event, fn) => { listeners[event] = fn }
  })
  listeners['agent/created']({ agent: { ctx: { tools: { restrict: value => { mask = value } } } } })
  assert.deepEqual(mask, { allow: [] })
  const presentation = listeners['system-prompt/assemble']({ contexts: ['private'], sections: ['instruction'] })
  assert.deepEqual(presentation, { contexts: [], sections: [] })
  const stream = listeners['llm/stream']
  assert.throws(() => stream({ provider: 'other' }, assert.fail), /USTC_PROBE/)
  assert.throws(() => stream({ provider, tools: [{}] }, assert.fail), /USTC_PROBE/)
  assert.equal(stream({ provider, tools: [] }, () => 'sent'), 'sent')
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
