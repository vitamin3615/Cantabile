import { useMemo } from 'react'
import type { Phrase } from './types'

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
export const ANY_CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const ANY_CJK_GLOBAL_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/g;
const CJK_PUNCT_RE = /[，。！？、；：」』】）》…]/;
const TRAILING_LATIN_PUNCT_RE = /^[,.;:!?]$/;
export interface LyricToken {
  text: string;
  isSpace: boolean;
  start: number;
  end: number;
}
export interface TokenRhythm {
  sub: 0 | 1 | 2;
  groupStart: boolean;
  groupEnd: boolean;
  // Neighboring beat groups alternate tones so each connected group reads as one color.
  tone?: 'a' | 'b';
  // One syllable carried across several notes.
  slur?: boolean;
}

/** Tokenizes a lyric into weighted karaoke units that preserve Latin word kerning and CJK character wrapping. */
export function tokenizeLyric(text: string): { tokens: LyricToken[]; totalWeight: number; isCjk: boolean } {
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
        let nextNonSpace = '';
        for (let k = i + 1; k < chars.length; k += 1) {
          if (chars[k] && !/\s/.test(chars[k]!)) { nextNonSpace = chars[k]!; break; }
        }
        const cjkBreak = CJK_CHAR_RE.test(prev.text.slice(-1)) && CJK_CHAR_RE.test(nextNonSpace);
        raw.push({ text: ' ', isSpace: true, weight: cjkBreak ? 0.85 : 0.35 });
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

/** Estimate expected and maximum sung duration for a lyric line from syllable units and tempo. */
export function expectedPhraseSpan(text:string, bpm?:number) {
  const trimmed=text.trim()
  const cjk=trimmed.match(ANY_CJK_GLOBAL_RE)?.length ?? 0
  const latinWords=trimmed.replace(ANY_CJK_GLOBAL_RE,' ').trim().split(/\s+/).filter(Boolean)
  const units=cjk+latinWords.reduce((sum,w)=>sum+Math.max(1,Math.round(w.length/3.2)),0)
  const breaks=trimmed ? Math.max(0,trimmed.split(/\s+/).length-1) : 0
  const tempo=bpm && Number.isFinite(bpm) && bpm>0 ? Math.min(200,Math.max(50,bpm)) : 108
  const beatSec=60/tempo
  const unitSec=Math.min(.48,Math.max(.30,beatSec*.58))
  const expected=Math.max(2.2,units*unitSec+breaks*.45)
  const max=Math.max(5.2,expected*1.45+1.8)
  return {units,expected,max}
}

/** Measure how far the singer is through this phrase at transport time, pausing in rests and guarding against sparse or instrumental notes. */
export function lyricProgress(phrase:Phrase, time:number, bpm?:number) {
  const words=phrase.words?.length ? phrase.words : phrase.cues
  if (words?.length) {
    const i=words.findLastIndex(w=>w.start<=time)
    if (i<0) return 0
    const {start,end}=words[i]
    return (i+Math.min(1,(time-start)/Math.max(.001,end-start)))/words.length
  }
  const rawSpan=phrase.end-phrase.start
  const {units,expected,max}=expectedPhraseSpan(phrase.text,bpm)
  if (phrase.notes.length) {
    const cutoff=phrase.start+max
    const clipped:{start:number;end:number}[]=[]
    let total=0, sung=0
    for (const n of phrase.notes) {
      if (n.end<=phrase.start || n.start>=cutoff) continue
      const start=Math.max(phrase.start,n.start), end=Math.min(cutoff,n.end)
      if (end<=start) continue
      const prev=clipped[clipped.length-1]
      if (prev && start-prev.end>=1.5 && prev.end-phrase.start>=expected*.65) break
      clipped.push({start,end})
      const dur=end-start
      total+=dur
      if (time>=end) sung+=dur
      else if (time>start) sung+=time-start
    }
    if (clipped.length && total>0) {
      const leadOk=clipped[0].start-phrase.start<=1.25
      const activeTarget=Math.min(Math.max(.5,rawSpan),expected)
      const durOk=total>=Math.min(activeTarget*.30,Math.max(.25,units*.16))
      const spanOk=units<5 || (clipped[clipped.length-1].end-clipped[0].start)>=activeTarget*.45
      if (leadOk && durOk && spanOk) return sung/total
    }
  }
  if (time<=phrase.start) return 0
  const span=phrase.singEnd!==undefined && phrase.singEnd>phrase.start+.2
    ? Math.min(rawSpan,phrase.singEnd-phrase.start)
    : rawSpan>Math.max(8,expected*1.6) ? Math.min(rawSpan,expected) : rawSpan
  return Math.min(1,(time-phrase.start)/Math.max(.001,span))
}

/** Use the recording's timed words or derived vocal cues when available. Otherwise estimate lengths from the written line. */
function unitsFor(phrase:Phrase): LyricToken[] {
  const words=phrase.words?.length ? phrase.words : phrase.cues
  if (!words?.length) return tokenizeLyric(phrase.text).tokens
  return words.map(({text},i,list)=>({text,isSpace:!text.trim(),start:i/list.length,end:(i+1)/list.length}))
}

/** Estimate syllable count for one CJK or Latin lyric token. */
export function syllableCount(text:string) {
  const trimmed=text.trim()
  if (!trimmed) return 0
  const cjk=trimmed.match(ANY_CJK_GLOBAL_RE)?.length ?? 0
  const latinWords=trimmed.replace(ANY_CJK_GLOBAL_RE,' ').trim().split(/\s+/).filter(Boolean)
  let latin=0
  for (const raw of latinWords) {
    const w=raw.toLowerCase().replace(/[^a-z]/g,'')
    if (!w) continue
    if (w.length<=3) { latin+=1; continue }
    const cleaned=w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/,'').replace(/^y/,'')
    latin+=Math.max(1,cleaned.match(/[aeiouy]{1,2}/g)?.length ?? 1)
  }
  return Math.max(1,cjk+latin)
}

