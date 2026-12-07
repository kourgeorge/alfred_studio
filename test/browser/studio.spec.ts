// @ts-nocheck -- browser tests are written loosely (page.evaluate callbacks, sample state); running them is the check.
import { test, expect } from '@playwright/test';
import { demoState, demoCommand } from '../../web/lib/demo.ts';
import { inZone, nextOccurrence, scheduleRun } from '../../web/lib/utils.ts';
import defaultPrompts from '../../config/prompts.json' with { type: 'json' };
import { activityItems, filterActivity } from '../../web/lib/activity.ts';

async function demo(page) {
  await page.goto('/');
  await page.getByRole('button', {name:'Explore the demo'}).click();
  await expect(page.getByRole('heading',{name:'Overview'})).toBeVisible();
}

test('login gate, demo, and lock preserve no credentials', async ({page}) => {
  await page.goto('/#schedule');
  await expect(page.getByRole('heading',{name:'A space of your own.'})).toBeVisible();
  await expect(page.getByRole('heading',{name:'A little planning. A lot of freedom.'})).toHaveCount(0);
  await demo(page);
  await page.getByRole('button',{name:'Exit demo',exact:true}).click();
  await expect(page.getByRole('heading',{name:'A space of your own.'})).toBeVisible();
  expect(await page.evaluate(()=>[localStorage.length,sessionStorage.length])).toEqual([0,0]);
});

test('generate, edit preview, save and publish only chosen caption', async ({page}) => {
  await demo(page);
  await page.getByRole('button',{name:'Create a post',exact:true}).click();
  await page.getByRole('button',{name:'Generate photo draft'}).click();
  await expect(page.locator('#caption')).toBeVisible();
  // Real library filenames can be much longer than the sample English labels.
  // The saved-draft picker is gone from the composer.
  await expect(page.locator('#draft-select')).toHaveCount(0);
  await page.locator('.caption-panel .source-label span').evaluate(label=>{
    label.textContent='שם קובץ בעברית ארוכה מאוד '.repeat(12);
  });
  const controls=await page.locator('.composer-controls').boundingBox();
  const panel=await page.locator('.composer-controls>.panel').first().boundingBox();
  expect(panel.x+panel.width).toBeLessThanOrEqual(controls.x+controls.width+1);
  const caption='A careful caption שלום <script>alert("no")</script>';
  await page.locator('#caption').fill(caption);
  await expect(page.locator('#preview-caption')).toHaveText(caption);
  await page.getByRole('button',{name:'Save draft',exact:true}).click();
  await expect(page.locator('#edit-state')).toHaveText('Saved draft');
  await page.getByRole('button',{name:'Publish now'}).click();
  await expect(page.getByRole('dialog')).toContainText('No post will be sent to Facebook');
  await page.getByRole('button',{name:'Simulate publishing'}).click();
  await expect(page.locator('.caption-panel .badge')).toHaveText('Published');
  await expect(page.locator('#preview-caption')).toHaveText(caption);
  await expect(page.getByRole('button',{name:'Publish now'})).toHaveCount(0);
});

test('all post formats, one-time schedule and cancellation work', async ({page}) => {
  await demo(page);
  await page.getByRole('link',{name:'Create a post'}).click();
  for(const type of ['Video','Question']) {
    await page.getByRole('button',{name:type,exact:true}).click();
    await page.getByRole('button',{name:`Generate ${type.toLowerCase()} draft`}).click();
    await expect(page.locator('#caption')).toBeVisible();
    await expect(page.locator('#preview-caption')).not.toBeEmpty();
  }
  await page.getByRole('button',{name:'Schedule post',exact:true}).click();
  await page.locator('#post-date').fill('2099-10-02T10:30');
  await page.getByRole('dialog').getByRole('button',{name:'Schedule post'}).click();
  await expect(page.locator('.caption-panel .badge')).toHaveText('Scheduled');
  await page.locator('#caption').fill('Edited while scheduled');
  await page.getByRole('button',{name:'Save draft',exact:true}).click();
  await expect(page.locator('.caption-panel .badge')).toHaveText('Scheduled');
  await page.getByRole('button',{name:'Move back to drafts'}).click();
  await expect(page.locator('.caption-panel .badge')).toHaveText('Draft');
});

test('recurring schedule can be created, paused, edited and deleted', async ({page}) => {
  await demo(page);
  await page.getByRole('link',{name:'Schedule',exact:true}).click();
  await page.getByRole('button',{name:'Add a schedule'}).click();
  await page.getByLabel('Schedule name').fill('Evening video');
  await page.getByLabel('Post type',{exact:true}).selectOption({label:'Video'});
  await page.getByLabel('Preferred time').fill('18:30');
  await page.getByLabel('When it’s time').selectOption('publish');
  await expect(page.locator('#mode-hint')).toContainText('without a manual review');
  await page.getByRole('button',{name:'Save schedule'}).click();
  const card=page.locator('.schedule-card').filter({hasText:'Evening video'});
  await expect(card).toContainText('18:30');
  await card.getByRole('switch').click();
  await expect(card.getByRole('switch')).toHaveAttribute('aria-checked','false');
  await card.getByRole('button',{name:'Edit Evening video'}).click();
  await page.getByLabel('Schedule name').fill('Evening lesson');
  await page.getByRole('button',{name:'Save schedule'}).click();
  const edited=page.locator('.schedule-card').filter({hasText:'Evening lesson'});
  await expect(edited).toContainText('Paused');
  await edited.getByRole('button',{name:'Edit Evening lesson'}).click();
  await page.getByRole('button',{name:'Delete schedule',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'Delete schedule',exact:true}).click();
  await expect(edited).toHaveCount(0);
});

test('schedule extra instructions save and load back with line breaks', async ({page}) => {
  await demo(page);
  await page.getByRole('link',{name:'Schedule',exact:true}).click();
  await page.getByRole('button',{name:'Add a schedule'}).click();
  await page.getByLabel('Schedule name').fill('Theory course');
  const box=page.getByLabel('Extra instructions (optional)');
  await expect(box).toHaveValue('');
  await expect(box).toHaveAttribute('dir','auto');
  const text='פנה למורי הנהיגה והזמן אותם להציע את קורס התיאוריה.\nחתימה: Easy Drive';
  await box.fill(`  ${text}\n`);
  await page.getByRole('button',{name:'Save schedule'}).click();
  const card=page.locator('.schedule-card').filter({hasText:'Theory course'});
  await expect(card.locator('.schedule-instructions-marker')).toHaveText('Extra instructions');
  await card.getByRole('button',{name:'Edit Theory course'}).click();
  await expect(page.getByLabel('Extra instructions (optional)')).toHaveValue(text);
  await page.getByLabel('Extra instructions (optional)').fill('');
  await page.getByRole('button',{name:'Save schedule'}).click();
  await expect(card.locator('.schedule-instructions-marker')).toHaveCount(0);
});

