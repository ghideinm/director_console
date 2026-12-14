import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BrowserPage, chromeExecutable, launch } from './browser.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const binary = join(
  resolve(root, process.env.CARGO_TARGET_DIR ?? 'target'),
  'debug',
  process.platform === 'win32' ? 'director_console.exe' : 'director_console',
);
const signals = new AbortController();
const signal = signals.signal;

async function generateMedia(directory, env) {
  const run = (...args) => exec('ffmpeg', ['-v', 'error', '-nostdin', ...args], { env, signal, timeout: 15_000 });
  const paths = {
    image: join(directory, 'window.png'),
    first: join(directory, 'M01-v01.mp4'),
    second: join(directory, 'M01-v02.mp4'),
  };
  await run('-f', 'lavfi', '-i', 'color=c=orange:s=160x90', '-frames:v', '1', paths.image);
  // Two seconds per shot at 30 fps: S01 is blue (frames 0–59), S02 green (frames 60–119).
  for (const [output, first, second] of [
    [paths.first, 'blue', 'green'],
    [paths.second, 'red', 'yellow'],
  ]) {
    await run(
      '-f',
      'lavfi',
      '-i',
      `color=c=${first}:s=160x90:r=30:d=2`,
      '-f',
      'lavfi',
      '-i',
      `color=c=${second}:s=160x90:r=30:d=2`,
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map',
      '[v]',
      '-r',
      '30',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-threads',
      '1',
      '-movflags',
      '+faststart',
      output,
    );
  }
  return paths;
}

