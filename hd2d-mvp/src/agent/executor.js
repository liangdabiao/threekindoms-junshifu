// 指令执行器：把 core/game.js 的全部玩家命令包上一层——
// 预校验（金/粮/命令书）、命令书扣减、HUD 刷新与审计记录。
// 上层（steward / Phase 2 的 LLM 工具层）只跟这里说话，不直接碰 g。
import * as G from '../core/game.js';
import { setupWar, occupyEmpty } from '../core/warcore.js';
import { cityName, name, citiesOf, roads, maxHp } from '../core/game.js';
import { addLog, agent, setStatus } from './state.js';
import { speak } from './voice.js';

let game = null; // window.__game（index.js 安装时注入）
export const bind = (ref) => { game = ref; };

const refresh = () => { try { game?.strategy.refresh(game.g); game?.debug.hud(); } catch {} };

// 统一入口：跑一条核心命令，成功且非免票的扣一张命令书，写审计，刷界面。
// 战场/过场中一律不执行内政（避免与战争写回互相踩）。
async function run(kind, text, fn, { book = true } = {}) {
  const g = game.g;
  if (document.body.dataset.screen !== 'strategy' || agent.externalWar) return { ok: false, msg: '非内政时机' };
  const res = await fn(g);
  const ok = !!res?.ok;
  if (ok && book && !res?.noBook) g.books = Math.max(0, g.books - 1);
  refresh();
  addLog(kind, `${ok ? '' : '✕ '}${text}${res?.msg && res.msg !== text ? `：${res.msg}` : ''}`);
  return res ?? { ok: false };
}

const bestBy = (g, ids, k) => ids.slice().sort((a, b) => g.officers[b][k] - g.officers[a][k])[0];

// ---------- 原子命令（steward 与 LLM 工具共用） ----------
export const cmds = {
  develop: (cid, executor, field, cost) => run('内政', `${cityName(cid)}开发${{ land: '土地', industry: '产业', pop: '人口' }[field]}`, (g) => G.develop(g, cid, executor, field, cost)),
  prevent: (cid, executor, cost) => run('内政', `${cityName(cid)}防灾`, (g) => G.prevent(g, cid, executor, cost)),
  reward: (cid, target, gold) => run('内政', `赏赐${name(target)} ${gold}金`, (g) => G.reward(g, cid, target, gold)),
  charity: (cid, gold, rice) => run('内政', `${cityName(cid)}施赈`, (g) => G.charity(g, cid, gold, rice)),
  study: (cid, id) => run('内政', `${name(id)}学习`, (g) => G.study(g, cid, id)),
  heal: (cid, id) => run('内政', `${name(id)}治疗`, (g) => G.heal(g, cid, id)),
  conscript: (cid, hundreds) => run('军备', `${cityName(cid)}征兵${hundreds * 100}`, (g) => G.conscript(g, cid, hundreds)),
  assignTroops: (cid, id, delta) => run('军备', `${name(id)}分兵${delta > 0 ? '+' : ''}${delta}`, (g) => G.assignTroops(g, cid, id, delta), { book: false }),
  moveOfficers: (from, to, ids) => run('人事', `${ids.map((id) => name(id)).join('、')}调往${cityName(to)}`, (g) => G.moveOfficers(g, from, to, ids)),
  transport: (from, to, gold, rice) => run('后勤', `运输至${cityName(to)}`, (g) => G.transport(g, from, to, gold, rice, 0)),
  appoint: (cid, id) => run('人事', `${name(id)}任${cityName(cid)}太守`, (g) => G.appoint(g, cid, id), { book: false }),
  buyRice: (cid, rice) => run('内政', `${cityName(cid)}买米${rice}`, (g) => G.buyRice(g, cid, rice)),
  sellRice: (cid, rice) => run('内政', `${cityName(cid)}卖米${rice}`, (g) => G.sellRice(g, cid, rice)),
  buyEquip: (cid, id, eq) => run('军备', `为${name(id)}购装备`, (g) => G.buyEquip(g, cid, id, eq)),
  search: (cid, executor) => run('人事', `${cityName(cid)}搜索`, (g) => G.search(g, cid, executor)),
  hire: (cid, id, price) => run('人事', `录用${name(id)}（${price}金）`, (g) => G.hire(g, cid, id, price)),
  allianceOffer: (cid, actor, target) => run('外交', '遣使议同盟', (g) => G.allianceOffer(g, cid, actor, target)),
  payAlliance: (cid, target, kind, amount) => run('外交', `纳盟金结盟`, (g) => G.payAlliance(g, cid, target, kind, amount), { book: false }),
  breakAlliance: (target) => run('外交', '废除同盟', (g) => G.breakAlliance(g, g.player, target)),
};