test('a Drive source added in Settings can be chosen in a schedule and loads back', async ({page}) => {
  await demo(page);
  await page.getByRole('link',{name:'Settings',exact:true}).click();
  // The demo's old folder settings show as three sources.
  await expect(page.locator('.source-row')).toHaveCount(3);
  await page.getByRole('button',{name:'Add a source',exact:true}).click();
  await page.getByLabel('Source name').fill('Lesson photos');
  await page.getByLabel('Google Drive folder link').fill('https://example.com/not-drive');
  await page.getByRole('button',{name:'Save source',exact:true}).click();
  await expect(page.locator('#source-error')).toHaveText(/Google Drive folder link/);
  await page.getByLabel('Google Drive folder link').fill('https://drive.google.com/drive/u/0/folders/1AbC-dEf_GhIjKlMnOpQrStUv?usp=sharing');
  await page.getByLabel('What it holds').selectOption('image');
  await page.getByRole('button',{name:'Save source',exact:true}).click();
  const row=page.locator('.source-row').filter({hasText:'Lesson photos'});
  await expect(row).toContainText('https://drive.google.com/drive/folders/1AbC-dEf_GhIjKlMnOpQrStUv');
  await expect(page.locator('.source-row')).toHaveCount(4);

  await page.getByRole('link',{name:'Schedule',exact:true}).click();
  await page.getByRole('button',{name:'Add a schedule'}).click();
  await page.getByLabel('Schedule name').fill('From lessons');
  const select=page.getByLabel('Source',{exact:true});
  // Only sources of the chosen post type are offered.
  await expect(select.locator('option')).toHaveText(['Photos','Lesson photos']);
  await page.getByLabel('Post type',{exact:true}).selectOption({label:'Video'});
  await expect(select.locator('option')).toHaveText(['Videos']);
  await page.getByLabel('Post type',{exact:true}).selectOption({label:'Photo'});
  await select.selectOption({label:'Lesson photos'});
  await page.getByRole('button',{name:'Save schedule'}).click();
  const card=page.locator('.schedule-card').filter({hasText:'From lessons'});
  await card.getByRole('button',{name:'Edit From lessons'}).click();
  await expect(page.getByLabel('Source',{exact:true}).locator('option:checked')).toHaveText('Lesson photos');
  await page.getByRole('button',{name:'Cancel',exact:true}).click();

  // A source a schedule still uses cannot be deleted; the dialog names the schedule.
  await page.getByRole('link',{name:'Settings',exact:true}).click();
  await row.getByRole('button',{name:'Delete Lesson photos'}).click();
  await expect(page.getByRole('dialog')).toContainText('From lessons');
  await page.getByRole('button',{name:'Got it',exact:true}).click();
  await expect(row).toHaveCount(1);
});

test('Password login, dispatch payload and saved credentials use the studio server', async ({page}) => {
  const requests=[];
  const initial=demoState();
  await page.route('**/api/**',async route=> {
    const req=route.request();const url=new URL(req.url());requests.push({url:url.pathname,body:req.postData(),auth:req.headers().authorization});
    let body={};
    if(url.pathname.endsWith('/login')) return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({token:'test-session',repository:'kourgeorge/alfred_posts_automation'})});
    else if(url.pathname.endsWith('/state')) body=initial;
    else if(url.pathname.endsWith('/secrets')) body={secrets:[{name:'OPENAI_API_KEY'}]};
    if(req.method()!=='GET') return route.fulfill({status:req.method()==='PUT'?201:204,body:''});
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
  });
  await page.goto('/');
  await page.getByLabel('Password',{exact:true}).fill('test-password');
  await page.getByRole('button',{name:'Open studio'}).click();
  await expect(page.getByRole('heading',{name:'Overview'})).toBeVisible();
  await page.getByRole('link',{name:'Settings',exact:true}).click();
  await page.getByLabel('API key',{exact:true}).fill('openai-test-secret');
  await page.getByRole('button',{name:'Save credentials'}).click();
  await expect(page.getByLabel('API key',{exact:true})).toHaveValue('');
  const put=requests.find(r=>r.url.endsWith('/secrets/OPENAI_API_KEY')&&r.body);
  expect(put).toBeTruthy();
  expect(JSON.parse(put.body)).toEqual({value:'openai-test-secret'});
  expect(put.auth).toBe('Bearer test-session');
  expect(requests.some(r=>r.url.endsWith('/secrets/public-key'))).toBeFalsy();
  await page.getByRole('link',{name:'Create a post'}).click();
  await page.getByRole('button',{name:'Generate photo draft'}).click();
  await expect(page.locator('#toast .progress-notice.working')).toContainText('Creating your draft');
  const sent=JSON.parse(requests.find(r=>r.url.endsWith('/commands')).body);
  expect(sent).toMatchObject({action:'generate',type:'image'});
  // The session check on page load comes before signing in, so it has no token.
  expect(requests.filter(r=>!r.url.endsWith('/login')&&!r.url.endsWith('/session')).every(r=>r.auth==='Bearer test-session')).toBeTruthy();
  expect(requests.filter(r=>!r.url.endsWith('/login')).every(r=>!r.body?.includes('test-password'))).toBeTruthy();
  expect(await page.evaluate(()=>[localStorage.length,sessionStorage.length])).toEqual([0,0]);
});

test('Israel local times handle daylight saving changes',()=> {
  expect(inZone('2026-10-02T09:00','Asia/Jerusalem').toISOString()).toBe('2026-10-02T06:00:00.000Z');
  expect(inZone('2026-12-02T09:00','Asia/Jerusalem').toISOString()).toBe('2026-12-02T07:00:00.000Z');
  expect(nextOccurrence({timezone:'Asia/Jerusalem',time:'09:00',days:[4]},new Date('2026-10-02T07:00:00Z')).toISOString()).toBe('2026-10-09T06:00:00.000Z');
  expect(inZone('2026-11-01T01:30','America/New_York').toISOString()).toBe('2026-11-01T05:30:00.000Z');
  expect(()=>inZone('2026-03-08T02:30','America/New_York')).toThrow('does not exist');
});

test('pending recurring slots stay visible until claimed or expired',()=> {
  const schedule={id:'sat',enabled:true,timezone:'Asia/Jerusalem',time:'10:10',days:[5],starts_at:'2026-10-03T07:06:46Z'};
  expect(scheduleRun(schedule,[],new Date('2026-10-03T07:09:00Z'))).toBeNull();
  expect(scheduleRun(schedule,[],new Date('2026-10-03T07:15:00Z')).status).toBe('waiting');
  expect(scheduleRun(schedule,[],new Date('2026-10-03T10:19:00Z')).status).toBe('overdue');
  expect(scheduleRun(schedule,[],new Date('2026-10-04T07:10:00Z')).status).toBe('overdue');
  expect(scheduleRun(schedule,[],new Date('2026-10-04T07:10:01Z')).status).toBe('missed');
  expect(scheduleRun({...schedule,enabled:false},[],new Date('2026-10-03T10:19:00Z'))).toBeNull();
  expect(scheduleRun({...schedule,starts_at:'2026-10-03T08:00:00Z'},[],new Date('2026-10-03T10:19:00Z'))).toBeNull();
});

