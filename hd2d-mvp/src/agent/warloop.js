// 战场驾驶器：像测试一样走游戏受支持的入口（war.clickCell / chooseStrategy / commitCast /
// service / retreat / endTurn），把战争地图、白兵（含单挑）全自动开到结束，全程保留 3D 演出。
// Phase 1 的战术是距离/兵力启发式；Phase 3 在这里替换成寻路 + 威胁图 + 计策评分的增强脑。
import { maxHp, name as officerName, cityName } from '../core/game.js';
import { agent, modeCfg, addLog, setStatus } from './state.js';
import { llm } from './llm.js';
import { dbg, dwarn, derr } from './debuglog.js';
import { speak } from './voice.js';

let game = null;
export const bind = (ref) => { game = ref; };

// 本场战争的方针（LLM 开战时下发，缺省走默认启发式）。
let policy = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (ms) => sleep(modeCfg().pace >= 4 ? Math.max(120, Math.round(ms / 2)) : ms);
async function until(fn, { timeout = 60000, step = 120 } = {}) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeout) {
    if (document.hidden) { await sleep(step); continue; } // 后台时冻结计时：动画本来就停了，别误判超时
    try { if (fn()) return true; } catch {}
    await sleep(step);
  }
  return false;
}
const warActive = () => document.body.dataset.screen === 'war' && !!game?.war;
const idle = (w) => !w.st.busy && !w.st.deploying && !document.querySelector('.tq') && w.field.turn === w.field.human;

// ---------- 白兵 / 单挑 DOM 看护 ----------
// 白兵控制台是闭包内的状态机，按钮是它的唯一入口；这里按其 DOM 约定点按钮：
// 阵型部署 → 4× 速度 → 自动 → 开始交战 → 挑发应答（按武力对比）→ 结束窗。
let tacAutoDone = false; // 每场白兵只需点一次 自动/速度（状态存在闭包里）
// 白兵停滞破冰（按速度档位缩放：1× 下一回合动画就要 ~8 秒，不能拿极速的阈值硬套）：
//  · 唤醒只做「已暂停 → 点 ▶ 继续」这一件事，绝不反向把战斗暂停；
//  · 静止超阈值仍不动才强制按超时结束（走正规结算），并在暂停状态下点继续让循环读到 over。
const tacStall = new WeakMap();
function stallBreaker(root) {
  const b = window.__tq;
  if (!b) return;
  if (document.hidden) return; // 标签页在后台：rAF 渲染被浏览器冻结，一切「停滞」都是假象，不判定不抢救
  const pace = modeCfg().pace;
  const stallAt = pace <= 1 ? 240 : 40;   // 静止判定：6s @4×，36s @1×（watcher 150ms/拍）
  const forceAt = pace <= 1 ? 720 : 120;  // 强制结束：18s @4×，108s @1×
  const sig = `${b.round}|${b.duel ? 'd' : ''}|${document.querySelector('.tq-start') ? 's' : ''}|${document.querySelector('.tq-ask:not(.tq-start)') ? 'a' : ''}|${document.querySelector('.tq-result') ? 'r' : ''}`;
  const st = tacStall.get(b) ?? { sig, n: 0, broke: 0 };
  if (sig !== st.sig) { st.sig = sig; st.n = 0; tacStall.set(b, st); return; }
  st.n++;
  const resumeBtn = root.querySelector('.tq-ctrl .tq-btn');
  const paused = resumeBtn?.classList.contains('on');
  if (st.n === Math.floor(stallAt / 2)) dbg('tq', '白兵战况静止中…', { sig, n: st.n, paused, pace });
  if (st.n === stallAt && paused) { dbg('tq', '破冰：战斗处于暂停，点继续'); clickEl(resumeBtn); addLog('战场', '白兵处于暂停，自动继续'); }
  if (st.n >= forceAt && st.broke < 3) {
    st.broke++; st.n = 0;
    dwarn('tq', '强制结束白兵', { sig, paused, pace, broke: st.broke, over: b.over ?? null, round: b.round, duel: !!b.duel });
    addLog('战场', '白兵长期无进展，强制按超时结束本场');
    try { b.over ||= { why: 'time' }; } catch {}
    if (paused) clickEl(resumeBtn); // 让循环醒过来读到 over
  }
  tacStall.set(b, st);
}
const clickEl = (el) => { try { el && !el.disabled && el.click(); } catch {} };

