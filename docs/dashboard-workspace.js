const supervisorColors = {'Шарапов':'#8bc1fa','Токин':'#8de0b6','Крылова':'#edbb86'};
function groupDashboardRows(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

const dashboardDialog = document.getElementById('dashboardDialog');
const dashboardPanel = document.getElementById('dashboardPanel');
const productionEvents = ['PRODUCTION', 'PARTY_CLOSE', 'SHIFT_CLOSE'];
const kgText = value => Number(value).toLocaleString('ru-RU') + ' кг';
const shiftKey = period => period.planDate + '|' + period.shiftName;
const currentKey = () => shiftKey(getCurrentShiftInfo());
const clockText = value => new Date(value).toLocaleTimeString('ru-RU', {timeZone:'Europe/Moscow',hour:'2-digit',minute:'2-digit'});
const dateText = value => new Date(value).toLocaleString('ru-RU', {timeZone:'Europe/Moscow'});
const dateAt = offset => {
  const today = new Date(new Date().toLocaleDateString('sv-SE', {timeZone:'Europe/Moscow'}) + 'T00:00:00+03:00');
  today.setUTCDate(today.getUTCDate() + offset);
  return today.toLocaleDateString('sv-SE', {timeZone:'Europe/Moscow'});
};
const controlsForLines = () => '<option value="">Все линии</option>' + HISTORICAL_LINES.map(line => '<option>' + line + '</option>').join('');

function periodKeyForEvent(row) {
  if (row.shift_key) return row.shift_key;
  const instant = new Date(row.created_at);
  const hour = Number(instant.toLocaleTimeString('en-GB',{timeZone:'Europe/Moscow',hour:'2-digit',hourCycle:'h23'}));
  if (hour < 8) instant.setUTCDate(instant.getUTCDate()-1);
  return instant.toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'}) + '|' + (hour >= 8 && hour < 20 ? 'ДЕНЬ' : 'НОЧЬ');
}

function reportingRange(from, to) {
  if (!from || !to || from > to) throw Error('Укажите корректный период.');
  const start = new Date(from + 'T08:00:00+03:00');
  const end = new Date(to + 'T08:00:00+03:00');
  end.setUTCDate(end.getUTCDate()+1);
  return {start: start.toISOString(), end: end.toISOString(), from, to};
}

async function readPages(query, sort) {
  const rows = [];
  for (let offset = 0;; offset += 500) {
    const {data, error} = await query().order(sort).range(offset,offset+499).abortSignal(AbortSignal.timeout(15000));
    if (error) throw error;
    rows.push(...data);
    if (data.length < 500) return rows;
  }
}

function rangeDust(range, line) {
  return readPages(() => client.from('operator_dust_shift_totals')
    .select('shift_key,line_number,operator_session_id,dust_kg')
    .gte('shift_key',range.from+'|ДЕНЬ').lte('shift_key',range.to+'|НОЧЬ')
    .in('line_number',line ? [line] : HISTORICAL_LINES), 'operator_session_id');
}

function rangeReports(range, line) {
  return readPages(() => {
    const q = client.from('shift_reports').select('*').in('line_number',line ? [line] : HISTORICAL_LINES)
      .or('and(shift_key.gte.' + range.from + '|ДЕНЬ,shift_key.lte.' + range.to +
        '|НОЧЬ),and(shift_key.is.null,created_at.gte.' + range.start + ',created_at.lt.' + range.end + ')');
    return q;
  },'id');
}

function switchDashboard(view, line) {
  for (const name of ['live','analytics','archive']) {
    document.getElementById('view-' + name).hidden = name !== view;
    document.getElementById('nav-' + name).setAttribute('aria-pressed', String(name === view));
  }
  if (view === 'archive') {
    if (line) document.getElementById('historyLine').value = line;
    searchHistory();
  }
  if (view === 'analytics') openAnalytics();
}

function showPanel(title, html) {
  document.getElementById('dashboardPanelTitle').textContent = title;
  dashboardPanel.innerHTML = html;
  if (!dashboardDialog.open) dashboardDialog.showModal();
}

function showLineDetails(line) {
  const card = document.querySelector('[data-line="' + line + '"]');
  const party = card.querySelector('.line-party-details');
  showPanel('Линия №' + line, card.querySelector('.status-badge').outerHTML + card.querySelector('.line-details').outerHTML +
    Array.from(card.querySelectorAll('.line-output-box'), box => box.outerHTML).join('') +
    (party ? party.outerHTML.replace('<details ', '<details open ') : '') +
    '<div class="board-actions"><button onclick="openAnalytics(' + line + ')">Аналитика</button><button onclick="openLineHistory(' + line + ')">История</button></div>');
}

function openLineHistory(line) {
  if (dashboardDialog.open) dashboardDialog.close();
  switchDashboard('archive',line);
}

function openShiftPlan() {
  const period = getCurrentShiftInfo();
  showPanel('План смены · ' + shiftKey(period).replace('|',' · '),
    '<form id="shiftPlanForm" class="board-stack"><div class="plan-grid">' +
    [0,...PRIMATEK_LINES].map(line => '<label>' + (line ? 'Линия №'+line : 'Общий план цеха') +
      '<input type="number" min="0" step="1" name="' + line + '" placeholder="кг" value="' +
      (Number(rawPlans.find(row => row.line_number === line)?.plan_kg) || '') + '"></label>').join('') +
    '</div><p class="board-muted">План в килограммах. Пустое поле снимает план.</p><button type="submit">Сохранить</button><p role="status"></p></form>');
  const form = document.getElementById('shiftPlanForm');
  const baseline = rawPlans.slice();
  form.onsubmit = async event => {
    event.preventDefault();
    const status = form.querySelector('[role=status]');
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      if (shiftKey(period) !== currentKey()) throw Error('Смена уже изменилась. Откройте план заново.');
      const records = [...new FormData(form)].filter(([line,value]) =>
        Number(value) !== Number(baseline.find(row => Number(row.line_number) === Number(line))?.plan_kg || 0))
        .map(([line,value]) => ({plan_date:period.planDate,shift:period.shiftName,line_number:Number(line),plan_kg:Number(value)}));
      if (records.length) {
        const {error} = await client.from('shift_plans').upsert(records,{onConflict:'plan_date,shift,line_number'});
        if (error) throw error;
      }
      dashboardDialog.close();
      if (dashboardRequest) await dashboardRequest;
      await loadDashboardData();
    } catch (error) {
      console.error(error);
      status.textContent = 'План не сохранён. Проверьте соединение или откройте окно заново.';
    } finally {button.disabled = false;}
  };
}

function rangeInputs(from,to,prefix) {
  return '<label>С даты<input required type="date" id="'+prefix+'From" value="'+from+'"></label>' +
    '<label>По дату<input required type="date" id="'+prefix+'To" value="'+to+'"></label>';
}

const historyForm = document.getElementById('historyForm');
historyForm.insertAdjacentHTML('afterbegin',rangeInputs(dateAt(-6),dateAt(0),'history'));
document.getElementById('historyLine').innerHTML = controlsForLines();
historyForm.onsubmit = event => {event.preventDefault(); searchHistory();};
let historyRequest = 0;
let historyExport = [];

function exportHistory() {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book,XLSX.utils.json_to_sheet(historyExport),'Архив линий');
  XLSX.writeFile(book,'Пролетарий-архив.xlsx');
}

