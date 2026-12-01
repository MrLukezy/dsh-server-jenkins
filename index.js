/**
 * dsh-jenkins — 输入框下方的 Jenkins 入口（Host 半区）。
 *
 * 浏览器半区（./client.js）通过 `POST /api/dsh-jenkins` 调这里的能力：
 *   - state    ：配置、认证状态、job 列表（带最后一次构建）、置顶
 *   - job      ：某个 job 的参数定义（类型 / 默认值 / 下拉候选）与最近构建
 *   - trigger  ：按参数触发构建（无参数 job 走 Stapler 表单回退）
 *   - progress ：轮询队列 / 构建状态
 *   - log      ：读 consoleText 尾部，标出可疑报错行
 *   - config   ：保存 / 校验连接配置、置顶 job
 *
 * 设计约束：
 *   - 只走 Jenkins REST + 一次只读的 build 表单页（拿分支下拉候选），
 *     触发必须显式带 `confirm: true`，避免误点。
 *   - API Token 只存在 `$DSH_HOME/jenkins/config.json`，永不回传给浏览器。
 *   - 默认值为空的参数不能空着提交（Jenkins 上会直接失败），Host 侧先拦。
 *   - 任何 op 失败都以 `{ error: { code, message } }` 返回，不抛到 HTTP 层。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

export const name = 'dsh-jenkins'

/** 请求体上限。 */
const MAX_BODY_BYTES = 512 * 1024
/** Jenkins 普通请求超时。 */
const REQUEST_TIMEOUT_MS = 20_000
/** 触发构建超时（Jenkins 要先排一次队）。 */
const TRIGGER_TIMEOUT_MS = 45_000
/** job 定义缓存时间。 */
const JOB_CACHE_MS = 45_000
/** 参数下拉候选缓存时间。 */
const CHOICES_CACHE_MS = 5 * 60_000
/** 认证结果缓存时间。 */
const AUTH_CACHE_MS = 30_000
/** consoleText 只保留尾部这么多字符。 */
const LOG_MAX_CHARS = 400_000
/** 默认钉住的业务 job（对应 skill 里的场景表；用户钉过就以配置为准）。 */
const DEFAULT_PINNED = []

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function respond(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

function sameOrigin(req) {
  const origin = req.headers.origin
  if (origin === undefined || origin === '') return true
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    let bytes = 0
    let tooLarge = false
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk)
      if (bytes > MAX_BODY_BYTES) {
        tooLarge = true
        data = ''
        return
      }
      if (!tooLarge) data += chunk
    })
    req.on('end', () => (tooLarge ? reject(new Error('请求体过大')) : resolve(data)))
    req.on('error', reject)
  })
}

function messageOf(error) {
  if (!error) return '未知错误'
  if (typeof error === 'string') return error
  return String(error.message || error)
}

/** DSH home：优先环境变量，退回 ~/.dsh。 */
function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return path.join(homedir(), '.dsh')
}

function configPath() {
  return path.join(dshHome(), 'jenkins', 'config.json')
}

/** 最近用过的 job 记忆条数。 */
const RECENT_LIMIT = 8

function normalizeConfig(raw) {
  const value = raw && typeof raw === 'object' ? raw : {}
  return {
    serverUrl: String(value.serverUrl || '').trim().replace(/\/+$/, ''),
    username: String(value.username || '').trim(),
    apiToken: String(value.apiToken || '').trim(),
    defaultJob: String(value.defaultJob || '').trim(),
    pinned: Array.isArray(value.pinned) ? value.pinned.map((item) => String(item)).filter(Boolean) : [],
    recent: Array.isArray(value.recent)
      ? value.recent.map((item) => String(item)).filter(Boolean).slice(0, RECENT_LIMIT)
      : [],
  }
}

async function loadConfig() {
  try {
    const text = await readFile(configPath(), 'utf8')
    const parsed = JSON.parse(text)
    return normalizeConfig(parsed)
  } catch (error) {
    return normalizeConfig(null)
  }
}

async function saveConfig(config) {
  const file = configPath()
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
}

/**
 * 首次使用时，从 jenkins-trigger skill 的配置里带出地址与凭据，
 * 省得用户再手填一遍。只在本地配置为空时执行一次。
 */
async function seedFromSkill() {
  const candidates = [
    path.join(homedir(), '.agents', 'skills', 'jenkins-trigger', 'jenkins-user-config.json'),
    path.join(homedir(), '.codex', 'skills', 'jenkins-trigger', 'jenkins-user-config.json'),
  ]
  for (const file of candidates) {
    let parsed
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'))
    } catch (error) {
      continue
    }
    const seeded = normalizeConfig({
      serverUrl: parsed.jenkins_url,
      username: parsed.username,
      apiToken: parsed.api_token,
      defaultJob: parsed.default_job,
      pinned: DEFAULT_PINNED,
    })
    if (!seeded.serverUrl || !seeded.username || !seeded.apiToken) continue
    await saveConfig(seeded).catch(() => {})
    return seeded
  }
  return null
}

/** 读配置；没有就尝试从 skill 迁移，再没有返回空配置。 */
async function ensureConfig() {
  const config = await loadConfig()
  if (config.serverUrl && config.username && config.apiToken) return config
  const seeded = await seedFromSkill()
  return seeded || config
}

function isConfigured(config) {
  return Boolean(config.serverUrl && config.username && config.apiToken)
}

/** 给浏览器的配置视图：不含 token，也不回显 token 片段。 */
function publicConfig(config) {
  return {
    serverUrl: config.serverUrl,
    username: config.username,
    hasToken: Boolean(config.apiToken),
    tokenHint: config.apiToken ? '已保存，留空表示不修改' : '',
    defaultJob: config.defaultJob,
    pinned: config.pinned.length > 0 ? config.pinned : DEFAULT_PINNED,
    recent: config.recent || [],
  }
}

function authHeader(config) {
  const pair = `${config.username}:${config.apiToken}`
  return `Basic ${Buffer.from(pair, 'utf8').toString('base64')}`
}

function jenkinsUrl(config, target) {
  let base
  try {
    base = new URL(config.serverUrl)
  } catch (error) {
    throw new Error('Jenkins 地址无效，请检查设置')
  }
  if (/^https?:\/\//i.test(target)) {
    let absolute
    try {
      absolute = new URL(target)
    } catch (error) {
      throw new Error('链接无效')
    }
    // 绝对地址只允许指向配置好的那台 Jenkins：队列链接来自响应头 / 浏览器回传，
    // 不能让它们把 Basic Auth 带去别的主机。
    if (absolute.origin !== base.origin) {
      throw new Error(`拒绝访问 Jenkins 之外的地址：${absolute.origin}`)
    }
    return absolute
  }
  return new URL(target, base)
}

/**
 * 统一请求入口。
 * @returns {Promise<{status:number, location:string, text:string, url:string}>}
 */