// 阵型脑：看双方兵种构成与强弱选阵。0 横阵（弓兵火力面）1 雁行（骑兵包抄）2 锋矢（强攻）3 方阵（坚守）。
function formationFor() {
  try {
    const b = window.__tq;
    if (!b?.human) return null;
    const mine = b.human, foe = mine === 'a' ? 'd' : 'a';
    const kinds = b.units.filter((u) => u.side === mine && u.kind !== 'gen');
    const n = (k) => kinds.filter((u) => u.kind === k).length;
    const myT = b.troops(mine), foT = b.troops(foe);
    if (n('cav') >= 3) return 1;                 // 骑兵多：两翼包抄
    if (n('arc') >= 3) return 0;                 // 弓兵多：横列火力面
    if (mine === 'd' || myT < foT * 0.8) return 3; // 守方或劣势：层层坚守
    return 2;                                     // 优势攻方：尖锋突进
  } catch { return null; }
}
function tacticalWatcher() {
  const root = document.querySelector('.tq');
  if (!root) { tacAutoDone = false; return; }
  stallBreaker(root);
  const click = (el) => { if (el && !el.disabled) { dbg('tq', `点击白兵按钮`, { cls: el.className.slice(0, 60), text: el.textContent.slice(0, 12) }); el.click(); } };
  // 阵型：按兵种构成选阵再部署（守城用城池阵，无此窗）。
  const forms = [...root.querySelectorAll('.tq-form')];
  if (forms.length) {
    const pick = formationFor();
    if (pick != null && forms[pick] && !forms[pick].classList.contains('on')) { dbg('tq', `选阵型：${pick}`); click(forms[pick]); }
    click(root.querySelector('.tq-deploy'));
  } else click(root.querySelector('.tq-deploy'));
  // 开始交战。
  const start = root.querySelector('.tq-start .tq-btn.primary');
  if (start) { click(start); addLog('战场', '白兵开战'); }
  // 自动 + 变速（一次即可；控制台重绘不改闭包里的状态）。
  if (!tacAutoDone && !root.querySelector('.tq-formation')) {
    const auto = [...root.querySelectorAll('.tq-ctrl .tq-btn')].find((b) => b.textContent.includes('自动'));
    if (auto && !auto.classList.contains('on')) { click(auto); addLog('战场', '白兵：交给电脑按原版规则下令'); }
    const sp = [...root.querySelectorAll('.tq-speed button')].find((b) => b.textContent === `${modeCfg().tacSpeed}×`);
    if (sp && !sp.classList.contains('on')) click(sp);
    if (auto?.classList.contains('on')) tacAutoDone = true;
  }
    // 挑发（自动下也会问）：我武力不吃亏就应战（方针 duel=false 时一律婉拒）。
  const ask = root.querySelector('.tq-ask:not(.tq-start)');
  if (ask) {
    const b = window.__tq;
    const yes = ask.querySelector('.tq-btn.primary'), no = [...ask.querySelectorAll('.tq-btn')].find((x) => x !== yes);
    let accept = policy ? !!policy.duel : true;
    try {
      const t = b?.awaitTaunt, mine = b?.human, foe = mine === 'a' ? 'd' : 'a';
      if (b && t != null && mine != null) accept = policy ? (accept && b.side[mine].o.war >= b.side[foe].o.war - 8) : b.side[mine].o.war >= b.side[foe].o.war - 5;
    } catch {}
    click(accept ? yes : no);
    addLog('单挑', accept ? '应战单挑' : '婉拒了挑发');
  }
  // 结束窗：返回战场。
  click(root.querySelector('.tq-result .tq-btn'));
  // 单挑兜底：菜单在等我方出手（说明自动没接管住）就点「攻击」，绝不让单挑干等玩家。
  if (root.querySelector('.tq-duel-acts')) click(root.querySelector('.tq-duel-acts .dcmd.primary:not(:disabled)') ?? root.querySelector('.tq-duel-acts .dcmd:not(:disabled)'));
}

