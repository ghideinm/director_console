import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BrowserPage, chromeExecutable, launch, retry } from './browser.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const target = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target');
const binary = join(target, 'debug', 'director-console');
const title = '浏览器验收项目';
const note = '请核对这一帧的构图。';
const regionNote = '画框内的道具需要向左调整。';
const frameColors = Array.from({ length: 60 }, (_, index) => [0, 1, 2].map((channel) => 20 + 65 * ((index >> (channel * 2)) & 3)));
const signals = new AbortController();
const signal = signals.signal;

const shotFixture = (id, name) => ({
  id, scene_id: 'A01', title: name, action: '打开资料', camera: '固定机位',
  duration_frames: 36, character_ids: ['C01'], reference_requirements: ['示意画面'],
});
const draft = {
  outline: '操作者在工作台核对两份资料。',
  characters: [{ id: 'C01', name: '操作者', description: '工作台的使用者' }],
  locations: [{ id: 'L01', name: '工作台', description: '资料存放处' }],
  scenes: [{ id: 'A01', title: '核对资料', location_id: 'L01', description: '两次操作' }],
  shots: [shotFixture('S01', '查阅资料'), shotFixture('S02', '收起资料')],
};

async function runFakeCodex(directory) {
  const assert = require('node:assert/strict');
  const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
  const { dirname, join } = require('node:path');
  const { setTimeout } = require('node:timers/promises');
  const args = process.argv.slice(2);
  const option = (name) => {
    const index = args.indexOf(name);
    assert(index >= 0 && args[index + 1], `缺少 Codex 参数 ${name}`);
    return args[index + 1];
  };
  assert.equal(args[0], 'exec');
  assert.equal(args.at(-1), '-');
  const output = option('--output-last-message');
  const schemaPath = option('--output-schema');
  assert.equal(dirname(schemaPath), process.cwd());
  assert.equal(dirname(output), process.cwd());
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
  const prompt = readFileSync(0, 'utf8');
  const log = join(directory, 'calls.jsonl');
  const first = readFileSync(log, 'utf8') === '';
  appendFileSync(log, `${JSON.stringify({ prompt, required: schema.required })}\n`);
  if (first) {
    writeFileSync(output, '{"outline":');
    return;
  }
  const parent = process.ppid;
  const deadline = Date.now() + 8_000;
  while (!existsSync(join(directory, 'release'))) {
    if (process.ppid !== parent || !existsSync(directory) || Date.now() >= deadline) {
      throw new Error('离线草稿测试未及时释放 Codex 替身');
    }
    await setTimeout(20);
  }
  writeFileSync(output, readFileSync(join(directory, 'draft.json')));
}

async function prepareFakeCodex(directory, env) {
  const fixture = join(directory, 'codex-fixture');
  await mkdir(fixture);
  await writeFile(join(fixture, 'draft.json'), JSON.stringify(draft));
  await writeFile(join(fixture, 'calls.jsonl'), '');
  // The service launches this executable through the same CLI boundary used in production.
  const program = `#!/usr/bin/env node\n(${runFakeCodex.toString()})(${JSON.stringify(fixture)}).catch((error) => {\n  console.error(error);\n  process.exitCode = 1;\n});\n`;
  await writeFile(join(fixture, 'codex'), program, { mode: 0o700 });
  return {
    env: { ...env, PATH: [fixture, env.PATH].filter(Boolean).join(delimiter) },
    calls: async () => (await readFile(join(fixture, 'calls.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    release: () => writeFile(join(fixture, 'release'), ''),
  };
}

async function generateMedia(directory, env) {
  const paths = {
    firstImage: join(directory, 'S01.png'),
    secondImage: join(directory, 'S02.png'),
    audio: join(directory, 'preview.wav'),
    firstVideo: join(directory, 'S01-v01.mp4'),
    secondVideo: join(directory, 'S01-v02.mp4'),
    roundedVideo: join(directory, 'S03-v01.mp4'),
    sharedVideo: join(directory, 'shared-30fps.mp4'),
    frameVideo: join(directory, 'frames-vfr.mp4'),
  };
  const generate = (...args) => exec('ffmpeg', ['-v', 'error', '-nostdin', ...args], {
    env, signal, timeout: 12_000,
  });
  for (const [color, output] of [['blue', paths.firstImage], ['green', paths.secondImage]]) {
    await generate('-f', 'lavfi', '-i', `color=c=${color}:s=160x90`, '-frames:v', '1', '-threads', '1', output);
  }
  await generate('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2.5', paths.audio);
  for (const [color, size, output, frames] of [
    ['blue', '90x160', paths.firstVideo, 36], ['green', '160x90', paths.secondVideo, 36], ['blue', '160x90', paths.roundedVideo, 37],
  ]) {
    await generate('-f', 'lavfi', '-i', `color=c=${color}:s=${size}:r=24`, '-frames:v', String(frames),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '1', '-movflags', '+faststart', output);
  }
  await generate('-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=30:d=2',
    '-f', 'lavfi', '-i', 'color=c=green:s=160x90:r=30:d=2',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-r', '30',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '1', '-movflags', '+faststart', paths.sharedVideo);
  const rawFrames = join(directory, 'frames.rgb');
  const frameBytes = 96 * 54 * 3;
  const video = Buffer.alloc(frameBytes * frameColors.length);
  for (const [index, color] of frameColors.entries()) {
    video.fill(Buffer.from(color), index * frameBytes, (index + 1) * frameBytes);
  }
  await writeFile(rawFrames, video);
  await generate('-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', '96x54', '-framerate', '30', '-i', rawFrames,
    '-vf', 'setpts=N+floor(N/3)', '-fps_mode', 'vfr', '-video_track_timescale', '30000', '-g', '1', '-bf', '0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '1', '-movflags', '+faststart', paths.frameVideo);
  return paths;
}

async function json(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
  if (!response.ok) throw new Error(`${response.status} ${url}: ${await response.text()}`);
  return response.json();
}

function requestDraft(project, revision) {
  return fetch(`${project}/draft`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expected_revision: revision }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
  });
}

async function verifyFileEntry(page) {
  await page.send('Page.navigate', { url: new URL('../web/index.html', import.meta.url).href });
  const entry = await page.until(`(() => {
    const hint = document.querySelector('#file-entry');
    if (location.protocol !== 'file:' || !hint?.getClientRects().length) return false;
    return {
      href: hint.querySelector('a')?.href,
      appVisible: Boolean(document.querySelector('.app-header')?.getClientRects().length),
    };
  })()`, '从文件打开时显示启动提示');
  assert.deepEqual(entry, { href: 'http://127.0.0.1:7356/', appVisible: false });
}

async function createProject(page, base, selector, name) {
  await page.click(selector);
  await page.evaluate(`(() => {
    const form = document.querySelector('#create-project');
    form.elements.title.value = ${JSON.stringify(name)};
    form.elements.premise.value = '操作者核对资料。';
    form.requestSubmit();
  })()`);
  const id = await page.until(`!document.querySelector('#work-status').textContent
    && document.querySelector('#project-picker select')?.selectedOptions[0]?.textContent === ${JSON.stringify(name)}
    && localStorage.getItem('director-console.project')`, '打开新项目');
  return `${base}/api/projects/${id}`;
}

async function prepareProject(page, base, dataDir, codex) {
  for (const path of ['/', '/modules/references.js']) {
    const response = await fetch(new URL(path, base), {
      method: 'HEAD', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('cache-control'), 'no-store', path);
  }
  await page.send('Page.navigate', { url: base });
  await page.until(`document.querySelector('.empty-state') && !document.querySelector('#work-status').textContent`, '空项目页');
  assert.equal(await page.evaluate(`Boolean(document.querySelector('#file-entry')?.getClientRects().length)`), false);
  assert.deepEqual(await json(`${base}/api/projects`), []);
  const draftTitle = '浏览器验收项目暂定名';
  const url = await createProject(page, base, '.empty-state [data-action="new-project"]', draftTitle);
  const created = await json(url);
  assert.equal(created.title, draftTitle);
  assert.deepEqual(created.draft.shots, []);
  assert.deepEqual(created.custom_tracks, []);
  const generate = '[data-action="generate-draft"]';
  const failure = '[data-draft-error]:not([hidden])';
  const premise = '操作者打开工作台上两张封好的资料卡，核对后按原样收好。';
  await page.evaluate(`(() => {
    const input = document.querySelector('form[data-form="project"] [name="premise"]');
    window.e2eDraftPremise = input;
    input.value = ${JSON.stringify(premise)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const renamed = await json(`${url}/changes`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expected_revision: created.revision, change: { type: 'update_project', title, premise: created.premise } }),
  });
  await page.click(generate);
  const conflictRetry = '.edit-conflict:not([hidden]) [data-action="edit-conflict-retry"]:not(:disabled)';
  await page.until(`document.querySelector(${JSON.stringify(conflictRetry)})`, '草稿生成遇到并发改名时允许保留输入后重试');
  assert.deepEqual(await page.evaluate(`(() => {
    const input = document.querySelector('form[data-form="project"] [name="premise"]');
    return { sameInput: input === window.e2eDraftPremise, value: input.value };
  })()`), { sameInput: true, value: premise });
  assert.deepEqual(await codex.calls(), [], '处理梗概修订冲突前没有调用 Codex');
  assert.deepEqual(await json(url), renamed);
  await page.click(conflictRetry);
  const message = await page.until(`!document.querySelector('#work-status').textContent
    && document.querySelector(${JSON.stringify(failure)})?.textContent.trim()`, '损坏草稿返回持续可见的错误');
  assert.match(message, /草稿格式无效/);
  const failed = await json(url);
  assert.deepEqual(failed, { ...renamed, revision: renamed.revision + 1, premise });
  assert.equal(await page.evaluate(`document.querySelector('form[data-form="project"] [name="title"]').value`), title);
  assert.equal(await page.evaluate(`document.querySelector('form[data-form="project"] [name="premise"]').value`), premise);
  const attempts = await codex.calls();
  assert.equal(attempts.length, 1);
  assert(attempts[0].prompt.trimEnd().endsWith(premise), 'Codex 从标准输入读取最新剧情');
  assert.deepEqual(attempts[0].required, ['outline', 'characters', 'locations', 'scenes', 'shots']);

  await page.click('main [data-action="tab"][data-tab="overview"]');
  await page.until(`document.querySelector('.overview-planning')`, '生成失败后仍可进入总览手动搭建');
  await page.click('[data-action="tab"][data-tab="draft"]');
  assert.match(await page.evaluate(`document.querySelector(${JSON.stringify(failure)})?.textContent ?? ''`), /草稿格式无效/);

  try {
    await page.click(generate);
    await retry(async () => (await codex.calls()).length >= 2, '离线 Codex 进入第二次生成', signal);
    assert.match(await page.evaluate(`document.querySelector('#work-status').textContent`), /正在生成草稿/);
    assert.equal(await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(failure)}))`), false);
    const pending = await requestDraft(url, failed.revision);
    assert.equal(pending.status, 423);
    assert.match((await pending.json()).error, /正在生成草稿/);
    await assert.rejects(exec(binary, ['--data-dir', dataDir, 'draft', created.id, '--revision', String(failed.revision)], {
      env: codex.env, signal, timeout: 2_000,
    }), { stderr: /正在生成草稿/ });
    assert.equal((await codex.calls()).length, 2, '同一项目在生成中只调用一次 Codex');
    assert.deepEqual(await json(url), failed, '正在生成时仍能读取原项目');
  } finally {
    await codex.release();
  }
  const generated = await retry(async () => {
    const item = await json(url);
    return item.revision === failed.revision + 1 && item;
  }, '重试成功并真正保存草稿', signal);
  assert.deepEqual(generated.draft, { ...draft, shots: draft.shots.map((shot) => ({
    ...shot, reference_asset_ids: [], takes: [], selected_take_id: null,
  })) });
  assert.equal(generated.premise, premise);
  assert((await codex.calls())[1].prompt.trimEnd().endsWith(premise));
  await page.until(`!document.querySelector('#work-status').textContent
    && !document.querySelector(${JSON.stringify(failure)}) && !document.querySelector(${JSON.stringify(generate)})`, '成功后清除错误并显示已生成草稿');
  await page.send('Page.reload');
  await page.until(`document.querySelectorAll('.overview-clip').length === 2`, '总览显示两镜');
  const summary = await page.evaluate(`document.querySelector('.overview-summary').textContent`);
  assert.match(summary, /2 镜/);
  assert.match(summary, /00:03/);
  assert.match(await page.evaluate(`document.querySelector('.overview-cast .overview-label').textContent`), /操作者/);
  assert.deepEqual(await json(url), generated);
  return url;
}

async function overviewZoom(page, anchor = 0.5) {
  return page.evaluate(`(() => {
    const viewport = document.querySelector('.overview-viewport');
    const track = viewport.querySelector('.overview-track').getBoundingClientRect();
    const labelWidth = viewport.querySelector('.overview-label').getBoundingClientRect().width;
    const point = viewport.getBoundingClientRect().left + viewport.clientLeft + labelWidth
      + (viewport.clientWidth - labelWidth) * ${anchor};
    return {
      level: document.querySelector('#overview-zoom-range').valueAsNumber,
      label: document.querySelector('#overview-zoom-value').textContent.trim(),
      overflow: viewport.scrollWidth - viewport.clientWidth,
      scroll: viewport.scrollLeft,
      anchor: (point - track.left) / track.width,
      point,
    };
  })()`);
}

async function browserConfirmation(page, action, accept = true) {
  let listen;
  const prompt = new Promise((resolve) => {
    listen = ({ data }) => {
      const { method } = JSON.parse(data);
      if (method === 'Page.javascriptDialogOpening') resolve(true);
    };
  });
  page.socket.addEventListener('message', listen);
  try {
    const clicked = typeof action === 'function' ? action() : page.click(action);
    const prompted = await Promise.race([prompt, clicked.then(() => false)]);
    if (prompted) await page.send('Page.handleJavaScriptDialog', { accept });
    await clicked;
    return prompted;
  } finally {
    page.socket.removeEventListener('message', listen);
  }
}

async function closeTimeline(page, discard = false) {
  const selector = '.timeline-panel [data-action="timeline-close"]';
  if (discard) await browserConfirmation(page, selector);
  else await page.click(selector);
  await page.until(`!document.querySelector('.timeline-panel')`, '关闭时间轴详情');
}

async function verifyOverviewZoom(page) {
  const initial = await overviewZoom(page);
  assert.equal(initial.level, 0);
  assert.equal(initial.label, '100%');
  assert(initial.overflow <= 1, '全览的时间轴应能完整显示');

  await page.click('[data-action="overview-zoom-in"]');
  const firstStep = await overviewZoom(page);
  assert.equal(firstStep.level, 1);
  assert.equal(firstStep.label, '125%');
  assert(firstStep.overflow > initial.overflow, '放大应扩展时间轴');
  await page.click('[data-action="overview-zoom-out"]');
  assert.equal((await overviewZoom(page)).level, 0);

  await page.evaluate(`(() => {
    const slider = document.querySelector('#overview-zoom-range');
    slider.valueAsNumber = 5;
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    const viewport = document.querySelector('.overview-viewport');
    viewport.scrollLeft = (viewport.scrollWidth - viewport.clientWidth) * 0.6;
  })()`);
  const center = await overviewZoom(page);
  assert.equal(center.label, '320%');
  assert(center.scroll > 0 && center.scroll < center.overflow, '从时间轴中段检查缩放锚点');
  await page.click('[data-action="overview-zoom-in"]');
  const zoomed = await overviewZoom(page);
  assert.equal(zoomed.label, '400%');
  assert(Math.abs(zoomed.anchor - center.anchor) < 0.005, '放大后应保留可视时间中心');
  await page.click('[data-action="overview-zoom-out"]');
  const restored = await overviewZoom(page);
  assert.equal(restored.label, '320%');
  assert(Math.abs(restored.anchor - center.anchor) < 0.005, '缩小后应保留可视时间中心');

  const pointer = await overviewZoom(page, 0.35);
  await page.evaluate(`document.querySelector('.overview-viewport').dispatchEvent(new WheelEvent('wheel', {
    deltaY: -100, ctrlKey: true, clientX: ${pointer.point}, bubbles: true, cancelable: true,
  }))`);
  const wheeled = await overviewZoom(page, 0.35);
  assert.equal(wheeled.label, '400%');
  assert(Math.abs(wheeled.anchor - pointer.anchor) < 0.005, '滚轮缩放应保留指针对应时间');

  await page.evaluate(`(() => {
    document.querySelector('.overview-viewport').scrollLeft = 0;
    const select = document.querySelector('#overview-shot-jump');
    select.value = 'S02';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await page.until(`document.querySelector('.overview-clip[data-id="S02"][aria-current="true"]')
    && document.querySelector('.overview-viewport').scrollLeft > 0`, '缩放后定位第二镜');
  assert.equal((await overviewZoom(page)).label, '400%');

  await page.click('[data-action="overview-zoom-fit"]');
  const fitted = await overviewZoom(page);
  assert.equal(fitted.label, '100%');
  assert.equal(fitted.scroll, 0);
  assert(fitted.overflow <= 1, '恢复全览后应完整显示时间轴');
  await page.click('.overview-clip[data-id="S01"]');
  await closeTimeline(page);
}

async function openGalleryReference(page, scope, index) {
  const selector = `${scope} .reference-gallery .reference-thumb[data-action="preview-reference"]`;
  const query = `document.querySelectorAll(${JSON.stringify(selector)})`;
  await page.until(`${query}.length === 2 && Array.from(${query}).every((thumb) => thumb.querySelector('img'))`, '当前镜头显示两个参考图缩略图');
  await page.evaluate(`${query}[${index}].click()`);
}

async function dialogReference(page, position) {
  return page.until(`(() => {
    const dialog = document.querySelector('#reference-preview[open]');
    const img = dialog?.querySelector('#reference-preview-image');
    return img?.complete && img.naturalWidth === 160
      && dialog.querySelector('#reference-preview-position').textContent.trim() === ${JSON.stringify(position)}
      && img.currentSrc;
  })()`, `原图已在当前页面解码，位置 ${position}`);
}

async function closeReference(page) {
  const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 };
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  await page.until(`!document.querySelector('#reference-preview[open]')`, 'Escape 关闭参考图预览');
}

async function verifyPreview(page, media) {
  await page.click('[data-action="tab"][data-tab="preview"]');
  await page.until(`document.querySelector('#preview-shot')?.textContent === 'S01'`, '预演首镜');
  await page.upload('image', media.firstImage);
  const firstImage = await page.until(`document.querySelector('#preview-image')?.naturalWidth === 160 && document.querySelector('#preview-image').src`, '解码首镜参考图');
  await page.upload('image', media.secondImage);
  await openGalleryReference(page, '#inspector', 0);
  assert.equal(await dialogReference(page, '1 / 2'), firstImage);
  await page.click('[data-action="reference-preview-next"]');
  const alternateReference = await dialogReference(page, '2 / 2');
  assert.notEqual(alternateReference, firstImage);
  await page.click('[data-action="reference-preview-prev"]');
  assert.equal(await dialogReference(page, '1 / 2'), firstImage);
  await closeReference(page);

  await page.upload('audio', media.audio);
  await page.until(`document.querySelector('.cue-name')?.textContent === 'preview.wav'`, '导入预演音轨');
  await page.click('.shot-item[data-id="S02"]');
  await page.upload('image', media.secondImage);
  const secondImage = await page.until(`document.querySelector('#preview-image')?.naturalWidth === 160 && document.querySelector('#preview-image').src`, '解码第二镜参考图');
  await page.click('[data-action="tab"][data-tab="overview"]');
  await page.until(`document.querySelectorAll('.overview-reference img').length === 2 && document.querySelector('.overview-audio-clip')?.textContent === 'preview.wav'`, '总览显示参考图和音轨');
  await page.click('.overview-references .overview-reference[data-action="timeline-open"][data-kind="reference"][data-id="S01"]');
  await page.click('.timeline-panel .timeline-image-preview');
  assert.equal(await dialogReference(page, '1 / 2'), firstImage);
  await closeReference(page);
  await openGalleryReference(page, '.timeline-panel', 1);
  assert.equal(await dialogReference(page, '2 / 2'), alternateReference);
  await closeReference(page);
  await closeTimeline(page);
  await page.click('.overview-clip[data-id="S01"]');
  await closeTimeline(page);

  await page.click('[data-action="tab"][data-tab="preview"]');
  await page.evaluate(`(() => {
    window.e2eAudio = [];
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      start.apply(this, args);
      window.e2eAudio.push({ length: this.buffer.duration, played: args[2] });
    };
  })()`);
  await page.click('#preview-play');
  const audio = await page.until(`window.e2eAudio[0]`, 'Web Audio 播放已导入的音频');
  assert.equal(audio.length, 2.5);
  assert.equal(audio.played, 2.5);
  await page.until(`document.querySelector('#preview-shot')?.textContent === 'S02' && document.querySelector('#preview-image')?.src === ${JSON.stringify(secondImage)}`, '预演切到第二镜');
  await page.click('[data-action="tab"][data-tab="review"]');
  await page.click('.shot-item[data-id="S01"]');
  return alternateReference;
}

async function verifyPrimaryReference(page, project, alternateReference) {
  const before = await json(project);
  const shot = before.draft.shots.find((item) => item.id === 'S01');
  const [firstId, alternateId] = shot.reference_asset_ids;
  const firstReference = `${project}/media/${firstId}`;
  assert.equal(alternateReference, `${project}/media/${alternateId}`);
  const tab = (name) => `[data-action="tab"][data-tab="${name}"]`;
  const choosePrimary = (scope, id) => page.click(`${scope} [data-action="set-primary-reference"][data-id="${id}"]`);
  const card = (scope) => `${scope} .reference-gallery .reference-card`;
  const checkGallery = async (scope, orderedIds) => {
    const cards = await page.evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(card(scope))}), (card) => {
      const badge = card.querySelector('[data-reference-primary]');
      return { id: card.querySelector('.reference-thumb').dataset.asset,
        primary: badge ? { id: badge.dataset.referencePrimary, text: badge.textContent.trim() } : null };
    })`);
    assert.deepEqual(cards, orderedIds.map((id, index) => ({ id, primary: index === 0 ? { id, text: '主图' } : null })));
  };
  const overviewImage = '.overview-references .overview-reference[data-id="S01"] img';
  const waitImage = (selector, url, description) => page.until(`(() => {
    const image = document.querySelector(${JSON.stringify(selector)});
    return image?.src === ${JSON.stringify(url)} && image.naturalWidth === 160;
  })()`, description);
  const waitPoster = (selector, url, description) => page.until(`document.querySelector(${JSON.stringify(selector)})?.poster === ${JSON.stringify(url)}`, description);

  await page.click(tab('overview'));
  await page.click('.overview-references .overview-reference[data-id="S01"]');
  assert(await page.evaluate(`(() => {
    const panel = document.querySelector('.timeline-panel');
    return panel.querySelector('.timeline-image-preview').getBoundingClientRect().bottom
      <= panel.querySelector('.references-panel').getBoundingClientRect().top;
  })()`), '大图预览与下方图库各有独立布局空间');
  await checkGallery('.timeline-panel', [firstId, alternateId]);
  await choosePrimary('.timeline-panel', alternateId);
  await waitImage(overviewImage, alternateReference, '总览缩略图跟随新主图');
  await waitImage('.timeline-panel .timeline-image-preview img', alternateReference, '参考图详情定位到新主图');
  await checkGallery('.timeline-panel', [alternateId, firstId]);
  await checkGallery('.overview-detail', [alternateId, firstId]);
  await openGalleryReference(page, '.timeline-panel', 0);
  assert.equal(await dialogReference(page, '1 / 2'), alternateReference);
  await closeReference(page);
  const updated = await json(project);
  assert.deepEqual(updated.draft.shots, before.draft.shots.map((item) => item.id === shot.id
    ? { ...item, reference_asset_ids: [alternateId, firstId] } : item));
  assert.deepEqual(updated.assets, before.assets);
  await waitPoster('.overview-detail #review-video', alternateReference, '总览播放器封面跟随新主图');
  await closeTimeline(page);

  await page.click(tab('preview'));
  await waitImage('#preview-image', alternateReference, '有声预演显示新主图');
  await page.send('Page.reload');
  await waitImage(overviewImage, alternateReference, '重开后仍显示新主图');
  await checkGallery('.overview-detail', [alternateId, firstId]);
  await page.click('.overview-review-button[data-id="S01"]');
  await waitPoster('#timeline-review-video', alternateReference, '时间轴审查播放器封面跟随新主图');
  await page.click('.timeline-panel [data-action="timeline-full-review"]');
  await waitPoster('#review-video', alternateReference, '完整审查播放器封面跟随新主图');
  await choosePrimary('#inspector', firstId);
  await waitPoster('#review-video', firstReference, '从审查页恢复原主图');
  await checkGallery('#inspector', [firstId, alternateId]);
  assert.deepEqual((await json(project)).draft.shots, before.draft.shots);
}

