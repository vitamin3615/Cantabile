import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findLyrics, videoDetails } from '../desktop/lyrics'
import { fromHit } from '../src/lyrics'
import { demo } from '../src/demo'

const version='1.2.0'
const item={id:17,trackName:'Open Skies',artistName:'Ember Hill',albumName:'Dusk',duration:48,
  hasWordSync:true,syncedLyrics:'[00:02] Day breaks\n[00:06] Light rises',
  lyricsfile:"version: '1.0'\nlines:\n  - text: Day breaks\n    start_ms: 2000\n    end_ms: 4800\n    words:\n      - text: 'Day '\n        start_ms: 2000\n      - text: breaks\n        start_ms: 2600\n  - text: Light rises\n    start_ms: 6000\n    end_ms: 9000"}

test('lookup requests only artist and title, identifies itself, parses real YAML fields and caches recent results',async t=>{
  const request=t.mock.method(globalThis,'fetch',async (url:string,options:RequestInit)=>{
    const u=new URL(url)
    assert.equal(u.origin+u.pathname,'https://lrclib.net/api/search')
    assert.deepEqual([...u.searchParams],[['track_name','Open Skies'],['artist_name','Ember Hill']])
    assert.match(new Headers(options.headers).get('user-agent')!,/Cantabile\/1.2.0/)
    assert.equal(options.body,undefined)
    assert.equal(options.redirect,'error')
    assert.ok(options.signal)
    return Response.json([item,{...item,id:2,instrumental:true},null,{id:3}])
  })
  const hits=await findLyrics('Open Skies','Ember Hill',version)
  assert.equal(hits.length,1)
  assert.equal(hits[0].timing,'word')
  const phrases=fromHit(demo,hits[0])
  assert.deepEqual(phrases[0].words,[{text:'Day ',start:2,end:2.6},{text:'breaks',start:2.6,end:4.8}])
  assert.equal(phrases[1].end,9)
  assert.deepEqual(await findLyrics('Open Skies','Ember Hill',version),hits)
  assert.equal(request.mock.callCount(),1)
})

test('missing search results allow one combined query, bad word cues fall back to LRC',async t=>{
  const request=t.mock.method(globalThis,'fetch',async (url:string)=>{
    if (!new URL(url).searchParams.has('q')) return Response.json([])
    return Response.json([{...item,lyricsfile:'invalid: ['},{...item,id:18,syncedLyrics:'',lyricsfile:'',plainLyrics:'Morning light'}])
  })
  const hits=await findLyrics('Studio version','Ember Hill',version)
  assert.deepEqual(hits.map(h=>h.timing),['line','plain'])
  assert.equal(request.mock.callCount(),2)
})

test('video details only use valid public IDs at the YouTube oEmbed endpoint',async t=>{
  const request=t.mock.method(globalThis,'fetch',async (url:string)=>{
    const u=new URL(url)
    assert.equal(u.origin+u.pathname,'https://www.youtube.com/oembed')
    assert.equal(u.searchParams.get('url'),'https://www.youtube.com/watch?v=M7lc1UVf-VE')
    return Response.json({title:'Day',author_name:'Ember Hill'})
  })
  await assert.rejects(videoDetails('invalid-id'),/Invalid video ID/)
  assert.deepEqual(await videoDetails('M7lc1UVf-VE'),{title:'Day',artist:'Ember Hill'})
  assert.equal(request.mock.callCount(),1)
})

test('unavailable catalog and non-JSON responses give actionable errors',async t=>{
  const request=t.mock.method(globalThis,'fetch',async()=>new Response('<html>offline</html>'))
  await assert.rejects(findLyrics('','',version),/title/)
  await assert.rejects(findLyrics('First','',version),/LRCLIB/)
  request.mock.mockImplementation(async()=>{throw new TypeError('fetch failed')})
  await assert.rejects(findLyrics('Second','',version),/connection/)
})

test('rate limit applies to later requests for other songs even if the response is not JSON',async t=>{
  const request=t.mock.method(globalThis,'fetch',async()=>new Response('slow down',{status:429,headers:{'retry-after':'90'}}))
  await assert.rejects(findLyrics('One','',version),/busy/)
  await assert.rejects(findLyrics('Two','',version),/busy/)
  assert.equal(request.mock.callCount(),1)
})