async function request(config, target, options = {}) {
  const url = jenkinsUrl(config, target)
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const headers = { authorization: authHeader(config) }
  if (options.form) headers['content-type'] = 'application/x-www-form-urlencoded; charset=UTF-8'
  if (options.headers) Object.assign(headers, options.headers)
  try {
    const response = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.body,
      redirect: options.redirect || 'follow',
      signal: controller.signal,
    })
    const text = await response.text()
    return {
      status: response.status,
      location: response.headers.get('location') || '',
      text,
      url: url.toString(),
    }
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`Jenkins 请求超时（${Math.round(timeoutMs / 1000)} 秒）`)
    }
    throw new Error(`连不上 Jenkins（${url.host}）：${messageOf(error)}`)
  } finally {
    clearTimeout(timer)
  }
}

async function readJson(config, target, options) {
  const response = await request(config, target, options)
  if (response.status !== 200) {
    throw new Error(`Jenkins 返回 HTTP ${response.status}${describeHttp(response)}`)
  }
  try {
    return JSON.parse(response.text)
  } catch (error) {
    throw new Error('Jenkins 返回的不是 JSON，可能被登录页或代理拦截了')
  }
}

/** 401 / 403 / 404 的常见原因，直接给用户看。 */
function describeHttp(response) {
  if (response.status === 401) return '：用户名或 API Token 不对'
  if (response.status === 403) return '：没有权限（或 CSRF crumb 失效）'
  if (response.status === 404) return '：路径 / job 不存在'
  const firstLine = String(response.text || '').split(/\r?\n/).find((line) => line.trim() !== '')
  return firstLine ? `：${firstLine.trim().slice(0, 160)}` : ''
}

// ---------------------------------------------------------------------------
// 缓存
// ---------------------------------------------------------------------------

const authCache = new Map()
const jobCache = new Map()
const choicesCache = new Map()
const jobsCache = { at: 0, value: null }

function cacheKey(config) {
  return `${config.serverUrl}|${config.username}`
}

async function checkAuth(config) {
  const key = cacheKey(config)
  const cached = authCache.get(key)
  if (cached && Date.now() - cached.at < AUTH_CACHE_MS) return cached.value
  let value
  try {
    const data = await readJson(config, '/me/api/json')
    value = { ok: true, user: String(data?.id || config.username), error: '' }
  } catch (error) {
    value = { ok: false, user: '', error: messageOf(error) }
  }
  authCache.set(key, { at: Date.now(), value })
  return value
}

function invalidate(config) {
  const key = cacheKey(config)
  authCache.delete(key)
  jobCache.delete(key)
  choicesCache.delete(key)
  jobsCache.at = 0
  jobsCache.value = null
}

// ---------------------------------------------------------------------------
// job 列表 / 参数定义
// ---------------------------------------------------------------------------

/** 从 Jenkins 的 cause 里读出「谁触发的」。 */
function authorOf(cause) {
  if (!cause || typeof cause !== 'object') return ''
  const cls = String(cause._class || '')
  if (/UserIdCause/u.test(cls)) return String(cause.userName || cause.userId || '')
  if (/TimerTrigger/u.test(cls)) return '定时'
  if (/SCMTrigger/u.test(cls)) return 'SCM'
  if (/UpstreamCause/u.test(cls)) return `上游 ${String(cause.upstreamProject || '').trim()}`.trim()
  if (/RemoteCause/u.test(cls)) return '远程'
  if (/BranchEventCause|BranchIndexingCause/u.test(cls)) return '分支事件'
  if (/ReplayCause/u.test(cls)) return '重放'
  return String(cause.shortDescription || '').trim()
}

function normalizeBuild(raw) {
  if (!raw || typeof raw !== 'object') return null
  const causes = (Array.isArray(raw.actions) ? raw.actions : [])
    .map((action) => (Array.isArray(action && action.causes) ? action.causes[0] : null))
    .filter(Boolean)
  return {
    number: Number(raw.number || 0),
    result: String(raw.result || '').trim(),
    building: raw.building === true,
    timestamp: Number(raw.timestamp || 0),
    duration: Number(raw.duration || 0),
    author: authorOf(causes[0]),
  }
}

async function fetchJobs(config, { fresh = false } = {}) {
  if (!fresh && jobsCache.value && Date.now() - jobsCache.at < JOB_CACHE_MS) return jobsCache.value
  const tree = 'jobs[name,displayName,color,url,lastBuild[number,result,building,timestamp]]'
  const data = await readJson(config, `/api/json?tree=${encodeURIComponent(tree)}`)
  const jobs = (Array.isArray(data?.jobs) ? data.jobs : [])
    .filter((job) => job && typeof job.name === 'string')
    .map((job) => ({
      name: job.name,
      // Jenkins 的 displayName 通常是中文任务名（「示例构建」）；没设过就和 name 一样。
      displayName: String(job.displayName || job.name || ''),
      url: String(job.url || ''),
      color: String(job.color || ''),
      last: normalizeBuild(job.lastBuild),
    }))
  jobsCache.at = Date.now()
  jobsCache.value = jobs
  return jobs
}

/** 把 HTML 里的实体还原成普通字符。 */
function decodeEntities(text) {
  return String(text)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

/**
 * 从 build 表单页解析每个参数的控件信息。
 * Jenkins 把「扩展选择 / Git 参数」渲染成
 *   <div name="parameter" data-default-value="master">
 *     <input name="name" type="hidden" value="server_branch"><select name="value">…
 * Git 参数的 select 里只有一句 "Retrieving Git references..."，真正的候选要靠
 * select 上的 fillUrl（浏览器 AJAX 的接口）再取一次。REST 里这些都拿不到。
 * @returns {Map<string, {choices:string[], defaultValue:string, fillUrl:string}>}
 */
function parseParamControls(html) {
  const result = new Map()
  // 按参数块切分：data-default-value 挂在块开标签上，只有切块才能保证不串到别的参数。
  const blocks = html.split(/(?=<div name="parameter")/u)
  for (const block of blocks) {
    const nameMatch = /<input[^>]*name="name"[^>]*value="([^"]*)"/u.exec(block)
    if (!nameMatch) continue
    const name = decodeEntities(nameMatch[1])
    if (name === '') continue
    const defaultMatch = /data-default-value="([^"]*)"/u.exec(block)
    const select = /<select[^>]*>([\s\S]*?)<\/select>/u.exec(block)
    const options = []
    if (select) {
      const optionPattern = /<option[^>]*value="([^"]*)"[^>]*>/g
      let option
      while ((option = optionPattern.exec(select[1])) !== null) {
        const value = decodeEntities(option[1])
        // Git 参数的占位项是一句英文提示，不是真分支。
        if (value !== '' && !/^Retrieving /u.test(value)) options.push(value)
      }
    }
    const fillMatch = /fillUrl="([^"]+)"/u.exec(block)
    result.set(name, {
      choices: options,
      defaultValue: defaultMatch ? decodeEntities(defaultMatch[1]) : '',
      fillUrl: fillMatch ? decodeEntities(fillMatch[1]) : '',
    })
  }
  return result
}

