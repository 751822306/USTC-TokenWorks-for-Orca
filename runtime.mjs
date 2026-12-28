// Node cannot import the DSH packages inside Electron's app.asar directly.
// Only parse the archive paired with the verified Windows x64 executable.
// Never load scripts from a separately expanded resources/app.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readFile } from 'node:fs/promises'

const releases = new Map([
  ['0.3.3.1106', {
    digest: 'cdf8ccbca17ad2c89383b32f01af67a35710fe17346a2271efb3e4acad02e694',
    dsh: '0.3.0-rc.3'
  }],
  ['0.3.4.1210', {
    digest: 'b9fe26e1a74ded2c162c68ad8af9f9d54ae4d530d87678c09dd8e434aebc355c',
    dsh: '0.3.0-rc.5'
  }]
])
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

export function releaseFor(build) {
  const release = releases.get(build)
  if (!release) throw Error('USTC_BUILD')
  return { ...release, runtimeDir: 'dsh-' + release.digest.slice(0, 16) }
}

export function archiveIndex(bytes, build) {
  const release = releaseFor(build)
  if (hash(bytes) !== release.digest) throw Error('USTC_ARCHIVE')
  const header = JSON.parse(bytes.toString('utf8', 16, 16 + bytes.readUInt32LE(12)))
  const offset = 8 + bytes.readUInt32LE(4)
  const entries = new Map()
  function visit(row, file) {
    if (row.files) {
      for (const [key, value] of Object.entries(row.files)) {
        if (/[:/\\]/.test(key) || key === '.' || key === '..') throw Error('USTC_ARCHIVE')
        visit(value, file + '/' + key)
      }
      return
    }
    if (row.link || row.integrity?.algorithm !== 'SHA256') throw Error('USTC_ARCHIVE')
    // Only these external native packages are needed by the ACP profile.
    if (row.unpacked && !/^dsh\/node_modules\/(node-addon-require-builtin-win32-x64-msvc|@koromix\/koffi-win32-x64|koffi|node-pty)\//.test(file)) return
    const start = offset + Number(row.offset)
    entries.set(file, {
      digest: row.integrity.hash,
      data: row.unpacked ? undefined : bytes.subarray(start, start + row.size)
    })
  }
  visit(header.files.dsh, 'dsh')
  visit(header.files['package.json'], 'package.json')
  if (JSON.parse(entries.get('dsh/package.json').data).version !== release.dsh) throw Error('USTC_ARCHIVE')
  return entries
}

export async function verifyRuntime(root, entries) {
  const files = []
  function check(dir, prefix) {
    if (!lstatSync(dir).isDirectory()) throw Error('USTC_CACHE')
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const file = prefix + item.name
      const path = join(dir, item.name)
      if (item.isDirectory()) check(path, file + '/')
      else {
        const entry = entries.get(file)
        if (!item.isFile() || !entry) throw Error('USTC_CACHE')
        files.push({ path, entry })
      }
    }
  }
  check(root, '')
  if (files.length !== entries.size) throw Error('USTC_CACHE')
  // Bound concurrent handles and memory while verifying many small files.
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (files.length) {
      const { path, entry } = files.pop()
      if (hash(await readFile(path)) !== entry.digest) {
        files.length = 0
        throw Error('USTC_CACHE')
      }
    }
  }))
}

export async function prepare(resources, state, checkOnly, build) {
  const { runtimeDir } = releaseFor(build)
  const file = join(resources, 'app.asar')
  const entries = archiveIndex(readFileSync(existsSync(file) ? file : file + '.bak'), build)
  const root = join(state, runtimeDir)
  if (existsSync(root)) return verifyRuntime(root, entries)
  if (checkOnly) {
    for (const [name, entry] of entries) {
      if (!entry.data && hash(readFileSync(join(resources, 'app.asar.unpacked', name))) !== entry.digest) {
        throw Error('USTC_ARCHIVE')
      }
    }
    return
  }
  console.error('Preparing verified DSH files locally. First use may take several minutes.')
  const temp = mkdtempSync(join(state, 'preparing-'))
  try {
    for (const [name, entry] of entries) {
      const bytes = entry.data ?? readFileSync(join(resources, 'app.asar.unpacked', name))
      if (hash(bytes) !== entry.digest) throw Error('USTC_ARCHIVE')
      const path = join(temp, name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, bytes, { flag: 'wx' })
    }
    renameSync(temp, root)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    const build = process.env.USTC_ORCA_BUILD
    const check = process.argv[2] === 'check'
    await prepare(join(process.execPath, '../../../../../..'), process.env.USTC_ORCA_STATE, check, build)
    if (check) console.log('Verified DSH ' + releaseFor(build).dsh)
  } catch (error) {
    console.error(error.message === 'USTC_CACHE' ? 'USTC_CACHE' : 'USTC_ARCHIVE')
    process.exitCode = 1
  }
}
