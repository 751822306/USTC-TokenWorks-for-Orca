import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { chooseModel, directoryAccess, provider, settings } from './bridge.mjs'
import { patches } from './launch.mjs'
import { schoolOptions } from './check.mjs'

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
