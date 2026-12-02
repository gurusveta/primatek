const moscowClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', hourCycle: 'h23'
});

function getShiftInfo(now = new Date()) {
  const { year, month, day, hour } = Object.fromEntries(
    moscowClock.formatToParts(now).map(({ type, value }) => [type, value])
  );
  const dayShift = Number(hour) >= 8 && Number(hour) < 20;
  const name = dayShift ? 'ДЕНЬ' : 'НОЧЬ';
  const start = new Date(`${year}-${month}-${day}T${dayShift ? '08' : '20'}:00:00+03:00`);
  if (Number(hour) < 8) start.setUTCDate(start.getUTCDate() - 1);
  const end = new Date(start.getTime() + 12 * 60 * 60 * 1000);
  const planDate = start.toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
  return { start, end, name, planDate, key: `${planDate}|${name}` };
}
