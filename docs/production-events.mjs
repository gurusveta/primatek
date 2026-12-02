const categories = {
  organization: 'Организационные изменения',
  equipment_upgrade: 'Модернизация оборудования',
  technology: 'Изменение технологии',
  optimization: 'Оптимизация производственных процессов',
  mothball: 'Консервация оборудования',
  reactivation: 'Расконсервация оборудования',
  other: 'Прочее'
};
const moscow = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', dateStyle: 'medium', timeStyle: 'short'
});
const calendarDate = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'medium' });
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' });

export function eventDate(date) {
  return calendarDate.format(new Date(date + 'T00:00:00+03:00'));
}

export function eventScope(lines) {
  return lines.length ? 'Линии № ' + lines.join(', ') : 'Весь цех';
}

function text(tag, value, className = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = value;
  return node;
}

async function paged(query) {
  const rows = [];
  const size = 200;
  for (let offset = 0; ; offset += size) {
    const { data, error } = await query().range(offset, offset + size - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < size) return rows;
  }
}

const localKey = 'primatek-production-events-local-v1';
const publicFields = 'id,event_date,category,title,lines,description,expected_result';

function readLocal() {
  const saved = localStorage.getItem(localKey);
  if (!saved) return { events: [], history: [] };
  const state = JSON.parse(saved);
  if (!Array.isArray(state.events) || !Array.isArray(state.history)) throw Error('Invalid local journal');
  return state;
}

function writeLocal(row, id, changes) {
  const state = readLocal();
  const current = state.events.find(event => event.id === id);
  if (row && (!current || current.archived || current.revision !== row.revision)) return null;
  if (!row && current) return current;
  const now = new Date().toISOString();
  const actor = 'Локальный редактор';
  const event = {
    id, archived: false, created_at: now, created_by_name: actor, ...current, ...changes,
    revision: (current?.revision ?? 0) + 1, updated_at: now, updated_by_name: actor
  };
  state.events = [event, ...state.events.filter(item => item.id !== id)];
  state.history.push({
    event_id: id, revision: event.revision, action: !row ? 'create' : event.archived ? 'archive' : 'edit',
    changed_at: now, changed_by_name: actor, snapshot: event
  });
  localStorage.setItem(localKey, JSON.stringify(state));
  return event;
}

function chronological(rows) {
  return rows.sort((a, b) => b.event_date.localeCompare(a.event_date) || a.id.localeCompare(b.id));
}

