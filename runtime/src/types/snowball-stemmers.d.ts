/**
 * `snowball-stemmers` ships no types of its own. The skills search index and
 * its scorer stem every token through the English algorithm, so the shape the
 * runtime binds is declared here.
 */
declare module "snowball-stemmers" {
  interface Stemmer {
    stem(word: string): string;
  }
  export function newStemmer(algorithm: string): Stemmer;
  export function algorithms(): string[];
}