test('schedule page shows one short line and no Run due button in the demo',async({page})=> {
  await demo(page);
  await page.getByRole('link',{name:'Schedule',exact:true}).click();
  await expect(page.locator('.page-heading').first()).toContainText('Checks every minute');
  await expect(page.getByRole('button',{name:/Run due tasks/})).toHaveCount(0);
  await expect(page.locator('.schedule-warning')).toHaveCount(0);
});

for (const width of [1440,390]) test(`Waiting and running feedback stays visible at ${width}px`,async({page})=> {
  const remote=demoState();
  const sent=[];
  let accept;
  const acceptance=new Promise(resolve=>{accept=resolve;});
  await page.setViewportSize({width,height:850});
  await page.clock.install();
  await page.route('**/api/**',async route=> {
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/commands') {
      sent.push(route.request().postDataJSON());
      await acceptance;
      return route.fulfill({status:204,body:''});
    }
    const body=path==='/api/login'?{token:'test-session',repository:'kourgeorge/alfred_posts_automation'}:remote;
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
  });
  await page.goto('/#create');
  await page.getByLabel('Password',{exact:true}).fill('test-password');
  await page.getByRole('button',{name:'Open studio'}).click();
  if(width<650)await page.getByRole('button',{name:'Toggle navigation'}).click();
  await page.getByRole('link',{name:'Overview',exact:true}).click();
  await page.locator('[data-action="open-draft"][data-id="demo-photo"]').click();
  const caption='Keep my reviewed caption while the server is busy. שלום';
  await page.locator('#caption').fill(caption);
  await page.getByRole('button',{name:'Save draft',exact:true}).click();
  await expect(page.locator('.pending-stage')).toHaveText('Sending request');
  accept();
  await expect(page.locator('.pending-stage')).toHaveText('In progress');
  await expect(page.locator('.pending-message')).toContainText('Working on it');
  await expect(page.getByRole('button',{name:'Save draft',exact:true})).toBeDisabled();
  await page.locator('#caption').evaluate(el=>el.dataset.preserved='yes');
  await page.clock.fastForward(181000);
  await expect(page.locator('.pending-message')).not.toContainText('taking longer');
  await expect(page.locator('.pending-elapsed')).toContainText('Elapsed 3m');
  await expect(page.locator('#caption')).toHaveValue(caption);
  await expect(page.locator('#caption')).toHaveAttribute('data-preserved','yes');
  await page.evaluate(()=>window.scrollTo(0,450));
  const banner=await page.locator('#toast .progress-notice.working').boundingBox();
  expect(banner.y).toBeGreaterThanOrEqual(0);
  expect(banner.y+banner.height).toBeLessThan(850);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
  await page.screenshot({path:`test-results/pending-${width}.png`});
  remote.operations.unshift({id:sent[0].id,action:'save_draft',status:'running',step:'Saving your draft…'});
  await page.clock.fastForward(9000);
  await expect(page.locator('.pending-stage')).toHaveText('In progress');
  await expect(page.locator('.pending-message')).toContainText('Saving your draft…');
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toBe(caption);
  const failed=width===390;
  Object.assign(remote.operations[0],{status:failed?'failed':'complete',error:'The draft changed in another session.',result:remote.drafts[0].id});
  if(!failed) Object.assign(remote.drafts[0],{text:caption,revision:2});
  await page.clock.fastForward(9000);
  await expect(page.locator('#toast .progress-notice.working')).toHaveCount(0);
  await expect(page.locator('#toast')).toContainText(failed?'changed in another session':'Draft saved');
  await expect(page.getByRole('button',{name:'Save draft',exact:true})).toBeEnabled();
  await expect(page.locator('#caption')).toHaveValue(caption);
});

test('demo manual check preserves saved captions and skips future posts',()=> {
  const state=demoState();
  state.schedules=[];
  Object.assign(state.drafts[0],{status:'scheduled',scheduled_at:'2020-01-01T00:00:00Z',text:'Reviewed caption'});
  Object.assign(state.drafts[1],{status:'scheduled',scheduled_at:'2099-01-01T00:00:00Z'});
  demoCommand(state,{action:'run_due',id:'demo-run-001'});
  demoCommand(state,{action:'run_due',id:'demo-run-002'});
  expect(state.drafts[0]).toMatchObject({status:'published',text:'Reviewed caption',revision:2});
  expect(state.drafts[1].status).toBe('scheduled');
  expect(state.drafts[2].status).toBe('draft');
});

test('Activity keeps future schedules separate from missed and overdue work needing attention',async({page})=> {
  const remote=demoState();
  await page.clock.install({time:new Date('2026-10-03T10:19:00Z')});
  remote.schedules=[{id:'future',name:'Morning driving tips',type:'image',mode:'draft',enabled:true,days:[0],time:'09:00',timezone:'Asia/Jerusalem',starts_at:'2026-10-03T07:00:00Z'},
    {id:'overdue',name:'Overdue recurring photo',type:'image',mode:'publish',enabled:true,days:[5],time:'10:10',timezone:'Asia/Jerusalem',starts_at:'2026-10-03T07:00:00Z'}];
  const caption='Published caption שלום <script>not executable</script>';
  Object.assign(remote.drafts[0],{status:'published',text:caption,preview:'data:image/jpeg;base64,/9j/2Q==',published_at:'2026-10-03T09:00:00Z',facebook_url:'https://www.facebook.com/page_post'});
  Object.assign(remote.drafts[1],{status:'scheduled',scheduled_at:'2099-01-01T10:00:00Z'});
  Object.assign(remote.drafts[2],{status:'scheduled',scheduled_at:'2026-10-03T07:00:00Z'});
  remote.missed_runs=[{id:'missed-run-1',schedule_id:'deleted-schedule',slot:'2026-10-02@10:10',name:'A missed photo',type:'image',mode:'publish',scheduled_at:'2026-10-02T07:10:00Z',status:'missed'}];
  let sent;
  await page.route('**/api/**',async route=> {
    const req=route.request();const path=new URL(req.url()).pathname;
    if(path==='/api/commands') {
      sent=req.postDataJSON();
      demoCommand(remote,sent);
      return route.fulfill({status:204,body:''});
    }
    const body=path==='/api/login'?{token:'test-session',repository:'kourgeorge/alfred_posts_automation'}:remote;
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
  });
  await page.goto('/#activity');
  await page.getByLabel('Password',{exact:true}).fill('test-password');
  await page.getByRole('button',{name:'Open studio'}).click();
  await page.getByRole('button',{name:/^Published/}).click();
  await expect(page.locator('.activity-post')).toHaveCount(2);
  const post=page.locator('[data-post-id="demo-photo"]');
  await expect(post.locator('.activity-caption')).toHaveText(caption);
  await expect(post.locator('img')).toHaveCount(1);
  await expect(post.locator('script')).toHaveCount(0);
  await expect(post.getByRole('link',{name:'View on Facebook'})).toBeVisible();
  await page.getByRole('button',{name:/^Scheduled/}).click();
  await expect(page.locator('[data-post-id="demo-video"]')).toBeVisible();
  await expect(page.getByText('Morning driving tips',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:/^Needs attention/}).click();
  await expect(page.locator('[data-post-id="demo-video"]')).toHaveCount(0);
  await expect(page.getByText('Morning driving tips',{exact:true})).toHaveCount(0);
  await expect(page.getByText('A missed photo',{exact:true})).toBeVisible();
  await expect(page.getByText('Overdue recurring photo',{exact:true})).toBeVisible();
  await expect(page.locator('[data-post-id="demo-question"] .badge')).toHaveText('Overdue');
  await expect(page.locator('[data-post-id="demo-photo"]')).toHaveCount(0);
  await page.getByRole('button',{name:'Prepare missed draft',exact:true}).click();
  await expect(page.locator('#caption')).toBeVisible();
  expect(sent).toMatchObject({action:'recover_missed',missed_id:'missed-run-1'});
  expect(remote.missed_runs[0].status).toBe('draft');
  expect(remote.drafts.filter(d=>d.status==='published')).toHaveLength(2);
});

