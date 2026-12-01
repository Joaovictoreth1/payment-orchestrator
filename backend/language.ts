export type Language = 'pt-BR' | 'en';

export function selectLanguage(query: string | null, cookie: string | undefined, accept: string | undefined): Language {
  if (query === 'pt-BR' || query === 'en') return query;
  const saved = /(?:^|;\s*)payment_language=(en|pt-BR)(?:;|$)/.exec(cookie ?? '')?.[1];
  if (saved === 'pt-BR' || saved === 'en') return saved;
  const candidates = (accept ?? '').toLowerCase().split(',').map((field) => {
    const [tag, ...params] = field.trim().split(';');
    const quality = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
    return { tag: tag.split('-')[0], quality: quality === undefined ? 1 : Number(quality.slice(2)) };
  }).filter(({ quality }) => quality > 0 && quality <= 1).sort((a, b) => b.quality - a.quality);
  return candidates.find(({ tag }) => tag === 'en' || tag === 'pt' || tag === '*')?.tag === 'en' ? 'en' : 'pt-BR';
}

export function languageLinks(language: Language) {
  return `<nav aria-label="${language === 'en' ? 'Language' : 'Idioma'}">
    <a href="?lang=pt-BR"${language === 'pt-BR' ? ' aria-current="true"' : ''}>Português</a> ·
    <a href="?lang=en"${language === 'en' ? ' aria-current="true"' : ''}>English</a>
  </nav>`;
}
