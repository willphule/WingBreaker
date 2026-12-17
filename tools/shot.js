// Screenshots of a mission for eyeballing a change. Needs Playwright with Chromium.
//   node tools/shot.js <outDir> [mission] [extra query]      e.g. node tools/shot.js shots canyon gl=0
// Flies for a while holding fire, then jumps to the boss. Prints any console errors.
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const out = path.resolve(process.argv[2] || 'shots');
const id = process.argv[3] || 'canyon';
const extra = process.argv[4] ? '&' + process.argv[4] : '';
const tag = process.argv[5] || (extra.includes('gl=0') ? '2d' : '3d');
const url = 'file://' + path.resolve(__dirname, '..', 'index.html').split(path.sep).join('/') +`?mission=${id}${extra}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ args: ['--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if ((m.type() === 'error' || m.type() === 'warning') && !/fonts\.g|ERR_|Failed to load resource/.test(m.text())) errors.push(m.type() + ': ' + m.text());
  });
  await page.goto(url);
  await wait(800);
  const info = await page.evaluate(() => {
    const r = G.gl3d && G.gl3d.r;
    const gl = r && r.r.getContext();
    const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
    return { gl: !!(G.mode && G.mode.gl), gpu: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null };
  });
  console.log(JSON.stringify(info));
  const snap = (name) => page.screenshot({ path: path.join(out, `${id}-${tag}-${name}.png`) });
  await page.keyboard.down('Space');
  await wait(4500);
  await snap('1-start');
  await page.keyboard.down('ArrowLeft');
  await wait(700);
  await snap('2-bank');
  await page.keyboard.up('ArrowLeft');
  await wait(6000);
  await snap('3-fight');
  await wait(5000);
  await snap('4-fight');
  const t0 = Date.now();
  const frames = await page.evaluate(() => new Promise((res) => {
    let n = 0;
    const t = performance.now();
    const f = () => (performance.now() - t < 1000 ? (n++, requestAnimationFrame(f)) : res(n));
    requestAnimationFrame(f);
  }));
  console.log('frames in 1 s:', frames, `(${Date.now() - t0} ms)`);
  await page.evaluate(() => {
    const f = G.mode;
    const i = f.script.findIndex((e) => e.kind === 'boss');
    f.si = i;
    f.lt = f.script[i].t;
  });
  await wait(6500);
  await snap('5-boss');
  await page.keyboard.up('Space');
  await browser.close();
  console.log(errors.length ? errors.slice(0, 12).join('\n') : 'no console errors');
})();
