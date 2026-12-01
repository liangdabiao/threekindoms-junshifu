#!/usr/bin/env node
// 军师府 Mod 安装器：把 src/agent 与 agent-server 复制进三国 HD-2D 游戏仓库。
//   node install.mjs <游戏仓库根目录>
// 已存在的 config.local.json 不会被覆盖（保护你的 API Key）。
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '');
if (!root || !existsSync(join(root, 'hd2d-mvp'))) {
  console.error('用法：node install.mjs <游戏仓库根目录>\n（根目录下应能找到 hd2d-mvp/）');
  process.exit(1);
}

const mod = (p) => join(root, 'hd2d-mvp', p);
mkdirSync(mod('src/agent'), { recursive: true });
mkdirSync(mod('agent-server'), { recursive: true });

cpSync(new URL('./hd2d-mvp/src/agent/', import.meta.url), mod('src/agent'), { recursive: true });
cpSync(new URL('./hd2d-mvp/agent-server/', import.meta.url), mod('agent-server'), {
  recursive: true,
  filter: (s) => !/config\.local\.json$|(^|[/\\])logs?[/\\]|server-run\.log|server-err\.log/.test(s),
});
cpSync(new URL('./hd2d-mvp/tools/', import.meta.url), mod('tools'), { recursive: true });

// 首次安装：落一份待填的本地配置
if (!existsSync(mod('agent-server/config.local.json'))) {
  writeFileSync(mod('agent-server/config.local.json'),
    readFileSync(new URL('./hd2d-mvp/agent-server/config.example.json', import.meta.url)));
  console.log('✓ 已生成 agent-server/config.local.json —— 请编辑填入你的 DeepSeek apiKey');
} else {
  console.log('✓ 保留已有的 agent-server/config.local.json（你的 Key 没被动）');
}

console.log(`✓ 军师府 Mod 已安装到 ${root}`);
console.log(`
下一步：
  1) 编辑 <游戏仓库>/hd2d-mvp/agent-server/config.local.json 填入 DeepSeek apiKey
  2) 启动游戏服务器：  python3 hd2d-mvp/tools/serve.py 8677
  3) 启动军师府服务端：node hd2d-mvp/agent-server/server.mjs
     （Windows 常驻可双击 hd2d-mvp/agent-server/start-server.bat，崩溃自动重启）
  4) 浏览器打开 http://localhost:8677/hd2d-mvp/ → 右侧「军师府」→ ▶ 开启托管
`);
