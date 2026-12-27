const FINALS = ['', ...'ㄱㄲ', 'ㄱㅅ', 'ㄴ', 'ㄴㅈ', 'ㄴㅎ', ...'ㄷㄹ', 'ㄹㄱ', 'ㄹㅁ', 'ㄹㅂ', 'ㄹㅅ', 'ㄹㅌ', 'ㄹㅍ', 'ㄹㅎ', ...'ㅁㅂ', 'ㅂㅅ', ...'ㅅㅆㅇㅈㅊㅋㅌㅍㅎ'];
const INITIALS = [...'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ'];
const VOWELS = [...'ㅏㅐㅑㅒㅓㅔㅕㅖㅗ', 'ㅗㅏ', 'ㅗㅐ', 'ㅗㅣ', ...'ㅛㅜ', 'ㅜㅓ', 'ㅜㅔ', 'ㅜㅣ', ...'ㅠㅡ', 'ㅡㅣ', 'ㅣ'];
/** 자판에서 두 번에 나눠 치는 낱자. */
const DOUBLES: Record<string, string> = { ㄳ: 'ㄱㅅ', ㄵ: 'ㄴㅈ', ㄶ: 'ㄴㅎ', ㄺ: 'ㄹㄱ', ㄻ: 'ㄹㅁ', ㄼ: 'ㄹㅂ', ㄽ: 'ㄹㅅ', ㄾ: 'ㄹㅌ', ㄿ: 'ㄹㅍ', ㅀ: 'ㄹㅎ', ㅄ: 'ㅂㅅ', ㅘ: 'ㅗㅏ', ㅙ: 'ㅗㅐ', ㅚ: 'ㅗㅣ', ㅝ: 'ㅜㅓ', ㅞ: 'ㅜㅔ', ㅟ: 'ㅜㅣ', ㅢ: 'ㅡㅣ' };

/**
 * 글을 자판으로 치는 차례대로 낱자로 푼다.
 * 한글을 조합하는 중에는 '하교'가 '학'을 거쳐 만들어지므로, 글자로 견주면 칠 때마다 찾은 것이 사라졌다 나타난다.
 */
export function keystrokes(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[가-힣]/g, (syllable) => {
      const n = syllable.charCodeAt(0) - 0xac00;
      return INITIALS[Math.floor(n / 588)]! + VOWELS[Math.floor((n % 588) / 28)]! + FINALS[n % 28]!;
    })
    .replace(/[ㄱ-ㅣ]/g, (letter) => DOUBLES[letter] ?? letter);
}
