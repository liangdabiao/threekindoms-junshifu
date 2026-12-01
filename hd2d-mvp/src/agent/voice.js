// 语音播报：浏览器自带 Web Speech API（speechSynthesis），离线免费，Windows 自带中文音色。
// 只播「一句话战报」级别的短句；队列最多 3 条，播报开关在控制台（agent.voice）。
import { agent } from './state.js';
import { dbg } from './debuglog.js';

let primed = false;
let voice = null;
let speaking = false;
const queue = [];
let duckFrom = null; // 播报前的 BGM 音量，说完恢复

// 播报时把游戏背景音乐压到一成半，防止 BGM 盖过人声（说完在 unduck 还原，不改用户的持久设置）。
const audioRef = () => window.__game?.audio;
function duck() {
  const a = audioRef();
  if (!a?.setVolume || duckFrom != null) return;
  duckFrom = typeof a.volume === 'number' ? a.volume : 1;
  try { a.setVolume(Math.max(0.08, duckFrom * 0.15)); dbg('voice', '压低BGM', { from: duckFrom }); } catch {}
}
function unduck() {
  const a = audioRef();
  if (a?.setVolume && duckFrom != null) { try { a.setVolume(duckFrom); dbg('voice', '恢复BGM', { to: duckFrom }); } catch {} }
  duckFrom = null;
}

// 首次用户点击后放一个静音音节，满足浏览器的自动播放手势要求。
export function primeVoice() {
  if (primed || !('speechSynthesis' in window)) return;
  primed = true;
  try { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); } catch {}
  loadVoices();
}
function loadVoices() {
  try {
    const vs = speechSynthesis.getVoices();
    voice = vs.find((v) => /zh[-_]CN/i.test(v.lang) && /(Yunxi|Yunyang|Huihui|Yaoyao|Kangkang|Xiaoxiao)/i.test(v.name))
      || vs.find((v) => /^zh/i.test(v.lang))
      || vs.find((v) => /中文|Chinese/i.test(v.name))
      || null;
    speechSynthesis.onvoiceschanged = () => { voice = null; };
  } catch {}
}
const clean = (t) => String(t ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
// 一段长文取第一句（没开 LLM 的 say 字段时兜底）。
export const firstSentence = (t) => (String(t ?? '').split(/[。；！？\n]/).find((s) => s.trim()) ?? '').slice(0, 50);

export function speak(text) {
  if (!agent.voice || !('speechSynthesis' in window)) return;
  const t = clean(text);
  if (!t) return;
  dbg('voice', '播报', { t });
  queue.push(t);
  if (queue.length > 3) queue.shift(); // 积压就丢最旧的，播报永远跟当前局面
  pump();
}
function pump() {
  if (speaking || !queue.length) return;
  try {
    if (voice == null) loadVoices();
    duck();
    const u = new SpeechSynthesisUtterance(queue.shift());
    if (voice) u.voice = voice;
    u.lang = voice?.lang || 'zh-CN';
    u.rate = 1.12;
    u.volume = 1; // 语音本身拉满；响度靠压 BGM
    speaking = true;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      speaking = false;
      if (!queue.length) unduck();
      setTimeout(pump, 150);
    };
    u.onend = u.onerror = finish;
    speechSynthesis.speak(u);
    // 看门狗：utterance 的事件偶尔不来（无音色环境/静默失败），按字数估算时长后强制收尾，恢复 BGM。
    setTimeout(finish, Math.max(4000, u.text.length * 380));
  } catch (e) { speaking = false; unduck(); dbg('voice', '播报失败', { e: String(e) }); }
}
export function stopSpeak() {
  try { queue.length = 0; speaking = false; speechSynthesis.cancel(); } catch {}
  unduck();
}
