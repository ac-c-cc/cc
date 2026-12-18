/**
 * Unit tests for dsh-shell-router's pure core.
 *
 * These run without a Harness context: dialect classification, the translation
 * layer, command signatures, the worker ranking, the telemetry optimizer, and
 * config validation. The plugin half (`lib/index.js`) is exercised by the
 * end-to-end profile run, not here.
 *
 * Run with: node --test test/core.test.mjs
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bashCandidates,
  classifyDialect,
  classifyFailure,
  commandSignature,
  DIALECT_NEUTRAL,
  DIALECT_POSIX,
  DIALECT_PWSH,
  learnFromRows,
  normalizeConfig,
  resolveUserPath,
  ROUTE_GIT_BASH,
  ROUTE_PWSH,
  routingHints,
  scoreRoutes,
  successRate,
  translateFor,
  translateToPosix,
  translateToPwsh,
  previewCommand,
} from '../lib/core.js'

/* ------------------------------------------------------------------ config */

test('normalizeConfig applies defaults and rejects unknown keys', () => {
  const config = normalizeConfig({})
  assert.equal(config.mode, 'active')
  assert.equal(config.retries, 1)
  assert.equal(config.subagentDialect, 'native')
  assert.equal(config.telemetryPath, '~/.dsh/shell-router/telemetry.jsonl')
  assert.throws(() => normalizeConfig({ nope: true }), /unknown config key "nope"/)
  assert.throws(() => normalizeConfig({ mode: 'sideways' }), /config\.mode must be/)
  assert.throws(() => normalizeConfig({ timeoutMs: 0 }), /config\.timeoutMs must be a positive finite number/)
  assert.throws(() => normalizeConfig({ timeoutMs: 900, maxTimeoutMs: 100 }), /must not exceed/)
  assert.throws(() => normalizeConfig({ bashCandidates: 'nope' }), /must be an array of strings/)
})

test('resolveUserPath expands ~ and relative paths against home', () => {
  assert.equal(resolveUserPath('~/.dsh/x.json', 'C:\\Users\\me'), 'C:\\Users\\me\\.dsh\\x.json')
  assert.equal(resolveUserPath('~', 'C:\\Users\\me'), 'C:\\Users\\me')
  assert.equal(resolveUserPath('logs/a.json', 'C:\\Users\\me'), 'C:\\Users\\me\\logs\\a.json')
  assert.equal(resolveUserPath('D:\\abs\\a.json', 'C:\\Users\\me'), 'D:\\abs\\a.json')
})

test('bashCandidates prefers explicit config, then PATH, then the git install', () => {
  const env = { Path: 'E:\\git\\Git\\cmd;C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files' }
  const candidates = bashCandidates(
    { bashPath: 'X:\\custom\\bash.exe', bashCandidates: ['Y:\\alt\\bash.exe'] },
    env,
    'win32',
  )
  assert.equal(candidates[0], 'X:\\custom\\bash.exe')
  assert.equal(candidates[1], 'Y:\\alt\\bash.exe')
  assert.ok(candidates.includes('E:\\git\\Git\\cmd\\bash.exe'))
  assert.ok(candidates.includes('C:\\Program Files\\Git\\bin\\bash.exe'))
  // Normalized config with no explicit path must not invent one.
  assert.equal(normalizeConfig({}).bashPath, undefined)
})

/* ----------------------------------------------------------------- dialect */

test('classifyDialect separates POSIX from PowerShell command lines', () => {
  const posix = classifyDialect("grep -n 'needle' src/*.ts | head -20")
  assert.equal(posix.dialect, DIALECT_POSIX)
  assert.ok(posix.confidence > 0.5)

  const pwsh = classifyDialect('Get-ChildItem -Path C:\\repo\\src -Recurse | Where-Object { $_.Length -gt 1kb }')
  assert.equal(pwsh.dialect, DIALECT_PWSH)
  assert.ok(pwsh.confidence > 0.4)

  const env = classifyDialect('$env:PORT = "3300"; Start-Process node --  app.js')
  assert.equal(env.dialect, DIALECT_PWSH)

  // `git status` runs in either shell: the classifier must not pretend it knows.
  assert.equal(classifyDialect('git status').dialect, DIALECT_NEUTRAL)
  assert.equal(classifyDialect('ls -la').dialect, DIALECT_POSIX)
  assert.equal(classifyDialect('git --version').dialect, DIALECT_NEUTRAL)
  assert.equal(classifyDialect('').dialect, DIALECT_NEUTRAL)
})

test('classifyDialect reports the evidence it used', () => {
  const result = classifyDialect('ls -la /e/cc && cat README.md')
  assert.ok(result.reasons.some((reason) => reason.startsWith('posix:')))
  assert.deepEqual(Object.keys(result.scores).sort(), ['posix', 'pwsh'])
})

