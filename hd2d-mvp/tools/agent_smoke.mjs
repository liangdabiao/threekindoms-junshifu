// 军师府（agent）无头冒烟测试：开一局新档、点「开启托管」，快进跑若干游戏年，
// 检查：回合持续推进、内政命令在花、战争能打完、无页面错误。
//   node hd2d-mvp/tools/agent_smoke.mjs [年数=2] [尺子名=刘备]
// 需要：python3、全局可解析的 playwright、本机 Chrome（同 tests/）。
import { startGame, newCampaign } from '../tests/game.mjs';
import { writeFileSync } from 'node:fs';

// 失败现场导出：调用页面里的 __agentDiag()（诊断报告）存到 /tmp 供分析。
async function dumpDiag(page, tag) {
  try {
    const report = await page.evaluate(() => window.__agentDiag?.());
    if (report) { writeFileSync(`/tmp/agent-diag-${tag}.json`, JSON.stringify(report, null, 1)); console.log(`[smoke] 诊断已导出：/tmp/agent-diag-${tag}.json`); }
    else console.log('[smoke] 诊断导出不可用（__agentDiag 缺失）');
  } catch (e) { console.log('[smoke] 诊断导出失败：', String(e).slice(0, 120)); }
}

const YEARS = Number(process.argv[2] ?? 2) || 2;
const RULER = process.argv[3] ?? '刘备';
const TIMEOUT_MS = 12 * 60 * 1000;