/** 取 Git 参数的真实候选（fillUrl 返回 values[]）。 */
async function fetchFillValues(config, fillUrl) {
  let target
  try {
    target = new URL(fillUrl, config.serverUrl)
  } catch (error) {
    return []
  }
  if (target.origin !== new URL(config.serverUrl).origin) return []
  try {
    const response = await request(config, target.toString())
    if (response.status !== 200) return []
    const data = JSON.parse(response.text)
    const values = Array.isArray(data?.values) ? data.values : []
    return values.map((item) => String(item?.value ?? item?.name ?? '')).filter((item) => item !== '')
  } catch (error) {
    return []
  }
}

async function selectChoicesFor(config, jobName, { fresh = false } = {}) {
  const key = `${cacheKey(config)}::${jobName}`
  const cached = choicesCache.get(key)
  if (!fresh && cached && Date.now() - cached.at < CHOICES_CACHE_MS) return cached.value
  let value = new Map()
  try {
    // GET 只读表单页，不会触发构建；POST 才会。带参数的 job 对 GET 常回 405，
    // 但 405 的响应体里仍然带着那张参数表单，所以按 body 判断而不是按状态码。
    const response = await request(config, `/job/${encodeURIComponent(jobName)}/build?delay=0sec`)
    if (response.text && response.text.indexOf('name="name"') !== -1) value = parseParamControls(response.text)
  } catch (error) {
    value = new Map()
  }
  // Git 参数的候选是运行时异步填的，需要再打一次 fillUrl。
  await Promise.all(
    [...value.values()].map(async (info) => {
      if (!info.fillUrl) return
      const values = await fetchFillValues(config, info.fillUrl)
      if (values.length > 0) info.choices = values
    }),
  )
  choicesCache.set(key, { at: Date.now(), value })
  return value
}

function normalizeParam(def, extra) {
  const info = extra && typeof extra === 'object' ? extra : {}
  const cls = String(def?._class || '')
  const type = String(def?.type || '')
  const rawDefault = def?.defaultParameterValue
  let defaultValue = ''
  if (rawDefault && typeof rawDefault === 'object') defaultValue = rawDefault.value ?? ''
  else if (rawDefault !== undefined && rawDefault !== null) defaultValue = rawDefault
  // Git 参数的默认值只在表单页的 data-default-value 上，REST 给的是空。
  if (String(defaultValue ?? '').trim() === '') defaultValue = info.defaultValue || ''
  const isBool = /BooleanParameter/u.test(cls) || type === 'PT_BOOLEAN'
  const fromApi = Array.isArray(def?.choices) ? def.choices.map((item) => String(item)) : []
  const list = fromApi.length > 0 ? fromApi : info.choices || []
  const kind = isBool ? 'bool' : list.length > 0 ? 'select' : 'text'
  return {
    name: String(def?.name || ''),
    description: String(def?.description || ''),
    kind,
    choices: kind === 'select' ? list : [],
    defaultValue: isBool ? /^(true|on|1|yes)$/i.test(String(defaultValue)) : String(defaultValue ?? ''),
    // Jenkins 上默认值为空的参数，空着触发必然失败，前端要标必填。
    required: !isBool && String(defaultValue ?? '').trim() === '',
  }
}

async function jobInfo(config, jobName, { fresh = false } = {}) {
  const key = `${cacheKey(config)}::${jobName}`
  const cached = jobCache.get(key)
  if (!fresh && cached && Date.now() - cached.at < JOB_CACHE_MS) return cached.value

  const tree =
    'name,displayName,description,buildable,url,lastBuild[number,result,timestamp,building,duration,actions[causes[*]]],' +
    'builds[number,result,timestamp,building,duration,actions[causes[*]]]{0,8},actions[parameterDefinitions[*]]'
  const data = await readJson(
    config,
    `/job/${encodeURIComponent(jobName)}/api/json?tree=${encodeURIComponent(tree)}`,
  )
  const definitions = []
  for (const action of Array.isArray(data?.actions) ? data.actions : []) {
    if (Array.isArray(action?.parameterDefinitions)) definitions.push(...action.parameterDefinitions)
  }
  let choices = new Map()
  if (definitions.length > 0) {
    const needsScrape = definitions.some((def) => {
      if (/BooleanParameter/u.test(String(def?._class || ''))) return false
      const hasChoices = Array.isArray(def?.choices) && def.choices.length > 0
      const raw = def?.defaultParameterValue
      const defValue = raw && typeof raw === 'object' ? raw.value : raw
      // 没候选、或 REST 里默认值为空（Git 参数），都值得读一次表单页。
      return !hasChoices || String(defValue ?? '').trim() === ''
    })
    if (needsScrape) choices = await selectChoicesFor(config, jobName, { fresh })
  }
  const params = definitions
    .map((def) => normalizeParam(def, choices.get(String(def?.name || ''))))
    .filter((param) => param.name !== '')

  const builds = (Array.isArray(data?.builds) ? data.builds : []).map(normalizeBuild).filter(Boolean)
  const value = {
    name: String(data?.name || jobName),
    displayName: String(data?.displayName || data?.name || jobName),
    description: String(data?.description || '').trim(),
    buildable: data?.buildable !== false,
    url: String(data?.url || ''),
    params,
    builds,
    lastBuild: builds[0] || normalizeBuild(data?.lastBuild),
    fetchedAt: Date.now(),
  }
  jobCache.set(key, { at: Date.now(), value })
  return value
}

// ---------------------------------------------------------------------------
// 触发 / 进度
// ---------------------------------------------------------------------------

async function crumbFor(config) {
  try {
    const data = await readJson(config, '/crumbIssuer/api/json')
    if (!data || !data.crumb || !data.crumbRequestField) return null
    return { field: String(data.crumbRequestField), value: String(data.crumb) }
  } catch (error) {
    // 没开 CSRF 保护的实例就是 404，照常触发即可。
    return null
  }
}

function toBool(value) {
  if (typeof value === 'boolean') return value
  return /^(true|on|1|yes)$/i.test(String(value ?? '').trim())
}

function resolvedParams(info, incoming) {
  const values = {}
  const missing = []
  for (const param of info.params) {
    const has = incoming && Object.prototype.hasOwnProperty.call(incoming, param.name)
    const raw = has ? incoming[param.name] : undefined
    if (param.kind === 'bool') {
      values[param.name] = toBool(raw === undefined ? param.defaultValue : raw)
      continue
    }
    // 不做「空就挑第一个候选」的兜底：那会把别人的 feature 分支当成你的分支发出去。
    const text = String(raw === undefined || raw === null ? param.defaultValue : raw).trim()
    if (text === '') {
      missing.push(param.name)
      continue
    }
    values[param.name] = text
  }
  if (missing.length > 0) {
    throw new Error(
      `这些参数没有值：${missing.join('、')}（Jenkins 上的默认值也是空的，空着触发会直接失败）。请在面板里选好，或显式传值后再触发。`,
    )
  }
  return values
}

function summarizeParams(info, values) {
  return info.params.map((param) => ({
    name: param.name,
    label: param.description || param.name,
    value: param.kind === 'bool' ? (values[param.name] ? 'true' : 'false') : String(values[param.name] ?? ''),
  }))
}