function operatorRanges(rows) {
  const last = new Map();
  return rows.slice().sort((a,b) => Date.parse(a.created_at)-Date.parse(b.created_at) || Number(a.id)-Number(b.id)).flatMap(row => {
    if (!productionEvents.includes(row.event_type)) return [];
    const stages = [['Коробка',row.unit_to,row.unit_from,'boxes'],['Компонент 1',row.comp1_to,null,'comp1'],
      ['Компонент 2',row.comp2_to,null,'comp2'],['Готовая краска',row.finished_to,null,'finished']];
    const ranges = [];
    for (const [stage,end,explicit,key] of stages) {
      if (!row.batch_id || !Number(end)) continue;
      const index = row.batch_id + '|' + stage;
      const previous = last.get(index);
      const delta = Number(row['delta_'+key+'_kg']);
      const start = Number(row[key+'_from']) || Number(explicit) ||
        (delta > 0 && delta % 20 === 0 && (previous === undefined || previous === Number(end)-delta/20)
          ? Number(end)-delta/20+1 : 0);
      last.set(index,Number(end));
      if (start > 0 && start <= Number(end)) ranges.push({stage,start,end:Number(end)});
    }
    return [{row,ranges}];
  });
}

async function searchHistory() {
  const request = ++historyRequest;
  const output = document.getElementById('historyResults');
  output.textContent = 'Загрузка истории…';
  historyExport = [];
  try {
    const range = reportingRange(document.getElementById('historyFrom').value,document.getElementById('historyTo').value);
    const line = Number(document.getElementById('historyLine').value);
    const party = document.getElementById('historyParty').value.trim().toLowerCase();
    const operator = document.getElementById('historyOperator').value.trim().toLowerCase();
    const box = Number(document.getElementById('historyBox').value);
    const [rows,supervisorReports] = await Promise.all([
      rangeReports(range,line),
      readPages(() => client.from('supervisor_shift_reports').select('shift_key, supervisor, closed_at')
        .gte('shift_key',range.from+'|ДЕНЬ').lte('shift_key',range.to+'|НОЧЬ'),'shift_key')
    ]);
    if (request !== historyRequest) return;
    const indexed = new Map(operatorRanges(rows).map(item => [item.row.id,item.ranges]));
    const matches = rows.filter(row =>
      (!party || String(row.batch_number || '').toLowerCase().includes(party)) &&
      (!operator || String(row.operator_name || '').toLowerCase().includes(operator)) &&
      (!box || (indexed.get(row.id) || []).some(item => box >= item.start && box <= item.end)))
      .sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at));
    const grouped = groupDashboardRows(matches,periodKeyForEvent);
    historyExport = matches.map(row=>({
      Время: dateText(row.created_at), Линия: Number(row.line_number), Оператор: row.operator_name || '',
      Партия: row.batch_number || '', 'Код продукта': row.product_code || '', Событие: row.event_type, Статус: row.line_status || '',
      'Готовая краска (кг)': productionEvents.includes(row.event_type) ? shiftTotals([row]).paint : '',
      'Компонент №1 (кг)': row.package_type === 'mix' ? row.delta_comp1_kg ?? '' : '',
      'Компонент №2 (кг)': row.package_type === 'mix' ? row.delta_comp2_kg ?? '' : '',
      'Готовая краска за смену (кг)': row.handover_summary?.finished_kg ?? '',
      'Компонент №1 за смену (кг)': row.handover_summary?.comp1_kg ?? '',
      'Компонент №2 за смену (кг)': row.handover_summary?.comp2_kg ?? '',
      'Личная выработка за смену (кг)': row.handover_summary?.personal_kg ?? '',
      'Тариф (руб./кг)': row.handover_summary?.rate_rub_per_kg ?? '',
      'Выплата (руб.)': row.handover_summary?.payment_rub ?? '',
      'Полукомпоненты (кг)': row.chips_kg || 0, 'Пыль (кг)': row.dust_kg || 0,
      'Пыль по мешкам при сдаче смены (кг)': row.dust_bags_kg ?? '',
      Диапазоны: (indexed.get(row.id)||[]).map(item=>item.stage+' №'+item.start+'–'+item.end).join('; ')
    }));
    const labels = {PRODUCTION:'Промежуточный выпуск',PARTY_CLOSE:'Партия закрыта',SHIFT_CLOSE:'Смена сдана',STATUS_CHANGE:'Статус линии'};
    output.innerHTML = '<h3>Отчёты цеха</h3>' + (supervisorReports.length ?
      supervisorReports.slice().reverse().map(row => '<button class="history-report" data-shift="'+escapeHtml(row.shift_key)+'">' +
        escapeHtml(row.shift_key.replace('|',' · ') + ' · ' + row.supervisor + (row.closed_at?'':' · открыта')) + '</button>').join('') :
      '<p class="board-muted">За период отчётов начальников нет.</p>') +
      '<h3>События линий</h3>' + (matches.length ? '<div class="board-actions"><button onclick="exportHistory()">Скачать в Excel</button></div>' : '') + (matches.length ? [...grouped].map(([key,events]) =>
        '<details class="history-group" '+(box?'open':'')+'><summary>'+escapeHtml(key.replace('|',' · '))+' · '+events.length+'</summary>'+
        '<div class="scroll-table"><table><thead><tr><th>Время</th><th>Линия</th><th>Оператор</th><th>Партия</th><th>Событие</th><th>Готовая краска</th><th>Компонент №1</th><th>Компонент №2</th><th>Диапазоны</th></tr></thead><tbody>'+
        events.map(row => '<tr><td>'+clockText(row.created_at)+'</td><td>'+Number(row.line_number)+'</td><td>'+escapeHtml(row.operator_name || '—')+
          '</td><td>'+escapeHtml(row.batch_number || '—')+'</td><td>'+escapeHtml([labels[row.event_type] || row.event_type,row.line_status,row.repair_reason].filter(Boolean).join(' · '))+
          '</td><td>'+(productionEvents.includes(row.event_type) ? kgText(shiftTotals([row]).paint) : '—') + handoverDetails(row.handover_summary, row.batch_number, row.product_code) +
          '</td><td>'+(row.package_type === 'mix' && row.delta_comp1_kg != null ? kgText(row.delta_comp1_kg) : '—')+
          '</td><td>'+(row.package_type === 'mix' && row.delta_comp2_kg != null ? kgText(row.delta_comp2_kg) : '—')+'</td><td>'+
          (indexed.get(row.id)||[]).map(item=>escapeHtml(item.stage+' №'+item.start+'–'+item.end)).join('<br>')+'</td></tr>').join('')+
        '</tbody></table></div></details>').join('') : '<p>Совпадений нет.</p>');
    output.querySelectorAll('[data-shift]').forEach(button => button.onclick = () => openSupervisorReport(button.dataset.shift));
  } catch (error) {
    if (request !== historyRequest) return;
    console.error(error);
    output.textContent = 'Не удалось загрузить историю. Проверьте даты и соединение.';
  }
}

