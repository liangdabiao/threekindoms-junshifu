// 页面端 LLM 客户端：连本地军师府服务端（ws://127.0.0.1:8765），收发回合决策、军令与战场方针。
// 服务端不在也会静默降级：所有请求都会在短超时后返回 null，规则幕僚顶班，托管永不卡死。
import { agent, addLog, emit, persist } from './state.js';
import { dbg, dwarn } from './debuglog.js';
import { speak, firstSentence } from './voice.js';

const URL_ = 'ws://127.0.0.1:8765';
let ws = null;
let reconnectTimer = null;
let pendingTurn = null, pendingPolicy = null;
const orders = [];       // 主公军令（随回合上送）
const unsent = new Set(); // 服务端断线期间输入的军令，重连后自动补发
let lastResult = '';     // 上回合执行摘要

function send(obj) { try { if (ws?.readyState === 1) ws.send(JSON.stringify(obj)); } catch {} }
function setState(state, text) {
  llm.state = state;
  if (text != null) llm.statusText = text;
  emit({ type: 'llm' });
}

function connect() {
  if (ws && ws.readyState <= 1) return;
  setState('connecting');
  let opened = false;
  try { ws = new WebSocket(URL_); } catch { schedule(); return; }
  ws.onopen = () => {
    opened = true;
    setState('ready', '军师府在座');
    send({ type: 'hello' });
    dbg('llm', 'WS 已连接');
    addLog('LLM', '已连接军师府服务端（DeepSeek）');
    if (unsent.size) {
      for (const t of unsent) send({ type: 'order', text: t, memo: agent.memo, brief: agent.brief ?? {} });
      addLog('LLM', `补发断线期间的军令 ${unsent.size} 条`);
      dbg('llm', '补发离线军令', { n: unsent.size });
      unsent.clear();
    }
  };
  ws.onmessage = (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    switch (msg.type) {
      case 'decision': {
        dbg('llm', '收到回合决策', { actions: msg.actions?.length, memoLen: msg.memo?.length ?? 0 });
        if (msg.memo) { agent.memo = msg.memo; persist(); }
        if (msg.think) addLog('思考', msg.think);
        speak(msg.say || firstSentence(msg.think));
        pendingTurn?.({ think: msg.think ?? '', actions: msg.actions ?? [] });
        pendingTurn = null;
        break;
      }
      case 'decision_error':
        dwarn('llm', '决策失败', { error: msg.error });
        addLog('LLM', `决策失败：${msg.error}（本回合由规则幕僚顶班）`);
        pendingTurn?.(null); pendingTurn = null;
        break;
      case 'order_ack':
        addLog('思考', msg.ack);
        speak(msg.ack);
        break;
      case 'memo':
        agent.memo = msg.memo; persist();
        break;
      case 'war_policy':
        dbg('llm', '收到战场方针', { policy: msg.policy });
        pendingPolicy?.(msg.policy); pendingPolicy = null;
        if (msg.policy) { addLog('军师', `战场方针：${msg.policy.note}`); speak(msg.policy.note); }
        break;
      case 'llm_status':
        setState(msg.state === 'busy' ? 'thinking' : msg.state, msg.text);
        break;
    }
  };
  ws.onclose = (ev) => { dbg('llm', 'WS 断开', { code: ev.code, wasOpen: opened }); setState('off', opened ? '军师府连接断开' : null); schedule(); };
  ws.onerror = () => { dbg('llm', 'WS 错误（多半是服务端未启动）'); };
}
function schedule() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, 5000);
}

export const llm = {
  state: 'off', statusText: '未连接',
  orders,
  get connected() { return ws?.readyState === 1; },
  init() { connect(); },
  // 主公军令：记录并请服务端写进备忘录（断线时先记着，重连自动补发）。
  addOrder(text) {
    orders.push(text);
    if (orders.length > 8) orders.shift();
    addLog('军令', text);
    if (this.connected) {
      send({ type: 'order', text, memo: agent.memo, brief: agent.brief ?? {} });
    } else {
      unsent.add(text);
      addLog('LLM', '军师府不在线：军令已记下，恢复连接后自动补发');
    }
  },
  // 回合决策：null = 降级为规则幕僚。（服务端带修复性重试，超时给足余量）
  plan(brief) {
    if (!this.connected) return Promise.resolve(null);
    return new Promise((resolve) => {
      pendingTurn = resolve;
      dbg('llm', '请求回合决策', { briefBytes: JSON.stringify(brief).length, orders: orders.length, memoLen: agent.memo.length });
      send({ type: 'turn', brief, memo: agent.memo, orders, lastResult });
      setTimeout(() => { if (pendingTurn === resolve) { pendingTurn = null; dwarn('llm', '回合决策超时（75s）'); setState('off', '回合决策超时'); resolve(null); } }, 75000);
    });
  },
  // 战场方针：null = 沿用默认启发式。
  policy(ctx) {
    if (!this.connected) return Promise.resolve(null);
    return new Promise((resolve) => {
      pendingPolicy = resolve;
      send({ type: 'war_policy', ctx });
      setTimeout(() => { if (pendingPolicy === resolve) { pendingPolicy = null; resolve(null); } }, 30000);
    });
  },
  finishTurn(summary) { lastResult = String(summary).slice(0, 400); },
};
