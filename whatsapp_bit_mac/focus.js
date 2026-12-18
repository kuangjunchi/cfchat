const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { activateTab, cdpCommand } = require('./cdp');

const defaultExecFileAsync = promisify(execFile);

async function tabHasFocus(tab) {
  const reply = await cdpCommand(tab.webSocketDebuggerUrl, 'Runtime.evaluate', {
    expression: "location.origin === 'https://web.whatsapp.com' && document.visibilityState === 'visible' && document.hasFocus()",
    returnByValue: true
  });
  return reply.result?.value === true;
}

function createWindowFocuser({
  api, execFileAsync = defaultExecFileAsync, platform = process.platform,
  selectTab = activateTab, hasFocus = tabHasFocus, wait = delay
}) {
  let pending;

  async function focusTab(tab, pid, signal) {
    const run = async script => {
      const { stdout } = await execFileAsync('/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', 'ObjC.import("AppKit");\n' + script], { timeout: 2500, signal });
      return String(stdout).trim();
    };
    // 同名的比特进程可能同时打开。用 PID 核对前台进程，避免再抬起其他窗口。
    const check = `const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
const target = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});
front.processIdentifier === ${pid} ? 'target' :
  (front.processIdentifier === ${process.pid} ||
   ObjC.unwrap(front.bundleIdentifier) === ObjC.unwrap(target.bundleIdentifier) ? 'retry' : 'other');`;
    async function selectAndCheck() {
      signal.throwIfAborted();
      await selectTab(tab, signal);
      // 第二次复查能发现短暂置前后又被原窗口盖住的情况。
      for (const ms of [180, 1300]) {
        await wait(ms, undefined, { signal });
        signal.throwIfAborted();
        const [front, focused] = await Promise.all([run(check), hasFocus(tab)]);
        signal.throwIfAborted();
        if (front === 'other') throw new Error('前台已切换到其他应用');
        if (front !== 'target' || !focused) return false;
      }
      return true;
    }
    if (await selectAndCheck()) return;
    signal.throwIfAborted();
    await run(`const target = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});
target.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);`);
    if (!await selectAndCheck()) throw new Error('目标 WhatsApp 窗口没有保持在前台');
  }

  async function focus(profileId, tab, signal) {
    if (platform !== 'darwin') {
      if (tab) await selectTab(tab, signal);
      return;
    }
    const id = String(profileId);
    const pids = await api('/browser/pids', { ids: [id] });
    signal.throwIfAborted();
    const pid = Number(pids?.[id]);
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('找不到浏览器窗口进程，请刷新窗口列表');
    if (tab) return focusTab(tab, pid, signal);

    const script = `tell application "System Events"
set targetProcess to first application process whose unix id is ${pid}
set visible of targetProcess to true
set targetWindow to front window of targetProcess
try
  if (value of attribute "AXMinimized" of targetWindow) is true then
    set value of attribute "AXMinimized" of targetWindow to false
  end if
end try
set frontmost of targetProcess to true
perform action "AXRaise" of targetWindow
delay 0.2
set isMinimized to false
try
  set isMinimized to value of attribute "AXMinimized" of targetWindow
end try
return (frontmost of targetProcess) and (visible of targetProcess) and (not isMinimized)
end tell`;
    let stdout;
    try {
      ({ stdout } = await execFileAsync('/usr/bin/osascript', ['-e', script], { timeout: 5000, signal }));
    } catch (error) {
      throw new Error(`${error.message}。请在 macOS「系统设置 → 隐私与安全性 → 辅助功能」中允许本程序控制窗口`);
    }
    if (String(stdout).trim() !== 'true') throw new Error('目标浏览器窗口没有显示在屏幕最前面');
  }

  return async (profileId, tab) => {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    try {
      await focus(profileId, tab, controller.signal);
      return !controller.signal.aborted;
    } catch (error) {
      if (controller.signal.aborted) return false;
      throw error;
    } finally {
      if (pending === controller) pending = null;
    }
  };
}

module.exports = { createWindowFocuser };
