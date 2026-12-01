// 情报编译器（Observation Builder）：把游戏状态 g 压成一页《军机简报》。
// 规则幕僚（steward.js）按它决策，Phase 2 的 LLM 也读它——上下文保持在小几 KB。
// 公平模式：只用玩家界面能看到的数据（城池数值、相邻道路、可见武将），不翻后台概率表。
import { roads, cityName, factionName, name, citiesOf, maxHp, isRuler, NONE } from '../core/game.js';

const soldiersOf = (g, cid) => g.cities[cid].officers.reduce((a, id) => a + g.officers[id].soldiers, 0);
const avgLoy = (g, cid) => {
  const ids = g.cities[cid].officers;
  return ids.length ? Math.round(ids.reduce((a, id) => a + g.officers[id].loyalty, 0) / ids.length) : 100;
};
// 前线城：邻城里有敌军或空城。道路连通性来自规则层 roads()，与玩家的地图一致。
const frontierOf = (g, mine) => {
  const set = new Set(mine);
  return mine.filter((cid) => roads(cid).some((n) => !set.has(n)));
};
// 全图到最近敌城的道路步数（从所有敌城多源 BFS，穿过任何城）：给 LLM 看“离开战还有几站”。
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

// 我方城池分类：前线（临敌）/ 后方，并给出邻城敌情。（citiesOf 返回城池对象，这里取 id。）
const myCityIds = (g) => citiesOf(g, g.player).map((c) => c.id);
function myCities(g) {
  const mine = myCityIds(g);
  const front = new Set(frontierOf(g, mine));
  const eDist = enemyDistMap(g);
  return mine.map((cid) => {
    const c = g.cities[cid];
    const foes = roads(cid).map((n) => ({ cid: n, faction: g.cities[n].faction }))
      .filter((r) => r.faction !== g.player)
      .map((r) => ({
        cid: r.cid, name: cityName(r.cid), empty: r.faction === NONE,
        faction: r.faction === NONE ? null : factionName(g, r.faction),
        troops: r.faction === NONE ? 0 : soldiersOf(g, r.cid),
        officers: g.cities[r.cid].officers.length,
      }));
    return {
      cid, name: cityName(cid), front: front.has(cid),
      gold: c.gold, rice: c.rice, pop: c.pop, land: c.land, industry: c.industry,
      disaster: c.disaster, gov: c.gov, reserve: c.reserve,
      officers: c.officers.length, troops: soldiersOf(g, cid), loyaltyMin: avgLoy(g, cid),
      toEnemy: eDist.get(cid) ?? 9, // 到最近敌城（有守军的）还要走几站；0=邻城就是敌城
      wounded: c.officers.filter((id) => g.officers[id].hp < maxHp(g.officers[id]) * 0.5).length,
      // 带武将 id 的短名单（按兵力取前 6）：LLM 填 expedition/reward/heal 等工具参数用。
      top: c.officers
        .slice()
        .sort((a, b) => g.officers[b].soldiers - g.officers[a].soldiers)
        .slice(0, 6)
        .map((id) => ({ id, n: name(id), w: g.officers[id].war, i: g.officers[id].int, s: g.officers[id].soldiers, l: g.officers[id].loyalty })),
    };
  });
}

// 敌情：还活着的势力、城数、总兵、与我是否同盟及剩余月数。
function factions(g) {
  const seen = new Set();
  const out = [];
  for (const c of g.cities) {
    const f = c.faction;
    if (f === NONE || f === g.player || seen.has(f) || !g.factions[f]) continue;
    seen.add(f);
    const ally = g.factions[g.player].alliance[f] || 0;
    const cities = citiesOf(g, f);
    out.push({
      id: f, name: factionName(g, f), cities: cities.length,
      troops: cities.reduce((a, c) => a + soldiersOf(g, c.id), 0),
      allied: ally > 0, allyMonths: ally,
    });
  }
  return out.sort((a, b) => b.cities - a.cities);
}

