const cpf = /^[0-9]{11}$/;
const cnpj = /^[0-9A-Z]{12}[0-9]{2}$/;
const cpfFormatted = /^[0-9]{3}\.[0-9]{3}\.[0-9]{3}-[0-9]{2}$/;
const cnpjFormatted = /^[0-9A-Z]{2}\.[0-9A-Z]{3}\.[0-9A-Z]{3}\/[0-9A-Z]{4}-[0-9]{2}$/;
const cnpjWeights = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

function checkDigit(value: string, weights: number[]) {
  const remainder = weights.reduce((sum, weight, index) => sum + (value.charCodeAt(index) - 48) * weight, 0) % 11;
  return remainder < 2 ? 0 : 11 - remainder;
}

export function parseCustomerTaxId(input: unknown) {
  if (typeof input !== 'string' || input.length > 24 || !/^[0-9a-z./\s-]+$/i.test(input)) return;
  let value = input.trim().toUpperCase();
  if (cpfFormatted.test(value) || cnpjFormatted.test(value)) value = value.replace(/[./-]/g, '');
  if (/^([0-9])\1+$/.test(value)) return;
  if (cpf.test(value)) {
    const weights = [11, 10, 9, 8, 7, 6, 5, 4, 3, 2];
    if (checkDigit(value, weights.slice(1)) === Number(value[9]) && checkDigit(value, weights) === Number(value[10])) return value;
  }
  if (cnpj.test(value) && checkDigit(value, cnpjWeights.slice(1)) === Number(value[12]) &&
    checkDigit(value, cnpjWeights) === Number(value[13])) return value;
}

export function taxIdLabel(value: string) {
  return value.length === 11 ? 'CPF' : 'CNPJ';
}
