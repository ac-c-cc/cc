/**
 * dsh-shell-router — host half.
 *
 * Turns two shell workers into one routed tool: a `bash` model-facing tool that
 * classifies the command's dialect, ranks the workers (Git Bash vs PowerShell)
 * by capability, dialect fit, agent identity and historical success, executes
 * the winner, verifies the result, and degrades to the other worker with a
 * translated command when the failure looks like a dialect mismatch. Every
 * attempt is appended to a telemetry log that the optimizer folds back into the
 * ranking and into a dynamic system-prompt section.
 *
 * @module dsh-shell-router
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import {
  classifyDialect,
  classifyFailure,
  commandSignature,
  DIALECT_NEUTRAL,
  DIALECT_POSIX,
  DIALECT_PWSH,
  learnFromRows,
  normalizeConfig,
  previewCommand,
  resolveShells,
  resolveUserPath,
  sandboxAllowsBash,
  ROUTE_GIT_BASH,
  ROUTE_LABELS,
  ROUTE_PWSH,
  routingHints,
  scoreRoutes,
  successRate,
  translateFor,
} from './core.js'

export const name = 'shell-router'
export const inject = ['tools', 'systemPrompt']

const TOOL_NAME = 'bash'
const ROUTES_TOOL_NAME = 'shell_routes'
const TELEMETRY_TAIL = 2000
const TELEMETRY_ROTATE_BYTES = 2 * 1024 * 1024
const KILL_GRACE_MS = 1500

/**
 * Compile the implicit parameter map into the JSON Schema a registry-ready tool
 * definition carries (the same shape the first-party `defineTool` helper
 * produces, without depending on a Harness package).
 * @param spec - per-property parameter definitions.
 * @returns an object-rooted JSON Schema.
 */
function compileParameters(spec) {
  const properties = {}
  const required = []
  for (const [key, entry] of Object.entries(spec)) {
    const node = { type: entry.type }
    if (entry.description !== undefined) node.description = entry.description
    if (entry.enum !== undefined) node.enum = [...entry.enum]
    properties[key] = node
    if (entry.required === true) required.push(key)
  }
  return { type: 'object', properties, ...(required.length > 0 ? { required } : {}) }
}

/** Build a registry-ready tool definition from a typed spec. */
function tool(options) {
  return {
    name: options.name,
    description: options.description,
    parameters: compileParameters(options.parameters),
    output: { schema: options.output.schema, render: options.output.render },
    execute: options.execute,
  }
}

/** Human-facing one-liner for a route attempt. */
function attemptLabel(attempt) {
  const label = ROUTE_LABELS[attempt.route] ?? attempt.route
  const parts = [label]
  if (attempt.translated) parts.push(`已翻译${attempt.applied.length > 0 ? `（${attempt.applied.join('；')}）` : ''}`)
  if (attempt.timedOut) parts.push('超时')
  if (attempt.aborted === true) parts.push('已取消')
  if (attempt.killUnconfirmed === true) parts.push('进程可能仍在运行')
  parts.push(attempt.spawnError === undefined ? `退出码 ${attempt.exitCode ?? 'null'}` : `启动失败：${attempt.spawnError}`)
  parts.push(`${attempt.ms}ms`)
  return parts.join(' · ')
}

/** Append one line to a text file, creating its directory first. */
function appendLine(path, line) {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, line + '\n', 'utf8')
}

/** Read the last `limit` newline-delimited JSON rows from a (possibly large) file. */
function readTailRows(path, limit) {
  if (!existsSync(path)) return []
  const size = statSync(path).size
  const text = readFileSync(path, 'utf8')
  const rows = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      rows.push(JSON.parse(trimmed))
    } catch {
      // A torn write or hand edit costs one row, never the optimizer run.
    }
  }
  return rows.slice(-limit)
}

/** Validate a loaded optimizer state; a corrupt file must not stop the plugin. */
function sanitizeState(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const routes = raw.routes !== null && typeof raw.routes === 'object' ? raw.routes : {}
  const signatures = raw.signatures !== null && typeof raw.signatures === 'object' ? raw.signatures : {}
  return {
    version: 1,
    observations: typeof raw.observations === 'number' ? raw.observations : 0,
    routes,
    signatures,
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : new Date().toISOString(),
    sizeHint: sizeOfState(raw),
  }
}