// ---------- 战争地图驱动 ----------
const cheb = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));

// 我方一个行动日：循环挑最优动作直到无事可做或机动力用尽（用尽时游戏自己结束本日），再收尾。
async function ourDay(w) {
  const f = w.field, me = f.human, foe = me === 'att' ? 'def' : 'att';
  let guard = 90;
  while (guard-- > 0 && agent.on && !agent.paused && warActive() && !f.over && f.turn === f.human) {
    if (w.st.busy || w.st.deploying || document.querySelector('.tq')) { await S(180); continue; }
    const act = pickAction(w);
    if (!act || act.kind === 'end') break;
    try {
      dbg('war', `行动 ${act.kind}`, act.kind === 'move' ? { u: act.u.id, to: [act.x, act.y] } : act.kind === 'attack' ? { u: act.u.id, t: act.t.id } : act.kind === 'cast' ? { u: act.u.id, id: act.id, t: act.t?.id ?? null } : { u: act.u?.id ?? null });
      if (act.kind === 'move') await doMove(w, act);
      else if (act.kind === 'attack') await doAttack(w, act);
      else if (act.kind === 'cast') await doCast(w, act);
      else if (act.kind === 'service') await doService(w, act);
      else if (act.kind === 'retreat') { w.retreat(act.city, act.u, { held: true }); addLog('战场', `${officerName(act.u.id)} 退往邻城保全`); }
    } catch (e) { addLog('战场', `动作异常：${e?.message ?? e}（跳过）`); await S(300); }
    await until(() => !warActive() || f.over || (!w.st.busy && !document.querySelector('.tq')), { timeout: 120000 });
    if (!warActive() || f.over) return;
  }
  if (warActive() && !f.over && f.turn === f.human && !w.st.busy && !w.st.deploying && !document.querySelector('.tq')) w.endTurn();
}

