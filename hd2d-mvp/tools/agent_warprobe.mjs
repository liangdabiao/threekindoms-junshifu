// 战场驾驶冻结诊断：开一局，强制一场攻城战，每 3 秒采样战场状态并抓页面 console。
//   node hd2d-mvp/tools/agent_warprobe.mjs [采样秒数=100]
import { startGame, newCampaign } from '../tests/game.mjs';

const SECS = Number(process.argv[2] ?? 100) || 100;
const game = await startGame({ width: 1280, height: 800 });
try {
  const page = await game.open('&flat', { clock: true });
  await newCampaign(page, '曹操');
  page.on('console', (m) => { const t = m.text(); if (/agent|Error|error|THREE/.test(t)) console.log('[page]', m.type(), t.slice(0, 200)); });
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
  await page.click('.agc-toggle');
  await page.waitForFunction(() => window.__agent?.on === true);
  await page.evaluate((k) => window.__timeScale(k), 6);

  await page.evaluate((side) => {
    window.__agent.externalWar = true;
    const { g, G, debug } = window.__game;
    const home = g.factions[g.player].city;
    if (side === 'def') {
      const src = G.roads(home).map((c) => g.cities[c]).find((c) => c.faction !== g.player && c.faction !== G.NONE && c.officers.length >= 2);
      if (!src) throw new Error('无来犯之敌');
      for (const id of g.cities[home].officers) g.officers[id].soldiers = Math.max(g.officers[id].soldiers, 600);
      for (const id of src.officers) g.officers[id].soldiers = Math.max(g.officers[id].soldiers, 700);
      const ids = src.officers.slice(0, 3);
      const w = debug.setupWar(g, { from: src.id, to: home, ids, commander: ids[0], gold: 100, rice: 900 });
      debug.fieldWar(w, 'def');
      return;
    }
    const target = G.roads(home).map((c) => g.cities[c]).find((c) => c.faction !== g.player && c.faction !== G.NONE && c.officers.length);
    for (const id of g.cities[home].officers) g.officers[id].soldiers = Math.max(g.officers[id].soldiers, 1500);
    for (const id of target.officers) g.officers[id].soldiers = Math.max(g.officers[id].soldiers, 400);
    const ids = g.cities[home].officers.slice(0, 3);
    const w = debug.setupWar(g, { from: home, to: target.id, ids, commander: ids[0], gold: 100, rice: 800 });
    debug.fieldWar(w, 'att');
  }, process.argv[3] ?? 'att');

  let last = '';
  for (let i = 0; i < SECS / 3; i++) {
    await page.waitForTimeout(3000);
    const s = await page.evaluate(() => {
      const w = window.__game.war;
      if (!w) return { war: null, screen: document.body.dataset.screen };
      const f = w.field, b = window.__tq;
      const tqEl = document.querySelector('.tq');
      const ctrlBtn = tqEl?.querySelector('.tq-ctrl .tq-btn');
      return {
        screen: document.body.dataset.screen, war: !!w,
        day: f.day, turn: f.turn, human: f.human, over: f.over,
        busy: w.st.busy, deploying: w.st.deploying, sel: w.st.sel?.id ?? null,
        strike: !!w.st.strike, confirm: !!w.st.confirm, cast: w.st.cast ?? null, menu: w.st.menu,
        pool: f.pool[f.human], tq: !!tqEl,
        // 白兵内部：暂停？（第一个控制钮 on=暂停）、开始窗/问询/结果窗/阵型窗
        paused: ctrlBtn ? ctrlBtn.classList.contains('on') : null,
        start: !!document.querySelector('.tq-start'), ask: !!(tqEl && document.querySelector('.tq-ask:not(.tq-start)')),
        result: !!document.querySelector('.tq-result'), form: !!document.querySelector('.tq-formation'),
        round: b?.round ?? null, bover: b?.over ? b.over.why : null,
        duel: !!b?.duel, awaitTaunt: b?.awaitTaunt ?? null,
        modal: !!document.querySelector('.shade .modal'), msg: !!document.querySelector('.panel.msg'),
        troops: [f.troops('att'), f.troops('def')],
      };
    }).catch((e) => ({ err: String(e).slice(0, 100) }));
    const line = JSON.stringify(s);
    if (line !== last) { console.log(`[probe ${i * 3}s]`, line); last = line; }
  }
  const logs = await page.evaluate(() => (window.__agentLog ?? []).slice(-25).map((e) => `${e.kind}:${e.text}`));
  console.log('---- agent log tail ----');
  for (const l of logs) console.log('  ', l);
} finally { await game.close().catch(() => {}); }
