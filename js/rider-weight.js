import { el } from './theme.js?v=2.0.7';

const overrides = new WeakMap();
export const validRiderWeight = kg => Number.isFinite(kg) && kg > 0;

export function riderWeightControl(ride, onChange, label = '騎士體重（kg）') {
  const key = 'bva.riderWeight.' + JSON.stringify([ride.start, ride.format, ride.fileName]);
  let saved = overrides.get(ride);
  if (saved === undefined) {
    try { saved = Number(localStorage.getItem(key)); } catch { /* storage can be disabled */ }
  }
  const fitWeight = validRiderWeight(ride.riderWeight) ? ride.riderWeight : undefined;
  let kg = validRiderWeight(saved) ? saved : fitWeight;
  const hint = el('span', { class: 'note' });
  const input = el('input', { type: 'number', inputmode: 'decimal', min: 0, step: 'any',
    value: validRiderWeight(saved) ? saved : '', placeholder: fitWeight ?? '未填' });
  const updateHint = () => {
    hint.textContent = !kg ? '填入體重即可顯示 W/kg'
      : `以 ${kg} kg 計算（${input.value ? '手動設定' : 'FIT'}）`;
  };
  input.addEventListener('change', () => {
    const entered = input.valueAsNumber;
    if (input.validity.badInput || (input.value && !validRiderWeight(entered))) {
      input.value = validRiderWeight(saved) ? saved : '';
      return;
    }
    saved = validRiderWeight(entered) ? entered : null;
    overrides.set(ride, saved);
    try {
      if (saved) localStorage.setItem(key, String(saved));
      else localStorage.removeItem(key);
    } catch { /* storage can be disabled */ }
    kg = saved ?? fitWeight;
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