// 行动选择（Phase 1 启发式）。
function pickAction(w) {
  const f = w.field, me = f.human, foe = me === 'att' ? 'def' : 'att';
  const mine = f.alive.filter((u) => u.side === me && !u.gone);
  if (!mine.length) return { kind: 'end' };
  const pool = f.pool[me], chest = f.chest(me);
  const danger = f.threat(foe); // 敌军下一手能打到哪（只读推演，不掷骰）

  // 0. 撤退闸门：攻方断粮或被打成残部（方针给出比例），总大将退走保将（主动认负好过全军覆没）。
  const cmd = mine.find((u) => u.commander);
  const retreatPct = policy?.retreatTroopsPct ?? 0.22;
  if (me === 'att' && cmd && !cmd.gone && (chest.rice <= 30 || (f.day >= 12 && f.troops(me) < f.troops(foe) * retreatPct))) {
    const targets = f.retreatTargets(cmd);
    if (targets.length) return { kind: 'retreat', u: cmd, city: targets[0] };
  }

  // 1. 村庄服务：站村上的先办事。
  for (const u of mine) {
    const v = f.village(u);
    if (!v) continue;
    if (v.kind === '病院' && f.O(u.id).hp < maxHp(f.O(u.id)) * 0.6 && chest.gold >= 60) return { kind: 'service', u, s: 'hospital' };
    if (v.kind === '米店' && chest.rice < 600 && chest.gold >= 150) return { kind: 'service', u, s: 'rice', q: 200 };
  }

  // 1.5 攻方直取城门：任何单位本回合能踏进城门就直接取胜（field 的赢战条件），优先于一切。
  if (me === 'att' && pool >= 1) {
    const [cx, cy] = f.castle();
    if (!f.unitAt(cx, cy)) {
      for (const u of mine) {
        const reach = f.reach(u);
        if (reach.dist.has(cx + ',' + cy) && !danger.has(cx + ',' + cy)) return { kind: 'move', u, x: cx, y: cy };
      }
    }
  }

  // 1.6 斩杀残敌：贴身的残将（兵少血低）直接攻击拿下——比磨计策快，也免得 30 日拖到超时。
  if (pool >= 2) {
    for (const u of mine) {
      for (const t of f.adjacentEnemies(u)) {
        const d = f.O(t.id);
        if (t.soldiers + d.hp * 3 < 350) return { kind: 'attack', u, t };
      }
    }
  }

  // 2. 计略：军师对着高收益目标放（伤害系 + 笼络），成功率 >= 60% 才出手。
  if (pool >= 4) {
    const cast = pickCast(w, mine);
    if (cast) return cast;
  }

  // 3. 攻击：贴身敌军且占便宜（或吃残部、斩总大将）。
  if (pool >= 2) {
    let best = null;
    for (const u of mine) {
      for (const t of f.adjacentEnemies(u)) {
        const a = f.O(u.id), d = f.O(t.id);
        const myPow = u.soldiers + a.war * 15 + a.hp, foPow = t.soldiers + d.war * 15 + d.hp;
        let score = myPow / Math.max(1, foPow);
        if (t.commander) score += 1.5;
        if (foPow < 250) score += 1;
        if (!best || score > best.score) best = { u, t, score };
      }
    }
    if (best && best.score >= (1.35 - (policy?.aggression ?? 0.6) * 0.5)) return { kind: 'attack', u: best.u, t: best.t };
  }

  // 4. 移动：向目标（攻方：敌总大将，失则城门；守方：最逼近城的来犯之敌）走评分最高的可达格。
  //    评分 = 靠近目标 − 走进敌军威胁圈（脆兵罚得更重）。
  if (pool >= 1) {
    const castle = f.castle();
    const objective = me === 'att'
      ? (f.alive.find((u) => u.side === foe && u.commander && !u.gone) ?? null)
      : nearestFoe(f);
    const goal = objective ? [objective.x, objective.y] : castle;
    const moves = [];
    for (const u of mine) {
      const reach = f.reach(u);
      const fragile = u.soldiers < 400 ? 2 : 1;
      let best = null;
      for (const key of reach.dist.keys()) {
        const [x, y] = key.split(',').map(Number);
        if (f.unitAt(x, y)) continue;
        let s = -cheb([x, y], goal) * 2 - cheb([x, y], [u.x, u.y]) * 0.1;
        if (danger.has(key)) s -= 1.2 * fragile;
        if (!best || s > best.s) best = { x, y, s, spent: reach.dist.get(key) };
      }
      const hereS = -cheb([u.x, u.y], goal) * 2 - (danger.has(u.x + ',' + u.y) ? 1.2 * fragile : 0);
      if (best && best.s > hereS + 0.05 && best.spent <= pool) moves.push({ u, ...best });
    }
    if (moves.length) {
      moves.sort((a, b) => b.s - a.s);
      return { kind: 'move', u: moves[0].u, x: moves[0].x, y: moves[0].y };
    }
  }
  return { kind: 'end' };
}

const nearestFoe = (f) => {
  const foes = f.alive.filter((u) => u.side !== f.human && !u.gone);
  if (!foes.length) return null;
  const c = f.castle();
  foes.sort((a, b) => cheb([a.x, a.y], c) - cheb([b.x, b.y], c));
  return foes[0];
};