async function triggerJob(config, jobName, incoming, confirmed) {
  if (!isConfigured(config)) throw new Error('还没有配置 Jenkins 地址 / 用户名 / API Token')
  const info = await jobInfo(config, jobName, { fresh: true })
  if (!info.buildable) throw new Error('这个 job 当前不可构建（buildable=false）')
  const values = resolvedParams(info, incoming)
  const summary = summarizeParams(info, values)

  if (confirmed !== true) {
    // 第一段：只回显参数，等前端二次确认，绝不发请求。
    return { ok: false, needConfirm: true, job: info.name, params: summary, message: '参数已就绪，确认后才会真正触发' }
  }

  const crumb = await crumbFor(config)
  const headers = crumb ? { [crumb.field]: crumb.value } : {}
  const jobPath = `/job/${encodeURIComponent(jobName)}`
  let response

  if (info.params.length === 0) {
    response = await request(config, `${jobPath}/build`, {
      method: 'POST',
      headers,
      form: true,
      body: '',
      redirect: 'manual',
      timeoutMs: TRIGGER_TIMEOUT_MS,
    })
    // 旧配置的 job 对标准 POST 不兼容，退回 Stapler 表单。
    if (response.status === 400) {
      response = await request(config, `${jobPath}/build?delay=0sec`, {
        method: 'POST',
        headers,
        form: true,
        body: 'json=%7B%7D&Submit=Build',
        redirect: 'manual',
        timeoutMs: TRIGGER_TIMEOUT_MS,
      })
    }
  } else {
    const body = new URLSearchParams()
    for (const param of info.params) body.append(param.name, String(values[param.name]))
    response = await request(config, `${jobPath}/buildWithParameters?delay=0sec`, {
      method: 'POST',
      headers,
      form: true,
      body: body.toString(),
      redirect: 'manual',
      timeoutMs: TRIGGER_TIMEOUT_MS,
    })
  }

  const accepted = response.status === 201 || response.status === 200 || response.status === 302
  if (!accepted) {
    throw new Error(`触发失败：HTTP ${response.status}${describeHttp(response)}`)
  }
  const queueUrl = response.location ? String(jenkinsUrl(config, response.location)) : ''
  invalidate(config)
  return { ok: true, job: info.name, queueUrl, params: summary, message: '已进入队列' }
}

async function queueProgress(config, queueUrl) {
  const target = new URL('api/json', queueUrl.endsWith('/') ? queueUrl : `${queueUrl}/`)
  target.search = `?tree=${encodeURIComponent('executable[number,url],why,cancelled')}`
  const data = await readJson(config, target.toString())
  const executable = data?.executable
  if (executable && Number(executable.number) > 0) {
    return { phase: 'started', number: Number(executable.number), url: String(executable.url || '') }
  }
  return {
    phase: data?.cancelled ? 'cancelled' : 'queued',
    why: String(data?.why || ''),
  }
}

async function buildProgress(config, jobName, number) {
  const tree = 'result,building,duration,timestamp,estimatedDuration,displayName'
  const data = await readJson(
    config,
    `/job/${encodeURIComponent(jobName)}/${number}/api/json?tree=${encodeURIComponent(tree)}`,
  )
  const building = data?.building === true
  return {
    phase: building ? 'running' : 'done',
    number,
    result: String(data?.result || ''),
    duration: Number(data?.duration || 0),
    estimatedDuration: Number(data?.estimatedDuration || 0),
    timestamp: Number(data?.timestamp || 0),
    displayName: String(data?.displayName || `#${number}`),
  }
}

async function buildLog(config, jobName, number, tailLines) {
  const response = await request(
    config,
    `/job/${encodeURIComponent(jobName)}/${number}/consoleText`,
    { timeoutMs: 30_000 },
  )
  if (response.status !== 200) {
    throw new Error(`读日志失败：HTTP ${response.status}${describeHttp(response)}`)
  }
  const raw = response.text.length > LOG_MAX_CHARS ? response.text.slice(-LOG_MAX_CHARS) : response.text
  const all = raw.split(/\r?\n/)
  const tail = Math.min(Math.max(Number(tailLines) || 200, 20), 2000)
  const lines = all.slice(-tail)
  const suspicious = lines.filter((line) =>
    /(^|\s)(ERROR|FATAL)\b|Exception|Caused by|BUILD FAILURE|fatal:|error:|Traceback|command not found/i.test(line),
  )
  return {
    ok: true,
    job: jobName,
    number: Number(number),
    lines,
    truncated: all.length > tail || response.text.length > LOG_MAX_CHARS,
    totalLines: all.length,
    suspicious: suspicious.slice(-8).map((line) => line.trim().slice(0, 300)),
    text: lines.join('\n'),
  }
}

// ---------------------------------------------------------------------------
// op：给浏览器 / 工具共用
// ---------------------------------------------------------------------------

async function opState(payload) {
  const config = await ensureConfig()
  if (!isConfigured(config)) {
    return { ok: true, configured: false, config: publicConfig(config) }
  }
  const auth = await checkAuth(config)
  let jobs = []
  let jobsError = ''
  if (auth.ok) {
    try {
      jobs = await fetchJobs(config, { fresh: payload?.fresh === true })
    } catch (error) {
      jobsError = messageOf(error)
    }
  }
  const pinned = config.pinned.length > 0 ? config.pinned : DEFAULT_PINNED
  const known = new Set(jobs.map((job) => job.name))
  const recent = (config.recent || []).filter((name) => known.has(name))
  const order = (jobName) => {
    const index = pinned.indexOf(jobName)
    return index === -1 ? pinned.length + 1 : index
  }
  jobs.sort((left, right) => {
    const diff = order(left.name) - order(right.name)
    if (diff !== 0) return diff
    return left.displayName.localeCompare(right.displayName, 'zh-Hans-CN')
  })
  return {
    ok: true,
    configured: true,
    auth,
    jobs,
    jobsError,
    config: publicConfig(config),
    pinned,
    recent,
    defaultJob: config.defaultJob || pinned[0] || (jobs[0] && jobs[0].name) || '',
  }
}

async function opJob(payload) {
  const config = await ensureConfig()
  if (!isConfigured(config)) throw new Error('还没有配置 Jenkins 连接')
  const jobName = String(payload?.job || '').trim()
  if (!jobName) throw new Error('缺少 job 名称')
  const info = await jobInfo(config, jobName, { fresh: payload?.fresh === true })
  return { ok: true, ...info }
}

async function opTrigger(payload) {
  const config = await ensureConfig()
  const jobName = String(payload?.job || '').trim()
  if (!jobName) throw new Error('缺少 job 名称')
  const result = await triggerJob(config, jobName, payload?.params, payload?.confirm === true)
  // 真正发出去的构建才算「用过」，干跑不算。
  if (result.ok) await touchRecent(config, jobName)
  return result
}

async function opProgress(payload) {
  const config = await ensureConfig()
  if (!isConfigured(config)) throw new Error('还没有配置 Jenkins 连接')
  const jobName = String(payload?.job || '').trim()
  const number = Number(payload?.number || 0)
  const queueUrl = String(payload?.queueUrl || '').trim()
  if (number > 0) {
    const value = await buildProgress(config, jobName, number)
    return { ok: true, job: jobName, ...value }
  }
  if (!queueUrl) throw new Error('缺少 queueUrl 或构建号')
  const value = await queueProgress(config, queueUrl)
  return { ok: true, job: jobName, ...value }
}

