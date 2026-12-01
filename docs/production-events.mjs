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

export function setupProductionEvents(client, lineNumbers, onChange) {
  const get = id => document.getElementById('production-event-' + id);
  const dialog = get('dialog');
  const login = get('login');
  const form = get('form');
  const message = get('message');
  const status = get('status');
  let session = null;
  let role = null;
  let events = [];
  let generation = 0;
  let accessEpoch = 0;
  let intent = 'list';
  let editing = null;
  let draftId = null;
  let busy = false;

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
  }

  function publish() {
    onChange(events.filter(row => !row.archived).map(row => ({
      date: row.event_date, label: row.title, lines: row.lines, description: row.description
    })));
  }

  async function load() {
    const request = ++generation;
    if (!session) return;
    try {
      const { data: membership, error } = await client.from('production_event_members')
        .select('role').eq('user_id', session.user.id).maybeSingle();
      if (error) throw error;
      const records = membership ? await paged(() => client.from('production_events').select('*')
        .order('event_date', { ascending: false }).order('id')) : [];
      if (request !== generation) return;
      role = membership?.role ?? null;
      events = records;
      publish();
      status.hidden = true;
      if (dialog.open && (form.hidden || role !== 'editor')) openIntent();
    } catch {
      if (request !== generation) return;
      status.textContent = 'Не удалось обновить журнал событий. Последние загруженные отметки могут быть устаревшими.';
      status.hidden = false;
      if (dialog.open) {
        if (form.hidden) {
          show('list', status.textContent);
          renderList();
        } else message.textContent = status.textContent;
      }
    }
  }

  function openIntent() {
    if (!session) {
      show('login', 'Войдите под своей учётной записью для доступа к журналу.');
      return;
    }
    if (intent === 'add' && role === 'editor') {
      openForm();
      return;
    }
    show('list', !role ? 'Для этой учётной записи доступ к журналу не назначен.' :
      intent === 'add' ? 'У вас есть доступ только для просмотра.' : '');
    renderList();
  }

  function open(which) {
    intent = which;
    if (!dialog.open) dialog.showModal();
    openIntent();
    if (session) void load();
  }

  function action(label, callback) {
    const button = text('button', label);
    button.type = 'button';
    button.addEventListener('click', callback);
    return button;
  }

  function renderList() {
    const from = get('from').value;
    const to = get('to').value;
    const category = get('category').value;
    const line = get('line').value;
    const visible = events.filter(row =>
      (!from || row.event_date >= from) && (!to || row.event_date <= to) &&
      (!category || row.category === category) &&
      (!line || (!row.lines.length || (line !== 'shop' && row.lines.includes(Number(line))))));
    const list = get('list');
    list.replaceChildren();
    if (from && to && from > to) {
      list.append(text('p', 'Дата начала должна предшествовать дате окончания.'));
      return;
    }
    if (!visible.length && role) list.append(text('p', 'События за выбранный период не найдены.'));
    for (const row of visible) {
      const item = text('article', '', 'production-event-item');
      item.append(text('h3', row.title), text('p',
        [eventDate(row.event_date), categories[row.category], eventScope(row.lines),
          ...(row.archived ? ['В архиве'] : [])].join(' · '), 'production-event-meta'));
      const details = text('details', '');
      details.append(text('summary', 'Подробнее'), text('p', row.description));
      if (row.expected_result) details.append(text('p', 'Ожидаемый результат · ' + row.expected_result));
      details.append(text('p', 'Автор · ' + row.created_by_name + ' · ' + moscow.format(new Date(row.created_at)), 'production-event-meta'),
        text('p', 'Последнее изменение · ' + row.updated_by_name + ' · ' + moscow.format(new Date(row.updated_at)), 'production-event-meta'));
      const revisions = text('details', '', 'production-event-revisions');
      revisions.append(text('summary', 'История изменений'));
      revisions.addEventListener('toggle', async () => {
        if (!revisions.open || revisions.children.length > 1) return;
        const content = text('p', 'Загрузка…');
        revisions.append(content);
        try {
          const history = await paged(() => client.from('production_event_history')
            .select('*').eq('event_id', row.id).order('revision', { ascending: false }));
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
      item.append(details, revisions);
      if (role === 'editor' && !row.archived) {
        const controls = text('div', '', 'board-actions');
        controls.append(action('Редактировать', () => openForm(row)), action('Архивировать', () => {
          if (window.confirm('Перенести событие в архив и убрать его отметку с графиков?')) void save(row, { archived: true });
        }));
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
    form.elements.scope.value = row?.lines.length ? 'lines' : 'shop';
    renderLines(row?.lines);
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
      const table = client.from('production_events');
      const query = row ? table.update(changes).eq('id', row.id).eq('revision', row.revision)
        : table.insert({ id: draftId, ...changes });
      const { data, error } = await query.select('*').maybeSingle();
      if (epoch !== accessEpoch) return;
      if (error) throw error;
      if (!data) {
        intent = 'list';
        show('list');
        await load();
        if (epoch !== accessEpoch) return;
        message.textContent = 'Событие уже изменилось или право записи отозвано. Проверьте журнал и повторите действие.';
        return;
      }
      // Apply the server-confirmed result immediately, even if the following refresh fails.
      ++generation;
      events = [data, ...events.filter(event => event.id !== data.id)]
        .sort((a, b) => b.event_date.localeCompare(a.event_date) || a.id.localeCompare(b.id));
      publish();
      intent = 'list';
      show('list');
      renderList();
      await load();
    } catch (error) {
      if (epoch !== accessEpoch) return;
      message.textContent = error.code === '42501' || error.code === 'P0002' ? 'Изменение запрещено. Проверьте полномочия.' :
        error.code === '23505' ? 'Запись с этим ключом уже сохранена. Откройте журнал и обновите список.' :
        'Не удалось подтвердить сохранение. Проверьте связь и повторите попытку.';
    } finally {
      submit.disabled = false;
      busy = false;
    }
  }

  get('add').addEventListener('click', () => open('add'));
  get('journal').addEventListener('click', () => open('list'));
  get('list-add').addEventListener('click', () => openForm());
  get('close').addEventListener('click', () => dialog.close());
  get('cancel').addEventListener('click', () => { intent = 'list'; openIntent(); });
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
  get('signout').addEventListener('click', async () => {
    try {
      const { error } = await client.auth.signOut({ scope: 'local' });
      if (error) throw error;
    } catch {
      message.textContent = 'Не удалось завершить сеанс журнала. Повторите попытку.';
    }
  });
  client.auth.onAuthStateChange((event, next) => {
    if (next?.user.id !== session?.user.id || !next) {
      ++generation;
      ++accessEpoch;
      events = [];
      role = null;
      status.hidden = true;
      publish();
    }
    session = next;
    if (session) setTimeout(load, 0);
    else if (dialog.open) openIntent();
  });
  window.addEventListener('online', load);
}