export const hasFacility = (cid, kind) => !!G.data().cities[cid]?.facilities?.[kind];

// ---------- 复合宏（一次决策、多条命令） ----------

// 一座城的内政回合：奖忠 → 防灾 → 治疗 → 征兵 → 开发。books 不足或金尽即止。
export async function developCity(cid, { keepGold = 60, conscriptMinGold = 160 } = {}) {
  const g = game.g, c = g.cities[cid];
  const ids = [...c.officers];
  if (!ids.length) return;
  const smart = bestBy(g, ids, 'int') ?? ids[0];
  // 低忠武将：每次 10 金，提到 80 或金尽为止（前线城更急）。
  for (const id of ids) {
    const o = g.officers[id];
    let guard = 8;
    while (o.loyalty < 80 && c.gold - 10 >= keepGold && guard-- > 0) {
      const r = await cmds.reward(cid, id, 10);
      if (!r.ok) break;
    }
  }
  // 防灾：低于 60 就修一次。
  if (c.disaster < 60 && c.gold > keepGold + 30) await cmds.prevent(cid, smart, Math.max(10, Math.min(c.gold - keepGold, 30)));
  // 施赈：统治度太低、城中还有武将时（charity 需要太守德望）。
  if (c.gov < 50 && ids.length && c.rice > 500 && g.books > 2) await cmds.charity(cid, 0, 100);
  // 伤病治疗（城里有医馆才有效）。
  if (hasFacility(cid, 'hospital')) {
    for (const id of ids) {
      const o = g.officers[id];
      if (o.hp < maxHp(o) * 0.5 && c.gold > keepGold + 60) await cmds.heal(cid, id);
    }
  }
  // 征兵：前线优先，把兵役人口往军官上限里填。
  while (c.gold > conscriptMinGold && G.conscriptMax(c) >= 1 && g.books > 1) {
    const n = Math.min(5, G.conscriptMax(c));
    const r = await cmds.conscript(cid, n);
    if (!r.ok) break;
  }
  // 开发：挑三项里最低的一项反复投，直到金不足或命令书只剩 1 张。
  while (g.books > 1) {
    const cands = ['land', 'industry', 'pop'].filter((k) => (k === 'pop' ? c.pop : c[k]) < (k === 'pop' ? 9999 : 999));
    if (!cands.length) break;
    const k = cands.sort((a, b) => (a === 'pop' ? c.pop / 100 : c[a]) - (b === 'pop' ? c.pop / 100 : c[b]))[0];
    const [lo, hi] = G.devCostRange(g, smart);
    const cost = Math.min(Math.max(10, lo + 2), hi, Math.max(0, c.gold - keepGold));
    if (cost < 10) break;
    const r = await cmds.develop(cid, smart, k, cost);
    if (!r.ok) break;
  }
}

// 搜索人才：最多 attempts 次，遇到讨价的武将且金够就录用。
export async function searchCity(cid, attempts = 3) {
  const g = game.g, c = g.cities[cid];
  if (c.officers.length >= 10) return;
  const smart = bestBy(g, c.officers, 'int') ?? c.officers[0];
  for (let i = 0; i < attempts && g.books > 1; i++) {
    const r = await cmds.search(cid, smart);
    if (!r.ok) break;
    if (r.offer != null && c.gold >= r.price + 50) await cmds.hire(cid, r.offer, r.price);
    if (r.joined != null) { addLog('人事', `${cityName(cid)}新得 ${name(r.joined)}`); }
  }
}