/** Detect sub-beat rapid clusters (e.g. 2+ characters per beat), group them into 1-beat Jianpu brackets, and mark slurred syllables. */
export function phraseSubdivisions(phrase:Phrase, bpm?:number):TokenRhythm[] {
  const tokens=unitsFor(phrase)
  const out:TokenRhythm[]=tokens.map(()=>({sub:0,groupStart:false,groupEnd:false}))
  if (!tokens.length || !phrase.text.trim()) return out
  const tempo=bpm && Number.isFinite(bpm) && bpm>0 ? Math.min(200,Math.max(50,bpm)) : 108
  const beatSec=60/tempo
  const words=phrase.words?.length ? phrase.words : phrase.cues
  const hasTimed=Boolean(words && words.length===tokens.length)
  const activeSpan=phrase.singEnd!==undefined && phrase.singEnd>phrase.start+.2
    ? phrase.singEnd-phrase.start
    : Math.min(Math.max(.2,phrase.end-phrase.start),expectedPhraseSpan(phrase.text,bpm).expected*1.2)

  const starts=new Float64Array(tokens.length)
  const ends=new Float64Array(tokens.length)
  const syl=new Int16Array(tokens.length)
  const dur=new Float64Array(tokens.length)
  for (let i=0;i<tokens.length;i++) {
    const tok=tokens[i]!
    if (hasTimed) {
      starts[i]=words![i]!.start
      ends[i]=words![i]!.end
    } else {
      starts[i]=phrase.start+tok.start*activeSpan
      ends[i]=phrase.start+tok.end*activeSpan
    }
    syl[i]=tok.isSpace ? 0 : syllableCount(tok.text)
    dur[i]=Math.max(.04,ends[i]!-starts[i]!)
  }

  /** Return true when token `prevIdx` and `nextIdx` belong to the same continuous clause without a rest or CJK space. */
  const contiguous=(prevIdx:number, nextIdx:number)=>{
    if (nextIdx!==prevIdx+1) return false
    const prev=tokens[prevIdx]!, next=tokens[nextIdx]!
    if (prev.isSpace || next.isSpace) return false
    if (ANY_CJK_RE.test(prev.text) && /\s$/.test(prev.text)) return false
    if (ANY_CJK_RE.test(next.text) && /^\s/.test(next.text)) return false
    return starts[nextIdx]!-ends[prevIdx]! < .14
  }

  const rawSub=new Uint8Array(tokens.length)
  for (let i=0;i<tokens.length;i++) {
    if (!syl[i]) continue
    const perSyl=dur[i]!/syl[i]!
    if ((syl[i]!>=3 && perSyl<=beatSec*.50) || (syl[i]!>=2 && dur[i]!<=beatSec*.45)) {
      rawSub[i]=perSyl<=beatSec*.35 ? 2 : 1
    }
    if (i+1<tokens.length && contiguous(i,i+1) && syl[i+1]!) {
      const p0=dur[i]!/syl[i]!, p1=dur[i+1]!/syl[i+1]!
      const gap=Math.max(0,starts[i+1]!-ends[i]!)
      const pairPerSyl=(dur[i]!+gap+dur[i+1]!)/(syl[i]!+syl[i+1]!)
      if (p0<=beatSec*.68 && p1<=beatSec*.68 && pairPerSyl<=beatSec*.61) {
        const level=pairPerSyl<=beatSec*.35 ? 2 : 1
        rawSub[i]=Math.max(rawSub[i]!,level)
        rawSub[i+1]=Math.max(rawSub[i+1]!,level)
      }
    }
  }

  if (hasTimed) for (let i=0;i<tokens.length;i++) {
    if (!syl[i]) continue
    // Notes start slightly before their word is heard. Ignore ornaments and repeats of one pitch.
    const pitches=phrase.notes.filter(n=>n.start>=starts[i]!-.08 && n.start<ends[i]!-.08 && n.end-n.start>=.1).map(n=>Math.round(n.midi))
    out[i]!.slur=pitches.filter((midi,k)=>midi!==pitches[k-1]).length>syl[i]!
  }

  // Group contiguous rapid runs into 1-beat brackets (2-char pairs for eighth-notes, up to 3-4 for triplets/sixteenths).
  let i=0, groups=0
  while (i<tokens.length) {
    if (!rawSub[i]) { i++; continue }
    const run=[i]
    while (run[run.length-1]!+1<tokens.length && rawSub[run[run.length-1]!+1]! &&
      contiguous(run[run.length-1]!,run[run.length-1]!+1) &&
      starts[run[run.length-1]!+1]!-ends[run[run.length-1]!]! < .10) {
      run.push(run[run.length-1]!+1)
    }
    i=run[run.length-1]!+1

    let pos=0
    while (pos<run.length) {
      const startIdx=run[pos]!
      const group=[startIdx]
      let gSub=rawSub[startIdx]!
      let gSyl=syl[startIdx]!
      let gDur=dur[startIdx]!
      pos++
      while (pos<run.length) {
        const nextIdx=run[pos]!
        const nextSub=Math.max(gSub,rawSub[nextIdx]!)
        const limit=nextSub===2 ? 4 : 2
        const nextGap=Math.max(0,starts[nextIdx]!-ends[group[group.length-1]!]!)
        const candSyl=gSyl+syl[nextIdx]!
        const candDur=gDur+nextGap+dur[nextIdx]!
        const remainingAfter=run.length-1-pos
        const keepTriplet=remainingAfter===0 && gSyl===2 && syl[nextIdx]===1 && candDur<=beatSec*1.35
        if (!keepTriplet && (candSyl>limit || candDur>beatSec*1.12)) break
        group.push(nextIdx)
        gSub=nextSub
        gSyl=candSyl
        gDur=candDur
        pos++
      }
      // Avoid stranding an isolated 1-syllable character at the end of an odd-length rapid run.
      if (group.length===1 && gSyl===1) continue
      const finalSub=(gSub===2 ? 2 : 1) as 1|2
      const tone=groups++%2 ? 'b' : 'a'
      for (let g=0;g<group.length;g++) {
        const idx=group[g]!
        out[idx]={...out[idx]!,sub:finalSub,groupStart:g===0,groupEnd:g===group.length-1,tone}
      }
    }
  }
  return out
}