async function verifyPreferredTake(page, project) {
  const before = await json(project);
  const shot = before.draft.shots.find((item) => item.id === 'S01');
  const [selected, latest] = shot.takes;
  assert.equal(shot.selected_take_id, selected.id);
  assert.equal(latest.status, 'pending');
  const checkVideo = (selector, take) => page.until(`(() => {
    const video = document.querySelector(${JSON.stringify(selector)});
    return video?.dataset.asset === ${JSON.stringify(take.asset_id)} && video.readyState >= 2;
  })()`, `播放器加载 v0${take.version}`);
  const play = async (selector) => {
    const video = `document.querySelector(${JSON.stringify(selector)})`;
    await page.evaluate(`${video}.play()`);
    await page.until(`${video}.currentTime > 0.1`, '播放器时间前进');
    await page.evaluate(`${video}.pause()`);
  };
  const track = '.overview-review-button[data-id="S01"]';
  const quick = '.overview-detail #review-video';
  const panelVideo = '#timeline-review-video';

  await page.click('[data-action="tab"][data-tab="overview"]');
  await closeTimeline(page);
  for (const selector of [track, '.overview-detail-heading']) {
    const text = await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent`);
    assert.match(text, /v01/);
    assert.match(text, /选用/);
    assert.match(text, /最新\s*v02/);
  }
  await checkVideo(quick, selected);
  await play(quick);
  await page.click(track);
  await checkVideo(panelVideo, selected);
  await closeTimeline(page);
  await page.click('.overview-detail [data-action="overview-review"]');
  await checkVideo(panelVideo, selected);
  await page.click('.timeline-panel [data-action="timeline-full-review"]');
  await checkVideo('#review-video', selected);

  const row = (take) => `.take-button[data-id="${take.id}"]`;
  assert.match(await page.evaluate(`document.querySelector(${JSON.stringify(row(selected))}).textContent`), /选用/);
  const latestText = await page.evaluate(`document.querySelector(${JSON.stringify(row(latest))}).textContent`);
  assert.match(latestText, /待审\s*·\s*最新/);
  assert.doesNotMatch(latestText, /选用/);
  await page.click(row(latest));
  await checkVideo('#review-video', latest);
  await play('#review-video');
  assert.deepEqual(await json(project), before, '显式查看最新版保留原来的交剪选用');
}

const reviewRegionGeometry = `(() => {
  const video = document.querySelector('.main-panel #review-video');
  if (!video?.videoWidth || !video.videoHeight) return null;
  const rect = (element) => {
    if (!element?.getClientRects().length || getComputedStyle(element).visibility !== 'visible') return null;
    const { left, top, width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 ? { left, top, width, height } : null;
  };
  const area = rect(video);
  if (!area) return null;
  const scale = Math.min(area.width / video.videoWidth, area.height / video.videoHeight);
  const width = video.videoWidth * scale;
  const height = video.videoHeight * scale;
  const content = { left: area.left + (area.width - width) / 2, top: area.top + (area.height - height) / 2, width, height };
  const stage = video.closest('.stage');
  return { area, content, surface: rect(stage?.querySelector('[data-review-surface]')), box: rect(stage?.querySelector('[data-review-box]')) };
})()`;

async function assertReviewRegion(page, region) {
  const { content, box } = await page.until(`(() => {
    const geometry = ${reviewRegionGeometry};
    if (!geometry?.box || !geometry.surface) return false;
    return Object.keys(geometry.content).every((key) => Math.abs(geometry.surface[key] - geometry.content[key]) < 2) && geometry;
  })()`, '视频上显示保存的矩形');
  const projected = {
    left: content.left + content.width * region.left / 10_000,
    top: content.top + content.height * region.top / 10_000,
    width: content.width * (region.right - region.left) / 10_000,
    height: content.height * (region.bottom - region.top) / 10_000,
  };
  for (const [key, value] of Object.entries(projected)) {
    assert(Math.abs(box[key] - value) < 2, `矩形 ${key} 为 ${box[key]}，预期 ${value}`);
  }
  return content;
}

async function drawReviewRegion(page) {
  await page.click('[data-action="draw-review-region"]');
  await page.until(`document.querySelector('.main-panel [data-review-surface][data-drawing]')`, '画框表面接收指针');
  await page.evaluate(`document.querySelector('.main-panel #review-video').scrollIntoView({ block: 'center' })`);
  const { area, content, surface } = await page.until(`(() => {
    const geometry = ${reviewRegionGeometry};
    return geometry?.surface && geometry;
  })()`, '测出实际画面范围');
  assert(area.width - content.width > 20, '竖屏素材在横屏舞台两侧留有空白');
  for (const [key, value] of Object.entries(content)) {
    assert(Math.abs(surface[key] - value) < 2, `指针表面 ${key} 与解码画面吻合`);
  }
  const point = (x, y) => ({ x: Math.round(surface.left + surface.width * x), y: Math.round(surface.top + surface.height * y) });
  const start = point(0.76, 0.70);
  const end = point(0.20, 0.24);
  const barX = Math.round((area.left + content.left) / 2);
  const hit = (x, y) => page.evaluate(`Boolean(document.elementFromPoint(${x}, ${y})?.closest('[data-review-surface]'))`);
  assert.equal(await hit(barX, end.y), false, '左右留白不会变成可圈选画面');
  assert.equal(await hit(start.x, start.y), true, '鼠标会命中实际画面内的圈选层');
  await page.send('Input.dispatchMouseEvent', { ...start, type: 'mouseMoved' });
  await page.send('Input.dispatchMouseEvent', { ...start, type: 'mousePressed', button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { ...end, type: 'mouseMoved', buttons: 1 });
  await page.send('Input.dispatchMouseEvent', { ...end, type: 'mouseReleased', button: 'left', clickCount: 1 });
  return {
    left: Math.round((end.x - surface.left) / surface.width * 10_000),
    top: Math.round((end.y - surface.top) / surface.height * 10_000),
    right: Math.round((start.x - surface.left) / surface.width * 10_000),
    bottom: Math.round((start.y - surface.top) / surface.height * 10_000),
  };
}

async function verifyRegionComment(page, project) {
  const video = `document.querySelector('#review-video')`;
  const textarea = `document.querySelector('form[data-form="comment"] textarea')`;
  await page.evaluate(`${video}.currentTime = 0.875`);
  await page.until(`!${video}.seeking && document.querySelector('#review-clock')?.value === '00:00.875'`, '定位矩形批注画面');
  await page.evaluate(`(() => {
    const input = ${textarea};
    input.value = ${JSON.stringify(regionNote)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const first = await drawReviewRegion(page);
  await assertReviewRegion(page, first);
  assert.equal(await page.evaluate(`document.activeElement === ${textarea}`), true, '画框后直接在旁边的意见框输入');
  await page.click('[data-action="clear-review-region"]');
  await page.until(`!(${reviewRegionGeometry})?.box`, '清除未保存的矩形');
  assert.equal(await page.evaluate(`${textarea}.value`), regionNote);
  assert.equal(await page.evaluate(`${video}.currentTime`), 0.875);

  const expected = await drawReviewRegion(page);
  await assertReviewRegion(page, expected);
  await page.click('form[data-form="comment"] button[type="submit"]');
  const savedComment = '.note-time[data-ms="875"]';
  await page.until(`document.querySelector(${JSON.stringify(savedComment)})`, '保存带画框的审查意见');
  const { draft } = await json(project);
  const comments = draft.shots.find(({ id }) => id === 'S01').takes.find(({ version }) => version === 1).comments;
  const plain = comments.find(({ at_ms }) => at_ms === 625);
  const visual = comments.find(({ at_ms }) => at_ms === 875);
  assert.equal(plain.text, note);
  assert.equal(plain.region ?? null, null);
  assert.equal(visual.text, regionNote);
  for (const [key, value] of Object.entries(expected)) {
    assert(Number.isInteger(visual.region[key]) && Math.abs(visual.region[key] - value) <= 10, `保存画框坐标 ${key} 使用万分比`);
  }
  await assertReviewRegion(page, visual.region);
  await page.evaluate(`${video}.currentTime = 0.25`);
  await page.until(`!${video}.seeking && ${video}.currentTime === 0.25`, '跳离画框批注时间');
  assert.equal(await page.evaluate(`Boolean((${reviewRegionGeometry})?.box)`), false, '离开批注时间后不覆盖别的画面');
  await page.click(savedComment);
  await page.until(`!${video}.seeking && ${video}.currentTime === 0.875`, '同版本回到矩形批注的时间');
  await assertReviewRegion(page, visual.region);
  return visual.region;
}

async function verifyReview(page, project, media, alternateReference) {
  await openGalleryReference(page, '#inspector', 1);
  assert.equal(await dialogReference(page, '2 / 2'), alternateReference);
  await closeReference(page);
  await page.evaluate(`document.addEventListener('click', function filePicker(event) {
    if (!(event.target instanceof HTMLInputElement) || event.target.type !== 'file') return;
    window.e2eVideoAccept = event.target.accept.split(',').map((value) => value.trim());
    document.removeEventListener('click', filePicker, true);
  }, true)`);
  await page.upload('video', media.firstVideo);
  const formats = await page.evaluate('window.e2eVideoAccept');
  assert(formats.includes('video/mp4') && formats.includes('video/webm'), '视频选择器开放 MP4 和 WebM');
  await page.until(`document.querySelector('#review-video')?.readyState >= 2`, '播放 v01');
  await page.evaluate(`document.querySelector('#review-video').play()`);
  await page.until(`document.querySelector('#review-video')?.currentTime > 0.1`, 'v01 播放时间前进');
  await page.evaluate(`(() => {
    const video = document.querySelector('#review-video');
    video.pause();
    video.currentTime = 0.625;
  })()`);
  await page.until(`document.querySelector('#review-clock')?.value === '00:00.625' && !document.querySelector('#review-video').seeking`, '定位批注时间');
  await page.evaluate(`(() => {
    const form = document.querySelector('form[data-form="comment"]');
    form.elements.text.value = ${JSON.stringify(note)};
    form.requestSubmit();
  })()`);
  await page.until(`document.querySelector('.note p')?.textContent === ${JSON.stringify(note)}`, '保存批注');
  const region = await verifyRegionComment(page, project);
  await page.click('[data-action="take-status"][data-status="approved"]');
  await page.click('[data-action="select-take"]');
  await page.until(`document.querySelector('[data-action="select-take"]:disabled')?.textContent === '已选用'`, '选用通过的 v01');
  await page.upload('video', media.secondVideo);
  await page.until(`document.querySelector('.take-button[aria-current="true"] .take-id')?.textContent === 'v02'`, 'v02 独立版本');
  assert.equal(await page.evaluate(`document.querySelectorAll('.note').length`), 0);
  await page.until(`document.querySelector('#review-video')?.readyState >= 2`, '载入 v02 视频');
  await page.evaluate(`document.querySelector('#review-video').currentTime = 0.875`);
  await page.until(`!document.querySelector('#review-video').seeking && document.querySelector('#review-video').currentTime === 0.875`, 'v02 定位到相同时间');
  assert.equal(await page.evaluate(`Boolean((${reviewRegionGeometry})?.box)`), false, 'v02 不带入 v01 的矩形');
  await verifyPrimaryReference(page, project, alternateReference);
  await verifyPreferredTake(page, project);
  await page.click('[data-action="take-status"][data-status="approved"]');
  await page.click('[data-action="select-take"]');
  await page.until(`document.querySelector('[data-action="select-take"]:disabled')?.textContent === '已选用'`, '选用通过的 v02');
  await page.click('.take-list li:nth-child(1) .take-button');
  await page.click('[data-action="take-status"][data-status="changes_requested"]');
  await page.until(`document.querySelector('[data-status="changes_requested"][aria-pressed="true"]')`, 'v01 标记返工');

  await page.send('Page.reload');
  await page.until(`document.querySelector('.overview-review-button[data-id="S01"]')?.textContent.includes('v02 · 通过')`, '重开后总览保留通过状态');
  await page.click('.overview-review-button[data-id="S01"]');
  await page.click('.timeline-panel [data-action="timeline-full-review"]');
  await page.until(`document.querySelector('.take-button[aria-current="true"]')?.textContent.includes('选用')`, '审查页定位已选版本');
  await page.click('.take-list li:nth-child(1) .take-button');
  assert.match(await page.evaluate(`document.querySelector('.take-button[aria-current="true"]').textContent`), /返工/);
  assert.equal(await page.evaluate(`document.querySelector('.note-time[data-ms="625"]').closest('.note').querySelector('p').textContent`), note);
  assert.equal(await page.evaluate(`document.querySelector('.note-time[data-ms="625"]').textContent`), '00:00.625');
  await page.click('.note-time[data-ms="625"]');
  await page.until(`document.querySelector('#review-video')?.currentTime === 0.625`, '点击批注跳回原时间');
  await page.click('.note-time[data-ms="875"]');
  await page.until(`document.querySelector('#review-video')?.currentTime === 0.875 && !document.querySelector('#review-video').seeking`, '刷新后重新定位矩形批注');
  const original = await assertReviewRegion(page, region);
  const originalWidth = await page.evaluate('innerWidth');
  const width = originalWidth >= 1000 ? 800 : 1180;
  await page.send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 1, mobile: false });
  try {
    await page.until(`innerWidth === ${width}`, '切换窗口宽度');
    const resized = await assertReviewRegion(page, region);
    assert(Math.abs(resized.width - original.width) > 20, '窗口变化后画面尺寸改变，矩形仍跟随画面比例');
  } finally {
    await page.send('Emulation.clearDeviceMetricsOverride');
  }
  await page.until(`innerWidth === ${originalWidth}`, '恢复原窗口宽度');
  await assertReviewRegion(page, region);
}

async function focusReviewVideo(page, selector, byClick = false) {
  const video = `document.querySelector(${JSON.stringify(selector)})`;
  if (byClick) {
    const point = await page.evaluate(`(() => {
      const video = ${video};
      video.scrollIntoView({ block: 'nearest' });
      const { left, top, width, height } = video.getBoundingClientRect();
      return { x: Math.round(left + width / 2), y: Math.round(top + height / 2) };
    })()`);
    const click = { ...point, button: 'left', clickCount: 1 };
    await page.send('Input.dispatchMouseEvent', { ...click, type: 'mousePressed' });
    await page.send('Input.dispatchMouseEvent', { ...click, type: 'mouseReleased' });
  } else await page.evaluate(`${video}.focus()`);
  const focused = await page.evaluate(`document.activeElement === ${video} && ${video}.tabIndex === 0`);
  assert.equal(focused, true, '审查视频能通过键盘获得焦点');
}

async function pressFrameArrow(page, direction) {
  const key = direction < 0 ? 'ArrowLeft' : 'ArrowRight';
  const windowsVirtualKeyCode = direction < 0 ? 37 : 39;
  await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode });
}

async function waitFrameStatus(page, index, total, scope = '.main-panel') {
  const label = `第 ${index} / ${total} 帧`;
  const status = `document.querySelector(${JSON.stringify(`${scope} [data-review-frame-status]`)})?.textContent`;
  try {
    await page.until(`(${status})?.includes(${JSON.stringify(label)})`, `逐帧审查显示 ${label}`);
  } catch (error) {
    const state = await page.evaluate(`(() => {
      const video = document.querySelector(${JSON.stringify(`${scope} video`)});
      return { status: ${status}, time: video?.currentTime, seeking: video?.seeking,
        visibility: document.visibilityState, focus: document.activeElement?.id };
    })()`);
    throw new Error(`等待 ${label} 失败，实际 ${JSON.stringify(state)}`, { cause: error });
  }
}

async function verifyReviewFrameSteps(page, base, media) {
  await page.send('Page.bringToFront');
  const project = await createProject(page, base, '.app-header [data-action="new-project"]', '可变帧率逐帧审查');
  const created = await json(project);
  assert.equal(created.fps, 24);
  await json(`${project}/changes`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expected_revision: created.revision,
      change: { type: 'set_draft', draft: { ...draft, shots: draft.shots.slice(0, 1) } } }) });
  await page.send('Page.reload');
  await page.until(`document.querySelector('.overview-clip[data-id="S01"]')`, '逐帧项目已加载');
  await page.click('[data-action="tab"][data-tab="review"]');
  await page.upload('video', media.frameVideo);
  const video = `document.querySelector('#review-video')`;
  await page.until(`${video}?.readyState >= 2`, '解码可变帧率素材');
  const { assets: [asset] } = await json(project);
  const { times_us: times } = await json(`${project}/media/${asset.id}/frames`);
  assert.equal(times.length, frameColors.length);
  for (const [index, time] of times.entries()) {
    const expected = (index + Math.floor(index / 3)) / 30 * 1_000_000;
    assert(Math.abs(time - expected) <= 1, `帧 ${index} 保留源素材自己的 PTS`);
  }
  const show = async (index) => {
    await waitFrameStatus(page, index + 1, times.length);
    const decoded = await page.until(`(() => {
      const video = ${video};
      if (!video.paused || video.seeking || video.readyState < 2) return false;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d');
      context.drawImage(video, 0, 0, 1, 1);
      return { time: video.currentTime, color: [...context.getImageData(0, 0, 1, 1).data].slice(0, 3) };
    })()`, '浏览器解码出暂停的目标帧');
    assert(Math.abs(decoded.time * 1_000_000 - times[index]) <= 2_000, `实际时间落在源帧 ${index} 的起点附近`);
    assert(decoded.color.every((value, channel) => Math.abs(value - frameColors[index][channel]) < 16),
      `实际帧颜色 ${decoded.color} 对应源帧 ${index} 的 ${frameColors[index]}`);
  };
  await focusReviewVideo(page, '#review-video');
  await pressFrameArrow(page, -1);
  await show(0);
  for (const index of [1, 2, 3, 4, 5]) {
    await pressFrameArrow(page, 1);
    await show(index);
  }
  for (const index of [4, 3, 2]) {
    await pressFrameArrow(page, -1);
    await show(index);
  }
  const commentTime = Math.ceil(times[2] / 1000);
  await page.evaluate(`(() => {
    const form = document.querySelector('form[data-form="comment"]');
    form.elements.text.value = '从可变帧率画面逐帧定位的意见。';
    form.requestSubmit();
  })()`);
  const comment = `.note-time[data-ms="${commentTime}"]`;
  await page.until(`document.querySelector(${JSON.stringify(comment)})`, '逐帧定位后的时间点可保存批注');
  await focusReviewVideo(page, '#review-video');
  await pressFrameArrow(page, 1);
  await show(3);
  await page.click(comment);
  await show(2);
  for (const direction of [1, 1, 1]) await pressFrameArrow(page, direction);
  await show(5);
  for (const direction of [-1, -1, -1]) await pressFrameArrow(page, direction);
  await show(2);

  await page.evaluate(`${video}.currentTime = ${Math.ceil(times.at(-1) / 1000) / 1000}`);
  await show(times.length - 1);
  await pressFrameArrow(page, 1);
  await show(times.length - 1);
  await pressFrameArrow(page, -1);
  await show(times.length - 2);

  await page.evaluate(`(() => { const video = ${video}; video.currentTime = 0.134; video.playbackRate = 0.25; })()`);
  await page.until(`!${video}.seeking`, '回到可继续播放的位置');
  await page.evaluate(`${video}.play()`);
  await page.until(`!${video}.paused`, '素材确实正在播放');
  await pressFrameArrow(page, 1);
  await page.until(`${video}.paused && !${video}.seeking`, '播放中按箭头会暂停并定位');

  const textarea = `document.querySelector('form[data-form="comment"] textarea')`;
  const pausedTime = await page.evaluate(`(() => {
    const input = ${textarea};
    input.value = '构图细节';
    input.focus();
    input.setSelectionRange(2, 2);
    return ${video}.currentTime;
  })()`);
  await pressFrameArrow(page, -1);
  assert.deepEqual(await page.evaluate(`[${textarea}.selectionStart, ${video}.currentTime]`), [1, pausedTime], '输入意见时箭头只移动光标');
}

