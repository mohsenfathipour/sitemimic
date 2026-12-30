import { format } from 'prettier';

const MAX_LENGTH = 600_000;

/** Pretty-prints HTML or CSS. Returns the input unchanged when it is huge or cannot be parsed. */
export async function prettify(text: string, parser: 'html' | 'css'): Promise<string> {
  if (text.length > MAX_LENGTH) return text;
  try {
    // "css" sensitivity never adds whitespace that would show up on the page.
    return await format(text, { parser, printWidth: 120, htmlWhitespaceSensitivity: 'css' });
  } catch {
    return text;
  }
}
