import { message } from './dashboard-language.ts';

export function TaxFields() {
  return <>
    <label>{message('Tax mode')}<select name="tax_mode">
      <option value="">{message('No tax')}</option>
      <option value="inclusive">{message('Tax included')}</option>
      <option value="exclusive">{message('Tax added')}</option>
    </select></label>
    <label>{message('Tax rate in basis points')}<input name="tax_bps" type="number" min="1" max="10000" step="1" /></label>
  </>;
}

export function taxFields(form) {
  const mode = form.get('tax_mode');
  return mode ? { tax_rate: { mode, basis_points: Number(form.get('tax_bps')) } } : {};
}
