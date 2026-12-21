import { useMemo } from 'react'
import type { Phrase } from './types'

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
export const ANY_CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const CJK_PUNCT_RE = /[，。！？、；：」』】）》…]/;
const TRAILING_LATIN_PUNCT_RE = /^[,.;:!?]$/;
interface LyricToken {
  text: string;
  isSpace: boolean;
  start: number;
  end: number;
}

/** Tokenizes a lyric into weighted karaoke units that preserve Latin word kerning and CJK character wrapping. */
function tokenizeLyric(text: string): { tokens: LyricToken[]; totalWeight: number; isCjk: boolean } {
  const trimmed = text.trim();
  if (!trimmed) return { tokens: [], totalWeight: 0, isCjk: false };

  const isCjk = ANY_CJK_RE.test(trimmed);
  const raw: Array<{ text: string; isSpace: boolean; weight: number }> = [];
  let wordBuf = '';

  const flushWord = (): void => {
    if (!wordBuf) return;
    raw.push({ text: wordBuf, isSpace: false, weight: Math.max(1, wordBuf.length) });
    wordBuf = '';
  };

  const chars = Array.from(trimmed);
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (!ch) continue;

    if (/\s/.test(ch)) {
      flushWord();
      const prev = raw[raw.length - 1];
      if (prev && !prev.isSpace) {
        raw.push({ text: ' ', isSpace: true, weight: 0.35 });
      }
    } else if (CJK_CHAR_RE.test(ch)) {
      flushWord();
      raw.push({ text: ch, isSpace: false, weight: 1.55 });
    } else if (CJK_PUNCT_RE.test(ch)) {
      flushWord();
      const prev = raw[raw.length - 1];
      if (prev && !prev.isSpace) {
        prev.text += ch;
        prev.weight += 0.35;
      } else {
        raw.push({ text: ch, isSpace: false, weight: 0.4 });
      }
    } else if (!wordBuf && TRAILING_LATIN_PUNCT_RE.test(ch)) {
      const prev = raw[raw.length - 1];
      if (prev && !prev.isSpace) {
        prev.text += ch;
        prev.weight += 0.35;
      } else {
        wordBuf += ch;
      }
    } else {
      wordBuf += ch;
    }
  }
  flushWord();

  const totalWeight = raw.reduce((sum, item) => sum + item.weight, 0);
  if (totalWeight <= 0) return { tokens: [], totalWeight: 0, isCjk };

  let cursor = 0;
  const tokens: LyricToken[] = raw.map((item) => {
    const start = cursor / totalWeight;
    cursor += item.weight;
    const end = cursor / totalWeight;
    return { text: item.text, isSpace: item.isSpace, start, end };
  });

  return { tokens, totalWeight, isCjk };
}

/** Pick the line at song time, cueing the next line during a rest in the selected phrases. */
export function findActivePhraseIndex(phrases:readonly Phrase[], time:number) {
  const index = phrases.findLastIndex(p=>p.start<=time)
  if (index<0) return 0
  const next=phrases[index+1], end=phrases[index].end
  return next && time >= end+Math.min(.35,(next.start-end)*.35) ? index+1 : index
}

/** Measure how far the singer is through this phrase at transport time, pausing between timed units. */
export function lyricProgress(phrase:Phrase, time:number) {
  const units=phrase.words?.length ? phrase.words : phrase.notes.length ? phrase.notes : [phrase]
  const i=units.findLastIndex(unit=>unit.start<=time)
  if (i<0) return 0
  const {start,end}=units[i]
  return (i+Math.min(1,(time-start)/Math.max(.001,end-start)))/units.length
}

/** Use the recording's timed words when available. Otherwise estimate their lengths from the written line. */
function unitsFor(phrase:Phrase): LyricToken[] {
  if (!phrase.words?.length) return tokenizeLyric(phrase.text).tokens
  return phrase.words.map(({text},i,words)=>({text,isSpace:!text.trim(),start:i/words.length,end:(i+1)/words.length}))
}

/** Sweep the current phrase at the shared song clock in both the pitch view and lyric list. */
export function Karaoke({phrase,time}:{phrase:Phrase;time:number}) {
  const tokens=useMemo(()=>unitsFor(phrase),[phrase])
  const progress=lyricProgress(phrase,time)
  return <>{tokens.map((token,i)=>{
    if (token.isSpace) return ' '
    const sung=progress>=token.end
    const active=!sung && progress>token.start
    const state=sung?'--sung':active?'--sweeping':''
    const pct=100*(progress-token.start)/(token.end-token.start)
    const mask='linear-gradient(90deg, #000 '+(pct*1.12-12)+'%, transparent '+pct*1.12+'%)'
    const text=token.text.trim()
    return <span key={i}>{/^\s/.test(token.text)?' ':''}<span
      className={'cantabile-stage__token'+(state?' cantabile-stage__token'+state:'')}>
      {active?<><span className="cantabile-stage__token-base">{text}</span><span
        className="cantabile-stage__token-fill" aria-hidden="true" style={{maskImage:mask}}>{text}</span></>:text}
    </span>{/\s$/.test(token.text)?' ':''}</span>
  })}</>
}
