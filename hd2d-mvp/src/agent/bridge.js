// 桥接层：把 agent 接进 app.js 的 io 桥与全局循环。
// 做法：window.__game.io 是模块级单例对象，app.js 的 run()/aiTurn() 永远经它回调——
// 在这里换掉它的方法即完成接管，一行游戏代码都不用改：
//   playerTurn    → 原样调用（建 HUD、回合横幅），随后由驱动器跑幕僚回合并替玩家结束回合；
//   chooseHeir    → 幕僚直接择储（跳过选将弹窗）；
//   allianceOffer → 幕僚决定接不接盟（跳过确认框）；
//   event         → 极速模式只留日志，跳过演出窗。
// 另有一个 150ms 的看护循环：关掉剧情窗/战略中立牌、代点战后结算窗、认领战争地图（warloop）。
import { agent, modeCfg, addLog, setStatus } from './state.js';
import { playTurn, pickHeir, answerAlliance } from './steward.js';
import { bind as bindWarloop, tick as warTick } from './warloop.js';
import { llm } from './llm.js';
import { dbg, dwarn, derr } from './debuglog.js';
import { speak, primeVoice } from './voice.js';
import { name, factionName } from '../core/game.js';

let game = null;
let orig = null;          // app.js 原始 io 方法
let driverRunning = false;
let ending = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { timeout = 6000, step = 120 } = {}) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeout) {
    try { if (fn()) return true; } catch {}
    await sleep(step);
  }
  return false;
}

export function install(ref) {
  game = ref;
  bindWarloop(ref);
  orig = {
    playerTurn: ref.io.playerTurn.bind(ref.io),
    chooseHeir: ref.io.chooseHeir.bind(ref.io),
    allianceOffer: ref.io.allianceOffer.bind(ref.io),
    event: ref.io.event.bind(ref.io),
  };
  patchIo();
  setInterval(watcher, 150);
  llm.init(); // 军师府服务端（Phase 2）：连上则 LLM 统筹，连不上规则幕僚自动顶班
  addLog('军师', '军师府已就位：面板上开启「托管」即可全自动经营');
}

function patchIo() {
  // 玩家回合：原样开场（HUD、横幅），驱动器随后接管。
  game.io.playerTurn = (...args) => {
    const g = game.g;
    dbg('io', `playerTurn 开始：${g.year}年${g.month + 1}月 命令书${g.books}`, { current: g.current, screen: document.body.dataset.screen });
    const p = orig.playerTurn(...args);
    p.then(() => dbg('io', 'playerTurn 结束（endPlayer 已触发）'), (e) => derr('io', 'playerTurn promise 异常', { e: String(e) }));
    setTimeout(ensureDriver, 300);
    return p;
  };
  // 继承人：幕僚择储。
  game.io.chooseHeir = (f, cands, why) => {
    dbg('io', `chooseHeir：${why}`, { cands });
    if (!agent.on) return orig.chooseHeir(f, cands, why);
    const id = pickHeir(game.g, cands);
    addLog('王命', `继承者立${name(id)}（${why === 'captured' ? '君主被俘' : '君主驾崩'}）`);
    speak(`${why === 'captured' ? '君主被俘' : '君主驾崩'}，继承者${name(id)}`);
    return Promise.resolve(id);
  };
  // 他国求盟：幕僚定夺。
  game.io.allianceOffer = async (f, kind, amount) => {
    dbg('io', `allianceOffer 来使`, { f, kind, amount });
    if (!agent.on) return orig.allianceOffer(f, kind, amount);
    const yes = answerAlliance(game.g, f, kind, amount);
    addLog('外交', `${factionName(game.g, f)}遣使结盟（${kind === 'gold' ? '金' : '米'}${amount}）：${yes ? '接受' : '婉拒'}`);
    return yes;
  };
  // 事件演出：极速模式只留一句日志（税金/灾害照常结算，只是不弹窗）。
  game.io.event = async (e) => {
    if (agent.on && modeCfg().skipEvents) {
      try {
        game.debug.addLog(`［事件］${e.type}${e.list ? `×${e.list.length}` : ''}`);
        game.strategy.refresh(game.g); game.debug.hud();
      } catch {}
      return;
    }
    return orig.event(e);
  };
}