/** Runs MCP tool calls through `director_console mcp`, the agents' write interface. */
function mcpClient(dataDir, env) {
  return async function tool(name, args) {
    const child = spawn(binary, ['--data-dir', dataDir, 'mcp'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
    });
    const closed = new Promise((resolveClose) => child.once('close', resolveClose));
    child.stdin.end(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`,
    );
    await closed;
    const result = JSON.parse(output.trim()).result;
    const text = result.content[0].text;
    if (result.isError) throw new Error(`${name}: ${text}`);
    return JSON.parse(text);
  };
}

async function seed(tool, media) {
  const created = await tool('create_project', { title: '浏览器验收项目', premise: '值班员点灯，访客敲门。' });
  const id = created.id;
  const shot = (shotId, title, extra = {}) => ({
    id: shotId,
    scene_id: 'A',
    title,
    action: `${title}的动作`,
    camera: '固定中景',
    duration_frames: 48,
    ...extra,
  });
  let project = await tool('apply_changes', {
    project_id: id,
    expected_revision: 0,
    changes: [
      {
        type: 'set_draft',
        draft: {
          outline: '停电以后点一盏灯。',
          characters: [{ id: 'keeper', name: '值班员' }],
          locations: [{ id: 'station', name: '值班室' }],
          scenes: [{ id: 'A', title: '停电', location_id: 'station' }],
          shots: [
            shot('S01', '点灯', { character_ids: ['keeper'] }),
            shot('S02', '举灯'),
            shot('S03', '开门', { transition_in: { kind: 'dissolve' } }),
          ],
        },
      },
      {
        type: 'upsert',
        collection: 'batches',
        item: {
          id: 'M01',
          segments: [
            { shot_id: 'S01', from_frame: 0, to_frame: 60 },
            { shot_id: 'S02', from_frame: 60, to_frame: 120, note: '接住举灯动作' },
          ],
        },
      },
      { type: 'upsert', collection: 'batches', item: { id: 'M02', after: 'M01', segments: [{ shot_id: 'S03' }] } },
      { type: 'upsert', collection: 'tracks', item: { id: 'env', title: '环境参考', show_in_shot_detail: true } },
    ],
  });
  project = (
    await tool('import_media', {
      project_id: id,
      expected_revision: project.revision,
      kind: 'image',
      file_path: media.image,
      attach: {
        type: 'track_entry',
        track_id: 'env',
        entry: { id: 'window', shot_id: 'S01', end_shot_id: 'S02', label: '窗边' },
      },
    })
  ).project;
  for (const file of [media.first, media.second]) {
    project = (
      await tool('import_media', {
        project_id: id,
        expected_revision: project.revision,
        kind: 'video',
        file_path: file,
        attach: { type: 'take', batch_id: 'M01' },
      })
    ).project;
  }
  return project;
}

async function verifyFileEntry(page) {
  await page.send('Page.navigate', { url: new URL('../web/index.html', import.meta.url).href });
  const href = await page.until(
    `location.protocol === 'file:' && document.querySelector('#file-entry')?.getClientRects().length
    && document.querySelector('#file-entry a').href`,
    '从文件打开时显示启动提示',
  );
  assert.equal(href, 'http://127.0.0.1:7356/');
}

async function verifyOverview(page, base) {
  await page.send('Page.navigate', { url: base });
  await page.until(
    `document.querySelectorAll('.overview-clip').length === 3 && !document.querySelector('#work-status').textContent`,
    '总览显示三个镜头',
  );
  const rows = await page.evaluate(
    `[...document.querySelectorAll('.overview-row .overview-label')].map((label) => label.textContent.trim())`,
  );
  assert.deepEqual(rows, ['时间', '分镜', '角色', '环境参考']);
  const chips = await page.evaluate(
    `[...document.querySelectorAll('.overview-batch-bar .shot-batch-pill')].map((chip) => chip.textContent.replace(/\\s+/g, ' ').trim())`,
  );
  assert.match(chips[0], /^M01 2镜 v02$/);
  assert.match(chips[1], /M02 1镜/);

  await page.click('.overview-clip[data-id="S02"]');
  const detail = await page.until(
    `document.querySelector('#overview-shot-title')?.textContent === '举灯'
    && document.querySelector('.overview-detail .shot-batch-pill').textContent.trim()`,
    '选中 S02',
  );
  assert.equal(detail, 'M01 · 第 2/2 段');
  await page.until(
    `(() => {
    const video = document.querySelector('.overview-detail video');
    return video.dataset.startFrame === '60' && Math.abs(video.currentTime - 2.001) < 0.002;
  })()`,
    'S02 预览从原片第 60 帧开始',
  );
  assert.equal(
    await page.evaluate(`document.querySelector('.overview-detail .hooked-card-title').textContent`),
    '窗边',
  );

  await page.click('.overview-custom[data-track-id="env"] .overview-custom-marker');
  await page.until(
    `document.querySelector('.timeline-panel .hooked-card-title')?.textContent === '窗边'`,
    '打开环境参考条目',
  );
  await page.click('.timeline-panel [data-action="preview"]');
  await page.until(
    `document.querySelector('#reference-preview').open && document.querySelector('#reference-preview-image').naturalWidth === 160`,
    '打开原图预览',
  );
  await page.click('#reference-preview-close');

  await page.click('.overview-batch-bar [data-id="M02"]');
  const waiting = await page.until(
    `document.querySelector('.timeline-panel')?.textContent.includes('等待上游通过审查')`,
    'M02 等待上游',
  );
  assert(waiting);

  const position = await page.evaluate(`(() => {
    const ruler = document.querySelector('[data-timeline-ruler]');
    const box = ruler.getBoundingClientRect();
    ruler.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: box.left + box.width * 0.9 }));
    return document.querySelector('[data-overview-position]').value;
  })()`);
  assert.match(position, /S03$/);
  await page.until(`document.querySelector('#overview-shot-title')?.textContent === '开门'`, '按时间定位选中 S03');
  await page.click('[data-action="zoom-in"]');
  assert.equal(await page.evaluate(`document.querySelector('#overview-zoom-value').value`), '125%');
}

async function verifyReview(page, project, tool) {
  await page.click('.overview-batch-bar [data-id="M01"]');
  await page.click('.timeline-panel [data-action="review-batch"]:not([data-take])');
  await page.until(
    `document.querySelector('#review-batch-title')?.textContent === 'M01' && document.querySelector('#review-video')`,
    '打开 M01 审查',
  );
  const [first, second] = project.batches.find((batch) => batch.id === 'M01').takes;
  assert.equal(
    await page.evaluate(`document.querySelector('#review-video').dataset.takeId`),
    second.id,
    '默认显示最新版本',
  );

  await page.click(`[data-action="take"][data-id="${first.id}"]`);
  await page.until(
    `document.querySelector('#review-video').dataset.takeId === ${JSON.stringify(first.id)} && document.querySelector('#review-video').readyState >= 1`,
    '切换到 v01',
  );
  await page.until(
    `document.querySelector('.review-pin-panel .pin-segment[data-shot="S02"]')`,
    '显示推针分段条中的 S02',
  );
  await page.click('.shot-item[data-action="review-shot"][data-id="S02"]');
  await page.until(
    `document.querySelector('#review-video').dataset.takeId === ${JSON.stringify(first.id)} && Math.abs(document.querySelector('#review-video').currentTime - 2) < 0.01 && document.querySelector('#review-shot').value.includes('S02')`,
    '跳到 S02 段',
  );

  await page.evaluate(`document.querySelector('#review-video').focus()`);
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'ArrowRight',
    code: 'ArrowRight',
    windowsVirtualKeyCode: 39,
  });
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'ArrowRight',
    code: 'ArrowRight',
    windowsVirtualKeyCode: 39,
  });
  await page.until(
    `/^第 62 \\/ 120 帧/.test(document.querySelector('[data-review-frame-status]').textContent)`,
    '逐帧前进到第 62 帧',
  );

  // Agent edits while a note is being written do not wipe the note.
  await page.evaluate(`(() => {
    const text = document.querySelector('form[data-form="comment"] textarea');
    text.value = '灯光再暖一点';
    text.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const latest = await tool('get_project', { project_id: project.id });
  await tool('apply_changes', {
    project_id: project.id,
    expected_revision: latest.revision,
    changes: [{ type: 'upsert', collection: 'shots', item: { id: 'S03', title: '推门' } }],
  });
  await page.until(`document.querySelector('[data-action="reload"]')`, '写意见时提示有新修订');
  assert.equal(
    await page.evaluate(`document.querySelector('form[data-form="comment"] textarea').value`),
    '灯光再暖一点',
  );

  await page.evaluate(`document.querySelector('form[data-form="comment"]').requestSubmit()`);
  await page.until(
    `document.querySelector('.notes .note p')?.textContent === '灯光再暖一点' && !document.querySelector('#work-status').textContent`,
    '意见已保存',
  );
  await page.click('[data-action="take-status"][data-status="approved"]');
  await page.until(
    `!document.querySelector('[data-action="select-take"]').disabled && !document.querySelector('#work-status').textContent`,
    'v01 已通过',
  );
  await page.click('[data-action="select-take"]');
  await page.until(`document.querySelector('[data-action="select-take"]').textContent === '已选用'`, '选用 v01');

  const saved = await tool('get_project', { project_id: project.id });
  const batch = saved.batches.find((item) => item.id === 'M01');
  assert.equal(batch.selected_take_id, first.id);
  const comment = batch.takes[0].comments[0];
  assert.equal(comment.text, '灯光再暖一点');
  assert(comment.at_ms >= 2033 && comment.at_ms < 2067, `意见记在第 61 帧：${comment.at_ms}`);
  assert.equal(saved.draft.shots[2].title, '推门', '审查提交不会覆盖 Agent 的修改');
  assert(saved.ready_batch_ids.includes('M02'));
  return saved;
}

async function verifyLiveRefresh(page, project, tool) {
  await page.click('[data-action="tab"][data-view="overview"]');
  await tool('apply_changes', {
    project_id: project.id,
    expected_revision: project.revision,
    changes: [{ type: 'upsert', collection: 'shots', item: { id: 'S01', title: '划火柴' } }],
  });
  await page.until(
    `[...document.querySelectorAll('.overview-clip .clip-title')].some((title) => title.textContent === '划火柴')`,
    '总览自动显示 Agent 的修改',
  );
}

async function verifyExportAndHandoff(project, tool, directory, env) {
  const output = join(directory, 'edit.zip');
  const result = await tool('export_edit_package', { project_id: project.id, output_path: output });
  assert(result.bytes > 0);
  const { stdout: listing } = await exec('unzip', ['-Z1', output], { env, signal });
  assert.deepEqual(listing.trim().split('\n').sort(), ['edit-list.json', 'sources/M01-v01.mp4']);
  const { stdout } = await exec('unzip', ['-p', output, 'edit-list.json'], { env, signal });
  const manifest = JSON.parse(stdout);
  const [s01, s02, s03] = manifest.shots;
  assert.deepEqual(s02.source, { from_frame: 60, to_frame: 120, start_ms: 2000, end_ms: 4000 });
  assert.equal(s01.file, 'sources/M01-v01.mp4');
  assert.equal(s03.file, null);
  assert.equal(
    Buffer.compare(
      await readFile(join(directory, 'M01-v01.mp4')),
      await exec('unzip', ['-p', output, 'sources/M01-v01.mp4'], {
        env,
        signal,
        encoding: 'buffer',
        maxBuffer: 16 * 1024 * 1024,
      }).then(({ stdout: bytes }) => bytes),
    ),
    0,
  );

  const latest = await tool('get_project', { project_id: project.id });
  const handed = await tool('extract_batch_head', {
    project_id: project.id,
    expected_revision: latest.revision,
    batch_id: 'M02',
  });
  const head = handed.project.batches.find((batch) => batch.id === 'M02').head_asset_id;
  assert.equal(head, handed.asset.id);
  assert.equal(handed.asset.name, 'M01-tail-119.png');
}

async function run() {
  const directory = await mkdtemp(join(tmpdir(), 'director_console-e2e-'));
  const env = { ...process.env, TMPDIR: directory };
  const browserEnv = { ...env, XDG_CONFIG_HOME: join(directory, 'config'), XDG_CACHE_HOME: join(directory, 'cache') };
  let server;
  let browser;
  let page;
  let primaryError;
  let cleanupError;
  try {
    const executable = await chromeExecutable();
    const media = await generateMedia(directory, env);
    const dataDir = join(directory, 'projects');
    const tool = mcpClient(dataDir, env);
    const project = await seed(tool, media);
    server = launch(binary, ['--data-dir', dataDir, 'serve', '--port', '0'], env);
    const base = await server.ready(/(http:\/\/127\.0\.0\.1:\d+)/, 'stdout', signal);
    const flags = [
      '--headless',
      '--disable-gpu',
      '--no-first-run',
      '--disable-breakpad',
      '--remote-debugging-port=0',
      `--user-data-dir=${join(directory, 'browser-profile')}`,
    ];
    if (process.getuid?.() === 0) flags.push('--no-sandbox');
    browser = launch(executable, [...flags, 'about:blank'], browserEnv);
    const debugUrl = await browser.ready(
      /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/\S+)/,
      'stderr',
      signal,
    );
    const tabs = await (await fetch(`http://${new URL(debugUrl).host}/json/list`)).json();
    const tab = tabs.find((entry) => entry.type === 'page');
    page = new BrowserPage(tab.webSocketDebuggerUrl, signal);
    await page.connect();
    await verifyFileEntry(page);
    await verifyOverview(page, base);
    const reviewed = await verifyReview(page, project, tool);
    await verifyLiveRefresh(page, reviewed, tool);
    await verifyExternalProjectMount(page, tool, directory);
    await verifyExportAndHandoff(project, tool, directory, env);
    assert.deepEqual(page.exceptions, [], '浏览器运行异常');
  } catch (error) {
    primaryError = error;
  } finally {
    try {
      page?.close();
    } finally {
      const results = await Promise.allSettled([browser?.stop(), server?.stop()]);
      await rm(directory, { recursive: true, force: true, maxRetries: 4 });
      for (const result of results) {
        if (result.status === 'rejected' && !cleanupError) cleanupError = result.reason;
      }
    }
  }
  if (primaryError) throw primaryError;
  if (cleanupError) throw cleanupError;
}

