/**
 * dsh-jenkins — 输入框下方的 Jenkins 入口（浏览器半区）。
 *
 * 一个 slot：
 *   - `conversation.composer.dock`：输入框下面那一行里的胶囊，显示认证状态与最近一次
 *     构建结果，点开是 Jenkins 面板（选 job、填参数、带确认地触发、看队列/构建/日志）。
 *
 * 数据全部来自 Host 半区的 `POST /api/dsh-jenkins`；本文件不读 DOM、
 * 不引宿主 Client 包，只用 React / react-dom（宿主提供的基线模块）与主题 token。
 */
window.__ModuleLoader__.load({
  id: 'dsh-jenkins',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useState, useEffect, useLayoutEffect, useRef, useCallback } = React

    /** 语言命名空间（带包前缀，避免和宿主/其它插件撞名）。 */
    const NS = 'dshJenkins'
    /** Host 路由。 */
    const ENDPOINT = '/api/dsh-jenkins'

    // =====================================================================
    // 基础工具
    // =====================================================================

    function cx() {
      return Array.prototype.filter.call(arguments, Boolean).join(' ')
    }

    /** 取文案并做 `{name}` 占位替换；取不到就退回 key。 */
    function tt(t, key, vars) {
      let text
      try {
        text = typeof t === 'function' ? t(key) : key
      } catch (error) {
        text = key
      }
      if (typeof text !== 'string') text = key
      if (!vars) return text
      return text.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])))
    }

    /** 调用 Host 操作；失败统一抛出带 message 的 Error。 */
    async function call(op, payload) {
      const response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ op: op }, payload || {})),
      })
      let data = null
      try {
        data = await response.json()
      } catch (error) {
        data = null
      }
      if (!response.ok || !data) {
        const message = data && data.error && data.error.message ? data.error.message : `请求失败（${response.status}）`
        throw new Error(message)
      }
      if (data.error) throw new Error(data.error.message || '操作失败')
      return data
    }

    /** 日志里算「可疑」的条件，和 Host 侧保持一致，免得摘要标红正文不标。 */
    const BAD_LINE = /(^|\s)(ERROR|FATAL)\b|Exception|Caused by|BUILD FAILURE|fatal:|error:|Traceback|command not found/i

    /** 记住上次选的 job，DSH 重启后还停在那儿。 */
    function rememberJob(name) {
      try {
        window.localStorage.setItem('dsh-jenkins:last-job', name)
      } catch (error) {
        /* 隐私模式或存储被禁用时忽略 */
      }
    }

    function recallJob() {
      try {
        return window.localStorage.getItem('dsh-jenkins:last-job') || ''
      } catch (error) {
        return ''
      }
    }

    function resultKind(build) {
      if (!build) return 'idle'
      if (build.building) return 'running'
      const result = String(build.result || '').toUpperCase()
      if (result === 'SUCCESS') return 'ok'
      if (result === 'FAILURE') return 'fail'
      if (result === 'ABORTED') return 'aborted'
      if (result === 'UNSTABLE') return 'warn'
      return 'idle'
    }

    function resultGlyph(kind) {
      if (kind === 'ok') return '✓'
      if (kind === 'fail') return '✕'
      if (kind === 'aborted') return '⊘'
      if (kind === 'warn') return '!'
      return '·'
    }

    function resultText(t, kind) {
      if (kind === 'ok') return tt(t, 'stateSuccess')
      if (kind === 'fail') return tt(t, 'stateFailure')
      if (kind === 'aborted') return tt(t, 'stateAborted')
      if (kind === 'warn') return tt(t, 'stateUnstable')
      if (kind === 'running') return tt(t, 'stateRunning')
      return tt(t, 'stateUnknown')
    }

    function formatDuration(ms) {
      const total = Math.max(0, Math.round(Number(ms || 0) / 1000))
      if (total < 60) return `${total}s`
      const minutes = Math.floor(total / 60)
      const seconds = total % 60
      return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`
    }

    function formatRelative(t, timestamp) {
      if (!timestamp) return ''
      const diff = Date.now() - Number(timestamp)
      const minutes = Math.max(0, Math.round(diff / 60000))
      if (minutes < 1) return tt(t, 'justNow')
      if (minutes < 60) return tt(t, 'agoMinutes', { n: minutes })
      const hours = Math.round(minutes / 60)
      if (hours < 24) return tt(t, 'agoHours', { n: hours })
      const days = Math.round(hours / 24)
      if (days < 30) return tt(t, 'agoDays', { n: days })
      return new Date(Number(timestamp)).toLocaleDateString()
    }

    /** 按 job 参数定义给表单铺初始值：布尔用默认值，下拉优先默认值再回退第一项。 */
    function defaultsFor(detail) {
      const next = {}
      const params = (detail && detail.params) || []
      for (const param of params) {
        if (param.kind === 'bool') {
          next[param.name] = param.defaultValue === true
          continue
        }
        const fallback = param.choices && param.choices.length > 0 ? param.choices[0] : ''
        next[param.name] = String(param.defaultValue || fallback || '')
      }
      return next
    }

    // =====================================================================
    // 图标
    // =====================================================================

    function JenkinsGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
        h('path', { d: 'M2.2 4.4h4.1v3.4H2.2z' }),
        h('path', { d: 'M9.7 8.2h4.1v3.4H9.7z' }),
        h('path', { d: 'M6.3 6.1h1.8v3.8h1.6', strokeLinejoin: 'round' }),
      )
    }

    function RefreshGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 13, height: 13, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
        h('path', { d: 'M13 8a5 5 0 1 1-1.6-3.7', strokeLinecap: 'round' }),
        h('path', { d: 'M13 2.6V5.2h-2.6', strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    function GearGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 13, height: 13, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, 'aria-hidden': true },
        h('circle', { cx: 8, cy: 8, r: 2.1 }),
        h('path', { d: 'M8 1.9v1.5M8 12.6v1.5M2.4 8H3.9M12.1 8h1.5M4 4l1.1 1.1M10.9 10.9L12 12M12 4l-1.1 1.1M5.1 10.9L4 12', strokeLinecap: 'round' }),
      )
    }

    function StarGlyph(props) {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 12, height: 12, fill: props.filled ? 'currentColor' : 'none', stroke: 'currentColor', strokeWidth: 1.3, 'aria-hidden': true },
        h('path', { d: 'M8 2.1l1.8 3.7 4 .6-2.9 2.8.7 4-3.6-1.9-3.6 1.9.7-4L2.2 6.4l4-.6z', strokeLinejoin: 'round' }),
      )
    }

    function ExternalGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, 'aria-hidden': true },
        h('path', { d: 'M6.4 3.2H3.4v9.4h9.4V9.6', strokeLinecap: 'round' }),
        h('path', { d: 'M9 3.2h3.8V7', strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M12.6 3.4L7.4 8.6', strokeLinecap: 'round' }),
      )
    }

    function BackGlyph() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
        h('path', { d: 'M9.6 3.4L5 8l4.6 4.6', strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    // =====================================================================
    // 样式（插件前缀 djk-，颜色全部走宿主 token）
    // =====================================================================

    const CSS = `
.djk-anchor{display:inline-flex;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px))}
.djk-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;cursor:pointer}
.djk-pill svg{width:14px;height:14px;flex:none}
.djk-pill[aria-expanded='true']{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
@media (hover:hover){.djk-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}
.djk-pill-label{color:inherit;max-width:132px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.djk-pill-dot{color:var(--dsw-alias-separator-primary);margin:0 1px}
.djk-pill-state{color:var(--dsw-alias-brand-primary);font-weight:500}
.djk-pill-state[data-tone='error']{color:var(--dsw-alias-state-error-primary)}
.djk-pill-state[data-tone='ok']{color:var(--dsw-alias-state-success-primary)}
.djk-pill-state[data-tone='muted']{color:var(--dsw-alias-label-tertiary);font-weight:400}

.djk-panel{position:fixed;z-index:1200;box-sizing:border-box;width:480px;max-width:calc(100vw - 24px);max-height:min(78vh,760px);overflow:auto;display:flex;flex-direction:column;gap:9px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-panel);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:1.5}
.djk-head{display:flex;align-items:center;gap:8px;min-width:0}
.djk-title{font-size:13px;font-weight:600;flex:none}
.djk-server{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:11.5px;direction:rtl;text-align:left}
.djk-icon-btn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;font-size:12px}
.djk-icon-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.djk-icon-btn:disabled{opacity:.4;cursor:default}
.djk-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.djk-dot[data-tone='ok']{background:var(--dsw-alias-state-success-primary)}
.djk-dot[data-tone='error']{background:var(--dsw-alias-state-error-primary)}
.djk-dot[data-tone='warn']{background:var(--dsw-alias-state-warn-primary)}
.djk-rule{height:1px;background:var(--dsw-alias-separator-primary);margin:0 -2px}
.djk-jobbar{display:flex;align-items:center;gap:6px;min-width:0}
.djk-jobtitle{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;line-height:1.3}
.djk-jobname{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;font-size:12.5px}
.djk-jobraw{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px}
.djk-badge{flex:none;display:inline-flex;align-items:center;gap:3px;padding:0 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:19px;font-variant-numeric:tabular-nums}
.djk-badge[data-tone='ok']{color:var(--dsw-alias-state-success-primary)}
.djk-badge[data-tone='fail']{color:var(--dsw-alias-state-error-primary)}
.djk-badge[data-tone='warn']{color:var(--dsw-alias-state-warn-primary)}
.djk-link{border:none;background:transparent;padding:0;color:var(--dsw-alias-brand-primary);font:inherit;font-size:11.5px;cursor:pointer}
.djk-link:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}
.djk-picker-head{display:flex;align-items:center;gap:6px;padding:1px 2px 3px}
.djk-back{font-size:11.5px;color:var(--dsw-alias-label-secondary);transition:color .16s ease,transform .16s ease}
.djk-back:hover{color:var(--dsw-alias-label-primary)}
.djk-back:active{transform:translateX(-1px)}
.djk-token-link{align-self:flex-start;margin-top:1px;font-size:11px;color:var(--dsw-alias-brand-primary)}
.djk-search{box-sizing:border-box;width:100%;height:30px;padding:0 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;outline:none}
.djk-search:focus{border-color:var(--dsw-alias-brand-primary)}
.djk-list{display:flex;flex-direction:column;gap:2px;max-height:300px;overflow:auto;margin:0 -8px;padding:0 8px 2px}
.djk-group{display:flex;align-items:center;gap:6px;margin:0;padding:12px 7px 6px;color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:600;letter-spacing:.02em}
.djk-group:first-child{padding-top:6px}
.djk-group-count{color:var(--dsw-alias-label-tertiary);opacity:.6;font-variant-numeric:tabular-nums}
.djk-row{display:flex;align-items:center;gap:8px;min-width:0;padding:7px 8px;border-radius:8px;background:transparent}
.djk-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.djk-row[data-active='true']{background:var(--dsw-alias-interactive-bg-hover)}
.djk-row-main{flex:1 1 auto;display:flex;align-items:center;gap:10px;min-width:0;padding:0;border:none;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;overflow:hidden}
.djk-row-text{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:3px;line-height:1.35}
.djk-row-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:600;line-height:1.3}
.djk-row-raw{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;line-height:1.2;opacity:.8}
.djk-chip{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:1px 6px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-size:12px;vertical-align:baseline}
.djk-chip-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.djk-chainhead{display:flex;align-items:center;gap:6px;padding:6px 7px 3px;color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:600}
.djk-chainlist{display:flex;flex-direction:column;gap:2px;max-height:240px;overflow:auto;margin:0 -6px;padding:0 6px}
.djk-chainrow{display:flex;align-items:center;gap:8px;min-width:0;padding:6px 8px;border-radius:8px;background:transparent}
.djk-chainrow:hover{background:var(--dsw-alias-interactive-bg-hover)}
.djk-chainidx{flex:none;width:16px;text-align:right;color:var(--dsw-alias-label-tertiary);font-size:10.5px;font-variant-numeric:tabular-nums}
.djk-row-meta{flex:none;color:var(--dsw-alias-label-tertiary);font-size:10.5px;font-variant-numeric:tabular-nums}
.djk-field{display:flex;flex-direction:column;gap:3px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.djk-field-label{display:flex;align-items:center;gap:4px;min-width:0}
.djk-field-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.djk-check-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.djk-field-name{flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
.djk-req{color:var(--dsw-alias-state-error-primary);font-weight:600}
.djk-input{box-sizing:border-box;width:100%;height:26px;padding:0 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;outline:none}
.djk-input:focus{border-color:var(--dsw-alias-brand-primary)}
select.djk-input{height:28px;padding:0 4px}
.djk-check{display:flex;align-items:center;gap:7px;font-size:11.5px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.djk-check input{width:13px;height:13px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.djk-params{display:flex;flex-direction:column;gap:7px;max-height:240px;overflow:auto;padding-right:2px}
.djk-actions{display:flex;align-items:center;gap:8px}
.djk-grow{flex:1 1 auto;min-width:0}
.djk-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis}
.djk-btn{flex:none;display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}
.djk-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.djk-btn:disabled{opacity:.45;cursor:default}
.djk-btn svg{width:13px;height:13px}
.djk-btn-primary{border-color:transparent;background:var(--dsw-alias-brand-primary);color:#fff;font-weight:500}
.djk-btn-primary:hover:not(:disabled){background:var(--dsw-alias-brand-primary);color:#fff;filter:brightness(1.06)}
.djk-confirm{padding:8px 9px;border:1px solid var(--dsw-alias-state-warn-primary);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);display:flex;flex-direction:column;gap:6px}
.djk-confirm-title{font-size:12px;font-weight:600}
.djk-confirm-body{display:flex;flex-direction:column;gap:2px;max-height:110px;overflow:auto;font-size:11px;color:var(--dsw-alias-label-secondary)}
.djk-confirm-row{display:flex;gap:6px;min-width:0}
.djk-confirm-key{flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--dsw-alias-label-tertiary)}
.djk-confirm-val{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.djk-track{display:flex;align-items:center;gap:7px;padding:6px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.djk-track-main{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.djk-track[data-tone='ok'] .djk-track-main{color:var(--dsw-alias-state-success-primary)}
.djk-track[data-tone='fail'] .djk-track-main{color:var(--dsw-alias-state-error-primary)}
.djk-spin{flex:none;display:inline-block;width:11px;height:11px;border:1.6px solid currentColor;border-right-color:transparent;border-radius:50%;animation:djk-rot .8s linear infinite}
@keyframes djk-rot{to{transform:rotate(360deg)}}
.djk-section{display:flex;flex-direction:column;gap:3px}
.djk-section-head{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary);font-size:11px}
.djk-build{display:flex;align-items:center;gap:7px;min-width:0;padding:2px 5px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;font-variant-numeric:tabular-nums}
.djk-build:hover{background:var(--dsw-alias-interactive-bg-hover)}
.djk-build-num{flex:none;font-weight:500}
.djk-build-state{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.djk-build-state[data-tone='ok']{color:var(--dsw-alias-state-success-primary)}
.djk-build-state[data-tone='fail']{color:var(--dsw-alias-state-error-primary)}
.djk-build-state[data-tone='warn']{color:var(--dsw-alias-state-warn-primary)}
.djk-build-meta{flex:none;color:var(--dsw-alias-label-tertiary);font-size:10.5px;text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
@keyframes djk-row-in{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:none}}
@keyframes djk-pop{from{opacity:0;transform:translateY(6px) scale(.985)}to{opacity:1;transform:none}}
@keyframes djk-fade{from{opacity:0}to{opacity:1}}
@keyframes djk-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.82)}}
.djk-panel{animation:djk-pop .18s cubic-bezier(.22,.61,.36,1) both;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC','Helvetica Neue',Arial,sans-serif;-webkit-font-smoothing:antialiased;letter-spacing:-.005em}
.djk-body{animation:djk-fade .18s ease-out both}
.djk-build{display:flex;align-items:center;gap:9px;min-width:0;padding:8px 9px;border:none;border-radius:10px;background:transparent;color:inherit;font:inherit;font-size:12.5px;text-align:left;cursor:pointer;transition:background .18s ease,transform .18s ease;animation:djk-row-in .26s cubic-bezier(.22,.61,.36,1) both}
.djk-build:hover{background:var(--dsw-alias-interactive-bg-hover)}
.djk-build:active{transform:scale(.995)}
.djk-build-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary);opacity:.5;transition:background .2s ease,opacity .2s ease}
.djk-build-dot[data-tone='ok']{background:var(--dsw-alias-state-success-primary);opacity:1}
.djk-build-dot[data-tone='fail']{background:var(--dsw-alias-state-error-primary);opacity:1}
.djk-build-dot[data-tone='warn']{background:var(--dsw-alias-state-warn-primary);opacity:1}
.djk-build-dot[data-live='true']{animation:djk-pulse 1.4s ease-in-out infinite}
.djk-build-num{flex:none;font-weight:600;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.djk-author{flex:none;max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:10.5px;line-height:18px}
.djk-author[data-mine='true']{color:var(--dsw-alias-state-success-primary);font-weight:600}
.djk-row{animation:djk-row-in .24s cubic-bezier(.22,.61,.36,1) both}
.djk-chainrow{animation:djk-row-in .22s cubic-bezier(.22,.61,.36,1) both}
.djk-icon-btn{transition:transform .16s ease,background .16s ease,color .16s ease}
.djk-icon-btn:active{transform:scale(.9)}
.djk-notice{padding:6px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11.5px;word-break:break-word;max-height:96px;overflow:auto}
.djk-notice[data-kind='error']{color:var(--dsw-alias-state-error-primary)}
.djk-notice[data-kind='ok']{color:var(--dsw-alias-state-success-primary)}
.djk-empty{padding:8px 2px;color:var(--dsw-alias-label-tertiary);font-size:11.5px}
.djk-log{box-sizing:border-box;width:100%;max-height:300px;overflow:auto;margin:0;padding:8px 9px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-all}
.djk-log-line{display:block}
.djk-log-line[data-bad='true']{color:var(--dsw-alias-state-error-primary)}
.djk-suspicious{padding:6px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary);font-size:11px;max-height:88px;overflow:auto;word-break:break-word}
.djk-suspicious b{font-weight:600;margin-right:4px}
.djk-form{display:flex;flex-direction:column;gap:8px}
.djk-foot{display:flex;align-items:center;gap:8px}
.djk-busy{opacity:.6}
`

    // =====================================================================
    // 主组件
    // =====================================================================

    function JenkinsDock(props) {
      const t = props.t

      const [state, setState] = useState(null)
      const [open, setOpen] = useState(false)
      const [view, setView] = useState('job')
      const [pickerOpen, setPickerOpen] = useState(false)
      const [query, setQuery] = useState('')
      const [jobName, setJobName] = useState('')
      const [detail, setDetail] = useState(null)
      const [form, setForm] = useState({})
      const [confirming, setConfirming] = useState(null)
      // 每个 job 一个跟踪器：切到别的 job 时，正在跑的那个继续在后台轮询。
      const [trackers, setTrackers] = useState({})
      const [log, setLog] = useState(null)
      const [notice, setNotice] = useState(null)
      const [busy, setBusy] = useState('')
      const [placement, setPlacement] = useState(null)
      const [draft, setDraft] = useState(null)
      const [clock, setClock] = useState(() => Date.now())
      const [loaded, setLoaded] = useState(false)
      // 构建链：待执行的草稿 + 最近一条链的状态（Host 侧执行，这里只展示）
      const [chainDraft, setChainDraft] = useState([])
      const [chain, setChain] = useState(null)
      const [chainBusy, setChainBusy] = useState('')

      const anchorRef = useRef(null)
      const panelRef = useRef(null)
      const jobNameRef = useRef('')
      const trackersRef = useRef({})
      trackersRef.current = trackers
      const tracked = (jobName && trackers[jobName]) || null

      useEffect(() => {
        jobNameRef.current = jobName
      }, [jobName])

      const loadState = useCallback(
        async (fresh) => {
          try {
            const data = await call('state', { fresh: fresh === true })
            setState(data)
            setLoaded(true)
            if (data && data.configured === false) {
              setView('settings')
              setDraft({
                serverUrl: data.config.serverUrl || '',
                username: data.config.username || '',
                apiToken: '',
              })
              return data
            }
            const fallback = (data && (data.defaultJob || (data.jobs && data.jobs[0] && data.jobs[0].name))) || ''
            const remembered = recallJob()
            const known = Boolean(remembered) && Boolean(data && data.jobs && data.jobs.some((job) => job.name === remembered))
            if (!jobNameRef.current) setJobName(known ? remembered : fallback)
            return data
          } catch (error) {
            setLoaded(true)
            setNotice({ kind: 'error', text: error.message })
            return null
          }
        },
        [],
      )

      const loadJob = useCallback(async (name, fresh, options) => {
        if (!name) return
        const keepForm = Boolean(options && options.keepForm)
        try {
          const data = await call('job', { job: name, fresh: fresh === true })
          if (jobNameRef.current !== name) return
          setDetail(data)
          // 构建结束时只刷新构建列表，不要清掉用户正在准备的下一组参数。
          if (!keepForm) {
            setForm(defaultsFor(data))
            setConfirming(null)
          }
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        }
      }, [])

      useEffect(() => {
        void loadState(false)
      }, [loadState])

      useEffect(() => {
        if (!open || !jobName) return
        void loadJob(jobName, false)
      }, [open, jobName, loadJob])

      // 胶囊上的「最近构建」不能只在挂载时读一次。
      useEffect(() => {
        const refresh = () => {
          if (document.hidden) return
          void loadState(true)
        }
        const timer = setInterval(refresh, 60_000)
        window.addEventListener('focus', refresh)
        return () => {
          clearInterval(timer)
          window.removeEventListener('focus', refresh)
        }
      }, [loadState])

      /** 更新某个 job 的跟踪器；不存在就忽略（比如已经清掉）。 */
      const patchTracker = useCallback((name, patch) => {
        if (!name) return
        setTrackers((map) => {
          const previous = map[name]
          if (!previous) return map
          const next = typeof patch === 'function' ? patch(previous) : Object.assign({}, previous, patch)
          return next === previous ? map : Object.assign({}, map, { [name]: next })
        })
      }, [])

      const loadJobRef = useRef(null)
      loadJobRef.current = loadJob

      /** 推进一个跟踪器：队列 → 构建号 → 构建结果。 */
      const advance = useCallback(
        async (name, item) => {
          if (!item || (item.phase !== 'queued' && item.phase !== 'running')) return
          if ((item.errorCount || 0) >= 20) return
          // 没有队列链接时，只能盯 job 的 lastBuild 出现新构建号。
          if (item.mode === 'watch') {
            try {
              const info = await call('job', { job: name, fresh: true })
              const last = info.lastBuild
              if (last && Number(last.timestamp) >= item.startedAt - 2000) {
                patchTracker(name, { mode: 'build', phase: 'running', number: last.number, error: '', errorCount: 0 })
              }
            } catch (error) {
              patchTracker(name, { error: error.message, errorCount: (item.errorCount || 0) + 1 })
            }
            return
          }
          const payload = { job: name }
          if (item.number > 0) payload.number = item.number
          else payload.queueUrl = item.queueUrl
          try {
            const result = await call('progress', payload)
            if (result.phase === 'queued') {
              patchTracker(name, { phase: 'queued', why: result.why || '', error: '', errorCount: 0 })
              return
            }
            if (result.phase === 'started') {
              patchTracker(name, { phase: 'running', number: result.number, queueUrl: '', mode: 'build', error: '', errorCount: 0 })
              return
            }
            if (result.phase === 'cancelled') {
              patchTracker(name, { phase: 'cancelled', why: result.why || '' })
              return
            }
            if (result.phase === 'running') {
              patchTracker(name, {
                phase: 'running',
                number: result.number || item.number,
                duration: result.duration || 0,
                error: '',
                errorCount: 0,
              })
              return
            }
            patchTracker(name, {
              phase: 'done',
              result: result.result,
              duration: result.duration || 0,
              number: result.number || item.number,
            })
            void loadState(true)
            if (jobNameRef.current === name && loadJobRef.current) void loadJobRef.current(name, true, { keepForm: true })
          } catch (error) {
            patchTracker(name, { error: error.message, errorCount: (item.errorCount || 0) + 1 })
          }
        },
        [patchTracker, loadState],
      )

      // 所有在跑的构建共用一个 3 秒心跳：切到别的 job 不会丢进度，回来还在。
      useEffect(() => {
        const timer = setInterval(() => {
          const active = Object.entries(trackersRef.current).filter(
            ([, item]) => item && (item.phase === 'queued' || item.phase === 'running'),
          )
          for (const [name, item] of active) void advance(name, item)
        }, 3000)
        return () => clearInterval(timer)
      }, [advance])

      const anyRunning = Object.keys(trackers).some((name) => {
        const item = trackers[name]
        return item && (item.phase === 'queued' || item.phase === 'running')
      })

      // 构建中每秒钟刷新一次耗时显示。
      useEffect(() => {
        if (!anyRunning) return undefined
        const timer = setInterval(() => setClock(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [anyRunning])


      const closePanel = useCallback(() => {
        setOpen(false)
        setPlacement(null)
        setPickerOpen(false)
        setConfirming(null)
      }, [])

      const openPanel = useCallback(() => {
        setConfirming(null)
        const ready = Boolean(state && state.configured)
        setView(ready ? 'job' : 'settings')
        setPickerOpen(!jobName)
        setOpen(true)
        // 打开时拉一次最新状态，胶囊和列表别停在挂载那一刻。
        void loadState(true)
      }, [jobName, state, loadState])

      useLayoutEffect(() => {
        if (!open) return undefined
        const measure = () => {
          const anchor = anchorRef.current
          if (!anchor) return
          const rect = anchor.getBoundingClientRect()
          const width = Math.min(480, window.innerWidth - 24)
          const left = Math.min(Math.max(12, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 12)
          setPlacement({ left: left, bottom: Math.max(12, window.innerHeight - rect.top + 8) })
        }
        measure()
        window.addEventListener('resize', measure)
        window.addEventListener('scroll', measure, true)
        return () => {
          window.removeEventListener('resize', measure)
          window.removeEventListener('scroll', measure, true)
        }
      }, [open])

      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          const panel = panelRef.current
          const anchor = anchorRef.current
          if (panel && panel.contains(event.target)) return
          if (anchor && anchor.contains(event.target)) return
          closePanel()
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
          // 在选 job 的列表里，Esc 先退回 job 页，再按一次才关面板。
          if (pickerOpen) {
            setPickerOpen(false)
            setQuery('')
            return
          }
          if (view !== 'job') {
            setView('job')
            return
          }
          closePanel()
        }
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open, closePanel, pickerOpen, view])

      const configured = Boolean(state && state.configured)
      const authOk = Boolean(state && state.auth && state.auth.ok)
      // 链接安装的 Host 半区要重启 DSH 才会换新代码；只刷新页面时这里会一直是 true。
      const hostStale = Boolean(loaded && configured && state && !Array.isArray(state.recent))

      /** job 的展示名：Jenkins 的 displayName（通常是中文）优先，没有就用原名。 */
      const jobLabel = (name) => {
        const row = state && state.jobs ? state.jobs.find((job) => job.name === name) : null
        if (detail && detail.name === name && detail.displayName) return detail.displayName
        return row ? row.displayName || row.name : name
      }

      /** 展示名和原名不一样时，把原名作为第二行小字。 */
      const jobRaw = (name) => {
        const row = state && state.jobs ? state.jobs.find((job) => job.name === name) : null
        const display = row ? row.displayName : (detail && detail.name === name ? detail.displayName : '')
        if (!display || display === name) return ''
        return name
      }

      const pickJob = (name) => {
        rememberJob(name)
        setJobName(name)
        setPickerOpen(false)
        setQuery('')
        setConfirming(null)
        // 不清 trackers：上一个 job 的构建还在跑，切回来要继续看到进度。
        setNotice(null)
        setView('job')
        // 记一次「最近使用」：写盘在 Host，重启后还在。
        void call('config', { action: 'touch', job: name })
          .then((result) => {
            if (result && result.recent) setState((previous) => (previous ? Object.assign({}, previous, { recent: result.recent }) : previous))
          })
          .catch(() => {})
      }

      /** 先在 Host 侧解析一遍参数（不发构建），拿到的快照就是确认框和真正提交的内容。 */
      const startTrigger = async () => {
        if (!detail) return
        setBusy('confirm')
        try {
          const result = await call('trigger', { job: detail.name, params: form, confirm: false })
          if (!result.params) throw new Error(result.message || tt(t, 'triggerFailed'))
          setNotice(null)
          setConfirming(result.params)
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setBusy('')
        }
      }

      const doTrigger = async () => {
        if (!detail || !confirming) return
        // 提交确认框里那一份参数，而不是可能已经被改过的表单。
        const snapshot = {}
        for (const param of confirming) snapshot[param.name] = param.value
        const startedAt = Date.now()
        setBusy('trigger')
        try {
          const result = await call('trigger', { job: detail.name, params: snapshot, confirm: true })
          setConfirming(null)
          if (result.ok) {
            const tracker = {
              name: detail.name,
              // 没有 Location 时不能直接拿上一号当本次构建。
              queueUrl: result.queueUrl || '',
              number: 0,
              phase: 'queued',
              mode: result.queueUrl ? 'queue' : 'watch',
              startedAt: startedAt,
              errorCount: 0,
            }
            setTrackers((map) => Object.assign({}, map, { [detail.name]: tracker }))
            setNotice({ kind: 'ok', text: tt(t, 'queued') })
            void loadState(true)
          } else {
            setNotice({ kind: 'error', text: result.message || tt(t, 'triggerFailed') })
          }
        } catch (error) {
          setConfirming(null)
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setBusy('')
        }
      }

      const stopBuild = async () => {
        if (!tracked || !(tracked.number > 0)) return
        setBusy('stop')
        try {
          await call('cancel', { job: tracked.name, number: tracked.number })
          setNotice({ kind: 'ok', text: tt(t, 'stopRequested') })
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setBusy('')
        }
      }

      const openLog = async (number) => {
        setBusy('log')
        try {
          const data = await call('log', { job: jobName, number: number, tail: 200 })
          setLog(data)
          setView('log')
          setNotice(null)
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setBusy('')
        }
      }

      const fillLastParams = async () => {
        setBusy('last')
        try {
          const data = await call('lastParams', { job: jobName })
          const next = Object.assign({}, form)
          for (const param of (detail && detail.params) || []) {
            if (Object.prototype.hasOwnProperty.call(data.params, param.name)) {
              next[param.name] = param.kind === 'bool' ? /^(true|on|1|yes)$/i.test(String(data.params[param.name])) : String(data.params[param.name])
            }
          }
          setForm(next)
          setNotice({ kind: 'ok', text: tt(t, 'filledFromBuild', { number: data.number }) })
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setBusy('')
        }
      }

      // 面板开着时每 5 秒同步一次链状态：链在 Host 侧跑，刷新页面也不受影响。
      useEffect(() => {
        if (!open || !configured) return undefined
        let cancelled = false
        let timer = 0
        const tick = async () => {
          try {
            const data = await call('chainStatus', {})
            if (!cancelled && data && data.chain) setChain(data.chain)
          } catch (error) {
            /* 下一轮再试 */
          }
          if (!cancelled) timer = window.setTimeout(tick, 5000)
        }
        timer = window.setTimeout(tick, 200)
        return () => {
          cancelled = true
          window.clearTimeout(timer)
        }
      }, [open, configured])

      const queueCurrentJob = () => {
        if (!detail) return
        const params = {}
        for (const param of detail.params) params[param.name] = form[param.name]
        setChainDraft((list) => list.concat([{ job: detail.name, title: detail.displayName || detail.name, params }]))
        setNotice({ kind: 'ok', text: tt(t, 'chainQueued', { n: chainDraft.length + 1 }) })
      }

      const startChain = async () => {
        if (chainDraft.length === 0) return
        setChainBusy('start')
        try {
          // 参数里可能有布尔值，Host 会按 job 定义再解析一遍。
          const data = await call('chainStart', {
            steps: chainDraft.map((item) => ({ job: item.job, params: item.params })),
          })
          if (data.chain) setChain(data.chain)
          setChainDraft([])
          setView('chain')
          setNotice({ kind: 'ok', text: tt(t, 'chainStarted') })
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setChainBusy('')
        }
      }

      const stopChain = async () => {
        setChainBusy('stop')
        try {
          const data = await call('chainStop', {})
          if (data.chain) setChain(data.chain)
          setNotice({ kind: 'ok', text: tt(t, 'chainStopRequested') })
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setChainBusy('')
        }
      }

      const togglePin = async (name) => {
        const pinned = (state && state.pinned ? state.pinned : []).slice()
        const has = pinned.indexOf(name) !== -1
        try {
          await call('config', { action: 'pin', job: name, pinned: !has })
          // 顺序由 Host 决定，重新读一遍，免得星标变了列表没动。
          await loadState(true)
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        }
      }

      const saveSettings = async () => {
        if (!draft) return
        setBusy('save')
        try {
          const result = await call('config', { action: 'save', serverUrl: draft.serverUrl, username: draft.username, apiToken: draft.apiToken })
          setNotice({ kind: 'ok', text: result.message || tt(t, 'saved') })
          setDraft(Object.assign({}, draft, { apiToken: '' }))
          await loadState(true)
          setView('job')
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setBusy('')
        }
      }

      const testSettings = async () => {
        if (!draft) return
        setBusy('test')
        try {
          const result = await call('config', { action: 'test', serverUrl: draft.serverUrl, username: draft.username, apiToken: draft.apiToken })
          setNotice({ kind: result.ok ? 'ok' : 'error', text: result.ok ? tt(t, 'connectedAs', { user: result.user }) : result.message })
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setBusy('')
        }
      }

      // ---------------------------------------------------------------- 胶囊

      const trackedLive = tracked && (tracked.phase === 'queued' || tracked.phase === 'running')
      // 胶囊跟「当前选中的 job」，没选过才退回默认 job。
      const pillJobName = jobName || (state && state.defaultJob) || ''
      const pillJobRow = state && state.jobs ? state.jobs.find((job) => job.name === pillJobName) : null
      const pillKind = resultKind(pillJobRow && pillJobRow.last)

      let pillTone = 'muted'
      let pillText = tt(t, 'notConfigured')
      if (!loaded) {
        pillTone = 'muted'
        pillText = tt(t, 'connecting')
      } else if (configured && !authOk) {
        pillTone = 'error'
        pillText = tt(t, 'authFailed')
      } else if (chain && chain.status === 'running') {
        pillTone = 'brand'
        pillText = tt(t, 'pillChain', { done: chain.done, total: chain.total })
      } else if (trackedLive) {
        pillTone = 'brand'
        pillText = tracked.number > 0 ? tt(t, 'pillRunning', { number: tracked.number }) : tt(t, 'pillQueued')
      } else if (configured) {
        pillTone = pillKind === 'ok' ? 'ok' : pillKind === 'fail' || pillKind === 'aborted' ? 'error' : 'default'
        pillText = pillJobRow && pillJobRow.last ? `#${pillJobRow.last.number}` : tt(t, 'idle')
      }
      const pillGlyph = trackedLive || !pillJobRow || !pillJobRow.last ? '' : resultGlyph(pillKind)
      // 胶囊上优先显示 Jenkins 里的中文任务名，没有就退回原名。
      const pillLabel = configured && pillJobRow ? pillJobRow.displayName || pillJobRow.name : tt(t, 'title')

      const pill = h(
        'span',
        { className: 'djk-anchor' },
        h(
          'button',
          {
            type: 'button',
            ref: anchorRef,
            className: 'djk-pill',
            'aria-expanded': open ? 'true' : 'false',
            'aria-label': tt(t, 'openAria'),
            title: pillJobRow ? `${pillJobRow.displayName}（${pillJobRow.name}）` : tt(t, 'title'),
            onClick: () => (open ? closePanel() : openPanel()),
          },
          h(JenkinsGlyph),
          h('span', { className: 'djk-pill-label' }, pillLabel),
          h('span', { className: 'djk-pill-dot' }, '·'),
          trackedLive ? h('span', { className: 'djk-spin' }) : null,
          h('span', { className: 'djk-pill-state', 'data-tone': pillTone }, `${pillGlyph ? `${pillGlyph} ` : ''}${pillText}`),
        ),
      )

      // ---------------------------------------------------------------- 面板

      const header = h(
        'div',
        { className: 'djk-head' },
        h('span', { className: 'djk-dot', 'data-tone': !configured ? '' : authOk ? 'ok' : 'error' }),
        h('span', { className: 'djk-title' }, tt(t, 'title')),
        h('span', { className: 'djk-server' }, configured ? (state && state.config ? state.config.serverUrl : '') : tt(t, 'notConfigured')),
        h(
          'button',
          {
            type: 'button',
            className: 'djk-link',
            'aria-label': tt(t, 'chainTitle'),
            onClick: () => {
              setView(view === 'chain' ? 'job' : 'chain')
              setNotice(null)
            },
          },
          chainDraft.length > 0 || (chain && chain.status === 'running')
            ? `${tt(t, 'chainTitle')} ${chainDraft.length > 0 ? chainDraft.length : `${chain.done}/${chain.total}`}`
            : tt(t, 'chainTitle'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'djk-icon-btn',
            title: tt(t, 'refresh'),
            'aria-label': tt(t, 'refresh'),
            disabled: busy === 'state',
            onClick: async () => {
              setBusy('state')
              try {
                await loadState(true)
                if (jobName) await loadJob(jobName, true)
              } finally {
                setBusy('')
              }
            },
          },
          h(RefreshGlyph),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'djk-icon-btn',
            title: tt(t, 'settings'),
            'aria-label': tt(t, 'settings'),
            onClick: () => {
              setDraft({
                serverUrl: (state && state.config && state.config.serverUrl) || '',
                username: (state && state.config && state.config.username) || '',
                apiToken: '',
              })
              setView(view === 'settings' ? 'job' : 'settings')
              setNotice(null)
            },
          },
          h(GearGlyph),
        ),
        h('button', { type: 'button', className: 'djk-icon-btn', title: tt(t, 'close'),
            'aria-label': tt(t, 'close'), onClick: closePanel }, '✕'),
      )

      const noticeNode = notice ? h('div', { className: 'djk-notice', 'data-kind': notice.kind }, notice.text) : null

      // 设置视图 ---------------------------------------------------------
      const settingsBody = draft
        ? h(
            React.Fragment,
            null,
            h(
              'div',
              { className: 'djk-picker-head' },
              h(
                'button',
                { type: 'button', className: 'djk-link djk-back', onClick: () => setView('job') },
                `← ${tt(t, 'back')}`,
              ),
              h('span', { className: 'djk-grow' }),
              h('span', { className: 'djk-hint' }, tt(t, 'settings')),
            ),
            h(
              'div',
              { className: 'djk-form' },
              h(
                'label',
                { className: 'djk-field' },
                h('span', { className: 'djk-field-label' }, tt(t, 'fieldServer')),
                h('input', {
                  className: 'djk-input',
                  value: draft.serverUrl,
                  placeholder: 'https://jenkins.example.com',
                  onChange: (event) => setDraft(Object.assign({}, draft, { serverUrl: event.target.value })),
                }),
              ),
              h(
                'label',
                { className: 'djk-field' },
                h('span', { className: 'djk-field-label' }, tt(t, 'fieldUser')),
                h('input', {
                  className: 'djk-input',
                  value: draft.username,
                  onChange: (event) => setDraft(Object.assign({}, draft, { username: event.target.value })),
                }),
              ),
              h(
                'label',
                { className: 'djk-field' },
                h('span', { className: 'djk-field-label' }, tt(t, 'fieldToken')),
                h('input', {
                  className: 'djk-input',
                  type: 'password',
                  value: draft.apiToken,
                  placeholder: (state && state.config && state.config.tokenHint) || tt(t, 'tokenPlaceholder'),
                  onChange: (event) => setDraft(Object.assign({}, draft, { apiToken: event.target.value })),
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'djk-link djk-token-link',
                    onClick: () => {
                      const base = String(draft.serverUrl || '').trim().replace(/\/+$/, '')
                      if (!base) return
                      const user = String(draft.username || '').trim()
                      const path = user ? `user/${encodeURIComponent(user)}/configure` : 'me/configure'
                      // 直接跳到 Jenkins 的账号页，API Token 那一节就在里面。
                      window.open(`${base}/${path}`, '_blank', 'noopener')
                    },
                  },
                  tt(t, 'getToken'),
                ),
              ),
            ),
            h(
              'div',
              { className: 'djk-foot' },
              h('span', { className: 'djk-hint djk-grow' }, tt(t, 'tokenHint')),
              h('button', { type: 'button', className: 'djk-btn', disabled: busy === 'test', onClick: testSettings }, busy === 'test' ? tt(t, 'testing') : tt(t, 'testConnection')),
              h('button', { type: 'button', className: 'djk-btn djk-btn-primary', disabled: busy === 'save', onClick: saveSettings }, busy === 'save' ? tt(t, 'saving') : tt(t, 'save')),
            ),
          )
        : h('div', { className: 'djk-empty' }, tt(t, 'loading'))

      // 日志视图 ---------------------------------------------------------
      const logBody = log
        ? h(
            React.Fragment,
            null,
            h(
              'div',
              { className: 'djk-head' },
              h(
                'button',
                { type: 'button', className: 'djk-icon-btn', title: tt(t, 'back'),
              'aria-label': tt(t, 'back'), onClick: () => setView('job') },
                h(BackGlyph),
              ),
              h('span', { className: 'djk-jobname' }, `#${log.number} · ${jobLabel(log.job || jobName)}`),
              h('span', { className: 'djk-row-meta' }, tt(t, 'logLines', { total: log.totalLines })),
              h('span', { className: 'djk-grow' }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'djk-link',
                  onClick: () =>
                    window.open(
                      `${state.config.serverUrl}/job/${encodeURIComponent(log.job || jobName)}/${log.number}/console`,
                      '_blank',
                      'noopener',
                    ),
                },
                tt(t, 'openInJenkins'),
              ),
            ),
            log.suspicious && log.suspicious.length > 0
              ? h(
                  'div',
                  { className: 'djk-suspicious' },
                  h('b', null, tt(t, 'suspicious')),
                  log.suspicious.map((line, index) => h('div', { key: `s${index}` }, line)),
                )
              : null,
            h(
              'pre',
              { className: 'djk-log' },
              log.lines.map((line, index) =>
                h(
                  'span',
                  {
                    key: `l${index}`,
                    className: 'djk-log-line',
                    'data-bad': BAD_LINE.test(line) ? 'true' : 'false',
                  },
                  `${line}\n`,
                ),
              ),
            ),
            log.truncated ? h('div', { className: 'djk-hint' }, tt(t, 'truncated', { total: log.totalLines })) : null,
          )
        : h('div', { className: 'djk-empty' }, tt(t, 'loading'))

      // job 视图 ---------------------------------------------------------
      const allJobs = (state && state.jobs) || []
      const pinned = (state && state.pinned) || []
      const recent = (state && state.recent) || []
      const byName = {}
      for (const job of allJobs) byName[job.name] = job
      const needle = query.trim().toLowerCase()
      const matches = (job) =>
        needle === '' ||
        job.name.toLowerCase().indexOf(needle) !== -1 ||
        String(job.displayName || '').toLowerCase().indexOf(needle) !== -1

      // 分组：固定 → 最近使用 → 其余。搜索时压平成一个结果列表。
      const pinnedJobs = pinned.map((name) => byName[name]).filter(Boolean)
      const pinnedSet = new Set(pinnedJobs.map((job) => job.name))
      const recentJobs = recent
        .filter((name) => !pinnedSet.has(name))
        .map((name) => byName[name])
        .filter(Boolean)
      const recentSet = new Set(recentJobs.map((job) => job.name))
      const otherJobs = allJobs.filter((job) => !pinnedSet.has(job.name) && !recentSet.has(job.name))
      const sections = needle !== ''
        ? [{ title: '', jobs: allJobs.filter(matches) }]
        : [
            { title: tt(t, 'groupPinned'), jobs: pinnedJobs },
            { title: tt(t, 'groupRecent'), jobs: recentJobs },
            { title: tt(t, 'groupAll'), jobs: otherJobs },
          ].filter((section) => section.jobs.length > 0)

      const rowFor = (job) => {
        const kind = resultKind(job.last)
        const pinnedHere = pinnedSet.has(job.name)
        const label = job.displayName && job.displayName !== job.name ? job.displayName : job.name
        return h(
          'div',
          { key: job.name, className: 'djk-row', 'data-active': job.name === jobName ? 'true' : 'false' },
          h(
            'button',
            { type: 'button', className: 'djk-row-main', onClick: () => pickJob(job.name), title: `${label}（${job.name}）` },
            h(
              'span',
              { className: 'djk-row-text' },
              h('span', { className: 'djk-row-name' }, label),
              job.displayName && job.displayName !== job.name
                ? h('span', { className: 'djk-row-raw' }, job.name)
                : null,
            ),
            job.last ? h('span', { className: 'djk-badge', 'data-tone': kind }, `${resultGlyph(kind)} #${job.last.number}`) : null,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'djk-icon-btn',
              title: tt(t, 'pin'),
              'aria-label': tt(t, 'pin'),
              'aria-pressed': pinnedHere ? 'true' : 'false',
              style: { width: '18px', height: '18px', color: pinnedHere ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-tertiary)' },
              onClick: () => togglePin(job.name),
            },
            h(StarGlyph, { filled: pinnedHere }),
          ),
        )
      }

      const picker = h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'djk-picker-head' },
          h(
            'button',
            {
              type: 'button',
              className: 'djk-link djk-back',
              onClick: () => {
                setPickerOpen(false)
                setQuery('')
              },
            },
            `← ${tt(t, 'back')}`,
          ),
          h('span', { className: 'djk-grow' }),
          h('span', { className: 'djk-hint' }, jobName ? `${tt(t, 'switchJob')} · ${jobLabel(jobName)}` : ''),
        ),
        h('input', {
          className: 'djk-search',
          value: query,
          autoFocus: true,
          placeholder: tt(t, 'searchJobs'),
          onChange: (event) => setQuery(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && sections.length > 0 && sections[0].jobs.length > 0) {
              event.preventDefault()
              pickJob(sections[0].jobs[0].name)
            }
          },
        }),
        h(
          'div',
          { className: 'djk-list' },
          sections.length === 0
            ? h('div', { className: 'djk-empty' }, tt(t, 'noJobs'))
            : sections.map((section) =>
                h(
                  React.Fragment,
                  { key: `s:${section.title}` },
                  section.title !== ''
                    ? h('div', { className: 'djk-group' }, section.title, h('span', { className: 'djk-group-count' }, String(section.jobs.length)))
                    : null,
                  section.jobs.map(rowFor),
                ),
              ),
        ),
      )

      const locked = Boolean(confirming)
      const paramFields = ((detail && detail.params) || []).map((param) => {
        const value = form[param.name]
        const labelText = param.description || param.name
        if (param.kind === 'bool') {
          return h(
            'label',
            { className: 'djk-check', key: param.name },
            h('input', {
              type: 'checkbox',
              checked: value === true,
              disabled: locked,
              onChange: (event) => setForm(Object.assign({}, form, { [param.name]: event.target.checked })),
            }),
            h('span', { className: 'djk-check-text', title: labelText }, labelText),
          )
        }
        // Jenkins 的参数描述经常是好几百字的帮助文本，标签只留一行，全文放 title。
        const label = h(
          'span',
          { className: 'djk-field-label' },
          h('span', { className: 'djk-field-text', title: labelText }, labelText),
          param.required ? h('b', { className: 'djk-req' }, '*') : null,
          h('span', { className: 'djk-field-name' }, param.name),
        )
        if (param.kind === 'select' && param.choices.length > 0) {
          const current = value === undefined || value === '' ? param.choices[0] : value
          // 默认值可能不在候选里（Jenkins 的分支列表会变），补一项免得显示空白。
          const options = param.choices.indexOf(current) === -1 ? [current].concat(param.choices) : param.choices
          return h(
            'label',
            { className: 'djk-field', key: param.name },
            label,
            h(
              'select',
              {
                className: 'djk-input',
                value: current,
                disabled: locked,
                onChange: (event) => setForm(Object.assign({}, form, { [param.name]: event.target.value })),
              },
              options.map((choice) => h('option', { key: choice, value: choice }, choice)),
            ),
          )
        }
        return h(
          'label',
          { className: 'djk-field', key: param.name },
          label,
          h('input', {
            className: 'djk-input',
            value: value === undefined ? '' : value,
            disabled: locked,
            placeholder: param.defaultValue || tt(t, 'valuePlaceholder'),
            onChange: (event) => setForm(Object.assign({}, form, { [param.name]: event.target.value })),
          }),
        )
      })

      const confirmNode = confirming
        ? h(
            'div',
            { className: 'djk-confirm' },
            h('div', { className: 'djk-confirm-title' }, tt(t, 'confirmTitle', { job: detail ? `${jobLabel(detail.name)}${jobRaw(detail.name) ? `（${detail.name}）` : ''}` : '' })),
            h(
              'div',
              { className: 'djk-confirm-body' },
              confirming.length === 0
                ? h('span', { className: 'djk-hint' }, tt(t, 'noParams'))
                : confirming.map((param) =>
                    h(
                      'div',
                      { className: 'djk-confirm-row', key: param.name },
                      h('span', { className: 'djk-confirm-key' }, `${param.name}=`),
                      h('span', { className: 'djk-confirm-val', title: param.value }, param.value === '' ? '(空)' : param.value),
                    ),
                  ),
            ),
            h(
              'div',
              { className: 'djk-foot' },
              h('span', { className: 'djk-hint djk-grow' }, tt(t, 'confirmHint')),
              h('button', { type: 'button', className: 'djk-btn', onClick: () => setConfirming(null) }, tt(t, 'cancel')),
              h('button', { type: 'button', className: 'djk-btn djk-btn-primary', disabled: busy === 'trigger', onClick: doTrigger }, busy === 'trigger' ? tt(t, 'triggering') : tt(t, 'confirmTrigger')),
            ),
          )
        : null

      const trackNode = tracked
        ? h(
            'div',
            {
              className: 'djk-track',
              'data-tone': tracked.phase === 'done' ? (resultKind({ result: tracked.result }) === 'ok' ? 'ok' : 'fail') : '',
            },
            tracked.phase === 'queued' || tracked.phase === 'running' ? h('span', { className: 'djk-spin' }) : null,
            h(
              'span',
              { className: 'djk-track-main' },
              tracked.phase === 'queued'
                ? `${tt(t, 'trackQueued')}${tracked.why ? ` · ${tracked.why}` : ''}`
                : tracked.phase === 'running'
                  ? `#${tracked.number} ${tt(t, 'stateRunning')} · ${formatDuration((clock - (tracked.startedAt || clock)) / 1)}`
                  : tracked.phase === 'done'
                    ? `#${tracked.number} ${resultText(t, resultKind({ result: tracked.result }))} · ${formatDuration(tracked.duration)}`
                    : tracked.phase === 'cancelled'
                      ? tt(t, 'trackCancelled')
                      : tracked.error || tt(t, 'trackUnknown'),
            ),
            tracked.number > 0 && (tracked.phase === 'running' || tracked.phase === 'done')
              ? h('button', { type: 'button', className: 'djk-link', disabled: busy === 'log', onClick: () => openLog(tracked.number) }, tt(t, 'viewLog'))
              : null,
            tracked.phase === 'running'
              ? h('button', { type: 'button', className: 'djk-link', disabled: busy === 'stop', onClick: stopBuild }, tt(t, 'stop'))
              : null,
          )
        : null

      const trackError =
        tracked && tracked.error && (tracked.phase === 'queued' || tracked.phase === 'running')
          ? h('div', { className: 'djk-hint' }, tt(t, 'pollRetrying', { error: tracked.error }))
          : null

      const builds = (detail && detail.builds) || []
      const buildsNode = h(
        'div',
        { className: 'djk-section' },
        h(
          'div',
          { className: 'djk-section-head' },
          h('span', { className: 'djk-grow' }, tt(t, 'recentBuilds')),
          h('button', { type: 'button', className: 'djk-link', onClick: () => loadJob(jobName, true) }, tt(t, 'reloadJob')),
        ),
        builds.length === 0
          ? h('div', { className: 'djk-empty' }, tt(t, 'noBuilds'))
          : builds.slice(0, 6).map((build, index) => {
              const kind = resultKind(build)
              const live =
                build.building === true ||
                (tracked && tracked.number === build.number && (tracked.phase === 'queued' || tracked.phase === 'running'))
              const mine = Boolean(build.author && state && state.auth && build.author === state.auth.user)
              const startedAt = build.timestamp || Date.now()
              return h(
                'button',
                {
                  type: 'button',
                  className: 'djk-build',
                  key: build.number,
                  style: { animationDelay: `${index * 22}ms` },
                  onClick: () => openLog(build.number),
                },
                h('span', { className: 'djk-build-dot', 'data-tone': kind, 'data-live': live ? 'true' : 'false' }),
                h('span', { className: 'djk-build-num' }, `#${build.number}`),
                h('span', { className: 'djk-build-state', 'data-tone': kind }, live ? tt(t, 'stateRunning') : resultText(t, kind)),
                build.author
                  ? h(
                      'span',
                      { className: 'djk-author', 'data-mine': mine ? 'true' : 'false', title: mine ? `${build.author} · ${tt(t, 'authorYou')}` : build.author },
                      mine ? tt(t, 'authorSelf') : build.author,
                    )
                  : h('span', { className: 'djk-grow' }),
                h(
                  'span',
                  { className: 'djk-build-meta' },
                  live
                    ? `${formatDuration(Math.max(0, clock - startedAt))} · ${tt(t, 'stateRunning')}`
                    : `${build.duration ? formatDuration(build.duration) : '—'} · ${formatRelative(t, build.timestamp)}`,
                ),
              )
            }),
      )

      const jobBody = !loaded
        ? h('div', { className: 'djk-empty' }, tt(t, 'connecting'))
        : !configured
          ? h(
              React.Fragment,
              null,
              h('div', { className: 'djk-empty' }, tt(t, 'needConfig')),
              h('div', { className: 'djk-foot' }, h('span', { className: 'djk-grow' }), h('button', { type: 'button', className: 'djk-btn djk-btn-primary', onClick: () => setView('settings') }, tt(t, 'goSettings'))),
            )
          : h(
            React.Fragment,
            null,
            !authOk
              ? h(
                  'div',
                  { className: 'djk-notice', 'data-kind': 'error' },
                  `${tt(t, 'authFailed')}${state && state.auth && state.auth.error ? `：${state.auth.error}` : ''}`,
                )
              : null,
            hostStale ? h('div', { className: 'djk-notice', 'data-kind': 'error' }, tt(t, 'hostStale')) : null,
            pickerOpen
              ? picker
              : h(
                  React.Fragment,
                  null,
                  h(
                    'div',
                    { className: 'djk-jobbar' },
                    h(
                      'span',
                      { className: 'djk-jobtitle' },
                      h(
                        'span',
                        { className: 'djk-jobname', title: jobName === '' ? '' : `${jobLabel(jobName)}（${jobName}）` },
                        jobName === '' ? tt(t, 'noJob') : jobLabel(jobName),
                      ),
                      jobRaw(jobName) ? h('span', { className: 'djk-jobraw' }, jobRaw(jobName)) : null,
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'djk-icon-btn',
                        title: tt(t, 'pin'),
                        'aria-label': tt(t, 'pin'),
                        style: { color: pinned.indexOf(jobName) !== -1 ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-tertiary)' },
                        onClick: () => togglePin(jobName),
                      },
                      h(StarGlyph, { filled: pinned.indexOf(jobName) !== -1 }),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'djk-icon-btn',
                        title: tt(t, 'openInJenkins'),
                        'aria-label': tt(t, 'openInJenkins'),
                        onClick: () => window.open(`${state.config.serverUrl}/job/${encodeURIComponent(jobName)}`, '_blank', 'noopener'),
                      },
                      h(ExternalGlyph),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'djk-link',
                        onClick: () => {
                          setPickerOpen(true)
                          setQuery('')
                        },
                      },
                      tt(t, 'switchJob'),
                    ),
                  ),
                  detail
                    ? h(
                        React.Fragment,
                        null,
                        detail.description
                          ? h('div', { className: 'djk-hint', title: detail.description }, detail.description.split('\n')[0])
                          : null,
                        paramFields.length > 0
                          ? h('div', { className: 'djk-params' }, paramFields)
                          : h('div', { className: 'djk-hint' }, tt(t, 'noParams')),
                        h(
                          'div',
                          { className: 'djk-actions' },
                          h('span', { className: 'djk-hint djk-grow' }, tt(t, 'triggerHint')),
                          h('button', { type: 'button', className: 'djk-btn', disabled: busy === 'last' || !detail.lastBuild, onClick: fillLastParams }, tt(t, 'fillLast')),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'djk-btn',
                              title: tt(t, 'chainAdd'),
                              'aria-label': tt(t, 'chainAdd'),
                              onClick: queueCurrentJob,
                            },
                            tt(t, 'chainAdd'),
                          ),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'djk-btn djk-btn-primary',
                              disabled: !detail.buildable || busy === 'trigger' || busy === 'confirm',
                              onClick: startTrigger,
                            },
                            busy === 'confirm' ? tt(t, 'checking') : tt(t, 'trigger'),
                          ),
                        ),
                        confirmNode,
                        trackNode,
                        trackError,
                        h('div', { className: 'djk-rule' }),
                        buildsNode,
                      )
                    : h('div', { className: 'djk-empty' }, tt(t, 'loadingJob')),
                ),
          )

      // 构建链 -----------------------------------------------------------
      const stepText = (status) =>
        ({
          pending: tt(t, 'stepPending'),
          queued: tt(t, 'stepQueued'),
          running: tt(t, 'stateRunning'),
          success: tt(t, 'stateSuccess'),
          failure: tt(t, 'stateFailure'),
          aborted: tt(t, 'stateAborted'),
          unstable: tt(t, 'stateUnstable'),
          error: tt(t, 'stepError'),
          skipped: tt(t, 'stepSkipped'),
          stopped: tt(t, 'stepStopped'),
          unknown: tt(t, 'stateUnknown'),
        })[status] || status

      const stepGlyph = (status) =>
        status === 'success'
          ? '✓'
          : status === 'running' || status === 'queued'
            ? '…'
            : status === 'pending'
              ? '·'
              : status === 'skipped' || status === 'stopped'
                ? '–'
                : '✕'

      const chainTone = (status) =>
        status === 'success' ? 'ok' : status === 'pending' || status === 'running' || status === 'queued' ? '' : 'fail'

      const chainRunning = Boolean(chain && chain.status === 'running')

      const chainBody = h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'djk-picker-head' },
          h(
            'button',
            {
              type: 'button',
              className: 'djk-link djk-back',
              onClick: () => setView('job'),
            },
            `← ${tt(t, 'back')}`,
          ),
          h('span', { className: 'djk-grow' }),
          h('span', { className: 'djk-hint' }, tt(t, 'chainTitle')),
        ),
        h(
          'div',
          { className: 'djk-chainhead' },
          tt(t, 'chainQueue'),
          h('span', { className: 'djk-group-count' }, String(chainDraft.length)),
        ),
        chainDraft.length === 0
          ? h('div', { className: 'djk-empty' }, tt(t, 'chainEmpty'))
          : h(
              'div',
              { className: 'djk-chainlist' },
              chainDraft.map((item, index) =>
                h(
                  'div',
                  { className: 'djk-chainrow', key: `${index}-${item.job}` },
                  h('span', { className: 'djk-chainidx' }, String(index + 1)),
                  h(
                    'span',
                    { className: 'djk-row-text' },
                    h('span', { className: 'djk-row-name' }, item.title),
                    h('span', { className: 'djk-row-raw' }, `${item.job} · ${Object.keys(item.params).length}`),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'djk-icon-btn',
                      title: tt(t, 'chainRemove'),
                      'aria-label': tt(t, 'chainRemove'),
                      onClick: () => setChainDraft((list) => list.filter((row, at) => at !== index)),
                    },
                    '✕',
                  ),
                ),
              ),
            ),
        h(
          'div',
          { className: 'djk-actions' },
          h('span', { className: 'djk-hint djk-grow' }, tt(t, 'chainHint')),
          chainRunning
            ? h(
                'button',
                { type: 'button', className: 'djk-btn', disabled: chainBusy !== '', onClick: stopChain },
                chainBusy === 'stop' ? tt(t, 'stopping') : tt(t, 'chainStop'),
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'djk-btn',
              disabled: chainDraft.length === 0 || chainBusy !== '',
              onClick: () => setChainDraft([]),
            },
            tt(t, 'chainClear'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'djk-btn djk-btn-primary',
              disabled: chainDraft.length === 0 || chainBusy !== '' || chainRunning,
              onClick: startChain,
            },
            chainBusy === 'start' ? tt(t, 'chainStarting') : tt(t, 'chainStart'),
          ),
        ),
        chain
          ? h(
              React.Fragment,
              null,
              h(
                'div',
                { className: 'djk-chainhead' },
                tt(t, 'chainProgress'),
                h('span', { className: 'djk-group-count' }, `${chain.done}/${chain.total}`),
              ),
              h(
                'div',
                { className: 'djk-chainlist' },
                chain.steps.map((step, index) =>
                  h(
                    'div',
                    { className: 'djk-chainrow', key: `${step.job}-${index}`, title: step.error || '' },
                    h('span', { className: 'djk-chainidx' }, String(index + 1)),
                    h(
                      'span',
                      { className: 'djk-row-text' },
                      h('span', { className: 'djk-row-name' }, step.title),
                      h('span', { className: 'djk-row-raw' }, step.error || step.job),
                    ),
                    h(
                      'span',
                      { className: 'djk-badge', 'data-tone': chainTone(step.status) },
                      `${stepGlyph(step.status)} ${step.number > 0 ? `#${step.number}` : stepText(step.status)}`,
                    ),
                  ),
                ),
              ),
            )
          : null,
      )

      const body = view === 'settings' ? settingsBody : view === 'log' ? logBody : view === 'chain' ? chainBody : jobBody

      const panel = open
        ? h(
            'div',
            {
              className: cx('djk-panel', busy ? 'djk-busy' : ''),
              ref: panelRef,
              style: placement ? { left: `${placement.left}px`, bottom: `${placement.bottom}px` } : { left: '-9999px', bottom: '-9999px' },
            },
            header,
            noticeNode,
            h('div', { className: 'djk-rule' }),
            h('div', { className: 'djk-body', key: view }, body),
          )
        : null

      return h(React.Fragment, null, pill, panel && placement ? createPortal(panel, document.body) : null)
    }

    // =====================================================================
    // 输入框 @ 提及：@jenkins 列出所有 job（固定优先 + 中文名）
    // =====================================================================

    /** @ 候选用的一次性缓存，5 秒内不重复打 Host。 */
    let mentionCache = { at: 0, state: null }

    function fetchMentionState() {
      if (mentionCache.state && Date.now() - mentionCache.at < 5000) return Promise.resolve(mentionCache.state)
      return call('state').then((data) => {
        mentionCache = { at: Date.now(), state: data }
        return data
      })
    }

    /** 分组标题按界面语言粗略切一下（这里拿不到 slot 的 t）。 */
    const MENTION_EN = String((typeof navigator !== 'undefined' && navigator.language) || '')
      .toLowerCase()
      .indexOf('en') === 0
    const SECTION = {
      pinned: MENTION_EN ? 'Pinned' : '固定',
      recent: MENTION_EN ? 'Recent' : '最近使用',
      all: MENTION_EN ? 'All jobs' : '全部',
    }

    /** XML 属性转义：job 名里可能有引号/尖括号。 */
    function escapeAttr(value) {
      return String(value == null ? '' : value)
        .replace(/&/gu, '&amp;')
        .replace(/"/gu, '&quot;')
        .replace(/</gu, '&lt;')
        .replace(/>/gu, '&gt;')
    }

    /** job 名 → 摘要，chip 序列化时补中文名用。 */
    const jobIndex = new Map()

    /**
     * `@` 触发源：敲 @ 就能按中文名 / 原名挑 job，固定和最近使用排在最前。
     * 选中后草稿里是一个 chip，提交时由 codec.serialize 变成
     * `<jenkins-job name="…" title="…"/>`，模型据此调 jenkins 工具。
     */
    function buildJobSource() {
      return {
        trigger: '@',
        name: 'jenkins',
        order: 10,
        async candidates(session, request) {
          const signal = request && request.signal
          if (request && request.quoted === true) return []
          let state
          try {
            state = await fetchMentionState()
          } catch (error) {
            return []
          }
          if (signal && signal.aborted) return []
          if (!state || state.configured !== true) return []

          const jobs = Array.isArray(state.jobs) ? state.jobs : []
          const pinned = Array.isArray(state.pinned) ? state.pinned : []
          const recent = Array.isArray(state.recent) ? state.recent : []
          for (const job of jobs) jobIndex.set(job.name, job)

          // 敲 @jenkins / @jenkins: 时把前缀当成「切到 Jenkins」，后面才是过滤词。
          let needle = String((request && request.query) || '').trim().toLowerCase()
          if (needle.indexOf('jenkins') === 0) needle = needle.slice('jenkins'.length).replace(/^[:：\s]+/u, '')
          const hit = (job) =>
            needle === '' || `${job.name} ${job.displayName || ''}`.toLowerCase().indexOf(needle) !== -1

          const pinnedSet = new Set(pinned)
          const recentSet = new Set(recent)
          const rows = []
          const push = (job, section) => {
            const title = job.displayName && job.displayName !== job.name ? job.displayName : ''
            const kind = resultKind(job.last)
            rows.push({
              name: job.name,
              label: title || undefined,
              description: job.last ? `${resultGlyph(kind)} #${job.last.number}` : '',
              section,
              value: job.name,
            })
          }

          for (const name of pinned) {
            const job = jobs.find((item) => item.name === name)
            if (job && hit(job)) push(job, SECTION.pinned)
          }
          for (const name of recent) {
            if (pinnedSet.has(name)) continue
            const job = jobs.find((item) => item.name === name)
            if (job && hit(job)) push(job, SECTION.recent)
          }
          for (const job of jobs) {
            if (pinnedSet.has(job.name) || recentSet.has(job.name)) continue
            if (hit(job)) push(job, SECTION.all)
          }
          return rows
        },
        onPick(pick) {
          const candidate = pick && pick.candidate
          const key = candidate ? candidate.value || candidate.name : ''
          const job = jobIndex.get(key)
          if (!job) return undefined
          return {
            insert: {
              source: 'jenkins',
              ref: job.name,
              label: job.displayName || job.name,
              appearance: 'jenkins-job',
              clipboardText: `@${job.name}`,
            },
          }
        },
        codec: {
          clipboardText: (ref) => `@${String(ref == null ? '' : ref)}`,
          serialize: (ref) => {
            const name = String(ref == null ? '' : ref)
            const job = jobIndex.get(name)
            const title = job && job.displayName && job.displayName !== job.name ? job.displayName : ''
            return Promise.resolve(
              `<jenkins-job name="${escapeAttr(job ? job.name : name)}"${title ? ` title="${escapeAttr(title)}"` : ''}/>`,
            )
          },
        },
      }
    }

    /** 消息里的 Jenkins 任务 chip。 */
    function JenkinsJobChip(props) {
      const data = (props && props.node && props.node.data) || {}
      const label = data.label || data.ref || props.raw || 'Jenkins'
      return h(
        'span',
        { className: 'djk-chip', title: data.ref ? `${label}（${data.ref}）` : String(label) },
        h(JenkinsGlyph),
        h('span', { className: 'djk-chip-text' }, String(label)),
      )
    }

    // =====================================================================
    // 插件入口
    // =====================================================================

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(
          () =>
            ctx.locale.register(NS, {
              zh: {
                title: 'Jenkins',
                openAria: '打开 Jenkins 面板',
                notConfigured: '未配置',
                authFailed: '认证失败',
                hostStale: 'Host 半区还是旧版本（拿不到中文任务名和最近使用）。完全退出 DSH 再打开才行，只刷新页面不够。',
                idle: '空闲',
                pillQueued: '排队中',
                pillRunning: '#{number} 构建中',
                refresh: '刷新',
                settings: '设置',
                close: '关闭',
                back: '返回',
                searchJobs: '搜索 job，例如 构建 / 导表 / 部署',
                noJobs: '没有匹配的 job',
                noJob: '还没选 job',
                pin: '钉住 / 取消钉住',
                groupPinned: '固定',
                groupRecent: '最近使用',
                groupAll: '全部',
                chainTitle: '构建链',
                chainQueue: '待执行',
                chainProgress: '执行状态',
                chainEmpty: '链里还没有任务：回到 job 页点「排到链里」',
                chainAdd: '排到链里',
                chainQueued: '已排入第 {n} 条',
                chainStart: '开始执行',
                chainStarting: '启动中…',
                chainStop: '停止',
                stopping: '停止中…',
                chainStopRequested: '已请求停止：正在跑的构建不会被打断',
                chainClear: '清空',
                chainRemove: '移除',
                chainHint: '成功才做下一步，失败即停',
                chainStarted: '链已开始，Host 会继续跑，可以关掉面板',
                pillChain: '链 {done}/{total}',
                stepPending: '待执行',
                stepQueued: '排队中',
                stepError: '出错',
                stepSkipped: '已跳过',
                stepStopped: '已停止',
                switchJob: '切换',
                recentBuilds: '最近构建',
                authorYou: '你触发的',
                authorSelf: '你',
                reloadJob: '重新读取',
                noBuilds: '还没有构建记录',
                trigger: '触发构建',
                triggering: '触发中…',
                triggerHint: '默认值为空的参数必须填，否则 Jenkins 上会直接失败',
                fillLast: '带入上次参数',
                filledFromBuild: '已带入 #{number} 的参数',
                confirmTitle: '确认触发 {job}？',
                confirmHint: '确认后立即进入 Jenkins 队列',
                cancel: '取消',
                confirmTrigger: '确认触发',
                noParams: '这个 job 没有参数，确认后直接触发',
                queued: '已进入 Jenkins 队列',
                triggerFailed: '触发失败',
                trackQueued: '等待队列',
                trackCancelled: '已取消',
                trackUnknown: '状态未知',
                viewLog: '看日志',
                stop: '停止',
                stopRequested: '已请求停止',
                suspicious: '可疑报错',
                truncated: '只显示尾部 200 行（共 {total} 行）',
                logLines: '{total} 行',
                openInJenkins: '在 Jenkins 打开',
                loading: '读取中…',
                connecting: '连接中…',
                checking: '核对参数…',
                pollRetrying: '状态暂时取不到，正在重试：{error}',
                loadingJob: '正在读取 job 参数…',
                needConfig: '还没有配置 Jenkins 连接：填一次地址、用户名和 API Token 就能用了。',
                goSettings: '去配置',
                fieldServer: 'Jenkins 地址',
                fieldUser: '用户名',
                fieldToken: 'API Token',
                tokenPlaceholder: '粘贴 API Token',
                getToken: '打开 Jenkins 获取 API Token',
                tokenHint: '凭据只存在本机 ~/.dsh/jenkins/config.json',
                testConnection: '测试连接',
                testing: '测试中…',
                save: '保存',
                saving: '保存中…',
                saved: '已保存',
                connectedAs: '连接正常：{user}',
                valuePlaceholder: '必填',
                justNow: '刚刚',
                agoMinutes: '{n} 分钟前',
                agoHours: '{n} 小时前',
                agoDays: '{n} 天前',
                stateSuccess: '成功',
                stateFailure: '失败',
                stateAborted: '已中断',
                stateUnstable: '不稳定',
                stateRunning: '构建中',
                stateUnknown: '未知',
              },
              en: {
                title: 'Jenkins',
                openAria: 'Open the Jenkins panel',
                notConfigured: 'not set up',
                authFailed: 'auth failed',
                hostStale: 'The Host half is still the old build: no display names or recents. Quit DSH completely and reopen it; a page refresh is not enough.',
                idle: 'idle',
                pillQueued: 'queued',
                pillRunning: '#{number} building',
                refresh: 'Refresh',
                settings: 'Settings',
                close: 'Close',
                back: 'Back',
                searchJobs: 'Search jobs, e.g. protobuf / demo / server update',
                noJobs: 'No matching job',
                noJob: 'No job selected',
                pin: 'Pin / unpin',
                groupPinned: 'Pinned',
                groupRecent: 'Recent',
                groupAll: 'All jobs',
                chainTitle: 'Chain',
                chainQueue: 'Queued',
                chainProgress: 'Progress',
                chainEmpty: 'Nothing queued yet — go back to the job view and use "Add to chain".',
                chainAdd: 'Add to chain',
                chainQueued: 'Added as step {n}',
                chainStart: 'Start',
                chainStarting: 'Starting…',
                chainStop: 'Stop',
                stopping: 'Stopping…',
                chainStopRequested: 'Stop requested: a build already running is not aborted.',
                chainClear: 'Clear',
                chainRemove: 'Remove',
                chainHint: 'Next step runs only after a success; a failure stops the chain.',
                chainStarted: 'Chain started — the Host keeps running it, you can close this panel.',
                pillChain: 'Chain {done}/{total}',
                stepPending: 'pending',
                stepQueued: 'queued',
                stepError: 'error',
                stepSkipped: 'skipped',
                stepStopped: 'stopped',
                switchJob: 'Switch',
                recentBuilds: 'Recent builds',
                authorYou: 'You triggered this',
                authorSelf: 'You',
                reloadJob: 'Reload',
                noBuilds: 'No build yet',
                trigger: 'Build',
                triggering: 'Starting…',
                triggerHint: 'Parameters with an empty default must be filled in; Jenkins fails otherwise',
                fillLast: 'Use last build',
                filledFromBuild: 'Filled from build #{number}',
                confirmTitle: 'Build {job}?',
                confirmHint: 'Confirming queues the build right away',
                cancel: 'Cancel',
                confirmTrigger: 'Confirm build',
                noParams: 'This job has no parameters; confirming builds it',
                queued: 'Queued on Jenkins',
                triggerFailed: 'Build was not accepted',
                trackQueued: 'Waiting in queue',
                trackCancelled: 'Cancelled',
                trackUnknown: 'Unknown state',
                viewLog: 'Console',
                stop: 'Stop',
                stopRequested: 'Stop requested',
                suspicious: 'Suspicious lines',
                truncated: 'Showing the last 200 lines of {total}',
                logLines: '{total} lines',
                openInJenkins: 'Open in Jenkins',
                loading: 'Loading…',
                connecting: 'Connecting…',
                checking: 'Checking…',
                pollRetrying: 'Status unavailable, retrying: {error}',
                loadingJob: 'Reading job parameters…',
                needConfig: 'Jenkins is not configured yet: enter the URL, user name, and API token once.',
                goSettings: 'Set up',
                fieldServer: 'Jenkins URL',
                fieldUser: 'User name',
                fieldToken: 'API token',
                tokenPlaceholder: 'Paste the API token',
                getToken: 'Open Jenkins to get an API token',
                tokenHint: 'Credentials stay in ~/.dsh/jenkins/config.json on this machine',
                testConnection: 'Test',
                testing: 'Testing…',
                save: 'Save',
                saving: 'Saving…',
                saved: 'Saved',
                connectedAs: 'Connected as {user}',
                valuePlaceholder: 'required',
                justNow: 'just now',
                agoMinutes: '{n} min ago',
                agoHours: '{n} h ago',
                agoDays: '{n} d ago',
                stateSuccess: 'success',
                stateFailure: 'failure',
                stateAborted: 'aborted',
                stateUnstable: 'unstable',
                stateRunning: 'building',
                stateUnknown: 'unknown',
              },
            }),
          'dsh-jenkins: dictionaries',
        )

        ctx.effect(() => {
          for (const stale of document.querySelectorAll('style[data-plugin-css="dsh-jenkins/pill.css"]')) stale.remove()
          const tag = document.createElement('style')
          tag.dataset.plugin = 'dsh-jenkins'
          tag.dataset.pluginCss = 'dsh-jenkins/pill.css'
          tag.textContent = CSS
          document.head.appendChild(tag)
          return () => tag.remove()
        }, 'dsh-jenkins: styles')

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register({ name: 'conversation.composer.dock', id: 'jenkins', order: 3, locale: NS }, JenkinsDock),
        )

        // 消息里的 @jenkins 任务 chip
        ctx.slots.inject('conversation.user.text.node', () =>
          ctx.slots.register({ name: 'conversation.user.text.node', key: 'jenkins-job', priority: 90 }, JenkinsJobChip),
        )

        // 对话输入框里 @ 出 Jenkins 任务清单
        if (typeof ctx.inject === 'function') {
          ctx.inject(['inputTriggers'], (triggerCtx) => {
            const service =
              (typeof triggerCtx.get === 'function' ? triggerCtx.get('inputTriggers') : undefined) ?? triggerCtx.inputTriggers
            if (!service || typeof service.registerSource !== 'function') return
            triggerCtx.effect(() => service.registerSource(buildJobSource()), 'dsh-jenkins: @ source')
          })
        }
      },
    }
  },
})