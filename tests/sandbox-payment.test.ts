import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectLanguage } from '../backend/language.ts';
import { boletoDetails, boletoMod10, boletoMod11, crc16Ccitt, pixCode } from '../backend/sandbox-payment.ts';

test('boleto uses FEBRABAN field checks and the February 2025 factor reset', () => {
  assert.equal(boletoMod10('001905009'), 5);
  assert.equal(boletoMod11('0019' + '37370000000100' + '0500940144816060680935031'), 3);
  const boleto = boletoDetails('00000000-0000-0000-0000-000000000001', 12345, new Date('2025-02-23T00:00:00Z'));
  assert.equal(boleto.due_date, '2025-02-22');
  assert.equal(boleto.barcode.length, 44);
  assert.equal(boleto.barcode.slice(0, 4), '0009');
  assert.equal(boleto.barcode.slice(5, 19), '10000000012345');
  const line = boleto.digitable_line.replace(/[^\d]/g, '');
  assert.equal(line.length, 47);
  assert.equal(line.slice(0, 4) + line[32] + line.slice(33) + line.slice(4, 9) + line.slice(10, 20) + line.slice(21, 31), boleto.barcode);
});

test('Pix copia e cola uses EMV TLVs and CRC-16/CCITT-FALSE', () => {
  assert.equal(crc16Ccitt('123456789'), '29B1');
  const code = pixCode('00000000-0000-0000-0000-000000000001', 12345);
  const fields = new Map<string, string>();
  for (let cursor = 0; cursor < code.length;) {
    const length = Number(code.slice(cursor + 2, cursor + 4));
    fields.set(code.slice(cursor, cursor + 2), code.slice(cursor + 4, cursor + 4 + length));
    cursor += 4 + length;
  }
  assert.equal(fields.get('00'), '01');
  assert.equal(fields.get('26'), '0014br.gov.bcb.pix0120sandbox@example.test');
  assert.equal(fields.get('53'), '986');
  assert.equal(fields.get('54'), '123.45');
  assert.equal(fields.get('63'), crc16Ccitt(code.slice(0, -4)));
});

test('language selection prioritizes selector, then cookie, then a weighted Accept-Language', () => {
  assert.equal(selectLanguage('pt-BR', 'payment_language=en', 'en-US'), 'pt-BR');
  assert.equal(selectLanguage(null, 'payment_language=en; other=1', 'pt-BR'), 'en');
  assert.equal(selectLanguage(null, undefined, 'es,en-GB;q=0.8,pt;q=0.5'), 'en');
  assert.equal(selectLanguage(null, undefined, 'en;q=0,es'), 'pt-BR');
  assert.equal(selectLanguage(null, undefined, 'pt;q=0, *;q=0.8'), 'en');
  assert.equal(selectLanguage(null, undefined, 'en;q=0, *;q=0.8'), 'pt-BR');
  assert.equal(selectLanguage(null, undefined, 'en-GB ;q=0.9, pt;q=0.8'), 'en');
});