const reportKey = document.getElementById('supervisorShiftLabel');
async function refreshSupervisorShift() {
  const key = currentKey();
  const {data,error} = await client.from('supervisor_shift_reports').select('*').eq('shift_key',key).maybeSingle().abortSignal(AbortSignal.timeout(12000));
  if (key !== currentKey()) return;
  if (error) {
    reportKey.textContent = 'Статус приёмки недоступен';
    return;
  }
  reportKey.textContent = data
    ? data.supervisor + ' · ' + (data.closed_at ? 'смена сдана' : 'принята в ' + clockText(data.accepted_at))
    : 'Смена цеха не принята';
  document.getElementById('acceptSupervisorButton').hidden = Boolean(data);
}

async function openSupervisorAcceptance() {
  const key = currentKey();
  const selected = document.getElementById('supervisorSelect').value;
  if (!selected) {showNotice('Выберите начальника смены.','warning');return;}
  showPanel('Принять смену · ' + key.replace('|',' · '),'<p>Смена будет записана на '+escapeHtml(selected)+'.</p><p id="handoverNote" class="board-muted"></p><ul class="handover-list">'+
    PRIMATEK_LINES.map(line => {
      const party = rawBatches.find(row => Number(row.line_number) === line);
      const status = rawReports.find(row => Number(row.line_number) === line && row.event_type === 'STATUS_CHANGE');
      const packageInfo = party?.package_type === 'mix'
        ? ' · 1 п/ф №'+Number(party.last_comp1||0)+' · 2 п/ф №'+Number(party.last_comp2||0)+' · краска №'+Number(party.last_finished||0)
        : party ? ' · последняя коробка №'+Number(party.last_unit||0) : '';
      return '<li>Линия №'+line+' · '+(party ? 'партия '+escapeHtml(party.batch_number)+packageInfo : 'без открытой партии')+
        (status?.line_status && status.line_status !== 'В РАБОТЕ' ? ' · последний статус: '+escapeHtml(status.line_status+(status.repair_reason?' · '+status.repair_reason:'')) : '')+'</li>';
    }).join('')+'</ul><div class="board-actions"><button id="confirmSupervisorAcceptance">Принять смену</button><p role="status"></p></div>');
  const note = document.getElementById('handoverNote');
  const button = document.getElementById('confirmSupervisorAcceptance');
  button.onclick = async () => {
    button.disabled = true;
    try {
      if (key !== currentKey()) throw Error('Смена уже изменилась.');
      const {error} = await client.from('supervisor_shift_reports').insert({shift_key:key,supervisor:selected});
      if (error) throw error;
      dashboardDialog.close();
      await refreshSupervisorShift();
    } catch (error) {
      console.error(error);
      showNotice(error.code === '23505' ? 'Эту смену уже приняли.' : 'Не удалось принять смену.','error');
      await refreshSupervisorShift();
    } finally {button.disabled = false;}
  };
  const previous = await client.from('supervisor_shift_reports').select('shift_key,supervisor,revisions').lt('shift_key',key)
    .order('shift_key',{ascending:false}).limit(1).maybeSingle();
  const comment = previous.data?.revisions?.at(-1)?.comment;
  if (comment) note.textContent = previous.data.supervisor + ' передал: ' + comment;
}

function handoverDetails(summary, batchNumber, productCode) {
  if (!summary) return '';
  const rubles = value => Number(value).toLocaleString('ru-RU', {
    minimumFractionDigits: 2, maximumFractionDigits: 2
  });
  const fields = [
    ['Партия', batchNumber || 'нет открытой', escapeHtml],
    ['Код продукта', productCode || '—', escapeHtml],
    ['Компонент №1', summary.comp1_kg, kgText],
    ['Компонент №2', summary.comp2_kg, kgText],
    ['Готовая краска', summary.finished_kg, kgText],
    ['Личная выработка', summary.personal_kg, kgText],
    ['Тариф', summary.rate_rub_per_kg, value => rubles(value) + ' ₽/кг'],
    ['Стимулирующая выплата', summary.payment_rub, value => rubles(value) + ' ₽'],
    ['Пыль за смену', summary.dust_kg, kgText]
  ];
  return '<details><summary>Итог оператора</summary>' + fields
    .filter(([, value]) => value != null)
    .map(([label, value, format]) => '<div>' + label + ' · ' + format(value) + '</div>').join('') + '</details>';
}

function shiftTotals(rows, bags = []) {
  return rows.reduce((total,row) => {
    const comp1 = Number(row.delta_comp1_kg) || 0;
    const comp2 = Number(row.delta_comp2_kg) || 0;
    const components = Number(row.chips_kg ?? (comp1 + comp2));
    if (row.package_type !== 'chip') {
      const explicitPaint = row.package_type === 'mix' ? row.delta_finished_kg : row.delta_boxes_kg;
      total.paint += explicitPaint != null
        ? Math.max(0, Number(explicitPaint) - (Number(row.defect_kg) || 0))
        : Math.max(0, (Number(row.total_good_kg) || 0) - components);
    }
    total.comp1 += comp1;
    total.comp2 += comp2;
    total.parts += components;
    total.dust += Number(row.dust_kg)||0;
    return total;
  },{paint:0,parts:0,comp1:0,comp2:0,dust:bags.reduce((sum, row) => sum + Number(row.dust_kg), 0)});
}

function summarizeShift(rows, plans, bags) {
  const available = new Set([...PRIMATEK_LINES, ...rows.map(row => Number(row.line_number)),
    ...plans.map(row => Number(row.line_number)), ...bags.map(row => Number(row.line_number))]);
  return HISTORICAL_LINES.filter(line => available.has(line)).map(line => {
    const events = rows.filter(row => Number(row.line_number) === line);
    const closed = events.filter(row => row.event_type === 'SHIFT_CLOSE');
    const closedSessions = new Set(closed.map(row => row.operator_session_id || row.operator_name));
    const confirmed = events.filter(row => productionEvents.includes(row.event_type) &&
      closedSessions.has(row.operator_session_id || row.operator_name));
    const pending = events.some(row => (row.operator_session_id || row.operator_name) &&
      !closedSessions.has(row.operator_session_id || row.operator_name));
    return {line, status:pending?'Ожидается сдача':closed.length?'Сдано':'Смена не принята', confirmed:Boolean(closed.length),
      ...shiftTotals(confirmed, bags.filter(row => Number(row.line_number) === line &&
        closedSessions.has(row.operator_session_id))),plan:Number(plans.find(row => Number(row.line_number)===line)?.plan_kg)||0,
      handovers:closed.filter(row => row.handover_summary).map(row => ({
        operator:row.operator_name, batchNumber:row.batch_number, productCode:row.product_code, summary:row.handover_summary
      })),
      operators:[...new Set(confirmed.map(row=>row.operator_name).filter(Boolean))],
      parties:[...new Set(confirmed.map(row=>row.batch_number).filter(Boolean))]};
  });
}

