import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const { chromium } = createRequire(process.env.RUNNER_TEMP + '/island/package.json')('playwright-core');
const browser = await chromium.launch({ channel: 'chrome', args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 820 }, timezoneId: 'UTC' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => {
    const listeners = new Map();
    const callbacks = new Map();
    let id = 0;
    const emit = (event, payload) => {
      for (const [key, item] of listeners) {
        if (item.event === event) callbacks.get(item.handler)?.({ event, id: key, payload });
      }
    };
    window.emit = emit;
    window.ipc = [];
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_, key) => listeners.delete(key) };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'island' }, currentWebview: { label: 'island' } },
      transformCallback: (callback) => { callbacks.set(++id, callback); return id; },
      unregisterCallback: (key) => callbacks.delete(key),
      invoke: async (command, params) => {
        if (command === 'plugin:event|listen') { listeners.set(++id, params); return id; }
        if (command === 'plugin:event|unlisten') { listeners.delete(params.eventId); return; }
        window.ipc.push([command, params]);
        if (command === 'get_island_enabled') return true;
        if (command === 'sample_island_monitor') return window.reading;
        if (command === 'get_island_options') return window.options;
        if (command === 'set_island_options') { window.options = params.options; return; }
        if (command === 'set_island_enabled') return params.enabled;
        return null;
      },
    };
    window.options = { width: 330, x: 50, y: 1, shape: 'capsule', lines: 1, expandedLines: 3,
      clickThrough: false, opacity: 75, idleClock: true, fontSize: 14, showCover: true,
      showWaveform: true, showTranslation: true, hoverExpand: true, calendarOnIdle: false,
      sundayFirst: false, hour12: false,
      monitor: { enabled:false, cpu:true, memory:true, network:true, gpu:false,
        app:true, top:false, count:3, interval:5, compact:'off', openFirst:false } };
    const rows = ['chrome','msedgewebview2','QuietMusic','VeryLongProcessNameThatWouldOverflowThePanel','Code'].map((name, i) =>
      ({pid: 12046 + i * 76, name, value: [24.1, 12.3, 7.2, 4.9, 0.1][i]}));
    window.reading = {warming:false,cpu:37.4,memory:{total:32 * 2**30,used:18 * 2**30},gpu:12.6,
      app:{cpu:0.3,memory:182 * 2**20,gpu:0.5},network:{down:4.5 * 2**20,up:266 * 1024},
      top:{cpu:rows,memory:rows.map(r => ({...r,value:r.value*2**25})),gpu:rows.slice(0,3)}};
  });
  const url = 'http://localhost:1420';
  const btn = (name) => page.getByRole('button', {name,exact:true});
  const shot = name => page.screenshot({ path:'qa-monitor-'+name+'.png', omitBackground:true });
  for(const [w,theme] of [[920,'light'],[390,'dark']]) {
    await page.setViewportSize({width:w,height:865});
    await page.goto(url + '/widgets-preview.html?'+theme);
    await page.getByRole('switch',{name:'开启系统监控'}).click();
    await page.getByRole('checkbox',{name:'GPU'}).check();
    await page.getByRole('checkbox',{name:'进程排行'}).check();
    await page.getByRole('radio',{name:'Top 5'}).click();
    await page.getByRole('combobox',{name:'收起时显示'}).selectOption('network');
    assert.equal(await btn('保存').count(),0);
    await page.waitForFunction(() => window.options.monitor.compact==='network' && window.options.monitor.top && window.options.monitor.count===5);
    await page.getByRole('heading',{name:'系统监控'}).evaluate(h=>h.scrollIntoView({block:'start'}));
    await page.mouse.move(0,0);
    assert(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
    await shot(theme);
  }
  await page.setViewportSize({width:260,height:48});
  await page.goto(url + '/island.html');
  await page.waitForFunction(() => window.ipc.some(([command, params])=>command==='island_action'&&params.action==='ready'));
  await page.evaluate(()=>{
    window.opts={...window.options,width:260,hoverExpand:false,monitor:{...window.options.monitor,enabled:true,top:true,gpu:true,compact:'network',count:5}};
    window.playback={title:'星光落在海面',artist:'合成演示',cover:null,live:false,status:'paused',canToggle:true,canSkip:true,positionMs:6000,durationMs:177000,locale:'zh-CN',reduceMotion:true};
    window.emit('island-playback', window.playback);
    window.emit('island-options', window.opts);
  });
  await page.locator('.island-micro .island-rates').waitFor();
  assert((await page.locator('.island-title').textContent()).includes(' - '));
  async function layout(name) {
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    await shot(name);
    const errors=await page.locator('.island,.island-head,.island-monitor,.island-app-stat,.island-app-stat > div,.island-gauge,.island-rank-head,.island-rank-list,.island-actions,.island-compact-lines,.island-rates').evaluateAll(items=>items.flatMap(node=>{
      const {top,bottom,left,right}=node.getBoundingClientRect();
      return top>=-1 && bottom<=innerHeight+1 && left>=-1 && right<=innerWidth+1 && node.scrollWidth<=node.clientWidth+1 && node.scrollHeight<=node.clientHeight+1 ? [] : [[node.className,top,bottom,left,right,node.scrollWidth,node.clientWidth,node.scrollHeight,node.clientHeight]];
    }));
    assert.deepEqual(errors,[],name+' '+JSON.stringify(errors));
  }
  await layout('compact');
  await btn('展开灵动岛').click();
  await page.setViewportSize({width:400,height:168});
  await btn('系统监控').click();
  await page.setViewportSize({width:400,height:439});
  await page.getByText('msedgewebview2').waitFor();
  await page.mouse.move(0,0);
  await layout('cpu');
  assert.equal(await page.locator('.island-rank-list li').count(),5);
  await btn('内存').click();
  await layout('memory');
  await btn('GPU').click();
  assert.equal(await page.locator('.island-rank-list li').count(),3);
  await page.evaluate(()=>{
    window.emit('island-playback',{...window.playback,locale:'en-US',status:'playing',lyric:{current:'test lyric'}});
    window.reading={...window.reading,gpu:null,app:{...window.reading.app,gpu:null},top:{...window.reading.top,gpu:[]}};
    window.emit('island-options',{...window.opts,monitor:{...window.opts.monitor,interval:10}});
  });
  await page.locator('.island-gauge[data-metric="gpu"] strong[data-missing=true]').waitFor();
  await btn('GPU').click();
  await layout('english');
  await page.evaluate(()=>window.emit('island-options',{...window.opts,monitor:{...window.opts.monitor,network:false,app:false,gpu:false,top:false,cpu:false}}));
  await page.setViewportSize({width:400,height:194});
  await page.locator('.island-ranking').waitFor({state:'detached'});
  await layout('single');
  await page.evaluate(()=>window.emit('island-options',window.options));
  await page.locator('.island-monitor').waitFor({state:'detached'});
  assert.deepEqual(errors,[]);
} catch(error) {
  console.log('::error::' + String(error).slice(0, 580).replaceAll('\n',' '));
  throw error;
} finally {
  await browser.close();
}
