import { describe, expect, it, vi } from 'vitest';
import { EgoSearch } from '../src/search.ts';
import { isAllowedSearchAddress, type SearchRequest } from '../src/search-http.ts';
import { DEFAULT_SEARCH_SETTINGS, SEARCH_SECRETS, validateSearchSettings } from '../src/search-settings.ts';

const moegirl = 'zh.moegirl.org.cn';
const tavily = 'api.tavily.com';
const deepseek = 'api.deepseek.com';
const query = '不要停下来啊';
const wikiHit = { pageid: 42, title: '不要停下来啊', snippet: '<span class="searchmatch">不要停下来啊</span>' };
const pageUrl = 'https://zh.moegirl.org.cn/Example';
const wikiResult = { query: { search: [wikiHit] } };
const wikiPage = { query: { pages: [{ pageid: 42, fullurl: pageUrl, extract: '用来调侃角色继续行动的名场面。该台词出自某部动画。' }] } };
const clean = () => structuredClone(DEFAULT_SEARCH_SETTINGS);
const keyByName = (name: string) => name === SEARCH_SECRETS.tavily ? 'test-tavily' : 'test-deepseek';

describe('public search', () => {
  it('stops at a supported wiki explanation and includes the linked excerpt', async () => {
    const request = vi.fn<SearchRequest>(async url => url.searchParams.has('list') ? wikiResult : wikiPage);
    const search = new EgoSearch({ settings: clean, request, secret: keyByName });
    const outcome = await search.search({ query, mode: 'meme' }, AbortSignal.timeout(1000));
    expect(outcome).toMatchObject({
      status: 'available',
      meme: { title: query, url: pageUrl, meaningAndUsage: '用来调侃角色继续行动的名场面。', originEvidence: '该台词出自某部动画。' },
      attempts: [{ id: 'moegirl', status: 'matched' }],
    });
    expect(request.mock.calls.map(([url]) => url.hostname)).toEqual([moegirl, moegirl]);
    expect(request.mock.calls[0][1].key).toBeUndefined();
  });

  it('uses both fallbacks for a weak wiki hit and rate-limited Tavily', async () => {
    const settings = clean();
    settings.preferredDomains = ['community.example.org'];
    const request = vi.fn<SearchRequest>(async url => {
      if (url.hostname === moegirl) return url.searchParams.has('list') ? wikiResult : { query: { pages: [] } };
      if (url.hostname === tavily) throw new Error('HTTP 429');
      return { results: [{ title: query, url: 'https://community.example.org/quote', summary: `${query}源自一部动画。` }] };
    });
    const search = new EgoSearch({ settings: () => settings, request, secret: keyByName });
    const outcome = await search.search({ query, mode: 'meme' }, AbortSignal.timeout(1000));
    expect(outcome).toMatchObject({
      status: 'available', source: 'DeepSeek',
      attempts: [{ id: 'moegirl', status: 'weak' }, { id: 'tavily', status: 'error', reason: 'HTTP 429' }, { id: 'deepseek', status: 'matched' }],
    });
    expect(request.mock.calls[2][1]).toMatchObject({
      key: 'test-tavily', body: { include_domains: settings.preferredDomains, include_domains_mode: 'prefer' },
    });
    expect(request.mock.calls[3][1]).toMatchObject({ key: 'test-deepseek', body: { need_content: true } });
    expect(JSON.stringify(outcome)).not.toContain('test-deepseek');
  });

  it('uses anonymous OpenSearch and article excerpts when a Wiki restricts its Action API', async () => {
    const request = vi.fn<SearchRequest>(async (url, options) => {
      if (options.response === 'html') return '<div class="mw-parser-output"><p><script>这是脚本</script></p><p>这句台词出自动画。</p><p>通常指主角的名场景。</p></div>';
      if (url.searchParams.get('action') === 'opensearch') {
        return [query, [query, 'External link'], ['', ''], [pageUrl, 'https://example.org/other']];
      }
      return { error: { code: 'action-notallowed' } };
    });
    const search = new EgoSearch({ settings: clean, request });
    const outcome = await search.search({ query, mode: 'meme' }, AbortSignal.timeout(1000));
    expect(outcome).toMatchObject({
      status: 'available',
      meme: { url: pageUrl, meaningAndUsage: '通常指主角的名场景。', originEvidence: '这句台词出自动画。' },
    });
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls.every(([url]) => url.hostname === moegirl)).toBe(true);
  });

  it('uses the saved order, applies it on the next call, and skips unconfigured sources', async () => {
    const settings = clean();
    const request = vi.fn<SearchRequest>(async () => ({ results: [{ title: 'Example', url: 'https://example.org/1', content: 'A result' }] }));
    const search = new EgoSearch({ settings: () => settings, request, secret: keyByName });
    const signal = AbortSignal.timeout(1000);
    expect(await search.search({ query }, signal)).toMatchObject({ source: 'Tavily' });
    expect(request.mock.calls[0][0].hostname).toBe(tavily);
    const [first, second, third] = settings.sources;
    settings.sources = [{ ...second, enabled: false }, first, third];
    expect(await search.search({ query }, signal)).toMatchObject({ source: 'DeepSeek', attempts: [{ id: 'tavily', status: 'skipped' }, { id: 'deepseek', status: 'matched' }] });
    const noKeys = new EgoSearch({ settings: clean, request });
    expect(await noKeys.search({ query }, signal)).toMatchObject({
      status: 'unavailable', attempts: [{ id: 'tavily', status: 'skipped' }, { id: 'deepseek', status: 'skipped' }],
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('starts web providers concurrently and deduplicates links with both attributions', async () => {
    const settings = clean();
    settings.parallelWeb = true;
    const request = vi.fn<SearchRequest>(async url => {
      if (url.hostname === tavily) {
        return { results: [
          { title: 'Shared', url: 'https://example.org/shared#tavily' },
          { title: 'Tavily only', url: 'https://example.org/tavily' },
        ] };
      }
      return { results: [
        { title: 'DeepSeek only', url: 'https://example.org/deepseek' },
        { title: 'Shared copy', url: 'https://example.org/shared#deepseek' },
      ] };
    });
    const search = new EgoSearch({ settings: () => settings, request, secret: keyByName });
    const pending = search.search({ query }, AbortSignal.timeout(1000));
    expect(request.mock.calls.map(([url]) => url.hostname)).toEqual([tavily, deepseek]);
    expect(await pending).toMatchObject({
      status: 'available', mode: 'web',
      results: [
        { title: 'Shared', sources: ['Tavily', 'DeepSeek'] },
        { title: 'DeepSeek only', sources: ['DeepSeek'] },
        { title: 'Tavily only', sources: ['Tavily'] },
      ],
      attempts: [{ id: 'tavily', status: 'matched' }, { id: 'deepseek', status: 'matched' }],
    });
  });

  it('keeps partial parallel results and limits a named source to its own request', async () => {
    const settings = clean();
    settings.parallelWeb = true;
    const request = vi.fn<SearchRequest>(async url => {
      if (url.hostname === tavily) throw new Error('HTTP 429');
      return { results: [{ title: 'DeepSeek only', url: 'https://example.org/deepseek' }] };
    });
    const search = new EgoSearch({ settings: () => settings, request, secret: keyByName });
    const signal = AbortSignal.timeout(1000);
    expect(await search.search({ query }, signal)).toMatchObject({
      status: 'available', source: 'DeepSeek', attempts: [{ status: 'error', reason: 'HTTP 429' }, { status: 'matched' }],
    });
    request.mockClear();
    expect(await search.search({ query, source: 'deepseek' }, signal)).toMatchObject({
      source: 'DeepSeek', attempts: [{ id: 'deepseek', status: 'matched' }],
    });
    expect(request.mock.calls.map(([url]) => url.hostname)).toEqual([deepseek]);
  });

  it('adds linked Tieba examples to a strong wiki explanation only when usage is requested', async () => {
    const settings = clean();
    settings.parallelWeb = true;
    const request = vi.fn<SearchRequest>(async url => {
      if (url.hostname === moegirl) return url.searchParams.has('list') ? wikiResult : wikiPage;
      expect(url.searchParams.get('word')).toBe(query);
      return { no: 0, data: { post_list: [
        { tid: '27', title: '群里聊番剧', content: '赢了别停，<em>不要停下来啊</em>！' },
        { tid: '28', title: '无关讨论', content: '另一部动画。' },
      ] } };
    });
    const search = new EgoSearch({ settings: () => settings, request, secret: keyByName });
    const signal = AbortSignal.timeout(1000);
    expect(await search.search({ query, mode: 'meme', memeFocus: 'usage', context: '动漫' }, signal)).toMatchObject({
      status: 'available', meme: { url: pageUrl, originEvidence: '该台词出自某部动画。' },
      usageExamples: [{ url: 'https://tieba.baidu.com/p/27', source: '百度贴吧', snippet: '赢了别停， 不要停下来啊 ！' }],
      attempts: [{ id: 'moegirl', status: 'matched' }, { id: 'meme:tieba', status: 'matched' }],
    });
    expect(request.mock.calls.map(([url]) => url.hostname)).toEqual([moegirl, 'tieba.baidu.com', moegirl]);
    request.mockClear();
    expect(await search.search({ query, mode: 'meme', source: 'tieba' }, signal)).toMatchObject({
      status: 'unverified', usageExamples: [{ url: 'https://tieba.baidu.com/p/27' }],
    });
    expect(request.mock.calls.map(([url]) => url.hostname)).toEqual(['tieba.baidu.com']);
    settings.memeSources.tieba = false;
    expect(await search.search({ query, mode: 'meme', source: 'tieba' }, signal)).toMatchObject({
      status: 'unavailable', attempts: [{ id: 'meme:tieba', status: 'skipped' }],
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it('ranks both senses of a Tieba phrase against context before limiting the results', async () => {
    const request = vi.fn<SearchRequest>(async () => ({ no: 0, data: { post_list: [
      { tid: '1', title: '鼠鼠食谱', content: '给宠物鼠鼠加点餐。' },
      { tid: '2', title: '鼠鼠日常', content: '家里鼠鼠喜欢钻洞。' },
      { tid: '3', title: '鼠鼠体重', content: '今天给鼠鼠称重。' },
      { tid: '4', title: '给打工人听的', content: '鼠鼠在职场里可会自嘲了。' },
      { tid: '5', title: '职场自嘲', content: '这难道就是鼠鼠的打工命。' },
    ] } }));
    const search = new EgoSearch({ settings: clean, request });
    const query = '鼠鼠';
    const args = { query, mode: 'meme', source: 'meme:tieba' };
    const signal = AbortSignal.timeout(1000);
    expect(await search.search(args, signal)).toMatchObject({
      usageExamples: [{ title: '鼠鼠食谱' }, { title: '鼠鼠日常' }, { title: '鼠鼠体重' }],
    });
    expect(await search.search({ ...args, context: '职场自嘲' }, signal)).toMatchObject({
      usageExamples: [{ title: '职场自嘲' }, { title: '给打工人听的' }, { title: '鼠鼠食谱' }],
    });
    for (const [url] of request.mock.calls) {
      expect([...url.searchParams]).toEqual([['word', query], ['pn', '1']]);
    }
  });

  it.each(['原神 璃月', '原神、璃月'])('keeps separate Chinese names in Tieba context (%s)', async context => {
    const request = vi.fn<SearchRequest>(async () => ({ no: 0, data: { post_list: [
      { tid: '1', title: '看电影破防了' },
      { tid: '2', title: '看到期末成绩破防了' },
      { tid: '3', title: '加班破防了' },
      { tid: '4', title: '原神这段剧情好感人', content: '走到璃月港听完那段对话，我直接破防。' },
    ] } }));
    const search = new EgoSearch({ settings: clean, request });
    const outcome = await search.search({ query: '破防', context, mode: 'meme', source: 'meme:tieba' }, AbortSignal.timeout(1000));
    expect(outcome).toMatchObject({
      usageExamples: [
        { url: 'https://tieba.baidu.com/p/4' }, { url: 'https://tieba.baidu.com/p/1' }, { url: 'https://tieba.baidu.com/p/2' },
      ],
    });
  });

  it('accepts a standalone initialism, sends only that word, and keeps community sources out of web mode', async () => {
    const request = vi.fn<SearchRequest>(async () => [
      { name: 'unrelated', trans: ['其他'] },
      { name: 'yyds', trans: null, inputting: ['永远滴神', '永远单身', '永远滴神'] },
    ]);
    const search = new EgoSearch({ settings: clean, request });
    const signal = AbortSignal.timeout(1000);
    expect(await search.search({ query: 'ＹＹＤＳ', mode: 'meme', memeFocus: 'abbreviation', context: '电竞' }, signal)).toMatchObject({
      status: 'unverified',
      abbreviation: { text: 'yyds', candidates: ['永远滴神', '永远单身'], tentative: true, url: 'https://lab.magiconch.com/nbnhhsh/' },
      attempts: [{ id: 'meme:nbnhhsh', status: 'matched' }],
    });
    expect(request.mock.calls[0][0].href).toBe('https://lab.magiconch.com/api/nbnhhsh/guess');
    expect(request.mock.calls[0][1].body).toEqual({ text: 'yyds' });
    await expect(search.search({ query: 'yyds 123', mode: 'meme', memeFocus: 'abbreviation' }, signal)).rejects.toThrow('one Latin-letter abbreviation');
    for (const source of ['tieba', 'nbnhhsh', 'meme:tieba', 'meme:nbnhhsh']) {
      await expect(search.search({ query, source }, signal)).rejects.toThrow('requires meme mode');
    }
    await expect(search.search({ query, memeFocus: 'usage' }, signal)).rejects.toThrow('requires meme mode');
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([
    { state: 'empty', result: 'no_match', attempt: 'empty', count: 1 },
    { state: 'failure', result: 'unavailable', attempt: 'error', count: 1 },
    { state: 'disabled', result: 'unavailable', attempt: 'skipped', count: 0 },
  ])('keeps abbreviation queries on nbnhhsh when the source is $state', async ({ state, result, attempt, count }) => {
    const settings = clean();
    settings.memeSources.nbnhhsh = state !== 'disabled';
    const request = vi.fn<SearchRequest>(async url => {
      expect(url.hostname).toBe('lab.magiconch.com');
      if (state === 'failure') throw new Error('HTTP 503');
      return [];
    });
    const search = new EgoSearch({ settings: () => settings, request, secret: keyByName });
    const args = { query: 'ＹＹＤＳ', mode: 'meme', memeFocus: 'abbreviation', context: '电竞' };
    const signal = AbortSignal.timeout(1000);
    expect(await search.search(args, signal)).toMatchObject({
      status: result, attempts: [{ id: 'meme:nbnhhsh', status: attempt }],
    });
    expect(request.mock.calls.map(([url, { body }]) => [url.hostname, body]))
      .toEqual(Array.from({ length: count }, () => ['lab.magiconch.com', { text: 'yyds' }]));
    await expect(search.search({ ...args, source: 'tavily' }, signal)).rejects.toThrow('Abbreviation focus requires source meme:nbnhhsh');
    expect(request).toHaveBeenCalledTimes(count);
  });

  it('selects qualified meme sources even when legacy Wiki IDs or names collide', async () => {
    const { sources, preferredDomains } = clean();
    sources.push(
      { id: 'nbnhhsh', kind: 'mediawiki', name: 'meme:nbnhhsh', endpoint: 'https://first.example.org/api.php', enabled: true },
      { id: 'old-tieba', kind: 'mediawiki', name: 'tieba', endpoint: 'https://second.example.org/api.php', enabled: true },
    );
    const request = vi.fn<SearchRequest>(async url => {
      if (url.hostname === 'lab.magiconch.com') return [];
      if (url.hostname === 'tieba.baidu.com') return { no: 0, data: { post_list: [] } };
      return { query: { search: [] } };
    });
    const search = new EgoSearch({ settings: () => validateSearchSettings({ sources, preferredDomains }), request });
    const signal = AbortSignal.timeout(1000);
    for (const [mode, source, id, hostname] of [
      ['meme', 'meme:nbnhhsh', 'meme:nbnhhsh', 'lab.magiconch.com'],
      ['meme', 'meme:tieba', 'meme:tieba', 'tieba.baidu.com'],
      ['meme', 'nbnhhsh', 'nbnhhsh', 'first.example.org'],
      ['meme', 'tieba', 'old-tieba', 'second.example.org'],
      ['web', 'meme:nbnhhsh', 'nbnhhsh', 'first.example.org'],
    ]) {
      request.mockClear();
      expect(await search.search({ query: 'yyds', mode, source }, signal)).toMatchObject({
        status: 'no_match', attempts: [{ id, status: 'empty' }],
      });
      expect(request.mock.calls.map(([url]) => url.hostname)).toEqual([hostname]);
    }
  });

  it('falls back to community usage when other sources have no explanation', async () => {
    const request = vi.fn<SearchRequest>(async url => url.hostname === moegirl ? { query: { search: [] } } : {
      no: 0, data: { post_list: [{ tid: '27', title: query, content: '帖子里用了这句' }] },
    });
    const search = new EgoSearch({ settings: clean, request });
    const outcome = await search.search({ query, mode: 'meme' }, AbortSignal.timeout(1000));
    expect(outcome).toMatchObject({
      status: 'unverified', usageExamples: [{ title: query, url: 'https://tieba.baidu.com/p/27' }],
      attempts: [{ id: 'moegirl', status: 'empty' }, { status: 'skipped' }, { status: 'skipped' }, { id: 'meme:tieba', status: 'matched' }],
    });
    expect(outcome).not.toHaveProperty('meme');
    expect(request.mock.calls.map(([url]) => url.hostname)).toEqual([moegirl, 'tieba.baidu.com']);
  });

  it('uses a specifically named custom Wiki and keeps uncertain evidence separate from misses', async () => {
    const settings = clean();
    settings.sources.splice(1, 0, { id: 'custom', kind: 'mediawiki', name: '自选 Wiki', endpoint: 'https://wiki.example.org/w/api.php', enabled: true });
    let empty = false;
    const request = vi.fn<SearchRequest>(async url => {
      if (empty) return { query: { search: [] } };
      return url.searchParams.has('list') ? wikiResult : { query: { pages: [] } };
    });
    const search = new EgoSearch({ settings: () => settings, request, secret: keyByName });
    const signal = AbortSignal.timeout(1000);
    expect(await search.search({ query, mode: 'meme', source: '自选 Wiki' }, signal)).toMatchObject({
      status: 'unverified', meme: { source: '自选 Wiki', url: 'https://wiki.example.org/w/index.php?curid=42', originEvidence: null },
    });
    expect(request.mock.calls.every(([url]) => url.hostname === 'wiki.example.org')).toBe(true);
    empty = true;
    expect(await search.search({ query, mode: 'meme', source: 'custom' }, signal)).toMatchObject({ status: 'no_match' });
  });

  it('returns competing origins and uses supplied context to resolve a close match', async () => {
    const request = vi.fn<SearchRequest>(async () => ({ results: [
      { title: '动画里的不要停下来啊', url: 'https://example.org/anime', content: '不要停下来啊出自动画。' },
      { title: '直播里的不要停下来啊', url: 'https://example.org/live', content: '不要停下来啊出自直播。' },
    ] }));
    const search = new EgoSearch({ settings: clean, request, secret: keyByName });
    const signal = AbortSignal.timeout(1000);
    expect(await search.search({ query, mode: 'meme', source: 'tavily' }, signal)).toMatchObject({
      status: 'ambiguous', alternatives: [{ url: 'https://example.org/live' }],
    });
    expect(await search.search({ query, mode: 'meme', source: 'tavily', context: '直播' }, signal)).toMatchObject({
      status: 'available', meme: { url: 'https://example.org/live' },
    });
  });

  it('reports distinct explanations without origins and omits unrelated web results', async () => {
    const request = vi.fn<SearchRequest>(async () => ({ results: [
      { title: '动画里的不要停下来啊', url: 'https://example.org/anime', content: '不要停下来啊通常指一段动画台词。' },
      { title: '直播里的不要停下来啊', url: 'https://example.org/live', content: '不要停下来啊用来调侃直播观众。' },
      { title: '无关结果', url: 'https://example.org/other', content: '用来表示一个其他概念。' },
    ] }));
    const search = new EgoSearch({ settings: clean, request, secret: keyByName });
    const signal = AbortSignal.timeout(1000);
    expect(await search.search({ query, mode: 'meme', source: 'tavily' }, signal)).toMatchObject({
      status: 'ambiguous', alternatives: [{ url: 'https://example.org/live', originEvidence: null }],
    });
    expect(await search.search({ query: '无相似结果', mode: 'meme', source: 'tavily' }, signal)).toMatchObject({
      status: 'no_match',
    });
  });

  it('cancels an in-flight request without trying the next provider', async () => {
    const abort = new AbortController();
    const request = vi.fn<SearchRequest>(async (_url, { signal }) => {
      abort.abort(new Error('Cancelled by caller'));
      signal.throwIfAborted();
    });
    const search = new EgoSearch({ settings: clean, request, secret: keyByName });
    await expect(search.search({ query }, abort.signal)).rejects.toThrow('Cancelled by caller');
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('custom search settings', () => {
  it('returns independent defaults and flags only invalid saved settings', () => {
    const oldDeployment = new EgoSearch({ settings: () => undefined });
    expect(oldDeployment.panelState()).toMatchObject({ invalidSettings: false, settings: clean() });

    const invalid = clean();
    invalid.preferredDomains = ['not a domain'];
    const search = new EgoSearch({ settings: () => invalid });
    const draft = search.panelState();
    expect(draft).toMatchObject({ invalidSettings: true, settings: clean() });
    draft.settings.sources.shift();
    draft.settings.sources[0].enabled = false;
    draft.settings.preferredDomains.push('example.org');
    expect(search.panelState()).toMatchObject({
      invalidSettings: true,
      settings: { sources: [{ id: 'moegirl', enabled: true }, { id: 'tavily', enabled: true }, { id: 'deepseek', enabled: true }], preferredDomains: [] },
    });
    expect(invalid.preferredDomains).toEqual(['not a domain']);
  });

  it('preserves order and canonicalizes preferred domains', () => {
    const settings = clean();
    settings.sources.reverse();
    settings.preferredDomains = ['EXAMPLE.ORG.', 'example.org'];
    expect(validateSearchSettings(settings)).toEqual({ ...settings, preferredDomains: ['example.org'] });
  });

  it('upgrades saved settings without enabling parallel web search or reordering providers', () => {
    const { sources } = clean();
    sources.reverse();
    const previous = { sources, preferredDomains: ['example.org'] };
    expect(validateSearchSettings(previous)).toEqual({ ...previous, parallelWeb: false, memeSources: { tieba: true, nbnhhsh: true } });
    expect(() => validateSearchSettings({ ...previous, parallelWeb: 'false' })).toThrow('on or off');
  });

  it.each([
    'http://wiki.example.org/api.php', 'https://127.0.0.1/api.php', 'https://wiki.local/api.php',
    'https://wiki.example.org:8443/api.php', 'https://user:pass@wiki.example.org/api.php',
    'https://wiki.example.org/api.php?action=edit',
  ])('rejects unsupported API endpoints (%s)', endpoint => {
    const settings = clean();
    const source = settings.sources[0];
    if (source.kind !== 'mediawiki') throw new Error('Expected a wiki source');
    source.endpoint = endpoint;
    expect(() => validateSearchSettings(settings)).toThrow();
  });

  it('rejects local DNS addresses and allows public and transparent proxy routes', () => {
    for (const host of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '100.64.0.1', '::1', 'fc00::1', '::ffff:127.0.0.1', '2002:7f00:1::1']) {
      expect(isAllowedSearchAddress(host)).toBe(false);
    }
    expect(isAllowedSearchAddress('1.1.1.1')).toBe(true);
    expect(isAllowedSearchAddress('2606:4700:4700::1111')).toBe(true);
    expect(isAllowedSearchAddress('198.18.0.4')).toBe(true);
  });
});