export function setupProductionEvents({ client, publicClient, local }, lineNumbers, onChange) {
  const get = id => document.getElementById('production-event-' + id);
  const dialog = get('dialog');
  const login = get('login');
  const form = get('form');
  const message = get('message');
  const status = get('status');
  let session = null;
  let role = local ? 'editor' : null;
  let loaded = false;
  let events = [];
  let generation = 0;
  let accessEpoch = 0;
  let intent = 'list';
  let editing = null;
  let draftId = null;
  let busy = false;
  let selectedEvent = null;
  let researchDraft = null;

  get('category').add(new Option('Все категории', ''));
  for (const [value, label] of Object.entries(categories)) {
    get('category').add(new Option(label, value));
    form.elements.category.add(new Option(label, value));
  }
  get('line').add(new Option('Все линии', ''));
  get('line').add(new Option('Только весь цех', 'shop'));
  for (const line of lineNumbers) get('line').add(new Option('Линия № ' + line, line));

  function renderLines(selected = []) {
    get('lines').replaceChildren(...Array.from(new Set([...lineNumbers, ...selected]), number => {
      const label = text('label', '');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.name = 'lines';
      input.value = number;
      input.checked = selected.includes(number);
      label.append(input, '№ ' + number);
      return label;
    }));
    get('lines').hidden = form.elements.scope.value !== 'lines';
  }

  function show(view, notice = '') {
    login.hidden = view !== 'login';
    get('list-view').hidden = view !== 'list';
    form.hidden = view !== 'form';
    get('heading').textContent = view === 'form'
      ? editing ? 'Редактирование события' : 'Новое производственное событие'
      : 'Журнал производственных изменений';
    message.textContent = notice;
    get('list-add').hidden = role !== 'editor';
    get('signin').hidden = local || Boolean(session);
    get('signout').hidden = !session;
  }

  function publish() {
    onChange(events.filter(row => !row.archived).map(row => ({
      id: row.id, date: row.event_date, label: row.title, lines: row.lines, description: row.description
    })));
  }

  async function load() {
    const request = ++generation;
    try {
      let membership = local ? { role: 'editor' } : null;
      if (session) {
        const { data, error } = await client.from('production_event_members')
          .select('role').eq('user_id', session.user.id).maybeSingle().abortSignal(AbortSignal.timeout(12000));
        if (error) throw error;
        membership = data;
      }
      const records = local ? chronological(readLocal().events) : await paged(() =>
        (membership ? client : publicClient).from('production_events').select(membership ? '*' : publicFields)
          .order('event_date', { ascending: false }).order('id').abortSignal(AbortSignal.timeout(12000)));
      if (request !== generation) return;
      role = membership?.role ?? null;
      events = records;
      loaded = true;
      publish();
      status.hidden = true;
      if (dialog.open && (login.hidden || session) && (form.hidden || role !== 'editor')) openIntent();
    } catch {
      if (request !== generation) return;
      status.textContent = local ? 'Не удалось прочитать журнал событий из хранилища браузера.' :
        'Не удалось обновить журнал событий. Последние загруженные отметки могут быть устаревшими.';
      status.hidden = false;
      if (dialog.open && login.hidden) {
        if (form.hidden) {
          show('list', status.textContent);
          renderList();
        } else message.textContent = status.textContent;
      }
    }
  }

  function openIntent() {
    if (!local && !session && (intent === 'add' || intent === 'signin')) {
      show('login', 'Для внесения изменений войдите как редактор.');
      return;
    }
    if (intent === 'add' && role === 'editor') {
      openForm();
      return;
    }
    const notice = !loaded ? 'Загрузка событий…' :
      intent === 'add' || intent === 'signin' ? 'У вас есть доступ только для просмотра.' : '';
    show('list', notice);
    renderList();
  }

  function open(which, id = null) {
    selectedEvent = id;
    if (which !== 'add') researchDraft = null;
    intent = which;
    if (!dialog.open) dialog.showModal();
    openIntent();
    if (form.hidden && login.hidden) void load();
  }

  function action(label, callback) {
    const button = text('button', label);
    button.type = 'button';
    button.addEventListener('click', callback);
    return button;
  }

  const confirmation = get('confirm');
  let confirmedAction = null;
  confirmation.addEventListener('close', () => {
    const action = confirmedAction;
    confirmedAction = null;
    if (confirmation.returnValue === 'confirm' && action) action();
  });

  function confirmEvent(row, remove) {
    if (busy || confirmation.open) return;
    get('confirm-title').textContent = remove ? 'Удалить событие окончательно?' : 'Архивировать событие?';
    get('confirm-text').textContent = remove
      ? '«' + row.title + '» и его история будут удалены из журнала этого браузера.'
      : '«' + row.title + '» останется в журнале. Его отметки исчезнут с графиков.';
    const button = get('confirm-action');
    button.textContent = remove ? 'Удалить окончательно' : 'Подтвердить архивирование';
    button.classList.toggle('production-event-danger', remove);
    confirmation.returnValue = '';
    confirmedAction = remove ? () => removeLocalEvent(row) : () => void save(row, { archived: true });
    confirmation.showModal();
  }

  function removeLocalEvent(row) {
    if (!local || busy || role !== 'editor') return;
    try {
      const state = readLocal();
      const saved = state.events.find(event => event.id === row.id);
      if (!saved || saved.revision !== row.revision) {
        void load().then(() => { message.textContent = 'Событие уже изменилось. Проверьте журнал.'; });
        return;
      }
      state.events = state.events.filter(event => event.id !== row.id);
      state.history = state.history.filter(version => version.event_id !== row.id);
      localStorage.setItem(localKey, JSON.stringify(state));
      intent = 'list';
      void load();
    } catch {
      message.textContent = 'Не удалось удалить событие из хранилища браузера.';
    }
  }

  function renderList() {
    const from = get('from').value;
    const to = get('to').value;
    const category = get('category').value;
    const line = get('line').value;
    const visible = events.filter(row =>
      selectedEvent ? row.id === selectedEvent :
        (!from || row.event_date >= from) && (!to || row.event_date <= to) &&
        (!category || row.category === category) &&
        (!line || (!row.lines.length || (line !== 'shop' && row.lines.includes(Number(line))))));
    const list = get('list');
    list.replaceChildren();
    if (selectedEvent) list.append(action('К списку мероприятий', () => open('list')));
    if (!selectedEvent && from && to && from > to) {
      list.append(text('p', 'Дата начала должна предшествовать дате окончания.'));
      return;
    }
    if (!visible.length && loaded) list.append(text('p', selectedEvent
      ? 'Это мероприятие больше недоступно.' : 'События за выбранный период не найдены.'));
    for (const row of visible) {
      const item = text('article', '', 'production-event-item');
      item.append(text('h3', row.title), text('p',
        [eventDate(row.event_date), categories[row.category], eventScope(row.lines),
          ...(row.archived ? ['В архиве'] : [])].join(' · '), 'production-event-meta'));
      const details = text('details', '');
      details.open = Boolean(selectedEvent);
      details.append(text('summary', 'Подробнее'), text('p', row.description));
      if (row.expected_result) details.append(text('p', 'Ожидаемый результат · ' + row.expected_result));
      if (row.created_by_name) details.append(text('p', 'Автор · ' + row.created_by_name + ' · ' + moscow.format(new Date(row.created_at)), 'production-event-meta'),
        text('p', 'Последнее изменение · ' + row.updated_by_name + ' · ' + moscow.format(new Date(row.updated_at)), 'production-event-meta'));
      const revisions = text('details', '', 'production-event-revisions');
      revisions.append(text('summary', 'История изменений'));
      revisions.addEventListener('toggle', async () => {
        if (!revisions.open || revisions.children.length > 1) return;
        const content = text('p', 'Загрузка…');
        revisions.append(content);
        try {
          const history = local ? readLocal().history.filter(version => version.event_id === row.id)
            .sort((a, b) => b.revision - a.revision) : await paged(() => client.from('production_event_history')
              .select('*').eq('event_id', row.id).order('revision', { ascending: false }).abortSignal(AbortSignal.timeout(12000)));
          const labels = { create: 'Создано', edit: 'Изменено', archive: 'Архивировано' };
          const versions = text('ol', '');
          for (const version of history) {
            const entry = text('li', '');
            const saved = version.snapshot;
            const detail = text('details', '');
            detail.append(text('summary', labels[version.action] + ' · ' + version.changed_by_name + ' · ' +
              moscow.format(new Date(version.changed_at)) + ' МСК'),
              text('p', [eventDate(saved.event_date), categories[saved.category], eventScope(saved.lines), saved.title,
                saved.description, saved.expected_result].filter(Boolean).join('\n')));
            entry.append(detail);
            versions.append(entry);
          }
          content.replaceWith(versions);
        } catch {
          content.replaceWith(action('Повторить загрузку истории', () => {
            const retry = revisions.lastElementChild;
            retry.remove();
            revisions.dispatchEvent(new Event('toggle'));
          }));
        }
      });
      item.append(details);
      if (role) item.append(revisions);
      if (role === 'editor' && (!row.archived || local)) {
        const controls = text('div', '', 'board-actions');
        if (!row.archived) {
          controls.append(action('Редактировать', () => openForm(row)),
            action('Архивировать', () => confirmEvent(row, false)));
        }
        if (local) controls.append(action('Удалить', () => confirmEvent(row, true)));
        item.append(controls);
      }
      list.append(item);
    }
  }

  function openForm(row = null) {
    editing = row;
    draftId = row?.id ?? crypto.randomUUID();
    form.reset();
    for (const name of ['event_date', 'category', 'title', 'description', 'expected_result']) {
      const field = form.elements[name];
      field.value = row?.[name] ?? (name === 'event_date' ? today.format(new Date()) : name === 'category' ? 'organization' : '');
    }
    const draft = row ? null : researchDraft;
    const lines = row?.lines ?? (draft?.line ? [draft.line] : []);
    if (draft) {
      form.elements.title.value = ('Решение по проблеме: ' + draft.reason).slice(0, 160);
      form.elements.description.value = 'Исследование № ' + draft.id + ' · ' + eventScope(lines) +
        ' · ' + draft.from + ' — ' + draft.to + ' · ' + draft.reason + '\n\nРешение: ';
    }
    form.elements.scope.value = lines.length ? 'lines' : 'shop';
    renderLines(lines);
    show('form');
    form.elements.event_date.focus();
  }

  async function save(row, changes) {
    if (busy || role !== 'editor') return;
    busy = true;
    const epoch = accessEpoch;
    const submit = form.querySelector('button[type=submit]');
    submit.disabled = true;
    message.textContent = '';
    try {
      let data;
      if (local) {
        data = writeLocal(row, row?.id ?? draftId, changes);
      } else {
        const table = client.from('production_events');
        const query = row ? table.update(changes).eq('id', row.id).eq('revision', row.revision)
          : table.insert({ id: draftId, ...changes });
        const response = await query.select('*').maybeSingle().abortSignal(AbortSignal.timeout(12000));
        if (epoch !== accessEpoch) return;
        if (response.error) throw response.error;
        data = response.data;
      }
      if (!data) {
        intent = 'list';
        show('list');
        await load();
        if (epoch !== accessEpoch) return;
        message.textContent = 'Событие уже изменилось или право записи отозвано. Проверьте журнал и повторите действие.';
        return;
      }
      // Apply the saved result immediately, even if the following refresh fails.
      ++generation;
      events = chronological([data, ...events.filter(event => event.id !== data.id)]);
      publish();
      intent = 'list';
      researchDraft = null;
      show('list');
      renderList();
      await load();
    } catch (error) {
      if (epoch !== accessEpoch) return;
      message.textContent = local ? 'Не удалось сохранить событие в хранилище браузера.' :
        error.code === '42501' || error.code === 'P0002' ? 'Изменение запрещено. Проверьте полномочия.' :
        error.code === '23505' ? 'Запись с этим ключом уже сохранена. Откройте журнал и обновите список.' :
        'Не удалось подтвердить сохранение. Проверьте связь и повторите попытку.';
    } finally {
      submit.disabled = false;
      busy = false;
    }
  }

  get('add').addEventListener('click', () => { researchDraft = null; open('add'); });
  window.addEventListener('primatek-research-event', event => {
    researchDraft = event.detail;
    open('add');
  });
  const api = { openEvent: id => open('list', id) };
  get('backup').addEventListener('click', () => {
    try {
      const state = readLocal();
      const backup = new Blob([JSON.stringify({ version: 1, ...state }, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(backup);
      const link = text('a', '');
      link.href = url;
      link.download = 'primatek-events-' + today.format(new Date()) + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      message.textContent = 'Не удалось прочитать локальные данные. Записи в браузере сохранены.';
    }
  });
  get('journal').addEventListener('click', () => open('list'));
  get('list-add').addEventListener('click', () => { researchDraft = null; openForm(); });
  get('close').addEventListener('click', () => dialog.close());
  get('cancel').addEventListener('click', () => { intent = 'list'; researchDraft = null; openIntent(); });
  get('reload').addEventListener('click', load);
  for (const id of ['from', 'to', 'category', 'line']) get(id).addEventListener('change', renderList);
  form.addEventListener('change', () => { get('lines').hidden = form.elements.scope.value !== 'lines'; });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const values = new FormData(form);
    const lines = values.get('scope') === 'lines' ? values.getAll('lines').map(Number) : [];
    if (values.get('scope') === 'lines' && !lines.length) {
      message.textContent = 'Выберите хотя бы одну линию.';
      return;
    }
    const title = values.get('title').trim();
    const description = values.get('description').trim();
    if (!title || !description) {
      message.textContent = 'Заполните название и описание.';
      return;
    }
    void save(editing, {
      event_date: values.get('event_date'), category: values.get('category'), title, lines, description,
      expected_result: values.get('expected_result').trim() || null
    });
  });
  login.addEventListener('submit', async event => {
    event.preventDefault();
    const button = login.querySelector('button');
    button.disabled = true;
    const values = new FormData(login);
    try {
      const { error } = await client.auth.signInWithPassword({ email: values.get('email').trim(), password: values.get('password') });
      if (error) throw error;
    } catch {
      message.textContent = 'Не удалось войти. Проверьте данные учётной записи и подключение.';
    } finally {
      login.elements.password.value = '';
      button.disabled = false;
    }
  });
  get('signin').addEventListener('click', () => open('signin'));
  get('signout').addEventListener('click', async () => {
    try {
      const { error } = await client.auth.signOut({ scope: 'local' });
      if (error) throw error;
    } catch {
      message.textContent = 'Не удалось завершить сеанс журнала. Повторите попытку.';
    }
  });
  if (local) {
    window.addEventListener('storage', event => { if (event.key === localKey || event.key === null) void load(); });
    void load();
    return api;
  }
  client.auth.onAuthStateChange((_event, next) => {
    const signedOut = Boolean(session && !next);
    if (next?.user.id !== session?.user.id) {
      ++generation;
      ++accessEpoch;
      events = [];
      loaded = false;
      role = null;
      status.hidden = true;
      publish();
    }
    session = next;
    if (signedOut && dialog.open) {
      intent = 'list';
      openIntent();
    }
    setTimeout(load, 0);
  });
  window.addEventListener('online', load);
  return api;
}
