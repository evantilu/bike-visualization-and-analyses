// Single-ride map, segment selector and synchronized raw-sample charts.
import { observedWork, sampleExtrema } from './training-metrics.js?v=2.0.13';
import { buildTrainingSections, loadTrainingThresholds } from './training-view.js?v=2.0.14';
import { mountMapInset } from './map-inset.js?v=2.0.7';
import { PanelChart } from './charts.js?v=2.0.7';
import { makeMap, canvasOverlay, laneScreen, drawLane, kmMarkers, dot, badge, fitTo } from './maps.js?v=2.0.7';
import { SENSORS, activeSeconds, sensorMeans, hasSensor, normalizedPower } from './samples.js?v=2.0.10';
import { interp, lastLE } from './util.js?v=2.0.7';
import { elevationGain, inWindows } from './ride.js?v=2.0.7';
import { el, fmtTime, tok, speedColor, SPEED_RAMP_STOPS } from './theme.js?v=2.0.7';
import { riderWeightControl, formatMeasuredPower } from './rider-weight.js?v=2.0.14';

const LAP_COLORS = ['#086b91', '#ad451c', '#7750a4', '#127153', '#a22f68', '#786017', '#3c59ae', '#495f63'];
const rounded = (v, unit, digits = 0) => Number.isFinite(v) ? `${v.toFixed(digits)} ${unit}` : '—';

