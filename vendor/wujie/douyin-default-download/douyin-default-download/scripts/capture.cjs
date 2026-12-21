// Open only the requested public video in a fresh, non-persistent browser context.
// No existing Chrome profile, cookies, extensions or account storage are read.
const fs=require('fs'),path=require('path');
const argv=process.argv.slice(2);
if(argv.includes('--help')){console.log('capture.cjs <video-ID-or-URL> --out <directory> [--browser <Chrome path>]');process.exit(0);}
function option(name){const i=argv.indexOf(name);return i<0?null:argv[i+1];}
const input=argv[0]||'';
const match=input.match(/^https:\/\/(?:www\.)?douyin\.com\/video\/(\d{15,22})(?:[?#].*)?$/);
const id=match?match[1]:input;
if(!/^\d{15,22}$/.test(id))throw Error('Expected a Douyin video URL or decimal video ID');
if(!option('--out'))throw Error('--out is required');
const out=path.resolve(option('--out'));fs.mkdirSync(out,{recursive:true});
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const browserPath=option('--browser')||process.env.CHROME_PATH;

const url='https://www.douyin.com/video/'+id;
const report={video_id:id,url,existing_browser_profile_used:false,plugin_service_called:false,capture_found:false};
let browser,found=null,pending=[];
function find(x,location='$',seen=new Set()){
 if(!x||typeof x!=='object'||seen.has(x))return null;
 seen.add(x);
 if(String(x.aweme_id||x.awemeId||'')===id&&x.video&&typeof x.video==='object')return {video:x.video,location,aweme_id:id};
 for(const [k,v] of Object.entries(x)){
  const result=find(v,location+'.'+k,seen);if(result)return result;
 }
 return null;
}
(async()=>{
 try{
  browser=await chromium.launch({...(browserPath?{executablePath:browserPath}:{}),headless:true,timeout:20000});
  const context=await browser.newContext();const page=await context.newPage();
  page.on('response',r=>{
   if(!r.url().includes('/aweme/')||!r.url().includes('/detail/'))return;
   pending.push((async()=>{try{
    const data=await r.json();const hit=find(data);
    if(hit&&!found){found=hit;report.source='normal-page-detail-response';report.response_status=r.status();}
   }catch{}})());
  });
  try{const response=await page.goto(url,{waitUntil:'domcontentloaded',timeout:25000});report.page_status=response?.status();}
  catch(e){report.navigation_error=e.name;}
  for(let i=0;i<12&&!found;i++){
   await page.waitForTimeout(1000);
   const state=await page.evaluate(()=>({router:window._ROUTER_DATA||null,render:document.querySelector('#RENDER_DATA')?.textContent||null})).catch(()=>null);
   if(state){
    let hit=find(state.router);
    if(!hit&&state.render){try{hit=find(JSON.parse(decodeURIComponent(state.render)));}catch{}}
    if(hit){found=hit;report.source='page-initial-state';}
   }
  }
  await Promise.allSettled(pending);
  report.final_url=page.url();report.title=await page.title();
  if(found){
   report.capture_found=true;report.source_location=found.location;
   report.video_uri=found.video.play_addr?.uri||found.video.uri||null;
   fs.writeFileSync(path.join(out,'platform-video-private.json'),JSON.stringify(found,null,2),{mode:0o600});
   fs.chmodSync(path.join(out,'platform-video-private.json'),0o600);
  }else{
   report.visible_text=(await page.locator('body').innerText().catch(()=>'' )).slice(0,1500);
   fs.writeFileSync(path.join(out,'page.html'),await page.content());
  }
 }catch(e){report.error_type=e.name;report.error_message=String(e.message).split('\n')[0].slice(0,180);}
 finally{if(browser)await browser.close();}
 fs.writeFileSync(path.join(out,'capture-report.json'),JSON.stringify(report,null,2));
 console.log(JSON.stringify(report,null,2));
 if(!report.capture_found)process.exitCode=1;
})();
