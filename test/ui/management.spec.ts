import { test, expect } from '@playwright/test';

test('one connection, group administrator, named group grants and notifications persist', async ({ page })=>{
  page.on('pageerror', error=>{throw error;});
  await page.goto('http://127.0.0.1:8796');
  await expect(page.getByRole('textbox',{name:'发送给 Codex 的消息'})).toHaveCount(0);
  await page.getByLabel('App ID').fill('cli_0123456789abcdef');
  await page.getByLabel('App Secret').fill('fake-only');
  await page.getByText('保存并连接').click();
  await expect(page.getByText('已连接飞书',{exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'运行记录',exact:true})).toBeVisible();
  await expect(page.getByLabel('App Secret')).toHaveCount(0);
  await page.getByRole('button',{name:'访问管理'}).click();
  await expect(page.getByText('需求讨论群')).toHaveCount(0);
  await expect(page.getByText('测试群聊', {exact:true})).toBeVisible();
  const base = 'http://127.0.0.1:8796';
  const state = await (await page.request.get(base+'/api/state')).json();
  const set = async (route:string, data:object)=>{
    const res = await page.request.post(base+'/api/'+route, {data, headers:{'X-Bridge-Token':state.csrfToken}});
    expect(res.ok()).toBe(true);
  };
  await set('actors',{actorId:'ou_fixture',allow:true});
  await set('groups',{chatId:'oc_team',alias:'产品讨论群'});
  await page.reload();
  const access=page.getByRole('button',{name:'访问管理',exact:true});
  await access.click();
  const admin=page.locator('.group-admin');
  await expect(admin).toContainText('暂未设置管理员');
  await admin.getByRole('button',{name:'设置',exact:true}).click();
  const picker=page.getByRole('dialog',{name:'选择机器人管理员'});
  await picker.getByRole('radio',{name:/未知用户.*ixture/}).check();
  await picker.getByRole('button',{name:'确认设置',exact:true}).click();
  await expect(picker).toHaveCount(0);
  await expect(admin).toContainText('未知用户');
  await expect.poll(async()=> (await (await page.request.get(base+'/api/state')).json()).config.adminId).toBe('ou_fixture');
  await page.getByRole('button',{name:/私聊账号/}).click();
  await expect(admin).toHaveCount(0);
  const user=page.locator('.list-row').filter({hasText:'未知用户'}).filter({hasText:'已授权'});
  await expect(user.getByText('管理员',{exact:true})).toHaveCount(0);
  const dialog=page.getByRole('dialog');
  const close=async()=>{
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  };
  await user.click();
  await dialog.getByText('备注与详情').click();
  await dialog.getByLabel('用户备注').fill('测试账号');
  await dialog.getByText('保存备注').click();
  await expect(dialog.locator('strong')).toHaveText('测试账号');
  await close();
  await expect(page.locator('.list-row strong').getByText('测试账号')).toBeVisible();
  await page.getByRole('button',{name:/^群聊/}).first().click();
  await expect(admin).toContainText('测试账号');
  await page.getByText('产品讨论群',{exact:true}).click();
  await dialog.getByText('备注与详情').click();
  await dialog.getByLabel('群备注').fill('研发组');
  await dialog.getByText('保存备注').click();
  await expect(dialog.locator('strong')).toHaveText('研发组');
  await dialog.getByText('启用全群').click();
  await expect(page.getByText(/当前和未来加入/)).toBeVisible();
  await page.getByText('确认启用').click();
  await expect(dialog.getByText('已启用',{exact:true})).toBeVisible();
  await expect(dialog.getByText('自动带入近期群聊背景')).toHaveCount(0);
  await expect(dialog.getByText(/请先引用原消息/)).toBeVisible();
  await expect(dialog.getByText(/^工作目录/)).toBeVisible();
  await close();
  await page.getByRole('button',{name:'对话与通知'}).click();
  await expect(page.getByText('群聊默认工作目录')).toBeVisible();
  await page.getByText('对话指令', {exact:true}).click();
  const groupRules = page.getByRole('textbox', {name:'群聊指令'});
  const defaultGroupRules = state.config.instructionDefaults.roleInstructions;
  await expect(groupRules).toHaveValue(defaultGroupRules);
  await groupRules.fill('群成员只查询日志');
  await groupRules.blur();
  await expect.poll(async()=> (await (await page.request.get(base+'/api/state')).json()).config.roleInstructions).toBe('群成员只查询日志');
  await page.reload();
  await page.getByRole('button',{name:'对话与通知'}).click();
  await page.getByText('对话指令', {exact:true}).click();
  await expect(groupRules).toHaveValue('群成员只查询日志');
  await page.getByRole('button',{name:'群聊指令恢复默认'}).click();
  await expect.poll(async()=> (await (await page.request.get(base+'/api/state')).json()).config.roleInstructions).toBe(defaultGroupRules);
  const minutes=page.getByLabel('最短时长');
  await minutes.fill('1500');
  await minutes.press('Enter');
  await expect(page.getByRole('alert')).toContainText('1440');
  await minutes.fill('8');
  await minutes.press('Enter');
  await expect.poll(async()=> (await (await page.request.get(base+'/api/state')).json()).config.desktopNotificationMinMinutes).toBe(8);
  await page.reload();
  await access.click();
  await expect(admin).toContainText('测试账号');
  await page.getByText('研发组',{exact:true}).click();
  await expect(dialog.getByText('已启用', {exact:true})).toBeVisible();
  await dialog.getByText('停用',{exact:true}).click();
  await page.getByText('确认停用').click();
  await expect(dialog.getByText('未启用',{exact:true})).toBeVisible();
});

