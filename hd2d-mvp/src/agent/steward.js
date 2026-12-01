// 规则幕僚：Phase 1 的零成本大脑。读军机简报（observer），按确定性优先级驱动执行器。
// Phase 2 接入 LLM 后，它退居「幕僚长」：LLM 拿简报出战略意图，具体命令仍由这里或执行器落地，
// 且在 LLM 超时/出错时无缝顶班，托管永不卡死。
import { roads, citiesOf, cityName, name, NONE, isRuler } from '../core/game.js';
import { buildBrief } from './observer.js';
import { cmds, developCity, searchCity, balanceRice, transportSurplus, launchExpedition, checkpoint, runLLMActions } from './executor.js';
import { agent, addLog, setStatus, persist } from './state.js';
import { llm } from './llm.js';

let game = null;
export const bind = (ref) => { game = ref; };

const bestBy = (g, ids, k) => ids.slice().sort((a, b) => g.officers[b][k] - g.officers[a][k])[0];

// ---------- 单回合计划 ----------

// 目标选择：临敌城里最弱的一座（空城优先、守将少者优先），只打未结盟的。
export function warPlan(g) {
  const mine = citiesOf(g, g.player).map((c) => c.id);
  const front = mine.filter((cid) => roads(cid).some((n) => g.cities[n].faction !== g.player));
  let best = null;
  for (const from of front) {
    const c = g.cities[from];
    if (c.officers.length < 2) continue; // 至少留 1 人守城
    const ids = [...c.officers].filter((id) => g.officers[id].soldiers >= 200 && !isRuler(g, id));
    if (ids.length < 2) continue;
    const troops = ids.reduce((a, id) => a + g.officers[id].soldiers, 0);
    for (const to of roads(from)) {
      const t = g.cities[to];
      if (t.faction === g.player) continue;
      if (t.faction !== NONE && (g.factions[g.player].alliance[t.faction] || 0) > 0) continue;
      const def = t.officers.reduce((a, id) => a + g.officers[id].soldiers, 0);
      const margin = t.faction === NONE ? 200 : 700; // 空城低门槛，有守军要余量
      if (troops < def + margin) continue;
      const score = troops - def * 1.6 - (t.faction === NONE ? 0 : t.officers.length * 120);
      if (!best || score > best.score) best = { from, to, ids, troops, def, score, empty: t.faction === NONE };
    }
  }
  return best;
}

// 全图到最近敌城（有守军的）的步数表：多源 BFS。
function enemyDistMap(g) {
  const dist = new Map();
  const q = [];
  for (const c of g.cities) {
    if (c.faction !== g.player && c.faction !== NONE && c.officers.length) { dist.set(c.id, 0); q.push(c.id); }
  }
  while (q.length) {
    const c = q.shift();
    for (const n of roads(c)) if (!dist.has(n)) { dist.set(n, dist.get(c) + 1); q.push(n); }
  }
  return dist;
}

// 纵深推进：没有可直接攻击的目标时，抢占「通向敌境的空城」（无血占领），把战线一站一站推过去。
// 这解决“主公喊开战，但邻城全是空城/自城”的困局：先扩张到与敌接壤，warPlan 自然就会开火。
export function advancePlan(g) {
  const mine = citiesOf(g, g.player).map((c) => c.id);
  if (!mine.length) return null;
  const dist = enemyDistMap(g);
  let best = null;
  for (const from of mine) {
    const c = g.cities[from];
    if (c.officers.length < 2) continue;      // 留 1 人守家
    const ids = c.officers.filter((id) => !isRuler(g, id) && g.officers[id].soldiers >= 150);
    if (ids.length < 1) continue;
    const troops = ids.reduce((a, id) => a + g.officers[id].soldiers, 0);
    if (troops < 300) continue;
    for (const to of roads(from)) {
      const t = g.cities[to];
      if (t.faction !== NONE || t.officers.length) continue; // 只占空城（无血）
      const dFrom = dist.get(from) ?? 9, dTo = dist.get(to) ?? 9;
      if (dTo >= dFrom) continue;            // 只向“离敌更近”的方向推进
      const score = (dFrom - dTo) * 10 + troops / 1000;
      if (!best || score > best.score) best = { from, to, ids: ids.slice(0, 9), troops, def: 0, score, empty: true };
    }
  }
  return best;
}

