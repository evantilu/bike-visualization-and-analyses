import { lastLE } from './util.js?v=2.0.7';

const WAHOO_REFERENCE_FTP = 230;
const WAHOO_REFERENCE_UPPER_WATTS = [127, 161, 209, 244, 318, 536];
export const wahooPowerLimits = ftp => WAHOO_REFERENCE_UPPER_WATTS.map(watts =>
  Math.round(watts * ftp / WAHOO_REFERENCE_FTP) / ftp);
export const HEART_LIMITS = [0.81, 0.90, 0.94, 1.00, 1.03, 1.07];

// Power and heart rate samples are held up to the next sample, within the recording gap limit.
function* measuredIntervals(samples, values, start, end) {
  if (!values) return;
  const { t, maxGap, timerIntervals } = samples;
  for (const [from, to] of timerIntervals ?? [[start, end]]) {
    const a = Math.max(start, from), b = Math.min(end, to);
    if (b <= a) continue;
    for (let i = Math.max(0, lastLE(t, a)); i + 1 < t.length && t[i] < b; i++) {
      const left = Math.max(a, t[i]), right = Math.min(b, t[i + 1]);
      if (right > left && Number.isFinite(values[i]) && t[i + 1] - t[i] <= maxGap) {
        yield [left, right, values[i]];
      }
    }
  }
}

export function elapsedInZones(samples, values, start, end, threshold, limits, upperInclusive) {
  const bins = Array(limits.length + 1).fill(0);
  for (const [a, b, value] of measuredIntervals(samples, values, start, end)) {
    const ratio = value / threshold;
    const i = limits.findIndex(limit => upperInclusive ? ratio <= limit : ratio < limit);
    bins[i < 0 ? limits.length : i] += b - a;
  }
  return bins;
}

export function observedWork(samples, start, end) {
  let work = 0, seen = false;
  for (const [a, b, power] of measuredIntervals(samples, samples.sensors.power, start, end)) {
    work += (b - a) * power;
    seen = true;
  }
  return seen ? work : undefined;
}

// The mean can change slope only when the start or end crosses a sample boundary.
// Scan both sets of boundaries with monotonic indices into the energy integral.
export function bestPowerCurve(samples, start, end, durations) {
  const runs = [];
  let run;
  for (const [a, b, power] of measuredIntervals(samples, samples.sensors.power, start, end)) {
    if (!run || run.time.at(-1) !== a) {
      run = { time: [a], joules: [0] };
      runs.push(run);
    }
    run.time.push(b);
    run.joules.push(run.joules.at(-1) + (b - a) * power);
  }
  return durations.map(duration => {
    let best;
    for (const { time, joules } of runs) {
      const first = time[0], last = time.at(-1);
      if (duration <= 0 || last - first < duration) continue;
      let endIndex = 0, startIndex = 0;
      const energyAt = (t, i) => i + 1 < time.length
        ? joules[i] + (joules[i + 1] - joules[i]) * (t - time[i]) / (time[i + 1] - time[i])
        : joules[i];
      for (let i = 0; i < time.length; i++) {
        const endAt = time[i] + duration;
        if (endAt <= last) {
          while (time[endIndex + 1] <= endAt) endIndex++;
          const avg = (energyAt(endAt, endIndex) - joules[i]) / duration;
          if (!best || avg > best.watts) best = { duration, watts: avg, start: time[i] };
        }
        const startAt = time[i] - duration;
        if (startAt >= first) {
          while (time[startIndex + 1] <= startAt) startIndex++;
          const avg = (joules[i] - energyAt(startAt, startIndex)) / duration;
          if (!best || avg > best.watts) best = { duration, watts: avg, start: startAt };
        }
      }
    }
    return best;
  });
}

export function sampleExtrema(times, values, start, end, includeEnd, active = null) {
  let min = Infinity, max = -Infinity;
  if (values) for (let i = Math.max(0, lastLE(times, start)); i < times.length; i++) {
    const t = times[i];
    if (t > end || (t === end && !includeEnd)) break;
    if (t < start || !Number.isFinite(values[i]) || (active && !active(t, t + 0.001) && !active(t - 0.001, t))) continue;
    min = Math.min(min, values[i]);
    max = Math.max(max, values[i]);
  }
  return { min, max };
}