const reportColumns = [['paint','Готовая краска'],['parts','Полукомпоненты'],['comp1','Компонент №1'],['comp2','Компонент №2'],['dust','Пыль']];
function shiftReportTable(lines) {
  return '<div class="scroll-table report-table"><table><thead><tr><th>Линия</th><th>Отчёт</th>'+
    reportColumns.map(([,label])=>'<th>'+label+'</th>').join('')+
    '<th>План</th></tr></thead><tbody>'+lines.map(row =>
      '<tr><td>№'+row.line+'</td><td>'+escapeHtml(row.status)+
      ((row.operators.length || row.parties.length) ? '<details><summary>Операторы и партии</summary>'+escapeHtml([...row.operators,...row.parties].join(' · '))+'</details>':'')+
      (row.handovers || []).map(({operator, summary, batchNumber, productCode}) => '<div>' + escapeHtml(operator) + handoverDetails(summary, batchNumber, productCode) + '</div>').join('')+
      '</td>'+reportColumns.map(([key])=>'<td>'+((row.confirmed || row.correction) && row[key] != null ? kgText(row[key]) : '—')+'</td>').join('')+
      '<td>'+(row.plan ? kgText(row.plan)+' · '+ (row.confirmed || row.correction ? Math.round(row.paint/row.plan*100)+'%':'—'):'—')+'</td></tr>').join('')+
    '<tr><th colspan="2">Итого</th>'+reportColumns.map(([key])=>'<th>'+kgText(lines.reduce((sum,row)=>sum+(row[key] || 0),0))+'</th>').join('')+'<th></th></tr></tbody></table></div>';
}

let supervisorReportRequest = 0;
async function openSupervisorReport(key = currentKey(), edit = false, version = null) {
  const request = ++supervisorReportRequest;
  showPanel('Отчёт смены · '+key.replace('|',' · '),'<p>Загрузка отчёта…</p>');
  try {
    const [date,shift] = key.split('|');
    const range = reportingRange(date,date);
    const [records, plans, owner, bags] = await Promise.all([
      rangeReports(range),
      client.from('shift_plans').select('*').eq('plan_date',date).eq('shift',shift),
      client.from('supervisor_shift_reports').select('*').eq('shift_key',key).maybeSingle(),
      rangeDust(range)
    ]);
    if (request !== supervisorReportRequest || !dashboardDialog.open) return;
    if (plans.error || owner.error) throw plans.error || owner.error;
    const record = owner.data;
    const revisions = record?.revisions || [];
    const saved = version === null ? revisions.at(-1) : revisions[version];
    const source = summarizeShift(records.filter(row => periodKeyForEvent(row) === key), plans.data, bags.filter(row => row.shift_key === key));
    const snapshot = saved && !edit ? saved.lines : source.map(line => {
      const prior = saved?.lines.find(item => item.line === line.line);
      return prior?.correction ? {...line,...Object.fromEntries(reportColumns.map(([field])=>[field,prior[field] ?? line[field]])),correction:prior.correction} : line;
    });
    const caption = record ? record.supervisor + ' · принято в ' + clockText(record.accepted_at) : 'Начальник ещё не принял смену';
    const state = saved && !edit ? (saved.preliminary?'Предварительный':'Подтверждён') + ' · версия '+(version === null ? revisions.length : version+1) : 'Предварительный · черновик';
    const comment = saved?.comment || '';
    const editable = record && (!saved || edit);
    dashboardPanel.innerHTML = '<div class="board-stack"><p>'+escapeHtml(caption)+' · '+state+'</p>'+shiftReportTable(snapshot)+
      (editable ? '<form id="supervisorReportForm" class="board-stack">'+
        '<details><summary>Скорректировать показатели</summary>'+snapshot.map(row=>'<fieldset class="correction-grid"><legend>Линия №'+row.line+'</legend>'+
          reportColumns.map(([field,label])=>'<label>'+label+'<input type="number" min="0" step="0.01" name="'+row.line+'-'+field+'" value="'+row[field]+'"></label>').join('')+
          '<label>Причина правки<input name="'+row.line+'-reason" value="'+escapeAttribute(row.correction?.reason || '')+'"></label></fieldset>').join('')+'</details>'+
        '<label>Комментарий следующей смене<textarea name="comment">'+escapeHtml(comment)+'</textarea></label>'+
        '<div class="board-actions"><button type="submit">'+(saved?'Сохранить новую версию':record.closed_at?'Сохранить отчёт':'Сдать смену')+'</button><p role="status"></p></div></form>' :
        (comment?'<p>Передача смены: '+escapeHtml(comment)+'</p>':''))+
      '<div class="board-actions"><button onclick="window.print()">Печать / PDF</button>'+
      (saved && !edit ? '<button id="editShiftReport">Скорректировать / обновить итоги</button>':'')+
      (revisions.length > 1 ? '<label>Версия<select id="shiftRevision">'+revisions.map((entry,i)=>'<option value="'+i+'" '+(i===(version??revisions.length-1)?'selected':'')+'>Версия '+(i+1)+' · '+escapeHtml(dateText(entry.at))+'</option>').join('')+'</select></label>':'')+'</div>'+
      (saved && !edit ? '<details><summary>Правки в этой версии</summary>'+snapshot.filter(row=>row.correction).map(row=>'<p>№'+row.line+' · '+escapeHtml(row.correction.reason)+' · '+escapeHtml(row.correction.by)+' · '+escapeHtml(dateText(row.correction.at))+' · '+
        reportColumns.filter(([field])=>row.correction.original?.[field]!==undefined).map(([field,label])=>label+': '+kgText(row.correction.original[field])+' → '+kgText(row[field])).join('; ')+'</p>').join('')+'</details>':'')+'</div>';
    const editButton = document.getElementById('editShiftReport');
    if (editButton) editButton.onclick = () => openSupervisorReport(key,true);
    const revision = document.getElementById('shiftRevision');
    if (revision) revision.onchange = () => openSupervisorReport(key,false,Number(revision.value));
    const form = document.getElementById('supervisorReportForm');
    if (!form) return;
    form.onsubmit = async event => {
      event.preventDefault();
      const status = form.querySelector('[role=status]');
      const button = form.querySelector('button[type=submit]');
      button.disabled = true;
      try {
        if (document.getElementById('supervisorSelect').value !== record.supervisor) throw Error('Выберите профиль начальника, принявшего смену.');
        const fields = new FormData(form);
        const at = new Date().toISOString();
        const lines = snapshot.map(row => {
          const next = {...row};
          for (const [field] of reportColumns) next[field] = Number(fields.get(row.line+'-'+field));
          if (reportColumns.some(([field]) => next[field] !== row[field])) {
            const reason = String(fields.get(row.line+'-reason')).trim();
            if (!reason) throw Error('Укажите причину правки для линии №'+row.line+'.');
            next.correction = {reason,by:record.supervisor,at,original:Object.fromEntries(reportColumns.map(([field])=>[field,row[field]]))};
          }
          return next;
        });
        const preliminary = lines.some(row => row.status === 'Ожидается сдача');
        const {data,error} = await client.from('supervisor_shift_reports').update({
          closed_at:record.closed_at || at,
          revisions:[...revisions,{at,preliminary,lines,comment:String(fields.get('comment')).trim()}]
        }).eq('shift_key',key).filter('revisions','eq',JSON.stringify(revisions)).select('shift_key').maybeSingle();
        if (error) throw error;
        if (!data) throw Error('Отчёт уже изменился. Откройте его заново.');
        await refreshSupervisorShift();
        await openSupervisorReport(key);
      } catch (error) {
        console.error(error);
        status.textContent = error.message || 'Не удалось сохранить отчёт.';
      } finally {button.disabled = false;}
    };
  } catch (error) {
    if (request !== supervisorReportRequest) return;
    console.error(error);
    dashboardPanel.textContent = 'Не удалось загрузить отчёт. Попробуйте ещё раз.';
  }
}

