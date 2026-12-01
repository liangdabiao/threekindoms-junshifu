// 军师控制台：屏幕右侧的常驻侧边栏（挂在 body 上，躲开 HUD 的重绘）。
// 开关托管、暂停、三档速度、实时日志；Phase 2 在这里接军令输入与 LLM 思考流。
import { h } from '../ui.js';
import { agent, MODES, modeCfg, onAgent, addLog, persist, log as agentLog } from './state.js';
import { llm } from './llm.js';
import { primeVoice, speak } from './voice.js';

let ui = null;

const KIND_TAG = { 内政: '政', 军备: '兵', 军略: '略', 外交: '盟', 人事: '贤', 后勤: '粮', 军情: '警', 战场: '战', 单挑: '斗', 王命: '嗣', 简报: '报', 军师: '师', 存档: '档', 军令: '令', 思考: '谋', LLM: '智' };

export function mountConsole() {
  if (ui) return;
  const feed = h('div', { class: 'agc-feed' });
  const status = h('span', { class: 'agc-status' }, agent.status);
  const modeRow = h('div', { class: 'agc-modes' }, Object.entries(MODES).map(([k, m]) => h('button', {
    class: `agc-mode ${agent.mode === k ? 'on' : ''}`, 'data-k': k,
    onclick: (e) => setMode(k, e.currentTarget),
  }, m.label)));

  const toggleBtn = h('button', {
    class: 'agc-btn agc-toggle',
    onclick: () => { agent.on ? stop() : start(); paint(); },
  }, agent.on ? '■ 停止托管' : '▶ 开启托管');
  const pauseBtn = h('button', {
    class: 'agc-btn',
    onclick: () => { if (!agent.on) return; agent.paused = !agent.paused; addLog('军师', agent.paused ? '暂停：指挥权交还玩家' : '继续：军师接手'); paint(); },
  }, agent.paused ? '▶ 继续' : '⏸ 暂停');

  const head = h('div', { class: 'agc-head' },
    h('b', {}, '军师府'),
    h('span', { class: 'agc-flex' }),
    h('button', { class: 'agc-min', title: '收起／展开', onclick: () => ui.classList.toggle('min') }, '—'));
  // 智囊（DeepSeek）状态 + 开关；军令输入框。
  const llmDot = h('i', { class: 'agc-dot' });
  const llmText = h('small', { class: 'agc-llmtext' }, '未连接');
  const llmBtn = h('button', {
    class: 'agc-btn agc-llm',
    title: '开启后由 DeepSeek 军师统筹回合战略；断线自动降级为规则幕僚',
    onclick: () => { agent.llm = !agent.llm; persist(); addLog('军师', `智囊（DeepSeek）${agent.llm ? '开启' : '关闭'}`); paint(); },
  }, '智囊：开');
  const voiceBtn = h('button', {
    class: 'agc-btn agc-voice',
    title: '把 AI 的判断用语音读出来（一句话战报 + 关键军情）。浏览器自带语音，无需联网',
    onclick: () => {
      agent.voice = !agent.voice; persist(); paint();
      if (agent.voice) { primeVoice(); speak('语音播报开启'); }
      addLog('军师', `语音播报${agent.voice ? '开启' : '关闭'}`);
    },
  }, '播报：开');
  const input = h('input', { class: 'agc-order', type: 'text', placeholder: '下达军令，如：先灭袁绍，稳住曹操…', maxlength: 200 });
  const sendBtn = h('button', { class: 'agc-btn agc-send', title: '把军令交给军师（记入备忘录并影响后续决策）' }, '发令');
  const diagBtn = h('button', { class: 'agc-btn agc-diag', title: '导出诊断报告（.json 文件）：出问题时点它，把文件发给开发者即可还原现场' }, '⬇ 诊断');
  diagBtn.onclick = async () => {
    try {
      diagBtn.textContent = '…导出中';
      const report = await window.__agentDiag();
      const blob = new Blob([JSON.stringify(report, null, 1)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `军师府诊断-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      addLog('军师', '诊断报告已导出（下载到默认下载目录）');
    } catch (e) { addLog('军师', `诊断导出失败：${e?.message ?? e}`); }
    diagBtn.textContent = '⬇ 诊断';
  };
  const send = () => {
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    llm.addOrder(text);
  };
  sendBtn.onclick = send;
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });

  const panel = ui = h('div', { class: 'agc', id: 'agent-console' },
    head,
    h('div', { class: 'agc-body' },
      h('div', { class: 'agc-row' }, status),
      h('div', { class: 'agc-row agc-ctrl' }, toggleBtn, pauseBtn),
      h('div', { class: 'agc-row' }, h('small', { class: 'agc-hint' }, '速度'), modeRow),
      h('div', { class: 'agc-row agc-llmrow' }, llmBtn, voiceBtn, h('span', { class: 'agc-flex' }), llmDot, llmText),
      h('div', { class: 'agc-row agc-orderrow' }, input, sendBtn, diagBtn),
      feed));
  document.body.append(panel);

  // 日志：最新的在最上。
  for (const e of agentLog.slice(-40).reverse()) feed.prepend(row(e));
  onAgent((what) => {
    if (what.type === 'log') { feed.prepend(row(what.entry)); while (feed.children.length > 120) feed.lastChild.remove(); }
    if (what.type === 'status' || what.type === 'state') paint();
  });
  paint();

  function row(e) {
    return h('p', { class: `agc-line k-${e.kind}` }, h('i', {}, KIND_TAG[e.kind] ?? '·'), h('span', {}, e.text));
  }
  function paint() {
    status.textContent = agent.on ? (agent.paused ? '已暂停（手动指挥中）' : agent.status) : '未托管（手动游玩）';
    toggleBtn.textContent = agent.on ? '■ 停止托管' : '▶ 开启托管';
    toggleBtn.classList.toggle('on', agent.on);
    pauseBtn.textContent = agent.paused ? '▶ 继续' : '⏸ 暂停';
    pauseBtn.disabled = !agent.on;
    for (const b of modeRow.children) b.classList.toggle('on', b.dataset.k === agent.mode);
    llmBtn.textContent = agent.llm ? '智囊：开' : '智囊：关';
    llmBtn.classList.toggle('on', agent.llm);
    voiceBtn.textContent = agent.voice ? '播报：开' : '播报：关';
    voiceBtn.classList.toggle('on', agent.voice);
    llmDot.className = `agc-dot ${llm.state}`; // ready / thinking / connecting / off / error
    llmText.textContent = llm.statusText;
  }
  async function setMode(k, el) {
    agent.mode = k; persist(); paint();
    const { setPace } = await import('../pace.js');
    setPace(modeCfg().pace);
    addLog('军师', `速度：${MODES[k].label}（全局 ${modeCfg().pace}×）`);
  }
  async function start() {
    agent.on = true; agent.paused = false;
    agent.startedAt = Date.now(); agent.turn = 0; agent.wars = 0;
    persist();
    const { setPace } = await import('../pace.js');
    setPace(modeCfg().pace);
    if (agent.voice) { primeVoice(); speak('托管开启，军师接手'); }
    addLog('军师', `托管开启（${MODES[agent.mode].label}）：从下一回合起自动经营`);
    paint();
  }
  function stop() {
    agent.on = false; agent.paused = false;
    addLog('军师', '托管关闭：完全交还玩家');
    paint();
  }
}
