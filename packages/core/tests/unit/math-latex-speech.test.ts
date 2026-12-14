import { describe, expect, it } from 'vitest';
import { mathMlToLatex, mathMlToSpeech } from '../../src/index.js';

const M = (inner: string): string => `<math xmlns="http://www.w3.org/1998/Math/MathML">${inner}</math>`;

describe('mathMlToLatex', () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ['identifier and number', M('<mi>x</mi><mo>+</mo><mn>2</mn>'), 'x+2'],
    ['superscript', M('<msup><mi>x</mi><mn>2</mn></msup>'), 'x^{2}'],
    ['subscript', M('<msub><mi>a</mi><mi>i</mi></msub>'), 'a_{i}'],
    ['sub+superscript', M('<msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup>'), 'x_{i}^{2}'],
    ['fraction', M('<mfrac><mi>a</mi><mi>b</mi></mfrac>'), '\\frac{a}{b}'],
    ['square root', M('<msqrt><mi>x</mi></msqrt>'), '\\sqrt{x}'],
    ['nth root', M('<mroot><mi>x</mi><mn>3</mn></mroot>'), '\\sqrt[3]{x}'],
    ['greek letters', M('<mi>α</mi><mo>+</mo><mi>β</mi>'), '\\alpha+\\beta'],
    ['summation with limits', M('<munderover><mo>∑</mo><mrow><mi>k</mi><mo>=</mo><mn>0</mn></mrow><mi>n</mi></munderover><msub><mi>a</mi><mi>k</mi></msub>'), '\\sum_{k=0}^{n}a_{k}'],
    ['integral under/over', M('<munderover><mo>∫</mo><mn>0</mn><mn>1</mn></munderover><mi>f</mi>'), '\\int_{0}^{1}f'],
    ['accent (mover)', M('<mover><mi>x</mi><mo>¯</mo></mover>'), '\\overline{x}'],
    ['generic mover', M('<mover><mi>x</mi><mi>a</mi></mover>'), '\\overset{a}{x}'],
    ['generic munder', M('<munder><mi>x</mi><mi>a</mi></munder>'), '\\underset{a}{x}'],
    ['text', M('<mtext>if x</mtext>'), '\\text{if x}'],
    ['phantom', M('<mphantom><mi>x</mi></mphantom>'), '\\phantom{x}'],
    ['relations', M('<mi>a</mi><mo>≤</mo><mi>b</mi>'), 'a\\leq b'],
    [
      'matrix',
      M('<mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>2</mn></mtd></mtr><mtr><mtd><mn>3</mn></mtd><mtd><mn>4</mn></mtd></mtr></mtable>'),
      '\\begin{matrix}1 & 2 \\\\ 3 & 4\\end{matrix}',
    ],
    ['function names', M('<mi>sin</mi><mo>⁡</mo><mi>x</mi>'), '\\sin⁡x'],
    ['special characters are escaped', M('<mtext>50% & $</mtext>'), '\\text{50\\% \\& \\$}'],
  ];
  for (const [name, xml, expected] of cases) {
    it(name, () => {
      expect(mathMlToLatex(xml)).toBe(expected);
    });
  }

  it('never throws and returns an empty string on empty or malformed input', () => {
    for (const bad of ['', '   ', '<math>', '<math><mfrac></math>', 'not xml', '<<<>>>', '<math><mi>&bogus;</mi></math>']) {
      expect(() => mathMlToLatex(bad)).not.toThrow();
    }
    expect(mathMlToLatex('')).toBe('');
    expect(mathMlToLatex('not xml')).toBe('');
    expect(mathMlToLatex(M(''))).toBe('');
    expect(mathMlToLatex(M('<mfrac/>'))).toBe('\\frac{}{}');
  });

  it('tolerates named HTML entities and deep nesting', () => {
    expect(mathMlToLatex(M('<mi>x</mi><mo>&InvisibleTimes;</mo><mi>y</mi>'))).toContain('x');
    let deep = '<mi>x</mi>';
    for (let i = 0; i < 150; i++) deep = `<mrow>${deep}</mrow>`;
    expect(() => mathMlToLatex(M(deep))).not.toThrow();
  });
});

