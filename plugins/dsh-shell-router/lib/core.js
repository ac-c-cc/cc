/**
 * dsh-shell-router — pure core.
 *
 * Everything here is dependency-free and synchronous so the plugin's routing
 * decisions can be unit-tested without a Harness context: dialect
 * classification, the translation layer between the Git Bash (MSYS) dialect and
 * native Windows semantics, command signatures, the route ranking used by the
 * router, and the telemetry optimizer that turns historical outcomes into
 * better rankings.
 *
 * @module dsh-shell-router/core
 */
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** Route ids: one is a Git Bash worker, the other the native Windows worker. */
export const ROUTE_GIT_BASH = 'git-bash'
export const ROUTE_PWSH = 'pwsh'
export const ROUTES = [ROUTE_GIT_BASH, ROUTE_PWSH]

/** Human names used in rendered tool results and prompt hints. */
export const ROUTE_LABELS = {
  [ROUTE_GIT_BASH]: 'Git Bash',
  [ROUTE_PWSH]: 'PowerShell',
}

export const DIALECT_POSIX = 'posix'
export const DIALECT_PWSH = 'pwsh'
export const DIALECT_NEUTRAL = 'neutral'

export const CONFIG_KEYS = new Set([
  'mode',
  'bashPath',
  'bashCandidates',
  'preferBashForMainAgent',
  'subagentDialect',
  'loginShell',
  'telemetryPath',
  'statePath',
  'maxOutputBytes',
  'timeoutMs',
  'maxTimeoutMs',
  'retries',
  'optimizeEvery',
  'log',
])

export const DEFAULTS = {
  mode: 'active',
  bashPath: undefined,
  bashCandidates: [],
  preferBashForMainAgent: true,
  subagentDialect: 'native',
  loginShell: false,
  telemetryPath: '~/.dsh/shell-router/telemetry.jsonl',
  statePath: '~/.dsh/shell-router/state.json',
  maxOutputBytes: 32000,
  timeoutMs: 120000,
  maxTimeoutMs: 600000,
  retries: 1,
  optimizeEvery: 10,
  log: true,
}

/** Validate and normalize the plugin configuration; unknown keys are a composition error. */
export function normalizeConfig(raw) {
  const config = raw === undefined || raw === null ? {} : raw
  if (typeof config !== 'object' || Array.isArray(config)) throw new TypeError('shell-router: config must be an object')
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) throw new TypeError(`shell-router: unknown config key "${key}"`)
  }
  const merged = { ...DEFAULTS, ...config }
  if (!['active', 'shadow', 'off'].includes(merged.mode)) {
    throw new TypeError('shell-router: config.mode must be "active", "shadow" or "off"')
  }
  if (!['native', 'inherit'].includes(merged.subagentDialect)) {
    throw new TypeError('shell-router: config.subagentDialect must be "native" or "inherit"')
  }
  for (const key of ['preferBashForMainAgent', 'loginShell', 'log']) {
    if (typeof merged[key] !== 'boolean') throw new TypeError(`shell-router: config.${key} must be a boolean`)
  }
  for (const key of ['maxOutputBytes', 'timeoutMs', 'maxTimeoutMs', 'retries', 'optimizeEvery']) {
    if (typeof merged[key] !== 'number' || !Number.isFinite(merged[key]) || merged[key] <= 0) {
      throw new TypeError(`shell-router: config.${key} must be a positive finite number`)
    }
  }
  if (merged.timeoutMs > merged.maxTimeoutMs) {
    throw new TypeError('shell-router: config.timeoutMs must not exceed config.maxTimeoutMs')
  }
  if (merged.bashPath !== undefined && (typeof merged.bashPath !== 'string' || merged.bashPath.length === 0)) {
    throw new TypeError('shell-router: config.bashPath must be a non-empty string when set')
  }
  if (!Array.isArray(merged.bashCandidates) || merged.bashCandidates.some((entry) => typeof entry !== 'string')) {
    throw new TypeError('shell-router: config.bashCandidates must be an array of strings')
  }
  for (const key of ['telemetryPath', 'statePath']) {
    if (typeof merged[key] !== 'string' || merged[key].length === 0) {
      throw new TypeError(`shell-router: config.${key} must be a non-empty string`)
    }
  }
  return merged
}

/** Resolve `~` and relative paths against the user home, like the rest of the profile config. */
export function resolveUserPath(input, home) {
  if (typeof input !== 'string' || input.length === 0) throw new TypeError('shell-router: path must be a non-empty string')
  if (input === '~') return home
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(home, input.slice(2))
  if (isAbsolute(input)) return input
  return join(home, input)
}

