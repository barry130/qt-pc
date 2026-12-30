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
    const songs = Array.from({length:20},(_,i)=>({
      platform:"wyy",id:"demo"+i,picUrl:"",title:["山间的风","微光","晴空","再见夏天","远方的信","昨日晴空","星河","一程"][i%8]+(i>=8?' '+i:''),singer:"示例歌手",album:"合成",duration:123000,
    }));
    const playlists = songs.map((s,i)=>({platform:"wyy",id:s.id,name:["周末轻听","窗外雨声","午后漫步","晚风海岸","星夜","浪漫和弦","片刻宁静","清晨"][i%8]+(i>=8?' '+i:''),picUrl:"",playCount:i%2===1?0:35891}));
    const charts = songs.slice(0,10).map((s,i)=>({platform:"wyy",id:s.id,name:["流行榜","新歌榜","原创榜","人气榜","飙升榜","音乐榜","民谣榜","摇滚榜","现场榜","经典榜"][i],picUrl:""}));
    const jobs = Object.create(null);
    const wait = (key,data)=>()=>new Promise((resolve,reject)=>{ jobs[key] = result => result ? resolve(data) : reject(new Error('offline')); });
    window.resolveDemo = (key,ok=true)=>jobs[key](ok);
    window.homeDemo = {getLatestSongs: wait('latest',songs),getRecommendations: wait('lists',playlists),getCharts: wait('charts',charts),getChartDetail:async()=>songs};
    const label = location.pathname.endsWith('/island.html') ? 'island' : 'main';
    window.ipc = [];
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_, key) => listeners.delete(key) };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label }, currentWebview: { label } },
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
          await page.getByRole('radio',{name:'Top 5'}).click();
          await page.getByRole('combobox',{name:'收起时显示'}).selectOption('network');
          await page.waitForFunction(()=>window.options.monitor.compact==='network' && window.options.monitor.count===5);
          await page.getByRole('heading',{name:'系统监控'}).evaluate(el=>el.scrollIntoView({block:'center'}));
          await page.mouse.move(0,0);
          await check('monitor-options');
          await page.getByRole('radiogroup',{name:'收起时的歌词行数'}).getByRole('radio',{name:'2'}).click();
          await page.waitForFunction(()=>window.options.lines===2&&window.options.expandedLines===3);
          const expandedWidth = page.getByRole('slider',{name:'展开宽度',exact:true});
          const sync = page.getByRole('switch',{name:'展开时沿用收起宽度和行数'});
          await sync.click();
          await page.waitForFunction(()=>window.options.matchCompact);
          assert.equal(await expandedWidth.inputValue(),'330');
          assert(await expandedWidth.isDisabled());
          await sync.click();
          await page.waitForFunction(()=>!window.options.matchCompact);
          assert.equal(await expandedWidth.inputValue(),'440');
          assert(await expandedWidth.isEnabled());
          await page.getByRole('heading',{name:'歌词',exact:true}).evaluate(el=>el.scrollIntoView({block:'start'}));
          await check('lyrics-options');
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
  const snap = name => page.screenshot({ path:'qa-monitor-'+name+'.png', omitBackground:true });
  const sizes = () => page.locator('section[style*="order"]').evaluateAll(nodes => nodes.map(el => {
    const r=el.getBoundingClientRect();
    return [el.querySelector('h2')?.textContent,r.top,r.height,el.scrollWidth-el.clientWidth];
  }));
  for(const [w,theme] of [[1000,'light'],[390,'dark'],[1260,'codex'],[745,'english']]) {
    const name='home-'+theme;
    try {
      errors.length=0;
      await page.setViewportSize({width:w,height:950});
      await page.mouse.move(0,0);
      await page.emulateMedia({reducedMotion:theme==='dark'?'reduce':'no-preference'});
      await page.goto(url+'discover&'+theme);
      await page.waitForFunction(()=>document.querySelectorAll('section[style*="order"] .sr-only[role="status"]').length===3);
      await page.evaluate(()=>document.fonts.ready);
      await page.waitForTimeout(320);
      const before=await sizes();
      assert.equal(before.length,3);
      if(theme==='dark') assert.equal(await page.locator("section[style*='order']").evaluateAll(items=>items.flatMap(el=>el.getAnimations({subtree:true})).length),0);
      await snap(name+'-loading');
      await page.evaluate(()=>{window.resolveDemo('charts');window.resolveDemo('latest');});
      await page.getByText('山间的风',{exact:true}).first().waitFor();
      if(theme==='light') {
        await page.evaluate(()=>window.resolveDemo('lists',false));
        await page.getByText('推荐歌单加载失败').waitFor();
        await snap(name+'-retry');
        await page.getByRole('button',{name:'重试',exact:true}).click();
        await page.getByText('正在加载歌单…').waitFor({state:'attached'});
      }
      await page.evaluate(()=>window.resolveDemo('lists'));
      await page.getByText('周末轻听',{exact:true}).first().waitFor();
      await page.getByRole('button',{name:'查看榜单 流行榜'}).waitFor();
      await page.waitForTimeout(400);
      const after=await sizes();
      await snap(name+'-loaded');
      console.log('::notice::'+name+' '+JSON.stringify({before,after}));
      if(after.length!==3||!before.every((item,i)=>after[i][0]===item[0]&&Math.abs(item[1]-after[i][1])<=0.1&&Math.abs(item[2]-after[i][2])<=0.1&&after[i][3]<=1)) report(name+' position shift '+JSON.stringify({before,after}));
      if(theme==='light') {
        await page.getByRole('button',{name:'刷新榜单'}).click();
        await page.waitForTimeout(250);
        assert.equal(await page.getByRole('button',{name:'查看榜单 流行榜'}).count(),1);
        assert.equal(await page.locator("section[style*='order'] .sr-only[role='status']").count(),0);
        await page.evaluate(()=>window.resolveDemo('charts'));
      }
      assert.deepEqual(errors,[]);
    } catch(e) {
      report(name+' '+errors.join('|')+' '+e.message);
      await snap(name+'-problem').catch(()=>{});
    }
  }
  await page.emulateMedia({reducedMotion:'no-preference'});
  const btn = name=>page.getByRole('button',{name,exact:true});
  const initIsland = async () => {
    errors.length=0;
    await page.setViewportSize({width:260,height:48});
    await page.goto('http://localhost:1420/island.html');
    await page.waitForFunction(() => window.ipc.some(([command, params])=>command==='island_action'&&params.action==='ready'));
    await page.evaluate(()=>{
      window.opts={...window.options,width:260,expandedWidth:440,hoverExpand:false,monitor:{...window.options.monitor,enabled:true,top:true,gpu:true,count:5}};
      window.verse={previous:'傍晚的云正越过山丘',current:'沿着漫长的海岸线走向远处的灯塔直到星光慢慢铺满整片大海',next:'风停在你的肩膀',translation:'Under a sky of stars',timeMs:5000,remainingMs:5600};
      window.playback={title:'星光落在海面',artist:'示例歌手',cover:null,live:false,status:'paused',lyric:window.verse,canToggle:true,canSkip:true,positionMs:6000,durationMs:177000,locale:'zh-CN',reduceMotion:false};
      window.emit('island-playback', window.playback);
      window.emit('island-options', window.opts);
    });
    await page.locator('.island-title').waitFor();
    await page.evaluate(()=>document.fonts.ready);
  };
  const opts = async patch=>page.evaluate(delta=>{
    window.opts={...window.opts,...delta};
    window.emit('island-options',window.opts);
  },patch);
  const play = async patch=>page.evaluate(delta=>{
    window.playback={...window.playback,...delta};
    window.emit('island-playback',window.playback);
  },patch);
  const screenAt = async (width,height,name) => {
    await page.setViewportSize({width,height});
    await page.mouse.move(0,0);
    await page.waitForTimeout(360);
    await snap('lyrics-'+name);
    const bad=await page.locator('.island,.island-compact-lines,.island-head,.island-lyrics,.island-verse,.island-actions,.island-progress,.island-actions button,.island-month,.island-days,.island-toggle,.island-rank-list,.island-app-stat,.island-gauge').evaluateAll(items=>items.flatMap(node=>{
      const {top,bottom,left,right}=node.getBoundingClientRect();
      return top>=-1 && bottom<=innerHeight+1 && left>=-1 && right<=innerWidth+1 && (node.classList.contains('island-verse')||node.scrollWidth<=node.clientWidth+1) && node.scrollHeight<=node.clientHeight+1 ? [] : [[node.className,top,bottom,left,right,node.scrollWidth,node.clientWidth,node.scrollHeight,node.clientHeight]];
    }));
    if(bad.length)report('island layout '+name+JSON.stringify(bad));
  };
  try {
    await initIsland();
    assert.equal((await page.locator('.island-title').innerText()).trim(),'星光落在海面 - 示例歌手');
    await play({status:'playing'});
    const verse = page.locator('.island-verse strong');
    const overflowing=page.locator('.island-verse[data-scroll=true] strong');
    await overflowing.waitFor();
    await screenAt(260,48,'compact1');
    assert.equal(await page.evaluate(()=>window.ipc.filter(([cmd])=>cmd==='sample_island_monitor').length),0);
    const movement = await overflowing.evaluate(el=>{
      const a=el.getAnimations()[0];
      const bounds=el.parentElement.getBoundingClientRect();
      if(!a)return {name:getComputedStyle(el).animationName};
      a.pause(); a.currentTime=0;
      const first=el.getBoundingClientRect().left-bounds.left;
      a.finish();
      const last=bounds.right-el.getBoundingClientRect().right;
      window.previous=el;
      return {name:getComputedStyle(el).animationName, length:a.effect.getTiming().duration, first,last,mode:getComputedStyle(el.parentElement).textOverflow};
    });
    if(movement.name!=='qt-marquee' || Math.abs(movement.first-8)>1 || Math.abs(movement.last-8)>1 || movement.length>4950 || movement.mode==='ellipsis')report('lyric endpoints '+JSON.stringify(movement));
    await snap('lyrics-last');
    await page.evaluate(()=>window.emit('island-lyric',{...window.verse,timeMs:12000}));
    await page.waitForFunction(()=>document.querySelector('.island-verse strong')!==window.previous);
    assert.equal(await verse.evaluate(el=>el.getAnimations()[0].playState),'running');
    await opts({width:330,lines:2});
    await screenAt(330,64,'compact2');
    assert.equal(await page.locator('.island-verse').count(),2);
    await opts({lines:3});
    await screenAt(330,80,'compact3');
    await opts({width:900});
    await screenAt(900,80,'wide');
    assert.equal(await overflowing.count(),0);
    await opts({width:260,fontSize:20});
    await screenAt(260,98,'large');
    assert.equal(await overflowing.count(),1);
    await opts({scrollLyrics:false});
    await page.waitForFunction(()=>document.querySelector('.island-verse strong').getAnimations().length===0);
    const userScroll=await verse.evaluate(el=>{ const node=el.parentElement;node.scrollLeft=5000;return node.scrollLeft; });
    assert(userScroll>20);
    await opts({scrollLyrics:true,fontSize:14});
    await play({reduceMotion:true});
    await page.waitForTimeout(150);
    assert.equal(await verse.evaluate(el=>el.getAnimations().length),0);
    await page.emulateMedia({reducedMotion:'reduce'});
    await play({reduceMotion:false});
    await page.waitForTimeout(150);
    assert.equal(await verse.evaluate(el=>el.getAnimations().length),0);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await btn('展开灵动岛').click();
    await screenAt(440,229,'expanded3');
    assert.equal(await page.locator('.island-verse').count(),4);
    await opts({expandedWidth:260,showTranslation:false,expandedLines:2});
    await screenAt(260,191,'expanded2');
    assert.equal(await page.locator('.island-verse').count(),2);
    await opts({matchCompact:true,showTranslation:true,fontSize:20,shape:'notch'});
    await screenAt(260,253,'expanded-narrow');
    assert.equal(await page.locator('.island-verse').count(),4);
    await page.evaluate(()=>window.emit('island-lyric',{current:'微风',timeMs:16000}));
    await screenAt(260,253,'single');
    assert.equal(await overflowing.count(),0);
    await btn('日历').click();
    await screenAt(260,352,'calendar');
    await play({locale:'en-US'});
    await opts({hour12:true});
    await screenAt(260,352,'calendar-en');
    const wraps=await page.locator('.island-month > *').evaluateAll(nodes=>nodes.filter(el=>el.scrollWidth>el.clientWidth+1 || el.getBoundingClientRect().height>31).map(x=>x.innerText));
    assert.deepEqual(wraps,[]);
    await play({locale:'zh-CN'});
    await opts({matchCompact:false,expandedWidth:440,shape:'capsule'});
    await btn('系统监控').click();
    await page.setViewportSize({width:440,height:439});
    await page.getByText('msedgewebview2',{exact:true}).first().waitFor();
    await screenAt(440,439,'top');
    assert.equal(await page.locator('.island-rank-list li').count(),5);
    await btn('GPU').click();
    assert.equal(await page.locator('.island-rank-list li').count(),3);
    await page.evaluate(()=>window.emit('island-options',{...window.opts,monitor:{...window.opts.monitor,enabled:false}}));
    await page.locator('.island-monitor').waitFor({state:'detached'});
    await page.locator('.island-lyrics').waitFor();
    await screenAt(440,253,'disabled');
    await btn('收起灵动岛').click();
    await page.evaluate(()=>{
      window.emit('island-playback',{...window.playback,status:'paused'});
      window.emit('island-options',{...window.opts,lines:1,fontSize:14,monitor:{...window.opts.monitor,compact:'network'}});
    });
    await page.locator('.island-micro .island-rates').waitFor();
    await screenAt(260,48,'network');
    assert.equal(await page.evaluate(()=>window.ipc.filter(([cmd])=>cmd==='sample_island_monitor').length),2);
    assert.deepEqual(errors,[]);
  } catch(e) {
    report('island '+errors.join('|')+' '+e.stack);
    await snap('island-problem').catch(()=>{});
  }
  assert.deepEqual(problems, []);
} catch (e) {
  console.log('::error::'+String(e).slice(0,400));
  throw e;
} finally {
  await browser.close();
}