test('record filters and detail use names, protect raw ids and collapse diagnostics',async({page})=>{
  const at='2026-12-17T10:00:00Z';
  const op={at,updatedAt:'2026-12-17T10:00:15Z',status:'completed',sender:'小陈',actorId:'ou_secret',chatId:'oc_example'};
  await page.route('**/api/state',async route=>{
    const response=await route.fetch();
    const data=await response.json();
    Object.assign(data.config, {appId:'cli_0123456789abcdef',hasSecret:true,enabled:true});
    data.config.groups={oc_example:{alias:'测试群'}};
    data.operations=[{...op,group:true,summary:'查订单',id:'om_one'},{...op,id:'om_two',group:false,status:'failed',actorId:'ou_test',sender:'小李',summary:'查库存'}];
    await route.fulfill({response,json:data});
  });
  await page.route('**/api/records/detail',route=>route.fulfill({json:{id:'om_one',request:'请查询订单',result:'**订单已完成**\n\n[不安全链接](javascript:alert(1))\n\n![图片](https://example.com/tracker.png)',cwd:'test-dir'}}));
  await page.goto('http://127.0.0.1:8796');
  await expect(page.getByRole('heading',{name:'运行记录',exact:true})).toBeVisible();
  await expect(page.getByText(/保留 30 天/)).toBeVisible();
  await expect(page.getByText('查库存')).toBeVisible();
  await page.keyboard.press('Control+k');
  const search=page.getByRole('searchbox');
  await expect(search).toBeFocused();
  await search.fill('找不到');
  await expect(page.getByText('没有符合条件的任务')).toBeVisible();
  await page.getByText('清除搜索和筛选').click();
  await search.fill('订单');
  await expect(page.getByText('查库存')).toHaveCount(0);
  await search.clear();
  await page.getByLabel('任务来源').selectOption('oc_example');
  await page.getByLabel('发起人',{exact:true}).selectOption('ou_secret');
  await page.getByLabel('任务状态').selectOption('completed');
  await expect(page.getByText('查库存')).toHaveCount(0);
  await expect(page.getByText(/测试群 · 小陈/)).toBeVisible();
  await page.getByText('查订单').click();
  const detail=page.getByRole('dialog',{name:'任务详情'});
  await expect(detail.locator('.markdown strong')).toHaveText('订单已完成');
  await expect(detail.locator('.markdown a,.markdown img')).toHaveCount(0);
  await expect(detail.getByRole('button',{name:'复制执行结果'})).toBeVisible();
  await expect(page.getByText('ou_secret',{exact:true})).not.toBeVisible();
  await expect(page.locator('.technical[open]')).toHaveCount(0);
  await page.getByText('技术详情',{exact:true}).click();
  await expect(page.getByText('oc_example',{exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(detail).toHaveCount(0);
  await expect(page.getByRole('button',{name:/查订单/})).toBeFocused();
  await expect(page.getByLabel('任务来源')).toHaveValue('oc_example');
  await expect(page.getByLabel('发起人',{exact:true})).toHaveValue('ou_secret');
});

test('private accounts warn before granting access and keep notification settings across admin changes', async ({page})=>{
  const config={
    appId:'cli_0123456789abcdef',hasSecret:true,enabled:true,
    allowedActors:['ou_one','ou_old','ou_123456'],adminId:'ou_old',
    actors:{ou_wait:{name:'小周'},ou_one:{name:'李明',alias:'小李'},ou_old:{name:'小王'},ou_123456:{name:'小林'},ou_456789:{name:'小林'}},
    desktopNotificationTarget:{actorId:'ou_old',chatId:'oc_old',botAppId:'cli_0123456789abcdef'}
  };
  const state={
    config,csrfToken:'test',service:{version:'test'},connection:{status:'connected'},codex:{available:true},
    adminCandidates:['ou_wait','ou_one','ou_old','ou_123456','ou_456789'],
    pendingActors:[{actorId:'ou_wait',chatId:'oc_wait',lastSeenAt:new Date().toISOString()}]
  };
  const writes:object[]=[];
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/actors'){
      writes.push(route.request().postDataJSON());
      return route.fulfill({json:{ok:true}});
    }
    if(path==='/api/config'){
      const patch=route.request().postDataJSON();
      writes.push(patch);
      Object.assign(config,patch);
      return route.fulfill({json:{config}});
    }
    return route.fulfill({json:path==='/api/state'?state:{}});
  });
  await page.goto('/');
  await page.getByRole('button',{name:'访问管理',exact:true}).click();
  await page.getByRole('button',{name:/私聊账号/}).click();
  const rows=page.locator('.entry .list-row');
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  await expect(rows.locator('strong')).toHaveText(['小周','小李','小王','小林']);
  await button('小周的更多操作').click();
  await expect(button('设为管理员')).toHaveCount(0);
  await button('允许私聊').click();
  const warning=page.getByRole('dialog',{name:'允许「小周」私聊？'});
  await expect(warning).toContainText('群聊的只读限制不适用于私聊');
  await expect(warning).toContainText('Codex 历史会话、读写本机文件和执行命令');
  await button('取消').click();
  await expect(warning).toHaveCount(0);
  expect(writes).toEqual([]);

  const search=page.getByRole('searchbox');
  await search.fill('小林');
  await expect(rows).toHaveCount(1);
  await button('小林的更多操作').click();
  await expect(button('设为管理员')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:/^群聊/}).first().click();
  const admin=page.locator('.group-admin');
  const settings=admin.getByRole('button',{name:'设置',exact:true});
  await expect(page.locator('.access-switcher')).not.toContainText('机器人管理员');
  await expect(admin).toContainText('机器人管理员');
  await expect(admin).toContainText('小王');
  await expect(admin.getByRole('button')).toHaveCount(1);
  await expect(admin.locator('[popover]')).toHaveCount(0);
  await settings.click();
  const picker=page.getByRole('dialog',{name:'选择机器人管理员'});
  const confirm=picker.getByRole('button',{name:'确认设置'});
  const find=picker.getByRole('searchbox',{name:'搜索姓名或备注'});
  const candidate=picker.getByRole('radio',{name:/小林 · 456789/});
  const none=picker.getByRole('radio',{name:'不设置管理员'});
  await expect(find).toBeFocused();
  await expect(picker.getByRole('radio').first()).toHaveAccessibleName('不设置管理员');
  await expect(picker.getByRole('radio',{name:/小王/})).toBeChecked();
  await expect(confirm).toBeDisabled();
  await expect(picker).toContainText('私聊授权和默认通知接收人保持不变');
  for (const term of ['李明','小李']) {
    await find.fill(term);
    await expect(picker.getByRole('radio')).toHaveCount(2);
    await expect(none).toBeVisible();
    await expect(picker.getByRole('radio',{name:/小李/})).toBeVisible();
  }
  await find.fill('不存在的姓名');
  await expect(picker.getByRole('radio')).toHaveCount(1);
  await expect(none).toBeVisible();
  await expect(confirm).toBeDisabled();
  await find.fill('小林');
  await expect(picker.getByRole('radio')).toHaveCount(3);
  await expect(picker.getByRole('radio',{name:/小林 · 123456/})).toBeVisible();
  await candidate.check();
  await expect(confirm).toBeEnabled();
  await expect(picker).toContainText('更换为 小林 · 456789');
  await page.keyboard.press('Control+k');
  await expect(find).toBeFocused();
  await find.fill('李明');
  await expect(confirm).toBeDisabled();
  await picker.getByRole('button',{name:'取消',exact:true}).click();
  await expect(picker).toHaveCount(0);
  await expect(admin).toContainText('小王');
  expect(writes).toEqual([]);
  await settings.click();
  await expect(find).toHaveValue('');
  await expect(picker.getByRole('radio',{name:/小王/})).toBeChecked();
  await candidate.check();
  await confirm.click();
  await expect(picker).toHaveCount(0);
  await expect(admin).toContainText('小林');
  expect(writes).toEqual([{adminId:'ou_456789'}]);
  await settings.click();
  await expect(candidate).toBeChecked();
  await none.check();
  await expect(picker).toContainText('所有群聊将暂时没有机器人管理员');
  await expect(confirm).toBeEnabled();
  await picker.getByRole('button',{name:'取消',exact:true}).click();
  await expect(admin).toContainText('小林');
  expect(writes).toHaveLength(1);
  await settings.click();
  await expect(candidate).toBeChecked();
  await none.check();
  await confirm.click();
  await expect(picker).toHaveCount(0);
  await expect(admin).toContainText('暂未设置管理员');
  await expect(settings).toBeVisible();
  await page.getByRole('button',{name:/私聊账号/}).click();
  await expect(rows.locator('strong')).toHaveText(['小周','小李','小王','小林']);
  await expect(rows.getByText('管理员',{exact:true})).toHaveCount(0);
  await expect(rows.filter({hasText:'小王'})).toContainText('默认通知接收人');
  await expect(rows.filter({hasText:'小林'})).toContainText('已授权');
  expect(writes).toEqual([{adminId:'ou_456789'},{adminId:''}]);

  await rows.filter({hasText:'小周'}).click();
  await expect(button('设为管理员并接收通知')).toHaveCount(0);
  await button('允许私聊').click();
  await expect(warning).toBeVisible();
  expect(writes).toHaveLength(2);
  await button('确认授权').click();
  await expect.poll(()=>writes.slice(2)).toEqual([{actorId:'ou_wait',allow:true,setup:false}]);
});