function escapeAttribute(value) {
  return escapeHtml(value).replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

const statusesForChart = ['В РАБОТЕ','ЧИСТКА','ПРОБЫ','РЕМОНТ'];
const statusColors = ['#82c8ac','#e3bf79','#8cbbe2','#e59ba0'];
const hoursText = ms => (ms / 3600000).toLocaleString('ru-RU',{maximumFractionDigits:2}) + ' ч';
function availabilityPercent(intervals) {
  const recorded = intervals.filter(row => statusesForChart.includes(row.status));
  const total = recorded.reduce((sum,row) => sum + row.ms, 0);
  const worked = recorded.filter(row => row.status === 'В РАБОТЕ').reduce((sum,row) => sum + row.ms, 0);
  return total ? worked / total * 100 : null;
}
function availabilityText(intervals) {
  const percent = availabilityPercent(intervals);
  return percent === null ? 'Нет данных' : percent.toLocaleString('ru-RU', {maximumFractionDigits:1}) + '%';
}
let analyticsRoot;
let analyticsState = null;
let analyticsRequest = 0;

function chartBars(entries) {
  const max = Math.max(1,...entries.map(item=>item.value));
  return '<div class="board-bars">'+entries.map(item=>'<div><span>'+escapeHtml(item.label)+'</span><strong>'+escapeHtml(item.display)+'</strong>'+
    '<div class="board-bar"><i style="width:'+Math.max(0,item.value/max*100)+'%;background:'+(item.color||'#8cbbe2')+'"></i></div></div>').join('')+'</div>';
}

function openAnalytics(line = null, range = null) {
  const from = range?.from || dateAt(-6), to = range?.to || dateAt(0);
  const title = line ? 'Аналитика линии №'+line : 'Аналитика цеха';
  const controls = '<div class="board-stack"><form id="analyticsForm" class="board-filters">'+rangeInputs(from,to,'analytics')+
    (!line ? '<label>Начальник<select id="analyticsSupervisor"><option value="">Все начальники</option>'+
      ['Шарапов','Токин','Крылова'].map(name=>'<option>'+name+'</option>').join('')+'</select></label>' : '')+
    '<button type="submit">Показать</button></form><div class="board-actions" id="analyticsPeriods">'+
    '<button data-period="day">День</button><button data-period="week">Неделя</button><button data-period="month">Месяц</button></div>'+
    '<div id="analyticsResults"></div></div>';
  if (line) showPanel(title,controls);
  else document.getElementById('view-analytics').innerHTML = '<h2>'+title+'</h2>'+controls;
  analyticsRoot = line ? dashboardPanel : document.getElementById('view-analytics');
  const form = analyticsRoot.querySelector('#analyticsForm');
  form.onsubmit = event => {event.preventDefault();loadAnalytics(line);};
  analyticsRoot.querySelector('#analyticsPeriods').querySelectorAll('button').forEach(button=>button.onclick=()=>{
    analyticsRoot.querySelector('#analyticsTo').value = dateAt(0);
    analyticsRoot.querySelector('#analyticsFrom').value = button.dataset.period === 'month' ? dateAt(0).slice(0,8)+'01' :
      dateAt(button.dataset.period === 'week' ? -6 : 0);
    loadAnalytics(line);
  });
  loadAnalytics(line);
}

function statusIntervals(rows, seeds, range) {
  const start = Date.parse(range.start), end = Math.min(Date.now(),Date.parse(range.end));
  return HISTORICAL_LINES.flatMap(line => {
    const transitions = [...seeds,...rows].filter(row=>Number(row.line_number)===line &&
      ['STATUS_CHANGE','SHIFT_CLOSE'].includes(row.event_type)).sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at)||Number(a.id)-Number(b.id));
    const changes = [];
    for (const row of transitions) {
      const status = row.event_type === 'SHIFT_CLOSE' ? '' : row.line_status;
      if (changes.at(-1)?.status === status && changes.at(-1)?.row.repair_reason === row.repair_reason &&
        (status !== 'В РАБОТЕ' || periodKeyForEvent(changes.at(-1).row) === periodKeyForEvent(row))) continue;
      changes.push({status,row});
    }
    return changes.flatMap(({row,status},i) => {
      const opened = Date.parse(row.created_at);
      const [date,shift] = periodKeyForEvent(row).split('|');
      const shiftEnd = Date.parse(date+(shift==='ДЕНЬ'?'T08:00:00+03:00':'T20:00:00+03:00'))+43200000;
      const ms = Math.min(end,Date.parse(changes[i+1]?.row.created_at)||end,
        status === 'В РАБОТЕ' ? Math.max(opened,shiftEnd) : end)-Math.max(start,opened);
      return statusesForChart.includes(status) && ms>0 ? [{line,status,ms,opened,reason:row.repair_reason || 'Причина не указана'}] : [];
    });
  });
}