async function readExport(downloads, env) {
  const filename = await retry(async () => (await readdir(downloads)).find((entry) => entry === 'director-edit.zip'), '下载剪辑 ZIP', signal);
  const archive = join(downloads, filename);
  const extract = async (entry) => (await exec('unzip', ['-p', archive, entry], {
    env, signal, timeout: 10_000, encoding: 'buffer',
  })).stdout;
  const list = async () => (await exec('unzip', ['-Z1', archive], {
    env, signal, timeout: 10_000,
  })).stdout.trim().split('\n');
  return { manifest: JSON.parse(await extract('edit-list.json')), extract, list };
}

async function verifyExport(page, project, directory, media, env) {
  const downloads = join(directory, 'downloads');
  await mkdir(downloads);
  await page.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  const reviewed = await json(project);
  await page.click('[data-action="export-selected"]');
  const { manifest, extract } = await readExport(downloads, env);
  assert.equal(manifest.title, title);
  assert.equal(manifest.fps, 24);
  assert.equal(manifest.revision, reviewed.revision);
  assert.deepEqual(manifest.shots.map((shot) => [shot.shot_id, shot.planned_start_frame, shot.planned_duration_frames, shot.selected_version]),
    [['S01', 0, 36, 2], ['S02', 36, 36, null]]);
  assert.equal(manifest.shots[1].file, null);
  assert.equal(manifest.shots[0].video_duration_ms, 1500);
  assert.equal('source_range' in manifest.shots[0], false, '普通独立视频保持原交剪格式');
  assert.deepEqual(await extract(manifest.shots[0].file), await readFile(media.secondVideo));
}

