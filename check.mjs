// A real stdio ACP client for the same dsh.cmd that Orca discovers on PATH.
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Readable, Writable } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import { load, provider } from './bridge.mjs'

export function textEnvironment(home, env = process.env) {
  const system = join(env.SystemRoot, 'System32')
  return {
    SystemRoot: env.SystemRoot, WINDIR: env.SystemRoot, SystemDrive: env.SystemDrive,
    ComSpec: join(system, 'cmd.exe'), OS: env.OS, PROCESSOR_ARCHITECTURE: env.PROCESSOR_ARCHITECTURE,
    PATH: [join(import.meta.dirname, 'bin'), system, env.SystemRoot].join(';'), PATHEXT: '.EXE;.CMD',
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, TMP: home, TEMP: home,
    APPDATA: env.APPDATA, USTC_ORCA_NODE: process.execPath, USTC_ORCA_PROBE: '1',
    USTC_ORCA_BUILD: env.USTC_ORCA_BUILD, USTC_ORCA_STATE: env.USTC_ORCA_STATE, DSH_HOME: env.USTC_ORCA_STATE
  }
}

export async function withDeadline(operation, ms = 60000) {
  let timer
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('USTC_TIMEOUT')), ms)
    })])
  } finally {
    clearTimeout(timer)
  }
}

// cmd.exe owns the Node server. Bound both EOF and the final wait, and
// never target another session by executable name.
export async function closeChild(child, finished, grace = 5000) {
  child.stdin.end()
  try {
    return await withDeadline(finished, grace)
  } catch {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      spawnSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
        ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', timeout: 5000 })
    }
    try {
      await withDeadline(finished, grace)
    } catch {
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
    }
    throw Error('USTC_SHUTDOWN')
  }
}

export function schoolOptions(config) {
  const models = config?.filter(row => row.id === 'model') ?? []
  if (models.length !== 1) throw Error('invalid default')
  const [model] = models
  const rows = model.options.flatMap(item => item.options ?? [item])
  const choices = rows.map(({ value }) => {
    const tuple = JSON.parse(value)
    if (!Array.isArray(tuple) || tuple.length !== 2 || tuple[0] !== provider ||
        typeof tuple[1] !== 'string' || !tuple[1]) throw Error('unexpected provider')
    return { value, label: stripVTControlCharacters(tuple[1]).replace(/[\r\n]/g, '') }
  })
  const index = choices.findIndex(row => row.value === model.currentValue)
  if (index < 0) throw Error('invalid default')
  return { choices, index }
}

// ACP returns a complete configuration on selection and on later changes.
// A matching currentValue alone can hide a removed route or another provider.
function confirmsModel(config, selected) {
  try {
    const { choices, index } = schoolOptions(config)
    return choices[index].value === selected
  } catch { return false }
}

export function receiveUpdate(reply, { sessionId, update }) {
  if (!reply.sessionId || sessionId !== reply.sessionId) return
  if (update.sessionUpdate === 'config_option_update' && reply.selected &&
      !confirmsModel(update.configOptions, reply.selected)) {
    // Keep the refusal even if a later notification restores the model.
    reply.invalidSelection = true
  }
  if (update.sessionUpdate.startsWith('tool_')) reply.tool = true
  if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
    reply.answer += update.content.text
  }
}

// Stderr can contain arbitrary plugin output. Keep only known codes, including
// when the transport splits a code or combines it with a later startup error.
const diagnostics = [
  'ARCHIVE', 'ARGUMENTS', 'BOOTSTRAP', 'BUILD', 'BUNDLE', 'CACHE', 'DIRECTORY',
  'LOGIN_CLEAR', 'LOGIN_REFRESH', 'LOGIN_SAVE', 'NO_MODEL', 'OIDC', 'PERMISSION',
  'POLICY', 'PROBE', 'PROFILE', 'ROUTE', 'STARTUP', 'STATE', 'STORE'
].map(name => 'USTC_' + name)

export function startupDiagnostic() {
  let prefix = ''
  let code = ''
  return {
    write(chunk) {
      if (code.startsWith('USTC_LOGIN_')) return
      const words = (prefix + String(chunk)).split(/\W+/)
      const last = words.pop()
      // A sentinel keeps an unrelated partial word from creating a boundary.
      prefix = diagnostics.some(item => item.startsWith(last)) ? last : '_'
      for (const word of words) {
        if (!diagnostics.includes(word)) continue
        code = word
        if (code.startsWith('USTC_LOGIN_')) break
      }
    },
    result() {
      if (!code.startsWith('USTC_LOGIN_') && diagnostics.includes(prefix)) return prefix
      return code
    }
  }
}

// readline can close on EOF without settling a pending question. Cancel it
// so the client still reaches session/close and releases the server process.
export function chatInput(input, output) {
  const reader = createInterface({ input, output })
  const controller = new AbortController()
  const { signal } = controller
  reader.once('close', () => controller.abort())
  return {
    async question(prompt) {
      if (signal.aborted) return '/exit'
      try {
        const line = await reader.question(prompt, { signal })
        // EOF can also emit a final, unterminated line before closing.
        return signal.aborted ? '/exit' : line.trim()
      } catch (error) {
        if (signal.aborted && error.code === 'ABORT_ERR') return '/exit'
        throw error
      }
    },
    close: () => reader.close()
  }
}

