// 军师府服务端：WebSocket 枢纽 + DeepSeek 调用 + 审计日志。零业务规则（规则都在游戏与执行器里）。
//   node hd2d-mvp/agent-server/server.mjs        （端口等配置在 config.local.json，默认 8765）
// 协议（JSON 帧）：
//   浏览器 → 服务端：
//     {type:'hello'}                       连接问候（携带页面信息）
//     {type:'turn', brief, memo, orders, lastResult}   请求回合计划 → 回 {type:'decision',...} 或 {type:'decision_error'}
//     {type:'order', text}                 主公军令 → 回 {type:'order_ack', ack} 与 {type:'memo', memo}
//     {type:'war_policy', ctx}             开战请求方针 → 回 {type:'war_policy', policy}
//     {type:'log', entry}                  页面审计（旁路落盘，不回包）
//   服务端 → 浏览器：上行的 decision / decision_error / order_ack / memo / war_policy / llm_status。
import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { createWriteStream } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { config, planTurn, ackOrder, warPolicy } from './llm.mjs';

const PORT = Number(process.env.AGENT_PORT ?? config.port);
mkdirSync(new URL('./logs/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), { recursive: true });
const audit = createWriteStream(new URL(`./logs/session-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`, import.meta.url), { flags: 'a' });
const auditTail = []; // 内存里的最近审计（页面「导出诊断」经 /dump 带走）
const put = (obj) => {
  const row = { t: Date.now(), ...obj };
  audit.write(JSON.stringify(row) + '\n');
  auditTail.push(row);
  if (auditTail.length > 500) auditTail.splice(0, auditTail.length - 500);
};

// HTTP 面：/dump 给页面诊断报告取最近审计（同端口，upgrade 走 WS）。
const httpSrv = createServer((req, res) => {
  if (req.url === '/dump') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(auditTail));
  } else { res.writeHead(404); res.end(); }
});
const wss = new WebSocketServer({ server: httpSrv });
httpSrv.listen(PORT, '127.0.0.1');

console.log(`[agent-server] 军师府服务端启动：ws://127.0.0.1:${PORT}  模型=${config.model}  诊断: http://127.0.0.1:${PORT}/dump`);
const say = (ws, obj) => { try { ws.send(JSON.stringify(obj)); } catch {} };
const busy = new WeakSet(); // 每个连接同时只跑一个 LLM 调用（简单排队）

wss.on('connection', (ws) => {
  put({ dir: 'conn' });
  say(ws, { type: 'llm_status', state: 'ready', text: `已连接军师府（${config.model}）` });
  ws._chain = Promise.resolve(); // 每个连接的 LLM 调用串行排队（不拒答，页面端有自己的超时）

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    put({ dir: 'in', type: msg.type });
    if (msg.type === 'log') { put({ dir: 'page', entry: msg.entry }); return; }
    if (msg.type === 'hello') { say(ws, { type: 'llm_status', state: 'ready', text: `军师府在座（${config.model}）` }); return; }
    if (msg.type !== 'turn' && msg.type !== 'order' && msg.type !== 'war_policy') return;

    ws._chain = ws._chain.then(async () => {
      try {
        busy.add(ws);
        say(ws, { type: 'llm_status', state: 'thinking', text: '军师推演中…' });
        if (msg.type === 'turn') {
          const d = await planTurn({ brief: msg.brief, memo: msg.memo ?? '', orders: msg.orders ?? [], lastResult: msg.lastResult ?? '' });
          put({ dir: 'llm', kind: 'turn', think: d.think, say: d.say, actions: d.actions.length, usage: d.usage, ms: d.ms });
          say(ws, { type: 'decision', think: d.think, say: d.say, memo: d.memo, actions: d.actions });
        } else if (msg.type === 'order') {
          const r = await ackOrder({ text: String(msg.text ?? '').slice(0, 500), memo: msg.memo ?? '', brief: msg.brief ?? {} });
          put({ dir: 'llm', kind: 'order', ack: r.ack, usage: r.usage, ms: r.ms });
          say(ws, { type: 'memo', memo: r.memo });
          say(ws, { type: 'order_ack', ack: r.ack });
        } else if (msg.type === 'war_policy') {
          const p = await warPolicy(msg.ctx ?? {});
          put({ dir: 'llm', kind: 'war_policy', policy: p });
          say(ws, { type: 'war_policy', policy: p });
        }
        say(ws, { type: 'llm_status', state: 'ready', text: '军师府待命' });
      } catch (e) {
        put({ dir: 'err', message: String(e?.message ?? e) });
        say(ws, { type: 'llm_status', state: 'error', text: `军师府异常：${String(e?.message ?? e).slice(0, 120)}` });
        if (msg.type === 'turn') say(ws, { type: 'decision_error', error: String(e?.message ?? e) });
        if (msg.type === 'order') say(ws, { type: 'order_ack', ack: '军令已记录（军师府暂时无法回应，先按既定方针行事）。' });
        if (msg.type === 'war_policy') say(ws, { type: 'war_policy', policy: null });
      } finally { busy.delete(ws); }
    });
  });
});

process.on('uncaughtException', (e) => { console.error('[agent-server]', e); });
console.log('[agent-server] 就绪。在游戏军师控制台输入军令，或等待回合决策。');