async function verifyPinnedExport(page, browserDebugUrl, project, directory, media, env) {
  const downloads = join(directory, 'revision-downloads');
  await mkdir(downloads);
  await page.click('[data-action="tab"][data-tab="review"]');
  await page.click('.shot-item[data-id="S01"]');
  const visibleShots = `Array.from(document.querySelectorAll('.shot-item'), (button) => button.dataset.id)`;
  const visibleSelection = `Array.from(document.querySelectorAll('.take-button')).find((button) => button.textContent.includes('选用'))?.querySelector('.take-id')?.textContent`;
  const visibleRevision = `document.querySelector('[data-action="export-selected"]').dataset.revision`;
  const before = await json(project);
  assert.deepEqual(await page.evaluate(visibleShots), ['S01', 'S02', 'S03']);
  assert.equal(await page.evaluate(visibleSelection), 'v02');
  assert.equal(await page.evaluate(visibleRevision), String(before.revision));

  const pinned = (revision, method) => fetch(`${project}/export?expected_revision=${revision}`, {
    method, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  const check = (revision) => fetch(`${project}/export/check?expected_revision=${revision}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  assert.equal((await pinned(before.revision, 'HEAD')).status, 200);
  const currentCheck = await check(before.revision);
  assert.equal(currentCheck.status, 204);
  assert.equal(currentCheck.headers.get('x-current-revision'), String(before.revision));
  const editElsewhere = (expected_revision, change) => json(`${project}/changes`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expected_revision, change }),
  });
  const [first, second, third] = before.draft.shots;
  const firstTake = first.takes.find((take) => take.version === 1);
  const reordered = await editElsewhere(before.revision, { type: 'edit_draft', draft: { ...before.draft, shots: [second, first, third] } });
  const approved = await editElsewhere(reordered.revision, {
    type: 'set_take_status', shot_id: first.id, take_id: firstTake.id, status: 'approved',
  });
  const latest = await editElsewhere(approved.revision, {
    type: 'select_take', shot_id: first.id, take_id: firstTake.id,
  });
  const staleHead = await pinned(before.revision, 'HEAD');
  assert.equal(staleHead.status, 409);
  assert.equal(await staleHead.text(), '');
  const staleGet = await pinned(before.revision, 'GET');
  assert.equal(staleGet.status, 409);
  assert.equal(staleGet.headers.get('content-disposition'), null);
  assert.equal(typeof (await staleGet.json()).error, 'string');
  const staleCheck = await check(before.revision);
  assert.equal(staleCheck.status, 409);
  assert.equal(staleCheck.headers.get('x-current-revision'), String(latest.revision));
  assert.equal((await staleCheck.json()).code, 'revision_conflict');

  const checkedRevisions = [];
  const downloadedRevisions = [];
  const exportPath = new URL(`${project}/export`).pathname;
  const observeCheck = ({ data }) => {
    const { method, params } = JSON.parse(data);
    if (method === 'Network.requestWillBeSent' && params.request.method === 'GET') {
      const url = new URL(params.request.url);
      if (url.pathname === `${exportPath}/check`) checkedRevisions.push(url.searchParams.get('expected_revision'));
    }
  };
  const observeDownload = ({ data }) => {
    const { method, params } = JSON.parse(data);
    if (method === 'Browser.downloadWillBegin') {
      const url = new URL(params.url);
      if (url.pathname === exportPath) downloadedRevisions.push(url.searchParams.get('expected_revision'));
    }
  };
  await page.send('Network.enable');
  page.socket.addEventListener('message', observeCheck);
  const browser = new BrowserPage(browserDebugUrl, signal);
  try {
    // Chromium reports the new-tab attachment on the browser target.
    await retry(() => browser.socket.readyState === WebSocket.OPEN, '连接浏览器下载事件', signal);
    browser.socket.addEventListener('message', observeDownload);
    await browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
    await page.click('[data-action="export-selected"]');
    await page.until(`document.querySelector('[data-export-conflict]:not([hidden]) [data-action="export-refresh"]')`, '过期审查页提示重新核对而不导出');
    assert.deepEqual(checkedRevisions, [String(before.revision)]);
    assert.deepEqual(downloadedRevisions, []);
    assert.deepEqual(await readdir(downloads), []);
    assert.deepEqual(await page.evaluate(visibleShots), ['S01', 'S02', 'S03']);
    assert.equal(await page.evaluate(visibleSelection), 'v02');
    assert.equal(await page.evaluate(visibleRevision), String(before.revision));

    await page.click('[data-action="export-refresh"]');
    await page.until(`!document.querySelector('#work-status').textContent
      && document.querySelector('.shot-item').dataset.id === 'S02' && (${visibleSelection}) === 'v01'`, '显式刷新后显示新镜序和选中的 v01');
    const reviewedOrder = await page.evaluate(visibleShots);
    assert.deepEqual(reviewedOrder, ['S02', 'S01', 'S03']);
    assert.equal(await page.evaluate(visibleRevision), String(latest.revision));
    await page.click('[data-action="export-selected"]');
    const { manifest, extract } = await readExport(downloads, env);
    assert.deepEqual(checkedRevisions, [String(before.revision), String(latest.revision)]);
    assert.deepEqual(downloadedRevisions, [String(latest.revision)]);
    assert.equal(manifest.revision, latest.revision);
    assert.deepEqual(manifest.shots.map((shot) => shot.shot_id), reviewedOrder);
    assert.deepEqual(manifest.shots.map((shot) => shot.planned_start_frame), [0, 36, 72]);
    assert.deepEqual(manifest.shots.map((shot) => shot.selected_version), [null, 1, null]);
    assert.deepEqual(await extract(manifest.shots[1].file), await readFile(media.firstVideo));
  } finally {
    browser.close();
    page.socket.removeEventListener('message', observeCheck);
    await page.send('Network.disable');
  }
}

async function seedReviewReadiness(page, base, media) {
  const project = await createProject(page, base, '.app-header [data-action="new-project"]', '交剪前检查');
  let item = await json(project);
  const change = async (change) => {
    item = await json(`${project}/changes`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_revision: item.revision, change }) });
  };
  const cases = [
    { id: 'S01', title: '短一帧的选用镜头', frames: 37, video: media.firstVideo, status: 'approved', duration: 1500 },
    { id: 'S02', title: '长于计划的选用镜头', frames: 24, video: media.secondVideo, status: 'approved', duration: 1500 },
    { id: 'S03', title: '按计划时长通过', frames: 37, video: media.roundedVideo, status: 'approved', duration: 1542 },
    { id: 'S04', title: '没有导入视频', frames: 36 },
    { id: 'S05', title: '等待审查的镜头', frames: 36, video: media.firstVideo, status: 'pending' },
    { id: 'S06', title: '需要返工的镜头', frames: 36, video: media.secondVideo, status: 'changes_requested' },
    { id: 'S07', title: '通过但未选用的镜头', frames: 36, video: media.firstVideo, status: 'approved' },
  ];
  await change({ type: 'set_draft', draft: { ...draft, shots: cases.map(({ id, title, frames }) => ({
    ...shotFixture(id, title), duration_frames: frames,
  })) } });
  for (const shot of cases.filter(({ video }) => video)) {
    const data = new FormData();
    data.set('file', new Blob([await readFile(shot.video)]), basename(shot.video));
    data.set('kind', 'video');
    data.set('shot_id', shot.id);
    data.set('expected_revision', String(item.revision));
    const imported = await json(`${project}/assets`, { method: 'POST', body: data });
    item = imported.project;
    const { id: takeId } = item.draft.shots.find(({ id }) => id === shot.id).takes[0];
    if (shot.status !== 'pending') await change({ type: 'set_take_status', shot_id: shot.id, take_id: takeId, status: shot.status });
    if (shot.duration) await change({ type: 'select_take', shot_id: shot.id, take_id: takeId });
  }
  return { project, item, cases };
}

async function verifyReviewReadiness(page, base, directory, media, env, browser) {
  const { project, item, cases } = await seedReviewReadiness(page, base, media);
  const readiness = '.edit-checklist';
  const exportSelected = '[data-action="export-selected"]';
  const downloads = join(directory, 'readiness-downloads');
  await mkdir(downloads);
  const exportUrl = `${project}/export?expected_revision=${item.revision}`;
  const started = [];
  browser.socket.addEventListener('message', ({ data }) => {
    const { method, params } = JSON.parse(data);
    if (method === 'Browser.downloadWillBegin' && new URL(params.url).pathname === new URL(exportUrl).pathname) started.push(params.url);
  });
  await browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
  await page.send('Page.reload');
  await page.until(`document.querySelector('.overview-clip[data-id="S07"]')`, '载入完整的交剪检查项目');
  await page.click('[data-action="tab"][data-tab="review"]');
  await page.until(`document.querySelector(${JSON.stringify(readiness)})`, '审查页显示交剪清单');
  const text = (selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent.trim()`);
  const row = (id, kind = 'gap') => `${readiness} button[data-action="shot"][data-id="${id}"][data-export-shot="${id}"][data-export-issue="${kind}"]`;
  const summary = await text(`${readiness} summary`);
  assert.match(summary, /已选用 3 \/ 7 镜/);
  assert.match(summary, /4 镜未选用/);
  assert.match(summary, /2 镜时长有差异/);
  assert.equal(await text(exportSelected), '下载 3 / 7 镜 ZIP');
  await page.click(`${readiness} summary`);
  assert.equal(await page.evaluate(`document.querySelector('${readiness}').open`), true);
  for (const [id, reason] of [['S04', '未导入视频'], ['S05', '待审'], ['S06', '返工'], ['S07', '已通过 · 未选用']]) {
    assert((await text(row(id))).includes(reason), `指出 ${id} 的缺片原因`);
  }
  assert.match(await text(row('S01', 'timing')), /选用 v01 · 偏短 · 计划 00:01\.542 · 实际 00:01\.500/);
  assert.match(await text(row('S02', 'timing')), /选用 v01 · 偏长 · 计划 00:01\.000 · 实际 00:01\.500/);
  assert.equal(await page.evaluate(`Boolean(document.querySelector('${readiness} [data-export-shot="S03"]'))`), false, '只有小数毫秒舍入误差时不报时长差异');

  const gap = row('S07');
  const currentShot = '.shot-item[aria-current="true"]';
  const comment = '进度检查时留下的草稿意见';
  await page.click('.shot-item[data-id="S01"]');
  await page.evaluate(`(() => {
    const input = document.querySelector('form[data-form="comment"] textarea');
    input.value = ${JSON.stringify(comment)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.equal(await browserConfirmation(page, gap, false), true, '跳到缺片镜头前沿用审查草稿保护');
  assert.equal(await page.evaluate(`document.querySelector(${JSON.stringify(currentShot)}).dataset.id`), 'S01');
  assert.equal(await page.evaluate(`document.querySelector('form[data-form="comment"] textarea').value`), comment);
  assert.equal(await browserConfirmation(page, gap), true);
  await page.until(`document.querySelector(${JSON.stringify(currentShot)})?.dataset.id === 'S07'
    && document.querySelector('[data-action="select-take"]:not(:disabled)')`, '跳到缺片镜头对应的通过未选版本');

  const first = item.draft.shots[0];
  const asset = item.assets.find(({ id }) => id === first.takes[0].asset_id);
  const selectedFile = join(directory, 'projects', item.id, 'media', asset.filename);
  const missingFile = `${selectedFile}.temporarily-missing`;
  const check = `${project}/export/check?expected_revision=${item.revision}`;
  const missingError = /S01.+v01.+文件缺失/s;
  await rename(selectedFile, missingFile);
  try {
    const invalid = await fetch(check, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).error, missingError);
    const failedDownload = await fetch(`${project}/export?expected_revision=${item.revision}`, {
      headers: { Accept: 'text/html' }, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    assert.equal(failedDownload.status, 400);
    assert.match(failedDownload.headers.get('content-type'), /text\/html/);
    assert.match(await failedDownload.text(), missingError);
    await page.click(exportSelected);
    const error = await page.until(`!document.querySelector('#work-status').textContent
      && document.querySelector('#notifications .error')?.textContent.trim()`, '交剪失败时显示具体文件问题');
    assert.match(error, missingError);
    assert.deepEqual(started, [], '缺少选用素材时浏览器没有开始下载该项目');
    assert.deepEqual((await readdir(downloads)).filter((entry) => /\.zip(?:\.crdownload)?$/i.test(entry)), [], '缺少选用素材时没有生成 ZIP');
    assert.equal(await page.evaluate(`document.querySelector(${JSON.stringify(currentShot)}).dataset.id`), 'S07');
  } finally {
    await rename(missingFile, selectedFile);
  }

  await page.click(exportSelected);
  const { manifest, extract, list } = await readExport(downloads, env);
  assert.deepEqual(started, [exportUrl], '恢复选用素材后发出这一修订的下载');
  assert.equal(manifest.revision, item.revision);
  assert.equal(manifest.fps, 24);
  let start = 0;
  const expected = cases.map(({ id, frames, duration }) => {
    const values = [id, start, frames, duration ? 1 : null, duration ?? null];
    start += frames;
    return values;
  });
  assert.deepEqual(manifest.shots.map((shot) => [shot.shot_id, shot.planned_start_frame, shot.planned_duration_frames,
    shot.selected_version, shot.video_duration_ms]), expected);
  for (const [index, { file }] of manifest.shots.entries()) {
    if (cases[index].duration) assert.deepEqual(await extract(file), await readFile(cases[index].video));
    else assert.equal(file, null, '部分交剪保留空素材位置');
  }
  assert.deepEqual(await list(), [...manifest.shots.flatMap(({ file }) => file ? [file] : []), 'edit-list.json']);
}

const batchForm = 'form[data-form="generation-batch"]';
const batchHandoff = '.generation-handoff[data-before="S01"][data-after="S02"]';

async function selectBatchField(page, selector, value) {
  await page.evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(`${batchForm} ${selector}`)});
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function saveGenerationBatch(page, project) {
  const { revision } = await json(project);
  await page.evaluate(`document.querySelector(${JSON.stringify(batchForm)}).requestSubmit()`);
  const saved = await retry(async () => {
    const current = await json(project);
    return current.revision > revision && current;
  }, '保存生成批次', signal);
  await page.until(`!document.querySelector('#work-status').textContent`, '生成批次保存结束');
  assert.equal(saved.generation_batches.length, 1);
  return saved.generation_batches[0];
}

async function verifyGenerationBatch(page, project) {
  const { draft: { shots } } = await json(project);
  const tail = shots[0].reference_asset_ids[0];
  const head = shots[1].reference_asset_ids[0];
  const batchTitle = '双镜生成批次';
  const continuity = '先固定两镜共同的构图。';
  const handoffNote = '沿用前镜末尾构图。';
  await page.click('[data-action="tab"][data-tab="generation"]');
  await page.click('[data-action="generation-new"]');
  for (const shotId of ['S01', 'S02']) {
    await selectBatchField(page, 'select[name="add_shot"]', shotId);
    await page.click('[data-generation-action="add-shot"]');
  }
  await selectBatchField(page, 'select[name="mode"]', 'shared_clip');
  const segments = [
    { shot_id: 'S01', from_frame: 0, to_frame: 36, label: '前段画面' },
    { shot_id: 'S02', from_frame: 36, to_frame: 72, label: '后段画面' },
  ];
  await page.evaluate(`(() => {
    const form = document.querySelector(${JSON.stringify(batchForm)});
    form.elements.title.value = ${JSON.stringify(batchTitle)};
    form.elements.note.value = ${JSON.stringify(continuity)};
    for (const { shot_id, from_frame, to_frame, label } of ${JSON.stringify(segments)}) {
      const row = form.querySelector('.generation-segment[data-shot-id="' + shot_id + '"]');
      row.querySelector('[name="from_frame"]').valueAsNumber = from_frame;
      row.querySelector('[name="to_frame"]').valueAsNumber = to_frame;
      row.querySelector('[name="label"]').value = label;
    }
  })()`);
  const continuous = await saveGenerationBatch(page, project);
  assert.equal(continuous.title, batchTitle);
  assert.equal(continuous.note, continuity);
  assert.equal(continuous.mode, 'shared_clip');
  assert.deepEqual(continuous.segments, segments);
  assert.deepEqual(continuous.handoffs, []);

  await page.click('[data-action="generation-select"][data-id]');
  await selectBatchField(page, 'select[name="mode"]', 'frame_chain');
  await page.click(`${batchHandoff} input[name="enabled"]`);
  await selectBatchField(page, `${batchHandoff} select[name="tail_asset_id"]`, tail);
  await selectBatchField(page, `${batchHandoff} select[name="head_asset_id"]`, head);
  await page.evaluate(`(() => {
    const row = document.querySelector('.generation-segment[data-shot-id="S02"]');
    row.querySelector('[name="from_frame"]').valueAsNumber = 0;
    row.querySelector('[name="to_frame"]').valueAsNumber = 36;
    document.querySelector(${JSON.stringify(`${batchHandoff} textarea[name="handoff_note"]`)}).value = ${JSON.stringify(handoffNote)};
  })()`);
  const chained = await saveGenerationBatch(page, project);
  assert.equal(chained.id, continuous.id);
  assert.equal(chained.mode, 'frame_chain');
  assert.deepEqual(chained.segments, [segments[0], { ...segments[1], from_frame: 0, to_frame: 36 }]);
  assert.deepEqual(chained.handoffs, [{ before: 'S01', after: 'S02', note: handoffNote, tail_asset_id: tail, head_asset_id: head }]);

  await page.send('Page.reload');
  await page.until(`document.querySelectorAll('.overview-generation .overview-batch-marker').length === 2
    && document.querySelector('.overview-handoff[data-before="S01"][data-after="S02"]')`, '重开后总览显示批次的两段和接力');
  await page.click('.overview-generation .overview-batch-marker[data-shot-id="S01"]');
  await page.until(`document.querySelector(${JSON.stringify(`.timeline-panel ${batchForm}`)})`, '从总览进入对应批次编辑');
  const restored = await page.evaluate(`(() => {
    const link = document.querySelector(${JSON.stringify(batchHandoff)});
    return [link.querySelector('[name="enabled"]').checked, link.querySelector('[name="tail_asset_id"]').value,
      link.querySelector('[name="head_asset_id"]').value, link.querySelector('[name="handoff_note"]').value];
  })()`);
  assert.deepEqual(restored, [true, tail, head, handoffNote]);
  await page.click(`${batchHandoff} input[name="enabled"]`);
  const unlinked = await saveGenerationBatch(page, project);
  assert.equal(unlinked.mode, 'frame_chain');
  assert.deepEqual(unlinked.handoffs, []);
  await closeTimeline(page);
  assert.equal(await page.evaluate(`document.querySelectorAll('.overview-handoff').length`), 0);
}

async function verifySharedBatchReview(page, base, directory, media, env) {
  const project = await createProject(page, base, '.app-header [data-action="new-project"]', '同一原片逐镜审查');
  const change = async (item, change) => json(`${project}/changes`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expected_revision: item.revision, change }),
  });
  await change(await json(project), { type: 'set_draft', draft });
  await page.send('Page.reload');
  await page.until(`document.querySelectorAll('.overview-clip').length === 2`, '载入共用原片验收项目');
  const tab = (name) => `[data-action="tab"][data-tab="${name}"]`;
  await page.click(tab('generation'));
  await page.click('[data-action="generation-new"]');
  for (const id of ['S01', 'S02']) {
    await selectBatchField(page, 'select[name="add_shot"]', id);
    await page.click('[data-generation-action="add-shot"]');
  }
  await selectBatchField(page, 'select[name="mode"]', 'shared_clip');
  const writeRanges = (ranges) => page.evaluate(`(() => {
    const form = document.querySelector(${JSON.stringify(batchForm)});
    form.elements.title.value = '共用 30fps 原片';
    for (const [id, from, to] of ${JSON.stringify(ranges)}) {
      const row = form.querySelector('.generation-segment[data-shot-id="' + id + '"]');
      row.querySelector('[name="from_frame"]').valueAsNumber = from;
      row.querySelector('[name="to_frame"]').valueAsNumber = to;
    }
  })()`);
  await writeRanges([['S01', 13, 34], ['S02', 63, 93]]);
  const batch = await saveGenerationBatch(page, project);
  const before = await json(project);
  assert.equal(before.fps, 24);
  const mediaDir = join(directory, 'projects', before.id, 'media');
  const files = () => readdir(mediaDir).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const upload = async (path) => {
    await page.click(`[data-action="upload-generation-source"][data-id="${batch.id}"]`);
    const { root } = await page.send('DOM.getDocument');
    const { nodeId } = await page.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type="file"]' });
    await page.send('DOM.setFileInputFiles', { nodeId, files: [path] });
  };
  await upload(media.firstVideo);
  await page.until(`!document.querySelector('#work-status').textContent
    && /S02.*帧/.test(document.querySelector('#notifications .error')?.textContent ?? '')`, '源素材过短时指出没有覆盖的 S02 帧区间');
  assert.deepEqual(await json(project), before, '过短原片未增加素材、审查版本或修订');
  assert.deepEqual(await files(), [], '过短原片没有留下文件');

  await upload(media.sharedVideo);
  const received = await retry(async () => {
    const item = await json(project);
    return item.revision === before.revision + 1 && item;
  }, '整批原片与两个待审版本一次保存', signal);
  await page.until(`!document.querySelector('#work-status').textContent`, '共用原片导入结束');
  assert.equal(received.assets.length, 1);
  const [source] = received.assets;
  assert.equal(source.duration_ms, 4000);
  assert.deepEqual(await files(), [source.filename]);
  const ranges = [
    { batch_id: batch.id, from_frame: 13, to_frame: 34, start_ms: 434, end_ms: 1134 },
    { batch_id: batch.id, from_frame: 63, to_frame: 93, start_ms: 2100, end_ms: 3100 },
  ];
  for (const [index, shot] of received.draft.shots.entries()) {
    assert.equal(shot.selected_take_id, null);
    assert.equal(shot.takes.length, 1);
    assert.deepEqual(shot.takes.map(({ asset_id, version, status, source_range }) => ({ asset_id, version, status, source_range })),
      [{ asset_id: source.id, version: 1, status: 'pending', source_range: ranges[index] }]);
  }

  const results = '[data-action="generation-review"]';
  assert.equal(await page.evaluate(`document.querySelectorAll(${JSON.stringify(results)}).length`), 2);
  const firstTake = received.draft.shots[0].takes[0];
  await page.click(`${results}[data-id="S01"][data-take="${firstTake.id}"]`);
  const video = `document.querySelector('#review-video')`;
  const position = (seconds, description, selector = '#review-video') => page.until(`(() => {
    const video = document.querySelector(${JSON.stringify(selector)});
    return video?.readyState >= 2 && !video.seeking && !video.hasAttribute('data-source-hidden')
      && Math.abs(video.currentTime - ${seconds}) < 0.002;
  })()`, description);
  const seek = (seconds) => page.evaluate(`${video}.currentTime = ${seconds}`);
  const seekWithin = (milliseconds, selector = '[data-range-seek]') => page.evaluate(`(() => {
    const slider = document.querySelector(${JSON.stringify(selector)});
    slider.valueAsNumber = ${milliseconds};
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const color = () => page.evaluate(`(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d');
    context.drawImage(${video}, 0, 0, 1, 1);
    const [, green, blue] = context.getImageData(0, 0, 1, 1).data;
    return green - blue > 50 ? 'green' : blue - green > 50 ? 'blue' : 'unknown';
  })()`);
  const choose = async (id) => {
    await page.click('[data-action="take-status"][data-status="approved"]');
    await page.click('[data-action="select-take"]');
    await page.until(`document.querySelector('.shot-item[data-id="${id}"][aria-current="true"]')
      && document.querySelector('[data-action="select-take"]:disabled')?.textContent === '已选用'`, `选用 ${id} 当前区间`);
  };
  await position(0.434, '第一镜从该段入点开始，使用原片 30 fps 帧序');
  assert.equal(await page.evaluate(`document.querySelector('.shot-item[aria-current="true"]').dataset.id`), 'S01');
  assert.deepEqual(await page.evaluate(`[${video}.dataset.rangeStartMs, ${video}.dataset.rangeEndMs]`), ['434', '1134']);
  assert.equal(await color(), 'blue');
  assert.equal(await page.evaluate(`document.querySelector('#review-clock').value`), '00:00.000');
  assert.equal(await page.evaluate(`document.querySelector('[data-range-seek]').max`), '699');
  assert.match(await page.evaluate(`document.querySelector('.review-version-info').textContent`), /源帧 13–33/);
  assert.match(await page.evaluate(`document.querySelector('.review-media').textContent`), /计划 00:01\.500 · 实际 00:00\.700/);
  await focusReviewVideo(page, '#review-video');
  await pressFrameArrow(page, -1);
  await waitFrameStatus(page, 1, 21);
  await position(0.434, '逐帧后退停在片段首帧');
  await pressFrameArrow(page, 1);
  await waitFrameStatus(page, 2, 21);
  await position(0.467, '逐帧使用原片真实的 30 fps 帧时间');
  await seekWithin(666);
  await position(1.1, '定位片段内最后一帧');
  await waitFrameStatus(page, 21, 21);
  await pressFrameArrow(page, 1);
  await waitFrameStatus(page, 21, 21);
  await position(1.1, '逐帧前进停在片段末帧');
  await pressFrameArrow(page, -1);
  await waitFrameStatus(page, 20, 21);
  await position(1.067, '末帧可后退到原片上一帧');
  await seek(0.1);
  await position(0.434, '原生播放器无法跳到该段之前');
  await seekWithin(566);
  await position(1.0, '从该段结束前开始播放');
  await page.click('[data-range-play]');
  await page.until(`!${video}.seeking && ${video}.paused && Math.abs(${video}.currentTime - 1.134) < 0.04`, '播放到该段出点后自动暂停');

  const segmentNote = '只对应第一镜区间的这一帧。';
  await seekWithin(250);
  await position(0.684, '批注时钟定位到片段内 250 毫秒');
  assert.equal(await page.evaluate(`document.querySelector('#review-clock').value`), '00:00.250', '批注时钟按片段从零计时');
  await page.evaluate(`(() => {
    const form = document.querySelector('form[data-form="comment"]');
    form.elements.text.value = ${JSON.stringify(segmentNote)};
    form.requestSubmit();
  })()`);
  await page.until(`document.querySelector('.note p')?.textContent === ${JSON.stringify(segmentNote)}`, '保存区间内批注');
  await seek(0.833);
  await position(0.833, '离开已批注的位置');
  await page.click('.note-time');
  await position(0.684, '点击相对时间批注可回到原片对应时间');
  await choose('S01');
  await page.click('.shot-item[data-id="S02"]');
  await position(2.1, '同一原片切到第二镜时跳到自己的入点');
  assert.deepEqual(await page.evaluate(`[${video}.dataset.rangeStartMs, ${video}.dataset.rangeEndMs]`), ['2100', '3100']);
  assert.equal(await color(), 'green');
  assert.equal(await page.evaluate(`document.querySelectorAll('.note').length`), 0);
  await choose('S02');
  const approved = await json(project);
  assert.equal(approved.draft.shots[0].takes[0].comments[0].at_ms, 250);

  await page.click(tab('overview'));
  const quickVideo = '.overview-detail #review-video';
  const panelVideo = '#timeline-review-video';
  await position(2.1, '总览快览从选用片段入点开始', quickVideo);
  await page.click('.overview-review-button[data-id="S02"]');
  await position(2.1, '时间轴审查保留同一片段入点', panelVideo);
  await focusReviewVideo(page, panelVideo, true);
  await pressFrameArrow(page, 1);
  await waitFrameStatus(page, 2, 30, '.timeline-panel');
  await position(2.134, '时间轴审查可独立逐帧', panelVideo);
  await seekWithin(350, '.timeline-panel [data-range-seek]');
  await position(2.45, '时间轴审查按片段内时间定位原片', panelVideo);
  await position(2.1, '时间轴详情定位独立于背后的快览', quickVideo);
  await closeTimeline(page);

  await page.click(tab('generation'));
  await page.click(`[data-action="generation-select"][data-id="${batch.id}"]`);
  await writeRanges([['S01', 0, 15], ['S02', 45, 75]]);
  const edited = await saveGenerationBatch(page, project);
  assert.deepEqual(edited.segments.map(({ from_frame, to_frame }) => [from_frame, to_frame]), [[0, 15], [45, 75]]);
  const current = await json(project);
  assert.deepEqual(current.draft.shots, approved.draft.shots, '修改批次计划保留已审查版本的原始区间');
  const reordered = await change(current, { type: 'edit_draft', draft: { ...current.draft, shots: [...current.draft.shots].reverse() } });
  await page.send('Page.reload');
  await page.until(`document.querySelector('.overview-clip')?.dataset.id === 'S02'`, '更改最终剪辑镜序');
  await page.click(tab('review'));
  await page.click('.shot-item[data-id="S02"]');
  await position(2.1, '镜序和批次更改后，选用版本仍从原入点播放');

  const downloads = join(directory, 'shared-batch-downloads');
  await mkdir(downloads);
  await page.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  await page.click('[data-action="export-selected"]');
  const { manifest, extract, list } = await readExport(downloads, env);
  assert.equal(manifest.revision, reordered.revision);
  assert.equal(manifest.fps, 24);
  assert.deepEqual(manifest.shots.map(({ shot_id, planned_start_frame, selected_version, video_duration_ms, source_range }) =>
    [shot_id, planned_start_frame, selected_version, video_duration_ms, source_range]),
  [['S02', 0, 1, 1000, ranges[1]], ['S01', 36, 1, 700, ranges[0]]]);
  const [first, second] = manifest.shots;
  assert.match(first.file, /^sources\/.+\.mp4$/);
  assert.equal(first.file, second.file);
  assert.deepEqual(await list(), [first.file, 'edit-list.json']);
  assert.deepEqual(await extract(first.file), await readFile(media.sharedVideo));
}

async function saveTimelineForm(page, url, kind, values = {}) {
  const { revision } = await json(url);
  await page.evaluate(`(() => {
    const form = document.querySelector('.timeline-panel form[data-form="${kind}"]');
    for (const [name, value] of Object.entries(${JSON.stringify(values)})) form.elements.namedItem(name).value = String(value);
    form.requestSubmit();
  })()`);
  const saved = await retry(async () => {
    const current = await json(url);
    return current.revision > revision && current;
  }, `保存时间轴 ${kind}`, signal);
  await page.until(`!document.querySelector('#work-status').textContent`, '时间轴保存结束');
  return saved;
}

async function chooseTimelineImage(page, path) {
  const { root } = await page.send('DOM.getDocument');
  const { nodeId } = await page.send('DOM.querySelector', {
    nodeId: root.nodeId, selector: '.timeline-panel form[data-form="custom-entry"] input[name="file"]',
  });
  assert(nodeId, '自定义标注面板提供本地图片选择');
  await page.send('DOM.setFileInputFiles', { nodeId, files: [path] });
}

async function verifyTimelineCrossEdit(page, project) {
  for (const [kind, id, form] of [['scene', 'A01', 'scene'], ['cast', 'C01', 'entity']]) {
    await page.click(`[data-action="timeline-open"][data-kind="${kind}"][data-id="${id}"]`);
    await page.until(`document.querySelector('.timeline-panel form[data-form="${form}"]')`, `总览打开 ${kind} 详情`);
    await closeTimeline(page);
  }
  await page.click('.overview-clip[data-id="S01"]');
  const updatedTitle = '查阅资料并核对';
  const changed = await saveTimelineForm(page, project, 'shot', { title: updatedTitle });
  assert.equal(changed.draft.shots[0].title, updatedTitle);
  await closeTimeline(page);
  await page.click('[data-action="tab"][data-tab="draft"]');
  await page.click('.shot-item[data-id="S01"]');
  assert.equal(await page.evaluate(`document.querySelector('form[data-form="shot"]').elements.title.value`), updatedTitle);
  await page.evaluate(`(() => {
    const form = document.querySelector('form[data-form="shot"]');
    form.elements.title.value = '查阅资料';
    form.requestSubmit();
  })()`);
  await page.until(`!document.querySelector('#work-status').textContent && document.querySelector('.shot-item[data-id="S01"]')?.textContent.includes('查阅资料')
    && !document.querySelector('.shot-item[data-id="S01"]')?.textContent.includes(${JSON.stringify(updatedTitle)})`, '剧情页保存后使用同一分镜');
  await page.click('[data-action="tab"][data-tab="overview"]');
  const clip = await page.evaluate(`document.querySelector('.overview-clip[data-id="S01"]').textContent`);
  assert.match(clip, /查阅资料/);
  assert.doesNotMatch(clip, /并核对/);

  await page.click('[data-action="overview-zoom-in"]');
  await page.evaluate(`document.querySelector('.overview-viewport').scrollLeft = 50`);
  const before = await overviewZoom(page);
  await page.click('.overview-audio-clip[data-kind="audio"]');
  await page.until(`document.querySelector('.timeline-panel form[data-form="move-audio"]')`, '总览打开对应音轨');
  await page.click('.timeline-panel [data-action="timeline-full-preview"]');
  await page.until(`document.querySelector('#preview-shot')?.textContent === 'S01'`, '进入对应分镜的完整预演');
  await page.click('[data-action="tab"][data-tab="overview"]');
  await page.until(`document.querySelector('.timeline-panel form[data-form="move-audio"]')`, '从预演返回原时间轴详情');
  const after = await overviewZoom(page);
  assert.equal(after.level, before.level);
  assert.equal(after.scroll, before.scroll);
  await closeTimeline(page);
  await page.click('[data-action="overview-zoom-fit"]');
}

async function verifyCustomTrack(page, project, media) {
  await page.click('[data-action="tab"][data-tab="draft"]');
  await page.click('.shot-item[data-id="S02"]');
  await page.click('button[data-action="add-shot"][data-after="S02"]');
  await page.until(`document.querySelector('.shot-item[data-id="S03"]') && !document.querySelector('#work-status').textContent`, '增加用于非连续标注的第三镜');
  await page.click('[data-action="tab"][data-tab="overview"]');
  const existingRows = `Array.from(document.querySelectorAll('.overview-row:not(.overview-custom)'), (row) => row.querySelector('.overview-label').textContent.trim())`;
  const standardLanes = await page.evaluate(existingRows);
  assert.equal(await page.evaluate(`document.querySelectorAll('.overview-custom').length`), 0);

  await page.click('[data-action="timeline-add"]');
  await page.click('.timeline-panel [data-action="timeline-create"][data-kind="custom"]');
  const trackTitle = '分镜校对';
  const created = await saveTimelineForm(page, project, 'custom-track', { title: trackTitle });
  const [emptyTrack] = created.custom_tracks;
  assert.equal(emptyTrack.title, trackTitle);
  assert.deepEqual(emptyTrack.entries, []);
  const trackLabel = `.overview-custom[data-track-id="${emptyTrack.id}"] .overview-custom-label`;
  assert.equal(await page.evaluate(`document.querySelector(${JSON.stringify(trackLabel)})?.textContent.trim()`), trackTitle);
  const reusedImage = created.draft.shots[0].reference_asset_ids[0];
  const entries = [
    { shot_id: 'S01', label: '核对人物位置', offset_frames: null, image_asset_id: null },
    { shot_id: 'S01', label: '点标记一', offset_frames: 8, image_asset_id: reusedImage },
    { shot_id: 'S01', label: '点标记二', offset_frames: 8, image_asset_id: null },
  ];
  const startEntry = async (discard = false) => {
    await closeTimeline(page, discard);
    await page.click(trackLabel);
    await page.click('.timeline-panel-header [data-action="timeline-add"]');
    await page.click('.timeline-panel [data-action="timeline-custom-entry-add"]');
  };
  for (const entry of entries) {
    await startEntry();
    const saved = await saveTimelineForm(page, project, 'custom-entry', {
      ...entry, offset_frames: entry.offset_frames ?? '', image_asset_id: entry.image_asset_id ?? '',
    });
    assert.equal(saved.assets.length, created.assets.length, '绑定已存在的图不重复导入');
  }

  await startEntry();
  await chooseTimelineImage(page, media.firstImage);
  await page.until(`(() => {
    const image = document.querySelector('.timeline-panel .custom-entry-preview img');
    return image?.src.startsWith('blob:') && image.naturalWidth === 160;
  })()`, '提交前在面板预览本地配图');
  const beforeCancel = await json(project);
  assert.equal(beforeCancel.assets.length, created.assets.length, '选择图片不提前导入');
  await startEntry(true);
  const canceled = await json(project);
  assert.equal(canceled.revision, beforeCancel.revision);
  assert.equal(canceled.assets.length, beforeCancel.assets.length);
  assert.deepEqual(canceled.custom_tracks, beforeCancel.custom_tracks);

  await chooseTimelineImage(page, media.audio);
  await page.evaluate(`document.querySelector('.timeline-panel form[data-form="custom-entry"]').requestSubmit()`);
  await page.until(`document.querySelector('.timeline-panel [data-timeline-error]:not([hidden])')?.textContent`, '不匹配的素材在原面板报告错误');
  const rejected = await json(project);
  assert.equal(rejected.revision, canceled.revision);
  assert.equal(rejected.assets.length, canceled.assets.length);
  assert.deepEqual(rejected.custom_tracks, canceled.custom_tracks);

  await chooseTimelineImage(page, media.firstImage);
  const uploaded = await saveTimelineForm(page, project, 'custom-entry', { shot_id: 'S03', label: '检查收尾构图', offset_frames: '' });
  assert.equal(uploaded.assets.length, created.assets.length + 1);
  const [track] = uploaded.custom_tracks;
  assert.equal(track.id, emptyTrack.id);
  const finalEntry = track.entries.at(-1);
  assert.equal(finalEntry.shot_id, 'S03');
  assert.equal(finalEntry.offset_frames, null);
  assert.equal(finalEntry.image_asset_id, uploaded.assets.at(-1).id);
  assert.deepEqual(track.entries.slice(0, 3).map(({ id, ...entry }) => entry), entries);
  assert.equal(new Set(track.entries.map((entry) => entry.id)).size, 4);

  const markers = await page.evaluate(`Array.from(document.querySelectorAll('.overview-custom-marker'), (marker) => {
    const clip = document.querySelector('.overview-clip[data-id="' + marker.dataset.shotId + '"]');
    const position = (node, property) => parseFloat(node.style.getPropertyValue(property));
    return {
      entryId: marker.dataset.itemId,
      relativeStart: (position(marker, '--start') - position(clip, '--start')) / position(clip, '--length'),
      relativeLength: position(marker, '--length') / position(clip, '--length'),
      top: marker.getBoundingClientRect().top,
      bottom: marker.getBoundingClientRect().bottom,
    };
  })`);
  const expectedPositions = [0, 8 / 36, 8 / 36, 0];
  assert.equal(markers.length, expectedPositions.length);
  for (const [index, entry] of track.entries.entries()) {
    const marker = markers.find(({ entryId }) => entryId === entry.id);
    assert(Math.abs(marker.relativeStart - expectedPositions[index]) < 0.005, `标记 ${entry.id} 对齐分镜范围或镜内帧`);
    assert.equal(marker.relativeLength, entry.offset_frames == null ? 1 : 0);
  }
  const sameShot = track.entries.slice(0, 3).map(({ id }) => markers.find((marker) => marker.entryId === id));
  assert(sameShot[0].bottom <= sameShot[1].top && sameShot[1].bottom <= sameShot[2].top, '整镜和同帧点各有独立点击范围');
  assert.deepEqual(await page.evaluate(existingRows), standardLanes);

  await page.evaluate(`window.e2eBeforeTrackReload = true`);
  await page.send('Page.reload');
  await page.until(`!window.e2eBeforeTrackReload && document.querySelectorAll('.overview-custom-marker').length === 4`, '刷新保留整镜、同镜两点和上传配图');
  await page.click(`.overview-custom-marker[data-item-id="${finalEntry.id}"]`);
  await page.click('.timeline-panel .timeline-image-preview');
  assert((await dialogReference(page, '1 / 1')).endsWith(`/${finalEntry.image_asset_id}`));
  await closeReference(page);
  await closeTimeline(page);

  const shared = track.entries[1];
  await page.click(`.overview-custom-marker[data-item-id="${shared.id}"]`);
  const changed = await saveTimelineForm(page, project, 'custom-entry', { image_asset_id: '', label: '已确认位置' });
  assert(changed.draft.shots[0].reference_asset_ids.includes(reusedImage), '解除标记配图不解除镜头参考图');
  assert.equal(changed.assets.length, uploaded.assets.length);
  assert.deepEqual(changed.custom_tracks[0].entries, track.entries.map((entry) =>
    entry.id === shared.id ? { ...entry, image_asset_id: null, label: '已确认位置' } : entry));
  await closeTimeline(page);
  const removed = track.entries[2];
  await page.click(`.overview-custom-marker[data-item-id="${removed.id}"]`);
  await browserConfirmation(page, '.timeline-panel [data-action="timeline-entry-delete"]');
  await page.until(`document.querySelectorAll('.overview-custom-marker').length === 3`, '只移除选中的同镜点标记');
  assert.deepEqual((await json(project)).custom_tracks[0].entries, changed.custom_tracks[0].entries.filter(({ id }) => id !== removed.id));
  await closeTimeline(page);
  assert.deepEqual(await page.evaluate(existingRows), standardLanes);
}

async function verifyEditConflict(page, project, media) {
  const initial = await json(project);
  const track = initial.custom_tracks[0];
  const marker = track.entries.find((entry) => entry.shot_id === 'S03');
  const button = `.overview-custom-marker[data-item-id="${marker.id}"]`;
  const entrySelector = '.timeline-panel form[data-form="custom-entry"]';
  const submitSelector = `${entrySelector} button[type="submit"]`;
  const editElsewhere = (revision, change) => json(`${project}/changes`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expected_revision: revision, change }),
  });
  const draftState = (remember = false) => page.evaluate(`(() => {
    const form = document.querySelector(${JSON.stringify(entrySelector)});
    const file = form.elements.file.files[0];
    if (${remember}) window.e2eConflictDraft = { form, file };
    return {
      sameForm: form === window.e2eConflictDraft.form,
      sameFile: file === window.e2eConflictDraft.file,
      label: form.elements.label.value,
      name: file?.name,
      preview: form.querySelector('.custom-entry-preview img').src,
    };
  })()`);
  const typeLabel = (label) => page.evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(entrySelector)}).elements.label;
    input.value = ${JSON.stringify(label)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const prepareDraft = async (label, image) => {
    await page.click(button);
    await chooseTimelineImage(page, image);
    await typeLabel(label);
    const draft = await draftState(true);
    assert.equal(draft.name, basename(image));
    assert(draft.preview.startsWith('blob:'));
    return draft;
  };
  const submitStale = async () => {
    await page.click(submitSelector);
    await page.until(`document.querySelector('.edit-conflict:not([hidden]) [data-action="edit-conflict-reload"]')
      && !document.querySelector('#work-status').textContent`, '冲突信息显示在保留的编辑表单旁');
  };

  const firstLabel = '保留未保存的配图和标记';
  const firstDraft = await prepareDraft(firstLabel, media.secondImage);
  const unrelated = { type: 'update_project', title: '另一入口修改名称', premise: '另一入口更新项目梗概。' };
  const current = await editElsewhere(initial.revision, unrelated);
  await page.evaluate(`(() => {
    const fetchProject = window.fetch;
    window.fetch = (url, options) => {
      if (options?.method === 'GET' && new URL(url, location.href).pathname === ${JSON.stringify(new URL(project).pathname)}) {
        window.fetch = fetchProject;
        return Promise.reject(new TypeError('模拟一次读取最新版失败'));
      }
      return fetchProject(url, options);
    };
  })()`);
  await submitStale();
  assert.deepEqual(await draftState(), firstDraft, '无关改动产生的 409 不替换编辑节点、文件或本地预览');
  assert.deepEqual(await json(project), current, '冲突提交不产生标注或素材的部分更新');
  const retryConflict = '.edit-conflict [data-action="edit-conflict-retry"]';
  assert.equal(await page.evaluate(`document.querySelector(${JSON.stringify(retryConflict)}).textContent`), '重新核对最新版');
  await page.click(retryConflict);
  await page.until(`document.querySelector(${JSON.stringify(retryConflict)}).textContent === '保留修改并重试'
    && !document.querySelector(${JSON.stringify(retryConflict)}).disabled`, '恢复读到最新版后才允许写入');
  assert.deepEqual(await draftState(), firstDraft);
  await page.click('.edit-conflict [data-action="edit-conflict-retry"]');
  const retried = await retry(async () => {
    const saved = await json(project);
    return saved.revision > current.revision && saved;
  }, '使用最新修订重试未变化对象的保存', signal);
  await page.until(`!document.querySelector('.edit-conflict:not([hidden])') && !document.querySelector('#work-status').textContent`, '重试后结束冲突状态');
  assert.equal(retried.title, unrelated.title);
  assert.equal(retried.premise, unrelated.premise);
  assert.equal(retried.assets.length, current.assets.length + 1);
  assert.equal(retried.assets.at(-1).name, basename(media.secondImage));
  assert.deepEqual(retried.custom_tracks[0].entries.find(({ id }) => id === marker.id),
    { ...marker, label: firstLabel, image_asset_id: retried.assets.at(-1).id });

  const secondDraft = await prepareDraft('本地仍未保存的第二次修改', media.firstImage);
  const remoteLabel = '另一入口已保存本标记';
  const tracks = retried.custom_tracks.map((item) => ({
    ...item, entries: item.entries.map((entry) => entry.id === marker.id ? { ...entry, label: remoteLabel } : entry),
  }));
  const sameTarget = await editElsewhere(retried.revision, { type: 'set_custom_tracks', tracks });
  await submitStale();
  assert.deepEqual(await draftState(), secondDraft, '同对象冲突仍保留在本地编辑中的表单与文件');
  assert.equal(await page.evaluate(`Boolean(document.querySelector('.edit-conflict [data-action="edit-conflict-retry"]:not(:disabled):not([hidden])'))`), false);
  if (await page.evaluate(`!document.querySelector(${JSON.stringify(submitSelector)}).disabled`)) {
    await submitStale();
    assert.deepEqual(await draftState(), secondDraft);
  }
  assert.deepEqual(await json(project), sameTarget, '不可重试的提交不覆盖对方的更新');

  await browserConfirmation(page, '.edit-conflict [data-action="edit-conflict-reload"]');
  await page.until(`!document.querySelector('.edit-conflict:not([hidden])') && !document.querySelector('#work-status').textContent`, '显式放弃本地草稿并加载最新版');
  await page.click(button);
  const reloaded = await page.evaluate(`(() => {
    const form = document.querySelector(${JSON.stringify(entrySelector)});
    return [form.elements.label.value, form.elements.file.files.length];
  })()`);
  assert.deepEqual(reloaded, [remoteLabel, 0]);
  assert.deepEqual(await json(project), sameTarget);

  await typeLabel('第一次提交的文字');
  const originalTextDraft = await draftState(true);
  const sibling = sameTarget.custom_tracks[0].entries.find(({ id }) => id !== marker.id);
  const siblingLabel = '另一入口修改同轨的另一标记';
  const siblingTracks = sameTarget.custom_tracks.map((item) => ({
    ...item, entries: item.entries.map((entry) => entry.id === sibling.id ? { ...entry, label: siblingLabel } : entry),
  }));
  const differentEntry = await editElsewhere(sameTarget.revision, { type: 'set_custom_tracks', tracks: siblingTracks });
  const retrySelector = '.edit-conflict [data-action="edit-conflict-retry"]';
  const retryEnabled = `document.querySelector(${JSON.stringify(retrySelector)})?.matches(':enabled')`;
  await submitStale();
  await page.until(retryEnabled, '允许重试同轨中未被对方修改的标注');
  assert.deepEqual(await draftState(), originalTextDraft);

  const newestLabel = '冲突后输入的最新文字';
  await typeLabel(newestLabel);
  assert.equal(await page.evaluate(retryEnabled), false, '后来输入使旧重试失效');
  const newestDraft = { ...originalTextDraft, label: newestLabel };
  assert.deepEqual(await draftState(), newestDraft);
  assert.deepEqual(await json(project), differentEntry);

  await submitStale();
  await page.until(retryEnabled, '重新提交后允许重试最新草稿');
  assert.deepEqual(await draftState(), newestDraft);
  assert.deepEqual(await json(project), differentEntry);
  await page.click(retrySelector);
  const merged = await retry(async () => {
    const saved = await json(project);
    return saved.revision > differentEntry.revision && saved;
  }, '合并保存同轨的两处独立修改', signal);
  await page.until(`!document.querySelector('.edit-conflict:not([hidden])') && !document.querySelector('#work-status').textContent`, '文字标注重试后退出冲突状态');
  assert.equal(merged.revision, differentEntry.revision + 1);
  assert.deepEqual(merged.assets, differentEntry.assets);
  assert.deepEqual(merged.custom_tracks, siblingTracks.map((item) => ({
    ...item, entries: item.entries.map((entry) => entry.id === marker.id ? { ...entry, label: newestLabel } : entry),
  })));
}

async function verifyUnsavedNavigation(page, project, media) {
  const initial = await json(project);
  const navigate = (tab) => `[data-action="tab"][data-tab="${tab}"]`;
  const draftShot = 'form[data-form="shot"]';
  const firstShot = '.shot-item[data-id="S01"]';
  const secondShot = '.shot-item[data-id="S02"]';
  const cancel = '.project-actions [data-action="editor-cancel"]:not([hidden])';
  const edit = (selector, field, text) => page.evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)}).elements.namedItem(${JSON.stringify(field)});
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const formState = (selector, field, remember = false) => page.evaluate(`(() => {
    const form = document.querySelector(${JSON.stringify(selector)});
    if (${remember}) window.e2eNavigationForm = form;
    return {
      unchangedNode: form === window.e2eNavigationForm,
      id: form.dataset.id ?? form.dataset.batchId,
      value: form.elements.namedItem(${JSON.stringify(field)}).value,
      segments: Array.from(form.querySelectorAll('.generation-segment'), (row) => row.dataset.shotId),
    };
  })()`);

  await page.click(navigate('draft'));
  await page.click(firstShot);
  await edit(draftShot, 'title', '尚未保存的镜头标题');
  const draft = await formState(draftShot, 'title', true);
  assert.equal(await browserConfirmation(page, secondShot, false), true, '换镜头前确认未保存的分镜编辑');
  assert.deepEqual(await formState(draftShot, 'title'), draft, '拒绝离开保留表单节点及输入');
  assert.equal(await browserConfirmation(page, secondShot), true, '确认后切换到第二镜');
  assert.equal((await formState(draftShot, 'title')).id, 'S02');
  assert.equal(await browserConfirmation(page, firstShot), false);
  assert.equal((await formState(draftShot, 'title')).value, initial.draft.shots[0].title);

  const savedTitle = '已保存的镜头标题';
  await edit(draftShot, 'title', savedTitle);
  await page.click(`${draftShot} button[type="submit"]`);
  const savedDraft = await retry(async () => {
    const saved = await json(project);
    return saved.draft.shots[0].title === savedTitle && saved;
  }, '保存分镜标题', signal);
  await page.until(`!document.querySelector('#work-status').textContent`, '分镜保存结束');
  assert.equal(await browserConfirmation(page, navigate('preview')), false, '保存后切换工作区不再确认');
  await page.click(navigate('draft'));
  await page.click(firstShot);

  await edit(draftShot, 'title', '要取消的镜头改动');
  await browserConfirmation(page, cancel);
  assert.equal((await formState(draftShot, 'title')).value, savedTitle);
  assert.deepEqual(await json(project), savedDraft);
  assert.equal(await browserConfirmation(page, navigate('generation')), false, '取消分镜编辑后切换无需确认');

  const batch = await formState(batchForm, 'note', true);
  await page.click('[data-generation-action="add-shot"]');
  const expanded = await formState(batchForm, 'note', true);
  assert.deepEqual(expanded.segments, [...batch.segments, 'S03']);
  assert.equal(await browserConfirmation(page, navigate('overview'), false), true, '仅点击加入镜头也会记录未保存修改');
  assert.deepEqual(await formState(batchForm, 'note'), expanded);

  const unsavedNote = '本地尚未保存的备注';
  await edit(batchForm, 'note', unsavedNote);
  const newBatch = '[data-action="generation-new"]';
  assert.equal(await browserConfirmation(page, newBatch, false), true, '切换到新批次前确认');
  assert.deepEqual(await formState(batchForm, 'note'), { ...expanded, value: unsavedNote });
  assert.equal(await browserConfirmation(page, newBatch), true);
  assert.deepEqual(await formState(batchForm, 'note'), { unchangedNode: false, id: '', value: '', segments: [] });
  assert.equal(await browserConfirmation(page, '[data-action="generation-select"][data-id]'), false);
  assert.deepEqual(await formState(batchForm, 'note'), { ...batch, unchangedNode: false });
  assert.deepEqual(await json(project), savedDraft, '放弃未保存的加入镜头和备注后项目数据不变');

  const savedNote = '已保存的批次备注';
  await edit(batchForm, 'note', savedNote);
  const savedBatch = await saveGenerationBatch(page, project);
  assert.equal(savedBatch.note, savedNote);
  assert.equal(await browserConfirmation(page, navigate('overview')), false, '批次保存后无需确认');
  await page.click(navigate('generation'));
  await edit(batchForm, 'note', '要取消的批次备注');
  await browserConfirmation(page, cancel);
  assert.equal((await formState(batchForm, 'note')).value, savedNote);
  assert.equal(await browserConfirmation(page, navigate('overview')), false, '取消批次编辑后无需确认');
  assert.deepEqual((await json(project)).generation_batches, [savedBatch]);

  await page.click(navigate('preview'));
  await page.click(firstShot);
  const cue = `form[data-form="move-audio"][data-id="${initial.audio.find((item) => item.shot_id === 'S01').id}"]`;
  const beforeSeek = await formState(cue, 'offset');
  await edit(cue, 'offset', beforeSeek.value === '0' ? '0.25' : '0');
  const cueDraft = await formState(cue, 'offset', true);
  const seek = () => page.evaluate(`(() => {
    const slider = document.querySelector('#preview-seek');
    slider.valueAsNumber = ${initial.draft.shots[0].duration_frames};
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.equal(await browserConfirmation(page, seek, false), true, '预演跨镜定位前确认音频修改');
  assert.deepEqual(await formState(cue, 'offset'), cueDraft);
  assert.equal(await page.evaluate(`document.querySelector('#preview-shot').textContent`), 'S01');
  await edit(cue, 'offset', beforeSeek.value);
  const unloadAllowed = () => page.evaluate(`window.dispatchEvent(new Event('beforeunload', { cancelable: true }))`);
  assert.equal(await unloadAllowed(), true, '恢复原值后清除离开提示');
  assert.equal(await browserConfirmation(page, seek), false);
  await page.until(`document.querySelector('#preview-shot').textContent === 'S02'`, '恢复原值后可定位另一镜');

  await page.click(navigate('review'));
  await page.click(firstShot);
  const reviewForm = 'form[data-form=comment]';
  await edit(reviewForm, 'text', '尚未保存的审查意见');
  const opinion = await formState(reviewForm, 'text', true);
  const otherTake = '.take-button[aria-current=false]';
  assert.equal(await browserConfirmation(page, otherTake, false), true, '换版本前保护尚未保存的意见');
  assert.deepEqual(await formState(reviewForm, 'text'), opinion);
  await page.click(cancel);
  assert.equal(await browserConfirmation(page, otherTake), false);

  await page.click(navigate('overview'));
  const track = (await json(project)).custom_tracks[0];
  await page.click(`.overview-custom[data-track-id="${track.id}"] .overview-custom-label`);
  await page.click('.timeline-panel [data-action="timeline-custom-entry-add"]');
  await chooseTimelineImage(page, media.firstImage);
  const chosenFile = (remember = false) => page.evaluate(`(() => {
    const form = document.querySelector('[data-form=custom-entry]');
    const file = form.elements.file.files[0];
    if (${remember}) window.e2eNavigationFile = file;
    return { name: file?.name ?? null, same: file === window.e2eNavigationFile };
  })()`);
  assert.equal((await chosenFile(true)).name, basename(media.firstImage));
  assert.equal(await unloadAllowed(), false, '只选图片也触发浏览器离开提示');
  assert.equal(await browserConfirmation(page, navigate('draft'), false), true);
  assert.deepEqual(await chosenFile(), { name: basename(media.firstImage), same: true });
  const cancelTimeline = '.timeline-panel [data-action="timeline-cancel"]:not([hidden])';
  await page.click(cancelTimeline);
  assert.equal((await chosenFile()).name, null);
  assert.equal(await unloadAllowed(), true, '取消修改后移除浏览器离开提示');
  await closeTimeline(page);
}

async function verifyOverviewPosition(page, project) {
  const initial = await json(project);
  const [first, second, third] = initial.draft.shots;
  const ruler = '[data-timeline-ruler][role="slider"]';
  const output = '[data-overview-position]';
  const shotEditor = '.timeline-panel form[data-form="shot"]';
  const clip = (shot) => `.overview-clip[data-id="${shot.id}"]`;
  const position = () => page.evaluate(`(() => {
    const slider = document.querySelector(${JSON.stringify(ruler)});
    const output = document.querySelector(${JSON.stringify(output)});
    const form = document.querySelector(${JSON.stringify(shotEditor)});
    return {
      frame: Number(slider.getAttribute('aria-valuenow')),
      time: output.textContent.trim(),
      editorId: form?.dataset.id,
      sameForm: form === window.e2eOverviewEditor,
      title: form?.elements.title.value,
    };
  })()`);
  const draftTitle = '定位时保留的镜头编辑';
  await page.click(clip(first));
  await page.evaluate(`(() => {
    const form = document.querySelector(${JSON.stringify(shotEditor)});
    window.e2eOverviewEditor = form;
    form.elements.title.value = ${JSON.stringify(draftTitle)};
    form.elements.title.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const editor = { editorId: first.id, sameForm: true, title: draftTitle };
  const halfway = first.duration_frames + Math.floor(second.duration_frames / 2);
  const total = initial.draft.shots.reduce((frames, shot) => frames + shot.duration_frames, 0);
  const clickRuler = async () => {
    const point = await page.evaluate(`(() => {
      const track = document.querySelector(${JSON.stringify(ruler)});
      track.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const { left, top, width, height } = track.getBoundingClientRect();
      return { x: left + width * ${(halfway + 0.5) / total}, y: top + height / 2 };
    })()`);
    const click = { ...point, button: 'left', clickCount: 1 };
    await page.send('Input.dispatchMouseEvent', { ...click, type: 'mousePressed' });
    await page.send('Input.dispatchMouseEvent', { ...click, type: 'mouseReleased' });
  };
  assert.equal(await browserConfirmation(page, clickRuler, false), false, '点击标尺定位无需放弃编辑');
  assert.deepEqual(await position(), { frame: halfway, time: `00:02.250 · ${second.id}`, ...editor });

  await page.evaluate(`document.querySelector(${JSON.stringify(ruler)}).focus()`);
  const arrow = { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 };
  assert.equal(await browserConfirmation(page, async () => {
    await page.send('Input.dispatchKeyEvent', { ...arrow, type: 'keyDown' });
    await page.send('Input.dispatchKeyEvent', { ...arrow, type: 'keyUp' });
  }, false), false, '标尺键盘定位保留编辑');
  assert.deepEqual(await position(), { frame: halfway + 1, time: `00:02.292 · ${second.id}`, ...editor });

  const jump = () => page.evaluate(`(() => {
    const select = document.querySelector('#overview-shot-jump');
    select.value = ${JSON.stringify(third.id)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  assert.equal(await browserConfirmation(page, jump, false), false, '按镜号定位不关闭正在编辑的镜头');
  const jumped = await position();
  assert.deepEqual(jumped, { frame: first.duration_frames + second.duration_frames, time: `00:03.000 · ${third.id}`, ...editor });
  assert.equal(await page.evaluate(`Number(document.querySelector(${JSON.stringify(ruler)}).getAttribute('aria-valuemax'))`), total - 1);
  const cursorIsAligned = () => page.evaluate(`(() => {
    const track = document.querySelector(${JSON.stringify(ruler)}).getBoundingClientRect();
    const cursor = document.querySelector('[data-overview-cursor]').getBoundingClientRect();
    const expected = track.left + track.width * ${jumped.frame / total};
    return cursor.width > 0 && cursor.height >= track.height && Math.abs(cursor.left - expected) < 1;
  })()`);
  assert(await cursorIsAligned(), '定位线显示在所选帧');
  await page.click('[data-action="overview-zoom-in"]');
  assert(await cursorIsAligned(), '放大后定位线仍对应相同帧');
  assert.deepEqual(await position(), jumped);

  assert.equal(await browserConfirmation(page, clip(third), false), true, '直接打开另一镜头仍保护未保存的输入');
  assert.deepEqual(await position(), jumped);
  assert.equal(await browserConfirmation(page, clip(third)), true);
  assert.equal((await position()).editorId, third.id);
  assert.deepEqual(await json(project), initial, '定位及放弃编辑没有改写项目');
  await closeTimeline(page);
}

async function verifyAdjacentMarkers(page, project) {
  const current = await json(project);
  const [before, after] = current.draft.shots;
  const track = {
    id: 'boundary-check',
    title: '剪辑点检查',
    entries: [
      { id: 'before-cut', shot_id: before.id, offset_frames: before.duration_frames - 1, label: '前镜末帧', image_asset_id: null },
      { id: 'after-cut', shot_id: after.id, offset_frames: 0, label: '后镜首帧', image_asset_id: null },
    ],
  };
  await json(`${project}/changes`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expected_revision: current.revision,
      change: { type: 'set_custom_tracks', tracks: [...current.custom_tracks, track] } }),
  });
  await page.send('Page.reload');
  const row = '.overview-custom[data-track-id="boundary-check"]';
  const markers = `${row} .overview-point`;
  await page.until(`document.querySelectorAll(${JSON.stringify(markers)}).length === 2`, '载入切点两侧的相邻标记');
  const readAnchors = () => page.evaluate(`[...document.querySelectorAll(${JSON.stringify(markers)})]
    .map((button) => button.style.getPropertyValue('--start'))`);
  const anchors = await readAnchors();
  const points = `(() => [...document.querySelectorAll(${JSON.stringify(markers)})].map((button) => {
    const rect = button.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y)?.closest('.overview-custom-marker');
    return { id: button.dataset.itemId, x, y, hit: hit?.dataset.itemId };
  }))()`;
  const reveal = () => page.evaluate(`document.querySelector(${JSON.stringify(row)})
    .scrollIntoView({ block: 'center', inline: 'nearest' })`);
  const separatelyClickable = `(${points}).every(({ id, hit }) => id === hit)`;
  for (const width of [1360, 390]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: false });
    await reveal();
    await page.until(separatelyClickable, '全览时切点两侧的标记各自可点');
    assert.deepEqual(await readAnchors(), anchors);
  }
  await page.click('[data-action="overview-zoom-in"]');
  await reveal();
  await page.until(separatelyClickable, '窄屏放大后标记仍分别命中');
  const scroll = (await overviewZoom(page)).scroll;
  for (const entry of track.entries) {
    await reveal();
    const { x, y } = (await page.evaluate(points)).find(({ id }) => id === entry.id);
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    const open = await page.evaluate(`document.querySelector('form[data-form="custom-entry"]')?.dataset.entryId`);
    assert.equal(open, entry.id, '点击命中对应标注');
    assert.equal((await overviewZoom(page)).scroll, scroll);
    await closeTimeline(page);
  }
}

async function verifyEmptyPlanning(page, base, codex) {
  await page.send('Emulation.clearDeviceMetricsOverride');
  const project = await createProject(page, base, '.app-header [data-action="new-project"]', '第一镜之前的规划');
  const created = await json(project);
  assert.deepEqual(created.draft.shots, []);
  const enterOverview = () => page.click('[data-action="tab"][data-tab="overview"]');
  const openGroup = (kind) => page.click(`.overview-planning [data-action="timeline-open"][data-kind="${kind}"]`);
  const create = (kind) => page.click(`.timeline-panel [data-action="timeline-create"][data-kind="${kind}"]`);
  const openItem = (kind, id) => page.click(`.timeline-panel [data-action="timeline-open"][data-kind="${kind}"][data-id="${id}"]`);
  const field = (kind, name) => page.evaluate(`document.querySelector('.timeline-panel form[data-form="${kind}"]').elements.namedItem('${name}').value`);
  const locationName = '工作台旁';
  const sceneTitle = '整理资料';
  const characterName = '整理员';

  await enterOverview();
  await openGroup('locations');
  await create('location');
  const withLocation = await saveTimelineForm(page, project, 'new-entity', { name: locationName, description: '空工作台' });
  const [location] = withLocation.draft.locations;
  assert.equal(location.name, locationName);
  const callsBeforePlanningCheck = (await codex.calls()).length;
  const denied = await requestDraft(project, withLocation.revision);
  assert.equal(denied.status, 400);
  assert.match((await denied.json()).error, /项目已有草稿/);
  assert.equal((await codex.calls()).length, callsBeforePlanningCheck, '已有场景时在启动 Codex 前拒绝整套生成');
  assert.deepEqual(await json(project), withLocation);
  await closeTimeline(page);

  await openGroup('scenes');
  await create('scene');
  const withScene = await saveTimelineForm(page, project, 'new-scene', { title: sceneTitle, location_id: location.id, description: '检查桌面' });
  const [scene] = withScene.draft.scenes;
  assert.equal(scene.title, sceneTitle);
  assert.equal(scene.location_id, location.id);
  await closeTimeline(page);

  await openGroup('characters');
  await create('cast');
  const withCast = await saveTimelineForm(page, project, 'new-entity', { name: characterName, description: '负责整理资料' });
  const [character] = withCast.draft.characters;
  assert.equal(character.name, characterName);
  assert.deepEqual(withCast.draft.shots, []);
  await closeTimeline(page);
  await page.send('Page.reload');

  await enterOverview();
  await openGroup('locations');
  await openItem('location', location.id);
  assert.equal(await field('entity', 'name'), locationName);
  const locationDescription = '桌面补上一盏灯';
  const updatedLocation = await saveTimelineForm(page, project, 'entity', { description: locationDescription });
  assert.deepEqual(updatedLocation.draft.locations, [{ ...location, description: locationDescription }]);
  await closeTimeline(page);
  await openGroup('characters');
  await openItem('cast', character.id);
  assert.equal(await field('entity', 'name'), characterName);
  const characterDescription = '负责整理并记录资料';
  const updatedCast = await saveTimelineForm(page, project, 'entity', { description: characterDescription });
  assert.deepEqual(updatedCast.draft.characters, [{ ...character, description: characterDescription }]);
  await closeTimeline(page);
  await openGroup('scenes');
  await openItem('scene', scene.id);
  assert.equal(await field('scene', 'title'), sceneTitle);
  assert.equal(await field('scene', 'location_id'), location.id);
  const sceneDescription = '点亮桌面，摊开资料';
  const updatedScene = await saveTimelineForm(page, project, 'scene', { description: sceneDescription });
  assert.deepEqual(updatedScene.draft.scenes, [{ ...scene, description: sceneDescription }]);
  assert.deepEqual(updatedScene.draft.shots, []);

  await page.click(`.timeline-panel [data-action="add-shot"][data-scene="${scene.id}"]`);
  await page.until(`document.querySelector('.timeline-panel form[data-form="shot"]') && !document.querySelector('#work-status').textContent`, '从已有场次建立第一镜');
  assert.equal(await field('shot', 'scene_id'), scene.id);
  await page.click(`.timeline-panel input[name="character_ids"][value="${character.id}"]`);
  const saved = await saveTimelineForm(page, project, 'shot', { title: '点灯', action: '打开台灯' });
  assert.equal(saved.draft.shots.length, 1);
  assert.equal(saved.draft.shots[0].scene_id, scene.id);
  assert.deepEqual(saved.draft.shots[0].character_ids, [character.id]);
  await closeTimeline(page);
  await page.send('Page.reload');
  await page.until(`document.querySelector('.overview-clip[data-id="${saved.draft.shots[0].id}"]')?.textContent.includes('点灯')`, '重开项目后保留第一镜');
  assert.deepEqual(await json(project), saved);
}

async function verifyPreviewAudioWindow(page, base, media) {
  const project = await createProject(page, base, '.app-header [data-action="new-project"]', '预演音轨按播放位置加载');
  const { fps, revision } = await json(project);
  let item = await json(`${project}/changes`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      expected_revision: revision, change: { type: 'set_draft', draft: { ...draft, shots: [
        { ...draft.shots[0], duration_frames: fps * 30 },
        { ...draft.shots[1], duration_frames: fps * 1.5 },
        { ...shotFixture('S03', '核对完毕'), duration_frames: fps * 30 },
      ] } },
    }),
  });
  const upload = async (kind, name, bytes, shotId, offset = 0) => {
    const data = new FormData();
    data.set('kind', kind);
    data.set('file', new Blob([bytes]), name);
    data.set('expected_revision', String(item.revision));
    data.set('shot_id', shotId);
    if (kind === 'audio') data.set('offset_frames', String(offset * fps));
    const { project: updated, asset } = await json(`${project}/assets`, { method: 'POST', body: data });
    item = updated;
    return `${project}/media/${asset.id}`;
  };
  const wav = await readFile(media.audio);
  const audioUrls = {};
  for (const [name, shotId, offset] of [
    ['ended', 'S01', 0], ['overlap', 'S01', 29], ['current', 'S02', 0.5],
    ['broken', 'S02', 0.75], ['held', 'S02', 0], ['rolling', 'S03', 4.25], ['future', 'S03', 25],
  ]) audioUrls[name] = await upload('audio', `${name}.wav`, wav, shotId, offset);
  const middleImage = await upload('image', 'middle.png', await readFile(media.firstImage), 'S02');
  const lastImage = await upload('image', 'last.png', await readFile(media.secondImage), 'S03');

  await page.send('Page.reload');
  await page.until(`document.querySelector('.overview-clip[data-id="S03"]')`, '重开有三镜的预演项目');
  await page.click('[data-action="tab"][data-tab="preview"]');
  await page.evaluate(`(() => {
    const names = ${JSON.stringify(Object.fromEntries(Object.entries(audioUrls).map(([name, url]) => [url, name])))};
    const observed = window.e2ePreviewAudio = { requested: [], canceled: [], starts: [] };
    const fetchAudio = window.fetch;
    window.fetch = (input, options) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href).href;
      const name = names[url];
      if (!name) return fetchAudio(input, options);
      observed.requested.push({ name, frame: document.querySelector('#preview-seek').valueAsNumber });
      if (name === 'broken') return Promise.resolve(new Response(null, { status: 503 }));
      const signal = options?.signal ?? (input instanceof Request ? input.signal : undefined);
      return fetchAudio(input, options).catch((error) => {
        if (signal?.aborted) observed.canceled.push(name);
        throw error;
      });
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when, offset, played) {
      start.call(this, when, offset, played);
      observed.starts.push({ length: this.buffer.duration, offset, played });
    };
  })()`);

  const paused = new Map();
  const observePaused = ({ data }) => {
    const { method, params } = JSON.parse(data);
    if (method === 'Fetch.requestPaused') paused.set(params.request.url, params.requestId);
  };
  const seek = (seconds) => page.evaluate(`(() => {
    const control = document.querySelector('#preview-seek');
    control.valueAsNumber = ${seconds * fps};
    control.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const waitImage = (id, url) => page.until(`(() => {
    const image = document.querySelector('#preview-image');
    return image?.dataset.shot === '${id}' && image.src === ${JSON.stringify(url)} && image.naturalWidth === 160;
  })()`, `预演画面显示 ${id}`);
  page.socket.addEventListener('message', observePaused);
  try {
    await page.send('Fetch.enable', { patterns: ['held', 'rolling', 'future'].map((name) => ({ urlPattern: audioUrls[name] })) });
    await seek(30.5);
    await waitImage('S02', middleImage);
    assert.deepEqual(await page.evaluate('window.e2ePreviewAudio.requested'), []);
    const requestedAt = await page.evaluate('performance.now()');
    await page.click('#preview-play');
    await retry(() => paused.has(audioUrls.held), '暂停一个真实的起播音频请求', signal);
    const startedAt = await page.until(`document.querySelector('#preview-seek').valueAsNumber > ${30.5 * fps + 2}
      && document.querySelector('#preview-play').textContent === '暂停' && performance.now()`, '当前音频未完成请求时画面已开始播放');
    assert(startedAt - requestedAt < 2_000, '慢音轨保持挂起时应及时起播');
    await page.until(`document.querySelector('#notifications')?.textContent.includes('broken.wav')`, '以文件名提示读取失败的声音');
    const started = await page.until(`window.e2ePreviewAudio.starts.length >= 2 && window.e2ePreviewAudio`, '跨镜和当前音频都已排入播放');
    const initialRequests = started.requested.map(({ name }) => name);
    assert.deepEqual([...new Set(initialRequests.filter((name) => name !== 'rolling'))].sort(), ['broken', 'current', 'held', 'overlap']);
    const overlap = started.starts.find((sound) => sound.offset >= 1.45);
    const current = started.starts.find((sound) => sound.offset < 0.2);
    assert(overlap && overlap.offset < 1.7, '跨镜音频从已流逝的约 1.5 秒处接续');
    assert(current, '当前音频从开头附近播放');
    for (const sound of [overlap, current]) {
      assert.equal(sound.length, 2.5);
      assert(Math.abs(sound.offset + sound.played - sound.length) < 0.001, '保留音频原有的结束位置');
    }
    await retry(() => paused.has(audioUrls.rolling), '随着播放继续才请求进入预取范围的声音', signal);
    const rollingFrame = await page.evaluate(`window.e2ePreviewAudio.requested.find(({ name }) => name === 'rolling').frame`);
    assert(rollingFrame >= 30.75 * fps - 2, '未来声音随着滚动窗口进入约 5 秒的范围');
    await waitImage('S03', lastImage);
    assert(!paused.has(audioUrls.future), '远处音频未阻塞即时预演');

    await seek(32.5);
    await page.until(`['held', 'rolling'].every((name) => window.e2ePreviewAudio.canceled.includes(name))
      && document.querySelector('#preview-play').textContent === '播放'`, '拖动定位会取消前一轮的真实请求');
    assert.equal(await page.evaluate('window.e2ePreviewAudio.starts.length'), 2, '两个可用音轨各调度一次');
    await seek(56.25);
    await page.click('#preview-play');
    await retry(() => paused.has(audioUrls.future), '推进到窗口内才发出远处音频请求', signal);
    await page.click('#preview-play');
    await page.until(`window.e2ePreviewAudio.canceled.includes('future')
      && document.querySelector('#preview-play').textContent === '播放'`, '暂停取消刚开始加载的声音');
    assert.equal(await page.evaluate('window.e2ePreviewAudio.starts.length'), 2, '定位和暂停以后没有旧声音进入播放');

    paused.delete(audioUrls.future);
    await seek(56.25);
    await page.click('#preview-play');
    const requestId = await retry(() => paused.get(audioUrls.future), '重新播放时发出新的音频请求', signal);
    const resumedFrame = await page.until(`document.querySelector('#preview-seek').valueAsNumber >= ${57 * fps}
      && document.querySelector('#preview-seek').valueAsNumber`, '挂起的声音已晚于计划起点');
    await page.send('Fetch.continueRequest', { requestId });
    const late = await page.until(`window.e2ePreviewAudio.starts[2]`, '迟到的音频加入当前预演');
    const elapsed = resumedFrame / fps - 56.5;
    assert(late.offset >= elapsed - 1 / fps && late.offset < elapsed + 0.5, '迟到的声音从已流逝处接入');
    assert.equal(late.length, 2.5);
    assert(Math.abs(late.offset + late.played - late.length) < 0.001, '迟到接入保持声音原有结束位置');
    assert.equal(await page.evaluate(`window.e2ePreviewAudio.requested.some(({ name }) => name === 'ended')`), false, '已结束的声音始终没有下载');
    await page.click('#preview-play');
  } finally {
    page.socket.removeEventListener('message', observePaused);
    await page.send('Fetch.disable');
  }
}

async function run() {
  const directory = await mkdtemp(join(tmpdir(), 'director-console-e2e-'));
  const env = { ...process.env, TMPDIR: directory };
  const browserEnv = { ...env, XDG_CONFIG_HOME: join(directory, 'config'), XDG_CACHE_HOME: join(directory, 'cache') };
  let server;
  let browser;
  let page;
  try {
    const executable = await chromeExecutable();
    const media = await generateMedia(directory, env);
    const dataDir = join(directory, 'projects');
    const codex = await prepareFakeCodex(directory, env);
    server = launch(binary, ['--data-dir', dataDir, 'serve', '--port', '0'], codex.env);
    const base = await server.ready(/(http:\/\/127\.0\.0\.1:\d+)/, 'stdout', signal);
    const flags = ['--headless', '--disable-gpu', '--no-first-run', '--disable-breakpad',
      '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=0',
      `--user-data-dir=${join(directory, 'browser-profile')}`];
    if (process.getuid?.() === 0) flags.push('--no-sandbox');
    browser = launch(executable, [...flags, 'about:blank'], browserEnv);
    const browserDebugUrl = await browser.ready(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/\S+)/, 'stderr', signal);
    const tabs = await json(`http://${new URL(browserDebugUrl).host}/json/list`);
    const tab = tabs.find((entry) => entry.type === 'page');
    assert(tab?.webSocketDebuggerUrl, 'Chrome 没有打开测试标签页');
    page = new BrowserPage(tab.webSocketDebuggerUrl, signal);
    await page.connect();
    await verifyFileEntry(page);
    const project = await prepareProject(page, base, dataDir, codex);
    await verifyOverviewZoom(page);
    const alternateReference = await verifyPreview(page, media);
    await verifyReview(page, project, media, alternateReference);
    await verifyExport(page, project, directory, media, env);
    await verifyGenerationBatch(page, project);
    await verifyTimelineCrossEdit(page, project);
    await verifyCustomTrack(page, project, media);
    await verifyEditConflict(page, project, media);
    await verifyUnsavedNavigation(page, project, media);
    await verifyOverviewPosition(page, project);
    await verifyPinnedExport(page, browserDebugUrl, project, directory, media, env);
    await verifyAdjacentMarkers(page, project);
    const saved = await json(project);
    assert.equal(saved.assets.length, 8);
    await verifyEmptyPlanning(page, base, codex);
    await verifyPreviewAudioWindow(page, base, media);
    const downloadBrowser = new BrowserPage(browserDebugUrl, signal);
    try {
      await retry(() => downloadBrowser.socket.readyState === WebSocket.OPEN, '观察交剪下载事件', signal);
      await verifyReviewReadiness(page, base, directory, media, env, downloadBrowser);
    } finally {
      downloadBrowser.close();
    }
    await verifySharedBatchReview(page, base, directory, media, env);
    await verifyReviewFrameSteps(page, base, media);
    assert.deepEqual(page.exceptions, [], '浏览器运行异常');
  } finally {
    try {
      page?.close();
    } finally {
      const results = await Promise.allSettled([browser?.stop(), server?.stop()]);
      await rm(directory, { recursive: true, force: true, maxRetries: 4 });
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    }
  }
}

for (const [name, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(name, () => {
    process.exitCode = code;
    signals.abort(new Error(`收到 ${name}，正在清理端到端测试`));
  });
}

try {
  await run();
  signal.throwIfAborted();
  console.log('项目创建、一键草稿及重试、空总览规划、时间轴及自定义轨、主参考图、并发保存、离开编辑保护、生成批次及共用原片、有声预演及音轨加载、逐帧及画面批注、剪辑导出均通过浏览器端到端验收。临时项目及浏览器数据已清理。');
} catch (error) {
  console.error(signal.aborted ? signal.reason.message : error);
  process.exitCode ||= 1;
}
