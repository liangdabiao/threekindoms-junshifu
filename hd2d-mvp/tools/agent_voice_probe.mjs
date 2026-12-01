// 语音+压BGM自检：speak 后 audio 音量应被压低，说完恢复原值（无头无中文音色时走 onerror 也应恢复）。
import { startGame, newCampaign } from '../tests/game.mjs';
const game = await startGame();
try {
  const page = await game.open('&flat');
  await newCampaign(page, '刘备');
  const r = await page.evaluate(async () => {
    const m = await import('./src/agent/voice.js');
    const a = window.__game.audio;
    const before = a.volume;
    window.__agent.voice = true;
    m.speak('测试播报，背景音乐应被压低');
    await new Promise((r) => setTimeout(r, 300));
    const during = a.volume;
    await new Promise((r) => setTimeout(r, 5200));
    const after = a.volume;
    return { before, during, after, restored: Math.abs(before - after) < 0.01, ducked: during < before };
  });
  console.log('[voice-duck]', JSON.stringify(r));
} finally { await game.close().catch(() => {}); }
