/**
 * @ 提及（inputTriggers 来源）结构测试：不启动 dsh、不装 React。
 *
 * 用假的 React 和假的 Host 响应跑一遍 client.js 的工厂函数，验证：
 *   - 注册了 trigger '@' / name 'jenkins' 的来源
 *   - 候选带中文名（label）+ 原名、固定/最近使用分组
 *   - @jenkins 前缀被当成分组切换，而不是过滤词
 *   - onPick 产出 insert，codec 序列化成 <jenkins-job .../>
 *   - 未配置时没有候选
 *
 *   node scripts/mention-test.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, '..', 'client.js'), 'utf8')

const STATE = {
  ok: true,
  configured: true,
  auth: { ok: true, user: 'alice', error: '' },
  pinned: ['proto-build', 'alliance-deploy'],
  recent: ['table-export'],
  config: { serverUrl: 'http://jenkins.example.com:8080', username: 'alice', hasToken: true, tokenHint: '' },
  jobs: [
    { name: 'alliance-deploy', displayName: 'alliance-deploy', last: { number: 93, result: 'SUCCESS', building: false } },
    { name: 'proto-build', displayName: '示例构建', last: { number: 1235, result: 'SUCCESS', building: false } },
    { name: 'table-export', displayName: 'table-export', last: { number: 940, result: 'SUCCESS', building: false } },
    { name: 'code_freeze', displayName: '封版本', last: null },
  ],
}

/** 一次独立的 client.js 装载：每个用例一个干净模块（@ 候选有 5 秒缓存）。 */
function load(payload) {
  let captured
  const sandbox = {
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    navigator: { language: 'zh-CN' },
    fetch: async () => ({ ok: true, status: 200, json: async () => payload }),
    document: {
      createElement: () => ({ dataset: {}, style: {}, textContent: '', remove() {} }),
      head: { appendChild() {}, append() {} },
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: {
      localStorage: { getItem: () => null, setItem() {} },
      setTimeout: () => 0,
      clearTimeout: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      open: () => {},
      __ModuleLoader__: {
        load(spec) {
          captured = spec
        },
      },
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })

  assert.ok(captured, 'client.js 应调用 window.__ModuleLoader__.load')
  assert.equal(captured.id, 'dsh-jenkins')

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(4) }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
    useEffect: () => {},
    useLayoutEffect: () => {},
  }
  const mod = captured.factory((name) => {
    if (name === 'react') return React
    if (name === 'react-dom') return { createPortal: (node) => node }
    throw new Error(`意外的 require：${name}`)
  })

  const sources = []
  const registrations = []
  const ctx = {
    slots: {
      inject(_key, callback) {
        callback()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
    locale: { register: () => () => {} },
    inject(_deps, callback) {
      callback({
        get: (name) =>
          name === 'inputTriggers' ? { registerSource: (item) => (sources.push(item), () => {}) } : undefined,
        effect(fn) {
          const dispose = fn()
          return typeof dispose === 'function' ? dispose : () => {}
        },
      })
    },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
  }
  mod.apply(ctx)
  return { mod, sources, registrations }
}

/* ------------------------------------------------------------ 注册结果 */

const { sources, registrations } = load(STATE)
assert.equal(sources.length, 1, '应注册一个 @ 来源')
const src = sources[0]
assert.equal(src.trigger, '@')
assert.equal(src.name, 'jenkins')
assert.equal(typeof src.candidates, 'function')
assert.equal(typeof src.onPick, 'function')
assert.equal(typeof src.codec.serialize, 'function')

const chipSlot = registrations.find((item) => item.options.name === 'conversation.user.text.node')
assert.ok(chipSlot, '应注册消息 chip 插槽')
assert.equal(chipSlot.options.key, 'jenkins-job')
const dockSlot = registrations.find((item) => item.options.name === 'conversation.composer.dock')
assert.equal(dockSlot.options.id, 'jenkins')

/* ------------------------------------------------------------ 候选 */

const signal = () => new AbortController().signal
const all = await src.candidates({ sessionId: 's' }, { query: '', signal: signal() })
assert.equal(all.length, 4, `候选应包含全部 4 个 job，实际 ${all.length}`)

// 固定优先，其次最近使用，最后其余
assert.equal(all[0].name, 'proto-build')
assert.equal(all[0].label, '示例构建', '有中文名时应作为 label')
assert.equal(all[0].section, '固定')
assert.equal(all[0].description, '✓ #1235')
assert.equal(all[1].name, 'alliance-deploy')
assert.equal(all[1].label, undefined, '中文名和原名相同时不重复显示')
assert.equal(all[1].section, '固定')
assert.equal(all[2].name, 'table-export')
assert.equal(all[2].section, '最近使用')
assert.equal(all[3].name, 'code_freeze')
assert.equal(all[3].label, '封版本')
assert.equal(all[3].section, '全部')
assert.equal(all[3].description, '')

// @jenkins 前缀 = 切到 Jenkins，不是过滤词
const prefixed = await src.candidates({}, { query: 'jenkins', signal: signal() })
assert.equal(prefixed.length, 4, '@jenkins 应列出全部 job')
const colon = await src.candidates({}, { query: 'jenkins:示例', signal: signal() })
assert.equal(colon.length, 1)
assert.equal(colon[0].name, 'proto-build')

// 中文名可搜，原名也可搜
const byChinese = await src.candidates({}, { query: '示例', signal: signal() })
assert.equal(byChinese.length, 1)
assert.equal(byChinese[0].name, 'proto-build')
const byRaw = await src.candidates({}, { query: 'proto', signal: signal() })
assert.equal(byRaw.length, 1)
assert.equal(byRaw[0].name, 'proto-build')

// 引号内（@ 文件路径）不抢占
const quoted = await src.candidates({}, { query: '', quoted: true, signal: signal() })
assert.equal(quoted.length, 0)

// 已 abort 的请求丢弃
const aborted = new AbortController()
aborted.abort()
assert.equal((await src.candidates({}, { query: '', signal: aborted.signal })).length, 0)

/* ------------------------------------------------------------ 选中与序列化 */

const outcome = src.onPick({ candidate: all[0] })
assert.equal(outcome.insert.source, 'jenkins')
assert.equal(outcome.insert.ref, 'proto-build')
assert.equal(outcome.insert.label, '示例构建')
assert.equal(outcome.insert.appearance, 'jenkins-job')
assert.equal(outcome.insert.clipboardText, '@proto-build')

assert.equal(src.codec.clipboardText('code_freeze'), '@code_freeze')
assert.equal(
  await src.codec.serialize('proto-build'),
  '<jenkins-job name="proto-build" title="示例构建"/>',
)
assert.equal(await src.codec.serialize('code_freeze'), '<jenkins-job name="code_freeze" title="封版本"/>')
assert.equal(await src.codec.serialize('unknown job'), '<jenkins-job name="unknown job"/>')

/* ------------------------------------------------------------ chip */

const chip = chipSlot.component({ node: { data: { label: '示例构建', ref: 'proto-build' } } })
assert.equal(chip.type, 'span')
assert.equal(chip.props.className, 'djk-chip')
assert.ok(String(chip.props.title).includes('proto-build'))

/* ------------------------------------------------------------ 未配置 */

const offline = load({ ok: true, configured: false, config: {} })
assert.equal(offline.sources.length, 1, '未配置时也要注册来源，配好刷新后即时可用')
assert.equal((await offline.sources[0].candidates({}, { query: '', signal: signal() })).length, 0)

console.log('PASS  @ 提及：候选 4 个、固定/最近/全部分组、中文名 label、@jenkins 前缀、序列化、chip')
console.log('PASS  未配置 / 引号内 / 已取消请求都返回空')