import { PanelChart } from './charts.js?v=2.0.14';
import { el, fmtTime, tok } from './theme.js?v=2.0.7';
import { bestPowerCurve, elapsedInZones, POWER_LIMITS, HEART_LIMITS } from './training-metrics.js?v=2.0.13';

const DURATIONS = [1, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 300, 360, 480, 600, 720, 900, 1200, 1800, 2700, 3600, 5400, 7200];
const AXIS_DURATIONS = [1, 5, 10, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200];
const powerNames = ['Z1', 'Z2', 'Z3', 'Z4', 'Z5', 'Z6'];
const heartNames = ['Z1', 'Z2', 'Z3', 'Z4', 'Z5a', 'Z5b', 'Z5c'];
const valid = value => Number.isFinite(value) && value > 0;
const SETTINGS_KEY = 'bva.thresholds.v1';
const DEFAULT_THRESHOLDS = { ftp: 230, lthr: 170 };

export function loadTrainingThresholds() {
  try {
    const data = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    return Object.fromEntries(Object.entries(DEFAULT_THRESHOLDS).map(([key, value]) =>
      [key, data?.[key] === null ? null : valid(data?.[key]) ? data[key] : value]));
  } catch { return { ...DEFAULT_THRESHOLDS }; }
}

export function buildTrainingSections(host, ride, thresholds, onThresholdChange, onSelectEffort) {
  const { samples } = ride;
  const power = samples.sensors.power, heart = samples.sensors.hr;
  const title = label => el('h2', {}, label);
  const scope = el('p', { class: 'lead' });
  const curveHost = el('div', { class: 'chart power-curve-plot' });
  const efforts = el('div', { class: 'power-efforts' });
  const curveLegend = el('div', { class: 'power-curve-legend' });
  const powerCard = el('div', { class: 'card power-curve-card', hidden: true }, curveLegend, curveHost, efforts);
  const powerSection = el('section', { class: 'rsec' }, title('最佳功率曲線'), scope, powerCard);
  const zonesScope = el('p', { class: 'lead' });
  const zones = el('div', { class: 'training-zones' });
  const inputs = el('div', { class: 'training-inputs' });
  const zoneSection = el('section', { class: 'rsec' }, title('功率與心率區間'), zonesScope, inputs, zones);
  let chart, selected;
  const curveCache = new WeakMap();

  function drawZones() {
    if (!selected) return;
    zonesScope.textContent = `${selected.name} · 各區間按有效取樣時間計算，百分比以該感測器有資料的時間為分母。`;
    const groups = [
      { title: '功率區間', values: power, threshold: thresholds.ftp, limits: POWER_LIMITS, names: powerNames, unit: 'W', field: 'FTP', inclusive: true },
      { title: '心率區間', values: heart, threshold: thresholds.lthr, limits: HEART_LIMITS, names: heartNames, unit: 'bpm', field: 'LTHR', inclusive: false },
    ];
    zones.replaceChildren(...groups.map(group => {
      const head = el('h3', {}, group.title);
      const card = el('div', { class: 'card zone-card' },
        el('div', { class: 'zone-card-head' }, head, valid(group.threshold)
          ? el('span', { class: 'zone-threshold' }, `${group.field} ${group.threshold} ${group.unit}`) : null));
      if (!group.values || !valid(group.threshold)) {
        card.append(el('p', { class: 'note' }, group.values ? `填入 ${group.field} 後顯示區間分布。` : '這趟沒有對應的實測資料。'));
        return card;
      }
      const times = elapsedInZones(samples, group.values, selected.a, selected.b, group.threshold, group.limits, group.inclusive);
      const total = times.reduce((sum, seconds) => sum + seconds, 0);
      if (!total) {
        card.append(el('p', { class: 'note' }, '這段沒有可用的取樣時間。'));
        return card;
      }
      const boundaries = group.limits.map(limit => group.inclusive
        ? Math.floor(limit * group.threshold + 1e-9) + 1 : Math.ceil(limit * group.threshold - 1e-9));
      card.append(...group.names.map((name, i) => {
        const min = boundaries[i - 1], next = boundaries[i];
        const range = min == null ? `<${next}` : next == null ? `≥${min}`
          : min >= next ? '—' : `${min}–${next - 1}`;
        const percent = times[i] / total * 100;
        const color = i + (group.names.length === 6 && i >= 3 ? 1 : 0);
        return el('div', { class: `zone-row zone-color-${color}` },
          el('div', { class: 'zone-label' }, el('b', {}, name), el('span', {}, range === '—' ? range : `${range} ${group.unit}`)),
          el('span', { class: 'zone-value' }, fmtTime(times[i]), el('small', {}, `${percent.toFixed(1)}%`)),
          el('span', { class: 'zone-track', 'aria-hidden': 'true' }, el('i', { style: `width:${percent}%` })));
      }));
      return card;
    }));
  }

  for (const [key, label] of [['ftp', 'FTP（W）'], ['lthr', '單車乳酸閾值心率 LTHR（bpm）']]) {
    const input = el('input', { type: 'number', inputmode: 'numeric', min: 1, step: 1, value: thresholds[key], placeholder: '未設定' });
    input.addEventListener('change', () => {
      if (input.validity.badInput || (input.value && !input.validity.valid)) {
        input.value = thresholds[key] ?? '';
        return;
      }
      thresholds[key] = valid(input.valueAsNumber) ? input.valueAsNumber : null;
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(thresholds)); } catch { /* storage can be disabled */ }
      drawZones();
      if (key === 'ftp' && selected) drawCurve(selected);
      onThresholdChange();
    });
    inputs.append(el('label', {}, label, input));
  }

  function drawCurve(part) {
    scope.textContent = `${part.name} · 各持續時間的最高平均功率。點選時長可定位該次出力。`;
    chart?.destroy();
    chart = undefined;
    efforts.replaceChildren();
    powerCard.hidden = true;
    if (!power) {
      scope.textContent = '此檔沒有實測功率資料。';
    } else {
      const limit = Math.floor(part.b - part.a);
      const standard = DURATIONS.filter(duration => duration <= limit);
      const plotDurations = [...new Set([...standard, ...Array.from({ length: 64 }, (_, i) =>
        Math.round(Math.max(1, limit) ** (i / 63)))])].sort((a, b) => a - b);
      if (!curveCache.has(part)) curveCache.set(part, bestPowerCurve(samples, part.a, part.b, plotDurations));
      const points = curveCache.get(part).filter(Boolean);
      if (!points.length) {
        scope.textContent = `${part.name} · 沒有足夠的連續功率取樣。`;
      } else {
        powerCard.hidden = false;
        const x = points.map(point => Math.log(point.duration));
        const label = duration => duration < 60 ? `${duration} 秒` : fmtTime(duration);
        const ftp = thresholds.ftp;
        curveLegend.replaceChildren(el('span', { class: 'power-line-key' }, '最高平均功率'),
          valid(ftp) ? el('span', { class: 'ftp-line-key' }, `FTP ${ftp} W`) : null);
        const ticks = AXIS_DURATIONS.filter(duration => duration <= points.at(-1).duration)
          .map(duration => ({ x: Math.log(duration), label: duration < 60 ? `${duration}s` : fmtTime(duration) }));
        chart = new PanelChart(curveHost, { x, xMax: Math.max(x.at(-1), 0.1), breakGap: Infinity,
          xFormat: v => label(Math.round(Math.exp(v))), xTicks: ticks,
          panels: [{ h: 220, label: 'W', yMin: 0, series: [
            { y: points.map(point => point.watts), color: tok('curve-power'), area: true, width: 2.4,
              name: '最佳平均功率', fmt: v => `${v.toFixed(0)} W` },
            ...(valid(ftp) ? [{ y: points.map(() => ftp), color: tok('curve-ftp'), dash: [6, 4],
              name: 'FTP', fmt: v => `${v.toFixed(0)} W` }] : []),
          ] }] });
        chart.draw();
        efforts.append(...points.filter(point => standard.includes(point.duration)).map(point =>
          el('button', { type: 'button', class: 'effort-card', onclick: () => onSelectEffort(point) },
            el('span', {}, label(point.duration)), el('b', {}, point.watts.toFixed(0), el('small', {}, ' W')))));
      }
    }
  }
  function update(part) {
    selected = part;
    drawCurve(part);
    drawZones();
  }
  host.append(powerSection, zoneSection);
  return { update, destroy: () => chart?.destroy() };
}