test('scheduled activity lists the earliest item first',()=> {
  const state=demoState();
  state.schedules=[];
  Object.assign(state.drafts[0],{status:'scheduled',scheduled_at:'2099-03-01T10:00:00Z'});
  Object.assign(state.drafts[1],{status:'scheduled',scheduled_at:'2099-01-01T10:00:00Z'});
  Object.assign(state.drafts[2],{status:'scheduled',scheduled_at:'2099-02-01T10:00:00Z'});
  const items=filterActivity(activityItems(state,new Date('2026-10-04T08:00:00Z')),'scheduled');
  expect(items.map(x=>x.date)).toEqual(['2099-01-01T10:00:00Z','2099-02-01T10:00:00Z','2099-03-01T10:00:00Z']);
});

test('missed tasks remain visible after recovery without duplicate rows',()=> {
  const state=demoState();
  state.schedules=[{id:'old',name:'Old schedule',type:'image',mode:'publish',enabled:true,days:[5],time:'10:10',timezone:'Asia/Jerusalem',starts_at:'2026-10-03T07:00:00Z',last_missed_slot:'2026-10-03@10:10'}];
  state.missed_runs=[{id:'missed',schedule_id:'old',slot:'2026-10-03@10:10',name:'Old schedule',type:'image',mode:'publish',scheduled_at:'2026-10-03T07:10:00Z',status:'missed'}];
  const now=new Date('2026-10-04T08:00:00Z');
  expect(filterActivity(activityItems(state,now),'attention').filter(x=>x.status==='missed')).toHaveLength(1);
  demoCommand(state,{id:'recover-test',action:'recover_missed',missed_id:'missed'});
  const items=filterActivity(activityItems(state,now),'attention');
  expect(items.filter(x=>x.kind==='post')).toHaveLength(1);
  expect(items.filter(x=>x.status==='missed')).toHaveLength(0);
  state.schedules=[];state.operations=[];
  expect(filterActivity(activityItems(state,now),'attention')).toHaveLength(1);
  const recovered = state.drafts.find(d=>d.missed_run_id==='missed');
  Object.assign(recovered,{status:'scheduled',scheduled_at:'2026-10-04T10:00:00Z'});
  expect(filterActivity(activityItems(state,now),'attention')).toHaveLength(0);
  expect(filterActivity(activityItems(state,new Date('2026-10-04T10:04:00Z')),'attention')).toHaveLength(0);
  expect(filterActivity(activityItems(state,new Date('2026-10-04T10:06:00Z')),'attention')[0].status).toBe('overdue');
  recovered.status='deleted';
  expect(filterActivity(activityItems(state,now),'attention')).toHaveLength(0);
});

test('overdue and missed schedule status is visible without a refresh',async({page})=> {
  const remote=demoState();
  remote.schedules=[{id:'sat',name:'Saturday photo',type:'image',mode:'publish',enabled:true,
    timezone:'Asia/Jerusalem',time:'10:10',days:[5],starts_at:'2026-10-03T07:06:46Z'}];
  remote.scheduler={last_finished_at:'2026-10-03T05:00:15Z'};
  await page.clock.install({time:new Date('2026-10-03T10:19:00Z')});
  await page.route('**/api/**',async route=> {
    const path=new URL(route.request().url()).pathname;
    const body=path==='/api/login'?{token:'test-session',repository:'kourgeorge/alfred_posts_automation'}:remote;
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
  });
  await page.goto('/');
  await page.getByLabel('Password',{exact:true}).fill('test-password');
  await page.getByRole('button',{name:'Open studio'}).click();
  await expect(page.locator('.upcoming-row').filter({hasText:'Saturday photo'})).toContainText('Overdue');
  await page.getByRole('link',{name:'Schedule',exact:true}).click();
  await expect(page.locator('.schedule-run')).toContainText('Overdue');
  await expect(page.locator('.schedule-warning')).toContainText('missed their time');
  await page.clock.fastForward(24*3600000);
  await expect(page.locator('.schedule-warning')).toContainText('Needs attention');
  await expect(page.locator('.schedule-run')).toContainText('Missed');
  await expect(page.locator('.schedule-run')).toContainText('Open Needs attention');
  remote.schedules[0].last_slot='2026-10-03@10:10';
  remote.schedules[0].last_draft_id=remote.drafts[0].id;
  remote.drafts[0].status='published';
  await page.clock.fastForward(9000);
  await expect(page.locator('.schedule-run .badge')).toHaveText('Published');
});

test('a background update cannot replace the caption or revision being previewed',async({page})=> {
  const remote=demoState();
  const original=remote.drafts[0].text;
  let dispatched;
  await page.clock.install();
  await page.route('**/api/**',async route=> {
    const url=new URL(route.request().url());
    let body={};
    if(url.pathname.endsWith('/login'))body={token:'test-session',repository:'kourgeorge/alfred_posts_automation'};
    else if(url.pathname.endsWith('/state'))body=remote;
    else if(url.pathname.endsWith('/commands')) {dispatched=JSON.parse(route.request().postData());return route.fulfill({status:204,body:''});}
    return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
  });
  await page.goto('/');
  await page.getByLabel('Password',{exact:true}).fill('test-password');
  await page.getByRole('button',{name:'Open studio'}).click();
  await page.getByRole('button',{name:/A safer journey starts/}).click();
  await expect(page.locator('#caption')).toHaveValue(original);
  remote.drafts[0].text='Changed in another tab';remote.drafts[0].revision=2;
  await page.clock.fastForward(9000);
  await page.getByRole('button',{name:'Publish now'}).click();
  await page.getByRole('button',{name:'Publish to Facebook',exact:true}).click();
  await expect.poll(()=>dispatched?.text).toBe(original);
  expect(dispatched.revision).toBe(1);
});