async function opLog(payload) {
  const config = await ensureConfig()
  if (!isConfigured(config)) throw new Error('还没有配置 Jenkins 连接')
  const jobName = String(payload?.job || '').trim()
  if (!jobName) throw new Error('缺少 job 名称')
  let number = Number(payload?.number || 0)
  if (!(number > 0)) {
    const info = await jobInfo(config, jobName)
    number = info.lastBuild ? info.lastBuild.number : 0
    if (!(number > 0)) throw new Error('这个 job 还没有构建记录')
  }
  return buildLog(config, jobName, number, payload?.tail)
}

/** 记一次「用过这个 job」，最近的排前面；写盘失败不影响主流程。 */
async function touchRecent(config, jobName) {
  const current = config.recent || []
  const recent = [jobName, ...current.filter((name) => name !== jobName)].slice(0, RECENT_LIMIT)
  if (isConfigured(config)) await saveConfig({ ...config, recent }).catch(() => {})
  return recent
}

async function opConfig(payload) {
  const current = await ensureConfig()
  const action = String(payload?.action || 'save')
  if (action === 'test') {
    const candidate = normalizeConfig({
      serverUrl: payload?.serverUrl ?? current.serverUrl,
      username: payload?.username ?? current.username,
      apiToken: payload?.apiToken ? payload.apiToken : current.apiToken,
      defaultJob: current.defaultJob,
      pinned: current.pinned,
    })
    if (!isConfigured(candidate)) throw new Error('地址 / 用户名 / API Token 都要填')
    try {
      const data = await readJson(candidate, '/me/api/json')
      return { ok: true, user: String(data?.id || candidate.username), message: '连接正常' }
    } catch (error) {
      return { ok: false, message: messageOf(error) }
    }
  }

  if (action === 'touch') {
    const jobName = String(payload?.job || '').trim()
    if (!jobName) throw new Error('缺少 job 名称')
    const recent = await touchRecent(current, jobName)
    return { ok: true, recent }
  }

  if (action === 'pin') {
    const jobName = String(payload?.job || '').trim()
    if (!jobName) throw new Error('缺少 job 名称')
    const pinned = (current.pinned.length > 0 ? current.pinned : DEFAULT_PINNED).slice()
    const index = pinned.indexOf(jobName)
    const shouldPin = payload?.pinned === undefined ? index === -1 : payload.pinned === true
    if (shouldPin && index === -1) pinned.push(jobName)
    if (!shouldPin && index !== -1) pinned.splice(index, 1)
    await saveConfig({ ...current, pinned })
    invalidate(current)
    return { ok: true, pinned }
  }

  if (action === 'save') {
    const next = normalizeConfig({
      serverUrl: payload?.serverUrl ?? current.serverUrl,
      username: payload?.username ?? current.username,
      apiToken: payload?.apiToken ? String(payload.apiToken).trim() : current.apiToken,
      defaultJob: payload?.defaultJob ?? current.defaultJob,
      pinned: current.pinned.length > 0 ? current.pinned : DEFAULT_PINNED,
      recent: current.recent,
    })
    if (!next.serverUrl || !next.username || !next.apiToken) {
      throw new Error('地址 / 用户名 / API Token 都要填')
    }
    try {
      // 存之前先验一次，避免把一个错的 token 写进配置。
      const data = await readJson(next, '/me/api/json')
      await saveConfig(next)
      invalidate(next)
      return { ok: true, user: String(data?.id || next.username), config: publicConfig(next), message: '已保存' }
    } catch (error) {
      throw new Error(`保存失败，先确认连接能通：${messageOf(error)}`)
    }
  }

  throw new Error(`未知操作：${action}`)
}

/** 上一次构建实际用的参数，供「带入上次参数」用。 */
async function opLastParams(payload) {
  const config = await ensureConfig()
  if (!isConfigured(config)) throw new Error('还没有配置 Jenkins 连接')
  const jobName = String(payload?.job || '').trim()
  if (!jobName) throw new Error('缺少 job 名称')
  const tree = 'number,result,actions[parameters[name,value]]'
  let data
  try {
    data = await readJson(config, `/job/${encodeURIComponent(jobName)}/lastBuild/api/json?tree=${encodeURIComponent(tree)}`)
  } catch (error) {
    throw new Error(`读上次构建失败：${messageOf(error)}`)
  }
  const values = {}
  for (const action of Array.isArray(data?.actions) ? data.actions : []) {
    for (const param of Array.isArray(action?.parameters) ? action.parameters : []) {
      if (param && typeof param.name === 'string') values[param.name] = param.value
    }
  }
  return { ok: true, job: jobName, number: Number(data?.number || 0), result: String(data?.result || ''), params: values }
}

async function opCancel(payload) {
  const config = await ensureConfig()
  if (!isConfigured(config)) throw new Error('还没有配置 Jenkins 连接')
  const jobName = String(payload?.job || '').trim()
  const number = Number(payload?.number || 0)
  if (!jobName || !(number > 0)) throw new Error('缺少 job 名称或构建号')
  const crumb = await crumbFor(config)
  const headers = crumb ? { [crumb.field]: crumb.value } : {}
  const response = await request(config, `/job/${encodeURIComponent(jobName)}/${number}/stop`, {
    method: 'POST',
    headers,
    form: true,
    body: '',
    redirect: 'manual',
    timeoutMs: TRIGGER_TIMEOUT_MS,
  })
  if (![200, 201, 302].includes(response.status)) {
    throw new Error(`停止失败：HTTP ${response.status}${describeHttp(response)}`)
  }
  return { ok: true, job: jobName, number, message: `已请求停止 #${number}` }
}

// ---------------------------------------------------------------------------
// 构建链：先 A 后 B；或 A 和 B 同时跑，等这一步都结束再往下
// ---------------------------------------------------------------------------

/** 链里每一步的轮询间隔。 */
const CHAIN_POLL_MS = 5_000
/** 排队等构建号最多等多久。 */
const CHAIN_QUEUE_TIMEOUT_MS = 10 * 60_000
/** 单步构建最长等多久。 */
const CHAIN_BUILD_TIMEOUT_MS = 3 * 60 * 60_000
/** 磁盘上保留最近多少条链。 */
const CHAIN_KEEP = 20

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let chainStore = null

function chainPath() {
  return path.join(dshHome(), 'jenkins', 'chains.json')
}

async function loadChains() {
  if (chainStore) return chainStore
  chainStore = { chains: [] }
  try {
    const parsed = JSON.parse(await readFile(chainPath(), 'utf8'))
    if (Array.isArray(parsed?.chains)) chainStore.chains = parsed.chains
  } catch (error) {
    /* 第一次运行还没有文件 */
  }
  // 进程重启后没有执行者了：跑到一半的链要如实标成中断，不能假装还在跑。
  for (const chain of chainStore.chains) {
    if (chain.status === 'running') {
      chain.status = 'interrupted'
      chain.finishedAt = chain.finishedAt || Date.now()
    }
    for (const step of Array.isArray(chain.steps) ? chain.steps : []) {
      if (['running', 'queued', 'pending'].includes(step.status)) step.status = 'unknown'
    }
  }
  return chainStore
}

