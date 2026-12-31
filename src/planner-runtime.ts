import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative, delimiter } from 'node:path'
import { roster, supported } from './accounts.ts'
import { binary, executable, inFolder, runFile } from './local.ts'
import type { Dialogue, ProcessResult } from './local.ts'
import { list, object, str } from './types.ts'
import type { Provider, RecordValue, Route, Source } from './types.ts'

const win = process.platform === 'win32'
const name = (agent: string) => agent + (win ? '.exe' : '')
const dataDir = () => process.env.ORCA_USER_DATA_PATH || ''

// Start from the host's non-secret worker environment, without inheriting a
// parent chat, an alternate API endpoint, API keys, shell hooks or an agent home.
export function plannerEnv(base: NodeJS.ProcessEnv = process.env) {
  const env: NodeJS.ProcessEnv = {}
  const permitted =
    /^(?:PATH|HOME|USERPROFILE|USER|LOGNAME|USERNAME|LANG|LC_ALL|LC_CTYPE|TZ|TMPDIR|TEMP|TMP|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|APPDATA|LOCALAPPDATA|PROGRAMDATA|NODE_EXTRA_CA_CERTS|NODE_USE_SYSTEM_CA|SSL_CERT_FILE|SSL_CERT_DIR|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|NODE_USE_ENV_PROXY)$/i
  for (const [k, v] of Object.entries(base)) {
    if (!v || !permitted.test(k) || (/_PROXY$/i.test(k) && v.includes('@'))) continue
    env[k] = /^path$/i.test(k) ? v.split(delimiter).filter(isAbsolute).join(delimiter) : v
  }
  return env
}

let desktop: { until: number; files: string[] } | undefined
async function windowsCodex(s: Source) {
  if (!win || !process.env.SYSTEMROOT) return []
  if (desktop && desktop.until > Date.now()) return desktop.files
  const ps = executable(
    [join(process.env.SYSTEMROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')],
    s.path
  )
  if (!ps) return []
  // Only query the installed OpenAI MSIX package. No workspace text, paths,
  // model IDs or account information ever enter this fixed command.
  const r = await runFile(
    ps,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue).InstallLocation\n(Get-AppxPackage -Name OpenAI.ChatGPT-Desktop -ErrorAction SilentlyContinue).InstallLocation'
    ],
    tmpdir(),
    6500,
    '',
    undefined,
    plannerEnv()
  ).catch(() => null)
  if (!r || r.cut || r.code) return []
  const files = r.stdout
    .trim()
    .split(/\r?\n/)
    .filter((p) =>
      /^[a-z]:\\[^"<>]*\\WindowsApps\\OpenAI\.(Codex|ChatGPT-Desktop)_[\w.]+__2p2nqsd0c76g0$/i.test(p)
    )
    .flatMap((p) => [
      join(p, 'app', 'resources', 'codex-cli', 'bin', 'codex.exe'),
      join(p, 'app', 'resources', 'codex.exe')
    ])
  desktop = { files, until: Date.now() + 300000 }
  return files
}

export async function plannerFile(s: Source, id: string) {
  if (!supported(id)) return ''
  const exe = name(id === 'antigravity' ? 'agy' : id)
  const paths: string[] = []
  const data = dataDir()
  if (id !== 'antigravity' && isAbsolute(data) && !inFolder(s.path, data)) {
    const folder = join(data, 'agent-runtimes', id)
    const versions = await readdir(folder, { withFileTypes: true }).catch(() => [])
    for (const v of versions
      .filter((d) => d.isDirectory() && /^\d+\.\d+\.\d+[\w.-]*$/.test(d.name))
      .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }))) {
      paths.push(join(folder, v.name, id === 'codex' ? 'bin' : '', exe))
    }
  }
  if (id === 'antigravity') {
    if (process.env.LOCALAPPDATA) paths.push(join(process.env.LOCALAPPDATA, 'agy', 'bin', exe))
    paths.push(join(homedir(), '.antigravity', 'bin', exe))
  }
  if (id === 'codex' && process.platform === 'darwin') {
    for (const base of [join(homedir(), 'Applications'), '/Applications']) {
      for (const app of ['ChatGPT.app', 'Codex.app']) {
        const res = join(base, app, 'Contents', 'Resources')
        paths.push(join(res, 'codex-cli', 'bin', exe), join(res, exe))
      }
    }
  }
  const file = executable(paths, s.path) || binary(id === 'antigravity' ? 'agy' : id, s.path)
  if (file || id !== 'codex') return file
  return executable(await windowsCodex(s), s.path)
}

export async function plannerFiles(
  s: Source,
  providers: Provider[],
  selected: string,
  blocked: string[]
) {
  const available = new Map<string, string>()
  if (selected === 'local') return available
  await Promise.all(
    providers
      .filter(
        (p) =>
          p.accounts?.length &&
          p.models.length &&
          !blocked.includes(p.id) &&
          (selected === 'auto' || selected === p.id)
      )
      .map(async (p) => {
        const file = await plannerFile(s, p.id).catch(() => '')
        if (file) available.set(p.id, file)
      })
  )
  return available
}

export type Login = {
  email: string
  accountId: string
  organization: string
  env: NodeJS.ProcessEnv
}

function sameHome(a: unknown, b: string | undefined) {
  return typeof a === 'string' && !!b && isAbsolute(a) && !relative(a, b)
}