for(const width of [1440,390]) test(`visual pages fit ${width}px viewport`,async({page})=> {
  await page.setViewportSize({width,height:1000});
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto('/');
  await page.screenshot({path:`test-results/login-${width}.png`,fullPage:true});
  await demo(page);
  for(const name of ['Overview','Create a post','Schedule','Activity','Settings']) {
    const nav=page.getByRole('link',{name,exact:true});
    if(width<650)await page.getByRole('button',{name:'Toggle navigation'}).click();
    await nav.click();
    await expect(page.locator('h1')).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
    await page.screenshot({path:`test-results/${name.replaceAll(' ','-')}-${width}.png`,fullPage:true});
  }
  await page.getByRole('button',{name:'AI prompts',exact:true}).click();
  await expect(page.getByLabel('Photo prompt')).toHaveValue(defaultPrompts.image);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
  await page.screenshot({path:`test-results/prompts-${width}.png`,fullPage:true});
  expect(errors).toEqual([]);
});

test('prompt editing, format switching, demo saves and restore default preserve captions',async({page})=> {
  await demo(page);
  await page.getByRole('link',{name:'Settings',exact:true}).click();
  await page.getByRole('button',{name:'AI prompts',exact:true}).click();
  const custom='Write a short friendly caption. כתוב בעברית <script>not code</script>';
  await page.getByLabel('Photo prompt').fill(custom);
  await page.getByRole('button',{name:'Video',exact:true}).click();
  await expect(page.getByLabel('Video prompt')).toHaveValue(defaultPrompts.video);
  await page.getByLabel('Video prompt').fill('My video instructions');
  await page.getByRole('button',{name:/^Photo/}).click();
  await expect(page.getByLabel('Photo prompt')).toHaveValue(custom);
  await page.getByRole('button',{name:'Save prompt',exact:true}).click();
  await expect(page.locator('#prompt-state')).toHaveText('Saved custom prompt');
  await page.getByRole('button',{name:/^Video/}).click();
  await expect(page.getByLabel('Video prompt')).toHaveValue('My video instructions');
  await page.getByRole('button',{name:'Discard changes',exact:true}).click();
  await expect(page.getByLabel('Video prompt')).toHaveValue(defaultPrompts.video);
  await page.getByRole('button',{name:'Question',exact:true}).click();
  await expect(page.locator('.prompt-panel')).toContainText('every answer choice');
  await page.getByRole('button',{name:'Photo',exact:true}).click();
  await page.getByRole('button',{name:'Restore default',exact:true}).click();
  await expect(page.locator('#prompt-state')).toHaveText('Unsaved changes');
  await page.getByRole('button',{name:'Save prompt',exact:true}).click();
  await expect(page.locator('#prompt-state')).toHaveText('Default prompt');
  await page.getByRole('link',{name:'Overview',exact:true}).click();
  await page.locator('[data-action="open-draft"][data-id="demo-photo"]').click();
  await expect(page).toHaveURL(/#create$/);
  await expect(page.locator('#draft-select')).toHaveCount(0);
  await expect(page.locator('.caption-panel .source-label')).toContainText(demoState().drafts[0].source.name);
  await expect(page.locator('#caption')).toHaveValue(demoState().drafts[0].text);
});

// A pretend gateway: commands run through the demo's copy of the server rules
// (server/post_types.js, server/sources.js) and failures are recorded like the server does.
function mockGateway(page, remote, onCommand = () => {}) {
  return page.route('**/api/**',async route=> {
    const req=route.request();const path=new URL(req.url()).pathname;
    let body={secrets:[]};
    if(path==='/api/login')body={token:'test-session',repository:'kourgeorge/alfred_posts_automation'};
    if(path==='/api/state')body=remote;
    if(path==='/api/commands') {
      const sent=req.postDataJSON();onCommand(sent);
      try { demoCommand(remote,sent); }
      catch(error) { remote.operations.unshift({id:sent.id,status:'failed',error:error.message}); }
      return route.fulfill({status:204,body:''});
    }
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
  });
}
async function openPrompts(page) {
  await page.getByLabel('Password',{exact:true}).fill('test-password');
  await page.getByRole('button',{name:'Open studio'}).click();
  await page.getByRole('link',{name:'Settings',exact:true}).click();
  await page.getByRole('button',{name:'AI prompts',exact:true}).click();
}

test('saved prompts survive login and stale edits cannot replace newer prompts',async({page})=> {
  // An owner from before post types: saved prompts only. The first save stores the four post types.
  const remote=demoState();delete remote.post_types;let sent;
  remote.prompts={video:'My saved video voice'};
  await page.clock.install();
  await mockGateway(page,remote,command=>{sent=command;});
  await page.goto('/');await openPrompts(page);
  await expect(page.locator('.post-type-picker .format-option')).toHaveText(['Photo','Video','Question','News']);
  await page.getByRole('button',{name:'Video',exact:true}).click();
  await expect(page.getByLabel('Video prompt')).toHaveValue('My saved video voice');
  await page.getByRole('button',{name:'Photo',exact:true}).click();
  await page.getByLabel('Photo prompt').fill('Persisted instructions');
  await page.getByRole('button',{name:'Save prompt',exact:true}).click();
  await expect(page.locator('#prompt-state')).toHaveText('Saved custom prompt');
  expect(sent).toMatchObject({action:'save_post_type',post_type_id:'type-image',revision:0,
    post_type:{name:'Photo',format:'image',prompt:'Persisted instructions',source_id:'drive-image'}});
  expect(remote.post_types.map(t=>[t.id,t.prompt.slice(0,22)])).toEqual([['type-image','Persisted instructions'],
    ['type-video','My saved video voice'],['type-question',defaultPrompts.question.slice(0,22)],['type-news',defaultPrompts.news.slice(0,22)]]);
  await page.reload();await openPrompts(page);
  await expect(page.getByLabel('Photo prompt')).toHaveValue('Persisted instructions');
  await page.getByLabel('Photo prompt').fill('Unsaved local edit');
  Object.assign(remote.post_types[0],{prompt:'Updated elsewhere',revision:2});
  await page.clock.fastForward(9000);
  await expect(page.getByLabel('Photo prompt')).toHaveValue('Unsaved local edit');
  await page.getByRole('button',{name:'Save prompt',exact:true}).click();
  await expect(page.locator('#toast')).toContainText('another session');
  expect(sent.revision).toBe(1);
  expect(remote.post_types[0].prompt).toBe('Updated elsewhere');
  await expect(page.getByLabel('Photo prompt')).toHaveValue('Unsaved local edit');
  await page.getByRole('button',{name:'Discard changes',exact:true}).click();
  await expect(page.getByLabel('Photo prompt')).toHaveValue('Updated elsewhere');
});

test('a new post type gets its own prompt and source, saves and loads back; one in use cannot be deleted',async({page})=> {
  const remote=demoState();
  remote.sources=[{id:'lessons',name:'Lesson photos',kind:'image',folder_id:'1AbC-dEf_GhIjKlMn',link:'https://drive.google.com/drive/folders/1AbC-dEf_GhIjKlMn'},
    {id:'simulator',name:'Simulator photos',kind:'image',folder_id:'9ZyXwVuTsRqPoNm',link:'https://drive.google.com/drive/folders/9ZyXwVuTsRqPoNm'}];
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await mockGateway(page,remote);
  await page.goto('/');await openPrompts(page);
  await expect(page.locator('.post-type-picker .format-option')).toHaveText(['Photo','Video','Question','News','Arabic videos']);
  await page.getByRole('button',{name:'Add a post type',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Post type name').fill('Arabic videos');
  await dialog.getByLabel('Format',{exact:true}).selectOption('image');
  await page.getByRole('dialog').getByRole('button',{name:'Add post type',exact:true}).click();
  await expect(page.locator('#post-type-error')).toHaveText('Another post type already has this name.');
  await dialog.getByLabel('Post type name').fill('Simulator posts');
  await page.getByRole('dialog').getByRole('button',{name:'Add post type',exact:true}).click();
  await expect(page.locator('#toast')).toContainText('Post type added');
  // It starts with a copy of the built-in photo prompt and the first photo source.
  await expect(page.getByRole('button',{name:'Simulator posts',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(page.getByLabel('Prompt for Simulator posts')).toHaveValue(defaultPrompts.image);
  await expect(page.locator('#post-type-source')).toHaveValue('lessons');
  await page.getByLabel('Prompt for Simulator posts').fill('Write about practising on the driving simulator.');
  await page.locator('#post-type-source').selectOption('simulator');
  await page.getByRole('button',{name:'Save prompt',exact:true}).click();
  await expect(page.locator('#prompt-state')).toHaveText('Saved custom prompt');
  expect(remote.post_types.at(-1)).toMatchObject({name:'Simulator posts',format:'image',
    prompt:'Write about practising on the driving simulator.',source_id:'simulator',revision:1});
  await page.reload();await openPrompts(page);
  await page.getByRole('button',{name:'Simulator posts',exact:true}).click();
  await expect(page.getByLabel('Prompt for Simulator posts')).toHaveValue('Write about practising on the driving simulator.');
  await expect(page.locator('#post-type-source')).toHaveValue('simulator');
  await expect(page.getByLabel('Post type name')).toHaveValue('Simulator posts');
  // Rename it, then delete it; the photo post type is still used by a schedule.
  await page.getByLabel('Post type name').fill('Simulator');
  await page.getByRole('button',{name:'Save prompt',exact:true}).click();
  await expect(page.getByRole('button',{name:'Simulator',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Photo',exact:true}).click();
  await page.getByRole('button',{name:'Delete post type',exact:true}).click();
  await expect(page.getByRole('dialog')).toContainText('This post type is used by: Morning driving tips.');
  await page.getByRole('button',{name:'Got it',exact:true}).click();
  await page.getByRole('button',{name:'Simulator',exact:true}).click();
  await page.getByRole('button',{name:'Delete post type',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'Delete post type',exact:true}).click();
  await expect(page.locator('#toast')).toContainText('Post type deleted');
  await expect(page.locator('.post-type-picker .format-option')).toHaveText(['Photo','Video','Question','News','Arabic videos']);
  expect(errors).toEqual([]);
});

test('a schedule and a new post use the owner’s post type; the schedule keeps it after a reload',async({page})=> {
  const remote=demoState();let sent;
  const folder=(id,name,kind,folderId)=>({id,name,kind,folder_id:folderId,link:`https://drive.google.com/drive/folders/${folderId}`});
  remote.sources=[folder('drive-image','Photos','image','1AbC-dEf_GhIjKlMn'),folder('simulator','Simulator photos','image','9ZyXwVuTsRqPoNm'),
    folder('drive-video','Videos','video','5QwErTyUiOpAsDf')];
  remote.post_types.push({id:'simulator-posts',name:'Simulator posts',format:'image',prompt:'Simulator voice',source_id:'simulator',targets:null,revision:0});
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await mockGateway(page,remote,command=>{sent=command;});
  const open=async()=>{await page.getByLabel('Password',{exact:true}).fill('test-password');
    await page.getByRole('button',{name:'Open studio'}).click();await page.getByRole('link',{name:'Schedule',exact:true}).click();};
  await page.goto('/');await open();
  // Old schedules (format only) show the built-in post type of their format.
  await expect(page.locator('.schedule-card').filter({hasText:'Morning driving tips'}).locator('.post-type-name')).toHaveText('Photo');
  await page.getByRole('button',{name:'Add a schedule'}).click();
  const type=page.getByLabel('Post type',{exact:true});
  await expect(type.locator('option')).toHaveText(['Photo','Video','Question','Arabic videos','Simulator posts']);
  await page.getByLabel('Schedule name').fill('Simulator mornings');
  await type.selectOption({label:'Simulator posts'});
  // The source starts as the post type's own.
  await expect(page.getByLabel('Source',{exact:true})).toHaveValue('simulator');
  await page.getByRole('button',{name:'Save schedule'}).click();
  const card=page.locator('.schedule-card').filter({hasText:'Simulator mornings'});
  await expect(card.locator('.post-type-name')).toHaveText('Simulator posts');
  expect(sent).toMatchObject({action:'save_schedule',schedule:{type:'image',post_type_id:'simulator-posts',source_id:null}});
  await page.reload();await open();
  await expect(card.locator('.post-type-name')).toHaveText('Simulator posts');
  await expect(page.locator('.week-event').filter({hasText:'Simulator mornings'}).first()).toContainText('Simulator posts');
  await card.getByRole('button',{name:'Edit Simulator mornings'}).click();
  await expect(page.getByLabel('Post type',{exact:true})).toHaveValue('simulator-posts');
  await expect(page.getByLabel('Source',{exact:true})).toHaveValue('simulator');
  await page.getByRole('button',{name:'Cancel',exact:true}).click();

  // Create a post: the post type gives the source, and the draft records it.
  await page.getByRole('link',{name:'Create a post',exact:true}).click();
  await page.getByRole('button',{name:'Simulator posts',exact:true}).click();
  await expect(page.getByRole('button',{name:'Simulator posts',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(page.locator('#post-source')).toHaveValue('simulator');
  await page.getByRole('button',{name:'Generate photo draft'}).click();
  await expect(page.locator('#caption')).toBeVisible();
  expect(sent).toMatchObject({action:'generate',type:'image',post_type_id:'simulator-posts',source_id:'simulator'});
  expect(remote.drafts[0].post_type_id).toBe('simulator-posts');
  expect(errors).toEqual([]);
});


test('wrong password stays locked and an expired session clears private content', async ({page}) => {
  let authorized = false;
  await page.route('**/api/**', async route => {
    const req = route.request(); const path = new URL(req.url()).pathname;
    let body = {error:'Incorrect password. Please try again.'}; let status = 401;
    if (path === '/api/login' && req.postDataJSON().password === 'test-password') {
      body = {token:'test-session',repository:'kourgeorge/alfred_posts_automation'}; status = 200; authorized = true;
    } else if (path === '/api/state' && authorized) { body = demoState(); status = 200; }
    await route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
  });
  await page.goto('/');
  await expect(page.getByLabel('Password',{exact:true})).toBeVisible();
  await expect(page.getByText('Connection details')).toHaveCount(0);
  await page.getByLabel('Password',{exact:true}).fill('wrong-password');
  await page.getByRole('button',{name:'Open studio'}).click();
  await expect(page.getByRole('alert')).toContainText('Incorrect password');
  await page.getByLabel('Password',{exact:true}).fill('test-password');
  await page.getByRole('button',{name:'Open studio'}).click();
  await expect(page.getByRole('heading',{name:'Overview'})).toBeVisible();
  await page.getByRole('link',{name:'Activity',exact:true}).click();
  authorized = false;
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await expect(page.getByRole('heading',{name:'A space of your own.'})).toBeVisible();
  await expect(page.locator('.draft-row')).toHaveCount(0);
  expect(await page.evaluate(()=>[localStorage.length,sessionStorage.length])).toEqual([0,0]);
});

test('post editor picks Facebook and Instagram, checks the Instagram caption limit and shows both results', async ({page}) => {
  await demo(page);
  await page.getByRole('button',{name:'Create a post',exact:true}).click();
  await page.getByRole('button',{name:'Generate photo draft'}).click();
  const facebook=page.getByRole('checkbox',{name:'Facebook',exact:true});
  const instagram=page.getByRole('checkbox',{name:'Instagram',exact:true});
  // A draft without targets is Facebook only, as before.
  await expect(facebook).toBeChecked();
  await expect(instagram).not.toBeChecked();
  await expect(page.locator('#caption-count')).not.toContainText('2,200');
  await facebook.click();
  await expect(facebook).toBeChecked();
  await expect(page.locator('#target-error')).toHaveText('Choose Facebook, Instagram, or both.');
  await instagram.check();
  await expect(instagram).toBeChecked();
  await expect(page.locator('#edit-state')).toHaveText('Unsaved changes');
  await expect(page.locator('#caption-count')).toContainText('/ 2,200 characters');
  await expect(page.locator('.preview-heading')).toContainText('Instagram');
  await page.locator('#caption').fill('א'.repeat(2300));
  await expect(page.locator('#caption-count')).toHaveClass(/over/);
  await expect(page.locator('#instagram-limit')).toContainText('too long for Instagram');
  await page.getByRole('button',{name:'Publish now'}).click();
  await expect(page.getByRole('dialog')).toContainText('Nothing will be sent to Facebook or Instagram');
  await expect(page.getByRole('dialog').getByRole('button',{name:'Simulate publishing'})).toBeDisabled();
  await page.getByRole('button',{name:'Keep editing'}).click();
  await page.locator('#caption').fill('A short caption for both networks');
  await expect(page.locator('#instagram-limit')).toHaveText('');
  await page.getByRole('button',{name:'Publish now'}).click();
  await page.getByRole('button',{name:'Simulate publishing'}).click();
  await expect(page.locator('#toast')).toContainText('Facebook and Instagram accepted your post');
  await expect(page.locator('.caption-panel .network-badge[data-network="facebook"]')).toContainText('Live');
  await expect(page.locator('.caption-panel .network-badge[data-network="instagram"]')).toContainText('Live');
});

test('news posts skip Instagram and recurring schedules save their networks', async ({page}) => {
  await demo(page);
  await page.getByRole('button',{name:'Create a post',exact:true}).click();
  await page.getByRole('button',{name:'News post',exact:true}).click();
  await page.getByRole('button',{name:'Find news & prepare post'}).click();
  await expect(page.locator('.news-source')).toBeVisible();
  await expect(page.getByRole('checkbox',{name:'Instagram',exact:true})).toBeDisabled();
  await expect(page.getByRole('checkbox',{name:'Instagram',exact:true})).not.toBeChecked();
  await expect(page.locator('.target-note')).toHaveText("Instagram skipped: link posts can't go to Instagram");
  await page.getByRole('link',{name:'Schedule',exact:true}).click();
  await page.getByRole('button',{name:'Add a schedule'}).click();
  await page.getByLabel('Schedule name').fill('Both networks');
  await expect(page.getByRole('dialog').getByRole('checkbox',{name:'Facebook',exact:true})).toBeChecked();
  await page.getByRole('dialog').getByRole('checkbox',{name:'Facebook',exact:true}).click();
  await expect(page.getByRole('dialog').getByRole('checkbox',{name:'Facebook',exact:true})).toBeChecked();
  await expect(page.locator('#schedule-target-error')).toHaveText('Choose Facebook, Instagram, or both.');
  await page.getByRole('dialog').getByRole('checkbox',{name:'Instagram',exact:true}).check();
  await page.getByRole('button',{name:'Save schedule'}).click();
  await expect(page.locator('.schedule-card').filter({hasText:'Both networks'})).toContainText('Facebook + Instagram');
  await expect(page.locator('.schedule-card').filter({hasText:'Both networks'}).locator('.target-icons b')).toHaveCount(2);
});

test('Instagram results, skips and problems show in the editor and Activity', async ({page}) => {
  const remote=demoState();
  Object.assign(remote.drafts[0],{status:'published',published_at:'2026-10-03T09:00:00Z',targets:['facebook','instagram'],
    facebook_url:'https://www.facebook.com/page_post',instagram:{status:'published',id:'ig-1',url:'https://www.instagram.com/p/abc123/'}});
  Object.assign(remote.drafts[1],{status:'published',published_at:'2026-10-02T09:00:00Z',targets:['facebook','instagram'],
    facebook_url:'https://www.facebook.com/page_video',instagram:{status:'failed',error:'Instagram did not accept the video format. Use an MP4 or MOV video (H.264, AAC audio).'}});
  Object.assign(remote.drafts[2],{type:'news',status:'published',published_at:'2026-10-01T09:00:00Z',targets:['facebook','instagram'],
    source:{...remote.drafts[2].source,url:'https://www.bbc.com/news',publisher:'bbc.com',region:'world',source_date:'2026-10-01T00:00:00Z'},
    instagram:{status:'skipped',reason:'link'}});
  // An older draft without targets.
  remote.drafts.push({...demoState().drafts[0],id:'old-draft',source:{key:'old',name:'An older draft',url:null}});
  const sent=[];
  await page.route('**/api/**',async route=> {
    const req=route.request();const path=new URL(req.url()).pathname;
    if(path==='/api/commands') {sent.push(req.postDataJSON());return route.fulfill({status:204,body:''});}
    const body=path==='/api/login'?{token:'test-session',repository:'kourgeorge/alfred_posts_automation'}:remote;
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
  });
  await page.goto('/#activity');
  await page.getByLabel('Password',{exact:true}).fill('test-password');
  await page.getByRole('button',{name:'Open studio'}).click();
  const photo=page.locator('[data-post-id="demo-photo"]');
  await expect(photo.getByRole('link',{name:'View on Instagram'})).toHaveAttribute('href','https://www.instagram.com/p/abc123/');
  await expect(photo.getByRole('link',{name:'View on Facebook'})).toBeVisible();
  const video=page.locator('[data-post-id="demo-video"]');
  await expect(video.locator('.instagram-error')).toContainText('Instagram: Instagram did not accept the video format');
  await expect(video.locator('.network-badge[data-network="instagram"]')).toContainText('Failed');
  await expect(page.locator('[data-post-id="demo-question"]')).toContainText('Skipped on Instagram');
  await page.getByRole('button',{name:/^Needs attention/}).click();
  await expect(page.locator('[data-post-id="demo-video"]')).toBeVisible();
  await expect(page.locator('[data-post-id="demo-photo"]')).toHaveCount(0);
  await page.getByRole('button',{name:/^All activity/}).click();
  await photo.getByRole('button',{name:'Open full post'}).click();
  await expect(page.locator('.preview-column').getByRole('link',{name:'View on Instagram'})).toHaveAttribute('href','https://www.instagram.com/p/abc123/');
  await page.getByRole('link',{name:'Overview',exact:true}).click();
  const recentPhoto=page.locator('.recent-post[data-post-id="demo-photo"]');
  await expect(recentPhoto.getByRole('link',{name:'View on Facebook'})).toBeVisible();
  await expect(recentPhoto.getByRole('link',{name:'View on Instagram'})).toBeVisible();
  await expect(page.locator('.recent-post[data-post-id="demo-video"] .network-badge[data-network="instagram"]')).toContainText('Failed');
  await expect(page.locator('.recent-post[data-post-id="demo-video"]').getByRole('link',{name:'View on Instagram'})).toHaveCount(0);
  await expect(page.locator('.week-event .target-icons').first()).toBeVisible();
  await page.locator('[data-action="open-draft"][data-id="old-draft"]').click();
  await expect(page.locator('.caption-panel .source-label')).toContainText('An older draft');
  await expect(page.getByRole('checkbox',{name:'Facebook',exact:true})).toBeChecked();
  await expect(page.getByRole('checkbox',{name:'Instagram',exact:true})).not.toBeChecked();
  await page.getByRole('checkbox',{name:'Instagram',exact:true}).check();
  await page.getByRole('button',{name:'Publish now'}).click();
  await page.getByRole('dialog').getByRole('button',{name:'Publish to Facebook and Instagram',exact:true}).click();
  await expect.poll(()=>sent.at(-1)).toMatchObject({action:'publish',draft_id:'old-draft',targets:['facebook','instagram']});
});

test('live preview shows an Instagram card only when Instagram is a target, fitting phone width', async ({page}) => {
  await page.setViewportSize({width:360,height:800});
  await demo(page);
  await page.getByRole('button',{name:'Create a post',exact:true}).click();
  await page.getByRole('button',{name:'Generate photo draft'}).click();
  await expect(page.locator('.facebook-card')).toBeVisible();
  await expect(page.locator('.instagram-card')).toHaveCount(0);
  await page.getByRole('checkbox',{name:'Instagram',exact:true}).check();
  const card=page.locator('.instagram-card');
  await expect(card).toBeVisible();
  await expect(page.locator('.facebook-card')).toBeVisible();
  await expect(card.locator('.instagram-media img')).toBeVisible();
  await page.locator('#caption').fill('x'.repeat(200));
  await expect(card.locator('.instagram-caption')).toContainText('more');
  await expect(card.locator('.instagram-caption')).toContainText('מורה נהיגה');
  await expect(card).toContainText('2,200');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.getByRole('checkbox',{name:'Facebook',exact:true}).uncheck();
  await expect(page.locator('.facebook-card')).toHaveCount(0);
  await expect(card).toBeVisible();
});

test('a schedule can post to Instagram only and keeps that choice when reopened', async ({page}) => {
  await demo(page);
  await page.getByRole('link',{name:'Schedule',exact:true}).click();
  await page.getByRole('button',{name:'Add a schedule'}).click();
  await page.getByLabel('Schedule name').fill('Instagram only');
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('checkbox',{name:'Instagram',exact:true}).check();
  await dialog.getByRole('checkbox',{name:'Facebook',exact:true}).uncheck();
  await page.getByRole('button',{name:'Save schedule'}).click();
  const card=page.locator('.schedule-card').filter({hasText:'Instagram only'});
  await expect(card).toContainText('Instagram');
  await expect(card.locator('.target-icons b')).toHaveCount(1);
  await card.getByRole('button',{name:/Edit/}).click();
  await expect(page.getByRole('dialog').getByRole('checkbox',{name:'Instagram',exact:true})).toBeChecked();
  await expect(page.getByRole('dialog').getByRole('checkbox',{name:'Facebook',exact:true})).not.toBeChecked();
});

test('Activity shows Instagram stats for a published post and refreshes them, with a total on Overview', async ({page}) => {
  await demo(page);
  await expect(page.locator('#instagram-totals')).toContainText('Likes: 42');
  await page.getByRole('link',{name:'Activity',exact:true}).click();
  const card=page.locator('.activity-post[data-post-id="demo-published"]');
  await expect(card.locator('.instagram-stats')).toContainText('Likes: 42');
  await expect(card.locator('.instagram-stats')).toContainText('Comments: 7');
  await expect(card.locator('.instagram-stats')).toContainText('Reach: 1,280');
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await expect(page.getByText('Activity refreshed')).toBeVisible();
});

test('Open drafts on Overview lands on the Activity Drafts filter with every draft', async ({page}) => {
  await demo(page);
  await page.getByRole('link',{name:'Create a post',exact:true}).click();
  await page.getByRole('button',{name:'Generate photo draft'}).click();
  await expect(page.locator('#caption')).toBeVisible();
  await page.getByRole('link',{name:'Overview',exact:true}).click();
  await page.getByRole('link',{name:'Open drafts'}).click();
  await expect(page.getByRole('button',{name:/^Drafts/})).toHaveAttribute('aria-pressed','true');
  await expect(page.locator('.activity-feed .activity-post')).toHaveCount(4);
});
