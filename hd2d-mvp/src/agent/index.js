// agent 入口：等 window.__game 就绪（app.js 挂载后），把执行器/幕僚/战场驾驶器绑上游戏引用，
// 打 io 补丁并挂出控制台。不改动游戏任何一行。
import { bind as bindExec } from './executor.js';
import { bind as bindSteward } from './steward.js';
import { bind as bindWarloop } from './warloop.js';
import { install } from './bridge.js';
import { mountConsole } from './console.js';
import { agent, log as agentLogRef } from './state.js';
import { debuglog, derr } from './debuglog.js';

// 页面级异常也进诊断缓冲（用户导出时一并带走）。
addEventListener('error', (e) => derr('page', `脚本错误：${e.message}`, { file: e.filename, line: e.lineno }));
addEventListener('unhandledrejection', (e) => derr('page', `未处理的 Promise 异常：${String(e.reason).slice(0, 200)}`));

// 一键诊断报告：页面状态 + 战场/白兵快照 + 诊断日志 + 服务端审计尾部。
async function buildReport() {
  const g = window.__game?.g;
  const w = window.__game?.war;
  const b = window.__tq;
  const warSnap = w && w.field ? (() => {
    const f = w.field;
    return {
      day: f.day, turn: f.turn, human: f.human, over: f.over,
      pool: f.pool, troops: [f.troops('att'), f.troops('def')], chest: f.chest(f.human),
      st: { busy: w.st.busy, deploying: w.st.deploying, sel: w.st.sel?.id ?? null, strike: !!w.st.strike, confirm: !!w.st.confirm, cast: w.st.cast ?? null, menu: w.st.menu, atkList: w.st.atkList },
      policyAskedNote: '见 debug 日志',
    };
  })() : null;
  const tqSnap = b ? { round: b.round, duel: !!b.duel, awaitTaunt: b.awaitTaunt ?? null, over: b.over ?? null, human: b.human ?? null, queue: b.queue?.length ?? null } : null;
  let serverAudit = null;
  try {
    const r = await fetch('http://127.0.0.1:8765/dump', { signal: AbortSignal.timeout(2000) });
    if (r.ok) serverAudit = await r.json();
  } catch {}
  return {
    exportedAt: new Date().toISOString(),
    url: location.href, ua: navigator.userAgent, hidden: document.hidden,
    agent: { on: agent.on, paused: agent.paused, mode: agent.mode, llm: agent.llm, status: agent.status, wars: agent.wars, memoLen: agent.memo.length },
    brief: agent.brief ?? null, // 军机简报：诊断「为什么不开战」这类问题的关键现场
    screen: document.body.dataset.screen,
    game: g ? { year: g.year, month: g.month, books: g.books, current: g.current, over: g.over, player: g.player, myCities: g.cities.filter((c) => c.faction === g.player).length } : null,
    war: warSnap, tactical: tqSnap,
    errors: (window.__agentErrs ?? []).slice(-30),
    consoleLog: agentLogRef.slice(-120),
    serverAudit,
    debug: debuglog.entries(),
  };
}

if (!document.getElementById('agc-css')) {
  const link = document.createElement('link');
  link.id = 'agc-css';
  link.rel = 'stylesheet';
  link.href = 'src/agent/agent.css';
  document.head.append(link);
}

const wait = setInterval(() => {
  const ref = window.__game;
  if (ref?.debug && ref?.io && ref?.g !== undefined) {
    clearInterval(wait);
    try {
      bindExec(ref); bindSteward(ref); bindWarloop(ref);
      install(ref);
      mountConsole();
    } catch (e) { console.warn('[agent] install failed', e); }
    // 测试与 Phase 2 服务端的钩子：状态只读，开关经控制台或这里直接改。
    window.__agent = agent;
    window.__agentLog = agentLogRef;
    window.__agentDiag = buildReport; // 控制台「导出诊断」与测试共用
  }
}, 200);