// ---------- 一回合的完整经营 ----------
// 双脑：军师府（DeepSeek）给战略计划，规则幕僚兜底与补漏。LLM 断线/超时/异常都不影响托管推进。
export async function playTurn() {
  if (document.body.dataset.screen !== 'strategy') return; // 战场由 warloop 负责
  const g = game.g;
  const P = g.player;
  const brief = buildBrief(g);
  agent.brief = brief;
  addLog('简报', `${brief.year}年${brief.month}月 城池${brief.totals.cities} 金${brief.totals.gold} 米${brief.totals.rice} 兵${brief.totals.troops} 命令书${g.books}`);

  checkpoint(`${brief.year}年${brief.month}月`);
  const booksAtStart = g.books;

  // 0. 智囊（Phase 2）：军师府在线且开启时，本回合以 LLM 的行动计划为主。
  let llmUsed = false;
  if (agent.llm) {
    setStatus('军师推演中…');
    const plan = await llm.plan(brief);
    if (plan) {
      llmUsed = true;
      const r = await runLLMActions(plan.actions);
      llm.finishTurn(`执行 ${r.done} 项${r.failed ? `，失败 ${r.failed} 项` : ''}；命令书 ${booksAtStart}→${g.books}`);
      if (g.over) return;
      // 补漏：命令书还剩很多（>=8）说明计划偏保守，按规则幕僚把内政补满。
      if (g.books >= 8) {
        addLog('军师', '命令书富余，规则幕僚补一轮内政');
        const order = [...brief.cities].sort((a, b) => (b.front - a.front) || (a.troops - b.troops));
        for (const c of order) {
          if (g.books <= 4 || g.over) break;
          if (g.cities[c.cid]?.faction !== P) continue;
          await developCity(c.cid);
          await balanceRice(c.cid);
        }
      }
    }
  }

  // LLM 接管时跳过规则内政主流程，但保底的人事/军议仍要做（LLM 计划可能漏掉战机）。
  if (!llmUsed) {
    await rulesDomestic(g, P, brief);
  }

  // 军议（两种模式都要）：找战机出兵；没有就向敌境纵深推进（占空城把战线推过去）。
  while (!g.over && g.books >= 2 && !agent.externalWar && document.body.dataset.screen === 'strategy') {
    const plan = warPlan(g) ?? advancePlan(g);
    if (!plan) break;
    const t = g.cities[plan.to];
    const ids = plan.ids.slice().sort((a, b) => g.officers[b].soldiers - g.officers[a].soldiers).slice(0, 9);
    const troops = ids.reduce((a, id) => a + g.officers[id].soldiers, 0);
    const rice = Math.min(g.cities[plan.from].rice, Math.ceil((troops * 4 / 1000) * 31) + 200, 3000);
    const gold = Math.min(g.cities[plan.from].gold, 200);
    addLog('军略', plan.empty && !plan.def
      ? `纵深推进：自${cityName(plan.from)}进驻空城${cityName(plan.to)}（离敌更近一步）`
      : `战机：自${cityName(plan.from)}击${cityName(plan.to)}（我${troops} vs 敌${plan.def}）`);
    await launchExpedition(plan.from, plan.to, ids, { gold, rice });
    if (g.cities[plan.from]?.faction !== P) break;
  }

  // 人事补充：低忠的再拉一遍（战争与事件会掉忠）。
  if (!g.over) for (const c of brief.cities) {
    const cur = g.cities[c.cid];
    if (cur?.faction !== P) continue;
    for (const id of [...cur.officers]) {
      const o = g.officers[id];
      if (o.loyalty < 65 && cur.gold > 120 && g.books > 1) await cmds.reward(c.cid, id, 10);
    }
  }

  setStatus('本回合经营完成');
}

// 规则幕僚的内政主流程（LLM 不在时的完整班底）。
async function rulesDomestic(g, P, brief) {
  // 1. 各城内政（前线城优先，享受兵员与赏赐优先权）。
  const order = [...brief.cities].sort((a, b) => (b.front - a.front) || (a.troops - b.troops));
  for (const c of order) {
    if (g.over) return;
    if (g.books <= 1) { addLog('内政', '命令书用尽，转入军议'); break; }
    if (g.cities[c.cid]?.faction !== P) continue; // 中途易手（事件）则跳过
    setStatus(`经营${c.name}`);
    await developCity(c.cid);
    await balanceRice(c.cid);
    if (g.books > 3 && c.officers < 10) await searchCity(c.cid, 2);
  }

  // 2. 后勤：后方富余的金向前线邻城输送一层。
  for (const c of brief.cities) {
    if (g.books <= 1 || g.over) break;
    if (!c.front) for (const n of roads(c.cid)) {
      const nc = g.cities[n];
      if (nc.faction === P) { await transportSurplus(c.cid, n); break; }
    }
  }

  // 3. 外交：弱小且家底够时向最强邻国求盟；同一目标 3 个月内不重复遣使。
  if (!g.over && g.books >= 2 && brief.totals.cities <= 3) {
    const home = citiesOf(g, P).map((c) => c.id)[0];
    const hc = g.cities[home];
    const now = g.year * 12 + g.month;
    const strongest = brief.factions
      .filter((f) => !f.allied && now - (agent.allianceTry[f.id] ?? -99) >= 3)
      .sort((a, b) => b.troops - a.troops)[0];
    if (strongest && hc.gold + hc.rice >= 400) { // 盟金常在 200–300，家底太薄就别浪费命令书
      const actor = bestBy(g, hc.officers, 'int');
      if (actor != null) {
        agent.allianceTry[strongest.id] = now;
        const r = await cmds.allianceOffer(home, actor, strongest.id);
        if (r.quote != null) {
          const kind = r.kind, amount = Math.min(r.quote, hc[kind]);
          if (amount >= r.quote) await cmds.payAlliance(home, strongest.id, kind, amount);
          else addLog('外交', `盟金 ${r.quote} 出不起，作罢`);
        }
      }
    }
  }
}

// ---------- 决策钩子（bridge 的 io 补丁调用） ----------

// 继承人：文武双全者优先（战乱年代能打能谋）。
export function pickHeir(g, cands) {
  const score = (id) => { const o = g.officers[id]; return o.war * 2 + o.int * 2 + o.virtue; };
  return cands.slice().sort((a, b) => score(b) - score(a))[0];
}

// 他国来使求盟：城少（<=4）或盟金丰厚（>=60）就接；正在准备攻打对方则拒。
export function answerAlliance(g, f, kind, amount) {
  const ours = citiesOf(g, g.player).length;  const planning = warPlan(g);
  if (planning && g.cities[planning.to]?.faction === f) return false;
  return ours <= 4 || amount >= 60;
}

// 敌军来袭（io.war）时机：留个钩子给 Phase 3 做迎击策略，Phase 1 直接交给 warloop 驾驶守城。
export function onEnemyAttack(g, w) {
  addLog('军情', `${cityName(w.city)}遭袭：敌${w.att.ids.length}将来犯，我${w.def.ids.length}将守城`);
}