export function buildRideExplorer(host, ride, terrain, { vlo, vhi, clsColor }) {
  const G = ride.grid, { samples } = ride;
  const offset = (ride.trackStart - ride.start) / 1000;
  const trackTime = ride.t.map(t => t + offset);
  const gridTime = G.t.map(t => t + offset);
  const whole = { name: '全程', a: 0, b: ride.session?.elapsed ?? Math.max(trackTime.at(-1), samples.t.at(-1)),
    distance: ride.session?.distance ?? ride.total, timer: ride.session?.timer ?? ride.moving, device: ride.session };
  const laps = ride.laps.map((lap, i) => ({
    name: `Lap ${i + 1}`, color: LAP_COLORS[i % LAP_COLORS.length], device: lap,
    a: (lap.start - ride.start) / 1000, b: (lap.end - ride.start) / 1000,
    distance: lap.distance, timer: lap.timer,
  }));
  const hills = terrain.map(s => ({
    name: `#${s.name} ${s.cls.label}`, mark: s.name, color: clsColor(s.cls),
    a: gridTime[s.i0], b: gridTime[s.i1], distance: s.d1 - s.d0, timer: s.t,
  }));
  const hasDeviceSpeed = samples.records.some(p => Number.isFinite(p.speed));
  const trackSpeed = hasDeviceSpeed ? ride.trackSpeed : ride.v;
  const sortedSpeeds = Array.from(trackSpeed).filter(Number.isFinite).sort((a, b) => a - b);
  const speedLo = sortedSpeeds[Math.floor(sortedSpeeds.length * 0.05)] ?? vlo;
  const speedHi = sortedSpeeds[Math.floor(sortedSpeeds.length * 0.95)] ?? vhi;
  let peak = Math.max(0, lastLE(ride.d, ride.vmaxD));
  if (hasDeviceSpeed) {
    peak = -1;
    trackSpeed.forEach((v, i) => {
      if (Number.isFinite(v) && (peak < 0 || v > trackSpeed[peak])) peak = i;
    });
  }
  const speed = Float64Array.from(samples.records, (p, i) =>
    hasDeviceSpeed ? p.speed : interp(samples.t[i], trackTime, ride.v));
  const altitude = Float64Array.from(samples.records, p => p.ele);
  const hasAltitude = altitude.some(Number.isFinite);
  // Use the device distance stream only if it provides a complete, monotonic axis.
  const hasDeviceDistance = samples.records.every((p, i, arr) =>
    Number.isFinite(p.distance) && (!i || p.distance >= arr[i - 1].distance));
  const distance = Float64Array.from(samples.records, (p, i) =>
    hasDeviceDistance ? p.distance : interp(samples.t[i], trackTime, ride.d));
  const gpsAt = (t) => {
    if (t < trackTime[0] || t > trackTime.at(-1)) return null;
    const i = lastLE(trackTime, t), j = i + 1;
    if (t === trackTime[i] || j >= ride.n) return [ride.lat[i], ride.lon[i]];
    if (ride.paused[j] || trackTime[j] - trackTime[i] > samples.maxGap) return null;
    const f = (t - trackTime[i]) / (trackTime[j] - trackTime[i]);
    return [ride.lat[i] + f * (ride.lat[j] - ride.lat[i]), ride.lon[i] + f * (ride.lon[j] - ride.lon[i])];
  };
  const intervals = samples.timerIntervals;
  const active = intervals ? (a, b) => activeSeconds(intervals, a, b) : null;
  const sensorKeys = Object.keys(SENSORS).filter(key => key !== 'temp' && hasSensor(ride, key));
  const showNP = sensorKeys.includes('power') || [whole, ...laps].some(part =>
    Number.isFinite(part.device?.normalizedPower));
  const weight = showNP ? riderWeightControl(ride, () => {
    drawMetrics();
    drawTable();
    if (cursor != null) showSample(+range.value);
    chart?.draw();
  }) : null;
  const watts = value => formatMeasuredPower(value, weight?.kg);
  const segmentMetrics = new WeakMap();
  const thresholds = loadTrainingThresholds();
  const readSegment = (part) => {
    if (segmentMetrics.has(part)) return segmentMetrics.get(part);
    const measured = sensorMeans(samples, part.a, part.b, active);
    const routeStart = interp(part.a, trackTime, ride.d);
    const routeEnd = interp(part.b, trackTime, ride.d);
    const length = part.distance ?? routeEnd - routeStart;
    const timer = part.timer ?? (active ? active(part.a, part.b)
      : interp(part.b, trackTime, ride.mt) - interp(part.a, trackTime, ride.mt));
    const avgSpeed = part.device?.speed ?? (timer > 0 ? length / timer * 3.6 : undefined);
    let grade, descent = part.device?.descent, ascent = part.device?.ascent;
    if (hasAltitude && routeEnd > routeStart) {
      const from = interp(routeStart, G.d, G.eleC), to = interp(routeEnd, G.d, G.eleC);
      grade = (to - from) / (routeEnd - routeStart) * 100;
      if (ascent == null || descent == null) {
        const middle = G.eleC.subarray(lastLE(G.d, routeStart) + 1, lastLE(G.d, routeEnd) + 1);
        const profile = new Float64Array(middle.length + 2);
        profile[0] = from;
        profile.set(middle, 1);
        profile[profile.length - 1] = to;
        ascent ??= part === whole ? ride.gain : elevationGain(profile, 0.5);
        descent ??= elevationGain(profile.map(value => -value), 0.5);
      }
    }
    const np = showNP ? part.device?.normalizedPower ?? normalizedPower(samples, part.a, part.b) : undefined;
    const averagePower = part.device?.power ?? measured.power;
    const values = [
      rounded(length / 1000, 'km', 2), fmtTime(timer), fmtTime(part.b - part.a),
      rounded(avgSpeed, 'km/h', 1), Number.isFinite(grade) ? `${grade > 0 ? '+' : ''}${grade.toFixed(1)}%` : '—',
      rounded(ascent, 'm'),
      ...(sensorKeys.includes('power') ? [averagePower] : []),
      ...(showNP ? [np] : []),
      ...sensorKeys.filter(key => key !== 'power').map(key => rounded(part.device?.[key] ?? measured[key], SENSORS[key].unit)),
    ];
    const metrics = { values, timer, np, averagePower, descent, averageTemperature: measured.temp, shortNP: Number.isFinite(np) && timer < 600 };
    segmentMetrics.set(part, metrics);
    return metrics;
  };
  const sec = el('section', { class: 'rsec ride-explorer' }, el('h2', {}, '路線與騎乘曲線'));
  const modeBar = el('div', { class: 'ride-controls', role: 'group', 'aria-label': '分段方式' });
  const lapBar = el('div', { class: 'ride-controls', role: 'group', 'aria-label': '查看分段' });
  const mapEl = el('div', { class: 'map' });
  const detailToggle = el('input', { type: 'checkbox' });
  detailToggle.checked = window.matchMedia('(min-width: 900px)').matches;
  const detailMapEl = el('div', { class: 'map ride-detail-map', role: 'img', tabindex: '0', 'aria-label': '局部放大地圖，滾輪或加減鍵縮放' });
  const detailStatus = el('span', { class: 'ride-detail-status' });
  const detailHandle = el('button', { type: 'button', class: 'ride-detail-handle',
    title: '拖曳或使用方向鍵移動局部地圖', 'aria-label': '移動局部地圖，可用方向鍵' }, '局部放大');
  const detailAuto = el('button', { type: 'button', class: 'ride-detail-auto', title: '恢復自動位置',
    'aria-label': '恢復局部地圖自動位置', disabled: true }, '自動');
  const detailResize = el('button', { type: 'button', class: 'ride-detail-resize',
    title: '拖曳或使用方向鍵調整大小', 'aria-label': '調整局部地圖大小，可用方向鍵' });
  const detailPane = el('div', { class: 'ride-detail-pane' },
    el('div', { class: 'ride-detail-label' }, detailHandle, detailStatus, detailAuto), detailMapEl, detailResize);
  detailPane.hidden = !detailToggle.checked;
  const mapGroup = el('div', { class: 'ride-map-group' }, mapEl, detailPane);
  const legend = el('div', { class: 'legend' });
  const axisBar = el('div', { class: 'ride-controls', role: 'group', 'aria-label': '圖表橫軸' });
  const metricBar = el('div', { class: 'ride-metrics', 'aria-live': 'polite' });
  const chartEl = el('div', { class: 'chart ride-plot' });
  const hasTemperature = !!samples.sensors.temp;
  const temperature = el('input', { type: 'checkbox' });
  temperature.checked = hasTemperature && window.matchMedia('(min-width: 900px) and (min-height: 840px)').matches;
  const range = el('input', { type: 'range', step: '1', 'aria-label': '查看曲線與地圖位置' });
  const reading = el('div', { class: 'ride-reading', 'aria-label': '游標讀值' });
  const channels = [
    ['時間', i => fmtTime(samples.t[i])],
    ['距離', i => rounded(distance[i] / 1000, 'km', 2)],
    ['速度', i => rounded(speed[i], 'km/h', 1)],
    ...sensorKeys.filter(key => samples.sensors[key]).map(key =>
      [SENSORS[key].name, i => key === 'power' ? watts(samples.sensors.power[i])
        : rounded(samples.sensors[key][i], SENSORS[key].unit)]),
    ...(hasAltitude ? [['海拔', i => rounded(altitude[i], 'm')]] : []),
    ...(hasTemperature ? [['溫度', i => rounded(samples.sensors.temp[i], '°C')]] : []),
  ];
  const values = channels.map(([label]) => {
    const value = el('strong', {}, '—');
    reading.append(el('div', {}, el('span', {}, label), value));
    return value;
  });
  const table = el('div', { class: 'tablewrap lap-table', tabindex: '0', role: 'region', 'aria-label': '詳細分段數據，可水平捲動' });
  const customToggle = el('button', { type: 'button', class: 'btn', 'aria-expanded': 'false' }, '框選區間');
  const customStart = el('input', { type: 'number', min: 0, step: 'any', inputmode: 'decimal' });
  const customEnd = el('input', { type: 'number', min: 0, step: 'any', inputmode: 'decimal' });
  const customStatus = el('span', { class: 'note', role: 'status' });
  const customControls = el('div', { class: 'custom-range-controls noprint', hidden: true },
    el('label', {}, '起點（秒）', customStart), el('label', {}, '終點（秒）', customEnd),
    el('button', { type: 'button', class: 'btn', onclick: () => selectCustom(customStart.valueAsNumber, customEnd.valueAsNumber) }, '套用區間'),
    customStatus);
  sec.append(
    el('div', { class: 'ride-toolbar noprint' }, modeBar, axisBar,
      hasTemperature ? el('label', { class: 'chk ride-temperature' }, temperature, '溫度曲線') : null,
      el('label', { class: 'chk' }, detailToggle, '局部地圖'), customToggle),
    lapBar, weight?.element, metricBar, customControls,
    el('div', { class: 'ride-stage' },
      el('div', { class: 'ride-map-pane' }, mapGroup,
        el('div', { class: 'ride-map-meta' }, legend,
          el('button', { class: 'btn noprint', onclick: fitSelected }, '重設地圖'))),
      el('div', { class: 'ride-chart-pane' }, chartEl,
        el('div', { class: 'ride-scrubber noprint' }, range), reading)),
    el('h3', { class: 'lap-table-title' }, '詳細分段數據'), table);
  host.append(sec);

  const map = makeMap(mapEl);
  let mode = laps.length ? 'lap' : 'terrain';
  let axis = mode === 'lap' ? 'time' : 'distance';
  let selected = whole, cursor = null, chart, custom, drag;
  let selectionMode = false;
  const parts = () => mode === 'lap' ? laps : hills;
  const labels = ['距離', '計時', '經過', '平均時速', '平均坡度', '累計爬升',
    ...(sensorKeys.includes('power') ? ['平均功率'] : []), ...(showNP ? ['NP'] : []),
    ...sensorKeys.filter(key => key !== 'power').map(key => `平均${SENSORS[key].name}`)];
  const formatMetric = (value, label) => label === '平均功率' || label === 'NP' ? watts(value) : value;
  const selector = (label, pressed, callback, color) => el('button', {
    class: 'btn', 'aria-pressed': String(pressed), onclick: callback,
    style: color ? `--segment-color:${color}` : undefined,
  }, label);

  const pointSlices = (a, b) => {
    let from = Math.max(0, lastLE(trackTime, a));
    if (trackTime[from] < a) from++;
    const to = lastLE(trackTime, b) + 1;
    const slices = [];
    for (let i = from + 1; i < to; i++) {
      if (ride.paused[i] || ride.dt[i] > samples.maxGap) {
        if (i > from) slices.push([from, i]);
        from = i;
      }
    }
    if (to > from) slices.push([from, to]);
    return slices;
  };
  let tracks = [], visible = [];
  let detailMap, detailOverlay, detailFrame = null, detailFocus = null, previousDetailPoint = null;
  let detailZoom = 17, wheelDelta = 0, lastWheel = 0;
  const inset = mountMapInset({
    map, overview: mapEl, pane: detailPane, handle: detailHandle, resizeHandle: detailResize, autoButton: detailAuto,
    paths: () => tracks.map(track => Array.from(track.lat, (lat, i) => map.latLngToContainerPoint([lat, track.lon[i]]))),
  });
  function updateTracks() {
    visible = pointSlices(selected.a, selected.b);
    const layers = mode === 'lap' && selected === whole ? laps : [selected];
    tracks = layers.flatMap(part => pointSlices(part.a, part.b).map(([a, b]) => ({
      a, lat: ride.lat.subarray(a, b), lon: ride.lon.subarray(a, b), color: mode === 'lap' ? part.color : null,
    })));
  }
  function trackColor(track, i) {
    const v = trackSpeed[i];
    const missing = !Number.isFinite(v) || (!hasDeviceSpeed && inWindows(ride.d[i], ride.glitches));
    return track.color ?? (missing ? tok('neutral') : speedColor(v, speedLo, speedHi));
  }

  const overlay = canvasOverlay(map, (ctx) => {
    for (const track of tracks) {
      const lane = laneScreen(map, track.lat, track.lon, 4);
      drawLane(ctx, lane, {
        width: 5,
        colorAt: i => trackColor(track, track.a + i),
      });
      if (mode === 'terrain') kmMarkers(ctx, lane, i => ride.d[track.a + i], ride.total);
    }
    const project = (p) => map.latLngToContainerPoint(p);
    for (const part of selected === whole ? parts() : [selected]) {
      const p = gpsAt((part.a + part.b) / 2);
      if (!p) continue;
      const { x, y } = project(p);
      badge(ctx, x + 13, y - 12, part.mark ?? part.name, part.color);
    }
    if (selected === whole) {
      const p = project([ride.lat[0], ride.lon[0]]);
      dot(ctx, p.x, p.y, '#3fae49', 6);
      for (const stop of ride.stops) {
        const s = project([ride.lat[stop.i0], ride.lon[stop.i0]]);
        ctx.fillStyle = tok('red'); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
        ctx.fillRect(s.x - 5, s.y - 5, 10, 10); ctx.strokeRect(s.x - 5, s.y - 5, 10, 10);
      }
      if (mode === 'terrain' && peak >= 0) {
        const max = project([ride.lat[peak], ride.lon[peak]]);
        ctx.fillStyle = tok('ink'); ctx.beginPath(); ctx.moveTo(max.x, max.y - 9);
        ctx.lineTo(max.x + 8, max.y + 6); ctx.lineTo(max.x - 8, max.y + 6); ctx.closePath(); ctx.fill();
      }
    }
    const p = cursor == null ? null : gpsAt(cursor);
    if (p) { const { x, y } = project(p); dot(ctx, x, y, tok('ink'), 6); }
  });

  function drawDetail(ctx) {
    if (!detailFocus) return;
    const { point, index } = detailFocus;
    const screenFactor = Math.max(1, detailMapEl.clientWidth / 226, detailMapEl.clientHeight / 176);
    const radius = 340 * screenFactor * 2 ** (17 - detailMap.getZoom());
    const from = Math.max(0, lastLE(ride.d, ride.d[index] - radius));
    const to = lastLE(ride.d, ride.d[index] + radius) + 1;
    for (const track of tracks) {
      const a = Math.max(track.a, from), b = Math.min(track.a + track.lat.length, to);
      if (b - a < 2) continue;
      const lane = laneScreen(detailMap, ride.lat.subarray(a, b), ride.lon.subarray(a, b), 3);
      drawLane(ctx, lane, { width: 4, colorAt: i => trackColor(track, a + i) });
    }
    const { x, y } = detailMap.latLngToContainerPoint(point);
    dot(ctx, x, y, tok('ink'), 5);
  }

  function updateDetail() {
    if (!detailToggle.checked || detailFrame != null) return;
    detailFrame = requestAnimationFrame(() => {
      detailFrame = null;
      const first = visible[0]?.[0];
      const point = cursor == null
        ? (first == null ? null : [ride.lat[first], ride.lon[first]])
        : gpsAt(cursor);
      const status = point ? '' : '無 GPS';
      if (detailStatus.textContent !== status) detailStatus.textContent = status;
      if (!point) {
        detailFocus = null;
        detailOverlay?.redraw();
        return;
      }
      detailFocus = { point, index: cursor == null ? first : lastLE(trackTime, cursor) };
      if (!detailMap) {
        detailMap = makeMap(detailMapEl, { interactive: false });
        detailMap.setView(point, detailZoom, { animate: false });
        detailOverlay = canvasOverlay(detailMap, drawDetail);
      } else if (detailMap.getZoom() !== detailZoom || point.some((coordinate, i) => coordinate !== previousDetailPoint[i])) {
        detailMap.setView(point, detailZoom, { animate: false });
      }
      previousDetailPoint = point;
      detailOverlay.redraw();
    });
  }

  function showSample(i) {
    cursor = i == null ? null : samples.t[i];
    const readings = channels.map(([label, get]) => i == null ? '—' : get(i));
    values.forEach((value, j) => { value.textContent = readings[j]; });
    if (i != null) {
      range.value = i;
      range.setAttribute('aria-valuetext', channels.map(([label], j) => `${label} ${readings[j]}`).join('，'));
    }
    overlay.redraw();
    updateDetail();
  }

  function drawChart(sample = null) {
    chart?.destroy();
    showSample(null);
    const a = Math.max(0, lastLE(samples.t, selected.a - 0.0001) + 1);
    // The FIT timestamp at a lap boundary belongs to the next lap.
    const end = selected === whole || selected === custom || selected === laps.at(-1) ? selected.b : selected.b - 0.0001;
    const b = lastLE(samples.t, end) + 1;
    range.min = a; range.max = Math.max(a, b - 1); range.value = a; range.disabled = b - a < 2;
    range.removeAttribute('aria-valuetext');
    if (b <= a) {
      chart = null;
      chartEl.textContent = '這段沒有可用的取樣資料。';
      return;
    }
    chartEl.textContent = '';
    const isTime = axis === 'time';
    const xStart = isTime ? selected.a : distance[a] / 1000;
    const x = isTime ? samples.t.slice(a, b).map(v => v - xStart) : distance.slice(a, b).map(v => v / 1000 - xStart);
    const xMax = Math.max(isTime ? selected.b - xStart : x.at(-1), 0.001);
    const breaks = samples.t.slice(a, b).map((t, i) => {
      if (!i) return 0;
      const previous = samples.t[a + i - 1];
      return t - previous > samples.maxGap || (active && active(previous, t) < t - previous - 0.001);
    });
    const series = [
      ['power', samples.sensors.power, '功率', 'W', 'up'],
      ['hr', samples.sensors.hr, '心率', 'bpm', 'red'],
      ['speed', speed, '速度', 'km/h', 'blue'],
      ['cad', samples.sensors.cad, '踏頻', 'rpm', 'down'],
      ['altitude', altitude, '海拔', 'm', 'muted'],
      ['temp', temperature.checked ? samples.sensors.temp : null, '溫度', '°C', 'fair'],
    ];
    const panels = series.flatMap(([key, data, name, unit, color]) => {
      const y = data?.subarray(a, b);
      return y?.some(Number.isFinite) ? [{
        h: key === 'power' || key === 'speed' ? 130 : 100, label: `${name} ${unit}`,
        yMin: ['power', 'speed', 'cad'].includes(key) ? 0 : undefined,
        series: [{ y, name, color: tok(color), area: key === 'altitude',
          fmt: key === 'power' ? watts : v => rounded(v, unit, key === 'speed' ? 1 : 0) }],
      }] : [];
    });
    const xAt = (t) => isTime ? t - xStart : interp(t, samples.t, distance) / 1000 - xStart;
    const boundaries = selected === whole ? parts() : [];
    chart = new PanelChart(chartEl, {
      x, xMax, panels, breaks, fitHeight: true, fixedReading: true, cursorLabels: true,
      breakGap: Math.max(isTime ? samples.maxGap : 0.05, xMax / 40),
      xFormat: v => isTime ? fmtTime(v + xStart) : rounded(v + xStart, 'km', 2),
      xTick: isTime ? fmtTime : v => rounded(v + xStart, 'km', 2),
      vlines: boundaries.slice(1).map(p => xAt(p.a)).filter(v => v > 0 && v < xMax),
      tops: boundaries.map(p => ({ x: xAt((p.a + p.b) / 2), text: p.mark ?? p.name })),
      onHover: (_, i) => showSample(i == null ? null : a + i),
    });
    if (sample != null && sample >= a && sample < b) {
      chart.cursor = sample - a;
      showSample(sample);
    }
    chart.draw();
  }

  const detailCache = new WeakMap();
  const extraLabels = ['最高時速', '最大功率', '最高心率', '最低心率', '最高踏頻', '平均溫度', '最高溫度',
    '累計下降', '卡路里', '機械功', 'VI', 'IF', 'TSS'];
  function readDetails(part) {
    if (detailCache.has(part)) return detailCache.get(part);
    const includeEnd = part === whole || part === custom || part === laps.at(-1);
    const extrema = data => sampleExtrema(samples.t, data, part.a, part.b, includeEnd, active);
    const device = part.device ?? {};
    const powerPeak = device.maxPower ?? extrema(samples.sensors.power).max;
    const hr = extrema(samples.sensors.hr);
    const temperature = extrema(samples.sensors.temp);
    const work = device.work ?? observedWork(samples, part.a, part.b);
    const details = {
      values: [
        rounded(device.maxSpeed ?? extrema(speed).max, 'km/h', 1),
        powerPeak,
        rounded(device.maxHR ?? hr.max, 'bpm'),
        rounded(device.minHR ?? hr.min, 'bpm'),
        rounded(device.maxCad ?? extrema(samples.sensors.cad).max, 'rpm'),
        rounded(device.avgTemp ?? readSegment(part).averageTemperature, '°C', 1),
        rounded(device.maxTemp ?? temperature.max, '°C'),
        rounded(readSegment(part).descent, 'm'), rounded(device.calories, 'kcal'), rounded(work / 1000, 'kJ', 1),
      ],
    };
    detailCache.set(part, details);
    return details;
  }

  function drawTable() {
    const partsToShow = [whole, ...(laps.length ? laps : hills), ...(custom ? [custom] : [])];
    const body = partsToShow.map(part => {
      const { values, shortNP, timer, np, averagePower } = readSegment(part);
      const { values: details } = readDetails(part);
      const vi = averagePower > 0 ? np / averagePower : NaN;
      const ifValue = part.device?.intensity ?? (thresholds.ftp > 0 ? np / thresholds.ftp : NaN);
      const tss = part.device?.tss ?? (timer > 0 ? timer / 36 * ifValue ** 2 : NaN);
      const decimal = (value, digits) => Number.isFinite(value) ? value.toFixed(digits) : '—';
      const choose = () => {
        if (laps.includes(part)) mode = 'lap';
        else if (hills.includes(part)) mode = 'terrain';
        select(part, true);
      };
      return el('tr', { class: part === selected ? 'sel' : '' },
        el('th', { scope: 'row' }, selector(part.name, part === selected, choose, part.color)),
        ...values.map((value, i) => el('td', { class: 'n' },
          formatMetric(value, labels[i]), labels[i] === 'NP' && shortNP ? '（短段）' : null)),
        ...details.map((value, i) => el('td', { class: 'n' }, i === 1 ? watts(value) : value)),
        ...[decimal(vi, 2), decimal(ifValue, 2), decimal(tss, 1)].map(value => el('td', { class: 'n' }, value)));
    });
    table.replaceChildren(el('table', { class: 'segtable' },
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, '分段'), ...[...labels, ...extraLabels].map(label =>
        el('th', { class: 'n', scope: 'col' }, label)))),
      el('tbody', {}, ...body)));
  }

  function drawSelectors() {
    modeBar.replaceChildren(...(laps.length ? [selector('碼錶 Lap', mode === 'lap', () => changeMode('lap'))] : []),
      selector('地形分段', mode === 'terrain', () => changeMode('terrain')));
    const scrollLeft = lapBar.scrollLeft;
    lapBar.replaceChildren(...[whole, ...parts(), ...(custom ? [custom] : [])].map(part =>
      selector(part.name, selected === part, () => select(part), part.color)));
    lapBar.scrollLeft = scrollLeft;
    axisBar.replaceChildren(selector('時間軸', axis === 'time', () => changeAxis('time')),
      selector('距離軸', axis === 'distance', () => changeAxis('distance')));
  }
  function changeMode(next) { if (next !== mode) { mode = next; select(whole); } }
  function changeAxis(next) {
    if (next === axis) return;
    axis = next;
    [...axisBar.children].forEach((button, i) => button.setAttribute('aria-pressed', String(i === (axis === 'time' ? 0 : 1))));
    drawChart(cursor == null ? null : +range.value);
  }

  function drawMetrics() {
    const { values, shortNP } = readSegment(selected);
    const timeLabel = Number.isFinite(selected.device?.timer) ? '碼錶計時'
      : selected === whole || mode === 'terrain' || !active ? '移動時間' : '計時';
    metricBar.replaceChildren(el('strong', {}, selected.name),
      ...values.map((v, i) => {
        const label = labels[i];
        if (label === 'NP') return el('span', { title: '標準化功率（Normalized Power）' },
          shortNP ? 'NP（短段） ' : 'NP ', el('b', {}, watts(v)));
        return el('span', { title: label === '平均坡度' ? '起終點淨高差 ÷ 路線距離' : undefined },
          `${i === 1 ? timeLabel : label} `, el('b', {}, formatMetric(v, label)));
      }));
  }

  function select(part, scroll = false) {
    selected = part ?? whole;
    updateTracks();
    drawSelectors();
    drawMetrics();
    customStart.value = selected.a;
    customEnd.value = selected.b;
    legend.replaceChildren(
      ...(mode === 'terrain' ? [el('span', {}, rounded(speedLo, 'km/h')),
        el('i', { class: 'ride-speed-ramp', style: `background:linear-gradient(90deg,${SPEED_RAMP_STOPS.join(',')})` }),
        el('span', {}, rounded(speedHi, 'km/h')),
        el('span', {}, hasDeviceSpeed ? '▲ 有定位的最高速　灰色＝缺速度' : '▲ 最高速　灰色＝GPS 飄移')] : []),
      el('span', {}, '● 起點　■ 停車'),
      !visible.length ? el('span', {}, '這段沒有 GPS 定位') : null);
    fitSelected();
    inset.refresh();
    drawChart();
    drawTable();
    training.update(selected);
    if (scroll) sec.scrollIntoView({ block: 'start' });
  }

  function fitSelected() {
    if (visible.length) {
      const from = visible[0][0], to = visible.at(-1)[1];
      fitTo(map, ride.lat.subarray(from, to), ride.lon.subarray(from, to));
    } else {
      fitTo(map, ride.lat, ride.lon);
    }
  }

  const mapObserver = new ResizeObserver(entries => {
    if (entries.some(entry => entry.target === mapEl)) fitSelected();
    if (entries.some(entry => entry.target === detailMapEl) && detailToggle.checked) {
      detailMap?.invalidateSize({ pan: false });
      inset.refresh();
      updateDetail();
    }
  });
  mapObserver.observe(mapEl);
  mapObserver.observe(detailMapEl);
  detailToggle.addEventListener('change', () => {
    detailPane.hidden = !detailToggle.checked;
    if (detailToggle.checked) {
      detailMap?.invalidateSize({ pan: false });
      inset.refresh();
      updateDetail();
    } else if (detailFrame != null) {
      cancelAnimationFrame(detailFrame);
      detailFrame = null;
    }
  });
  function changeDetailZoom(delta) {
    const zoom = Math.max(13, Math.min(19, detailZoom + delta));
    if (zoom === detailZoom) return;
    detailZoom = zoom;
    updateDetail();
  }
  detailPane.addEventListener('wheel', e => {
    if (e.ctrlKey || e.metaKey || !e.deltaY) return;
    e.preventDefault();
    e.stopPropagation();
    const pixels = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 160 : 1);
    if (e.timeStamp - lastWheel > 180 || wheelDelta * pixels < 0) wheelDelta = 0;
    lastWheel = e.timeStamp;
    wheelDelta += pixels;
    const steps = Math.trunc(wheelDelta / 40);
    if (!steps) return;
    wheelDelta %= 40;
    changeDetailZoom(-Math.sign(steps) * Math.min(Math.abs(steps), 3) / 2);
  }, { passive: false });
  detailMapEl.addEventListener('keydown', e => {
    if (!['+', '=', '-'].includes(e.key) || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    changeDetailZoom(e.key === '-' ? -0.5 : 0.5);
  });
  temperature.addEventListener('change', () => drawChart(cursor == null ? null : +range.value));

  range.addEventListener('input', () => {
    const i = +range.value;
    if (!chart) return;
    chart.cursor = i - Number(range.min);
    chart.draw();
    showSample(i);
  });
  function setSelectionMode(enabled) {
    selectionMode = enabled;
    customToggle.setAttribute('aria-expanded', String(enabled));
    customControls.hidden = !enabled;
    chartEl.classList.toggle('range-selecting', enabled);
    customStatus.textContent = enabled ? '拖曳曲線選取範圍，或輸入起訖時間。' : '';
  }

  function selectCustom(a, b, scroll = false) {
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b > whole.b || b <= a) {
      setSelectionMode(true);
      customStatus.textContent = `請在 0–${fmtTime(whole.b)} 內輸入有效的起訖秒數。`;
      return;
    }
    const selectedDistance = hasDeviceDistance
      ? interp(b, samples.t, distance) - interp(a, samples.t, distance) : undefined;
    custom = { name: '自訂區間', a, b, distance: selectedDistance };
    setSelectionMode(false);
    select(custom, scroll);
  }

  customToggle.addEventListener('click', () => setSelectionMode(!selectionMode));
  function chartPosition(event) {
    const bounds = chart.cv.getBoundingClientRect();
    const plot = Math.max(1, chart.w - chart.padL - chart.padR);
    return Math.min(chart.o.xMax, Math.max(0, (event.clientX - bounds.left - chart.padL) / plot * chart.o.xMax));
  }
  function timeAtChartPosition(x, earlier) {
    const points = chart.o.x;
    const lower = Math.max(0, lastLE(points, x)), next = Math.min(lower + 1, points.length - 1);
    const nearest = Math.abs(points[lower] - x) < Math.abs(points[next] - x) ? lower : next;
    if (x <= points[0] && earlier) return selected.a;
    if (x >= points.at(-1) && !earlier) return selected.b;
    return samples.t[+range.min + nearest];
  }
  chartEl.addEventListener('pointerdown', event => {
    if (!selectionMode || !chart || range.disabled || event.target !== chart.cv || event.button !== 0) return;
    if (drag) return;
    event.preventDefault();
    drag = { pointer: event.pointerId, x: chartPosition(event) };
    chartEl.setPointerCapture(event.pointerId);
  });
  chartEl.addEventListener('pointermove', event => {
    if (drag?.pointer !== event.pointerId || !chart) return;
    chart.o.shades = [[Math.min(drag.x, chartPosition(event)), Math.max(drag.x, chartPosition(event))]];
    chart.draw();
  });
  function finishDrag(event) {
    if (drag?.pointer !== event.pointerId || !chart) return;
    const startX = drag.x, endX = chartPosition(event);
    drag = null;
    chart.o.shades = [];
    if (event.type === 'pointerup' && Math.abs(chart.xpx(startX) - chart.xpx(endX)) >= 3) {
      selectCustom(timeAtChartPosition(Math.min(startX, endX), true), timeAtChartPosition(Math.max(startX, endX), false));
    } else {
      chart.draw();
    }
  }
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) chartEl.addEventListener(event, finishDrag);
  const training = buildTrainingSections(host, ride, thresholds, drawTable,
    effort => selectCustom(effort.start, Math.min(whole.b, effort.start + effort.duration), true));
  select(whole);
  return {
    selectTerrain: (i) => { mode = 'terrain'; select(hills[i], true); },
    destroy: () => {
      mapObserver.disconnect();
      training.destroy();
      inset.destroy();
      if (detailFrame != null) cancelAnimationFrame(detailFrame);
      chart?.destroy();
      detailMap?.remove();
      map.remove();
    },
  };
}