// 伤害系计略优先级（Phase 1）；笼络单独看忠诚。
const CAST_PREF = [14, 7, 12, 0, 3, 4, 6, 13, 9];
function pickCast(w, mine) {
  const f = w.field, me = f.human;
  for (const u of mine) {
    const have = f.strategies(u);
    if (!have.length) continue;
    if (f.O(u.id).int < 80) continue;
    // 笼络：目标忠诚低就值得一试（倒戈白赚一将）。
    const lure = have.find((x) => x.id === 8);
    if (lure && f.pool[me] >= lure.cost) {
      for (const e of f.alive) {
        if (e.side === me || !f.canCast(u, 8, e)) continue;
        if (f.odds(u, 8, e) >= 55) return { kind: 'cast', u, id: 8, t: e };
      }
    }
    for (const id of CAST_PREF) {
      const s = have.find((x) => x.id === id);
      if (!s || f.pool[me] < s.cost) continue;
      let best = null;
      for (const e of f.alive) {
        if (e.side === me || !f.canCast(u, id, e)) continue;
        const odds = f.odds(u, id, e), w1 = e.commander ? 1.3 : 1;
        if (odds >= 60 && (!best || odds * w1 > best.score)) best = { t: e, score: odds * w1 };
      }
      if (best) return { kind: 'cast', u, id, t: best.t };
    }
  }
  return null;
}

// ---------- 动作落地（全部走 UI 管线，保留演出） ----------
// 先把上一步残留的问询/菜单一路「取消」清空，再点选我方武将。
async function select(w, u) {
  for (let i = 0; i < 8 && (w.st.sel || w.st.cast != null || w.st.menu || w.st.strike || w.st.confirm || w.st.atkList); i++) {
    w.cancel?.();
    await S(90);
  }
  if (w.st.sel !== u) {
    w.clickCell(u.x, u.y);
    await S(220);
  }
}

async function doMove(w, { u, x, y }) {
  await select(w, u);
  if (!warActive()) return;
  w.clickCell(x, y);
}

async function doAttack(w, { u, t }) {
  await select(w, u);
  if (!warActive()) return;
  w.clickCell(t.x, t.y);   // 出现攻击问询（askAttack）
  await sleep(420);        // commitguard GUARD=300ms 按【真实时钟】计—— pace 减半的 S() 会不够！
  w.clickCell(t.x, t.y);   // 同一目标再点 = 进入白兵
  if (w.st.strike && !w.st.strike.entering) { dbg('war', '攻击提交未生效，补一次', { strike: true }); await sleep(220); w.clickCell(t.x, t.y); } // 保险：仍停在问询就再点一次
  dbg('war', '攻击已提交', { strike: !!w.st.strike, busy: w.st.busy });
  addLog('战场', `${officerName(u.id)} 攻击 ${officerName(t.id)}`);
  await until(() => !warActive() || (!document.querySelector('.tq') && !w.st.busy), { timeout: 180000 });
}

async function doCast(w, { u, id, t }) {
  await select(w, u);
  if (!warActive()) return;
  w.chooseStrategy(id);
  await S(360);
  dbg('war', '选计略后', { cast: w.st.cast, menu: w.st.menu, sel: w.st.sel?.id ?? null });
  if (t) { w.clickCell(t.x, t.y); await sleep(420); } // 选目标 → 问询（askCast 内 stage()）；十面埋伏无目标不走这里
  dbg('war', '施计提交前', { confirm: !!w.st.confirm, t: t?.id ?? null });
  w.commitCast();          // 确认提交同样吃 300ms 真实护栏
  if (w.st.confirm) { dbg('war', '施计提交未生效，补一次'); await sleep(220); w.commitCast(); } // 保险：确认还在就再提交一次
  addLog('战场', `${officerName(u.id)} 施展${{ 0: '火计', 3: '要击', 4: '乱水', 6: '伪击转杀', 7: '共杀', 8: '笼络', 9: '落石', 12: '水攻', 13: '连弩', 14: '劫火' }[id] ?? '计略'}`);
  await until(() => !warActive() || (!w.st.busy && !document.querySelector('.tq')), { timeout: 60000 });
}

async function doService(w, { u, s, q }) {
  await select(w, u);
  if (!warActive()) return;
  w.service(s, q);
  addLog('战场', `${officerName(u.id)} 进村${s === 'hospital' ? '求医' : '籴米'}`);
  await S(200);
}

