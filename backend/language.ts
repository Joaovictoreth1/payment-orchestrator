export type Language = 'pt-BR' | 'en';

export function selectLanguage(query: string | null, cookie: string | undefined, accept: string | undefined): Language {
  if (query === 'pt-BR' || query === 'en') return query;
  const saved = /(?:^|;\s*)payment_language=(en|pt-BR)(?:;|$)/.exec(cookie ?? '')?.[1];
  if (saved === 'pt-BR' || saved === 'en') return saved;
  const candidates = (accept ?? '').toLowerCase().split(',').map((field) => {
    const [tag, ...params] = field.split(';');
    const quality = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
    return { tag: tag.trim().split('-')[0], quality: quality === undefined ? 1 : Number(quality.slice(2)) };
  }).filter(({ quality }) => quality >= 0 && quality <= 1).sort((a, b) => b.quality - a.quality);
  const wildcard = candidates.find(({ tag }) => tag === '*');
  const english = candidates.find(({ tag }) => tag === 'en') ?? wildcard;
  const portuguese = candidates.find(({ tag }) => tag === 'pt') ?? wildcard;
  if (!english || english.quality === 0) return 'pt-BR';
  if (!portuguese || english.quality > portuguese.quality) return 'en';
  if (english.quality === portuguese.quality && candidates.indexOf(english) < candidates.indexOf(portuguese)) return 'en';
  return 'pt-BR';
}

export function languageLinks(language: Language) {
  return `<nav aria-label="${language === 'en' ? 'Language' : 'Idioma'}">
    <a href="?lang=pt-BR"${language === 'pt-BR' ? ' aria-current="true"' : ''}>Português</a> ·
    <a href="?lang=en"${language === 'en' ? ' aria-current="true"' : ''}>English</a>
  </nav>`;
}