/* -------------------------------------------------------------- translation */

test('translateToPosix rewrites PowerShell paths, env vars and simple cmdlets', () => {
  const direct = translateToPosix('Get-ChildItem -Path E:\\cc\\src')
  assert.equal(direct.confidence > 0, true)
  assert.match(direct.command, /^ls/)
  assert.ok(direct.applied.length > 0)

  const env = translateToPosix('Write-Output $env:PATH')
  assert.match(env.command, /\$PATH/)
  assert.ok(env.applied.some((entry) => entry.includes('$env:PATH')))

  const path = translateToPosix('Get-Content C:\\repo\\a.txt')
  assert.match(path.command, /^cat/)
  assert.match(path.command, /\/c\/repo\/a\.txt/)

  // Pipelines are not rewritten: a partly translated pipeline is worse than none.
  assert.equal(translateToPosix('Get-ChildItem | Select-Object Name').confidence, 0)
})

test('translateToPwsh rewrites POSIX commands into native Windows semantics', () => {
  const list = translateToPwsh('ls -la /e/cc')
  assert.match(list.command, /^Get-ChildItem/)
  assert.ok(list.applied.length > 0)

  const read = translateToPwsh('cat ./README.md')
  assert.match(read.command, /^Get-Content/)

  const env = translateToPwsh('echo $HOME && which git')
  assert.match(env.command, /Write-Output/)
  assert.match(env.command, /\$env:USERPROFILE|\$env:HOME/)

  const copy = translateToPwsh('cp -r a b')
  assert.match(copy.command, /^Copy-Item -Recurse/)

  // Unknown programs are left alone: guessing would be worse than failing.
  assert.equal(translateToPwsh('ffmpeg -i a.mp4 b.mp4').confidence, 0)
  // Multi-line scripts are not rewritten.
  assert.equal(translateToPwsh('cd /e/cc\nls').confidence, 0)
})

test('translateFor links a route to the translation it needs', () => {
  const native = translateFor(ROUTE_GIT_BASH, 'ls -la', DIALECT_POSIX)
  assert.equal(native.translated, false)
  assert.equal(native.confidence, 1)

  const cross = translateFor(ROUTE_PWSH, 'ls -la /e/cc', DIALECT_POSIX)
  assert.equal(cross.translated, true)
  assert.ok(cross.confidence > 0)

  const neutral = translateFor(ROUTE_PWSH, 'git status', DIALECT_NEUTRAL)
  assert.equal(neutral.translated, false)
})

/* ---------------------------------------------------------------- signature */

test('commandSignature groups observations by program and capability', () => {
  assert.equal(commandSignature('git status --short'), 'git:status')
  assert.equal(commandSignature('git status'), 'git:status')
  assert.equal(commandSignature('git log --oneline -5'), 'git:log')
  assert.equal(commandSignature('pnpm install --frozen-lockfile'), 'pnpm:install')
  assert.equal(commandSignature('"C:\\Program Files\\Git\\bin\\bash.exe" -c ls'), 'bash:other')
  assert.equal(commandSignature('ls -la'), 'ls:list')
  assert.equal(commandSignature('Get-ChildItem -Recurse'), 'get-childitem:list')
  assert.equal(commandSignature(''), 'empty:empty')
})

test('previewCommand flattens whitespace and caps its length', () => {
  assert.equal(previewCommand('  git   status\n --short '), 'git status --short')
  assert.equal(previewCommand('x'.repeat(200), 20).length, 20)
})

/* ------------------------------------------------------------- success rate */

test('successRate smooths sparse evidence instead of trusting one run', () => {
  const stats = { signatures: { 'git:status': { [ROUTE_GIT_BASH]: { ok: 9, fail: 1 } } } }
  const rate = successRate(stats, 'git:status', ROUTE_GIT_BASH)
  assert.equal(rate.ok, 9)
  assert.equal(rate.fail, 1)
  assert.ok(rate.rate > 0.7 && rate.rate < 0.95)
  // No evidence at all stays at the 0.5 prior, not 0 or 1.
  assert.equal(successRate(stats, 'git:status', ROUTE_PWSH).rate, 0.5)
})

/* ----------------------------------------------------------------- routing */

test('scoreRoutes ranks the dialect-native worker first', () => {
  const posixPlan = scoreRoutes({ command: 'ls -la', dialect: DIALECT_POSIX })
  assert.equal(posixPlan.ranked[0].route, ROUTE_GIT_BASH)
  assert.equal(posixPlan.signature, 'ls:list')

  const pwshPlan = scoreRoutes({ command: 'Get-ChildItem', dialect: DIALECT_PWSH })
  assert.equal(pwshPlan.ranked[0].route, ROUTE_PWSH)

  const noBash = scoreRoutes({ command: 'ls -la', dialect: DIALECT_POSIX, bashAvailable: false })
  assert.equal(noBash.ranked[0].route, ROUTE_PWSH)
  assert.equal(noBash.ranked.find((entry) => entry.route === ROUTE_GIT_BASH).score, Number.NEGATIVE_INFINITY)
})