// ---------- 一场战争的全程驾驶 ----------
const driving = new WeakSet();
const policyAsked = new WeakSet(); // 每场战争只向军师府要一次方针（重认领不再重复请求）
export async function driveWar(w) {
  if (!w || driving.has(w)) return;
  driving.add(w);
  const f = w.field;
  const side = f.human === 'att' ? '攻方' : '守方';
  agent.wars++;
  setStatus(`战场驾驶中（${side}）`);
  addLog('战场', `接管战场：我方为${side}`);
  dbg('war', '认领战场', { day: f.day, human: f.human, turn: f.turn, troops: [f.troops('att'), f.troops('def')], rice: f.chest(f.human).rice, deploying: w.st.deploying });
  speak(side === '守方' ? `${cityName(f.war.city)}遭敌来犯，我军守城` : `我军出征${cityName(f.war.city)}`);
  // 向军师府要本场方针（不阻塞：方针没回来前用默认参数；同一场战争只问一次）。
  policy = null;
  if (!policyAsked.has(w)) {
    policyAsked.add(w);
    llm.policy({
      side, cityName: cityName(f.war.city),
      ourTroops: f.troops(f.human), foeTroops: f.troops(f.human === 'att' ? 'def' : 'att'),
      rice: f.chest(f.human).rice, gold: f.chest(f.human).gold,
      memo: agent.memo,
    }).then((p) => { policy = p; });
  }
  try {
    // 等布阵状态就绪：新战争在视图启动（~400ms）后置位 deploying；续战（中断恢复）则永远不会，超时直接按已布阵处理。
    await until(() => !warActive() || w.st.deploying === true || w.viewState?.().still, { timeout: 5000 });
    if (warActive() && w.st.deploying) { await S(600); if (warActive() && w.st.deploying) { w.finishDeploy(); addLog('战场', '布阵完成'); } }
    // 时间预算制（虚拟时钟 30 分钟）：攻守 30 日 + 多场白兵/单挑的消耗战在快进下也可能要几分钟。
    const deadline = performance.now() + 30 * 60000;
    let lastDay = -1, daySince = 0;
    while (warActive() && !f.over && agent.on && performance.now() < deadline) {
      if (agent.paused) { await S(400); continue; }
      // 停滞看护：战场日数长时间不动且在敌军回合，多半是演出异常——提醒但不强退（loop 自身是事件驱动）。
      // 报信间隔按速度档位缩放：1× 下一日带白兵本来就要几分钟，不算异常。
      if (f.day !== lastDay) { lastDay = f.day; daySince = 0; } else if (++daySince > 240 * modeCfg().pace && f.turn !== f.human) { daySince = 0; addLog('战场', '敌军回合耗时较长，继续等待…'); }
      if (f.turn === f.human && !w.st.busy && !w.st.deploying && !document.querySelector('.tq')) await ourDay(w);
      else await S(250);
    }
  } catch (e) {
    derr('war', `战场驾驶异常退出：${e?.message ?? e}`, { stack: String(e?.stack ?? '').split('\n').slice(0, 3) });
    addLog('战场', `战场驾驶异常退出：${e?.message ?? e}`);
  } finally {
    driving.delete(w);
    if (warActive() && !f.over && agent.on) setStatus('战场驾驶移交（重认领）');
    else {
      if (agent.on && f.over) {
        const won = (f.over.loser === 'att' ? 'def' : 'att') === f.human;
        const why = { castle: '攻破城门', commander: '擒斩敌将', retreat: '敌将败走', rice: '敌军断粮', timeout: '战事胶着' }[f.over.why] ?? '';
        speak(`${cityName(f.war.city)}之战，${won ? '我军胜利' : '我军失利'}${won && why ? '，' + why : ''}`);
      }
      if (agent.on) setStatus('战场结束，返回大地图');
    }
  }
}

// ---------- 全局看护循环（bridge 每 150ms 调一次） ----------
export function tick() {
  if (document.querySelector('.tq')) tacticalWatcher();
  if (warActive() && agent.on && !agent.paused) {
    const w = game.war;
    if (w && w.field && w.field.human && !driving.has(w)) driveWar(w);
  }
}