async function connect(mode, dir) {
  const { ClientSideConnection, ndJsonStream } = await load('@agentclientprotocol/sdk')
  const cwd = join(dir, 'empty')
  mkdirSync(cwd)
  const home = join(dir, 'home')
  mkdirSync(home)
  const env = textEnvironment(home)
  // Include a second layer, as Orca does for its own launch-time dependencies.
  writeFileSync(join(dir, 'check.json'), JSON.stringify([
    { id: 'acp', inject: ['acpAppStartup', 'tools'] }
  ]))
  const child = spawn(env.ComSpec, ['/d', '/s', '/c', 'dsh.cmd --profile acp --patch check.json'], {
    env, cwd: dir, windowsHide: true, windowsVerbatimArguments: true, stdio: ['pipe', 'pipe', 'pipe']
  })
  const finished = once(child, 'close').catch(() => [1])
  child.stdin.on('error', () => { /* an exited server can close its pipe first */ })
  const diagnostic = startupDiagnostic()
  child.stderr.on('data', diagnostic.write)
  const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))
  const reply = { answer: '', tool: false }
  const client = new ClientSideConnection(() => ({
    async requestPermission() {
      reply.tool = true
      return { outcome: { outcome: 'cancelled' } }
    },
    async sessionUpdate(event) { receiveUpdate(reply, event) }
  }), stream)

  function report(stage, error) {
    const code = error?.message === 'USTC_TIMEOUT' ? 'USTC_TIMEOUT' : diagnostic.result()
    console.error('ACP 失败', stage, code, '请按 README 排查对应阶段。')
    process.exitCode = 1
  }
  try {
    await runSession(client, { mode, cwd, reply, report })
  } finally {
    try {
      const [code] = await closeChild(child, finished)
      if (code !== 0) process.exitCode = 1
    } catch {
      console.error('USTC_SHUTDOWN · 退出超时，请检查本次进程和临时目录。')
      process.exitCode = 1
    }
  }
}

export async function runSession(client, { mode, cwd, reply, report, closeGrace = 5000 }) {
  let stage = 'initialize'
  let input, session
  function checkUpdates() {
    if (reply.invalidSelection) {
      stage = 'config_option_update'
      throw Error('selection')
    }
  }
  try {
    const hello = await withDeadline(client.initialize({ protocolVersion: 1, clientCapabilities: {} }))
    if (hello.protocolVersion !== 1) throw Error('protocol')
    if (!hello.agentCapabilities?.sessionCapabilities?.close) {
      stage = 'initialize (缺少 session/close)'
      throw Error('unsupported close')
    }
    stage = 'session/new'
    session = await withDeadline(client.newSession({ cwd, mcpServers: [] }))
    const { sessionId } = session
    reply.sessionId = sessionId
    const { choices, index } = schoolOptions(session.configOptions)
    reply.selected = choices[index].value
    console.log('ACP v1 · ' + provider + ' · ' + choices.length + ' 个模型')
    if (mode !== 'test') {
      choices.forEach((row, i) => console.log(i + 1, row.label, i === index ? '(默认)' : ''))
    }
    if (mode === 'chat') input = chatInput(process.stdin, process.stdout)
    const pick = input ? await input.question('模型序号（回车使用默认）> ') : ''
    if (mode !== 'list' && pick !== '/exit') {
      checkUpdates()
      const choice = pick ? choices[Number(pick) - 1] : choices[index]
      if (!choice) {
        stage = '模型序号无效'
        throw Error('invalid choice')
      }
      stage = 'session/set_config_option'
      reply.selected = choice.value
      const selection = await withDeadline(client.setSessionConfigOption({ sessionId, configId: 'model', value: choice.value }))
      checkUpdates()
      if (!confirmsModel(selection.configOptions, choice.value)) throw Error('selection')
      if (mode === 'test') console.log('已选模型', choice.label)
      for (;;) {
        const text = input ? await input.question('你（/exit 退出）> ')
          : 'Do not use any tools. Reply with exactly the uppercase word OK.'
        if (text === '/exit') break
        checkUpdates()
        if (!text) continue
        stage = 'session/prompt'
        reply.answer = ''
        reply.tool = false
        const result = await withDeadline(client.prompt({ sessionId, prompt: [{ type: 'text', text }] }))
        checkUpdates()
        const { answer, tool } = reply
        if (tool || result.stopReason !== 'end_turn' || !answer.trim()) throw Error('incomplete')
        if (!input) {
          if (answer.trim() !== 'OK') throw Error('unexpected response')
          console.log('模型回复 OK · end_turn')
          break
        }
        console.log(stripVTControlCharacters(answer.trim()))
      }
    }
    stage = 'session/close'
  } catch (error) {
    report(stage, error)
  } finally {
    input?.close()
    // ACP close cancels ongoing work. After an error, keep the extra wait
    // short and retain the original failure even if the transport is stuck.
    if (session) {
      try {
        await withDeadline(client.closeSession({ sessionId: session.sessionId }),
          stage === 'session/close' ? undefined : closeGrace)
        console.log('会话已关闭')
      } catch (error) {
        if (error?.code === -32002) console.log('会话已关闭（服务端已无此会话）')
        else report('session/close', error)
      }
    }
  }
}

if (import.meta.main) {
  const mode = process.argv[2]
  const state = process.env.USTC_ORCA_STATE
  if (process.env.USTC_ORCA_PROBE !== '1' || !state || !['list','test','chat'].includes(mode)) {
    throw Error('Use start.ps1')
  }
  const dir = mkdtempSync(join(state, 'client-'))
  try {
    await connect(mode, dir)
  } catch {
    console.error('请检查词元工坊安装目录和随附的 ACP SDK。')
    process.exitCode = 1
  } finally {
    if (dirname(dir) === state && basename(dir).startsWith('client-')) rmSync(dir, { recursive: true, force: true })
  }
}
