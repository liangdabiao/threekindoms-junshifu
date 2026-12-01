// DeepSeek 客户端与 Prompt 编排。OpenAI 兼容 /chat/completions + JSON 输出。
// 三类调用：回合战略（军机简报 → 行动计划）、军令确认（军令 → 备忘录更新 + 复述）、战场方针（战况 → 方针参数）。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { jsonrepair } from 'jsonrepair';

const HERE = fileURLToPath(new URL('.', import.meta.url));

const loadConfig = () => {
  try { return JSON.parse(readFileSync(join(HERE, 'config.local.json'), 'utf8')); }
  catch { return {}; }
};
export const config = {
  port: 8765,
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  apiKey: '',
  turnTimeoutMs: 40000,
  policyTimeoutMs: 20000,
  orderTimeoutMs: 20000,
  ...loadConfig(),
};

// 每次 LLM 调用的审计记录（server 落盘）。
export let lastUsage = null;

// deepseek-flash 是原生推理模型：思考（reasoning_content）必然发生且计入 max_tokens——
// 预算不够时正文被截断（finish=length）甚至为空，JSON 就「不合法」了。所以：
//  1) max_tokens 必须给足思考+正文的余量（只按实际用量计费，给大不吃亏）；
//  2) reasoning_effort: low 压低思考长度（压不到零）；
//  3) 解析失败用 jsonrepair 修复截断/围栏/散文，再不行带着错误重问一次（chatJson）。
async function chat(messages, { timeoutMs = 40000, maxTokens = 4000, temperature = 0.6 } = {}) {
  if (!config.apiKey) throw new Error('未配置 apiKey（agent-server/config.local.json）');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        messages,
        response_format: { type: 'json_object' },
        reasoning_effort: 'low',
        max_tokens: maxTokens,
        temperature,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    lastUsage = data.usage ?? null;
    const text = data.choices?.[0]?.message?.content ?? '';
    return { text, ms: Date.now() - t0, usage: data.usage ?? null };
  } finally { clearTimeout(t); }
}

