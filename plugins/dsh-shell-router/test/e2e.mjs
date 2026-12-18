/**
 * End-to-end harness for dsh-shell-router: mounts the plugin on stand-in
 * contexts (no Harness, no model) and runs real Git Bash and PowerShell commands
 * through the routed tool, including a forced dialect mismatch that must degrade
 * to the other worker, and a confined-sandbox context where the Git Bash worker
 * must be filtered out by capability.
 *
 * Run with: node test/e2e.mjs
 */
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, inject, name as pluginName } from '../lib/index.js'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-shell-router-e2e-'))
const telemetryPath = join(sandbox, 'telemetry.jsonl')
const statePath = join(sandbox, 'state.json')

/**
 * Build a stand-in plugin context.
 * @param options.sandboxMode - standing sandbox mode to report, when confining.
 */
function makeContext(options = {}) {
  const tools = new Map()
  const sections = []
  const confined = []
  const ctx = {
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`)
        tools.set(definition.name, definition)
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
      getSectionOrder(key) {
        return { TOOL_BASH: 1000 }[key] ?? 5000
      },
    },
    get(name) {
      if (name === 'sandboxPolicy' && options.sandboxMode !== undefined) {
        return { resolve: () => ({ mode: options.sandboxMode, workspaceRoot: process.cwd() }) }
      }
      if (name === 'sandbox' && options.sandboxMode !== undefined) {
        return {
          confine: async (argv) => {
            confined.push(argv)
            return { argv, enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
          },
        }
      }
      return undefined
    },
  }
  return { ctx, tools, sections, confined }
}

const failures = []
const check = (label, condition, detail) => {
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures.push(`${label}: ${detail}`)
  console.log(`  FAIL ${label}${detail === undefined ? '' : ` -> ${detail}`}`)
}

console.log('plugin:', pluginName, 'inject:', inject.join(','))

/* ------------------------------------------------ unconfined context (direct) */

const primary = makeContext()
apply(primary.ctx, { telemetryPath, statePath, optimizeEvery: 1, timeoutMs: 60000, log: false })

const bash = primary.tools.get('bash')
const routes = primary.tools.get('shell_routes')
check('registered bash tool', bash !== undefined)
check('registered shell_routes tool', routes !== undefined)
check('bash schema requires command', bash?.parameters?.required?.includes('command') === true)
check('bash schema exposes fallback switch', bash?.parameters?.properties?.fallback?.type === 'boolean')
check('prompt section registered', primary.sections.length === 1 && primary.sections[0].name === 'tool:shell-router')
const prompt = typeof primary.sections[0]?.text === 'function' ? primary.sections[0].text() : primary.sections[0]?.text
check('prompt names Git Bash', typeof prompt === 'string' && /Git Bash/.test(prompt), String(prompt).slice(0, 120))

// 1. A POSIX command line must run in Git Bash.
const posixRun = await bash.execute({ command: 'echo hello-from-bash && uname -s' }, {})
console.log('--- posix run ---\n' + posixRun)
check('posix run routed to Git Bash', /路由：Git Bash/.test(posixRun), posixRun.split('\n')[0])
check('posix run exited 0', /\[exit code: 0\]/.test(posixRun))
check('posix run produced MSYS output', /MINGW/i.test(posixRun), posixRun)

// 2. A PowerShell-native command line must run in PowerShell, not be mis-fed to bash.
const pwshRun = await bash.execute({ command: 'Get-ChildItem -Path $env:USERPROFILE -Name | Select-Object -First 2' }, {})
console.log('--- pwsh run ---\n' + pwshRun)
check('pwsh run routed to PowerShell', /路由：PowerShell/.test(pwshRun), pwshRun.split('\n')[0])
check('pwsh run exited 0', /\[exit code: 0\]/.test(pwshRun))

// 3. A forced wrong dialect must fail on the first worker and degrade to the other.
const degraded = await bash.execute({ command: 'Get-ChildItem -Path $env:USERPROFILE -Name', dialect: 'posix' }, {})
console.log('--- degraded run ---\n' + degraded)
check('degraded run shows two attempts', /1\. Git Bash/.test(degraded) && /2\. PowerShell/.test(degraded), degraded.split('\n').slice(0, 4).join(' / '))
check('degraded run recovered', /\[exit code: 0\]/.test(degraded))

// 4. A genuine failure must not be retried blindly on the other worker.
const genuine = await bash.execute({ command: 'node -e "process.exit(3)"' }, {})
check('genuine failure keeps exit code 3', /\[exit code: 3\]/.test(genuine), genuine)

// 5. shell_routes reports what the optimizer learned.
const stats = await routes.execute({ action: 'stats' }, {})
console.log('--- stats ---\n' + stats)
check('stats counts observations', /观测 [1-9]/.test(stats), stats.split('\n')[0])
check('stats names both workers', /Git Bash/.test(stats) && /PowerShell/.test(stats))

const explain = await routes.execute({ action: 'explain', command: 'ls -la' }, {})
console.log('--- explain ---\n' + explain)
check('explain ranks Git Bash first for POSIX', /1\. Git Bash/.test(explain), explain)

// 6. Telemetry and state landed on disk.
check('telemetry written', existsSync(telemetryPath) && readFileSync(telemetryPath, 'utf8').trim().split('\n').length >= 4)
check('optimizer state written', existsSync(statePath))
if (existsSync(statePath)) {
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  check('state has signature statistics', Object.keys(state.signatures ?? {}).length >= 2, JSON.stringify(Object.keys(state.signatures ?? {})))
}

/* ------------------------------------ confined context: capability filtering */

const confinedCase = makeContext({ sandboxMode: 'workspace-write' })
apply(confinedCase.ctx, {
  telemetryPath: join(sandbox, 'telemetry-confined.jsonl'),
  statePath: join(sandbox, 'state-confined.json'),
  optimizeEvery: 100,
  timeoutMs: 60000,
  log: false,
})
const confinedBash = confinedCase.tools.get('bash')

// A POSIX command in a confined sandbox: Git Bash cannot start (MSYS needs named
// pipes), so the router must filter it out and run the translated PowerShell form.
const confinedRun = await confinedBash.execute({ command: 'ls -la .' }, {})
console.log('--- confined run ---\n' + confinedRun)
check('confined run filters Git Bash', /能力过滤：Git Bash cannot start under the workspace-write sandbox/.test(confinedRun), confinedRun.split('\n').slice(0, 3).join(' / '))
check('confined run routes to PowerShell', /路由：PowerShell/.test(confinedRun), confinedRun.split('\n')[0])
check('confined run translated the command', /Get-ChildItem/.test(confinedRun) && /命令：Get-ChildItem/.test(confinedRun), confinedRun)
check('confined run exited 0', /\[exit code: 0\]/.test(confinedRun), confinedRun)
check('confined run went through the sandbox seam', confinedCase.confined.length >= 1, String(confinedCase.confined.length))
check('confined run never spawned bash', !/1\. Git Bash/.test(confinedRun), confinedRun)

rmSync(sandbox, { recursive: true, force: true })

if (failures.length > 0) {
  console.error(`\nE2E FAILED (${failures.length})`)
  for (const failure of failures) console.error(' - ' + failure)
  process.exit(1)
}
console.log('\nE2E PASSED')