test('scoreRoutes lets subagents keep native Windows semantics', () => {
  const subagent = scoreRoutes({ command: 'ls -la', dialect: DIALECT_POSIX, isSubagent: true })
  assert.equal(subagent.ranked.length, 2)
  const nativePlan = scoreRoutes({ command: 'ls -la', dialect: DIALECT_POSIX, isSubagent: false })
  assert.ok(nativePlan.ranked[0].score > subagent.ranked[0].score)
})

test('scoreRoutes folds historical success into the ranking', () => {
  const stats = {
    signatures: {
      'ls:list': {
        [ROUTE_GIT_BASH]: { ok: 0, fail: 8 },
        [ROUTE_PWSH]: { ok: 8, fail: 0 },
      },
    },
  }
  const plan = scoreRoutes({ command: 'ls -la', dialect: DIALECT_POSIX, stats })
  assert.equal(plan.ranked[0].route, ROUTE_PWSH)
  assert.ok(plan.ranked[0].reasons.some((reason) => reason.startsWith('history')))

  const noStats = scoreRoutes({ command: 'ls -la', dialect: DIALECT_POSIX })
  assert.equal(noStats.ranked[0].route, ROUTE_GIT_BASH)
})

/* --------------------------------------------------------------- optimizer */

test('learnFromRows folds telemetry into per-signature statistics', () => {
  const rows = [
    { route: ROUTE_GIT_BASH, signature: 'git:status', ok: true, ms: 100, at: '2026-01-01T00:00:00.000Z' },
    { route: ROUTE_GIT_BASH, signature: 'git:status', ok: true, ms: 300, at: '2026-01-01T00:00:01.000Z' },
    { route: ROUTE_GIT_BASH, signature: 'git:status', ok: false, ms: 200, at: '2026-02-01T00:00:00.000Z' },
    { route: ROUTE_PWSH, signature: 'git:status', ok: true, ms: 50, at: '2026-01-02T00:00:00.000Z' },
    { route: 'bogus', signature: 'git:status', ok: true },
    { route: ROUTE_PWSH, signature: '', ok: true },
    'not an object',
  ]
  const stats = learnFromRows(rows)
  assert.equal(stats.observations, 4)
  assert.deepEqual(stats.routes[ROUTE_GIT_BASH], { ok: 2, fail: 1 })
  const cell = stats.signatures['git:status'][ROUTE_GIT_BASH]
  assert.equal(cell.ok, 2)
  assert.equal(cell.fail, 1)
  assert.equal(cell.avgMs, 200)
  assert.equal(cell.lastFailAt, '2026-02-01T00:00:00.000Z')
})

test('routingHints only speak up when one worker is clearly better', () => {
  const stats = learnFromRows(
    Array.from({ length: 10 }, (_, index) => ({
      route: ROUTE_GIT_BASH,
      signature: 'git:status',
      ok: index < 9,
      ms: 100,
      at: '2026-03-01T00:00:00.000Z',
    })).concat(
      Array.from({ length: 10 }, () => ({ route: ROUTE_PWSH, signature: 'git:status', ok: false, ms: 100, at: '2026-03-02T00:00:00.000Z' })),
    ),
  )
  const hints = routingHints(stats, { now: Date.parse('2026-03-10T00:00:00.000Z') })
  assert.equal(hints.length, 1)
  assert.match(hints[0], /git:status/)
  assert.match(hints[0], /Git Bash/)

  const thin = learnFromRows([{ route: ROUTE_GIT_BASH, signature: 'ls:list', ok: true, ms: 10 }])
  assert.deepEqual(routingHints(thin), [])
})

/* ------------------------------------------------------- failure classification */

test('classifyFailure tells dialect mismatches apart from real failures', () => {
  const notRecognized = classifyFailure("'grep' is not recognized as an internal or external command", 1)
  assert.equal(notRecognized.kind, 'dialect')

  const parser = classifyFailure("ParserError: Unexpected token ')' in expression or statement.", 1)
  assert.equal(parser.kind, 'dialect')

  const bashMissing = classifyFailure('bash: line 1: foo: command not found', 127)
  assert.equal(bashMissing.kind, 'dialect')

  const real = classifyFailure('error TS2304: Cannot find name "x".', 2)
  assert.equal(real.kind, 'failure')
  assert.equal(real.match, 'error TS2304: Cannot find name "x".')

  assert.equal(classifyFailure('', 0).kind, 'failure')
})