/** 串行化写盘：并行步骤会同时改同一条链，避免两个 writeFile 撞在一起。 */
let persistQueue = Promise.resolve()

function persistChains() {
  if (!chainStore) return persistQueue
  const keep = chainStore.chains.slice(-CHAIN_KEEP)
  chainStore.chains = keep
  const payload = JSON.stringify({ chains: keep }, null, 2)
  persistQueue = persistQueue.then(async () => {
    try {
      await mkdir(path.dirname(chainPath()), { recursive: true })
      await writeFile(chainPath(), payload, 'utf8')
    } catch (error) {
      /* 落盘失败不影响正在执行的链 */
    }
  })
  return persistQueue
}

/** 终态：这些状态说明这一步不用再等了。 */
const STEP_TERMINAL = ['success', 'failure', 'aborted', 'unstable', 'error', 'skipped', 'stopped', 'unknown']

function publicChain(chain) {
  const steps = (chain.steps || []).map((step) => ({
    job: step.job,
    title: step.title || step.job,
    together: step.together === true,
    status: step.status,
    number: step.number || 0,
    result: step.result || '',
    error: step.error || '',
    url: step.url || '',
    duration: step.duration || 0,
    startedAt: step.startedAt || 0,
    finishedAt: step.finishedAt || 0,
  }))
  return {
    id: chain.id,
    status: chain.status,
    createdAt: chain.createdAt || 0,
    startedAt: chain.startedAt || 0,
    finishedAt: chain.finishedAt || 0,
    stopOnFailure: chain.stopOnFailure !== false,
    total: steps.length,
    done: steps.filter((step) => STEP_TERMINAL.includes(step.status)).length,
    failed: steps.filter((step) => ['failure', 'aborted', 'unstable', 'error'].includes(step.status)).length,
    steps,
  }
}

/** 连续的 together 步骤并成同一步（同一步里的一起触发，都结束再往下）。 */
function groupStages(steps) {
  const stages = []
  for (const step of steps) {
    if (step.together !== true || stages.length === 0) stages.push([step])
    else stages[stages.length - 1].push(step)
  }
  return stages
}

function normalizeChainSteps(raw) {
  const list = Array.isArray(raw) ? raw : []
  if (list.length === 0) throw new Error('构建链里至少要有一个 job')
  return list.map((item, index) => {
    const job = String(item?.job || '').trim()
    if (!job) throw new Error(`第 ${index + 1} 步缺少 job 名称`)
    return {
      job,
      params: item?.params && typeof item.params === 'object' ? item.params : {},
      together: item?.together === true,
      status: 'pending',
    }
  })
}

async function runChainStep(chain, step, config) {
  step.status = 'queued'
  step.startedAt = Date.now()
  await persistChains()

  let triggered
  try {
    triggered = await triggerJob(config, step.job, step.params, true)
  } catch (error) {
    step.status = 'error'
    step.error = messageOf(error)
    step.finishedAt = Date.now()
    await persistChains()
    return
  }

  let number = Number(triggered?.number || 0)
  const queueUrl = String(triggered?.queueUrl || '')
  if (!(number > 0) && queueUrl) {
    const deadline = Date.now() + CHAIN_QUEUE_TIMEOUT_MS
    while (!(number > 0)) {
      if (chain.cancel) {
        step.status = 'stopped'
        step.finishedAt = Date.now()
        await persistChains()
        return
      }
      if (Date.now() > deadline) {
        step.status = 'error'
        step.error = '排队等构建号超时'
        step.finishedAt = Date.now()
        await persistChains()
        return
      }
      await sleep(CHAIN_POLL_MS)
      try {
        const queue = await queueProgress(config, queueUrl)
        if (queue.phase === 'started' && queue.number > 0) number = queue.number
        else if (queue.phase === 'cancelled') {
          step.status = 'aborted'
          step.error = queue.why || '队列里的构建被取消'
          step.finishedAt = Date.now()
          await persistChains()
          return
        }
      } catch (error) {
        /* 队列接口偶尔 404，继续等 */
      }
    }
  }

  if (!(number > 0)) {
    // 少数情况 Jenkins 不回 Location：退回看 job 的最近一次构建有没有往前挪。
    const deadline = Date.now() + 60_000
    while (!(number > 0)) {
      if (chain.cancel || Date.now() > deadline) break
      await sleep(2_000)
      try {
        const info = await jobInfo(config, step.job, { fresh: true })
        const latest = info.lastBuild
        if (latest && latest.number > 0 && (!step.startedAt || latest.timestamp >= step.startedAt - 5_000)) {
          number = latest.number
        }
      } catch (error) {
        /* 继续等 */
      }
    }
    if (!(number > 0)) {
      step.status = 'error'
      step.error = chain.cancel ? '已停止' : '触发了但没等到构建号'
      step.finishedAt = Date.now()
      await persistChains()
      return
    }
  }

  step.number = number
  step.status = 'running'
  step.url = `${config.serverUrl}/job/${encodeURIComponent(step.job)}/${number}/`
  await persistChains()

  const deadline = Date.now() + CHAIN_BUILD_TIMEOUT_MS
  let misses = 0
  await sleep(1_500)
  while (true) {
    if (chain.cancel) {
      step.status = 'stopped'
      step.finishedAt = Date.now()
      await persistChains()
      return
    }
    if (Date.now() > deadline) {
      step.status = 'error'
      step.error = '构建超时（超过 3 小时）'
      step.finishedAt = Date.now()
      await persistChains()
      return
    }
    try {
      const progress = await buildProgress(config, step.job, number)
      misses = 0
      if (progress.phase === 'done') {
        const result = String(progress.result || 'UNKNOWN').toUpperCase()
        step.result = result
        step.duration = progress.duration || 0
        step.status = result === 'SUCCESS' ? 'success' : result.toLowerCase()
        step.finishedAt = Date.now()
        await persistChains()
        return
      }
    } catch (error) {
      misses += 1
      if (misses >= 10) {
        step.status = 'error'
        step.error = messageOf(error)
        step.finishedAt = Date.now()
        await persistChains()
        return
      }
    }
    await sleep(CHAIN_POLL_MS)
  }
}

async function runChain(chain, config) {
  try {
    chain.startedAt = Date.now()
    for (const stage of groupStages(chain.steps)) {
      if (chain.cancel) break
      // 同一步里的并行跑：一起触发，全部结束才算这一步结束。
      await Promise.all(stage.map((step) => runChainStep(chain, step, config)))
      const failed = stage.some((step) => step.status !== 'success')
      if (failed && chain.stopOnFailure !== false) {
        chain.status = 'failed'
        break
      }
    }
    if (chain.cancel) chain.status = 'stopped'
    else if (chain.status === 'running') {
      chain.status = chain.steps.every((step) => step.status === 'success') ? 'done' : 'failed'
    }
  } catch (error) {
    chain.status = 'failed'
    chain.error = messageOf(error)
  } finally {
    for (const step of chain.steps) {
      if (!STEP_TERMINAL.includes(step.status)) step.status = 'skipped'
    }
    chain.finishedAt = Date.now()
    await persistChains()
  }
}

