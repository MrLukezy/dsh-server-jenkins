/**
 * 只读自检：验证配置能读、认证能过、job 参数能解析、日志能读。
 * 不会触发任何构建（唯一的 POST 是 /me/api/json 之外的只读 GET）。
 *
 *   node scripts/selftest.mjs
 */
import { __internals } from '../index.js'

const { ops } = __internals
const results = []

function record(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

async function main() {
  let state
  try {
    state = await ops.state({ fresh: true })
    record('state', state.configured === true, state.configured ? `${state.config.user || state.config.username} @ ${state.config.serverUrl}` : '未配置')
    if (!state.configured) return
    record('auth', state.auth.ok === true, state.auth.ok ? state.auth.user : state.auth.error)
    record('jobs', Array.isArray(state.jobs) && state.jobs.length > 0, `${state.jobs.length} 个 job`)
  } catch (error) {
    record('state', false, String(error.message || error))
    return
  }

  const targets = state.jobs.slice(0, 3).map((job) => job.name)
  for (const job of targets) {
    try {
      const info = await ops.job({ job })
      const withChoices = info.params.filter((param) => param.choices.length > 0).map((param) => `${param.name}(${param.choices.length})`)
      record(`job ${job}`, true, `${info.params.length} 个参数${withChoices.length ? `，下拉：${withChoices.join(' ')}` : ''}，最近 ${info.lastBuild ? `#${info.lastBuild.number}` : '无构建'}`)
    } catch (error) {
      record(`job ${job}`, false, String(error.message || error))
    }
  }

  try {
    const log = await ops.log({ job: targets[0], tail: 40 })
    record('log', Array.isArray(log.lines) && log.lines.length > 0, `${log.job} #${log.number}，${log.lines.length} 行，可疑 ${log.suspicious.length} 条`)
  } catch (error) {
    record('log', false, String(error.message || error))
  }

  const failed = results.filter((item) => !item.ok)
  console.log(`\n${results.length - failed.length}/${results.length} 通过`)
  if (failed.length > 0) process.exitCode = 1
}

await main()