test('initial setup remains explicit and a pending account can manage groups without private access', async ({page})=>{
  const config={appId:'cli_0123456789abcdef',hasSecret:true,enabled:true,allowedActors:[],adminId:'',actors:{ou_wait:{name:'小周'}}};
  const state={config,csrfToken:'test',service:{version:'test'},connection:{status:'connected'},codex:{available:true},
    adminCandidates:['ou_wait'],pendingActors:[{actorId:'ou_wait',chatId:'oc_wait',lastSeenAt:new Date().toISOString()}]};
  const writes:object[]=[];
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/config' || path==='/api/actors'){
      const data=route.request().postDataJSON();
      writes.push(data);
      if(path==='/api/config') Object.assign(config,data);
      return route.fulfill({json:{config}});
    }
    return route.fulfill({json:path==='/api/state'?state:{}});
  });
  await page.setViewportSize({width:375,height:680});
  await page.goto('/');
  await page.getByRole('button',{name:'访问管理'}).click();
  const admin=page.locator('.group-admin');
  const settings=admin.getByRole('button',{name:'设置',exact:true});
  await expect(admin).toBeInViewport();
  await expect(settings).toBeInViewport();
  expect(await page.locator('.content').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole('button',{name:/私聊账号/}).click();
  await page.locator('.list-row').filter({hasText:'小周'}).click();
  await page.getByRole('button',{name:'设为管理员并接收通知'}).click();
  const setup=page.getByRole('dialog',{name:'允许「小周」私聊并设为管理员？'});
  await expect(setup).toContainText('默认通知接收人');
  await expect(setup).toContainText('可能接触你的隐私');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  expect(writes).toEqual([]);
  await page.getByRole('button',{name:/^群聊/}).first().click();
  await settings.click();
  const picker=page.getByRole('dialog',{name:'选择机器人管理员'});
  const none=picker.getByRole('radio',{name:'不设置管理员'});
  const confirm=picker.getByRole('button',{name:'确认设置'});
  await expect(none).toBeChecked();
  await expect(confirm).toBeDisabled();
  await picker.getByRole('radio',{name:/小周/}).check();
  await expect(confirm).toBeInViewport();
  await confirm.click();
  await expect(admin).toContainText('小周');
  await expect(settings).toBeInViewport();
  expect(await page.locator('.content').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole('button',{name:/私聊账号/}).click();
  await expect(page.locator('.list-row')).toContainText('待授权');
  await page.getByRole('button',{name:'小周的更多操作'}).click();
  await page.getByRole('button',{name:'拒绝',exact:true}).click();
  await expect(page.getByRole('dialog')).toContainText('仍是所有群的机器人管理员');
  expect(writes).toEqual([{adminId:'ou_wait'}]);
  await page.getByRole('button',{name:'取消',exact:true}).click();
  await page.getByRole('button',{name:/^群聊/}).first().click();
  await settings.click();
  await expect(picker.getByRole('radio')).toHaveCount(2);
  await expect(picker.getByRole('radio',{name:/小周/})).toBeChecked();
  await none.check();
  await expect(picker).toContainText('所有群聊将暂时没有机器人管理员');
  await confirm.click();
  await expect(admin).toContainText('暂未设置管理员');
  expect(writes).toEqual([{adminId:'ou_wait'},{adminId:''}]);
});
