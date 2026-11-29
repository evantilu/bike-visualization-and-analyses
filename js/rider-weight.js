import { el } from './theme.js?v=2.0.7';

const overrides = new WeakMap();
const DEFAULT_RIDER_WEIGHT = 68.5;
export const validRiderWeight = kg => Number.isFinite(kg) && kg > 0;

export function riderWeightControl(ride, onChange, label = '騎士體重（kg）') {
  const key = 'bva.riderWeight.' + JSON.stringify([ride.start, ride.format, ride.fileName]);
  let saved = overrides.get(ride);
  if (saved === undefined) {
    try { saved = Number(localStorage.getItem(key)); } catch { /* storage can be disabled */ }
  }
  const hasFitWeight = validRiderWeight(ride.riderWeight);
  const baseWeight = hasFitWeight ? ride.riderWeight : DEFAULT_RIDER_WEIGHT;
  let kg = validRiderWeight(saved) ? saved : baseWeight;
  const hint = el('span', { class: 'note' });
  const input = el('input', { type: 'number', inputmode: 'decimal', min: 0, step: 'any',
    value: kg });
  const updateHint = () => {
    const source = validRiderWeight(saved) ? '手動設定' : hasFitWeight ? 'FIT' : '預設';
    hint.textContent = `以 ${kg} kg 計算（${source}）`;
  };
  input.addEventListener('change', () => {
    const entered = input.valueAsNumber;
    if (input.validity.badInput || (input.value && !validRiderWeight(entered))) {
      input.value = kg;
      return;
    }
    saved = validRiderWeight(entered) ? entered : null;
    overrides.set(ride, saved);
    try {
      if (saved) localStorage.setItem(key, String(saved));
      else localStorage.removeItem(key);
    } catch { /* storage can be disabled */ }
    kg = saved ?? baseWeight;
    input.value = kg;
    updateHint();
    onChange();
  });
  updateHint();
  return {
    element: el('div', { class: 'rider-weight' }, el('label', {}, label, input), hint),
    get kg() { return kg; },
  };
}

export function formatMeasuredPower(watts, kg) {
  if (!Number.isFinite(watts)) return '—';
  const absolute = `${watts.toFixed(0)} W`;
  return validRiderWeight(kg) ? `${absolute} · ${(watts / kg).toFixed(2)} W/kg` : absolute;
}