const parseJson = (text) => {
  const tryParse = (s) => { try { return JSON.parse(s); } catch { return undefined; } };
  let v = tryParse(text);
  if (v !== undefined) return v;
  // 模型偶尔包 markdown 围栏或在 JSON 外带话：剥掉围栏再取首尾大括号。
  const bare = text.replace(/```(?:json)?/gi, '');
  v = tryParse(bare);
  if (v !== undefined) return v;
  const a = bare.indexOf('{'), b = bare.lastIndexOf('}');
  if (a >= 0 && b > a) { v = tryParse(bare.slice(a, b + 1)); if (v !== undefined) return v; }
  // 截断/半截字符串的兜底：jsonrepair 补全引号与括号（开源 npm 包）。
  try { return jsonrepair(bare.slice(Math.max(0, a))); } catch {}
  try { return jsonrepair(bare); } catch {}
  throw new Error('LLM 输出不是合法 JSON');
};

// 调用并解析；解析失败时带着原因重问一次（Instructor 式的重试反馈）。
async function chatJson(messages, opts = {}) {
  const r1 = await chat(messages, opts);
  try { return { out: parseJson(r1.text), ms: r1.ms, usage: r1.usage, repaired: false }; }
  catch (e1) {
    const r2 = await chat([
      ...messages,
      { role: 'assistant', content: r1.text.slice(0, 1000) || '（空输出）' },
      { role: 'user', content: `你上次的输出无法解析为合法 JSON（${String(e1.message).slice(0, 100)}）。请重新回答：只输出一个完整、可解析的 JSON 对象，不要任何其他文字。` },
    ], opts);
    return { out: parseJson(r2.text), ms: r1.ms + r2.ms, usage: r2.usage, repaired: true };
  }
}

const RULES = `【游戏规则要点】
- 每月命令书有限（简报里 books），多数命令扣 1 张；赏赐、分兵、任太守、纳盟金不扣。
- 历法：4月征金、10月收米；5-6月洪水、8-9月旱灾（防灾>=60 可减免）；统治度(gov)低易暴乱，宜施赈。
- 忠诚<70 的武将易被敌方离间/诱纳，宜赏赐；体力过半可治疗；智力 50-79 的可读书（study）。
- 征兵每 100 兵 20 金；出征须留将守城（全部出阵则城变空城）；军粮每千兵每日耗 4，米尽即败北。
- 空城可无血占领；攻打有守军之城要量力（我方总兵宜 >= 守军+700）。
- **开战的关键**：前线城的 foes 里 empty:true 的是空城——对空城 expedition 即无血占领，零风险拓土。cities[].toEnemy = 到最近有守军敌城还要几站（0=已接壤）。主公喊开战而你方尚未接壤时：先对通向敌境的空城 expedition，一站站推进，接壤后自然开打。
- 同盟 12 个月，需纳盟金（quote），废除同盟免费。运输/调武将只能在道路相邻的城之间。`;

const TOOL_LIST = `【可用行动工具】（args 取值都在简报里；命令书耗尽后多余动作自动跳过）
develop_city {cid}      一整套内政（奖忠→防灾→施赈→治疗→征兵→开发），最常用的经营手段
search_city {cid}       搜索人才（自动录用，最多 3 次）
balance_rice {cid}      按季节买米/卖米
conscript {cid, hundreds}  征兵（单位：百，如 5 = 500 兵）
reward {cid, id, gold}  赏赐某武将（gold>=10，提高忠诚）
heal {cid, id}          治疗某武将（50 金，须城里有医馆）
study {cid, id}         读书（须城里有书馆，智力<80）
transport {from, to, gold, rice}   向道路相邻的己方城运物资
move_officers {from, to, ids}      调武将去相邻己方/空城（每城至多 10 人）
expedition {from, to, ids, gold, rice}  出征！ids 至多 9 将且要留 1 将守城；有守军的目标须有把握
alliance {target}       向某势力遣使求盟（成功后还要付盟金）
break_alliance {target} 废除盟约
appoint {cid, id}       任命太守（不扣命令书）
end_planning {}         本回合到此为止（不再执行后续动作）`;

const SYSTEM = `你是三国 HD-2D 战略游戏中的军师，替主公（玩家的势力）全权经营：内政、人事、后勤、外交与出征。
你的风格：稳扎稳打、精打细算、抓住战机。照顾主公下达的军令（orders）。
${RULES}

${TOOL_LIST}

【输出格式】只输出一个 JSON 对象：
{"think":"本回合思路，120字以内","say":"给主公的语音战报，30字以内，口语化（例：买米固粮，搜揽人才，暂不出兵。）","memo":"更新后的军机备忘录，200字以内（长期战略、主公军令、敌情要点；下一回合还会给你看）","actions":[{"tool":"工具名","args":{...},"why":"一句话理由"}]}
注意：actions 按序执行；cid/from/to 都是城池 id（简报 cities 里的 cid）；武将 id 用简报 cities[].top 与 officers 名单里的数字 id。不要发明工具，不要输出 JSON 以外的内容。`;

// 回合决策：军机简报 + 备忘录 + 军令 + 上回合执行摘要。
export async function planTurn({ brief, memo, orders, lastResult }) {
  const user = `【军机简报 ${brief.year}年${brief.month}月】\n${JSON.stringify(brief)}
【军机备忘录（你上回合写下的）】${memo || '（无）'}
【主公军令】${orders.length ? orders.map((o, i) => `${i + 1}. ${o}`).join('；') : '（暂无，按你的判断经营）'}
【上回合执行摘要】${lastResult || '（无）'}
请给出本回合的计划。`;
  const { out, ms, usage } = await chatJson([
    { role: 'system', content: SYSTEM },
    { role: 'user', content: user },
  ], { timeoutMs: config.turnTimeoutMs, maxTokens: 4000 });
  if (!Array.isArray(out.actions)) out.actions = [];
  out.actions = out.actions
    .filter((a) => a && typeof a.tool === 'string')
    .slice(0, 24)
    .map((a) => ({ tool: a.tool, args: a.args ?? {}, why: String(a.why ?? '') }));
  return { think: String(out.think ?? ''), say: String(out.say ?? '').slice(0, 60), memo: String(out.memo ?? ''), actions: out.actions, ms, usage };
}

// 军令确认：把主公的话写进备忘录并复述。
export async function ackOrder({ text, memo, brief }) {
  const { out, ms, usage } = await chatJson([
    { role: 'system', content: `你是三国 HD-2D 里的军师。主公向你下达军令。把它融进军机备忘录（长期战略），并简短复述确认。${RULES}\n只输出 JSON：{"memo":"更新后的备忘录（200字内）","ack":"对主公的答复（50字内，谦逊且具体）"}` },
    { role: 'user', content: `【军令】${text}\n【当前备忘录】${memo || '（无）'}\n【当前局面】${JSON.stringify({ year: brief.year, month: brief.month, cities: brief.totals.cities, gold: brief.totals.gold, rice: brief.totals.rice, troops: brief.totals.troops, factions: brief.factions.map((f) => f.name + (f.allied ? '(盟)' : '')) })}` },
  ], { timeoutMs: config.orderTimeoutMs, maxTokens: 2000, temperature: 0.4 });
  return { memo: String(out.memo ?? memo ?? ''), ack: String(out.ack ?? '军令已记录。'), ms, usage };
}

// 战场方针：开战时定调（Phase 3 的增强脑会进一步细化）。
export async function warPolicy({ side, cityName, ourTroops, foeTroops, rice, gold, days = 1, memo }) {
  const { out } = await chatJson([
    { role: 'system', content: `你是三国军师，正在一场战场地图上的战役（攻守 +30 日为限）。给出本场方针。
只输出 JSON：{"aggression":0到1的小数(进攻激进程度),"duel":true或false(武将体力低于对方时是否接受单挑),"retreatTroopsPct":0到1(我方兵力低于敌方此比例且战况不利时总大将撤退保将),"note":"一句话方针(40字内)"}` },
    { role: 'user', content: `我方为${side}，目标/战场是${cityName}。我方兵力 ${ourTroops}，敌方 ${foeTroops}。我方军粮 ${rice}，军资金 ${gold}。备忘录：${memo || '（无）'}` },
  ], { timeoutMs: config.policyTimeoutMs, maxTokens: 2000, temperature: 0.3 });
  return {
    aggression: Math.min(1, Math.max(0, Number(out.aggression ?? 0.6))),
    duel: !!out.duel,
    retreatTroopsPct: Math.min(0.5, Math.max(0.1, Number(out.retreatTroopsPct ?? 0.22))),
    note: String(out.note ?? ''),
  };
}
