import qrcode from 'qrcode-generator';

const day = 86_400_000;
const reset = Date.UTC(2025, 1, 22);
const pad = (value: string | number, length: number) => String(value).padStart(length, '0');

export function boletoMod10(value: string) {
  let sum = 0;
  for (let i = value.length - 1, weight = 2; i >= 0; i--, weight = 3 - weight) {
    const product = Number(value[i]) * weight;
    sum += product > 9 ? product - 9 : product;
  }
  return (10 - sum % 10) % 10;
}

export function boletoMod11(value: string) {
  let sum = 0;
  for (let i = value.length - 1, weight = 2; i >= 0; i--, weight = weight === 9 ? 2 : weight + 1) {
    sum += Number(value[i]) * weight;
  }
  const digit = 11 - sum % 11;
  return digit > 9 || digit === 0 ? 1 : digit;
}

export function boletoDetails(id: string, cents: number, expires: Date) {
  const due = new Date(expires.getTime() - day);
  const dueDate = due.toISOString().slice(0, 10);
  const days = Math.floor((Date.parse(dueDate) - reset) / day);
  const factor = days < 0 ? 1000 + days : 1000 + days % 9000;
  const bank = '0009';
  const data = pad(factor, 4) + pad(cents, 10);
  const free = pad(BigInt('0x' + id.replaceAll('-', '')).toString().slice(-25), 25);
  const digit = boletoMod11(bank + data + free);
  const barcode = bank + digit + data + free;
  const blocks = [bank + free.slice(0, 5), free.slice(5, 15), free.slice(15)];
  const line = blocks.map((block) => block.slice(0, 5) + '.' + block.slice(5) + boletoMod10(block)).join(' ');
  return { due_date: dueDate, expires_at: expires, barcode, digitable_line: `${line} ${digit} ${data}` };
}

export function crc16Ccitt(value: string) {
  let crc = 0xffff;
  for (const byte of new TextEncoder().encode(value)) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function pixCode(id: string, cents: number) {
  const tlv = (tag: string, data: string) => tag + pad(data.length, 2) + data;
  const payload = tlv('00', '01') + tlv('01', '11')
    + tlv('26', tlv('00', 'br.gov.bcb.pix') + tlv('01', 'sandbox@example.test'))
    + tlv('52', '0000') + tlv('53', '986') + tlv('54', (cents / 100).toFixed(2))
    + tlv('58', 'BR') + tlv('59', 'ORQUESTRADOR SANDBOX') + tlv('60', 'SAO PAULO')
    + tlv('62', tlv('05', id.replaceAll('-', '').slice(0, 25))) + '6304';
  return payload + crc16Ccitt(payload);
}

export function pixSvg(payload: string) {
  const qr = qrcode(0, 'M');
  qr.addData(payload, 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  const modules: string[] = [];
  for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) {
    if (qr.isDark(row, col)) modules.push(`M${col + 4},${row + 4}h1v1h-1z`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="QR Pix" width="240" height="240" viewBox="0 0 ${size + 8} ${size + 8}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path fill="#000" d="${modules.join('')}"/></svg>`;
}
