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
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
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
        if (command === 'source_state') return window.pluginState;
        if (command === 'source_plugin_catalog') return {plugins: params.url ? [] : window.pluginEntries};
        if (command === 'official_site_url') return 'https://example.org';
        if (command === 'plugin:event|emit_to' && params.event === 'source-engine-request') {
          const { requestId } = params.payload;
          queueMicrotask(() => emit('source-engine-response', { requestId, phase: 'ready', result: '{"fallback":[]}' }));
          return;
        }
        if (command === 'get_file_association_state') return {supported:true, registered:true, defaultExtensions:[]};
        if (command === 'get_uri_scheme_state') return {supported:true,registered:true,example:'quietmusic://play?source=demo&id=9507'};
        if (command === 'get_cache_dir' || command === 'get_download_dir' || command === 'subtitle_model_directory') return 'C:/Users/Example/Music/A collection with a long path/QuietMusic/Downloads';
        if (command === 'audio_cache_stats') return {totalBytes:201600000,fileCount:33,webBytes:15204330,webCount:15};
        if (command === 'get_log_config') return {dir:'C:/Users/Example/AppData/Roaming/QuietMusic/logs', enabled:true};
        if (command === 'autostart_state' || command === 'get_local_first') return true;
        if (command === 'get_setting') return null;
        if (command === 'get_playback_state') return {speed:1};
        if (command === 'list_output_devices') return ['扬声器 (Realtek High Definition Audio)', 'USB Headphones'];
        if (command === 'get_output_mode') return 'shared';
        if (command === 'get_net_config') return {proxyMode:'custom', proxyUrl:'https://example.org', sourceTimeoutMs:15000};
        if (command === 'get_download_concurrency') return 3;
        if (command === 'get_fx_state') return {loudnorm:true, eq:{enabled:true,preampDb:0,gainsDb:[1,2,3,1,0,2,3,2,1,0]},spectrum:true,fade:{enabled:true,durationMs:500},replayGain:"off",pitchSemitones:0};
        if (command === 'get_app_version') return {versionName:'3.1.2',versionCode:312};
        if (command === 'get_app_paths') return {portable:false,dataRoot:'C:/Users/Example/AppData/Roaming/QuietMusic'};
        if (command === 'podcast_whisper_status') return {ready:false};
        if (command === 'live_subtitles_model_status') return {installed:true,engineReady:true};
        if (command === 'get_desktop_lyric_state') return {visible:true,locked:false,x:10,y:50,width:740,height:144,alwaysOnTop:true,fontFamily:'',fontSize:34,fontWeight:600,letterSpacing:1,lineGap:1.25,gradient:['#729cff','#2c74ff'],inactiveColor:'#999999',opacity:1,stroke:true,strokeWidth:2,shadow:true,backgroundMode:'mask',backgroundColor:'#1f1f1f',backgroundOpacity:0.5,borderRadius:8,align:'center',lineMode:'two-lines'};
        if (command === 'list_shortcuts') return ['play_pause','previous','next','volume_up','volume_down','mute','desktop_lyric','lock_lyric','island_panel'].map((id,i)=>({id,accelerator:'Ctrl+Alt+'+'PBNWSTKLI'[i],enabled:i%2===0,conflict:false}));
        if (command === 'list_dislikes') return [{id:1,kind:'singer',nameRaw:'示例歌手',nameNorm:'sample'},{id:2,kind:'song',nameRaw:'原声音乐',nameNorm:'sample-song',singerRaw:'示例歌手'}];
        return null;
      },
    };
    window.options = { width: 330, expandedWidth: 440, matchCompact: false, scrollLyrics: true, x: 50, y: 1, shape: 'capsule', lines: 1, expandedLines: 3,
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
  const url = 'http://localhost:1420/widgets-preview.html?section=';
  const problems = [];
  const report = err => {
    const issue = String(err).replace(/\s+/g, ' ').slice(0,600);
    problems.push(issue); console.log('::error::'+issue);
  };
  await page.route('**/*', route => new URL(route.request().url()).hostname === 'localhost' ? route.continue() : route.abort());
  const check = async name => {
    await page.locator('[data-settings-surface]').first().waitFor({timeout:5000});
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(320);
    const layout = await page.evaluate(()=>{
      const failures = [];
      const nodes = ['html','body','main','[data-settings-surface]','[data-setting-row]','[data-setting-row] > *','[data-settings-surface] > header','main .overflow-y-auto'];
      for(const el of document.querySelectorAll(nodes.join(','))) {
        const r = el.getBoundingClientRect();
        if (!r.width) continue;
        if(r.right > innerWidth+1 || r.left < -1 || el.scrollWidth > el.clientWidth+2 && !['hidden','clip','auto'].includes(getComputedStyle(el).overflowX)) {
          failures.push([el.tagName,el.innerText.slice(0,30),r.x,r.width,el.scrollWidth,el.clientWidth]);
        }
      }
      return failures;
    });
    await page.screenshot({path:'qa-monitor-'+name+'.png'});
    if(layout.length) report(name+' layout '+JSON.stringify(layout.slice(0,4)));
    if(errors.length) report(name+' '+errors.splice(0).join(', '));
  };
  for (const [w,theme] of [[1000,'light'],[390,'dark'],[720,'english']]) {
    await page.setViewportSize({width:w,height:865});
    for (const section of ['general','desktop-lyric','island','playback','player-bar','sound','download','network','ai','dislike','source-package','shortcut','about','appearance']) {
      const name = theme+'-'+section;
      errors.length=0;
      try {
        await page.goto(url+section+'&'+theme);
        await check(name);
        if(section==='ai') {
          await page.locator('#ai-tab-subtitle').click();
          await page.locator('#ai-panel-subtitle').waitFor();
          await check(theme+'-subtitle');
        }
        if(section==='island' && w===1000){
          const monitor = page.getByRole('switch',{name:'开启系统监控'});
          await monitor.click();
          await page.getByRole('checkbox',{name:'GPU'}).check();
          await page.getByRole('checkbox',{name:'进程排行'}).check();
          await check('monitor-options');
          const slider = page.getByRole('slider',{name:'收起宽度',exact:true});
          await slider.focus();
          await slider.press('ArrowRight');
          await page.waitForFunction(()=>window.options.width>330 && window.options.monitor.gpu && window.options.monitor.top);
          const width = await slider.inputValue();
          assert.equal(await page.getByRole('button',{name:'保存',exact:true}).count(),0);
          const field = page.getByRole('searchbox');
          await field.fill('音频输出设备');
          await field.press('Enter');
          await page.locator('[data-setting-title="音频输出设备"][class*="bg-primary/10"]').waitFor();
          await page.locator('nav').getByText('灵动岛',{exact:true}).click();
          await page.getByRole('checkbox',{name:'进程排行'}).waitFor();
          assert.equal(await slider.inputValue(),width);
          assert.ok(await page.getByRole('checkbox',{name:'GPU'}).isChecked());
        }
      } catch(e){
        report(name+' '+errors.join('|')+' '+e.message);
        await page.screenshot({path:'qa-monitor-'+name+'-failure.png'}).catch(()=>{});
      }
    }
  }
  assert.deepEqual(problems, []);
} catch (e) {
  console.log('::error::'+String(e).slice(0,400));
  throw e;
} finally {
  await browser.close();
}