// ---------- 玩家回合驱动器 ----------
// 由 io.playerTurn 补丁或看护循环拉起；循环「经营一回合 → 结束本月行动」直到回合交出去。
function ensureDriver() {
  if (driverRunning || !agent.on || agent.paused) return;
  const g = game.g;
  if (!g || g.over || g.current !== g.player) return;
  if (document.body.dataset.screen !== 'strategy') return;
  driverRunning = true;
  (async () => {
    try {
      await sleep(900); // 让回合横幅走完
      let guard = 60;   // 一次托管里至多 60 个回合（防失控）
      while (guard-- > 0 && agent.on && !agent.paused && !game.g.over
             && game.g.current === game.g.player && document.body.dataset.screen === 'strategy') {
        setStatus(`经营中（${game.g.year}年${game.g.month + 1}月）`);
        try { await playTurn(); } catch (e) { addLog('军师', `回合异常：${e?.message ?? e}`); await sleep(600); }
        if (!agent.on || agent.paused || game.g.over || game.g.current !== game.g.player) break;
        if (!await endPlayerTurn()) { addLog('军师', '结束回合未成，暂停托管，请手动接管'); break; }
        await sleep(400);
      }
    } finally { driverRunning = false; }
  })();
}

// 点「结束本月行动」→ 确认框「确定」。找不到按钮/框就重试几次（可能有剧情窗没关完）。
async function endPlayerTurn() {
  if (ending) return true;
  ending = true;
  try {
    for (let i = 0; i < 6; i++) {
      const btn = document.querySelector('.endturn button');
      if (!btn) { dbg('turn', `endPlayerTurn#${i}：结束按钮不在（screen=${document.body.dataset.screen}）`); await sleep(400); continue; }
      if (document.querySelector('.panel.msg')) { document.querySelector('.panel.msg').click(); dbg('turn', 'endPlayerTurn：先关掉一个剧情窗'); await sleep(200); }
      btn.click();
      const ok = await until(() => document.querySelector('.shade .modal .foot .btn.primary'), { timeout: 2500 });
      if (!ok) { dbg('turn', `endPlayerTurn#${i}：确认框没出现（blocking=${!!document.querySelector('#ui-top > *')}）`); continue; }
      await sleep(150);
      document.querySelector('.shade .modal .foot .btn.primary').click();
      await until(() => game.g.endTurn === true || game.g.current !== game.g.player, { timeout: 4000 });
      dbg('turn', 'endPlayerTurn：已确认结束', { endTurn: game.g.endTurn, current: game.g.current });
      return true;
    }
    dwarn('turn', 'endPlayerTurn：6 次都没能结束回合');
    return false;
  } finally { ending = false; }
}

// ---------- 看护循环 ----------
let hiddenTold = false;
function watcher() {
  // 标签页切后台：Chrome 冻结 rAF，游戏动画全部挂起——这是「托管卡住」最常见的原因，直接说破。
  if (document.hidden) {
    if (agent.on && !agent.paused && !hiddenTold) {
      hiddenTold = true;
      setStatus('游戏窗口在后台：画面已暂停渲染');
      addLog('军师', '游戏窗口切到了后台，浏览器暂停了画面渲染，托管随之挂起——切回本窗口后自动继续');
    }
    return;
  }
  if (hiddenTold) { hiddenTold = false; if (agent.on && !agent.paused) setStatus('继续托管'); }
  warTick();
  ensureDriver();
  const act = agent.on && !agent.paused;
  if (!act) return;
  const cfg = modeCfg();
  // 剧情窗 & 「战略中」立牌：高效/极速自动关掉。
  if (cfg.autoMsg) {
    const msg = document.querySelector('.panel.msg');
    if (msg) { msg.click(); setTimeout(() => { if (msg.isConnected) msg.click(); }, 90); }
    const plaque = document.querySelector('.aiturn.in:not(.aside)');
    if (plaque) plaque.click();
  }
  // 战场收尾窗（胜利/败北战报、战后安置）：只在战争地图上代点这两种形状，别的一律不碰。
  if (document.body.dataset.screen === 'war') {
    const modal = document.querySelector('.shade .modal');
    if (modal && (modal.querySelector('.result') || modal.querySelector('.settle-sum'))) {
      const btn = modal.querySelector('.foot .btn.primary') || modal.querySelector('.btn.primary');
      if (btn && !btn.disabled) { dbg('watcher', '代点战场收尾窗按钮', { settle: !!modal.querySelector('.settle-sum') }); btn.click(); }
    }
  }
}