function sizeOfState(raw) {
  try {
    return JSON.stringify(raw).length
  } catch {
    return 0
  }
}

/**
 * Mount the router: one model-facing `bash` tool, one inspection tool, and a
 * dynamic prompt section that carries the optimizer's current advice.
 * @param ctx - plugin context carrying `tools` and `systemPrompt`.
 * @param rawConfig - profile configuration for this row.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const home = homedir()
  const telemetryPath = resolveUserPath(config.telemetryPath, home)
  const statePath = resolveUserPath(config.statePath, home)
  const shells = resolveShells(config, process.env, process.platform)
  const bashPath = shells.bashPath
  const pwshPath = shells.pwshPath
  const pwshFlavor = shells.pwshFlavor

  const state = { stats: sanitizeState(safeReadJson(statePath)), sinceOptimize: 0, lastError: undefined }
  const telemetry = { written: 0 }

  function log(message) {
    if (!config.log) return
    // The host captures console output into the profile log.
    console.log('[shell-router] ' + message)
  }

  function safeReadJson(path) {
    try {
      if (!existsSync(path)) return undefined
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      state.lastError = `state 读取失败：${error instanceof Error ? error.message : String(error)}`
      return undefined
    }
  }

  /** Persist the optimizer statistics atomically (tmp + rename). */
  function saveState(next) {
    try {
      mkdirSync(dirname(statePath), { recursive: true })
      const tmp = `${statePath}.tmp`
      writeFileSync(tmp, JSON.stringify({ ...next, sizeHint: undefined }, undefined, 2) + '\n', 'utf8')
      renameSync(tmp, statePath)
    } catch (error) {
      state.lastError = `state 写入失败：${error instanceof Error ? error.message : String(error)}`
    }
  }

  /** Fold the newest telemetry rows into the ranking statistics. */
  function optimize(reason) {
    const rows = readTailRows(telemetryPath, TELEMETRY_TAIL)
    state.stats = learnFromRows(rows)
    state.sinceOptimize = 0
    saveState(state.stats)
    log(`optimize(${reason}): ${state.stats.observations} 条观测，${Object.keys(state.stats.signatures).length} 个命令签名`)
    return state.stats
  }

  if (state.stats === undefined) optimize('startup')

  /** Record one routing attempt and refresh the optimizer on its cadence. */
  function record(row) {
    if (config.mode === 'off') return
    try {
      appendLine(telemetryPath, JSON.stringify(row))
      telemetry.written += 1
      if (telemetry.written % 20 === 0 && existsSync(telemetryPath) && statSync(telemetryPath).size > TELEMETRY_ROTATE_BYTES) {
        renameSync(telemetryPath, `${telemetryPath}.1`)
      }
    } catch (error) {
      state.lastError = `遥测写入失败：${error instanceof Error ? error.message : String(error)}`
    }
    state.sinceOptimize += 1
    if (state.sinceOptimize >= config.optimizeEvery) optimize('cadence')
  }

  /** The standing sandbox policy for this call, when the composition confines commands. */
  function sandboxPolicyFor(session) {
    const policyService = ctx.get('sandboxPolicy')
    if (policyService === undefined || policyService === null) return undefined
    try {
      return policyService.resolve(session === undefined ? {} : { session })
    } catch {
      return undefined
    }
  }

  /**
   * Build the exact argv for one attempt. Both workers use an absolute
   * executable: Git Bash so it does not depend on PATH, and PowerShell because
   * `pwsh` 7 is absent on a stock Windows box — the sandbox runner cannot
   * resolve a bare program name either.
   */
  function argvFor(route, command) {
    if (route === ROUTE_GIT_BASH) {
      if (bashPath === undefined) return undefined
      return config.loginShell ? [bashPath, '-l', '-c', command] : [bashPath, '-c', command]
    }
    if (pwshPath === undefined) return undefined
    if (pwshFlavor === 'windows-powershell') {
      return [pwshPath, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]
    }
    return [pwshPath, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]
  }

  /**
   * Kill a child and its tree. A Git Bash child is a Cygwin process, and both
   * `child.kill()` and a polite signal routinely leave it running; `taskkill
   * /F /T` ends the tree in ~100ms, so it runs first and `child.kill` is only
   * the fallback for non-Windows platforms.
   * @param child - the spawned child process.
   */
  function killTree(child) {
    const pid = typeof child.pid === 'number' ? child.pid : undefined
    if (process.platform === 'win32' && pid !== undefined) {
      try {
        execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' })
      } catch {
        // The process may already be gone, or taskkill may refuse a dead pid.
      }
    }
    try {
      child.kill('SIGKILL')
    } catch {}
  }

  /**
   * Run one command on one worker with bounded output, a deadline, and abort
   * support. Resolves for every outcome (including spawn failures) so the
   * router can always decide the next step.
   */
  async function runOnce(options) {
    const startedAt = Date.now()
    const argv = argvFor(options.route, options.command)
    if (argv === undefined) {
      return {
        route: options.route,
        argv: [],
        exitCode: null,
        stdout: '',
        stderr: `没有可用的 ${ROUTE_LABELS[options.route]}：未找到对应可执行文件`,
        timedOut: false,
        spawnError: 'no-worker',
        ms: 0,
        sandbox: undefined,
      }
    }
    let spawnArgv = argv
    let sandbox
    const policy = options.policy ?? sandboxPolicyFor(options.session)
    if (policy !== undefined && policy.mode !== 'danger-full-access') {
      const sandboxService = ctx.get('sandbox')
      if (sandboxService === undefined || typeof sandboxService.confine !== 'function') {
        return {
          route: options.route,
          argv,
          exitCode: null,
          stdout: '',
          stderr: `sandbox 策略为 ${policy.mode}，但没有可用的 ctx.sandbox：拒绝在未隔离的情况下执行`,
          timedOut: false,
          spawnError: 'sandbox-unavailable',
          ms: Date.now() - startedAt,
          sandbox: undefined,
        }
      }
      try {
        const prepared = await sandboxService.confine(argv, { ...policy, mode: policy.mode })
        spawnArgv = prepared.argv
        sandbox = { mode: policy.mode, enforcement: prepared.enforcement }
      } catch (error) {
        return {
          route: options.route,
          argv,
          exitCode: null,
          stdout: '',
          stderr: `sandbox confine 失败：${error instanceof Error ? error.message : String(error)}`,
          timedOut: false,
          spawnError: 'sandbox-confine-failed',
          ms: Date.now() - startedAt,
          sandbox: undefined,
        }
      }
    }

    const maxBytes = options.maxOutputBytes
    const child = spawn(spawnArgv[0], spawnArgv.slice(1), {
      cwd: options.cwd,
      env: process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let truncated = false
    let timedOut = false
    let aborted = false
    let settled = false
    let killRequestedAt = undefined
    let killUnconfirmed = false
    let settleOutcome
    let watchdog
    const requestKill = () => {
      if (killRequestedAt !== undefined) return
      killRequestedAt = Date.now()
      killTree(child)
    }
    const timer = setTimeout(() => {
      timedOut = true
      requestKill()
    }, options.timeoutMs)
    timer.unref?.()
    const onAbort = () => {
      aborted = true
      requestKill()
    }
    if (options.signal !== undefined) {
      if (options.signal.aborted === true) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
    const collect = (target, chunk) => {
      const text = chunk.toString('utf8')
      if (target.length >= maxBytes) {
        truncated = true
        return target
      }
      const room = maxBytes - target.length
      if (text.length > room) {
        truncated = true
        return target + text.slice(0, room)
      }
      return target + text
    }
    child.stdout?.on('data', (chunk) => {
      stdout = collect(stdout, chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr = collect(stderr, chunk)
    })

    const outcome = await new Promise((resolve) => {
      settleOutcome = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (watchdog !== undefined) clearInterval(watchdog)
        if (options.signal !== undefined) options.signal.removeEventListener?.('abort', onAbort)
        resolve(value)
      }
      child.on('error', (error) => {
        settleOutcome({ exitCode: null, signal: null, spawnError: error.code ?? error.message })
      })
      // `exit` settles first in practice; `close` waits for the stdio pipes, and
      // a killed Cygwin child can leave those open. Either one ends the call.
      child.on('exit', (code, signal) => {
        settleOutcome({ exitCode: typeof code === 'number' ? code : null, signal: signal ?? null, spawnError: undefined })
      })
      child.on('close', (code, signal) => {
        settleOutcome({ exitCode: typeof code === 'number' ? code : null, signal: signal ?? null, spawnError: undefined })
      })
    })
    // A kill the OS never confirms must not hold the tool call open: the session
    // would wait forever and the user's cancel would queue behind it. The
    // watchdog runs only once a kill was requested, and reports honestly.
    watchdog = setInterval(() => {
      if (settled || killRequestedAt === undefined) return
      if (Date.now() - killRequestedAt < KILL_GRACE_MS + 3500) return
      killUnconfirmed = true
      settleOutcome({ exitCode: null, signal: 'kill-unconfirmed', spawnError: undefined })
    }, 500)
    watchdog.unref?.()
    return {
      route: options.route,
      argv,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      stdout,
      stderr,
      truncated,
      timedOut,
      aborted,
      killUnconfirmed,
      spawnError: outcome.spawnError,
      ms: Date.now() - startedAt,
      sandbox,
    }
  }

  /** A tool-execution context tells the router which agent is asking. */
  function identityOf(exec) {
    const session = exec?.agent?.session
    const depth = typeof session?.delegationDepth === 'number'
      ? session.delegationDepth
      : typeof exec?.agent?.delegationDepth === 'number' ? exec.agent.delegationDepth : 0
    const subagent = depth > 0 || session?.origin === 'subagent'
    return {
      subagent,
      sessionId: typeof session?.id === 'string' ? session.id : undefined,
      depth,
    }
  }

  /**
   * The router loop: rank → execute → verify → degrade. Returns the attempts and
   * the final result; every attempt is recorded for the optimizer.
   */
  async function routeCommand(input) {
    const identity = identityOf(input.exec)
    const session = input.exec?.agent?.session
    const policy = sandboxPolicyFor(session)
    // Capability filter, not just availability: MSYS2 bash opens named pipes at
    // startup, and a confined sandbox blocks those, so Git Bash is not a
    // candidate there and POSIX commands go to PowerShell through translation.
    const confinedMode = policy !== undefined && policy.mode !== undefined && !sandboxAllowsBash(policy.mode) ? policy.mode : undefined
    const bashAvailability = {
      available: bashPath !== undefined && confinedMode === undefined,
      reason: bashPath === undefined
        ? 'no Git Bash on this machine'
        : confinedMode === undefined
          ? undefined
          : `Git Bash cannot start under the ${confinedMode} sandbox (MSYS needs named pipes)`,
    }
    const classification = input.dialectOverride === undefined
      ? classifyDialect(input.command)
      : { dialect: input.dialectOverride, confidence: 1, scores: { posix: 0, pwsh: 0 }, reasons: ['explicit'] }
    const plan = scoreRoutes({
      command: input.command,
      dialect: classification.dialect,
      classification,
      isSubagent: identity.subagent,
      bashAvailable: bashAvailability.available,
      bashUnavailableReason: bashAvailability.reason,
      stats: state.stats,
      config,
    })
    plan.bashCapability = bashAvailability
    const queue = config.mode === 'active' ? plan.ranked.filter((entry) => Number.isFinite(entry.score)) : plan.ranked.filter((entry) => entry.route === ROUTE_PWSH)
    if (queue.length === 0) {
      return { attempts: [], final: undefined, plan, classification, identity, error: '没有可用 worker' }
    }
    const maxAttempts = Math.max(1, Math.min(config.retries + 1, queue.length))
    const attempts = []
    for (let index = 0; index < maxAttempts; index += 1) {
      const candidate = queue[index]
      const translation = translateFor(candidate.route, input.command, classification.dialect)
      const command = translation.confidence > 0 ? translation.command : input.command
      const result = await runOnce({
        route: candidate.route,
        command,
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
        maxOutputBytes: config.maxOutputBytes,
        signal: input.exec?.signal,
        session,
        policy,
      })
      const ok = result.exitCode === 0
      const attempt = {
        ...result,
        ok,
        command,
        translated: translation.confidence > 0 && translation.command !== input.command,
        applied: translation.applied,
        fallback: index > 0,
        score: candidate.score,
        reasons: candidate.reasons,
      }
      attempts.push(attempt)
      record({
        at: new Date().toISOString(),
        session: identity.sessionId ?? null,
        subagent: identity.subagent,
        route: candidate.route,
        dialect: classification.dialect,
        signature: plan.signature,
        ok,
        exitCode: result.exitCode,
        timedOut: result.timedOut === true,
        aborted: result.aborted === true,
        killUnconfirmed: result.killUnconfirmed === true,
        spawnError: result.spawnError ?? null,
        translated: attempt.translated,
        fallback: attempt.fallback,
        mode: config.mode,
        ms: result.ms,
        command: previewCommand(input.command),
      })
      if (ok) return { attempts, final: attempt, plan, classification, identity }
      if (input.allowFallback === false) return { attempts, final: attempt, plan, classification, identity }
      const failure = classifyFailure(result.stderr, result.exitCode)
      const remaining = index + 1 < maxAttempts
      // Retry only when a different shell could plausibly change the outcome:
      // the failure looks dialect-shaped, or we were forced into a shell that
      // does not speak this command's dialect. A genuine failure of a
      // dialect-neutral command (a test that exited 3) is not retried, so its
      // exit code reaches the caller unchanged.
      const foreignShell = classification.dialect !== DIALECT_NEUTRAL && dialectRouteOf(candidate.route) !== classification.dialect
      const worthRetry = remaining && (failure.kind === 'dialect' || foreignShell)
      if (!worthRetry) break
      log(`degrade: ${candidate.route} 失败（${failure.kind}: ${failure.match}）→ 尝试其它 worker`)
    }
    return { attempts, final: attempts[attempts.length - 1], plan, classification, identity }
  }

  function dialectRouteOf(route) {
    if (route === ROUTE_GIT_BASH) return DIALECT_POSIX
    if (route === ROUTE_PWSH) return DIALECT_PWSH
    return undefined
  }

  /** Render one routed run for the model: the trace first, then the output tail. */
  function renderRun(outcome, options = {}) {
    const lines = []
    const first = outcome.final
    if (first === undefined) {
      lines.push(`shell-router 未能执行：${outcome.error ?? '未知原因'}`)
      return lines.join('\n')
    }
    const trace = outcome.attempts.map((attempt, index) => `${index + 1}. ${attemptLabel(attempt)}`).join('\n')
    const winner = ROUTE_LABELS[first.route] ?? first.route
    const dialectText = outcome.classification.dialect === DIALECT_NEUTRAL
      ? '方言中性'
      : `${outcome.classification.dialect} 方言（把握 ${(outcome.classification.confidence * 100).toFixed(0)}%）`
    lines.push(`路由：${winner} · ${dialectText} · 签名 ${outcome.plan.signature}`)
    const capability = outcome.plan.bashCapability
    if (capability !== undefined && capability.available === false && capability.reason !== undefined) {
      lines.push(`能力过滤：${capability.reason}${outcome.final.route === ROUTE_PWSH ? '；已改由 PowerShell 执行' : ''}`)
    }
    lines.push(`过程：\n${trace}`)
    lines.push(`命令：${previewCommand(first.command, 400)}`)
    if (first.stdout.length > 0) lines.push(`stdout:\n${first.stdout.replace(/\s+$/, '')}`)
    if (first.stderr.length > 0) lines.push(`stderr:\n${first.stderr.replace(/\s+$/, '')}`)
    if (first.truncated === true) lines.push(`（输出已截断至 ${config.maxOutputBytes} 字节）`)
    if (first.sandbox !== undefined) lines.push(`沙箱：${first.sandbox.mode}${first.sandbox.enforcement === undefined ? '' : `（${String(first.sandbox.enforcement)}）`}`)
    if (first.spawnError !== undefined) lines.push(`启动错误：${first.spawnError}`)
    if (first.killUnconfirmed === true) {
      lines.push(`警告：进程（pid 已随 taskkill 发出）在宽限期内未确认退出，可能仍在后台运行；请用任务管理器或 \`taskkill /F /PID <pid>\` 收尾。`)
    }
    if (first.aborted === true) lines.push('（调用被取消：已请求终止进程树）')
    lines.push(first.ok ? `[exit code: 0]` : first.timedOut === true ? `[timeout]` : first.aborted === true ? `[aborted]` : `[exit code: ${first.exitCode ?? 'null'}]`)
    return lines.join('\n')
  }

  const bashTool = tool({
    name: TOOL_NAME,
    description:
      'Run a shell command through the dialect router. POSIX/Git Bash commands (pipes, $VAR, /c/... paths, ls/cat/git) run in Git Bash; PowerShell-native commands run in PowerShell; a failure that looks like a dialect mismatch is retried on the other worker with a translated command. Prefer this over `pwsh` whenever the command line is POSIX-style, and pass `dialect` when the classification would be ambiguous. The result always names the worker that ran, so a wrong guess is visible.',
    parameters: {
      command: { type: 'string', required: true, description: 'The command line to run.' },
      cwd: { type: 'string', description: 'Working directory; defaults to the session working directory.' },
      timeoutMs: { type: 'number', description: 'Per-attempt deadline in milliseconds (capped by the profile config).' },
      dialect: {
        type: 'string',
        enum: ['auto', 'posix', 'pwsh'],
        description: 'Force the command dialect instead of classifying it. Defaults to "auto".',
      },
      fallback: {
        type: 'boolean',
        description: 'Retry on the other worker when the first attempt fails in a dialect-shaped way. Defaults to true.',
      },
      run_in_background: {
        type: 'boolean',
        description: 'Not supported here: this tool is foreground-only and enforces timeoutMs. Use the `pwsh` tool for background jobs, or terminal_open + terminal_send.',
      },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: value }]
      },
    },
    async execute(args, exec) {
      const command = String(args?.command ?? '').trim()
      if (command.length === 0) return 'shell-router: command 不能为空'
      // This tool always runs in the foreground with a deadline. A model asking
      // for background execution must be told, not silently downgraded into a
      // blocking call whose cancel cannot land (that hung a session once).
      if (args?.run_in_background === true) {
        return [
          'shell-router: 不支持后台执行（run_in_background）。',
          'bash 工具是前台执行 + 超时截断：长任务会一直占住本轮，直到超时或你取消。',
          '要后台跑请改用 `pwsh` 工具的 run_in_background 参数，或先 `terminal_open` 再 `terminal_send`；',
          '也可以把命令拆短（例如先写成脚本再分次调用）。',
        ].join('\n')
      }
      const cwd = typeof args?.cwd === 'string' && args.cwd.length > 0 ? args.cwd : undefined
      const timeoutMs = Math.min(
        typeof args?.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : config.timeoutMs,
        config.maxTimeoutMs,
      )
      const dialectOverride = args?.dialect === 'posix' ? DIALECT_POSIX : args?.dialect === 'pwsh' ? DIALECT_PWSH : undefined
      const outcome = await routeCommand({
        command,
        cwd,
        timeoutMs,
        dialectOverride,
        allowFallback: args?.fallback !== false,
        exec,
      })
      return renderRun(outcome)
    },
  })

  const routesTool = tool({
    name: ROUTES_TOOL_NAME,
    description:
      'Inspect or reset the shell router’s learned routing table. `stats` shows per-signature success rates for Git Bash and PowerShell plus the current hints; `explain` re-runs the ranking for one command without executing it; `reset` clears the learned state (telemetry log is kept).',
    parameters: {
      action: { type: 'string', required: true, enum: ['stats', 'explain', 'reset'], description: 'What to report or do.' },
      command: { type: 'string', description: 'For `explain`: the command line to rank workers for.' },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: value }]
      },
    },
    async execute(args) {
      const action = String(args?.action ?? 'stats')
      if (action === 'reset') {
        state.stats = { version: 1, observations: 0, routes: {}, signatures: {}, generatedAt: new Date().toISOString() }
        state.sinceOptimize = 0
        saveState(state.stats)
        return '已清空路由学习状态（历史遥测仍保留在日志里，下次 optimize 会重新读写；想彻底重置请同时删除遥测文件）。'
      }
      if (action === 'explain') {
        const command = String(args?.command ?? '').trim()
        if (command.length === 0) return 'explain 需要 command 参数。'
        const classification = classifyDialect(command)
        const policy = sandboxPolicyFor(undefined)
        const confinedMode = policy !== undefined && policy.mode !== undefined && !sandboxAllowsBash(policy.mode) ? policy.mode : undefined
        const capability = {
          available: bashPath !== undefined && confinedMode === undefined,
          reason: bashPath === undefined
            ? 'no Git Bash on this machine'
            : confinedMode === undefined
              ? undefined
              : `Git Bash cannot start under the ${confinedMode} sandbox (MSYS needs named pipes)`,
        }
        const plan = scoreRoutes({
          command,
          dialect: classification.dialect,
          classification,
          isSubagent: false,
          bashAvailable: capability.available,
          bashUnavailableReason: capability.reason,
          stats: state.stats,
          config,
        })
        return [
          `命令：${previewCommand(command, 200)}`,
          `方言：${classification.dialect}（把握 ${(classification.confidence * 100).toFixed(0)}%；${classification.reasons.join(', ') || '无信号'}）`,
          `签名：${plan.signature}`,
          ...plan.ranked.map((entry, index) => `  ${index + 1}. ${ROUTE_LABELS[entry.route]} 得分 ${entry.score} — ${entry.reasons.join('；')}`),
          `Git Bash：${bashPath ?? '未找到'}${capability.reason === undefined ? '' : `（当前不可用：${capability.reason}）`}`,
          `PowerShell：${pwshPath ?? '未找到'}${pwshFlavor === undefined ? '' : `（${pwshFlavor}）`}`,
        ].join('\n')
      }
      const stats = state.stats ?? optimize('stats')
      const hints = routingHints(stats)
      const rows = []
      for (const [signature, perRoute] of Object.entries(stats.signatures ?? {})) {
        const cells = [ROUTE_GIT_BASH, ROUTE_PWSH].map((route) => {
          const { rate, ok, fail } = successRate(stats, signature, route)
          return `${ROUTE_LABELS[route]} ${(rate * 100).toFixed(0)}% (${ok}/${ok + fail})`
        })
        rows.push(`  ${signature}: ${cells.join(' · ')}`)
      }
      rows.sort()
      return [
        `观测 ${stats.observations ?? 0} 条，签名 ${Object.keys(stats.signatures ?? {}).length} 个，生成于 ${stats.generatedAt ?? '未知'}`,
        `Git Bash：${bashPath ?? '未找到'}｜PowerShell：${pwshPath ?? '未找到'}${pwshFlavor === undefined ? '' : `（${pwshFlavor}）`}｜模式 ${config.mode}`,
        rows.length === 0 ? '  （还没有历史：先跑几条命令，或把 optimizeEvery 调小）' : rows.slice(0, 25).join('\n'),
        hints.length === 0 ? '提示：暂无明显更优组合（两路由差距不足 25%）' : `提示：\n${hints.map((hint) => '  - ' + hint).join('\n')}`,
        state.lastError === undefined ? '' : `注意：${state.lastError}`,
      ]
        .filter((line) => line.length > 0)
        .join('\n')
    },
  })

  ctx.tools.register(bashTool)
  ctx.tools.register(routesTool)

  /** Prompt text: static contract plus the optimizer's freshest advice. */
  function promptText() {
    const hints = routingHints(state.stats ?? {}, { max: 3 })
    const lines = [
      '## Shell routing (dsh-shell-router)',
      bashPath === undefined
        ? 'Git Bash was not found on this machine: use the `pwsh` tool; POSIX syntax must be translated by hand.'
        : `Git Bash: \`${bashPath}\`. The \`bash\` tool routes each command to the worker that speaks its dialect (Git Bash for POSIX, PowerShell for native Windows), translates when it must, and retries on the other worker when a failure looks like a dialect mismatch. Prefer \`bash\` for POSIX command lines and \`pwsh\` for native Windows tooling; read the "路由：" line of a result to see who actually ran.`,
    ]
    if (hints.length > 0) lines.push('Learned routing hints:\n' + hints.map((hint) => '- ' + hint).join('\n'))
    return lines.join('\n')
  }

  try {
    ctx.systemPrompt.section({
      name: 'tool:shell-router',
      order: ctx.systemPrompt.getSectionOrder('TOOL_BASH') + 1,
      text: promptText,
    })
  } catch (error) {
    log(`prompt section 注册失败：${error instanceof Error ? error.message : String(error)}`)
  }

  log(
    `ready: mode=${config.mode} gitBash=${bashPath ?? 'missing'} telemetry=${telemetryPath} 观测=${state.stats?.observations ?? 0}`,
  )
}