import type { LyricCandidate, LyricQuery } from './types'

const TOPIC_END = /\s*[-–—―－|]\s*(?:topic|トピック|主题|主題)\s*$/i
const COVER_CORE =
  /\b(?:tribute|karaoke|instrumental|inst\.?|off\s*vocal|minus\s*one|backing\s*tracks?|originally\s+performed)\b|翻唱|カバー|カラオケ|伴奏|インスト/i
const REMIX_CORE =
  /\b(?:remix(?:es|ed)?|rmx|mashups?|bootlegs?|nightcore|sped\s*up|slowed)\b|リミックス|混音/i
const VER_SUFFIX =
  /^(?:(?:live(?:\s+(?:at|in|from|on|@|ver(?:sion)?|session|\d{4})\b.*)?|unplugged|acoustic(?:\s+(?:ver(?:sion)?|cover|live|session|mix)\b.*)?|remix(?:ed)?|rmx|cover(?:\s+(?:by|ver(?:sion)?)\b.*)?|tribute\b.*|karaoke\b.*|instrumental\b.*|off\s*vocal|demo|radio\s+edit|tv\s+size|bonus\s+track|explicit|clean|reprise|part\s*\d+|pt\.?\s*\d+|(?:feat\.?|ft\.?|featuring)\s+.+|(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?(?:\s+ver(?:sion)?)?|(?:album|single|original|short|full|extended|piano|orchestral)\s+(?:ver(?:sion)?\.?|edit|mix|cover)|ライブ.*|ライヴ.*|现场.*|現場.*|翻唱.*|カバー.*|伴奏.*)|(?:[^\s-]+\s+){1,2}(?:remix|rmx|cover|version|ver\.?|edit|mix|remaster(?:ed)?|instrumental|karaoke|unplugged))$/i
const BRACKETS = /\(([^()]+)\)|\[([^\[\]]+)\]|【([^【】]+)】|（([^（）]+)）|［([^［］]+)］/g

/** Normalize text `s` for Unicode-safe comparison while preserving Japanese kana voicing. */
const norm = (s: string): string =>
  s
    .normalize('NFKC')
    .replace(/[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]+/g, (w) =>
      w.normalize('NFD').replace(/[\u0300-\u036f]/g, ''),
    )
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
/** Strip Topic/channel/VEVO suffixes and normalize whitespace in artist `s`. */
const cleanArtist = (s: string): string =>
  s
    .replace(/[\s\u3000]+/g, ' ')
    .trim()
    .replace(TOPIC_END, '')
    .replace(
      /\s*(?:[-–—―－|]\s*)?(?:(?:official\s+)?(?:youtube\s+)?channel|official\s+music|公式(?:チャンネル)?|官方[频頻]道)\s*$/i,
      '',
    )
    .replace(/(.{2,})\s*vevo$/i, '$1')
    .trim()
/** Return Dice token similarity in [0, 1] between normalized strings `a` and `b`. */
function dice(a: string, b: string): number {
  const ta = a.match(/[a-z0-9]+|[^\sa-z0-9]/gu) ?? []
  const tb = b.match(/[a-z0-9]+|[^\sa-z0-9]/gu) ?? []
  const counts = new Map<string, number>()
  for (const t of ta) counts.set(t, (counts.get(t) ?? 0) + 1)
  let hit = 0
  for (const t of tb) {
    const remaining = counts.get(t) ?? 0
    if (!remaining) continue
    counts.set(t, remaining - 1)
    hit++
  }
  return ta.length && tb.length ? (2 * hit) / (ta.length + tb.length) : 0
}
/** Parse `title`, `artist`, and optional `album` into normalized keys and version flags. */
function parseTrack(title: string, artist: string, album = '') {
  const extra: string[] = [],
    versions: string[] = []
  let live =
      /\b(?:live\s+(?:at|in|from|on|@|album|version)|in\s+concert|unplugged)\b|[(\[-]\s*live\b|\blive\s*[\])]|^live$|ライブ|ライヴ|现场|現場/i.test(
        album,
      ),
    remix = REMIX_CORE.test(album)
  let cover =
    COVER_CORE.test(album) ||
    /\b(?:covers|cover\s+(?:album|version|sessions?))\b|[(\[-]\s*cover\b/i.test(album) ||
    /\b(?:karaoke|tribute|cover\s+band)\b/i.test(artist)
  /** Record recognized version and guest credits from one title segment. */
  const consume = (seg: string): boolean => {
    const t = seg.trim(),
      guest = /^(?:feat\.?|ft\.?|featuring)\s+(.+)$/i.exec(t)?.[1]
    if (guest) {
      extra.push(guest)
      return true
    }
    if (
      /^(?:(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?(?:\s+(?:version|ver\.?|edition))?|(?:album|single|original)\s+(?:version|ver\.?|mix)|explicit|clean|stereo|mono|bonus\s+track|deluxe(?:\s+edition)?)$/i.test(
        t,
      )
    )
      return true
    const c = COVER_CORE.test(t) || /\bcover\b/i.test(t),
      r = REMIX_CORE.test(t) || /\b(?:rework|vip|flip|dub|8d|reverb|mix)\b/i.test(t)
    const l = /\b(?:live|unplugged|concert)\b|ライブ|ライヴ|现场|現場/i.test(t),
      v =
        /\b(?:acoustic|piano|orchestral|symphonic|stripped|demo|edit|extended|short|full|tv\s+size|version|ver\.?|reprise|a\s*cappella|ballad|english|japanese|korean|chinese|spanish|french|alt(?:ernate)?)\b|アコースティック|不插[电電]|版|バージョン/i.test(
          t,
        )
    if (!c && !r && !l && !v) return false
    cover ||= c
    remix ||= r
    live ||= l
    const nv = norm(t)
      .replace(/\b(?:version|ver)\b/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (nv) versions.push(nv)
    return true
  }
  let base = title.replace(BRACKETS, (m, a?: string, b?: string, c?: string, d?: string, e?: string) =>
    consume(a ?? b ?? c ?? d ?? e ?? '') ? ' ' : m,
  )
  for (let m: RegExpExecArray | null; (m = /\s+[-–—―－]\s+([^-–—―－]+)$/.exec(base)) && consume(m[1] ?? '');)
    base = base.slice(0, m.index)
  base = base.replace(/\s+(?:feat\.?|ft\.?|featuring)\s+(.+)$/i, (_, g: string) => {
    extra.push(g)
    return ''
  }).trim()
  cover ||=
    COVER_CORE.test(base) ||
    /\b(?:(?:piano|acoustic|vocal|guitar|band)\s+cover|cover\s+(?:by|ver|version))\b|\bcover$/i.test(base)
  remix ||= REMIX_CORE.test(base)
  live ||= /ライブ|ライヴ|现场版?|現場版?/.test(base)
  if (
    /\bacoustic\b|アコースティック|不插[电電]/i.test(album) &&
    !versions.some((v) => /acoustic|アコースティック|不插/.test(v))
  )
    versions.push('acoustic')
  const ca = cleanArtist(artist),
    unknownArtist =
      !ca ||
      /^(?:unknown(?:\s+artist)?|various(?:\s+artists)?|v\.?a\.?|n\/?a|none|untitled|未知(?:歌手|艺[术術]家)?|不明|アーティスト不明)$/i.test(
        ca,
      )
  const artists = unknownArtist
    ? []
    : Array.from(
        new Set(
          [ca, ...extra]
            .flatMap((a) => a.split(/\s*(?:\b(?:feat|ft|featuring)\b\.?|,|&|\band\b|×|、)\s*|\s+[+/]\s+/i))
            .map((a) => norm(a).replace(/^the\s+(?=\S)/, ''))
            .filter(Boolean),
        ),
      ).sort()
  return {
    base: norm(base),
    rawTitle: norm(title),
    aliases: base
      .split(/\s+\/\s+/)
      .map(norm)
      .filter(Boolean),
    artists,
    rawArtist: norm(ca),
    unknownArtist,
    versions: Array.from(new Set(versions)).sort(),
    live,
    cover,
    remix,
  }
}
/** Infer clean `{ title, artist }` from a media filename or video `label` and optional `artist`. */
export function inferSong(label: string, artist?: string): { title: string; artist: string } {
  const isTopic = TOPIC_END.test(artist ?? ''),
    given = cleanArtist(artist ?? ''),
    ext = /\.(?:mp3|m4a|flac|wav|ogg|opus|aac|wma|mp4|webm|mkv|mov|avi|aiff?|alac)$/i
  /** Strip quotation marks around one title while keeping a version suffix. */
  const unwrap = (t: string) =>
    t
      .trim()
      .replace(/^[「『《【"]([^」』》】"]+)[」』》】"](\s*[([（［].*)?$/, '$1$2')
      .trim()
  let s = label.trim()
  if (/^[a-z]:[\\/]|^\\\\|^\.\.?[\\/]|^\/|\\/i.test(s) || ext.test(s)) {
    s = s
      .replace(/[\\/]+$/, '')
      .replace(/^.*[\\/]/, '')
      .replace(ext, '')
      .replace(/^(?:\d{1,2}[.-]\d{1,2}\s+[-._]?\s*|\d{1,2}(?:[.)]\s+|_+|\s*-\s+)|0\d\s+)(?=\S)/, '')
    if (!/\s/.test(s) && s.includes('_')) s = s.replace(/_+/g, ' ')
  }
  const b = s
    .replace(/\s*[-–—―－]\s*(?:topic|トピック|主题|主題)(?=\s*[-–—―－]\s|$)/gi, '')
    .replace(BRACKETS, (m, x?: string, y?: string, z?: string, u?: string, v?: string) => {
      const inner = x ?? y ?? z ?? u ?? v ?? '',
        rest = inner
          .replace(
            /\b(?:official\s+(?:(?:music|lyrics?)\s+video|video|audio|m\/?v|pv|visuali[sz]er)|(?:music|lyrics?)\s+video|w(?:ith|\/)\s*lyrics|color\s+coded|eng\s+subs?|visuali[sz]er|m\/?v|pv|hd|hq|uhd|[48]k|1080p|720p|60fps|hi-res|lossless)\b|公式(?:mv|pv|ビデオ|動画|映像|音源|ミュージックビデオ)?|官方(?:(?:完整版?)?mv|视频|視頻|音频|音頻|歌词版?|歌詞版?|完整版|版)?|リリックビデオ|歌詞付(?:き)?|动态歌词|動態歌詞|歌词版?|歌詞版?|高音[质質]|高[画畫][质質]|高清|超清|[无無][损損]|中[日文]?字幕|中字/gi,
            '',
          )
          .replace(/^[\s\-–—|/•·:+&,]+|[\s\-–—|/•·:+&,]+$/g, '')
      return !rest ||
        /^[\s\-–—|/•·:+&,]*\b(?:official|lyrics?|video|audio|subs?|subbed|cc|vevo|topic)\b(?:[\s\-–—|/•·:+&,]+\b(?:official|lyrics?|video|audio|subs?|subbed|cc|vevo|topic)\b)*[\s\-–—|/•·:+&,]*$/i.test(
          rest,
        )
        ? ''
        : rest === inner.trim()
          ? m
          : `${m.charAt(0)}${rest}${m.slice(-1)}`
    })
  s = (
    b
      .replace(
        /(?:\s*[-–—|/:•·]?\s*(?:\b(?:official\s+(?:(?:music|lyrics?)\s+video|video|audio|m\/?v|pv|visuali[sz]er)|(?:music|lyrics?)\s+video|m\/?v|hd|hq|uhd|[48]k|1080p|720p)\b|公式(?:mv|pv|ミュージックビデオ)?|官方(?:(?:完整版?)?mv|视频|視頻|音频|音頻|歌词版?|歌詞版?|版)?))+$/i,
        '',
      )
      .trim() || b.trim()
  )
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/^\s*[-–—―－|]+\s+|\s+[-–—―－|]+\s*$/g, '')
    .trim()
  const sep = /\s+[-–—―－]\s+|(?<=[^\d\s])\s*[—―－]\s*(?=[^\d\s])/.exec(s)
  if (sep) {
    const left = cleanArtist(s.slice(0, sep.index)),
      right = unwrap(s.slice(sep.index + sep[0].length))
    if (left && right && !VER_SUFFIX.test(right)) {
      if (given && norm(right) === norm(given)) return { title: unwrap(left), artist: given }
      if (!isTopic || norm(left) === norm(given)) return { title: right, artist: left }
    }
  }
  const cjk = /^(.+?)\s*[「『《【]([^」』》】]+)[」』》】]\s*(.*)$/.exec(s),
    ca = cjk?.[1],
    ct = cjk?.[2]
  if (ca && ct && !VER_SUFFIX.test(ct)) {
    const left = cleanArtist(ca.replace(/\s+(?:m\/?v|pv|official)$/i, ''))
    if (left && (!isTopic || norm(left) === norm(given)))
      return { title: `${ct} ${cjk?.[3] ?? ''}`.replace(/\s+/g, ' ').trim(), artist: left }
  }
  return { title: unwrap(s), artist: given }
}
/** Rank `candidates` for `query` by artist, title, version, duration, and sync; set `automatic` only when confident. */
export function rankLyrics<T extends LyricCandidate>(
  query: LyricQuery,
  candidates: T[],
): { matches: T[]; automatic?: number } {
  const q = parseTrack(query.title, query.artist),
    qDur = Number.isFinite(query.duration) && query.duration > 0 ? query.duration : 0
  const tol = qDur ? Math.min(4, Math.max(2, qDur * 0.01)) : 0,
    cjk = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u
  /** Match a bilingual credit with its single-script equivalent in either language. */
  const bilingual = (m: string, s: string) =>
    cjk.test(m) &&
    /[a-z]/.test(m) &&
    !(cjk.test(s) && /[a-z]/.test(s)) &&
    [
      m.replace(/[a-z0-9\s]+/g, ' ').trim(),
      m
        .replace(/[^a-z0-9\s]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^the\s+(?=\S)/, ''),
    ].includes(s.replace(/^the\s+(?=\S)/, ''))
  const scored = candidates
    .map((cand) => {
      const c = parseTrack(cand.trackName, cand.artistName, cand.albumName),
        cDur = Number.isFinite(cand.duration) && cand.duration > 0 ? cand.duration : 0
      const exactTitle =
        q.base !== '' && c.base !== '' && (q.base === c.base || q.aliases.some((a) => c.aliases.includes(a)))
      const exactArtist =
        !q.unknownArtist &&
        !c.unknownArtist &&
        ((q.artists.length > 0 &&
          q.artists.length === c.artists.length &&
          q.artists.every((a, i) => a === c.artists[i])) ||
          (q.artists.length === 1 &&
            c.artists.length === 1 &&
            (bilingual(q.rawArtist, c.rawArtist) || bilingual(c.rawArtist, q.rawArtist))))
      const sameVer =
        q.live === c.live &&
        q.cover === c.cover &&
        q.remix === c.remix &&
        q.versions.length === c.versions.length &&
        q.versions.every((v, i) => v === c.versions[i])
      const diff = qDur && cDur ? Math.abs(qDur - cDur) : Infinity,
        nearDur = diff <= tol + 1e-6,
        aSim = dice(q.rawArtist, c.rawArtist)
      const score =
        (exactTitle ? 60 : 35 * dice(q.base, c.base)) +
        (q.unknownArtist ? 0 : exactArtist ? 40 : c.unknownArtist || !aSim ? -15 : 20 * aSim) +
        (sameVer ? 15 : -15) +
        (exactTitle && q.rawTitle === c.rawTitle ? 1 : 0) +
        (!qDur || !cDur ? 0 : nearDur ? 15 - 3 * (diff / tol) : Math.max(-10, 6 - (diff - tol) * 0.5)) +
        (cand.timing === 'word' ? 10 : cand.timing === 'line' ? 6 : 0)
      return {
        cand,
        score,
        ok:
          exactTitle &&
          exactArtist &&
          sameVer &&
          !q.cover &&
          !c.cover &&
          !q.remix &&
          !c.remix &&
          nearDur &&
          cand.timing !== 'plain',
      }
    })
    .sort((a, b) => b.score - a.score)
  const matches = scored.map((s) => s.cand),
    top = scored[0]
  return top?.ok ? { matches, automatic: top.cand.id } : { matches }
}
