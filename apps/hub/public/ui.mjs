import { studioProjects, importStudio } from './studio.mjs';

const esc = x => String(x ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const icons = {
    teams: 'M3 20v-2a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v2 M9.5 3a3.5 3.5 0 1 0 0 7 3.5 3.5 0 1 0 0-7 M16 3a3.5 3.5 0 0 1 0 7 M18 13q4 1 4 6',
    terminals: 'M3 4h18v16H3z M7 9l3 3-3 3 M13 15h4',
    skills: 'M12 2l10 5-10 5L2 7z M2 12l10 5 10-5 M2 17l10 5 10-5',
    memories: 'M4 6a8 3.5 0 1 0 16 0 8 3.5 0 1 0-16 0v12a8 3.5 0 0 0 16 0V6 M4 12a8 3.5 0 0 0 16 0',
    game: 'M7 6h10q3 0 4 6l1 5q-1 4-5 0l-2-2H9l-2 2q-4 4-5 0l1-5q1-6 4-6 M6 11h4 M8 9v4 M15 11h.1 M18 10h.1',
    pen: 'M3 21l4-1 14-14-3-3L4 17z M14 7l3 3 M12 21h9',
    branch: 'M12 8v4H5v4 M12 12h7v4 M9 3h6v5H9z M2 16h6v5H2z M16 16h6v5h-6z',
    code: 'M7 7l-5 5 5 5 M17 7l5 5-5 5 M14 4l-4 16',
    shield: 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5z M8 11l3 3 5-5',
    arrow: 'M2 12h19m-6-6 6 6-6 6',
    download: 'M12 3v12m-5-5 5 5 5-5 M4 15v5h16v-5',
    upload: 'M12 16V3M7 8l5-5 5 5 M4 15v5h16v-5',
    plus: 'M12 5v14M5 12h14',
    play: 'M6 4v16l14-8z',
    stop: 'M5 5h14v14H5z',
    check: 'M5 12l5 5 10-10',
    trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7',
    close: 'M6 6l12 12M18 6 6 18',
    refresh: 'M20 10a8 8 0 0 0-15-3L3 10m0-6v6h6M4 14a8 8 0 0 0 15 3l2-3m0 6v-6h-6',
    clock: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0 M12 7v5l3 2',
    send: 'M3 4l18 8-18 8 3-8z M6 12h15',
    inbox: 'M3 13l4-9h10l4 9v7H3z M3 13h6l1 3h4l1-3h6',
    copy: 'M8 8h12v13H8z M4 16V3h12',
    search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
    bolt: 'M14 2L4 14h7l-1 8 10-13h-7z',
    down: 'M6 9l6 6 6-6',
};
const icon = id => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[id]}"/></svg>`;
const pages = {
    teams: ['顺序流程', '定义角色和交接顺序，让不同终端的 Agent 协作处理任务。'],
    terminals: ['终端', '查看本机的引擎配置和各终端的技能。'],
    skills: ['技能库', '按来源查找技能，绑定给选定的 Agent 或角色。'],
    memories: ['角色记忆', '为选定的 Agent 或角色保存工作约定和偏好。'],
};
const stages = {
    waiting: '等待事件', running: '执行中', done: '已完成', rejected: '未通过', withdrawn: '已撤回', failed: '执行失败',
    queued: '排队中', succeeded: '已交接', cancelled: '已取消', expired: '已超时', superseded: '已替换',
};
const option = (id, label, selected) => `<option value="${esc(id)}" ${id === selected ? 'selected' : ''}>${esc(label)}</option>`;
const pill = (text, color = '') => `<span class="pill ${color}">${esc(text)}</span>`;
// Both the unified workbench and the source-only fallback use the same controls.
// Scope every selector and event to this panel so forms in other tabs stay independent.
export function mountTools(root, initial, bridge) {
    const $ = selector => root.querySelector(selector);
    const token = document.querySelector('meta[name=hub-token]').content;
    const listeners = new AbortController();
    const listen = (event, handler) => root.addEventListener(event, handler, { signal: listeners.signal });
    const label = id => id === 'offline' ? '离线模拟' : db.terminals.find(t => t.id === id)?.label ?? id;
    const newId = () => 'team-' + crypto.randomUUID().slice(0, 8);
    const main = $('#main'), editor = $('#editor');
    let db, page = Object.hasOwn(pages, initial) ? initial : 'teams', teamId = 'studio', snapshot, scope, taskId, draft, studio, selected;
    let busy = false, polling = false, noticeTimer, queuedPage, sourceFilter, stale = false;
    const drafts = new Map();
    let preferredScope, destination;
    let initialFlow
    const flowValues = () => JSON.stringify([...new FormData($('#edit'))])
    const editedFlow = () => editor.open && !!$('#edit') && flowValues() !== initialFlow
    editor.addEventListener('close', reportDraft, { signal: listeners.signal })
    function reportDraft() {
        bridge?.draft(editedFlow() || !!$('#dispatch textarea')?.value.trim() || !!$('#memory textarea')?.value.trim() ||
            [...drafts].some(([key, value]) =>
                key.startsWith('task/') && (page !== 'teams' || key !== 'task/' + teamId) && value.text.trim() ||
                key.startsWith('note/') && (page !== 'memories' || key !== 'note/' + scope) && value.trim()));
    }
    function locate(id, task) {
        if (busy) { destination = { id, task }; return; }
        void run(async () => {
            await reload('teams', id);
            const found = id === teamId && snapshot?.tasks.some(t => t.id === task);
            taskId = found ? task : null;
            updateTasks();
            if (!found) notify('这项工作已结束或不再可用。');
            else {
                $('#task').focus();
                $('#history').scrollIntoView({ block: 'center' });
            }
        });
    }
    let failures = 0, retryAt = 0, publishing = false, lastSynced;
    const pending = new Map();

    // The native session deduplicates by task ID. Persist only the intent digest
    // and ID in this tab so retrying after a reload never stores task content.
    async function intent(id, session, text, method) {
        const bytes = new TextEncoder().encode(JSON.stringify([id, session, text, method]));
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        const key = 'mariana.sequence.' + btoa(String.fromCharCode(...new Uint8Array(digest)));
        let task = pending.get(key);
        try { task ??= sessionStorage.getItem(key); } catch { /* private session */ }
        task ??= 'task-' + crypto.randomUUID();
        pending.set(key, task);
        try { sessionStorage.setItem(key, task); } catch { /* in-memory fallback */ }
        return { task, text, method, session, acknowledge() {
            pending.delete(key);
            try { sessionStorage.removeItem(key); } catch { /* private session */ }
        } };
    }
    const unresolved = new Map();
    function reconcile() {
        const attempt = unresolved.get(teamId);
        if (!attempt || attempt.session !== snapshot?.session || !snapshot?.tasks.some(t => t.id === attempt.task)) return false;
        unresolved.delete(teamId);
        attempt.acknowledge();
        taskId = attempt.task;
        const field = $('#dispatch textarea');
        if (field.value.trim() === attempt.text && ($('#dispatch [name=method]')?.value.trim() ?? '') === attempt.method) {
            field.value = '';
            drafts.delete('task/' + teamId);
        }
        notify('已确认任务发布，可在执行记录中查看。');
        return true;
    }

    function show(target) {
        if ((target === page && !stale) || !Object.hasOwn(pages, target)) {
            queuedPage = undefined;
            return;
        }
        if (busy) {
            queuedPage = target;
            return;
        }
        editor.close();
        if (!db) { page = target; return; }
        if (stale) {
            stale = false;
            // A configuration dialog in another tab can update this same scope.
            // Refresh before offering to write, retaining unrelated drafts.
            main.inert = true;
            void run(async () => {
                try {
                    await reload(target);
                } catch (error) {
                    stale = true;
                    main.innerHTML = '<section class="panel library"><h2>暂时无法刷新资料</h2><button data-do="refresh">重试</button></section>';
                    throw error;
                } finally { main.inert = false; }
            });
            return;
        }
        switchPage(target);
    }
    function remember() {
        if (page === 'teams' && $('#dispatch')) {
            drafts.set('task/' + teamId, { text: $('#dispatch textarea').value, method: $('#dispatch [name=method]')?.value });
        }
        if (page === 'memories' && scope && $('#memory')) drafts.set('note/' + scope, $('#memory textarea').value);
        if (page === 'skills' && $('#query')) {
            drafts.set('skills/' + scope, { selected, query: $('#query').value, filter: $('#filter').value });
        }
    }
    function switchPage(target) {
        remember();
        page = target;
        render();
        if (bridge) root.host.scrollTop = 0;
    }

    function notify(message) {
        $('#notice').textContent = message;
        $('#notice').hidden = false;
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => $('#notice').hidden = true, 4500);
    }
    async function call(op, fields = {}) {
        const res = await fetch('/api', {
            // A stalled read must release the polling lock. Never retry a write here.
            signal: op === 'status' ? AbortSignal.timeout(4500) : undefined,
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Token': token },
            body: JSON.stringify({ op, ...fields }),
        });
        const reply = await res.json();
        if (!reply.ok) throw Object.assign(new Error(reply.error), { rejected: res.status < 500 });
        return reply.data;
    }
    async function run(fn) {
        if (busy) return;
        busy = true;
        try { await fn(); }
        catch (error) {
            if (editor.open) $('#editor-error').textContent = error.message;
            else notify(error.message);
        } finally {
            busy = false;
            if (destination) {
                const next = destination;
                destination = undefined;
                locate(next.id, next.task);
            } else if (queuedPage) show(queuedPage);
        }
    }
    function team() { return db.teams.find(item => item.id === teamId); }
    function running() { return db.active.find(item => item.id === teamId); }
    function roleGroups() {
        const groups = { '共享 Agent': [], 'Agent 对话': [], '虚拟团队': [], '顺序流程': [] };
        for (const agent of db.agents ?? []) {
            const token = agent.scope.split('/')[agent.scope.startsWith('member/') ? 2 : 1];
            const short = agent.shared || agent.scope.startsWith('chat/') ? ' · ' + token.slice(0, 6) : '';
            const group = agent.shared ? '共享 Agent' : agent.scope.startsWith('chat/') ? 'Agent 对话' : '虚拟团队';
            groups[group].push([agent.scope, agent.label + ' · ' + label(agent.engine) + short]);
        }
        for (const t of db.teams) for (const step of t.steps) {
            groups['顺序流程'].push([t.id + '/' + step.role, t.name + ' · ' + step.members.map(m => m.label).join(' / ')]);
        }
        return groups;
    }
    function roleSelect() {
        const options = Object.entries(roleGroups()).map(([kind, rows]) => rows.length ?
            `<optgroup label="${kind}">${rows.map(([id, name]) => option(id, name, scope)).join('')}</optgroup>` : '').join('');
        const placeholder = scope ? '' : '<option value="" selected disabled>请选择角色</option>';
        return `<label class="row">适用角色<select id="scope" aria-label="适用角色">${placeholder}${options}</select></label>`;
    }
    async function reload(target = page, nextTeam = teamId) {
        const latest = await call('index');
        if (!latest.teams.some(t => t.id === nextTeam)) nextTeam = latest.teams[0].id;
        const active = latest.active.some(a => a.id === nextTeam);
        let state = null, offline = false;
        if (active) {
            try {
                state = await call('status', { id: nextTeam, observe: true });
                if (!state) latest.active = latest.active.filter(a => a.id !== nextTeam);
            } catch {
                offline = true;
                if (teamId === nextTeam) state = snapshot;
            }
        }
        remember();
        for (const [key, saved] of drafts) if (key.startsWith('skills/')) {
            // The same Agent can be edited in a conversation or the project
            // inspector. Keep search filters, but never restore stale bindings.
            const id = key.slice(7);
            if (JSON.stringify(db.bindings[id]) !== JSON.stringify(latest.bindings[id])) delete saved.selected;
        }
        db = latest;
        const groups = roleGroups();
        if (!Object.values(groups).some(rows => rows.some(([id]) => id === preferredScope))) preferredScope = undefined;
        // Built-in workflow seats are always available, even in an empty Hub.
        // Require an explicit selection before writing any of their resources.
        scope = preferredScope ?? groups['共享 Agent'][0]?.[0] ?? groups['Agent 对话'][0]?.[0] ?? groups['虚拟团队'][0]?.[0] ?? '';
        if (teamId !== nextTeam) taskId = null;
        teamId = nextTeam;
        snapshot = state;
        retryAt = 0;
        failures = offline ? 1 : 0;
        lastSynced = offline ? undefined : new Date();
        page = target;
        render();
    }
    function render() {
        const nav = id => `<button data-page="${id}" class="${page === id ? 'current' : ''}">${icon(id)}${pages[id][0]}</button>`;
        if (!bridge) $('#sidebar').innerHTML = `<div class="brand"><img src="/mark.svg" alt="">Mariana <span>Hub</span></div>
            <nav><small>工作台</small>${nav('teams')}${nav('terminals')}<small>资源管理</small>${nav('skills')}${nav('memories')}</nav>
            <div class="local"><i></i><div>本地服务已连接<small>${esc(location.host)}</small></div></div>`;
        const [title, description] = pages[page];
        const back = bridge && page === 'teams' ? '<button data-page="team" class="plain"><span aria-hidden="true">←</span>返回组织管理</button>' : '';
        const refresh = `<button data-do="refresh" class="plain" title="刷新数据">${icon('refresh')}刷新</button>`;
        main.innerHTML = `${bridge ? '' : `<div class="top"><span>Mariana Hub</span><b>/</b> ${title}${refresh}</div>`}
            <div class="container">${back}<header><div><h1>${title}</h1><p>${description}</p></div>
            <div class="row">${bridge ? refresh : ''}
            ${page === 'teams' ? `<button data-do="import">${icon('upload')}导入 Rowboat</button><button data-do="restore">导入配置</button><button class="primary" data-do="new">${icon('plus')}新建流程</button>` : ''}</div></header>
            ${({ teams: teamPage, terminals: terminalsPage, skills: skillsPage, memories: memoriesPage })[page]()}</div>`;
        if (page === 'teams') {
            const saved = drafts.get('task/' + teamId);
            if (saved) $('#dispatch textarea').value = saved.text;
            if (saved?.method !== undefined && $('#dispatch [name=method]')) $('#dispatch [name=method]').value = saved.method;
            reconcile();
            updateTasks();
            reportDraft();
        }
        if (page === 'memories') {
            $('#memory textarea').value = drafts.get('note/' + scope) ?? '';
            reportDraft();
        }
        if (page === 'skills') {
            const saved = drafts.get('skills/' + scope);
            if (saved?.selected) selected = saved.selected;
            $('#query').value = sourceFilter ? '' : saved?.query ?? '';
            $('#filter').value = sourceFilter ?? saved?.filter ?? '';
            sourceFilter = undefined;
            skillList();
        }
    }

    const external = t => t.steps.some(step => step.members.some(m => m.engine !== 'offline'));
    function teamPage() {
        const t = team(), active = running(), gated = t.steps[0].requires_method;
        const glyphs = ['game', 'pen', 'branch', 'code', 'shield', 'skills', 'terminals', 'check'];
        const nodes = t.steps.map((step, i) => `<div class="node"><small>0${i + 1}</small>
            <div class="glyph c${i % 5}">${icon(glyphs[i])}</div>
            <strong>${step.members.map(m => esc(m.label)).join(' / ')}</strong>
            <span>${[...new Set(step.members.map(m => esc(label(m.engine))))].join(' · ')}</span></div>`);
        return `<section class="panel flow">
            <div class="row cardhead">
                <div class="switcher"><select id="team" aria-label="切换团队">${db.teams.map(x => option(x.id, x.name + (x.id !== t.id && db.active.some(a => a.id === x.id) ? ' · 运行中' : ''), t.id)).join('')}</select>${icon('down')}</div>
                ${active ? pill('已启动', 'ok') : pill('未启动')}
                <div class="row controls">
                    ${!active && !['studio', 'review'].includes(t.id) ? `<button data-do="remove" class="plain" title="删除自定义团队" aria-label="删除团队">${icon('trash')}</button>` : ''}
                    <button data-do="export" class="plain" title="导出 CLI 团队配置" aria-label="导出配置">${icon('download')}</button>
                    <button data-do="clone" class="plain">${icon('copy')}编辑副本</button>
                    <button data-do="${active ? 'stop' : 'start'}" class="${active ? '' : 'primary'}">${icon(active ? 'stop' : 'play')}${active ? '停止团队' : '启动团队'}</button>
                </div>
            </div>
            <div class="canvas">${nodes.join(icon('arrow'))}</div>
            <div class="legend"><span>${icon('branch')}${t.steps.length} 步顺序执行</span>
                <span>${icon('bolt')}${gated ? '等待能力事件' : '发布后自动执行'}</span>
                <span>${external(t) ? !db.capabilities.acp ? '当前构建未启用 ACP，请切换到离线团队' : active?.includeContext ? '已载入角色资料' : '外部引擎 · 未载入角色资料' : '离线演练仅模拟交接，不调用模型'}</span>
            </div></section>
            <div class="split"><section class="panel compose">
            <h2>${icon('send')}发布任务</h2>
            <p id="sync-status" role="status" hidden></p>
            <form id="dispatch"><textarea name="text" required maxlength="8192" aria-label="任务内容" placeholder="描述团队需要完成的任务…"></textarea>
            ${gated ? '<label>所需能力<input name="method" required value="build" pattern="[A-Za-z0-9._\\-]+" maxlength="128"></label>' : ''}
            <button class="primary">${icon('send')}${active ? '发布任务' : '启动并发布'}</button></form>
            ${gated ? `<div class="event"><h2>${icon('bolt')}触发事件</h2>
                <form id="event"><select name="member" aria-label="成员">${t.steps[0].members.map(m => option(m.id, m.label)).join('')}</select>
                <input name="method" required aria-label="能力" value="build" maxlength="128">
                <button name="grant" value="yes" ${active ? '' : 'disabled'}>上线</button><button name="grant" value="no" ${active ? '' : 'disabled'}>下线</button></form>
                <p id="methods"></p></div>` : ''}</section>
            <section class="panel tasks"><h2>${icon('clock')}执行记录<span id="count"></span></h2><div id="history"></div></section></div>`;
    }
    function updateTasks() {
        if (page !== 'teams') return;
        const warning = $('#sync-status');
        warning.hidden = !failures && !publishing;
        warning.textContent = publishing ? '正在核对发布结果…' : failures ?
            '进度暂未更新，正在重新连接…' + (lastSynced ? ' 上次同步 ' + lastSynced.toLocaleTimeString('zh-CN') : '') : '';
        $('#dispatch button').disabled = !!failures || publishing;
        root.querySelectorAll('[data-do=stop],[data-do=start],#event button').forEach(b => {
            b.disabled = !!failures || publishing || (!!b.closest('#event') && !running());
        });
        const tasks = snapshot?.tasks.slice().reverse() ?? [];
        if ($('#methods')) $('#methods').textContent = '可用能力 · ' + (Object.entries(snapshot?.methods ?? {})
            .flatMap(([id, methods]) => methods.map(method => id + ' / ' + method)).join('，') || '暂无');
        $('#count').textContent = tasks.length;
        const task = tasks.find(item => item.id === taskId) || tasks[0];
        root.querySelectorAll('.node').forEach((node, i) => {
            node.classList.toggle('highlight', !!task && task.step === i && ['running', 'waiting'].includes(task.stage));
            node.classList.toggle('complete', !!task && (task.step > i || task.stage === 'done'));
        });
        if (!task) {
            $('#history').innerHTML = `<div class="empty">${icon('inbox')}<strong>还没有任务</strong>发布后在这里查看进度和交接结果</div>`;
            return;
        }
        const result = task.result?.startsWith('simulated:') ? '模拟交接完成 · ' + task.result.slice(10) : task.result;
        const members = new Map(team().steps.flatMap(s => s.members.map(m => [m.id, m.label])));
        const pending = ['running', 'waiting'].includes(task.stage);
        $('#history').innerHTML = `<div class="row">
            <select aria-label="选择任务" id="task">${tasks.map(t => option(t.id, t.text.slice(0, 45) + ' · ' + t.id.slice(-6), task.id)).join('')}</select>
            ${pill(stages[task.stage], task.stage === 'done' ? 'ok' : pending ? 'wait' : 'bad')}
            ${pending && !failures && !publishing ? '<button data-do="cancel" class="plain">撤回</button>' : ''}</div>
            <small>${esc(task.id)}${task.method ? ' · ' + esc(task.method) : ''}</small>
            <div class="timeline">${task.history.map(record => `<div>${icon(record.status === 'succeeded' ? 'check' : 'clock')}${esc(members.get(record.target) || record.target)}<span>${esc(stages[record.status] || record.status)}</span></div>`).join('')}</div>
            ${task.stage === 'waiting' ? `<p>等待${esc(team().steps[task.step]?.members.map(m => m.label).join(' / '))} 的「${esc(task.method)}」能力上线。</p>
                ${failures ? '' : '<button class="plain" data-do="condition">前往触发事件</button>'}` : ''}
            ${task.stage === 'failed' ? '<p>执行失败，请检查引擎的登录状态、ACP 配置或返回格式。</p>' : ''}
            ${result ? `<pre>${esc(result)}</pre>` : ''}`;
    }
    function terminalsPage() {
        return `<div class="grid">${db.terminals.map((t, i) => `<section class="panel terminal">
            <div class="row"><div class="glyph c${i}">${icon('terminals')}</div><h2>${esc(t.label)}</h2>
            ${pill(i === 0 ? '内置' : t.installed ? '已发现配置' : '未发现配置', t.installed ? 'ok' : '')}</div>
            <p>${i === 0 ? '本地演练，不调用模型' : t.id === 'codemaker' ? '仅支持读取本机技能目录' : db.capabilities.acp ? '使用本机已有的登录与配置' : '仅可保存配置'}</p>
            <div class="row">${i ? `<button data-filter="${t.id}">${icon('skills')}${t.skillCount} 个技能</button>` : ''}
            ${t.id !== 'codemaker' ? `<button data-engine="${t.id}" class="plain">${bridge ? '新建对话' : '创建 Agent'} ${icon('arrow')}</button>` : ''}</div></section>`).join('')}</div>
            <p>${db.capabilities.acp ? '已启用 ACP。调用外部引擎还需有效的连接器、登录和模型权限。' : '当前构建未启用 ACP。仅离线模拟可运行。'}</p>`;
    }
    function skillsPage() {
        selected = new Set(db.bindings[scope] ?? []);
        return `<section class="panel library">
            <div class="row">${roleSelect()}<button class="primary" data-do="bind" ${scope ? '' : 'disabled'}>保存绑定</button></div>
            <p>${scope ? '最多绑定 8 个技能。向外部引擎发送前会单独确认，离线模拟不加载资料。' : '请先创建 Agent，或选择已有的流程角色。仍可浏览和筛选技能。'}</p>
            <div class="row filters"><label>${icon('search')}<input id="query" placeholder="搜索技能" type="search"></label>
            <select id="filter" aria-label="按终端筛选"><option value="">所有来源</option>${db.terminals.slice(1).map(t => option(t.id, t.label)).join('')}<option value="shared">共享目录</option></select>
            <small id="summary"></small></div>
            <div class="scroll"><table><thead><tr><th>绑定技能</th>${db.terminals.slice(1).map(t => `<th>${esc(t.label)}</th>`).join('')}<th>共享</th></tr></thead><tbody></tbody></table></div></section>`;
    }
    function skillList() {
        const items = db.skills.filter(s => (!$('#filter').value || s.terminals.includes($('#filter').value)) &&
            s.name.toLowerCase().includes($('#query').value.toLowerCase()));
        $('#summary').textContent = items.length + ' 个技能 · 已选 ' + selected.size;
        const columns = [...db.terminals.slice(1).map(t => t.id), 'shared'];
        $('tbody').innerHTML = items.map(s => `<tr><td><label><input type="checkbox" data-skill="${esc(s.id)}"
            ${selected.has(s.id) ? 'checked' : ''} ${!scope || (s.different && !selected.has(s.id)) ? 'disabled' : ''}>${esc(s.name)}
            ${s.different ? pill('版本冲突', 'bad') : ''}</label></td>${columns.map(id => `<td>${s.terminals.includes(id) ? icon('check') : '–'}</td>`).join('')}</tr>`).join('') ||
            '<tr><td colspan="6">无匹配技能</td></tr>';
        for (const id of selected) if (!db.skills.some(s => s.id === id)) {
            $('tbody').insertAdjacentHTML('afterbegin', `<tr><td><label><input type="checkbox" data-skill="${esc(id)}" checked>${esc(id)} · 已移除</label></td></tr>`);
        }
    }
    function memoriesPage() {
        const notes = db.memories.filter(item => item.scope === scope).reverse();
        return `<section class="panel library">${roleSelect()}
            <p>${scope ? '记忆保存在本机，确认后才会发送给外部引擎。请勿写入密钥或敏感信息。' : '请先创建 Agent，或选择已有的流程角色。'}</p>
            <form id="memory"><textarea required name="text" maxlength="2048" placeholder="添加偏好或工作约定，每条最多 2048 字节…" aria-label="记忆内容" ${scope ? '' : 'disabled'}></textarea>
            <button class="primary" ${scope ? '' : 'disabled'}>${icon('plus')}添加记忆</button></form></section>
            <h2>已保存的记忆 · ${notes.length}</h2>
            ${notes.map(item => `<section class="panel note"><div class="row"><small>${esc(new Date(item.createdAt).toLocaleString())}</small>
                <button data-delete="${esc(item.id)}" class="plain">删除</button></div><pre>${esc(item.text)}</pre></section>`).join('') || '<p>当前角色还没有记忆。</p>'}`;
    }

    function begin(source, engine = 'offline') {
        draft = source ? structuredClone(source) : { name: engine === 'offline' ? '' : label(engine) + ' 助手', steps: [] };
        draft.id = newId();
        if (!source) appendStep(engine);
        initialFlow = undefined;
        showEditor();
    }
    function appendStep(engine) {
        const role = 'role-' + crypto.randomUUID().slice(0, 6);
        const name = role;
        draft.steps.push({ name, role, action: name, decision: 'approved',
            members: [{ id: role, label: engine === 'offline' ? '' : label(engine), engine }] });
    }
    function modal(title, fields) {
        editor.innerHTML = `<div class="row"><h2>${title}</h2><button class="plain" data-do="close" aria-label="关闭">${icon('close')}</button></div>
            ${fields}<div id="editor-error" role="alert"></div>`;
        if (!editor.open) editor.showModal();
    }
    function showEditor() {
        modal('创建顺序流程', `<form id="edit">
            <label>团队名称<input name="name" required value="${esc(draft.name)}" placeholder="如：发布协作组" maxlength="80"></label>
            <div class="row"><strong>交接顺序</strong><small>${draft.steps.length} / 8</small></div>
            <div class="rows">${draft.steps.map((step, i) => `<div class="row"><b>0${i + 1}</b>
                <input aria-label="岗位 ${i + 1}" placeholder="岗位名称" name="label" required maxlength="80" value="${esc(step.members[0].label)}">
                <select aria-label="引擎 ${i + 1}" name="engine">${['offline', 'codex', 'claude-code', 'dsh'].map(id => option(id, label(id), step.members[0].engine)).join('')}</select>
                <button type="button" class="plain" data-remove="${i}" aria-label="移除岗位" ${draft.steps.length === 1 ? 'disabled' : ''}>${icon('close')}</button></div>`).join('')}</div>
            <button type="button" data-do="append" ${draft.steps.length === 8 ? 'disabled' : ''}>${icon('plus')}添加岗位</button>
            <label><input type="checkbox" name="gate" ${draft.steps[0].requires_method ? 'checked' : ''}>首个岗位等待能力上线事件</label>
            <p>创建后可为新团队单独绑定技能和记忆。保存配置不会启动引擎。</p>
            <button class="primary">保存团队</button></form>`);
        initialFlow ??= flowValues();
        reportDraft();
    }
    function readDraft() {
        const data = new FormData($('#edit'));
        draft.name = data.get('name').trim();
        draft.steps.forEach((step, i) => {
            step.members[0].label = data.getAll('label')[i].trim();
            step.members[0].engine = data.getAll('engine')[i];
            if (!i) step.requires_method = data.has('gate');
        });
    }

    function openImport() {
        studio = null;
        modal('导入 Rowboat Studio', `<form id="import">
            <p>选择 Studio 团队 JSON。只提取项目、岗位和成员，按制作人及组员顺序生成离线流程。原始文件留在浏览器。</p>
            <input type="file" required accept=".json" id="file" aria-label="Studio 配置">
            <label>选择项目<select required name="project" id="projects"></select></label>
            <button class="primary">预览团队</button></form>`);
    }
    async function activate() {
        const t = team();
        let includeContext = false;
        if (external(t)) {
            if (!db.capabilities.acp) throw new Error('当前构建未启用 ACP，请使用离线团队。');
            const engines = [...new Set(t.steps.flatMap(s => s.members.map(m => m.engine)).filter(e => e !== 'offline'))];
            if (!confirm('启动后，任务和上游交付内容将发送给 ' + engines.map(label).join('、') + '，可能产生模型费用。确认启用？')) return false;
            const hasResources = t.steps.some(s => {
                const key = t.id + '/' + s.role;
                return db.bindings[key]?.length || db.memories.some(m => m.scope === key);
            });
            if (hasResources) includeContext = confirm('同时将已绑定的技能正文与记忆提供给对应的外部角色？请仅使用可信且不含敏感信息的资料。取消则跳过。');
        }
        snapshot = await call('start', { id: t.id, confirm: true, includeContext });
        db.active.push({ id: t.id, includeContext });
        return true;
    }
    async function action(key) {
        const id = teamId;
        if (failures && ['start', 'stop', 'condition', 'cancel'].includes(key)) return;
        switch (key) {
            case 'refresh': await reload(); notify('已刷新'); break;
            case 'new': begin(); break;
            case 'clone': begin({ ...team(), name: team().name + ' 副本' }); break;
            case 'import': openImport(); break;
            case 'restore':
                modal('导入顺序流程', `<form id="restore">
                    <p>选择 Mariana 导出的团队 JSON，预览并保存为新流程。不会启动引擎或覆盖原团队。</p>
                    <input type="file" required accept=".json" name="file" aria-label="顺序流程配置">
                    <button class="primary">预览团队</button></form>`);
                break;
            case 'append': readDraft(); appendStep('offline'); showEditor(); break;
            case 'close': editor.close(); break;
            case 'remove':
                if (!confirm('确认删除自定义团队「' + team().name + '」？')) return;
                await call('remove', { id });
                await reload();
                break;
            case 'export': {
                if (window.marianaDesktop) {
                    const outcome = await window.marianaDesktop.exportTeam(id);
                    if (outcome === 'failed') throw new Error('导出失败，请选择可写入的 JSON 文件。');
                    notify(outcome === 'saved' ? '配置已导出' : '已取消导出');
                    break;
                }
                const a = document.createElement('a');
                a.href = URL.createObjectURL(new Blob([JSON.stringify(team(), null, 2)], { type: 'application/json' }));
                a.download = id + '.json';
                a.click();
                setTimeout(() => URL.revokeObjectURL(a.href), 5000);
                break;
            }
            case 'start': {
                if (await activate()) { remember(); render(); }
                break;
            }
            case 'stop':
                if (!confirm('停止后会结束当前团队的运行会话并清空执行记录。配置和角色资料将保留。')) return;
                await call('stop', { id, session: snapshot.session });
                await reload();
                break;
            case 'condition': {
                const order = snapshot?.tasks.find(t => t.id === $('#task').value);
                if (order?.stage !== 'waiting' || !$('#event')) return;
                $('#event [name=method]').value = order.method;
                $('#event [name=member]').focus();
                $('#event').scrollIntoView({ block: 'center' });
                break;
            }
            case 'cancel':
                snapshot = await call('cancel', { id, session: snapshot.session, task: $('#task').value });
                updateTasks();
                break;
            case 'bind':
                if (!scope) return;
                await call('setBindings', { role: scope, skills: [...selected] });
                await reload();
                notify('绑定已保存');
                break;
        }
    }
    listen('click', event => {
        const button = event.target.closest('button');
        if (!button || button.type === 'submit' && button.form) return;
        const data = button.dataset;
        run(async () => {
            if (data.page || data.filter) {
                const target = data.page || 'skills';
                sourceFilter = data.filter;
                if (bridge) bridge.navigate(target);
                else {
                    history.replaceState(null, '', '#' + target);
                    show(target);
                }
            } else if (data.engine) {
                if (bridge) bridge.launch(data.engine);
                else begin(null, data.engine);
            }
            else if (data.remove) {
                readDraft();
                draft.steps.splice(Number(data.remove), 1);
                draft.steps.forEach((step, i) => {
                    step.name = step.action = 'step-' + (i + 1);
                    step.requires_method = !i && $('#edit [name=gate]').checked;
                });
                showEditor();
            } else if (data.delete && confirm('删除这条角色记忆？')) {
                await call('deleteMemory', { id: data.delete, scope });
                await reload();
            } else await action(data.do);
        });
    });
    listen('input', e => { if (e.target.closest('#dispatch, #memory, #edit')) reportDraft(); if (e.target.id === 'query') skillList(); });
    listen('change', e => run(async () => {
        const el = e.target;
        if (el.closest('#edit')) reportDraft();
        if (el.id === 'file') {
            studio = null;
            $('#projects').replaceChildren();
            $('#editor-error').textContent = '';
            const file = el.files[0];
            if (!file || file.size > 2097152) throw new Error('请选择 2 MiB 以内的 JSON 文件。');
            let input;
            try { input = JSON.parse((await file.text()).replace(/^\uFEFF/, '')); }
            catch { throw new Error('Studio 配置不是有效的 JSON。'); }
            $('#projects').innerHTML = studioProjects(input).map(p => option(p.id, p.title)).join('');
            studio = input;
        }
        if (el.id === 'team') await reload(page, el.value);
        if (el.id === 'task') { taskId = el.value; updateTasks(); }
        if (el.id === 'scope') {
            remember();
            preferredScope = scope = el.value;
            render();
        }
        if (el.id === 'filter') skillList();
        if (el.dataset.skill) {
            if (!el.checked) selected.delete(el.dataset.skill);
            else if (selected.size < 8) selected.add(el.dataset.skill);
            else notify('每个角色最多绑定 8 个技能');
            skillList();
        }
    }));
    listen('submit', e => {
        e.preventDefault();
        const data = new FormData(e.target);
        const id = teamId;
        run(async () => {
            switch (e.target.id) {
                case 'restore': {
                    const file = data.get('file');
                    if (!file || file.size > 2097152) throw new Error('请选择 2 MiB 以内的 JSON 文件。');
                    let input;
                    try { input = JSON.parse((await file.text()).replace(/^\uFEFF/, '')); }
                    catch { throw new Error('流程配置不是有效的 JSON。'); }
                    const plan = await call('previewTeam', { definition: { id: newId(), name: input?.name, steps: input?.steps } });
                    begin(plan);
                    break;
                }
                case 'import':
                    begin(importStudio(studio, data.get('project'), newId()));
                    studio = null;
                    break;
                case 'edit':
                    readDraft();
                    await call('save', { definition: draft });
                    await reload('teams', draft.id);
                    if (bridge) bridge.navigate('teams');
                    editor.close();
                    break;
                case 'dispatch': {
                    const text = data.get('text').trim();
                    if (!text) throw new Error('请输入任务内容');
                    const method = data.get('method')?.trim() ?? '';
                    if (failures) return;
                    publishing = true;
                    updateTasks();
                    try {
                        if (!running() && !await activate()) return;
                        const session = snapshot.session;
                        const attempt = await intent(id, session, text, method);
                        unresolved.set(id, attempt);
                        try {
                            snapshot = await call('dispatch', { id, session, task: attempt.task, text, method });
                        } catch (error) {
                            if (error.rejected) {
                                unresolved.delete(id);
                                attempt.acknowledge();
                                throw error;
                            }
                            // A lost response is not a rejection. Never resend automatically.
                            try { snapshot = await call('status', { id, session }); }
                            catch { failures++; }
                            if (!reconcile()) throw new Error('发布结果尚未确认。请核对记录，重试同一任务会沿用原编号。');
                        }
                        reconcile();
                        if (method) $('#event [name=method]').value = method;
                    } finally {
                        publishing = false;
                        remember();
                        render();
                    }
                    break;
                }
                case 'event':
                    if (failures || !snapshot) return;
                    snapshot = await call('method', { id, session: snapshot.session, member: data.get('member'), method: data.get('method').trim(),
                        available: e.submitter.value === 'yes' });
                    updateTasks();
                    break;
                case 'memory':
                    if (!scope) return;
                    await call('saveMemory', { scope, text: data.get('text') });
                    if ($('#memory textarea').value === data.get('text')) $('#memory').reset();
                    await reload();
                    break;
            }
        });
    });

    async function poll(force = false) {
        if (busy || polling || document.hidden || root.host?.closest('[hidden]') || editor.open ||
            page !== 'teams' || !$('#dispatch') || (!force && Date.now() < retryAt)) return;
        const previous = snapshot, id = teamId;
        const current = () => !busy && page === 'teams' && teamId === id && snapshot === previous && !editor.open;
        polling = true;
        try {
            const next = await call('status', { id, observe: true });
            if (!current()) return;
            lastSynced = new Date();
            const changed = !!failures || JSON.stringify(next) !== JSON.stringify(previous);
            failures = retryAt = 0;
            if (next?.session !== previous?.session || !!next !== !!running()) {
                // A different window started, stopped or replaced this session.
                remember();
                db.active = db.active.filter(a => a.id !== id);
                if (next) db.active.push({ id, includeContext: next.includeContext });
                taskId = null;
                snapshot = next;
                render();
            } else if (changed) {
                snapshot = next;
                reconcile();
                updateTasks();
                reportDraft();
            }
        } catch {
            if (current()) {
                failures++;
                retryAt = Date.now() + Math.min(8000, 500 * 2 ** (failures - 1));
                updateTasks();
            }
        } finally { polling = false; }
    }
    const timer = setInterval(poll, 1100);
    window.addEventListener('focus', () => void poll(true), { signal: listeners.signal });
    document.addEventListener('visibilitychange', () => void poll(true), { signal: listeners.signal });

    run(async () => {
        try { await reload(); }
        catch (error) {
            main.innerHTML = '<section class="panel library"><h2>暂时无法连接 Hub</h2><button data-do="refresh">重试</button></section>';
            throw error;
        }
    });

    return { show, locate, closeDialog: () => { stale = true; editor.close(); }, dispose() {
        clearInterval(timer);
        clearTimeout(noticeTimer);
        listeners.abort();
        editor.close();
    } };
}

if (document.getElementById('sidebar')) mountTools(document, location.hash.slice(1));
