// dsh-yh-olap-workstation Client 半 —— 模块入口。
//
// 形态：左侧栏入口 + main 全局面板（与 dsh-media-desk 相同的 slot 组合）。
// 不再注册右侧栏 tab / OLAP 模式 chip / @olap 引用源；工作台自带右侧助手对话。
//
// DSH client 插件契约：window.__ModuleLoader__.load({ id, factory })（由 build.mjs 包裹），
// 导出 apply/inject；id 必须等于 npm 包名。
import css from './styles.css'
import { setClientCtx } from './runtime.js'
import { Workbench, WorkbenchIcon } from './workbench.js'
import { wsLoad, wsApplyToStore, getStore, WORKBENCH_ID } from './store.js'

const PANEL_ID = 'olap-workbench'
const LABEL = 'OLAP 工作台'

export const inject = ['slots']

export function apply(ctx) {
  setClientCtx(ctx)
  // 预热工作区：读入内存后，切换 main 面板重新挂载可直接渲染，不再等 RPC 往返。
  wsLoad(function () { wsApplyToStore(getStore(WORKBENCH_ID), WORKBENCH_ID) }, WORKBENCH_ID)
  ctx.effect(function () {
    const el = document.createElement('style')
    el.setAttribute('data-yh-olap-style', '1')
    el.textContent = css
    document.head.appendChild(el)
    return function () { el.remove() }
  }, 'olap.style')

  // main 全局面板：key 与 sidebar.panellist 的 id 必须一致
  ctx.effect(function () {
    return ctx.slots.inject('main', function () {
      return ctx.slots.register({ name: 'main', key: PANEL_ID }, Workbench)
    })
  }, 'olap.main')

  // 左侧栏「全局面板」入口
  ctx.effect(function () {
    return ctx.slots.inject('sidebar.panellist', function () {
      return ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 10,
        label: function () { return LABEL },
      }, WorkbenchIcon)
    })
  }, 'olap.sidebar')

  return function dispose() { /* ctx.effect 自动回收 */ }
}