// 粮价调度：8–9 月（收米前）买粮备战争，10 月后多余米换金。
export async function balanceRice(cid) {
  const g = game.g, c = g.cities[cid], m = g.month;
  if (m >= 6 && m <= 8 && c.rice < 1200 && c.gold > 300) {
    const [, buy] = G.data().cities[cid].rice_rate;
    if (buy) await cmds.buyRice(cid, Math.min(1000, Math.floor((c.gold - 150) * buy / 100)));
  } else if (m >= 9 && c.rice > 2600 && c.gold < 300) {
    const [sell] = G.data().cities[cid].rice_rate;
    if (sell) await cmds.sellRice(cid, Math.min(c.rice - 2200, 600));
  }
}

// 后方运粮：向后或向前相邻己方城送多余金（前线花销大）。
export async function transportSurplus(from, to) {
  const g = game.g, a = g.cities[from], b = g.cities[to];
  if (!roads(from).includes(to) || b.faction !== a.faction) return;
  const extra = a.gold - 400;
  if (extra > 100 && b.gold < 900) await cmds.transport(from, to, Math.min(extra, 500), 0);
}

// ---------- 出征 ----------
// 与玩家 UI 出征路径完全同簿记：扣 1 张命令书 → 空城直接占领 / 有守军则 setupWar + fieldWar。
// fieldWar 走 app.js 的完整战争演出与战后流程（含结算、回大地图），战争地图由 warloop 驾驶。
// 战争启动锁：JS 单线程下「检查+置位」是原子的，杜绝两场战争并发叠加（后者会覆盖 war 引用，
// 前者无人驾驶、出征武将永远困在战场里）。
let warLaunching = false;
export async function launchExpedition(from, to, ids, { gold = 100, rice = 500 } = {}) {
  const g = game.g, c = g.cities[from], t = g.cities[to];
  if (warLaunching || agent.externalWar || document.body.dataset.screen !== 'strategy') return { occupied: false, abort: '非内政时机' };
  warLaunching = true;
  try {
    const byRuler = ids.includes(g.factions[g.player].ruler) && ids.length > 1;
    const cmd = byRuler ? g.factions[g.player].ruler : bestBy(g, ids, 'war') ?? ids[0];
    gold = Math.min(gold, c.gold); rice = Math.min(rice, c.rice);
    setStatus(`出兵${cityName(to)}（${ids.length}将）`);
    addLog('军略', `${name(cmd)}率 ${ids.map((id) => name(id)).join('、')} 出阵${cityName(to)}（兵${ids.reduce((a, id) => a + g.officers[id].soldiers, 0)}）`);
    g.books = Math.max(0, g.books - 1);
    refresh();
    if (t.faction === G.NONE && !t.officers.length) {
      occupyEmpty(g, { from, to, ids, gold, rice });
      refresh();
      addLog('军略', `无血占领${cityName(to)}`);
      speak(`无血占领${cityName(to)}`);
      return { occupied: true };
    }
    const w = setupWar(g, { from, to, ids, commander: cmd, gold, rice });
    agent.wars++;
    const warP = game.debug.fieldWar(w, 'att');
    await warP;
    return { occupied: false };
  } finally { warLaunching = false; }
}