function chainSummary(chain) {
  const steps = chain.steps || []
  const lines = steps.map((step, index) => {
    const mark =
      step.status === 'success' ? '✓'
        : step.status === 'running' ? '…'
          : step.status === 'queued' ? '…'
            : step.status === 'pending' ? '·'
              : step.status === 'skipped' ? '–'
                : '✕'
    const build = step.number > 0 ? ` #${step.number}` : ''
    const why = step.error ? `（${step.error}）` : ''
    return `${index + 1}. ${mark} ${step.title || step.job}${build}${why}`
  })
  const head = {
    running: '执行中',
    done: '全部成功',
    failed: '有失败',
    stopped: '已停止',
    interrupted: '进程重启，已中断',
  }[chain.status] || chain.status
  return `${head} ${steps.filter((step) => step.status === 'success').length}/${steps.length}\n${lines.join('\n')}`
}

async function opChainStart(payload) {
  const config = await ensureConfig()
  if (!isConfigured(config)) throw new Error('还没有配置 Jenkins 连接')
  const steps = normalizeChainSteps(payload?.steps)

  // 先逐步校验参数：宁可拒绝整条链，也不要在第 3 步才发现分支没选。
  for (const step of steps) {
    try {
      const info = await jobInfo(config, step.job, { fresh: true })
      step.title = info.displayName || info.name
      await triggerJob(config, step.job, step.params, false)
    } catch (error) {
      throw new Error(`${step.job}：${messageOf(error)}`)
    }
  }

  if (payload?.dryRun === true) {
    return {
      ok: true,
      dryRun: true,
      steps: steps.map((step) => ({ job: step.job, title: step.title })),
      text: `参数校验通过（未触发）：\n${steps.map((step, index) => `${index + 1}. ${step.title}（${step.job}）`).join('\n')}`,
    }
  }

  const store = await loadChains()
  const chain = {
    id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
    status: 'running',
    createdAt: Date.now(),
    stopOnFailure: payload?.stopOnFailure !== false,
    steps,
  }
  store.chains.push(chain)
  await persistChains()
  // 不 await：链跑几分钟很正常，HTTP 请求和工具调用都不该等它。
  void runChain(chain, config)

  return { ok: true, chain: publicChain(chain), text: `已开始执行：\n${chainSummary(chain)}` }
}

async function opChainStatus(payload) {
  const store = await loadChains()
  const id = String(payload?.id || '').trim()
  let chain = id ? store.chains.find((item) => item.id === id) : undefined
  if (!chain) {
    // 没指定就取最近一条；running 的优先，方便「跑完没」这种问法。
    const running = [...store.chains].reverse().find((item) => item.status === 'running')
    chain = running || store.chains[store.chains.length - 1]
  }
  if (!chain) return { ok: true, chain: null, chains: [], text: '还没有执行过构建链' }
  return {
    ok: true,
    chain: publicChain(chain),
    chains: store.chains.slice(-5).map((item) => ({ id: item.id, status: item.status, total: item.steps.length })),
    text: chainSummary(chain),
  }
}

async function opChainStop(payload) {
  const store = await loadChains()
  const id = String(payload?.id || '').trim()
  const chain = id
    ? store.chains.find((item) => item.id === id)
    : [...store.chains].reverse().find((item) => item.status === 'running')
  if (!chain) throw new Error('没有找到构建链')
  if (chain.status !== 'running') return { ok: true, chain: publicChain(chain), text: '这条链已经结束了' }
  chain.cancel = true
  await persistChains()
  return {
    ok: true,
    chain: publicChain(chain),
    text: '已停止：当前正在跑的构建不会被打断，后续步骤不再触发。',
  }
}

const OPERATIONS = {
  state: opState,
  job: opJob,
  trigger: opTrigger,
  progress: opProgress,
  log: opLog,
  lastParams: opLastParams,
  config: opConfig,
  cancel: opCancel,
  chainStart: opChainStart,
  chainStatus: opChainStatus,
  chainStop: opChainStop,
}

// ---------------------------------------------------------------------------
// 工具：让模型也能直接查 / 触发（和面板同一套实现）
// ---------------------------------------------------------------------------

function describeBuild(build) {
  if (!build) return '还没有构建'
  const state = build.building ? '构建中' : build.result || '未知'
  return `#${build.number} ${state}`
}