// The only object leaving this module for use in a provider process is its
// allowlisted environment. Never open, parse, copy or export any sign-in file.
export async function selectedLogin(
  s: Source,
  r: Route,
  snapshot: unknown,
  root = dataDir()
): Promise<Login> {
  const raw = object(snapshot)
  const active = roster(r.agent, raw).find((v) => v.active)
  if (!active || !r.account || active.key !== r.account.key || active.duplicate || !active.identified)
    throw Error('ACCOUNT_CHANGED')
  const entry = active.system
    ? r.agent === 'codex'
      ? object(raw.systemDefault)
      : ({
          email: raw.systemDefaultEmail,
          organizationUuid: raw.systemDefaultOrganizationUuid
        } as RecordValue)
    : list(raw.accounts)
        .map(object)
        .find((a) => a.id === active.code)
  if (!entry) throw Error('ACCOUNT_CHANGED')
  const email = str(entry.email, 320).toLowerCase()
  const accountId = str(entry.providerAccountId) || str(entry.workspaceAccountId)
  const organization = str(entry.organizationUuid)
  const env = plannerEnv()
  if (!email && !(r.agent === 'codex' && accountId)) throw Error('ACCOUNT_UNAVAILABLE')
  if (r.agent === 'antigravity') {
    const current = object(raw.currentAccount)
    if (
      active.system ||
      raw.chatAgySignedOut === true ||
      raw.chatUsesAgy === false ||
      raw.agyInstalled === false ||
      (raw.restoresSelectionAtLaunch === true &&
        raw.selectedAccountId &&
        raw.selectedAccountId !== active.code) ||
      (current.email && str(current.email, 320).toLowerCase() !== email) ||
      (current.subject && entry.subject && current.subject !== entry.subject)
    )
      throw Error('ACCOUNT_CHANGED')
    env.AGY_UNIFIED_LOGIN = '1'
  } else {
    const codex = r.agent === 'codex'
    const base = active.system ? homedir() : root
    if (!isAbsolute(base) || inFolder(s.path, base)) throw Error('ACCOUNT_UNAVAILABLE')
    const suffix = active.system
      ? [codex ? '.codex' : '.claude']
      : [codex ? 'codex-accounts' : 'claude-profiles', active.code, 'home']
    const home = join(base, ...suffix)
    const canonical = await realpath(home).catch(() => null)
    if (
      !canonical ||
      !sameHome(canonical, join(await realpath(base), ...suffix)) ||
      inFolder(s.path, canonical) ||
      inFolder(canonical, s.path) ||
      !(await stat(canonical)).isDirectory()
    )
      throw Error('ACCOUNT_UNAVAILABLE')
    if (!codex && !sameHome(active.system ? raw.systemDefaultHome : entry.home, home))
      throw Error('ACCOUNT_CHANGED')
    if (codex) env.CODEX_HOME = home
    else env.CLAUDE_CONFIG_DIR = home
  }
  return { email, accountId, organization, env }
}

export type Probe = (
  args: string[],
  input: string | Dialogue,
  env: NodeJS.ProcessEnv
) => Promise<ProcessResult>
export async function verifyLogin(agent: string, login: Login, run: Probe) {
  const { env, email, accountId, organization } = login
  const match = (value: unknown) => !!email && str(value, 320).toLowerCase() === email
  if (agent === 'codex') {
    const request = (obj: unknown) => JSON.stringify(obj) + '\n'
    let initialized = false,
      matched = false
    const reply = await run(
      ['app-server', '--listen', 'stdio://'],
      {
        first: request({
          id: 1,
          method: 'initialize',
          params: { clientInfo: { name: 'governor', title: 'Governor', version: '5.0.0' } }
        }),
        next: (msg) => {
          if (msg.id === 1 && !initialized && sameHome(object(msg.result).codexHome, env.CODEX_HOME)) {
            initialized = true
            return (
              request({ method: 'initialized' }) +
              request({ id: 2, method: 'account/read', params: { refreshToken: false } })
            )
          }
          if (msg.id === 2 && initialized) {
            const result = object(msg.result),
              user = object(result.account)
            const workspace = str(object(result.workspaceRouting).chatgptAccountId)
            matched =
              user.type === 'chatgpt' &&
              (!email || match(user.email)) &&
              (accountId ? workspace === accountId : match(user.email))
            return null
          }
          if (msg.id != null) throw Error('ACCOUNT_UNAVAILABLE')
        }
      },
      env
    )
    if (!reply.code && !reply.cut && matched) return
  }
  if (agent === 'claude') {
    const reply = await run(['auth', 'status', '--json'], '', env)
    if (!reply.code && !reply.cut) {
      const a = object(JSON.parse(reply.stdout))
      if (
        a.loggedIn === true &&
        match(a.email) &&
        (!organization || a.orgId === organization) &&
        (!a.configDirectory || sameHome(a.configDirectory, env.CLAUDE_CONFIG_DIR))
      )
        return
    }
  }
  if (agent === 'antigravity') {
    const reply = await run(['login', '--status'], '', env)
    const accounts =
      (reply.stdout + '\n' + reply.stderr)
        .replace(/\x1b\[[0-9;]*[a-z]/gi, '')
        .match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi) || []
    if (!reply.code && !reply.cut && accounts.length && accounts.every(match)) return
  }
  throw Error('ACCOUNT_CHANGED')
}