describe('mathMlToSpeech', () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ['x squared', M('<msup><mi>x</mi><mn>2</mn></msup>'), 'x squared'],
    ['x cubed', M('<msup><mi>x</mi><mn>3</mn></msup>'), 'x cubed'],
    ['general power', M('<msup><mi>x</mi><mi>n</mi></msup>'), 'x to the power of n'],
    ['complex power', M('<msup><mi>e</mi><mrow><mo>−</mo><msup><mi>x</mi><mn>2</mn></msup></mrow></msup>'), 'e to the power of minus x squared end power'],
    ['fraction', M('<mfrac><mi>a</mi><mi>b</mi></mfrac>'), 'a over b'],
    ['complex fraction', M('<mfrac><mrow><mi>a</mi><mo>+</mo><mn>1</mn></mrow><mi>b</mi></mfrac>'), 'fraction a plus 1 over b end fraction'],
    ['square root', M('<msqrt><mi>x</mi></msqrt>'), 'square root of x'],
    ['cube root', M('<mroot><mi>x</mi><mn>3</mn></mroot>'), 'cube root of x'],
    ['sum from..to', M('<munderover><mo>∑</mo><mrow><mi>k</mi><mo>=</mo><mn>0</mn></mrow><mi>n</mi></munderover>'), 'sum from k equals 0 to n'],
    ['sum via subsup', M('<msubsup><mo>∑</mo><mrow><mi>k</mi><mo>=</mo><mn>0</mn></mrow><mi>n</mi></msubsup>'), 'sum from k equals 0 to n'],
    ['integral', M('<munderover><mo>∫</mo><mn>0</mn><mn>1</mn></munderover><mi>f</mi>'), 'integral from 0 to 1 f'],
    ['limit', M('<munder><mi>lim</mi><mrow><mi>x</mi><mo>→</mo><mn>0</mn></mrow></munder>'), 'limit as x approaches 0'],
    ['greek names', M('<mi>α</mi><mo>+</mo><mi>π</mi><mi>r</mi>'), 'alpha plus pi r'],
    ['subscript', M('<msub><mi>a</mi><mi>i</mi></msub>'), 'a sub i'],
    ['relations', M('<mi>a</mi><mo>≤</mo><mi>b</mi>'), 'a is less than or equal to b'],
    ['trig function', M('<mi>sin</mi><mi>θ</mi>'), 'sine theta'],
    ['unicode radical', M('<mo>√</mo><mi>x</mi>'), 'square root of x'],
    ['accent', M('<mover><mi>x</mi><mo>¯</mo></mover>'), 'x bar'],
    ['phantom is silent', M('<mi>a</mi><mphantom><mi>b</mi></mphantom><mi>c</mi>'), 'a c'],
    [
      'matrix',
      M('<mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>2</mn></mtd></mtr><mtr><mtd><mn>3</mn></mtd><mtd><mn>4</mn></mtd></mtr></mtable>'),
      'matrix with 2 rows and 2 columns. Row 1: 1, 2. Row 2: 3, 4.',
    ],
  ];
  for (const [name, xml, expected] of cases) {
    it(name, () => {
      expect(mathMlToSpeech(xml)).toBe(expected);
    });
  }

  it('never throws and returns an empty string on empty or malformed input', () => {
    for (const bad of ['', ' ', '<math>', '<math><msup></math>', '\u0000', '<a><b></a>']) {
      expect(() => mathMlToSpeech(bad)).not.toThrow();
      expect(mathMlToSpeech(bad)).toBe('');
    }
    expect(mathMlToSpeech(M('<msup/>'))).toBe('');
  });
});
