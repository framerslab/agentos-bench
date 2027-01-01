import { encode } from 'gpt-tokenizer';
import { pageAtlas } from './runtime.mjs';

export const countBpeTokens = text => encode(text).length;

export const {
  place,
  titleOf,
  estimateBpeTokens,
  clipByTokens,
  shorterByTokens,
} = pageAtlas;

export const outlinesOf = (docs, countTokens = countBpeTokens) =>
  pageAtlas.outlinesOf(docs, countTokens);

export class PageAtlas extends pageAtlas.PageAtlas {
  constructor(tokenize, countTokens = countBpeTokens) {
    super(tokenize, countTokens);
  }
}

export const Atlas = PageAtlas;
