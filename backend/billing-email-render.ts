export const billingEmailKinds = ['receipt', 'invoice'] as const;
export type BillingEmailKind = typeof billingEmailKinds[number];
export type BillingEmailTemplate = { subject: string; intro: string; footer: string };
export const billingEmailLimits = { subject: 160, intro: 1500, footer: 1000 };
export const billingEmailVariables = ['amount', 'charge_id'] as const;
type BillingEmailVariables = Record<typeof billingEmailVariables[number], string>;

const placeholder = /\{\{([a-z_]+)\}\}/g;
const disclaimer = 'Este e-mail não representa dinheiro real. / This email does not represent real money.';

export const defaultBillingEmails: Record<BillingEmailKind, BillingEmailTemplate> = {
  receipt: { subject: 'Comprovante de teste · Orquestrador',
    intro: 'Pagamento sandbox aprovado: {{amount}}.\nCobrança: {{charge_id}}', footer: '' },
  invoice: { subject: 'Fatura sandbox em atraso · Overdue sandbox invoice', intro: '', footer: '' },
};

export function billingEmailKind(value: unknown): value is BillingEmailKind {
  return billingEmailKinds.some((kind) => kind === value);
}

export function billingEmailField(field: keyof BillingEmailTemplate, value: unknown): value is string {
  if (typeof value !== 'string' || [...value].length > billingEmailLimits[field] || (field === 'subject' && !value.trim())) return false;
  for (const char of value) {
    if (char === '\n' && field !== 'subject') continue;
    const code = char.codePointAt(0)!;
    if (code < 32 || (code >= 127 && code <= 159) || (code >= 0xd800 && code <= 0xdfff) || code === 0x2028 || code === 0x2029)
      return false;
  }
  for (const [, name] of value.matchAll(placeholder)) if (!billingEmailVariables.some((variable) => variable === name)) return false;
  return !/\{\{|\}\}/.test(value.replace(placeholder, ''));
}

export function parseBillingEmail(input: Record<string, unknown>) {
  const { kind, subject, intro, footer } = input;
  if (!billingEmailKind(kind) || !billingEmailField('subject', subject) ||
    !billingEmailField('intro', intro) || !billingEmailField('footer', footer)) return;
  return { kind, subject, intro, footer };
}

export function renderBillingEmail(kind: BillingEmailKind, template: BillingEmailTemplate, variables: BillingEmailVariables, link: string) {
  const expand = (value: string) => value.replace(placeholder, (token, name: string) =>
    billingEmailVariables.some((variable) => variable === name) ? variables[name as keyof BillingEmailVariables] : token);
  const invoiceLink = kind === 'receipt' ? `Fatura PDF: ${link}` : `Abra a fatura de teste / Open your sandbox invoice:\n${link}`;
  return {
    subject: expand(template.subject),
    text: [expand(template.intro), invoiceLink, expand(template.footer), disclaimer].filter(Boolean).join('\n\n'),
  };
}

export function billingEmailAmount(cents: number) {
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}