async function loadAnalytics(line) {
  const request = ++analyticsRequest;
  const output = analyticsRoot.querySelector('#analyticsResults');
  output.textContent = 'Загрузка аналитики…';
  try {
    const range = reportingRange(analyticsRoot.querySelector('#analyticsFrom').value,analyticsRoot.querySelector('#analyticsTo').value);
    const supervisor = analyticsRoot.querySelector('#analyticsSupervisor')?.value;
    const [rows,plans,owners,pace,seeds,bags] = await Promise.all([
      rangeReports(range,line),
      readPages(()=>client.from('shift_plans').select('*').gte('plan_date',range.from).lte('plan_date',range.to),'plan_date'),
      !line ? readPages(()=>client.from('supervisor_shift_reports').select('shift_key,supervisor')
        .gte('shift_key',range.from+'|ДЕНЬ').lte('shift_key',range.to+'|НОЧЬ'),'shift_key') : null,
      line ? readPages(()=>client.from('line_pace_measurements').select('*').eq('line_number',line)
        .gte('shift_key',range.from+'|ДЕНЬ').lte('shift_key',range.to+'|НОЧЬ'),'id') : [],
      Promise.all((line?[line]:HISTORICAL_LINES).map(async number=>{
        const {data,error}=await client.from('shift_reports').select('*').eq('line_number',number)
          .in('event_type',['STATUS_CHANGE','SHIFT_CLOSE']).lt('created_at',range.start)
          .order('created_at',{ascending:false}).order('id',{ascending:false}).limit(1).maybeSingle();
        if(error) throw error;
        return data;
      })),
      rangeDust(range,line)
    ]);
    if (request !== analyticsRequest || !output.isConnected) return;
    const ownerByShift = new Map((owners || []).map(row => [row.shift_key,row.supervisor]));
    const keys = supervisor ? new Set((owners || []).filter(row=>row.supervisor===supervisor).map(row=>row.shift_key)) : null;
    const bySupervisor = Object.keys(supervisorColors).filter(name=>!supervisor || name===supervisor)
      .map(name=>({name,paint:0,plannedPaint:0,plan:0,shifts:0}));
    const produced = rows.filter(row=>productionEvents.includes(row.event_type)&&(!keys||keys.has(periodKeyForEvent(row))));
    const periods = new Map();
    const bucket = key => range.from===range.to ? key : key.split('|')[0];
    const point = key => {
      const id=bucket(key);
      if(!periods.has(id)) periods.set(id,{label:id.replace('|',' · '),paint:0,plan:0,bySupervisor:{}});
      return periods.get(id);
    };
    const planned = {};
    for (const row of plans) {
      const key=row.plan_date+'|'+row.shift;
      const number=Number(row.line_number);
      if ((keys&&!keys.has(key)) || (line ? number!==line : number!==0&&!HISTORICAL_LINES.includes(number))) continue;
      const entry=planned[key] ||= {general:0,lines:0};
      if(number===0) entry.general=Number(row.plan_kg)||0;
      else entry.lines+=Number(row.plan_kg)||0;
    }
    for (const [key,plan] of Object.entries(planned)) point(key).plan+=plan.general||plan.lines;
    for (const row of produced) {
      const key = periodKeyForEvent(row);
      const period = point(key);
      const paint = shiftTotals([row]).paint;
      period.paint += paint;
      if (line) continue;
      const name = ownerByShift.get(key) || 'Без начальника';
      period.bySupervisor[name] = (period.bySupervisor[name] || 0) + paint;
      const summary = bySupervisor.find(item=>item.name===name);
      if (summary) {
        summary.paint += paint;
        if (planned[key]?.general || planned[key]?.lines) summary.plannedPaint += paint;
      }
    }
    for (const [key,name] of ownerByShift) {
      const summary = bySupervisor.find(item=>item.name===name);
      if (summary) {
        summary.shifts++;
        summary.plan += planned[key]?.general || planned[key]?.lines || 0;
      }
    }
    const points=[...periods.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([,p])=>p);
    const intervals=statusIntervals(rows,seeds.filter(Boolean),range);
    const scoped = keys ? intervals.flatMap(interval => [...keys].flatMap(key => {
      const [date,shift] = key.split('|');
      const shiftStart = Date.parse(date+(shift==='ДЕНЬ'?'T08:00:00+03:00':'T20:00:00+03:00'));
      const originalStart = Math.max(interval.opened,Date.parse(range.start));
      const ms = Math.min(shiftStart+43200000,originalStart+interval.ms)-Math.max(shiftStart,originalStart);
      return ms>0 ? [{...interval,ms}] : [];
    })) : intervals;
    analyticsState={line,range,supervisor,points,bySupervisor,intervals:scoped,pace:pace.sort((a,b)=>Date.parse(a.measured_at)-Date.parse(b.measured_at)),
      lines:HISTORICAL_LINES.map(number=>({line:number,...shiftTotals(produced.filter(row=>Number(row.line_number)===number),
        bags.filter(row=>Number(row.line_number)===number && (!keys || keys.has(row.shift_key))))}))};
    const plan=points.reduce((sum,p)=>sum+p.plan,0), fact=points.reduce((sum,p)=>sum+p.paint,0);
    const last=analyticsState.pace.at(-1);
    output.innerHTML=analyticsExportControls()+'<div class="analytics-grid">'+
      previewChart('plan','План и факт',plan?Math.round(fact/plan*100)+'% · '+kgText(fact):kgText(fact)+' · план не задан')+
      (line ? previewChart('pace','Темп линии',last?Math.round(72000000/last.elapsed_ms)+' кг/ч':'Замеров пока нет') :
        previewChart('lines','Выпуск по линиям',kgText(fact)))+
      previewChart('status','Время по статусам','Доступность · '+availabilityText(scoped))+'</div>'+
      '<p class="board-muted">План сравнивается с выпуском готовой краски. Время рассчитывается по зарегистрированным статусам.</p>';
    for(const kind of ['plan',line?'pace':'lines','status']) renderChart(kind,output.querySelector('[data-preview="'+kind+'"]'),false);
  } catch(error) {
    if(request!==analyticsRequest)return;
    console.error(error);
    output.textContent='Не удалось загрузить аналитику. Проверьте даты и соединение.';
  }
}

function previewChart(kind,title,value) {
  return '<button class="analytics-preview" onclick="expandChart(\''+kind+'\')"><strong>'+title+' ↗</strong><span>'+value+'</span>'+
    '<span class="chart-content" data-preview="'+kind+'"></span></button>';
}

function drawSeries(canvas, series, max, dots) {
  const width=canvas.width, height=canvas.height, inset=24;
  const context=canvas.getContext('2d');
  context.strokeStyle='#667990';
  context.beginPath();context.moveTo(inset,8);context.lineTo(inset,height-inset);context.lineTo(width-8,height-inset);context.stroke();
  const count=Math.max(...series.map(item=>item.values.length),2);
  for(const item of series) {
    context.strokeStyle=item.color;context.fillStyle=item.color;context.lineWidth=3;
    context.setLineDash(item.dashed?[6,5]:[]);
    context.beginPath();
    item.values.forEach((value,i)=>{
      const x=inset+i/(count-1)*(width-inset-10);
      const y=height-inset-value/max*(height-inset-14);
      if(dots||item.values.length===1){context.moveTo(x+4,y);context.arc(x,y,4,0,Math.PI*2);}
      else if(i===0) context.moveTo(x,y); else context.lineTo(x,y);
    });
    if(dots||item.values.length===1)context.fill();else context.stroke();
  }
}

function statusPie(entries, expanded) {
  const total = entries.reduce((sum, entry) => sum + entry.value, 0);
  if (!total) return '<p class="board-muted">Нет данных по статусам</p>';
  let angle = 0;
  const slices = entries.filter(entry => entry.value > 0).map(entry => {
    const start = angle;
    angle += entry.value / total * 360;
    return entry.color + ' ' + start + 'deg ' + angle + 'deg';
  });
  return '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:12px;padding:6px 0">'+
    '<span aria-hidden="true" style="display:block;flex:none;width:'+ (expanded ? 160 : 86) +
    'px;aspect-ratio:1;border-radius:50%;print-color-adjust:exact;-webkit-print-color-adjust:exact;background:conic-gradient('+slices.join(',')+')"></span>'+
    '<span style="display:grid;gap:5px;font-size:12px">'+entries.map(entry=>
      '<span><span aria-hidden="true" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:'+
      entry.color+';margin-right:6px"></span>'+escapeHtml(entry.label)+' · '+escapeHtml(entry.display)+' · '+
      (entry.value/total).toLocaleString('ru-RU',{style:'percent',maximumFractionDigits:1})+'</span>').join('')+
    '</span></div>';
}

