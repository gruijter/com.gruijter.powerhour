/* eslint-disable no-console, max-len, global-require, import/no-dynamic-require, no-await-in-loop, no-promise-executor-return, no-restricted-syntax, @typescript-eslint/no-floating-promises, @typescript-eslint/no-misused-promises, homey-app/global-timers */
/* global WebSocket */

'use strict';

// usage: node walk.js script.json  → per step a text dump (+ optional png)
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.WALK_PORT) || 8790;
const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DUMP = `(() => {
  const vis = (e) => { const r = e.getBoundingClientRect(); return e.offsetParent !== null && r.height > 0; };
  const out = ['== ' + (window.__titleText || '')];
  const seen = new Set();
  document.querySelectorAll('form *').forEach((e) => {
    const vv = e.matches('input[type=checkbox],input[type=radio]') ? vis(e.closest('label')) : vis(e); if (!vv || e.closest('.pbth-nav')) return;
    let line = null;
    if (e.matches('input[type=checkbox]')) { const t = e.closest('label') && e.closest('label').querySelector('.homey-form-checkbox-text'); line = '[' + (e.checked ? 'x' : ' ') + '] ' + (t ? t.textContent : e.id); }
    else if (e.matches('input[type=radio]')) { const t = e.closest('label').querySelector('.homey-form-radio-text'); line = '(' + (e.checked ? '*' : ' ') + ') ' + t.textContent; }
    else if (e.matches('input[type=checkbox] ~ *, input[type=radio] ~ *')) return;
    else if (e.matches('input')) line = '  <' + e.id + ': "' + e.value + '"' + (e.placeholder ? ' ph=' + e.placeholder : '') + '>';
    else if (e.matches('select')) line = '  <' + (e.id || 'select') + ': ' + (e.selectedOptions[0] ? e.selectedOptions[0].textContent : '') + ' | ' + [...e.options].map((o) => o.textContent).join(' / ') + '>';
    else if (e.matches('button')) line = '  [btn ' + e.textContent.trim() + ']';
    else if (e.matches('label.homey-form-label, p, span.homey-form-label, legend') && e.children.length === 0) line = (e.matches('.homey-subtitle') ? '  ~ ' : '') + e.textContent;
    else if (e.matches('span') && e.children.length === 0 && !e.closest('button') && !e.closest('label.homey-form-checkbox,label.homey-form-radio') && e.textContent.trim()) line = '  ' + e.textContent;
    if (line && !seen.has(e)) { seen.add(e); out.push(line); }
  });
  out.push('NAV: ' + ((window.__nav('back') && window.__nav('back').style.visibility === 'hidden') ? '' : '[Prev] ') + '[' + (window.__nav('nextText') ? window.__nav('nextText').textContent : '') + ']');
  if (window.__log.length) out.push('LOG: ' + window.__log.join(' | '));
  return out.join('\\n');
})()`;

const CHECK = `(() => {
  const vis = (e) => e.offsetParent !== null && e.getBoundingClientRect().height > 0;
  const out = [];
  const form = document.querySelector('form');
  const stepEl = [...form.querySelectorAll('[data-step]')].find((s) => vis(s)) || form;
  const ctrl = (b) => [...b.querySelectorAll('input:not([type=hidden]), select, textarea, button')].some((c) => (c.type === 'checkbox' || c.type === 'radio') ? vis(c.closest('label')) : vis(c));
  document.querySelectorAll('.homey-form-group').forEach((g) => {
    if (!vis(g) || g.closest('.pbth-nav')) return;
    const l = g.querySelector('.homey-form-label');
    if (l && vis(l) && !ctrl(g)) out.push('LABEL WITHOUT CONTROL: ' + l.textContent);
  });
  const blocks = [...stepEl.querySelectorAll('*')].filter((e) => vis(e) && e.parentNode && (e.parentNode === stepEl || (e.parentNode.id && e.parentNode.parentNode === stepEl)) && e.tagName !== 'LEGEND' && e.tagName !== 'DIV' || (vis(e) && e.matches('.homey-form-group, .homey-form-checkbox-set') && e.parentNode.parentNode === stepEl));
  const last = blocks.filter((b) => !b.id || !b.id.endsWith('Now')).pop();
    if (last && last.matches('p.homey-form-label')) out.push('TITLE AT PAGE END: ' + last.textContent);
  const r = form.getBoundingClientRect();
  if (r.bottom > window.innerHeight + 5 && !(blocks.length === 1)) out.push('PAGE TALLER THAN SCREEN');
  const lg = stepEl.querySelector('legend');
  if (!stepEl.innerText.replace(lg ? lg.innerText : '', '').trim()) out.push('EMPTY PAGE');
  return out.join('\\n');
})()`;

