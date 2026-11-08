/** Fold fullwidth ASCII (U+FF01–U+FF5E) and ideographic space into ASCII. */
export function foldAsciiWidth(input: string): string {
  return input.replace(/\u3000/g, ' ').replace(/[\uFF01-\uFF5E]/g, (ch) => {
    return String.fromCharCode(ch.charCodeAt(0) - 0xfee0);
  });
}