/** Return true when a phrase contains rapid sub-beat clusters (2+ syllables per beat). */
export function hasQuickSubdivision(phrase?:Phrase, bpm?:number) {
  if (!phrase?.text.trim()) return false
  let count=0
  for (const r of phraseSubdivisions(phrase,bpm)) if (r.sub>0) count++
  return count>=2
}

/** Sweep the current phrase at the shared song clock. Color and underline mark syllables sharing a beat, and an arc marks a slur. */
export function Karaoke({phrase,time,bpm,preview=false}:{phrase:Phrase;time:number;bpm?:number;preview?:boolean}) {
  const tokens=useMemo(()=>unitsFor(phrase),[phrase])
  const rhythms=useMemo(()=>phraseSubdivisions(phrase,bpm),[phrase,bpm])
  const progress=preview ? 0 : lyricProgress(phrase,time,bpm)
  const tempo=bpm && Number.isFinite(bpm) && bpm>0 ? Math.min(200,Math.max(50,bpm)) : 108
  const beatSec=60/tempo
  const isWordTimed=Boolean(phrase.words?.length && phrase.words.length===tokens.length)
  const timed=phrase.words?.length ? phrase.words : phrase.cues
  const hasTimed=Boolean(timed && timed.length===tokens.length)
  const activeSpan=phrase.singEnd!==undefined && phrase.singEnd>phrase.start+.2
    ? phrase.singEnd-phrase.start
    : Math.min(Math.max(.2,phrase.end-phrase.start),expectedPhraseSpan(phrase.text,bpm).expected*1.2)
  return <>{tokens.map((token,i)=>{
    if (token.isSpace) return ' '
    const sung=!preview && progress>=token.end
    const active=!preview && !sung && progress>token.start
    const state=sung?'--sung':active?'--sweeping':''
    const rawFrac=Math.min(1,Math.max(0,(progress-token.start)/Math.max(1e-6,token.end-token.start)))
    const tokDur=hasTimed ? Math.max(.04,timed![i]!.end-timed![i]!.start) : Math.max(.04,(token.end-token.start)*activeSpan)
    const eased=isWordTimed ? rawFrac : tokDur<=beatSec*.68 ? 1-Math.pow(1-rawFrac,1.22) : tokDur>=beatSec*1.45 ? Math.pow(rawFrac,.9) : rawFrac
    const pct=100*eased
    const mask='linear-gradient(90deg, #000 '+(pct*1.12-12)+'%, transparent '+pct*1.12+'%)'
    const text=token.text.trim()
    const r=rhythms[i]
    return <span key={i}>{/^\s/.test(token.text)?' ':''}<span
      className={'cantabile-stage__token'+(state?' cantabile-stage__token'+state:'')}
      data-sub={r?.sub || undefined}
      data-group-start={r?.sub && r.groupStart ? '' : undefined}
      data-group-end={r?.sub && r.groupEnd ? '' : undefined}
      data-tone={r?.tone}
      data-slur={r?.slur ? '' : undefined}>
      {active?<><span className="cantabile-stage__token-base">{text}</span><span
        className="cantabile-stage__token-fill" aria-hidden="true" style={{maskImage:mask}}>{text}</span></>:text}
    </span>{/\s$/.test(token.text)?' ':''}</span>
  })}</>
}