function registerTools(toolCtx, logger) {
  const spec = {
    description:
      'Operate the Jenkins instance configured in the DSH "Jenkins" panel (composer dock): list jobs with their last build, ' +
      'read one job\'s parameter definitions, trigger a build with explicit parameters, and read a build console log. ' +
      'Prefer this over guessing URLs. Trigger only when the user asked for a build in this turn: pass the exact job name. ' +
      'Call action=job first when you do not know the parameter values — a parameter whose Jenkins default is empty is rejected ' +
      'instead of being guessed, because an empty value fails the build. ' +
      'A trigger with confirm=false only returns the resolved parameter summary and sends nothing. ' +
      'For "run A then B", use chain_start with steps: the Host runs the chain ' +
      'in the background (5s polling, survives this turn and a page reload) and stops on the first failure unless ' +
      'stopOnFailure=false. chain_status reports each step\'s state and build number; chain_stop stops the remaining steps ' +
      'without aborting a build that is already running. Pass dryRun=true to validate every step\'s parameters without ' +
      'triggering anything. ' +
      'When the user picks a job from the composer with "@", the message contains a token like ' +
      '<jenkins-job name="proto-build" title="示例构建"/> — use that name verbatim as job.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'job', 'trigger', 'log', 'build', 'chain_start', 'chain_status', 'chain_stop'],
        description:
          'status = auth + job list; job = parameter definitions + recent builds; trigger = start a build; log = console tail; ' +
          'build = one build state; chain_start = run several jobs in order; chain_status = chain progress; chain_stop = stop the rest.',
      },
      steps: {
        type: 'array',
        items: { type: 'object' },
        description:
          'chain_start steps, in execution order: [{ "job": "proto-build", "params": {...} }]. ' +
          'Each step waits for the previous one to finish.',
      },
      stopOnFailure: {
        type: 'boolean',
        description: 'chain_start: stop after a failed step (default true). false keeps going.',
      },
      dryRun: {
        type: 'boolean',
        description: 'chain_start: validate every step\'s parameters and return the plan without triggering anything.',
      },
      id: { type: 'string', description: 'chain_status / chain_stop: chain id. Defaults to the running chain, else the latest.' },
      job: { type: 'string', description: 'Exact Jenkins job name, e.g. "proto-build".' },
      params: {
        type: 'object',
        description: 'Parameter values for trigger, keyed by parameter name (e.g. {"server_branch":"master"}).',
      },
      confirm: {
        type: 'boolean',
        description: 'Set true to actually queue the build. false returns the resolved parameters only and sends nothing.',
      },
      number: { type: 'number', description: 'Build number for log / build. Defaults to the last build.' },
      tail: { type: 'number', description: 'How many trailing log lines to return (default 200).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? JSON.stringify(value, null, 2)) }],
    },
    async execute(args) {
      const action = String(args?.action || 'status')
      try {
        if (action === 'status') {
          const state = await opState({ fresh: true })
          if (!state.configured) return { ok: false, text: '还没有配置 Jenkins 连接，先在输入框下方 Jenkins 面板里填地址与 API Token。' }
          if (!state.auth.ok) return { ok: false, text: `认证失败：${state.auth.error}` }
          const lines = state.jobs.map((job) => `- ${job.displayName === job.name ? job.name : `${job.displayName}（${job.name}）`}：${describeBuild(job.last)}`)
          return { ok: true, user: state.auth.user, count: state.jobs.length, text: `${state.auth.user} @ ${state.config.serverUrl}，共 ${state.jobs.length} 个 job：\n${lines.join('\n')}` }
        }
        if (action === 'job') {
          const jobName = String(args?.job || '').trim()
          if (!jobName) return { ok: false, text: 'job 不能为空' }
          const info = await opJob({ job: jobName })
          const params = info.params.length === 0
            ? '（无参数）'
            : info.params.map((param) => `  - ${param.name}${param.required ? '（必填）' : ''} = ${param.kind === 'bool' ? param.defaultValue : param.defaultValue || '(空)'}${param.choices.length ? ` 可选：${param.choices.slice(0, 12).join(' / ')}${param.choices.length > 12 ? ' …' : ''}` : ''}`).join('\n')
          const builds = info.builds.slice(0, 5).map((build) => `  - ${describeBuild(build)}`).join('\n')
          return {
            ok: true,
            job: info.name,
            params: info.params,
            text: `${info.displayName === info.name ? info.name : `${info.displayName}（${info.name}）`}（${info.buildable ? '可构建' : '不可构建'}）\n参数：\n${params}\n最近构建：\n${builds || '  （无）'}`,
          }
        }
        if (action === 'trigger') {
          const jobName = String(args?.job || '').trim()
          if (!jobName) return { ok: false, text: 'job 不能为空' }
          const result = await opTrigger({ job: jobName, params: args?.params || {}, confirm: args?.confirm === true })
          if (result.needConfirm) {
            const rows = result.params.map((param) => `  - ${param.name} = ${param.value || '(空)'}`).join('\n')
            return { ok: true, needConfirm: true, params: result.params, text: `${jobName} 参数：\n${rows}\n还没触发：确认后带 confirm=true 再调用一次。` }
          }
          return { ok: true, job: result.job, queueUrl: result.queueUrl, text: `已触发 ${result.job}，queue=${result.queueUrl || '(无 Location)'}` }
        }
        if (action === 'log') {
          const result = await opLog({ job: String(args?.job || '').trim(), number: args?.number, tail: args?.tail })
          const head = result.suspicious.length > 0 ? `可疑报错：\n${result.suspicious.map((line) => `  ${line}`).join('\n')}\n` : ''
          return { ok: true, job: result.job, number: result.number, suspicious: result.suspicious, text: `${result.job} #${result.number} 日志尾部：\n${head}${result.lines.slice(-80).join('\n')}` }
        }
        if (action === 'build') {
          const jobName = String(args?.job || '').trim()
          let number = Number(args?.number || 0)
          if (!(number > 0)) {
            const info = await opJob({ job: jobName })
            number = info.lastBuild ? info.lastBuild.number : 0
          }
          if (!(number > 0)) return { ok: false, text: '没有构建记录' }
          const value = await opProgress({ job: jobName, number })
          return { ok: true, number, result: value.result, text: `${jobName} ${describeBuild({ number, result: value.result, building: value.phase === 'running' })}，耗时 ${Math.round(value.duration / 1000)}s` }
        }
        if (action === 'chain_start') {
          const value = await opChainStart({ steps: args?.steps, stopOnFailure: args?.stopOnFailure, dryRun: args?.dryRun })
          return { ok: true, dryRun: value.dryRun === true, chain: value.chain, text: value.text }
        }
        if (action === 'chain_status') {
          const value = await opChainStatus({ id: args?.id })
          return { ok: true, chain: value.chain, text: value.text }
        }
        if (action === 'chain_stop') {
          const value = await opChainStop({ id: args?.id })
          return { ok: true, chain: value.chain, text: value.text }
        }
        return { ok: false, text: `不支持的动作：${action}` }
      } catch (error) {
        return { ok: false, text: messageOf(error) }
      }
    },
    timeoutMs: 120_000,
  }

  for (const candidate of ['jenkins', 'jenkins_ci']) {
    try {
      toolCtx.tools.register({ ...spec, name: candidate })
      logger.info?.(`[jenkins] 已注册工具 ${candidate}`)
      return candidate
    } catch (error) {
      const message = messageOf(error)
      if (/already registered/iu.test(message)) continue
      logger.warn?.(`[jenkins] 注册工具 ${candidate} 失败：${message}`)
      return ''
    }
  }
  logger.warn?.('[jenkins] 工具名都被占用，跳过工具注册')
  return ''
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/**
 * @param {import('cordis').Context} ctx
 */
export function apply(ctx) {
  const logger = ctx.logger ?? console

  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(
      () =>
        scoped.webServer.register({
          kind: 'exact',
          path: '/api/dsh-jenkins',
          handler: async (req, res) => {
            if (req.method !== 'POST') {
              respond(res, 405, { error: { code: 'method-not-allowed', message: '只接受 POST' } })
              return
            }
            if (!sameOrigin(req)) {
              respond(res, 403, { error: { code: 'cross-origin', message: '拒绝跨源请求' } })
              return
            }
            let payload
            try {
              payload = JSON.parse(await readBody(req))
            } catch (error) {
              respond(res, 400, { error: { code: 'invalid-body', message: messageOf(error) } })
              return
            }
            const op = payload && typeof payload.op === 'string' ? payload.op : ''
            const operation = OPERATIONS[op]
            if (!operation) {
              respond(res, 400, { error: { code: 'unknown-op', message: `未知操作：${op || '(空)'}` } })
              return
            }
            try {
              respond(res, 200, await operation(payload, ctx))
            } catch (error) {
              const message = messageOf(error)
              logger.warn?.(`[jenkins] ${op} 失败：${message}`)
              respond(res, 200, { error: { code: 'operation-failed', message } })
            }
          },
        }),
      'dsh-jenkins: /api/dsh-jenkins',
    )
  })

  ctx.inject(['tools'], (toolCtx) => {
    registerTools(toolCtx, logger)
  })

  logger.info?.('[jenkins] Host 半区已加载')
}

/** 测试用：暴露几个纯函数与 op 表，正式运行不依赖它们。 */
export const __internals = {
  parseParamControls,
  normalizeParam,
  normalizeConfig,
  resolvedParams,
  groupStages,
  normalizeChainSteps,
  publicChain,
  ops: OPERATIONS,
}