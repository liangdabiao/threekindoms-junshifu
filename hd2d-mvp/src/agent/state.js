// 军师府（agent）的共享状态：开关、节奏模式、审计日志与一个极小的订阅总线。
// 只放状态与通知，不含任何游戏规则或 DOM：bridge/console/steward 都从这里取。
const KEY = 'hd2d-agent';

const load = () => {
  try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
};
const saved = load();

export const agent = {
  on: false,            // 托管总开关（bridge 的 io 补丁与 watcher 都看它）
  paused: false,        // 暂停：停出手，把当前局面交还给玩家
  mode: saved.mode ?? 'fast',   // watch 观赏 / fast 高效 / swift 极速
  llm: saved.llm ?? true,       // 智囊（DeepSeek）：开 = 回合决策交给军师府，断线自动降级规则幕僚
  voice: saved.voice ?? true,   // 语音播报：AI 判断的「一句话战报」用浏览器语音读出来
  brief: null,          // observer 最近一次的军机简报
  memo: saved.memo ?? '',       // 军机备忘录（Phase 2 给 LLM 的长期记忆，先存着）
  turn: 0,              // 已托管完成的回合数
  wars: 0,              // 已打过的战场数
  startedAt: null,      // 本次托管开始的时间戳
  status: '待命',        // 控制台一行字：正在做什么
  allianceTry: {},      // 外交冷却：factionId → 尝试时的绝对月序（year*12+month）
  externalWar: false,   // 测试/脚本直接开战场时置 true：托管暂停出兵与内政，但 warloop 照常驾驶
};

// 速度模式 → 全局 pace（src/pace.js）与演出取舍。watch 看全场演出，fast 默认，swift 跳过事件窗。
export const MODES = {
  watch: { label: '观赏', pace: 1, autoMsg: false, skipEvents: false, tacSpeed: 2 },
  fast:  { label: '高效', pace: 4, autoMsg: true,  skipEvents: false, tacSpeed: 4 },
  swift: { label: '极速', pace: 4, autoMsg: true,  skipEvents: true,  tacSpeed: 4 },
};
export const modeCfg = () => MODES[agent.mode] ?? MODES.fast;

// ---- 订阅 ----
const subs = new Set();
export const onAgent = (f) => (subs.add(f), () => subs.delete(f));
export const emit = (what) => { for (const f of subs) { try { f(what); } catch (e) { console.warn('[agent] listener', e); } } };

// ---- 设置持久化 ----
export function persist() {
  try { localStorage.setItem(KEY, JSON.stringify({ mode: agent.mode, memo: agent.memo, llm: agent.llm, voice: agent.voice })); } catch {}
}

// ---- 日志（审计 + 控制台同源）----
export const log = [];
export function addLog(kind, text) {
  const e = { t: Date.now(), kind, text };
  log.push(e);
  if (log.length > 400) log.splice(0, log.length - 400);
  emit({ type: 'log', entry: e });
  return e;
}
export const setStatus = (text) => { if (agent.status !== text) { agent.status = text; emit({ type: 'status' }); } };