function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Candidate Git Bash executables in discovery order: an explicit `bashPath`,
 * configured candidates, PATH entries, the Git installation that owns `git` on
 * PATH (Git for Windows always ships `<git>/bin/bash.exe`), then well-known
 * install roots.
 * @param config - normalized configuration.
 * @param env - process environment.
 * @param platform - `process.platform`.
 * @returns absolute candidate paths, de-duplicated, in probe order.
 */
export function bashCandidates(config, env = {}, platform = process.platform) {
  const candidates = []
  const push = (entry) => {
    if (typeof entry === 'string' && entry.length > 0 && !candidates.includes(entry)) candidates.push(entry)
  }
  push(config.bashPath)
  for (const entry of config.bashCandidates ?? []) push(entry)
  if (platform !== 'win32') {
    push('/bin/bash')
    push('/usr/bin/bash')
    push('/usr/local/bin/bash')
  }
  const separator = platform === 'win32' ? ';' : ':'
  const pathExt = platform === 'win32' ? ['', '.exe'] : ['']
  const pathEntries = (env.PATH ?? env.Path ?? '').split(separator).filter((entry) => entry.length > 0)
  for (const dir of pathEntries) {
    for (const ext of pathExt) push(join(dir, 'bash' + ext))
  }
  // Git for Windows ships bash next to the git it installs; derive it from git.
  for (const dir of pathEntries) {
    for (const ext of pathExt) {
      const git = join(dir, 'git' + ext)
      if (isFile(git)) push(join(dir, '..', 'bin', 'bash.exe'))
    }
  }
  if (platform === 'win32') {
    const roots = [
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
      env.LOCALAPPDATA === undefined ? undefined : join(env.LOCALAPPDATA, 'Programs'),
      'E:\\git',
      'D:\\git',
      'C:\\git',
    ].filter((root) => typeof root === 'string')
    for (const root of roots) {
      push(join(root, 'Git', 'bin', 'bash.exe'))
      push(join(root, 'bin', 'bash.exe'))
    }
  }
  return candidates
}

/**
 * First existing candidate, or `undefined` when this machine has no Git Bash.
 * @param config - normalized configuration.
 * @param env - process environment.
 * @param platform - `process.platform`.
 * @returns the resolved absolute path, when available.
 */
export function resolveBashPath(config, env = {}, platform = process.platform) {
  for (const candidate of bashCandidates(config, env, platform)) {
    if (existsSync(candidate) && isFile(candidate)) return candidate
  }
  return undefined
}

/**
 * Candidate PowerShell executables in probe order: PowerShell 7 (`pwsh`) then
 * Windows PowerShell 5.1, which is what a stock Windows install actually ships.
 * The Host's own pwsh executor resolves the same way, so a bare `pwsh` spawn is
 * a portability bug on machines without PowerShell 7.
 * @param env - process environment.
 * @param platform - `process.platform`.
 * @returns absolute candidate paths in probe order.
 */
export function pwshCandidates(env = {}, platform = process.platform) {
  const candidates = []
  const push = (entry) => {
    if (typeof entry === 'string' && entry.length > 0 && !candidates.includes(entry)) candidates.push(entry)
  }
  const separator = platform === 'win32' ? ';' : ':'
  const pathEntries = (env.PATH ?? env.Path ?? '').split(separator).filter((entry) => entry.length > 0)
  if (platform === 'win32') {
    const ext = ['.exe']
    for (const dir of pathEntries) for (const suffix of ext) push(join(dir, 'pwsh' + suffix))
  } else {
    push('/usr/bin/pwsh')
    push('/usr/local/bin/pwsh')
    push('/opt/homebrew/bin/pwsh')
    for (const dir of pathEntries) push(join(dir, 'pwsh'))
  }
  if (platform === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA === undefined ? undefined : join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps')].filter(
      (root) => typeof root === 'string',
    )
    for (const root of roots) push(join(root, 'PowerShell', '7', 'pwsh.exe'))
    for (const root of roots) push(join(root, 'pwsh.exe'))
    const systemRoot = typeof env.SystemRoot === 'string' ? env.SystemRoot : typeof env.windir === 'string' ? env.windir : 'C:\\Windows'
    push(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
    for (const dir of pathEntries) push(join(dir, 'powershell.exe'))
  }
  return candidates
}

/**
 * Resolve the PowerShell worker.
 * @param env - process environment.
 * @param platform - `process.platform`.
 * @returns `{ path, flavor }` where flavor is `pwsh` (7) or `windows-powershell` (5.1).
 */