(async () => {
  const script = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  if (script.preset && script.preset.file) script.preset.file = path.resolve(script.preset.file);
  const port = PORT + 510;
  const chrome = spawn('google-chrome', ['--headless=new', `--remote-debugging-port=${port}`, '--window-size=390,760', '--hide-scrollbars',
    `--user-data-dir=${require('os').tmpdir()}/view-walk-${port}`, 'about:blank'], { stdio: 'ignore' });
  let ws;
  for (let i = 0; i < 50; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const pageT = list.find((t) => t.type === 'page');
      if (pageT) {
        ws = new WebSocket(pageT.webSocketDebuggerUrl); break;
      }
    } catch { /* wait */ }
    await sleep(200);
  }
  await new Promise((r) => {
    ws.onopen = r;
  });
  let id = 0;
  const pending = {};
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data); if (d.id && pending[d.id]) {
      pending[d.id](d); delete pending[d.id];
    }
  };
  const send = (method, params = {}) => new Promise((r) => {
    id += 1; pending[id] = r; ws.send(JSON.stringify({ id, method, params }));
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) return `EXC ${JSON.stringify(r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description)}`;
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: script.height || 700, screenWidth: 390, screenHeight: (script.height || 700) + 140, deviceScaleFactor: 1, mobile: true,
  });
  const name = path.basename(process.argv[2], '.json');
  const q = new URLSearchParams({
    lang: script.lang || 'en', mode: script.mode || 'pair', driver: script.driver || 'price', view: script.view || 'setup', preset: JSON.stringify(script.preset || {}), ...(script.preset && script.preset.file ? { file: script.preset.file } : {}),
  });
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/view?${q}` });
  for (let i = 0; i < 50; i += 1) {
    if (await ev('!!window.__ready')) break; await sleep(200);
  }
  await sleep(800);
  let n = 0;
  const log = [];
  const shot = async () => {
    n += 1;
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, `${name}_${n}.png`), Buffer.from(r.result.data, 'base64'));
  };
  const HELP = `
    window.__nav = (n) => document.getElementById(n) || document.querySelector('form [data-part="' + n + '"]') || document.getElementById('start' + n[0].toUpperCase() + n.slice(1));
    window.__q = (t) => { const all=[...document.querySelectorAll('form label, form button, form option')]; return all.find((e)=>e.offsetParent!==null && e.textContent.trim()===t) || all.find((e)=>e.offsetParent!==null && e.textContent.includes(t)); };
  `;
  await ev(HELP);
  for (const a of script.steps) {
    if (a.dump) log.push(await ev(DUMP));
    if (a.shot) await shot();
    if (a.click) {
      const r = await ev(`(()=>{const e=window.__q(${JSON.stringify(a.click)}); if(!e) return 'NOTFOUND ${a.click}'; e.click(); return 'ok';})()`);
      if (r !== 'ok') log.push(`!! ${r}`);
    }
    if (a.next) await ev('window.__nav(\'next\').click()');
    if (a.back) await ev('window.__nav(\'back\').click()');
    if (a.set) {
      const [fid, val] = a.set;
      const r = await ev(`(()=>{const e=document.getElementById('set_${fid}'); if(!e) return 'NOFIELD ${fid}'; if(e.type==='checkbox'){e.checked=${JSON.stringify(val)};} else e.value=${JSON.stringify(val)}; e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'ok';})()`);
      if (r !== 'ok') log.push(`!! ${r}`);
    }
    if (a.select) {
      const [fid, text] = a.select;
      const r = await ev(`(()=>{const e=document.getElementById('set_${fid}'); if(!e) return 'NOFIELD'; const o=[...e.options].find((x)=>x.textContent.includes(${JSON.stringify(text)})); if(!o) return 'NOOPT'; e.value=o.value; e.dispatchEvent(new Event('change',{bubbles:true})); return 'ok';})()`);
      if (r !== 'ok') log.push(`!! select ${fid} ${text}: ${r}`);
    }
    if (a.walk) {
      for (let k = 0; k < (script.max || 25); k += 1) {
        if (a.walk === 'all') {
          await ev('[...document.querySelectorAll(\'input[type=checkbox]\')].filter((c) => c.closest(\'label\').offsetParent && !c.checked && !/show_advanced|marketFloor|holidays/.test(c.id)).forEach((c) => c.click())');
          await sleep(900);
        }
        const check = await ev(CHECK);
        log.push(await ev(DUMP));
        if (check) log.push(`!! CHECK ${check}`);
        const logNow = await ev('window.__log.join()');
        if (logNow.match(/DONE|VIEW|SAVED/)) break;
        if ((logNow.match(/ALERT/g) || []).length > 1) break;
        await ev('window.__nav(\'next\').click()');
        await sleep(900);
      }
    }
    if (a.eval) log.push(`eval: ${JSON.stringify(await ev(a.eval))}`);
    await sleep(a.wait || 700);
    if (a.label) log.push(`-- ${a.label}`);
  }
  const seen = log.join('\n');
  (script.expect || []).filter((t) => !seen.includes(t)).forEach((t) => log.push(`!! EXPECT missing: ${t}`));
  (script.absent || []).filter((t) => seen.includes(t)).forEach((t) => log.push(`!! ABSENT shown: ${t}`));
  const last = await (await fetch(`http://127.0.0.1:${PORT}/lastset`)).text();
  if (last !== 'null') log.push(`REPAIR SET: ${last}`);
  console.log(log.join('\n\n'));
  ws.close();
  await new Promise((resolve) => {
    chrome.once('exit', resolve);
    chrome.kill();
  });
})();