// 我方武将：阵中顶级战将/军师、伤病、低忠名单（按城）。
function officers(g) {
  const ids = myCityIds(g).flatMap((cid) => g.cities[cid].officers);
  const rank = (a, b, k) => g.officers[b][k] - g.officers[a][k];
  const byWar = [...ids].sort((a, b) => rank(a, b, 'war')).slice(0, 5).map((id) => ({ id, n: name(id), w: g.officers[id].war, s: g.officers[id].soldiers }));
  const byInt = [...ids].sort((a, b) => rank(a, b, 'int')).slice(0, 3).map((id) => ({ id, n: name(id), i: g.officers[id].int }));
  const wounded = ids.filter((id) => g.officers[id].hp < maxHp(g.officers[id]) * 0.5).map((id) => ({ id, n: name(id) }));
  const disloyal = ids.filter((id) => g.officers[id].loyalty < 70).map((id) => ({ id, n: name(id), l: g.officers[id].loyalty }));
  return { top: byWar, strategists: byInt, wounded, disloyal, count: ids.length };
}

// 历法预警：收入、税月、灾害窗口（与 rotate() 的月相一致）。
function calendar(g) {
  const m = g.month; // 0–11
  const notes = [];
  if (m === 2) notes.push('下月（4月）征税金');
  if (m === 8) notes.push('下月（10月）收米');
  if (m === 3 || m === 4) notes.push('洪水高发期（5–6月），宜提高防灾');
  if (m === 6 || m === 7) notes.push('旱灾高发期（8–9月），宜提高防灾');
  return { month: m + 1, year: g.year, notes };
}

// 告警：把需要立刻处理的事项列成短句。
function alerts(g, cities, offs) {
  const out = [];
  for (const c of cities) {
    if (c.front && c.troops < 500) out.push(`${c.name}前线兵空虚（${c.troops}）`);
    if (c.disaster < 45) out.push(`${c.name}防灾仅${c.disaster}，恐遭天灾`);
    if (c.gov < 45) out.push(`${c.name}统治度仅${c.gov}，恐生暴乱`);
    if (c.officers === 0) out.push(`${c.name}无武将驻守`);
  }
  if (offs.wounded.length) out.push(`伤病：${offs.wounded.map((o) => o.n).join('、')}`);
  if (offs.disloyal.length) out.push(`低忠诚：${offs.disloyal.map((o) => `${o.n}(${o.l})`).join('、')}`);
  return out.slice(0, 8);
}

// 一页简报。省略字段：全部原始 g 数据仍留在页面里，需要时可由工具取（Phase 2 的 get_city 等再开）。
export function buildBrief(g) {
  const cities = myCities(g);
  const offs = officers(g);
  const facs = factions(g);
  const cal = calendar(g);
  const brief = {
    year: g.year, month: g.month + 1, player: factionName(g, g.player),
    level: g.level, books: g.books,
    totals: {
      cities: cities.length,
      gold: cities.reduce((a, c) => a + c.gold, 0),
      rice: cities.reduce((a, c) => a + c.rice, 0),
      troops: cities.reduce((a, c) => a + c.troops, 0),
      officers: offs.count,
    },
    calendar: cal,
    cities,
    factions: facs,
    officers: { top: offs.top, strategists: offs.strategists, wounded: offs.wounded, disloyal: offs.disloyal },
    alerts: alerts(g, cities, offs),
  };
  if (isRuler && g.factions[g.player]) {
    const rc = g.cities.find((c) => c.faction === g.player && c.officers.includes(g.factions[g.player].ruler));
    const rulerCid = rc ? rc.id : g.factions[g.player].city;
    brief.ruler = name(g.factions[g.player].ruler);
    brief.rulerCity = cityName(rulerCid);
    brief.rulerNote = `君主${brief.ruler}在${brief.rulerCity}（该城不能另任太守）`;
  }
  return brief;
}
export const briefText = (b) => JSON.stringify(b);