function renderPaceChart(target, pace, expanded) {
  const stages = {unit:'Обычная партия',finished:'Готовая краска',comp1:'Компонент 1',comp2:'Компонент 2'};
  const points = pace.map(row => ({
    time: Date.parse(row.measured_at), date: dateText(row.measured_at),
    stage: stages[row.production_stage] || 'Этап не указан',
    rate: Math.round(72000000 / row.elapsed_ms)
  })).filter(point => Number.isFinite(point.time) && Number.isFinite(point.rate) && point.rate > 0);
  if (!points.length) {
    target.textContent = 'Замеров пока нет';
    return;
  }
  if (points.length === 1) {
    const point = points[0];
    target.textContent = [expanded ? point.rate + ' кг/ч' : '', point.date, point.stage].filter(Boolean).join(' · ');
    return;
  }

  const first = points[0], last = points.at(-1);
  const span = last.time - first.time;
  const max = points.reduce((limit, point) => Math.max(limit, point.rate), 1);
  target.innerHTML = '<span style="display:block;position:relative;margin:12px 7px 4px;border-left:1px solid #8395ab;'+
    'border-bottom:1px solid #8395ab;height:'+(expanded?180:82)+'px">'+
    points.map(point => {
      const x = span ? (point.time-first.time)/span*100 : 50;
      const y = 94-point.rate/max*86;
      const detail = point.rate+' кг/ч · '+point.date+' · '+point.stage;
      return '<span title="'+escapeAttribute(detail)+'" style="position:absolute;left:'+x+'%;top:'+y+
        '%;width:10px;height:10px;transform:translate(-50%,-50%);background:#8bc1fa;border-radius:50%;print-color-adjust:exact;-webkit-print-color-adjust:exact"></span>';
    }).join('')+'</span><span class="board-muted" style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px">'+
    '<span>'+escapeHtml(first.date)+'</span>'+(span?'<span>'+escapeHtml(last.date)+'</span>':'')+'</span>';

  if (expanded) target.insertAdjacentHTML('beforeend','<div class="scroll-table"><table><thead><tr>'+
    '<th>Замер</th><th>Этап</th><th>Темп</th></tr></thead><tbody>'+
    points.map(point=>'<tr><td>'+escapeHtml(point.date)+'</td><td>'+escapeHtml(point.stage)+'</td><td>'+point.rate+' кг/ч</td></tr>').join('')+
    '</tbody></table></div>');
}

function cumulativeValues(points, read) {
  let total = 0;
  return points.map(point=>total+=read(point));
}

function supervisorComparison(groups) {
  if (!groups.length) return '';
  return '<div class="board-muted">'+groups.map(item=>'<div><strong>'+escapeHtml(item.name)+'</strong> · '+
    kgText(item.paint)+' · '+(item.plan ? Math.round(item.plannedPaint/item.plan*100)+'% своего плана' : 'план не задан')+
    '</div>').join('')+'</div>';
}

function renderChart(kind,target,expanded) {
  const {points,pace,lines,intervals}=analyticsState;
  if (kind === 'pace') {
    renderPaceChart(target, pace, expanded);
  } else if (kind === 'plan') {
    const groups = analyticsState.line ? [] : analyticsState.bySupervisor.filter(item=>item.shifts);
    const named = groups.map(item=>item.name);
    if (!analyticsState.line && points.some(point=>point.bySupervisor['Без начальника'])) named.push('Без начальника');
    const series = [{color:'#b8c6d5',dashed:true,values:cumulativeValues(points,p=>p.plan)}];
    if (analyticsState.line) series.push({color:'#8bc1fa',values:cumulativeValues(points,p=>p.paint)});
    else for (const name of named) {
      series.push({color:supervisorColors[name] || '#d1a8df',values:cumulativeValues(points,p=>p.bySupervisor[name] || 0)});
    }
    const legend = analyticsState.line ? 'Пунктир — план · синяя линия — факт' :
      'Пунктир — '+(analyticsState.supervisor ? 'план смен начальника' : 'общий план цеха') +
      named.map(name=>'<br><span aria-hidden="true" style="color:'+(supervisorColors[name]||'#d1a8df')+
        '">●</span> '+escapeHtml(name)).join('');
    target.innerHTML='<canvas width="'+(expanded?720:320)+'" height="'+(expanded?240:100)+'" aria-label="Накопленный план и выпуск"></canvas>'+
      '<span class="board-muted">'+legend+'</span>' + (!analyticsState.line ? supervisorComparison(groups) : '');
    drawSeries(target.querySelector('canvas'),series,Math.max(1,...series.flatMap(item=>item.values)),false);
    if(expanded) target.insertAdjacentHTML('beforeend','<div class="scroll-table"><table><thead><tr>'+
      '<th>Период</th><th>План</th><th>Факт</th></tr></thead><tbody>'+
      points.map(p=>'<tr><td>'+escapeHtml(p.label)+'</td><td>'+kgText(p.plan)+'</td><td>'+kgText(p.paint)+'</td></tr>').join('')+
      '</tbody></table></div>');
  } else if(kind==='lines') {
    target.innerHTML=chartBars(lines.map(row=>({label:'№'+row.line,value:row.paint,display:kgText(row.paint)})))+
      (expanded?'<div class="board-actions">'+lines.map(row=>'<button onclick="openAnalytics('+row.line+',analyticsState.range)">Линия №'+row.line+'</button>').join('')+'</div>':'');
  } else {
    const entries = statusesForChart.map((status,i) => {
      const ms = intervals.filter(row => row.status === status).reduce((sum,row) => sum + row.ms,0);
      return {label:status,value:ms,display:hoursText(ms),color:statusColors[i]};
    });
    target.innerHTML=(expanded ? '<p><strong>Доступность · '+availabilityText(intervals)+
      '</strong></p><p class="board-muted">Время в работе ÷ время по четырём статусам. Участки без статуса исключены.</p>' : '')+
      statusPie(entries,expanded)+(expanded?'<button onclick="showRepairPareto()">Парето по ремонту</button>':'');
    if (expanded && !analyticsState.line) target.insertAdjacentHTML('beforeend', '<h3>Доступность по линиям</h3><table><thead><tr><th>Линия</th><th>Доступность</th></tr></thead><tbody>'+
      lines.map(row=>'<tr><td>№'+row.line+'</td><td>'+availabilityText(intervals.filter(item=>item.line===row.line))+
        '</td></tr>').join('')+'</tbody></table><h3>Остановки по линиям</h3>'+chartBars(lines.map(row=>{
      const ms=intervals.filter(item=>item.line===row.line&&item.status!=='В РАБОТЕ').reduce((sum,item)=>sum+item.ms,0);
      return {label:'№'+row.line,value:ms,display:hoursText(ms)};
    })));
  }
}

const analyticsTitles = {
  plan:'План и факт', pace:'Темп линии', lines:'Выпуск по линиям',
  status:'Время по статусам', repairs:'Ремонты'
};

function analyticsExportControls(kind = 'all') {
  const kinds = analyticsState.line ? ['plan','pace','status','repairs'] : ['plan','lines','status','repairs'];
  return '<div class="board-actions"><label>Скачать<select aria-label="Раздел аналитики" style="color-scheme:dark;background:#293442;color:#edf3fa;border:1px solid #70879f;border-radius:6px;padding:7px;margin-left:6px">'+
    (kind === 'all' ? '<option value="all">Вся аналитика</option>' : '')+
    kinds.filter(key => kind === 'all' || key === kind).map(key =>
      '<option value="'+key+'">'+analyticsTitles[key]+'</option>').join('')+
    '</select></label><button onclick="exportAnalytics(this.parentElement.querySelector(\'select\').value)">Excel</button>'+
    '<button onclick="printAnalytics(this.parentElement.querySelector(\'select\').value)">Печать / PDF</button></div>';
}

