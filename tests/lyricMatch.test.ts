import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { inferSong, rankLyrics } from '../src/lyricMatch'
import type { LyricCandidate } from '../src/types'

/** Create a test lyric candidate with invented default fields overridden by `overrides`. */
function makeCandidate(overrides: Partial<LyricCandidate> & Pick<LyricCandidate, 'id'>): LyricCandidate {
  return {
    trackName: 'Neon Rain',
    artistName: 'Silver Pines',
    albumName: 'Glass Horizon',
    duration: 210,
    timing: 'line',
    ...overrides,
  }
}

describe('inferSong', () => {
  it('parses Windows drive, UNC, and underscored media filenames without leaking paths', () => {
    assert.deepEqual(
      inferSong('C:\\Audio\\Library\\01 - Silver Pines - Neon Rain (Official Music Video) [HD].mp3'),
      { title: 'Neon Rain', artist: 'Silver Pines' },
    )
    assert.deepEqual(inferSong('D:\\Media\\02_Velvet_Compass_-_Sunset_Road.flac'), {
      title: 'Sunset Road',
      artist: 'Velvet Compass',
    })
    assert.deepEqual(inferSong('\\\\MediaHost\\Songs\\04. Paper Lanterns (Acoustic).wav', 'Amber Kite'), {
      title: 'Paper Lanterns (Acoustic)',
      artist: 'Amber Kite',
    })
    const noExt = inferSong('C:\\Archive\\Drafts\\UnlabeledTrack')
    assert.deepEqual(noExt, { title: 'UnlabeledTrack', artist: '' })
    assert.ok(!noExt.title.includes('Archive') && !noExt.artist.includes('Drafts'))
  })

  it('cleans YouTube noise tags while preserving meaningful title text and version markers', () => {
    assert.deepEqual(inferSong('Silver Pines - Neon Rain (Official Music Video) [HD]'), {
      title: 'Neon Rain',
      artist: 'Silver Pines',
    })
    assert.deepEqual(inferSong('Silver Pines - Neon Rain (Live - Official Video) | 4K'), {
      title: 'Neon Rain (Live)',
      artist: 'Silver Pines',
    })
    assert.deepEqual(inferSong('Silver Pines - Neon Rain (Club Remix) [Official Audio]', 'Echo Foundry'), {
      title: 'Neon Rain (Club Remix)',
      artist: 'Silver Pines',
    })
    assert.deepEqual(inferSong("Silver Pines - (Don't You) Wait [HD]"), {
      title: "(Don't You) Wait",
      artist: 'Silver Pines',
    })
    assert.deepEqual(inferSong('Silver Pines - Radio Video'), {
      title: 'Radio Video',
      artist: 'Silver Pines',
    })
    assert.deepEqual(inferSong('K/D - Step-by-Step (TV Size) [Official MV]'), {
      title: 'Step-by-Step (TV Size)',
      artist: 'K/D',
    })
  })

  it('handles Topic channels, duplicate/reversed artist labels, and dash version suffixes', () => {
    assert.deepEqual(inferSong('Neon Rain (Official Audio)', 'Silver Pines - Topic'), {
      title: 'Neon Rain',
      artist: 'Silver Pines',
    })
    assert.deepEqual(inferSong('Neon Rain - 2023 Remaster', 'Silver Pines - Topic'), {
      title: 'Neon Rain - 2023 Remaster',
      artist: 'Silver Pines',
    })
    assert.deepEqual(inferSong('Silver Pines - Neon Rain', 'Silver Pines - Topic'), {
      title: 'Neon Rain',
      artist: 'Silver Pines',
    })
    assert.deepEqual(inferSong('Neon Rain - Silver Pines', 'Silver Pines'), {
      title: 'Neon Rain',
      artist: 'Silver Pines',
    })
  })

  it('parses Chinese and Japanese titles, quotes, fullwidth spacing, and CJK tags', () => {
    assert.deepEqual(inferSong('蒼井ハルカ「風の記憶」 Official Music Video'), {
      title: '風の記憶',
      artist: '蒼井ハルカ',
    })
    assert.deepEqual(inferSong('【公式】蒼井ハルカ　-　風の記憶 (ライブ) [1080p]'), {
      title: '風の記憶 (ライブ)',
      artist: '蒼井ハルカ',
    })
    assert.deepEqual(inferSong('風の記憶', '蒼井ハルカ - トピック'), {
      title: '風の記憶',
      artist: '蒼井ハルカ',
    })
    assert.deepEqual(inferSong('林海风－月光海岸（官方MV）'), { title: '月光海岸', artist: '林海风' })
    assert.deepEqual(inferSong('林海风《月光海岸》(Live) 官方MV'), {
      title: '月光海岸 (Live)',
      artist: '林海风',
    })
    assert.deepEqual(inferSong('月光海岸', '林海风 - 主题'), { title: '月光海岸', artist: '林海风' })
  })
})

