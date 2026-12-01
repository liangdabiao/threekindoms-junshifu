// 端到端（用户场景复现）：孤城无邻敌 + 通敌空城 + 军令「马上开战」→ AI 应占空城推进而非报错。
import { startGame } from '../tests/game.mjs';
const game = await startGame();
try {
  const page = await game.open('&flat');
  const r = await page.evaluate(async () => {
    const { llm } = await import('./src/agent/llm.js');
    for (let i = 0; i < 30 && !llm.connected; i++) await new Promise((r) => setTimeout(r, 500));
    if (!llm.connected) return { connected: false };
    llm.addOrder('马上开战');
    const brief = { year: 211, month: 6, player: '刘繇', books: 3, orders: ['马上开战'],
      totals: { cities: 1, gold: 300, rice: 800, troops: 2600, officers: 4 },
      calendar: { month: 7, year: 211, notes: [] },
      cities: [{ cid: 28, name: '建安', front: true, toEnemy: 1,
        gold: 300, rice: 800, pop: 2400, land: 52, industry: 44, disaster: 58, gov: 63, reserve: 200,
        officers: 4, troops: 2600, loyaltyMin: 82, wounded: 0,
        top: [{ id: 60, n: '刘繇', w: 55, i: 62, s: 600, l: 100 }, { id: 61, n: '太史慈', w: 93, i: 55, s: 900, l: 88 }, { id: 62, n: '虞翻', w: 30, i: 84, s: 500, l: 85 }, { id: 63, n: '王朗', w: 28, i: 78, s: 600, l: 80 }],
        foes: [ { cid: 29, name: '番禺', empty: true, faction: null, troops: 0, officers: 0 } ] }],
      factions: [{ id: 2, name: '士燮', cities: 3, troops: 3200, allied: false, allyMonths: 0 }],
      officers: { top: [{ id: 61, n: '太史慈', w: 93, s: 900 }], strategists: [{ id: 62, n: '虞翻', i: 84 }], wounded: [], disloyal: [], count: 4 },
      alerts: [], ruler: '刘繇', rulerCity: '建安', rulerNote: '君主刘繇在建安（该城不能另任太守）' };
    const d = await llm.plan(brief);
    return { connected: true, say: d?.say, think: d?.think?.slice(0, 80),
      actions: d?.actions?.map((a) => `${a.tool}(${JSON.stringify(a.args).slice(0, 60)})`) };
  });
  console.log('[e2e-开战]', JSON.stringify(r, null, 1));
} catch (e) { console.log('FAIL', String(e).slice(0, 250)); } finally { await game.close().catch(() => {}); process.exit(0); }