function analyticsTables(state) {
  const tables = {
    plan: state.points.map(point => ({Период:point.label,'План, кг':point.plan,'Факт, кг':point.paint,
      'Отклонение, кг':point.paint-point.plan,
      ...(!state.line ? Object.fromEntries(Object.keys(supervisorColors).filter(name=>!state.supervisor||state.supervisor===name)
        .map(name=>[name+', кг',point.bySupervisor[name]||0])) : {})})),
    pace: state.pace.map(row => ({Замер:dateText(row.measured_at),
      Этап:({unit:'Обычная партия',finished:'Готовая краска',comp1:'Компонент 1',comp2:'Компонент 2'})[row.production_stage] || '—',
      'Темп, кг/ч':Math.round(72000000/row.elapsed_ms)})),
    lines: state.lines.map(row => ({Линия:row.line,'Готовая краска, кг':row.paint,
      'Полукомпоненты, кг':row.parts,'Пыль, кг':row.dust})),
    status: (state.line ? [state.line] : [null,...HISTORICAL_LINES]).flatMap(line => {
      const intervals = line === null ? state.intervals : state.intervals.filter(row => row.line === line);
      const total = intervals.reduce((sum,row) => sum + row.ms,0);
      return statusesForChart.map(status => {
        const ms = intervals.filter(row => row.status === status).reduce((sum,row) => sum + row.ms,0);
        return {Линия:line ?? 'Цех',Статус:status,'Часы':ms/3600000,
          'Доля, %':total ? ms/total*100 : null,'Доступность, %':availabilityPercent(intervals)};
      });
    }),
    repairs: state.intervals.filter(row=>row.status==='РЕМОНТ').map(row => ({
      Линия:row.line,Начало:dateText(row.opened),Причина:row.reason,'Часы в выбранном периоде':row.ms/3600000
    }))
  };
  return tables;
}

function requestedAnalytics(kind) {
  return kind === 'all' ? ['plan',analyticsState.line?'pace':'lines','status','repairs'] : [kind];
}

function analyticsCaption() {
  const {line,range,supervisor} = analyticsState;
  return (line ? 'Линия №'+line : 'Цех')+' · '+range.from+' — '+range.to+
    (supervisor ? ' · '+supervisor : '');
}

function exportAnalytics(kind) {
  if (typeof XLSX === 'undefined') {
    showNotice('Excel недоступен. Попробуйте обновить страницу.','error');
    return;
  }
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['Аналитика',analyticsCaption()]]),'Период');
  const tables = analyticsTables(analyticsState);
  for (const key of requestedAnalytics(kind)) {
    const sheet = tables[key].length ? XLSX.utils.json_to_sheet(tables[key]) : XLSX.utils.aoa_to_sheet([['Нет данных']]);
    XLSX.utils.book_append_sheet(book,sheet,analyticsTitles[key]);
  }
  const {line,range} = analyticsState;
  XLSX.writeFile(book,'Пролетарий-'+(line?'линия-'+line:'цех')+'-'+range.from+'-'+range.to+'.xlsx');
}

function printAnalytics(kind) {
  const tables = analyticsTables(analyticsState);
  const keys = requestedAnalytics(kind);
  showPanel('Аналитика · '+analyticsCaption(),'<div class="board-stack">'+keys.map(key =>
    '<section><h3>'+analyticsTitles[key]+'</h3><div data-print-chart="'+key+'"></div></section>').join('')+
    '<div class="board-actions"><button onclick="window.print()">Печать / PDF</button><button onclick="backToAnalytics()">К аналитике</button></div></div>');
  for (const key of keys) {
    const target = dashboardPanel.querySelector('[data-print-chart="'+key+'"]');
    if (key !== 'repairs') {
      renderChart(key,target,true);
      continue;
    }
    const rows = tables[key];
    target.innerHTML = rows.length ? '<table><thead><tr>'+Object.keys(rows[0]).map(label=>'<th>'+escapeHtml(label)+'</th>').join('')+
      '</tr></thead><tbody>'+rows.map(row=>'<tr>'+Object.values(row).map(value=>'<td>'+
        escapeHtml(typeof value==='number'?value.toLocaleString('ru-RU',{maximumFractionDigits:2}):value)+'</td>').join('')+
        '</tr>').join('')+'</tbody></table>' : '<p>Ремонтов за период нет.</p>';
  }
  window.print();
}

function expandChart(kind) {
  const titles={plan:'План и факт',pace:'Темп линии',lines:'Выпуск по линиям',status:'Время по статусам'};
  showPanel(titles[kind]+(analyticsState.line?' · линия №'+analyticsState.line:' · цех'),
    '<div class="board-stack">'+analyticsExportControls(kind)+'<div id="expandedChart"></div><button onclick="backToAnalytics()">К аналитике</button></div>');
  renderChart(kind,document.getElementById('expandedChart'),true);
}

function backToAnalytics() {
  const {line,range}=analyticsState;
  if (line) openAnalytics(line,range);
  else dashboardDialog.close();
}

let paretoRequest = 0;

async function showRepairPareto(line = analyticsState.line, range = analyticsState.range) {
  const request = ++paretoRequest;
  showPanel('Парето · причины ремонта', '<div class="board-stack"><form id="paretoFilters" class="board-filters">' +
    '<label>Линия<select name="line"><option value="">Весь цех</option>' +
    HISTORICAL_LINES.map(number => '<option value="' + number + '">Линия №' + number + '</option>').join('') +
    '</select></label>' + rangeInputs(range.from, range.to, 'pareto') + '<button>Показать</button></form>' +
    '<p class="board-muted">Производственные сутки начинаются в 08:00 МСК. Время оценено по зарегистрированным статусам ремонта.</p>' +
    '<div id="paretoResults" role="region" aria-label="Результаты Парето">Загрузка…</div>' +
    '<button onclick="expandChart(\'status\')">К времени по статусам</button></div>');
  const filters = document.getElementById('paretoFilters');
  const results = document.getElementById('paretoResults');
  filters.elements.line.value = line ?? '';
  filters.onsubmit = event => {
    event.preventDefault();
    void showRepairPareto(Number(filters.elements.line.value) || null, {
      from: document.getElementById('paretoFrom').value, to: document.getElementById('paretoTo').value
    });
  };
  try {
    range = reportingRange(range.from, range.to);
    const from = Date.parse(range.start);
    const to = Math.min(Date.now(), Date.parse(range.end));
    const { repairIntervals, lossGroups, renderPareto, renderResearch } = await import('./production-losses.mjs');
    const rows = to <= from ? [] : (await Promise.all((line ? [line] : HISTORICAL_LINES).map(async number => {
      const timeline = () => client.from('shift_reports').select('id,line_number,created_at,event_type,line_status,repair_reason')
        .eq('line_number', number).eq('event_type', 'STATUS_CHANGE');
      const { data: anchor, error } = await timeline().not('line_status', 'is', null).neq('line_status', 'РЕМОНТ')
        .lt('created_at', range.start).order('created_at', { ascending: false }).order('id', { ascending: false })
        .limit(1).maybeSingle().abortSignal(AbortSignal.timeout(15000));
      if (error) throw error;
      return readPages(() => {
        const query = timeline().lt('created_at', new Date(to).toISOString());
        return anchor ? query.gte('created_at', anchor.created_at) : query;
      }, 'id');
    }))).flat();
    if (request !== paretoRequest || !results.isConnected || !dashboardDialog.open) return;
    const groups = lossGroups(repairIntervals(rows, from, to));
    renderPareto(results, groups, line, group => renderResearch({
      line, range, group, showPanel, panel: dashboardPanel, back: () => showRepairPareto(line, range)
    }));
  } catch (error) {
    if (request !== paretoRequest || !results.isConnected) return;
    results.textContent = range.from && range.to && range.from <= range.to
      ? 'Не удалось загрузить события ремонта. Проверьте соединение и повторите запрос.'
      : 'Укажите корректные границы периода.';
    console.error(error);
  }
}