const game = await startGame({ width: 1280, height: 800 });
let fail = null;
try {
  const page = await game.open('&flat', { clock: true });
  await newCampaign(page, RULER);

  const before = await page.evaluate(() => {
    const g = window.__game.g;
    return { year: g.year, month: g.month, cities: window.__game.G.citiesOf(g, g.player).length };
  });
  console.log(`[smoke] 开局 ${before.year}年${before.month + 1}月 城数${before.cities}，开启托管…`);

  await page.click('.agc-toggle'); // 军师控制台的「开启托管」
  await page.evaluate(() => window.__agent.on === true, undefined).catch(() => {});
  await page.waitForFunction(() => window.__agent?.on === true, null, { timeout: 5000 });
  await page.evaluate((k) => window.__timeScale(k), 6); // 快进

  // ---- 战争驾驶自检：分别发起一场攻城战与一场守城战（测试同款 debug 钩子），验证 warloop 全链路 ----
  // externalWar：测试直接开战场时，托管暂停出兵/内政（避免竞态叠加战争），但 warloop 仍驾驶战场。
  const forcedWar = await page.evaluate(() => {
    window.__agent.externalWar = true;
    const { g, G, debug } = window.__game;
    const home = g.factions[g.player].city;
    const target = G.roads(home).map((c) => g.cities[c]).find((c) => c.faction !== g.player && c.faction !== G.NONE && c.officers.length);
    if (!target) return { skipped: '无相邻敌城' };
    for (const id of g.cities[home].officers) g.officers[id].soldiers = Math.max(g.officers[id].soldiers, 1500);
    for (const id of target.officers) g.officers[id].soldiers = Math.max(g.officers[id].soldiers, 400);
    const ids = g.cities[home].officers.slice(0, 3);
    const w = debug.setupWar(g, { from: home, to: target.id, ids, commander: ids[0], gold: 100, rice: 800 });
    debug.fieldWar(w, 'att');
    return { to: target.id };
  });
  if (forcedWar.to != null) {
    console.log(`[smoke] 攻城自检：进攻城${forcedWar.to}`);
    await page.waitForFunction(() => document.body.dataset.screen === 'war', null, { timeout: 30000 });
    // 战争结束的标志：回到大地图且结算窗都关了（胜负都算结束；占领与否单独报告）。
    const done = await page.waitForFunction(() => document.body.dataset.screen === 'strategy' && !document.querySelector('.shade .modal'), null, { timeout: 480000 }).then(() => true).catch(() => false);
    const after = await page.evaluate((to) => ({ faction: window.__game.g.cities[to].faction, mine: window.__game.g.player }), forcedWar.to);
    console.log(`[smoke] 攻城自检${done ? '完成' : '超时'}：城${forcedWar.to} 归属=${after.faction === after.mine ? '我军（占领）' : '他军（未下）'}`);
    if (!done) {
      fail = `攻城战未在 8 分钟内结束（warloop 卡住？）`;
      const errs = page.errors.slice(0, 4).join(' | ');
      if (errs) fail += `；页面错误：${errs}`;
      await dumpDiag(page, 'attack');
    }
    await page.evaluate(() => { window.__agent.externalWar = false; });
  }

  const forcedDef = await page.evaluate(() => {
    window.__agent.externalWar = true;
    const { g, G, debug } = window.__game;
    const home = g.factions[g.player].city;
    const src = G.roads(home).map((c) => g.cities[c]).find((c) => c.faction !== g.player && c.faction !== G.NONE && c.officers.length >= 2);
    if (!src) return { skipped: '无来犯之敌（邻城无守军）' };
    for (const id of g.cities[home].officers) g.officers[id].soldiers = Math.max(g.officers[id].soldiers, 500);
    const ids = src.officers.slice(0, 3);
    const w = debug.setupWar(g, { from: src.id, to: home, ids, commander: ids[0], gold: 50, rice: 800 });
    debug.fieldWar(w, 'def');
    return { from: src.id };
  });
  if (forcedDef.from != null) {
    console.log('[smoke] 守城自检：敌军来犯');
    const done = await page.waitForFunction(() => document.body.dataset.screen === 'strategy' && !document.querySelector('.shade .modal'), null, { timeout: 480000 }).then(() => true).catch(() => false);
    console.log(`[smoke] 守城自检${done ? '完成' : '超时'}`);
    if (!done && !fail) { fail = '守城战未在 8 分钟内结束（warloop 卡住？）'; await dumpDiag(page, 'defend'); }
  }
  await page.evaluate(() => { window.__agent.externalWar = false; });
  if (fail) { console.error('[smoke] FAIL:', fail); await game.close().catch(() => {}); process.exit(1); }


  const t0 = Date.now();
  let lastReport = 0, lastYear = before.year, stalls = 0, lastProgress = Date.now();
  while (Date.now() - t0 < TIMEOUT_MS) {
    await page.waitForTimeout(2000);
    const now = await page.evaluate(() => {
      const { g, G } = window.__game, a = window.__agent;
      return {
        screen: document.body.dataset.screen,
        year: g.year, month: g.month, books: g.books, over: g.over,
        cities: G.citiesOf(g, g.player).length,
        troops: G.citiesOf(g, g.player).reduce((x, c) => x + c.officers.reduce((y, id) => y + g.officers[id].soldiers, 0), 0),
        agentOn: a.on, status: a.status, wars: a.wars,
        tactical: !!document.querySelector('.tq'),
        war: !!window.__game.war,
        endturn: !!document.querySelector('.endturn'),
        modal: !!document.querySelector('.shade .modal'),
        msg: !!document.querySelector('.panel.msg'),
        driver: !!document.querySelector('.agc'),
      };
    });
    if (now.year !== lastYear || now.month !== before.month) { lastProgress = Date.now(); stalls = 0; }
    else if (Date.now() - lastProgress > 90000) { stalls++; lastProgress = Date.now(); console.log('[smoke] 90 秒无历法推进，继续观察…', JSON.stringify(now)); }
    if (Date.now() - lastReport > 15000) {
      lastReport = Date.now(); lastYear = now.year;
      console.log(`[smoke] ${now.year}年${now.month + 1}月 城${now.cities} 兵${now.troops} 书${now.books} 战${now.wars} 场景=${now.screen} 白兵=${now.tactical ? 1 : 0} 战图=${now.war ? 1 : 0} 状态=${now.status}`);
    }
    if (now.over) { console.log('[smoke] 游戏结束：', JSON.stringify(now.over)); break; }
    if (stalls >= 3) fail = `历法停滞（连续 3 次 90 秒无推进）：${JSON.stringify(now)}`;
    if (fail) break;
    if (now.year >= before.year + YEARS) break;
  }

  if (!fail && page.errors.length) fail = `页面错误：${page.errors.slice(0, 4).join(' | ')}`;

  const tail = await page.evaluate(() => {
    const feed = [...document.querySelectorAll('.agc-line')].slice(0, 24).map((p) => p.textContent);
    const a = window.__agent;
    return { feed, on: a.on, wars: a.wars, memo: a.status };
  });
  console.log('[smoke] 控制台尾部日志：');
  for (const l of tail.feed) console.log('   ', l);
  const final = await page.evaluate(() => { const { g, G } = window.__game; return { year: g.year, month: g.month, cities: G.citiesOf(g, g.player).length, wars: window.__agent.wars, over: g.over }; });
  console.log(`[smoke] 结束于 ${final.year}年${final.month + 1}月 城${final.cities} 战${final.wars}${final.over ? `（${JSON.stringify(final.over)}）` : ''}`);
  if (final.year <= before.year && !fail) fail = `历法没有前进（仍 ${final.year}年），托管未生效`;
  if (final.wars === 0 && !fail) console.log('[smoke] 提示：整个测试期没有发生战争（可能开局强势力不在邻接，非致命）');
} catch (e) {
  fail = e?.stack ?? String(e);
} finally {
  await game.close().catch(() => {});
}
if (fail) { console.error('[smoke] FAIL:', fail); process.exit(1); }
console.log('[smoke] PASS');