describe('rankLyrics', () => {
  it('keeps ft inside an artist name distinct from a guest credit', () => {
    const q = { title: 'Neon Rain', artist: 'Swift', duration: 210 }
    assert.equal(rankLyrics(q, [makeCandidate({id:8,artistName:'Swi'})]).automatic, undefined)
  })
  it('auto-selects confident normalized matches, prefers word sync, and preserves alternatives', () => {
    const input = [
      makeCandidate({ id: 1, albumName: 'Glass Horizon', duration: 210, timing: 'plain' }),
      makeCandidate({ id: 2, albumName: 'Glass Horizon', duration: 210, timing: 'line' }),
      makeCandidate({ id: 3, albumName: 'Glass Horizon (Deluxe)', duration: 210.4, timing: 'word' }),
      makeCandidate({
        id: 4,
        trackName: 'Neon Rain (Live)',
        albumName: 'Harbor Tour',
        duration: 210,
        timing: 'word',
      }),
    ]
    const snapshot = input.map((c) => c.id)
    const res = rankLyrics({ title: 'Neon Rain', artist: 'The Silver Pines - Topic', duration: 210 }, input)
    assert.equal(res.automatic, 3)
    assert.deepEqual(
      res.matches.map((c) => c.id),
      [3, 2, 1, 4],
    )
    assert.deepEqual(
      input.map((c) => c.id),
      snapshot,
    )
  })

  it('normalizes accents, punctuation, featured artists, remasters, and zero ids', () => {
    const res = rankLyrics(
      { title: 'Café Nocturne (feat. Kai Mercer)', artist: 'Élodie Marceau', duration: 185 },
      [
        makeCandidate({
          id: 0,
          trackName: 'Cafe Nocturne - 2024 Remaster',
          artistName: 'Elodie Marceau & Kai Mercer',
          duration: 185.8,
          timing: 'line',
        }),
      ],
    )
    assert.equal(res.automatic, 0)
  })

  it('allows near-equivalent albums with matching recording duration', () => {
    const res = rankLyrics({ title: 'Sunset Road', artist: 'Velvet Compass', duration: 240 }, [
      makeCandidate({
        id: 10,
        trackName: 'Sunset Road',
        artistName: 'Velvet Compass',
        albumName: 'First Light',
        duration: 240.5,
        timing: 'line',
      }),
      makeCandidate({
        id: 11,
        trackName: 'Sunset Road',
        artistName: 'Velvet Compass',
        albumName: 'Best of Velvet Compass',
        duration: 240,
        timing: 'line',
      }),
    ])
    assert.equal(res.automatic, 11)
    assert.deepEqual(
      res.matches.map((c) => c.id),
      [11, 10],
    )
  })

  it('enforces duration tolerance of max(2s, 1%) capped at 4s', () => {
    const shortOk = rankLyrics({ title: 'Neon Rain', artist: 'Silver Pines', duration: 120 }, [
      makeCandidate({ id: 1, duration: 122 }),
    ])
    const shortFar = rankLyrics({ title: 'Neon Rain', artist: 'Silver Pines', duration: 120 }, [
      makeCandidate({ id: 1, duration: 122.2 }),
    ])
    assert.equal(shortOk.automatic, 1)
    assert.equal(shortFar.automatic, undefined)

    const midOk = rankLyrics({ title: 'Neon Rain', artist: 'Silver Pines', duration: 300 }, [
      makeCandidate({ id: 2, duration: 303 }),
    ])
    const midFar = rankLyrics({ title: 'Neon Rain', artist: 'Silver Pines', duration: 300 }, [
      makeCandidate({ id: 2, duration: 303.2 }),
    ])
    assert.equal(midOk.automatic, 2)
    assert.equal(midFar.automatic, undefined)

    const longOk = rankLyrics({ title: 'Neon Rain', artist: 'Silver Pines', duration: 600 }, [
      makeCandidate({ id: 3, duration: 604 }),
    ])
    const longFar = rankLyrics({ title: 'Neon Rain', artist: 'Silver Pines', duration: 600 }, [
      makeCandidate({ id: 3, duration: 604.2 }),
    ])
    assert.equal(longOk.automatic, 3)
    assert.equal(longFar.automatic, undefined)
  })

  it('matches international metadata while preserving Japanese kana voicing', () => {
    const jp = rankLyrics({ title: '風の記憶 / Memory of Wind', artist: '蒼井ハルカ', duration: 230 }, [
      makeCandidate({
        id: 20,
        trackName: '風の記憶 (ライブ)',
        artistName: '蒼井ハルカ',
        albumName: 'ライブ',
        duration: 230,
        timing: 'word',
      }),
      makeCandidate({
        id: 21,
        trackName: '風の記憶',
        artistName: '蒼井ハルカ',
        albumName: '季節',
        duration: 230.5,
        timing: 'line',
      }),
    ])
    assert.equal(jp.automatic, 21)
    assert.equal(jp.matches.length, 2)

    const dakuten = rankLyrics({ title: '風が吹く', artist: '蒼井ハルカ', duration: 200 }, [
      makeCandidate({
        id: 22,
        trackName: '風か吹く',
        artistName: '蒼井ハルカ',
        albumName: '空',
        duration: 200,
        timing: 'word',
      }),
    ])
    assert.equal(dakuten.automatic, undefined)

    const zh = rankLyrics({ title: '月光海岸', artist: '林海风 Lin Haifeng', duration: 220 }, [
      makeCandidate({
        id: 23,
        trackName: '月光海岸',
        artistName: '林海风',
        albumName: '夜色',
        duration: 220,
        timing: 'word',
      }),
    ])
    assert.equal(zh.automatic, 23)
  })

  it('never silently matches unknown artist, missing duration, or plain-only records', () => {
    for (const artist of ['', 'Unknown Artist', 'Various Artists', '未知歌手']) {
      const res = rankLyrics({ title: 'Neon Rain', artist, duration: 210 }, [
        makeCandidate({ id: 1, timing: 'word' }),
      ])
      assert.equal(res.automatic, undefined)
      assert.equal(res.matches.length, 1)
    }
    for (const duration of [0, -5, Number.NaN]) {
      const res = rankLyrics({ title: 'Neon Rain', artist: 'Silver Pines', duration }, [
        makeCandidate({ id: 1, timing: 'word' }),
      ])
      assert.equal(res.automatic, undefined)
    }
    assert.equal(
      rankLyrics({ title: 'Neon Rain', artist: 'Silver Pines', duration: 210 }, [
        makeCandidate({ id: 1, duration: 0, timing: 'word' }),
      ]).automatic,
      undefined,
    )
    assert.equal(
      rankLyrics({ title: 'Neon Rain', artist: 'Silver Pines', duration: 210 }, [
        makeCandidate({ id: 1, timing: 'plain' }),
      ]).automatic,
      undefined,
    )
    assert.deepEqual(rankLyrics({ title: 'Neon Rain', artist: 'Silver Pines', duration: 210 }, []), {
      matches: [],
    })
  })

  it('never silently matches covers, remixes, live vs studio, or version mismatches', () => {
    const base = { title: 'Neon Rain', artist: 'Silver Pines', duration: 210 }
    const blocked: LyricCandidate[] = [
      makeCandidate({ id: 30, trackName: 'Neon Rain (Piano Cover)', timing: 'word' }),
      makeCandidate({ id: 31, albumName: 'Acoustic Covers', timing: 'word' }),
      makeCandidate({ id: 32, trackName: 'Neon Rain (Club Remix)', timing: 'word' }),
      makeCandidate({ id: 33, trackName: 'Neon Rain (Slowed + Reverb)', timing: 'word' }),
      makeCandidate({ id: 34, trackName: 'Neon Rain (Live)', timing: 'word' }),
      makeCandidate({ id: 35, albumName: 'Live at Harbor Hall', timing: 'word' }),
      makeCandidate({ id: 36, trackName: 'Neon Rain (Acoustic)', timing: 'word' }),
      makeCandidate({ id: 37, trackName: 'Neon Rain (Instrumental)', timing: 'word' }),
      makeCandidate({ id: 38, trackName: 'Neon Rain (feat. Kai Mercer)', timing: 'word' }),
      makeCandidate({ id: 39, artistName: 'Echo Foundry', timing: 'word' }),
    ]
    for (const cand of blocked) {
      assert.equal(rankLyrics(base, [cand]).automatic, undefined, `candidate ${cand.id} must not auto-match`)
    }
    assert.equal(
      rankLyrics({ title: 'Neon Rain (Live)', artist: 'Silver Pines', duration: 210 }, [
        makeCandidate({ id: 40, timing: 'word' }),
      ]).automatic,
      undefined,
    )
    assert.equal(
      rankLyrics({ title: 'Neon Rain (Club Remix)', artist: 'Silver Pines', duration: 210 }, [
        makeCandidate({ id: 41, trackName: 'Neon Rain (Club Remix)', timing: 'word' }),
      ]).automatic,
      undefined,
    )
    assert.equal(
      rankLyrics({ title: 'Neon Rain (Cover)', artist: 'Silver Pines', duration: 210 }, [
        makeCandidate({ id: 42, trackName: 'Neon Rain (Cover)', timing: 'word' }),
      ]).automatic,
      undefined,
    )
    assert.equal(
      rankLyrics({ title: 'Cover Me', artist: 'Silver Pines', duration: 210 }, [
        makeCandidate({ id: 43, trackName: 'Cover Me', timing: 'word' }),
      ]).automatic,
      43,
    )
    assert.equal(
      rankLyrics({ title: 'Live Forever', artist: 'Silver Pines', duration: 210 }, [
        makeCandidate({ id: 44, trackName: 'Live Forever', timing: 'word' }),
      ]).automatic,
      44,
    )
  })

  it('prefers complete, phrase-segmented timed lyrics with break markers over truncated merged-line sheets', () => {
    const truncated = Array.from({ length: 20 }, (_, i) => {
      const t = 35 + i * 7 + (i >= 15 ? 90 : 0)
      const mm = String(Math.floor(t / 60)).padStart(2, '0')
      const ss = (t % 60).toFixed(2).padStart(5, '0')
      return `[${mm}:${ss}] 讓我將妳心兒摘下 試著將它慢慢溶化`
    }).join('\n')
    const completeLines: string[] = []
    for (let i = 0; i < 52; i++) {
      const t = 35 + i * 4.5 + (i >= 26 ? 30 : 0)
      const mm = String(Math.floor(t / 60)).padStart(2, '0')
      const ss = (t % 60).toFixed(2).padStart(5, '0')
      if (i === 26) completeLines.push('[02:30.50] ')
      completeLines.push(`[${mm}:${ss}] 讓我將妳心兒摘下`)
    }
    const res = rankLyrics({ title: '挪威的森林', artist: '伍佰 & China Blue', duration: 391 }, [
      makeCandidate({ id: 8032669, trackName: '挪威的森林', artistName: '伍佰 & China Blue', duration: 391, timing: 'line', lyrics: truncated }),
      makeCandidate({ id: 8253133, trackName: '挪威的森林', artistName: '伍佰 & China Blue', duration: 391, timing: 'line', lyrics: completeLines.join('\n') }),
    ])
    assert.equal(res.automatic, 8253133)

    // True word-synced records still outrank line-synced records.
    const wordBeatsLine = rankLyrics({ title: '挪威的森林', artist: '伍佰 & China Blue', duration: 391 }, [
      makeCandidate({ id: 8253133, trackName: '挪威的森林', artistName: '伍佰 & China Blue', duration: 391, timing: 'line', lyrics: completeLines.join('\n') }),
      makeCandidate({ id: 9999999, trackName: '挪威的森林', artistName: '伍佰 & China Blue', duration: 391, timing: 'word', lyrics: truncated }),
    ])
    assert.equal(wordBeatsLine.automatic, 9999999)
  })

  it('matches Simplified and Traditional Chinese titles and artists while keeping Japanese kana voicing distinct', () => {
    const simpToTrad = rankLyrics({ title: '爱情的尽头', artist: '伍佰', duration: 365 }, [
      makeCandidate({ id: 501, trackName: '愛情的盡頭', artistName: '伍佰', duration: 365, timing: 'line' }),
    ])
    assert.equal(simpToTrad.automatic, 501)

    const artistFold = rankLyrics({ title: '吻别', artist: '张学友', duration: 304 }, [
      makeCandidate({ id: 502, trackName: '吻別', artistName: '張學友', duration: 304, timing: 'line' }),
    ])
    assert.equal(artistFold.automatic, 502)
  })
})