// ---------- LLM 行动计划执行（Phase 2） ----------
// 军师府返回的 actions 列表 → 逐一校验并执行。参数非法的跳过并记录，绝不让坏参数卡死回合。
const myCity = (g, cid) => g.cities[cid]?.faction === g.player;
export async function runLLMActions(actions) {
  const g = game.g;
  let done = 0, failed = 0;
  for (const a of actions ?? []) {
    if (g.over || g.books < 1 && a.tool !== 'end_planning' && a.tool !== 'appoint' && a.tool !== 'assign_troops') break;
    if (document.body.dataset.screen !== 'strategy') break;
    const t = a.tool, x = a.args ?? {};
    try {
      if (t === 'end_planning') { addLog('军令', `军师收手：${a.why || '计划完成'}`); break; }
      switch (t) {
        case 'develop_city':
          if (!myCity(g, x.cid)) throw new Error('cid 不是我方城');
          await developCity(x.cid); break;
        case 'search_city':
          if (!myCity(g, x.cid)) throw new Error('cid 不是我方城');
          await searchCity(x.cid, 3); break;
        case 'balance_rice':
          if (!myCity(g, x.cid)) throw new Error('cid 不是我方城');
          await balanceRice(x.cid); break;
        case 'conscript':
          if (!myCity(g, x.cid) || !(x.hundreds >= 1)) throw new Error('参数无效');
          await cmds.conscript(x.cid, Math.min(30, Math.floor(x.hundreds))); break;
        case 'reward': {
          const c = g.cities[x.cid];
          if (!c || !c.officers.includes(x.id) || !(x.gold >= 10)) throw new Error('参数无效');
          await cmds.reward(x.cid, x.id, Math.min(200, Math.floor(x.gold))); break;
        }
        case 'heal': case 'study': {
          const c = g.cities[x.cid];
          if (!c || !c.officers.includes(x.id)) throw new Error('参数无效');
          await (t === 'heal' ? cmds.heal(x.cid, x.id) : cmds.study(x.cid, x.id)); break;
        }
        case 'transport': {
          if (!myCity(g, x.from) || !myCity(g, x.to) || !G.roads(x.from).includes(x.to)) throw new Error('运输路线无效');
          await cmds.transport(x.from, x.to, Math.max(0, x.gold | 0), Math.max(0, x.rice | 0)); break;
        }
        case 'move_officers': {
          const ids = (x.ids ?? []).filter((id) => g.cities[x.from]?.officers.includes(id));
          if (!myCity(g, x.from) || !ids.length) throw new Error('参数无效');
          await cmds.moveOfficers(x.from, x.to, ids.slice(0, 9)); break;
        }
        case 'expedition': {
          const plan = { from: x.from, to: x.to };
          const t = g.cities[plan.to];
          const okCities = myCity(g, plan.from) && t && G.roads(plan.from).includes(plan.to)
            && t.faction !== g.player
            && (t.faction === G.NONE || !(g.factions[g.player].alliance[t.faction] > 0));
          const ids = (x.ids ?? []).filter((id) => g.cities[plan.from]?.officers.includes(id));
          if (!okCities || ids.length < 1 || ids.length > 9) throw new Error('出征参数无效');
          const def = t.officers.reduce((a, id) => a + g.officers[id].soldiers, 0);
          const troops = ids.reduce((a, id) => a + g.officers[id].soldiers, 0);
          if (def > 0 && troops < def * 0.8) throw new Error(`兵力不足：我${troops} vs 守军${def}，不宜强攻（先征兵或占空城推进）`);
          await launchExpedition(plan.from, plan.to, ids, { gold: Math.max(0, x.gold | 0), rice: Math.max(0, x.rice | 0) });
          break;
        }
        case 'alliance': {
          const target = x.target;
          if (!g.factions[target] || target === g.player || !G.alive(g, target)) throw new Error('目标势力无效');
          const home = g.cities.find((c) => c.faction === g.player && c.officers.length);
          if (home == null) throw new Error('没有可遣使的城');
          const actor = bestBy(g, home.officers, 'int') ?? home.officers[0];
          const cid = g.cities.indexOf(home);
          const r = await cmds.allianceOffer(cid, actor, target);
          if (r.quote != null) {
            const kind = r.kind, amount = Math.min(r.quote, home[kind]);
            if (amount >= r.quote) await cmds.payAlliance(cid, target, kind, amount);
            else addLog('外交', `盟金 ${r.quote} 出不起，作罢`);
          }
          break;
        }
        case 'break_alliance':
          if (!g.factions[x.target]) throw new Error('目标势力无效');
          await cmds.breakAlliance(x.target); break;
        case 'appoint': {
          const c = g.cities[x.cid];
          if (!c || !c.officers.includes(x.id)) throw new Error('参数无效');
          await cmds.appoint(x.cid, x.id); break;
        }
        default:
          addLog('军令', `✕ 未知工具「${t}」，跳过`);
          failed++;
          continue;
      }
      done++;
    } catch (e) {
      failed++;
      addLog('军令', `✕ ${t} 执行失败：${e?.message ?? e}`);
    }
  }
  return { done, failed };
}

// 阶段性快照：存到 8 号槽，出错可回滚（不打扰玩家的 1–7 号槽）。
export function checkpoint(tag) {
  try {
    const g = game.g;
    G.save(g, 8);
    addLog('存档', `快照已存（${tag}）`);
  } catch (e) { addLog('存档', `快照失败：${e?.message ?? e}`); }
}