async function verifyExternalProjectMount(page, tool, directory) {
  const extDir = join(directory, 'external-episode');
  const external = await tool('create_project', {
    title: '外置挂载片',
    premise: '验证任意位置打开与移出',
    path: extDir,
  });
  await tool('close_project', { project_id: external.id });

  await page.click('[data-action="open-project-dialog"]');
  await page.until(`document.querySelector('#open-project-dialog').open`, '打开本地项目弹窗');
  const dbPath = join(extDir, 'project.sqlite3');
  await page.evaluate(`(() => {
    const input = document.querySelector('#open-project-path');
    input.value = ${JSON.stringify(dbPath)};
    document.querySelector('form[data-form="open-project"]').requestSubmit();
  })()`);
  await page.until(
    `!document.querySelector('#open-project-dialog').open && document.title.includes('外置挂载片') && document.querySelector('[data-action="close-project"]')`,
    '通过 project.sqlite3 路径打开外置项目',
  );

  await page.click('[data-action="close-project"]');
  await page.until(
    `!document.title.includes('外置挂载片') && !document.querySelector('[data-action="close-project"]')`,
    '移出外置项目列表',
  );
  assert.equal(existsSync(dbPath), true, '移出列表后原 project.sqlite3 文件仍保留在磁盘');
}

for (const [name, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
]) {
  process.on(name, () => {
    process.exitCode = code;
    signals.abort(new Error(`收到 ${name}，正在清理端到端测试`));
  });
}

try {
  await run();
  signal.throwIfAborted();
  console.log(
    'MCP 建项与导入、总览与详情、原图预览、批次审查（逐帧、意见、通过、选用）、写意见时的更新保护、自动刷新、交剪包与首尾帧接力均通过端到端验收。临时数据已清理。',
  );
} catch (error) {
  console.error(signal.aborted ? signal.reason.message : error);
  process.exitCode ||= 1;
}
