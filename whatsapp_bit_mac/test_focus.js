const test = require('node:test');
const assert = require('node:assert/strict');
const { createWindowFocuser } = require('./focus');

test('按比特窗口 ID 前置其对应进程，而不是调试端口所属进程', async () => {
  const calls = [];
  const focus = createWindowFocuser({
    platform: 'darwin',
    api: async (path, body) => {
      calls.push(['api', path, body]);
      return { target: 4321, other: 9876 };
    },
    execFileAsync: async (file, args) => {
      calls.push(['exec', file]);
      assert.equal(file, '/usr/bin/osascript');
      assert.equal(args[0], '-e');
      assert.match(args[1], /unix id is 4321/);
      assert.doesNotMatch(args[1], /9876/);
      assert.match(args[1], /AXRaise/);
      assert.match(args[1], /AXMinimized/);
      assert.match(args[1], /set visible of targetProcess to true/);
      assert.match(args[1], /return \(frontmost of targetProcess\) and/);
      return { stdout: 'true\n' };
    }
  });

  await focus('target');
  assert.deepEqual(calls, [
    ['api', '/browser/pids', { ids: ['target'] }],
    ['exec', '/usr/bin/osascript']
  ]);
});

test('窗口抬起失败时把错误传回界面', async () => {
  const focus = createWindowFocuser({
    platform: 'darwin',
    api: async () => ({ target: 4321 }),
    execFileAsync: async () => { throw new Error('AXRaise failed'); }
  });
  await assert.rejects(focus('target'), /AXRaise failed/);
});

test('系统没有切到目标进程前台时报告失败', async () => {
  const focus = createWindowFocuser({
    platform: 'darwin',
    api: async () => ({ target: 4321 }),
    execFileAsync: async () => ({ stdout: 'false\n' })
  });
  await assert.rejects(focus('target'), /没有显示在屏幕最前面/);
});

test('窗口 ID 没有有效进程号时不尝试前置', async () => {
  const focus = createWindowFocuser({
    platform: 'darwin',
    api: async () => ({ target: 0 }),
    execFileAsync: async () => { throw new Error('不应执行'); }
  });
  await assert.rejects(focus('target'), /找不到浏览器窗口进程/);
});

function setupClick({ front = [], focused = [], wait = async () => {} } = {}) {
  const steps = [];
  const scripts = [];
  const focus = createWindowFocuser({
    platform: 'darwin',
    api: async (path, body) => {
      assert.equal(path, '/browser/pids');
      assert.deepEqual(body, { ids: ['target'] });
      return { target: 4321, other: 9876 };
    },
    selectTab: async tab => { steps.push(tab.id); },
    hasFocus: async () => focused.shift() ?? true,
    wait,
    execFileAsync: async (file, args) => {
      assert.equal(file, '/usr/bin/osascript');
      assert.deepEqual(args.slice(0, 3), ['-l', 'JavaScript', '-e']);
      const script = args[3];
      assert.match(script, /runningApplicationWithProcessIdentifier\(4321\)/);
      assert.doesNotMatch(script, /9876|AXRaise/);
      scripts.push(script);
      if (script.includes('activateWithOptions')) {
        steps.push('activate PID');
        return { stdout: 'true' };
      }
      return { stdout: front.shift() ?? 'target' };
    }
  });
  return { click: id => focus('target', { id }), steps, scripts };
}

test('目标已显示时仅选中一次，不再强制前置浏览器', async () => {
  const { click, steps, scripts } = setupClick();
  assert.equal(await click('target tab'), true);
  assert.deepEqual(steps, ['target tab']);
  assert.equal(scripts.length, 2);
});

test('其他比特窗口抢回前台时只唤醒目标进程并重新选中原标签', async () => {
  const { click, steps } = setupClick({ front: ['target', 'retry'] });
  assert.equal(await click('target tab'), true);
  assert.deepEqual(steps, ['target tab', 'activate PID', 'target tab']);
});

test('持续未聚焦时抛错，用户切到其他应用时停止重试', async () => {
  const missed = setupClick({ focused: [false, false] });
  await assert.rejects(missed.click('target tab'), /没有保持在前台/);
  const other = setupClick({ front: ['target', 'other'] });
  await assert.rejects(other.click('target tab'), /其他应用/);
  assert.deepEqual(other.steps, ['target tab']);
});

test('新点击会取消未完成的旧窗口重试', async () => {
  const started = Promise.withResolvers();
  const paused = Promise.withResolvers();
  const { click, steps } = setupClick({ wait: () => { started.resolve(); return paused.promise; } });
  const first = click('first');
  await started.promise;
  const second = click('second');
  paused.resolve();
  assert.equal(await first, false);
  assert.equal(await second, true);
  assert.deepEqual(steps, ['first', 'second']);
});

test('在 Mac 上编译置前脚本并验证前台进程查询', { skip: process.platform !== 'darwin' }, async () => {
  const { execFileSync } = require('node:child_process');
  const { mkdtempSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { click, scripts } = setupClick({ front: ['retry'] });
  await click('target tab');
  const dir = mkdtempSync(tmpdir() + '/bit-focus-');
  try {
    for (const [i, source] of [...new Set(scripts)].entries()) {
      execFileSync('/usr/bin/osacompile', ['-l', 'JavaScript', '-o', dir + '/' + i + '.scpt', '-e', source]);
    }
    // 构建机没有比特窗口。把只读校验的目标设成当前前台应用，不执行唤醒动作。
    const query = scripts[0].replaceAll('4321', 'front.processIdentifier');
    const value = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', query], { encoding: 'utf8' });
    assert.equal(value.trim(), 'target');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
