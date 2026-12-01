// 诊断日志：环形缓冲，记录 agent 每一步的决策与状态迁移（比控制台的信息流细得多）。
// 控制台「导出诊断」时整体带走，用户把文件发回来即可还原现场。
const buf = [];
export const debuglog = {
  entries: () => buf.slice(),
  clear: () => { buf.length = 0; },
};
export function dlog(level, scope, text, data) {
  buf.push({ t: Date.now(), level, scope, text: String(text).slice(0, 300), data: data === undefined ? undefined : JSON.stringify(data)?.slice(0, 500) });
  if (buf.length > 1200) buf.splice(0, buf.length - 1200);
}
export const dbg = (scope, text, data) => dlog('debug', scope, text, data);
export const dwarn = (scope, text, data) => dlog('warn', scope, text, data);
export const derr = (scope, text, data) => dlog('error', scope, text, data);