export function resolvePwsh(env = {}, platform = process.platform) {
  for (const candidate of pwshCandidates(env, platform)) {
    if (existsSync(candidate) && isFile(candidate)) {
      const flavor = /pwsh(\.exe)?$/i.test(candidate) ? 'pwsh' : 'windows-powershell'
      return { path: candidate, flavor }
    }
  }
  return undefined
}

/**
 * Whether the standing sandbox mode lets Git Bash start at all. MSYS2 bash opens
 * named pipes during startup, and the sandbox blocks named pipes in every
 * confined mode, so a confined policy must filter the Git Bash worker out
 * instead of letting it fail on every call.
 * @param mode - the standing sandbox mode, or `undefined` when nothing confines.
 * @returns whether Git Bash is a usable worker under that mode.
 */
export function sandboxAllowsBash(mode) {
  return mode === undefined || mode === null || mode === 'danger-full-access'
}

/**
 * Resolve both workers once at boot.
 * @param config - normalized configuration.
 * @param env - process environment.
 * @param platform - `process.platform`.
 * @returns `{ bashPath, pwshPath, pwshFlavor }`.
 */
export function resolveShells(config, env = {}, platform = process.platform) {
  const pwsh = resolvePwsh(env, platform)
  return {
    bashPath: resolveBashPath(config, env, platform),
    pwshPath: pwsh?.path,
    pwshFlavor: pwsh?.flavor,
  }
}

/* ------------------------------------------------------------------ dialect */

