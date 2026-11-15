import type { Plugin } from 'prettier';

/** The file types that have a trustworthy tidy-up. Plain text, logs and spreadsheets (CSV) have none, so they are left alone. */
const PARSERS: Record<string, string> = { js: 'babel', json: 'json', css: 'css', html: 'html', htm: 'html', svg: 'html', md: 'markdown' };

export const canFormat = (ext: string) => ext in PARSERS;

/** Types shown in the colour-and-folding editor: the ones that can be tidied (same list). */
export const hasCodeView = canFormat;

async function pluginsFor(parser: string): Promise<Plugin[]> {
  const load = async (...mods: Promise<unknown>[]) => (await Promise.all(mods)) as Plugin[];
  switch (parser) {
    case 'babel':
    case 'json':
      return load(import('prettier/plugins/babel'), import('prettier/plugins/estree'));
    case 'css':
      return load(import('prettier/plugins/postcss'));
    case 'markdown':
      return load(import('prettier/plugins/markdown'));
    default:
      // Pages can hold scripts and styles, which get tidied too.
      return load(import('prettier/plugins/html'), import('prettier/plugins/babel'), import('prettier/plugins/estree'), import('prettier/plugins/postcss'));
  }
}

/** Prettier runs only in the browser and only when asked, so it adds nothing to normal page loads. */
export async function formatCode(ext: string, text: string): Promise<string> {
  const parser = PARSERS[ext];
  if (!parser) throw new Error('No tidy-up is available for this kind of file');
  const [{ format }, plugins] = await Promise.all([import('prettier/standalone'), pluginsFor(parser)]);
  try {
    return await format(text, { parser, plugins, tabWidth: 2, printWidth: 100, proseWrap: 'preserve' });
  } catch (err) {
    const first = String((err as Error).message ?? err).split('\n')[0] ?? '';
    throw new Error(`Could not tidy this file because it has a mistake in it. ${first}`.trim());
  }
}