const POSIX_PATTERNS = [
  [/(^|[\s;&|()])\$[A-Za-z_][A-Za-z0-9_]*/, 3, '$VAR'],
  [/(^|[\s;&|()])\$\{[A-Za-z_]/, 3, '${VAR}'],
  [/\$\(/, 3, '$(...)'],
  [/\|\s*(grep|sed|awk|head|tail|sort|uniq|wc|xargs|cut|tr)\b/, 4, 'posix pipe'],
  [/(^|[\s;&|])(ls|cat|rm|cp|mv|mkdir|touch|chmod|chown|ln|find|which|echo|export|source|unset|grep|sed|awk|head|tail|curl|wget|tar|zip|unzip|make|sudo|apt|brew|ssh|scp|rsync|ps|kill|df|du|env|pwd|cd)\b/, 3, 'posix command'],
  [/(^|[\s"'=])\/(?:c|d|e|f|g|h)\//i, 3, 'msys drive path'],
  [/(^|[\s"'=])~\//, 2, 'home path'],
  [/^#!\/bin\/(ba)?sh/, 4, 'shebang'],
  [/(^|[\s])\.\/[A-Za-z0-9_.-]+/, 2, 'relative executable'],
  [/\bexport\s+[A-Za-z_][A-Za-z0-9_]*=/, 3, 'export'],
]

const PWSH_PATTERNS = [
  [/\$env:[A-Za-z_]/i, 4, '$env:'],
  [/\b(Get|Set|New|Remove|Copy|Move|Test|Start|Stop|Select|Where|ForEach|Write|Read|Out|Import|Export|Invoke|Join|Split|Sort|Measure|Clear|Add|Rename|Restart|Wait)[-][A-Za-z]+/, 4, 'cmdlet'],
  [/\|?\s*(Out-Null|Out-String|Out-File|Out-Host)\b/i, 4, 'Out-*'],
  [/\b(Write-Host|Write-Output|Start-Process|Select-String|Test-Path|New-Item|Remove-Item|Get-ChildItem)\b/i, 4, 'cmdlet name'],
  [/(^|[\s"'=])[A-Za-z]:\\[A-Za-z0-9_\\ .-]*/, 3, 'drive path'],
  [/(^|[\s;&|])-[A-Za-z]{2,}\s+["'$]/, 2, 'parameter switch'],
  [/\$_(\.|\s|$)/, 3, '$_'],
  [/\.(ps1|psm1)\b/i, 3, 'ps script'],
  [/\bparam\s*\(/i, 3, 'param block'],
]

/**
 * Classify which shell dialect a command was written in, so the router can pick
 * the worker that speaks it instead of forcing one shell's syntax into another.
 * @param command - the raw command string.
 * @returns `{ dialect, confidence, scores, reasons }` where confidence is 0..1.
 */
export function classifyDialect(command) {
  const text = typeof command === 'string' ? command : ''
  const reasons = []
  let posix = 0
  let pwsh = 0
  for (const [pattern, weight, label] of POSIX_PATTERNS) {
    if (pattern.test(text)) {
      posix += weight
      reasons.push(`posix:${label}`)
    }
  }
  for (const [pattern, weight, label] of PWSH_PATTERNS) {
    if (pattern.test(text)) {
      pwsh += weight
      reasons.push(`pwsh:${label}`)
    }
  }
  const total = posix + pwsh
  if (total === 0) return { dialect: DIALECT_NEUTRAL, confidence: 0, scores: { posix, pwsh }, reasons }
  const dialect = posix === pwsh ? DIALECT_NEUTRAL : posix > pwsh ? DIALECT_POSIX : DIALECT_PWSH
  const confidence = dialect === DIALECT_NEUTRAL ? 0 : Math.abs(posix - pwsh) / total
  return { dialect, confidence: Number(confidence.toFixed(3)), scores: { posix, pwsh }, reasons }
}

/** Which route natively speaks a dialect (neutral commands run anywhere). */
export function dialectRoute(dialect) {
  if (dialect === DIALECT_POSIX) return ROUTE_GIT_BASH
  if (dialect === DIALECT_PWSH) return ROUTE_PWSH
  return undefined
}

/* ------------------------------------------------------------- translation */

const CMDLET_TO_POSIX = [
  [/^Get-ChildItem\b/i, 'ls'],
  [/^Get-Content\b/i, 'cat'],
  [/^Set-Location\b/i, 'cd'],
  [/^Remove-Item\b/i, 'rm -r'],
  [/^Copy-Item\b/i, 'cp -r'],
  [/^Move-Item\b/i, 'mv'],
  [/^Test-Path\b/i, 'test -e'],
  [/^New-Item\b/i, 'mkdir -p'],
  [/^Get-Location\b/i, 'pwd'],
  [/^Get-Command\b/i, 'which'],
  [/^Clear-Host\b/i, 'clear'],
]

const POSIX_PROGRAMS = new Set([
  'ls', 'cat', 'rm', 'cp', 'mv', 'mkdir', 'touch', 'chmod', 'ln', 'which', 'echo',
  'export', 'grep', 'sed', 'awk', 'head', 'tail', 'sort', 'uniq', 'wc', 'cut', 'tr',
  'find', 'curl', 'wget', 'tar', 'zip', 'unzip', 'make', 'git', 'node', 'npm', 'pnpm',
  'python', 'python3', 'pwd', 'cd', 'test', 'true', 'false', 'env', 'df', 'du', 'date',
])

/**
 * Windows drive path (`C:\a\b`, `E:/git`) to MSYS drive path (`/c/a/b`).
 * Only absolute Windows paths are rewritten; relative names stay untouched.
 */
function drivePathToPosix(text) {
  return text.replace(/\b([A-Za-z]):[\\/]([^\s"'`;|&)]*)/g, (_match, drive, rest) => {
    const tail = rest.replace(/\\/g, '/').replace(/\/+$/, '')
    return `/${drive.toLowerCase()}${tail.length > 0 ? '/' + tail : ''}`
  })
}

/** MSYS drive path (`/e/cc/src`) to Windows drive path (`E:\cc\src`). */
function posixPathToDrive(text) {
  return text.replace(/(^|[\s"'=])?\/([a-zA-Z])((?:\/[^\s"'`;|&)]*)?)/g, (match, lead, drive, rest) => {
    // A bare /x is ambiguous with a root-level POSIX directory; require a path segment.
    if (rest === undefined || rest.length === 0) return match
    const tail = rest.replace(/\//g, '\\')
    return `${lead ?? ''}${drive.toUpperCase()}:${tail}`
  })
}

/**
 * Translate a PowerShell-dialect command into Git Bash (MSYS) dialect.
 * Conservative: only a single simple invocation is rewritten, and the result
 * carries the confidence the router needs to decide whether to try it.
 * @param command - the raw command.
 * @returns `{ command, confidence, applied }`.
 */
export function translateToPosix(command) {
  const text = String(command ?? '').trim()
  if (text.length === 0) return { command: text, confidence: 0, applied: [] }
  if (/[|`]/.test(text) || /\r|\n/.test(text)) return { command: text, confidence: 0, applied: [] }
  const applied = []
  let body = drivePathToPosix(text)
  if (body !== text) applied.push('drive path -> /x/...')
  body = body.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_match, name) => {
    applied.push(`$env:${name} -> $${name}`)
    return `$${name}`
  })
  body = body.replace(/\s*\|\s*Out-Null\b/gi, () => {
    applied.push('Out-Null -> /dev/null')
    return ' > /dev/null'
  })
  for (const [pattern, replacement] of CMDLET_TO_POSIX) {
    const next = body.replace(pattern, replacement)
    if (next !== body) {
      applied.push(`${body.split(/\s+/)[0]} -> ${replacement}`)
      body = next
    }
  }
  body = body.replace(/\s+-Path\s+/gi, ' ').replace(/\s+-LiteralPath\s+/gi, ' ')
  body = body.replace(/\s+-ItemType\s+Directory\s+/gi, ' ')
  body = body.replace(/\s+-Force\b/gi, '')
  const confidence = applied.length === 0 ? 0 : applied.length >= 2 ? 0.8 : 0.6
  return { command: body.trim(), confidence, applied }
}

/**
 * Split a command line into words, honouring single and double quotes.
 * @param text - the command line.
 * @returns the words, quotes removed.
 */
function splitWords(text) {
  const words = []
  let current = ''
  let quote = undefined
  for (const char of text) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current.length > 0) {
        words.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (current.length > 0) words.push(current)
  return words
}

/** Map POSIX short flags onto the PowerShell parameters the cmdlet actually takes. */
function mapFlags(program, flags) {
  const params = []
  for (const flag of flags) {
    for (const letter of flag.replace(/^-+/, '')) {
      const mapped = {
        ls: { a: '-Force', R: '-Recurse', l: '', h: '', '1': '' },
        rm: { r: '-Recurse', f: '-Force', R: '-Recurse' },
        cp: { r: '-Recurse', R: '-Recurse', f: '-Force' },
        mv: { f: '-Force' },
        mkdir: { p: '-Force' },
        grep: { n: '', r: '-Recurse', R: '-Recurse' },
        test: { e: '', f: '', d: '' },
      }[program]?.[letter]
      if (mapped === undefined) return undefined
      if (mapped.length > 0 && !params.includes(mapped)) params.push(mapped)
    }
  }
  return params
}

/** Translate one simple POSIX invocation into PowerShell; `undefined` when unsure. */
function translateInvocation(words, applied) {
  const program = words[0]?.split('/').pop()?.toLowerCase()
  if (program === undefined) return undefined
  let rest = words.slice(1)
  const flags = []
  while (rest.length > 0 && /^-[A-Za-z0-9]+$/.test(rest[0])) {
    flags.push(rest[0])
    rest = rest.slice(1)
  }
  const mapped = mapFlags(program, flags)
  if (mapped === undefined) return undefined
  const path = rest.join(' ').length > 0 ? rest.join(' ') : undefined
  const drive = (value) => (value === undefined ? undefined : posixPathToDrive(value))
  const pushApplied = (from, to) => applied.push(`${from} -> ${to}`)

  switch (program) {
    case 'ls':
    case 'dir': {
      pushApplied(program, 'Get-ChildItem')
      const parts = ['Get-ChildItem', ...mapped]
      if (path !== undefined) parts.push(`-Path ${drive(path)}`)
      return parts.join(' ')
    }
    case 'cat':
    case 'type': {
      if (path === undefined) return undefined
      pushApplied(program, 'Get-Content')
      return `Get-Content ${drive(path)}`
    }
    case 'pwd': {
      pushApplied(program, 'Get-Location')
      return 'Get-Location'
    }
    case 'which': {
      if (path === undefined) return undefined
      pushApplied(program, 'Get-Command')
      return `Get-Command ${path}`
    }
    case 'echo': {
      pushApplied(program, 'Write-Output')
      return path === undefined ? 'Write-Output' : `Write-Output ${path}`
    }
    case 'rm': {
      pushApplied(program, 'Remove-Item')
      if (path === undefined) return undefined
      return ['Remove-Item', ...mapped, drive(path)].join(' ')
    }
    case 'cp':
    case 'copy': {
      if (rest.length < 2) return undefined
      pushApplied(program, 'Copy-Item')
      return ['Copy-Item', ...mapped, drive(rest[0]), drive(rest[1])].join(' ')
    }
    case 'mv':
    case 'move': {
      if (rest.length < 2) return undefined
      pushApplied(program, 'Move-Item')
      return ['Move-Item', ...mapped, drive(rest[0]), drive(rest[1])].join(' ')
    }
    case 'mkdir': {
      pushApplied(program, 'New-Item -ItemType Directory')
      if (path === undefined) return undefined
      return ['New-Item', '-ItemType', 'Directory', ...mapped, '-Path', drive(path)].join(' ')
    }
    case 'touch': {
      if (path === undefined) return undefined
      pushApplied(program, 'New-Item -ItemType File')
      return `New-Item -ItemType File -Path ${drive(path)}`
    }
    case 'cls':
    case 'clear': {
      pushApplied(program, 'Clear-Host')
      return 'Clear-Host'
    }
    case 'test': {
      // `test -e <path>` / `test -f <path>`: a file-existence probe.
      if (flags.length !== 1 || !['-e', '-f', '-d'].includes(flags[0]) || path === undefined) return undefined
      pushApplied(`test ${flags[0]}`, 'Test-Path')
      return `Test-Path ${drive(path)}`
    }
    case 'grep': {
      // grep -n PATTERN [PATH] -> Select-String -Pattern PATTERN [-Path PATH]
      if (flags.some((flag) => /[^nrR]/.test(flag.replace(/^-+/, '')))) return undefined
      if (rest.length === 0) return undefined
      const pattern = rest[0]
      const target = rest[1]
      pushApplied('grep', 'Select-String')
      const parts = ['Select-String', ...mapped, `-Pattern '${pattern}'`]
      if (target !== undefined) parts.push(`-Path ${drive(target)}`)
      return parts.join(' ')
    }
    default:
      return undefined
  }
}

/**
 * Translate a POSIX-dialect command into PowerShell dialect (native Windows
 * semantics). Conservative: it rewrites one invocation, or an `&&`/`;` chain in
 * which every segment translates cleanly. Pipelines, redirects into files and
 * multi-line scripts keep their original text with confidence 0, so the router
 * either runs them on Git Bash or reports the failure untouched.
 * @param command - the raw command.
 * @returns `{ command, confidence, applied }`.
 */
export function translateToPwsh(command) {
  const text = String(command ?? '').trim()
  if (text.length === 0) return { command: text, confidence: 0, applied: [] }
  if (/\r|\n/.test(text)) return { command: text, confidence: 0, applied: [] }
  if (/\|/.test(text) || /[<>]/.test(text)) return { command: text, confidence: 0, applied: [] }
  const segments = text.split(/\s*(?:&&|;)\s*/).filter((segment) => segment.length > 0)
  if (segments.length === 0) return { command: text, confidence: 0, applied: [] }
  const applied = []
  const translated = []
  for (const segment of segments) {
    const words = splitWords(segment)
    const result = translateInvocation(words, applied)
    if (result === undefined) {
      // One untranslatable segment makes the whole line untranslatable.
      return { command: text, confidence: 0, applied: [] }
    }
    translated.push(result)
  }
  const body = translated.join('; ')
  if (body === text) return { command: text, confidence: 0, applied: [] }
  // Environment variables and $HOME keep their POSIX spelling through the
  // program rewrite; PowerShell needs the $env: provider.
  let final = body.replace(/\$\{?HOME\}?/g, () => {
    applied.push('$HOME -> $env:USERPROFILE')
    return '$env:USERPROFILE'
  })
  final = final.replace(/(^|[\s;('"])\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (match, lead, name) => {
    if (name === 'env' || name === 'null' || name === 'true' || name === 'false' || name === 'LASTEXITCODE') return match
    applied.push(`$${name} -> $env:${name}`)
    return `${lead}$env:${name}`
  })
  if (final.includes('~/')) {
    applied.push('~/ -> $env:USERPROFILE\\')
    final = final.replace(/(^|[\s;('"])~\//g, '$1$env:USERPROFILE\\')
  }
  const confidence = applied.length >= 2 ? 0.8 : 0.6
  return { command: final.trim(), confidence, applied }
}

/**
 * Translate a command for a route, when the route does not natively speak its dialect.
 * @param route - target route id.
 * @param command - the raw command.
 * @param dialect - the classification result for that command.
 * @returns `{ command, confidence, applied, translated }`.
 */
export function translateFor(route, command, dialect) {
  const target = route === ROUTE_GIT_BASH ? DIALECT_POSIX : DIALECT_PWSH
  if (dialect === target || dialect === DIALECT_NEUTRAL) {
    return { command, confidence: 1, applied: [], translated: false }
  }
  const result = route === ROUTE_GIT_BASH ? translateToPosix(command) : translateToPwsh(command)
  return { ...result, translated: result.confidence > 0 }
}

/* ---------------------------------------------------------------- signature */

/**
 * A coarse capability signature for a command: its program plus a verb-level
 * category. The optimizer groups observations by this key instead of the full
 * command line, so two different `git status` invocations share evidence.
 * @param command - the raw command.
 * @returns a stable `program:category` key.
 */
export function commandSignature(command) {
  const text = String(command ?? '').trim().replace(/^\$\s+/, '')
  if (text.length === 0) return 'empty:empty'
  // A quoted executable path may contain spaces; everything else splits on whitespace.
  const quoted = /^"([^"]+)"/.exec(text) ?? /^'([^']+)'/.exec(text)
  const firstToken = quoted === null ? (text.split(/[\s;|&]+/)[0] ?? '') : quoted[1]
  const program = firstToken.split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase() || 'unknown'
  const categories = [
    [/^git\s+status\b/i, 'status'],
    [/^git\s+(clone|fetch|pull|push)\b/i, 'transfer'],
    [/^git\s+commit\b/i, 'commit'],
    [/^git\s+log\b/i, 'log'],
    [/^(pnpm|npm|yarn)\s+(install|i|add|ci)\b/i, 'install'],
    [/^(pnpm|npm|yarn)\s+(run|test|exec)\b/i, 'script'],
    [/^(python|python3|node|pwsh|powershell)\b/i, 'interpreter'],
    [/^(ls|dir|Get-ChildItem)\b/i, 'list'],
    [/^(cat|type|Get-Content)\b/i, 'read'],
    [/^(rm|del|Remove-Item)\b/i, 'delete'],
    [/^(cp|copy|Copy-Item|mv|move|Move-Item)\b/i, 'copy'],
    [/^(mkdir|New-Item)\b/i, 'mkdir'],
    [/^(grep|findstr|Select-String|rg)\b/i, 'grep'],
    [/^(curl|wget|Invoke-WebRequest)\b/i, 'fetch'],
  ]
  for (const [pattern, category] of categories) {
    if (pattern.test(text)) return `${program}:${category}`
  }
  return `${program}:other`
}

/** A short, log-safe rendering of a command for telemetry and tool output. */
export function previewCommand(command, limit = 160) {
  const text = String(command ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= limit) return text
  return text.slice(0, Math.max(0, limit - 3)) + '...'
}

/* ------------------------------------------------------------------ routing */

/**
 * Beta-smoothed success rate for one (signature, route) pair; the prior keeps a
 * single lucky run from outranking a long record.
 * @param stats - optimizer stats (`{ signatures: { [sig]: { [route]: {ok,fail} } } }`).
 * @param signature - signature key.
 * @param route - route id.
 * @param prior - pseudo-observations of success and failure added to the counts.
 * @returns `{ rate, ok, fail }`.
 */
export function successRate(stats, signature, route, prior = 1) {
  const cell = stats?.signatures?.[signature]?.[route]
  const ok = typeof cell?.ok === 'number' ? cell.ok : 0
  const fail = typeof cell?.fail === 'number' ? cell.fail : 0
  return { rate: (ok + prior) / (ok + fail + prior * 2), ok, fail }
}

/**
 * Rank the candidate workers for one command: capability first (a route that
 * cannot run is not a candidate), then dialect fit, then agent-identity policy,
 * then the optimizer's historical success rate. This is the ranking half of the
 * router loop; execution and verification live in the plugin.
 * @param input - the routing inputs.
 * @returns routes best-first with the score and the reasons behind it.
 */
export function scoreRoutes(input) {
  const {
    command,
    dialect,
    classification,
    isSubagent = false,
    bashAvailable = true,
    bashUnavailableReason = undefined,
    stats = undefined,
    config = DEFAULTS,
  } = input
  const signature = commandSignature(command)
  const ranked = []
  for (const route of ROUTES) {
    const reasons = []
    if (route === ROUTE_GIT_BASH && !bashAvailable) {
      ranked.push({
        route,
        score: Number.NEGATIVE_INFINITY,
        signature,
        reasons: [bashUnavailableReason ?? 'no Git Bash on this machine'],
      })
      continue
    }
    let score = 0
    const native = dialectRoute(dialect)
    if (native === route) {
      score += 40
      reasons.push(`native ${dialect}`)
    } else if (dialect === DIALECT_NEUTRAL) {
      score += 10
      reasons.push('dialect-neutral')
    } else {
      const translation = translateFor(route, command, dialect)
      if (translation.confidence >= 0.5) {
        score -= 12
        reasons.push(`translation ok (${translation.applied.join('; ')})`)
      } else {
        score -= 45
        reasons.push('wrong dialect, no safe translation')
      }
    }
    if (isSubagent && config.subagentDialect === 'native') {
      if (route === ROUTE_PWSH) {
        score += 18
        reasons.push('subagent -> native Windows')
      } else {
        score -= 12
        reasons.push('subagent avoids MSYS dialect')
      }
    } else if (!isSubagent && route === ROUTE_GIT_BASH && config.preferBashForMainAgent) {
      score += 8
      reasons.push('main agent prefers Git Bash')
    }
    const { rate, ok, fail } = successRate(stats, signature, route)
    if (ok + fail > 0) {
      const delta = Math.round((rate - 0.5) * 2 * 40)
      score += delta
      reasons.push(`history ${rate.toFixed(2)} (${ok}/${ok + fail})`)
    }
    ranked.push({ route, score, signature, reasons })
  }
  ranked.sort((a, b) => b.score - a.score)
  return { signature, classification, ranked }
}

/* ---------------------------------------------------------------- optimizer */

/**
 * Fold telemetry rows into the optimizer's statistics. Rows are counted per
 * (signature, route) attempt; the most recent failure timestamp is kept so the
 * prompt hint can say how fresh the evidence is.
 * @param rows - telemetry rows (already parsed).
 * @returns `{ version, observations, routes, signatures, generatedAt }`.
 */
export function learnFromRows(rows) {
  const signatures = {}
  const routes = {}
  let observations = 0
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    if (typeof row.route !== 'string' || !ROUTES.includes(row.route)) continue
    if (typeof row.signature !== 'string' || row.signature.length === 0) continue
    const ok = row.ok === true
    observations += 1
    routes[row.route] ??= { ok: 0, fail: 0 }
    signatures[row.signature] ??= {}
    const cell = (signatures[row.signature][row.route] ??= { ok: 0, fail: 0, avgMs: 0, samples: 0, lastFailAt: null })
    if (ok) {
      cell.ok += 1
      routes[row.route].ok += 1
    } else {
      cell.fail += 1
      routes[row.route].fail += 1
      if (typeof row.at === 'string') cell.lastFailAt = row.at
    }
    const ms = typeof row.ms === 'number' && Number.isFinite(row.ms) ? row.ms : 0
    cell.samples += 1
    cell.avgMs = Math.round(cell.avgMs + (ms - cell.avgMs) / cell.samples)
  }
  return { version: 1, observations, routes, signatures, generatedAt: new Date().toISOString() }
}

/**
 * Turn the statistics into a few short routing hints for the prompt and for
 * `shell_routes stats`. Only cells with real evidence produce a hint.
 * @param stats - optimizer stats.
 * @param options - `max` hints and a `now` timestamp for freshness wording.
 * @returns hint strings, most valuable first.
 */
export function routingHints(stats, options = {}) {
  const max = options.max ?? 4
  const now = options.now === undefined ? Date.now() : options.now
  const hints = []
  for (const [signature, perRoute] of Object.entries(stats?.signatures ?? {})) {
    const entries = ROUTES.map((route) => ({ route, ...successRate(stats, signature, route) })).filter(
      (entry) => entry.ok + entry.fail >= 2,
    )
    if (entries.length < 2) continue
    entries.sort((a, b) => b.rate - a.rate)
    const best = entries[0]
    const worst = entries[entries.length - 1]
    if (best.rate - worst.rate < 0.25) continue
    const lastFailAt = stats?.signatures?.[signature]?.[worst.route]?.lastFailAt
    const ageDays = typeof lastFailAt === 'string'
      ? Math.max(0, Math.round((now - Date.parse(lastFailAt)) / 86400000))
      : undefined
    hints.push(
      `${signature}: ${ROUTE_LABELS[best.route]} ${(best.rate * 100).toFixed(0)}% (${best.ok}/${best.ok + best.fail})` +
        `, ${ROUTE_LABELS[worst.route]} ${(worst.rate * 100).toFixed(0)}% (${worst.ok}/${worst.ok + worst.fail})` +
        (ageDays === undefined ? '' : `, last failure ${ageDays}d ago`),
    )
    if (hints.length >= max) break
  }
  return hints
}

/**
 * Classify a failed run: does it look like the command was written for the
 * other dialect (so a translated retry can help), or like a genuine failure
 * (retrying elsewhere would just burn time)?
 * @param stderr - captured stderr text.
 * @param exitCode - process exit code.
 * @returns `{ kind: 'dialect'|'failure', match }`.
 */
export function classifyFailure(stderr, exitCode) {
  if (exitCode === 0) return { kind: 'failure', match: 'exit 0' }
  const text = String(stderr ?? '')
  const dialectSignatures = [
    /is not recognized as an internal or external command/i,
    /The term '[^']+' is not recognized/i,
    /CommandNotFoundException/i,
    /ParserError/i,
    /Unexpected token/i,
    /bash: [^\n]*: command not found/i,
    /line \d+: [^\n]*: command not found/i,
    /No such file or directory/i,
    /cannot access '[^']*'/i,
    /A parameter cannot be found that matches/i,
    /Missing '\)'/i,
    /Missing expression/i,
  ]
  for (const pattern of dialectSignatures) {
    const match = pattern.exec(text)
    if (match !== null) return { kind: 'dialect', match: match[0].slice(0, 120) }
  }
  const firstLine = text.split('\n').find((line) => line.trim().length > 0)
  return { kind: 'failure', match: firstLine?.slice(0, 120) ?? '' }
}