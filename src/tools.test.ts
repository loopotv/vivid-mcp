import { analysisSecondsFor } from './editor.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { VividClient } from './client.js';
import { registerTools } from './tools.js';
import { nodeIo, readLocalFile, registerLocalTools } from './tools-local.js';

/** Minimal fake of the VIVID API: route → handler. */
type Handler = (init: RequestInit, url: URL) => { status?: number; body: unknown; raw?: boolean };
const routes = new Map<string, Handler>();
const calls: Array<{ method: string; path: string; body?: unknown; headers: Record<string, string> }> = [];

const fetchMock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
  const method = (init.method ?? 'GET').toUpperCase();
  const key = `${method} ${url.pathname}`;
  const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
  let body: unknown;
  if (typeof init.body === 'string') body = JSON.parse(init.body);
  calls.push({ method, path: url.pathname, body, headers });
  const h = routes.get(key);
  if (!h) return new Response(JSON.stringify({ success: false, error: `no route ${key}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  const r = h(init, url);
  if (r.raw) return new Response(String(r.body), { status: r.status ?? 200, headers: { 'content-type': 'text/plain' } });
  return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

async function connect() {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  const api = new VividClient({ apiKey: 'vivid_test', apiUrl: 'https://api.test', fetchImpl: fetchMock, readLocal: readLocalFile });
  registerTools(server, api, nodeIo);
  registerLocalTools(server, api);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

/** The hosted connector: no filesystem, no local tools (src/worker.ts). */
async function connectRemote() {
  const server = new McpServer({ name: 'test-remote', version: '0.0.0' });
  registerTools(server, new VividClient({ apiKey: 'vivid_test', apiUrl: 'https://api.test', fetchImpl: fetchMock }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

const textOf = (r: Awaited<ReturnType<Client['callTool']>>) => {
  const c = (r.content as Array<{ type: string; text?: string }>)[0];
  return c.text ?? '';
};

beforeEach(() => { routes.clear(); calls.length = 0; });

describe('vivid-mcp tools', () => {
  it('registers the full tool set', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'vivid_analyze_audio', 'vivid_analyze_product', 'vivid_apply_logo', 'vivid_buy_credits', 'vivid_chat', 'vivid_compare_product', 'vivid_create_editor_project', 'vivid_create_product_sheet', 'vivid_create_testimonial', 'vivid_download_asset', 'vivid_edit_timeline', 'vivid_finalize_video_draft', 'vivid_generate_image', 'vivid_generate_music', 'vivid_generate_video', 'vivid_generate_voice', 'vivid_get_asset', 'vivid_get_editor_project', 'vivid_job_status',
      'vivid_list_assets', 'vivid_list_editor_projects', 'vivid_list_jobs', 'vivid_list_models', 'vivid_list_music_providers', 'vivid_list_projects', 'vivid_list_references', 'vivid_list_voices',
      'vivid_music_status', 'vivid_product_sheet', 'vivid_record_ui', 'vivid_render_project', 'vivid_render_status', 'vivid_retouch', 'vivid_search_sounds', 'vivid_share_asset', 'vivid_transcribe', 'vivid_trim_audio', 'vivid_upload_file', 'vivid_upload_link', 'vivid_upscale_image', 'vivid_upscale_video', 'vivid_usage', 'vivid_whoami',
    ]);
  });

  it('vivid_whoami sends the API key header and returns the account summary', async () => {
    routes.set('GET /api/me', () => ({ body: { success: true, data: { id: 'u1', email: 'a@b.c', name: 'Ale', plan: 'pro', credits: 123.5, password_hash: 'nope' } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_whoami', arguments: {} });
    expect(calls[0].headers['X-API-Key']).toBe('vivid_test');
    const out = JSON.parse(textOf(r));
    expect(out).toEqual({ id: 'u1', email: 'a@b.c', name: 'Ale', plan: 'pro', credits: 123.5 });
    expect(JSON.stringify(out)).not.toContain('password');
  });

  it('a 402 tells the agent to show the top-up link and retry, never to pay', async () => {
    routes.set('GET /api/me', () => ({ status: 402, body: { success: false, error: 'insufficient_credits', code: 'INSUFFICIENT_CREDITS', topupUrl: 'https://vividai.tv/billing/topup?need=260', autoTopup: 'off' } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_whoami', arguments: {} });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('https://vividai.tv/billing/topup?need=260');
    expect(textOf(r)).toContain('you cannot pay for them');
  });

  it('a 402 after an auto top-up says to retry at once', async () => {
    routes.set('GET /api/me', () => ({ status: 402, body: { success: false, error: 'insufficient_credits', autoTopup: 'charged', retry: true } }));
    const client = await connect();
    expect(textOf(await client.callTool({ name: 'vivid_whoami', arguments: {} }))).toContain('Retry the same call now');
  });

  it('vivid_buy_credits returns the link with the missing credits and the packs, and charges nothing', async () => {
    routes.set('GET /api/billing/topup', () => ({ body: { success: true, data: {
      packs: [{ id: 'pack_500', credits: 500, priceCents: 1299 }], currency: 'eur', autoTopup: { enabled: false, threshold: 100 },
    } } }));
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_buy_credits', arguments: { creditsNeeded: 259.5 } })));
    expect(out).toMatchObject({ url: 'https://api.test/billing/topup?need=260', packs: [{ credits: 500, price: '€12.99' }], autoTopup: { enabled: false } });
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('vivid_list_models summarises video capabilities and pricing', async () => {
    routes.set('GET /api/ai/models', (_i, url) => {
      expect(url.searchParams.get('type')).toBe('video');
      return { body: { success: true, data: [{
        slug: 'seedance-2.5', display_name: 'Seedance 2.5', provider: 'kie-ai', type: 'video', speed: 'medium',
        credits_per_use: 0, credits_per_second: 32, tier_access: '["starter","pro"]', description: null,
        capabilities: { durations: [5, 10], resolutions: ['480p', '720p'], aspectRatios: ['16:9'], supportsStartFrame: true, supportsReference: true, supportsFixedCamera: false, maxReferenceImages: 9, pricing: { '480p': 14, '720p': 32 } },
      }] } };
    });
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_list_models', arguments: { type: 'video' } })));
    expect(out[0]).toMatchObject({ slug: 'seedance-2.5', creditsPerSecond: 32, pricingPerSecond: { '480p': 14, '720p': 32 }, tiers: ['starter', 'pro'], maxReferenceImages: 9 });
    expect(out[0].supports).toEqual(['startFrame', 'reference']);
  });

  it('vivid_list_models shows the per-reference price of image models (Nano Banana 3)', async () => {
    routes.set('GET /api/ai/models', () => ({ body: { success: true, data: [{
      slug: 'nano-banana-3', display_name: 'Nano Banana 3', provider: 'wavespeed', type: 'image', speed: 'slow',
      credits_per_use: 10, credits_per_second: 0, tier_access: '["starter"]', description: null,
      capabilities: { creditRates: { '1K': 10, '2K': 14, '4K': 28 }, resolutions: ['1K', '2K', '4K'], maxImages: 14, creditsPerReference: 0.5 },
    }] } }));
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_list_models', arguments: { type: 'image' } })));
    expect(out[0]).toMatchObject({ slug: 'nano-banana-3', creditRates: { '1K': 10 }, creditsPerReferenceImage: 0.5, maxReferenceImages: 14 });
  });

  it('vivid_list_models shows HappyWan Prime input and output rates for reference videos', async () => {
    routes.set('GET /api/ai/models', () => ({ body: { success: true, data: [
      { slug: 'happywan-prime', display_name: 'HappyWan Prime', provider: 'kie-ai', type: 'video', credits_per_use: 0, credits_per_second: 14, tier_access: '["starter"]', description: null,
        capabilities: { durations: [5, 10, 45], supportsVideoReference: true, videoReferenceCount: 10, videoReferenceMaxTotalS: 45,
          videoRefPricing: { '720p': 14 }, videoRefInputPricing: { '720p': 8.4 } } },
    ] } }));
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_list_models', arguments: { type: 'video' } })));
    expect(out[0].creditsPerSecondWithReferenceVideo).toMatchObject({ outputRates: { '720p': 14 }, inputRates: { '720p': 8.4 } });
    expect(out[0].referenceVideos).toMatchObject({ max: 10, maxSecondsTotal: 45 });
  });

  it('vivid_list_models explains the inputs and billing of the lip-sync models', async () => {
    routes.set('GET /api/ai/models', () => ({ body: { success: true, data: [
      { slug: 'lipsync-2', display_name: 'Lipsync 2', provider: 'wavespeed', type: 'video', credits_per_use: 0, credits_per_second: 5, tier_access: '["starter"]', description: null,
        capabilities: { durations: [], supportsAudioUpload: true, supportsLipsyncVideo: true, videoReferenceRequired: true, sourceVideoMaxSeconds: 120 } },
      { slug: 'omnihuman-2', display_name: 'OmniHuman 2.0', provider: 'wavespeed', type: 'video', credits_per_use: 0, credits_per_second: 7, tier_access: '["starter"]', description: null,
        capabilities: { durations: [], durationFromAudio: true, supportsStartFrame: true, supportsAudioUpload: true, supportsTalkingHead: true, audioMinSeconds: 4, audioMaxSeconds: 300, audioFormats: ['mp3', 'wav'], promptMaxChars: 300, pricing: { '720p': 7 } } },
    ] } }));
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_list_models', arguments: { type: 'video' } })));
    expect(out[0].supports).toEqual(['audioUpload', 'lipsyncVideo']);
    expect(out[0].lipsyncVideo).toMatchObject({ sourceVideoMaxSeconds: 120 });
    expect(out[0].lipsyncVideo.inputs).toContain('referenceVideoUrls');
    expect(out[1].talkingHead).toMatchObject({ audioMinSeconds: 4, audioMaxSeconds: 300, audioFormats: ['mp3', 'wav'], promptMaxChars: 300 });
  });

  it('vivid_generate_video sends a lip-sync without duration, video as videoReferences', async () => {
    routes.set('POST /api/ai/generate-video', () => ({ status: 202, body: { success: true, data: { jobId: 'ls1', creditsRemaining: 90 } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_generate_video', arguments: {
      prompt: 'lip-sync', model: 'lipsync-2', referenceVideoUrls: ['https://api.test/api/assets/' + 'd'.repeat(32) + '/download'], audioFileUrls: ['https://api.test/api/temp/v.mp3'],
    } });
    expect(r.isError).toBeFalsy();
    expect(calls[0].body).toMatchObject({ model: 'lipsync-2', videoReferences: [{ url: 'https://api.test/api/assets/' + 'd'.repeat(32) + '/download' }], audioFileUrls: ['https://api.test/api/temp/v.mp3'] });
    expect(calls[0].body.duration).toBeUndefined();
  });

  it('vivid_list_models without type returns both catalogs', async () => {
    routes.set('GET /api/ai/models', (_i, url) => {
      const type = url.searchParams.get('type');
      return { body: { success: true, data: [{
        slug: type === 'image' ? 'z-image-turbo' : 'kling-o3', display_name: 'x', provider: 'wavespeed', type, speed: 'fast',
        credits_per_use: 1, credits_per_second: 8, tier_access: '["pro"]', description: null, capabilities: {},
      }] } };
    });
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_list_models', arguments: {} })));
    expect(out.image[0]).toMatchObject({ slug: 'z-image-turbo', creditsPerImage: 1 });
    expect(out.video[0]).toMatchObject({ slug: 'kling-o3', creditsPerSecond: 8 });
    expect(calls.filter((c) => c.path === '/api/ai/models')).toHaveLength(2);
  });

  it('vivid_generate_image posts the request, polls each job and returns absolute download URLs', async () => {
    routes.set('POST /api/ai/generate-image-v2', () => ({ status: 202, body: { success: true, data: { jobId: 'j1', status: 'processing', jobIds: ['j1', 'j2'], creditsRemaining: 90 } } }));
    let polls = 0;
    routes.set('GET /api/ai/image-status/j1', () => ({ body: { success: true, data: { jobId: 'j1', status: ++polls > 1 ? 'completed' : 'processing', assetId: 'a1', downloadUrl: '/api/assets/a1/download' } } }));
    routes.set('GET /api/ai/image-status/j2', () => ({ body: { success: true, data: { jobId: 'j2', status: 'failed', error: 'boom' } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_generate_image', arguments: { prompt: 'a red bag on marble', model: 'nano-banana-2', numImages: 2, wait: true, timeoutSec: 10 } });
    const req = calls.find((c) => c.path === '/api/ai/generate-image-v2')!;
    expect(req.body).toMatchObject({ prompt: 'a red bag on marble', model: 'nano-banana-2', aspectRatio: '1:1', numImages: 2, source: 'mcp' });
    const out = JSON.parse(textOf(r));
    expect(out.creditsRemaining).toBe(90);
    expect(out.images).toEqual([
      { jobId: 'j1', status: 'completed', assetId: 'a1', downloadUrl: 'https://api.test/api/assets/a1/download' },
      { jobId: 'j2', status: 'failed', error: 'boom' },
    ]);
  }, 20000);

  it('vivid_generate_image forwards gif / svg output, never png', async () => {
    routes.set('POST /api/ai/generate-image-v2', () => ({ status: 202, body: { success: true, data: { jobId: 'j1', status: 'processing', creditsRemaining: 10 } } }));
    const client = await connect();
    await client.callTool({ name: 'vivid_generate_image', arguments: { prompt: 'a sparkling ring, looping', model: 'gpt-image-2.6-flare', outputFormat: 'gif', wait: false } });
    await client.callTool({ name: 'vivid_generate_image', arguments: { prompt: 'a red bag on marble', model: 'gpt-image-2.6-flare', outputFormat: 'png', wait: false } });
    const reqs = calls.filter((c) => c.path === '/api/ai/generate-image-v2');
    expect(reqs[0].body).toMatchObject({ outputFormat: 'gif' });
    expect(reqs[1].body).not.toHaveProperty('outputFormat');
  });

  it('vivid_generate_image resolves saved products / testimonials by name into asset ids', async () => {
    routes.set('GET /api/assets/mentionable', () => ({ body: { success: true, data: [
      { id: 'p1', label: 'Borsa Nera', type: 'product', assetId: 'p1', metadata: { category: 'bag' } },
      { id: 't1', label: 'Lina', type: 'testimonial', assetId: 't1', metadata: { gender: 'female' }, isPublic: false },
    ] } }));
    routes.set('POST /api/ai/generate-image-v2', () => ({ status: 202, body: { success: true, data: { jobId: 'j1', status: 'processing', creditsRemaining: 10 } } }));
    const client = await connect();
    await client.callTool({ name: 'vivid_generate_image', arguments: { prompt: 'Lina holds the bag', model: 'nano-banana-2', products: ['#borsa nera'], testimonials: ['Lina'], wait: false } });
    const req = calls.find((c) => c.path === '/api/ai/generate-image-v2')!;
    expect(req.body).toMatchObject({ objectImageIds: ['p1'], modelImageIds: ['t1'] });

    const bad = await client.callTool({ name: 'vivid_generate_image', arguments: { prompt: 'red shoe on a table', model: 'nano-banana-2', products: ['Scarpa Rossa'], wait: false } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/Product not found: Scarpa Rossa. Available products: Borsa Nera/);

    const list = await client.callTool({ name: 'vivid_list_references', arguments: { type: 'product' } });
    expect(JSON.parse(textOf(list))).toMatchObject({ count: 1, products: [{ name: 'Borsa Nera', assetId: 'p1' }], testimonials: [] });
  });

  it('vivid_analyze_product uploads the photo, polls analyze-status and returns the saved product name', async () => {
    let polls = 0;
    routes.set('POST /api/ai/analyze-image', (init) => {
      const fd = init.body as FormData;
      expect(fd.get('locale')).toBe('it');
      expect(fd.get('imageUrl')).toBe('https://cdn.test/bag.jpg');
      return { status: 202, body: { success: true, data: { jobId: 'an1', status: 'processing' } } };
    });
    routes.set('GET /api/ai/analyze-status/an1', () => ({ body: { success: true, data: ++polls > 1
      ? { status: 'completed', analysis: { title: 'Borsa Nera', category: 'bag', colors: ['black'] }, generatedAssetId: 'e1', originalAssetId: 'o1' }
      : { status: 'processing' } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_analyze_product', arguments: { image: 'https://cdn.test/bag.jpg', timeoutSec: 20 } });
    expect(JSON.parse(textOf(r))).toMatchObject({ status: 'completed', name: 'Borsa Nera', productAssetId: 'e1', analysis: { category: 'bag' }, hint: 'Use products: ["Borsa Nera"] in vivid_generate_image.' });
  }, 20000);

  it('vivid_analyze_product accepts a gallery assetId (remote connector has no local files)', async () => {
    routes.set('POST /api/ai/analyze-image', (init) => {
      const fd = init.body as FormData;
      expect(fd.get('assetId')).toBe('a'.repeat(32));
      expect(fd.get('imageUrl')).toBeNull();
      return { status: 202, body: { success: true, data: { jobId: 'an2', status: 'processing' } } };
    });
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_analyze_product', arguments: { assetId: 'a'.repeat(32), wait: false } });
    expect(JSON.parse(textOf(r))).toMatchObject({ jobId: 'an2' });
    const bad = await client.callTool({ name: 'vivid_analyze_product', arguments: {} });
    expect(bad.isError).toBe(true);
  });

  it('vivid_analyze_product resumes with a jobId wrapped in a list (models do that), no new analysis', async () => {
    routes.set('POST /api/ai/analyze-image', () => { throw new Error('must not start a new analysis'); });
    routes.set('GET /api/ai/analyze-status/an9', () => ({ body: { success: true, data: { status: 'completed', analysis: { title: 'Abito Blu', category: 'dress' }, generatedAssetId: 'e9', originalAssetId: 'o9' } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_analyze_product', arguments: { images: ['/tmp/a.jpg', '/tmp/b.jpg'], jobId: ['an9'], timeoutSec: 20 } });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(textOf(r))).toMatchObject({ status: 'completed', name: 'Abito Blu' });
    const tools = await client.listTools();
    const props = tools.tools.find((t) => t.name === 'vivid_analyze_product')!.inputSchema.properties as Record<string, { type?: string }>;
    expect(props.jobId.type).toBe('string');
    const two = await client.callTool({ name: 'vivid_job_status', arguments: { jobId: ['a', 'b'] } });
    expect(two.isError).toBe(true);
  }, 20000);

  it('vivid_analyze_product sends every view of the product, hero first', async () => {
    routes.set('POST /api/ai/analyze-image', (init) => {
      const fd = init.body as FormData;
      expect(fd.get('imageUrl')).toBe('https://cdn.test/front.jpg');
      expect(fd.getAll('imageUrls')).toEqual(['https://cdn.test/back.jpg', 'https://cdn.test/side.jpg']);
      expect(fd.getAll('assetIds')).toEqual(['d1']);
      expect(fd.get('assetId')).toBeNull();
      return { status: 202, body: { success: true, data: { jobId: 'an3', status: 'processing', originalAssetIds: ['o1', 'o2', 'o3', 'o4'] } } };
    });
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_analyze_product', arguments: {
      image: 'https://cdn.test/front.jpg', images: ['https://cdn.test/back.jpg', 'https://cdn.test/side.jpg', 'https://cdn.test/front.jpg'],
      assetIds: ['d1'], wait: false,
    } });
    expect(JSON.parse(textOf(r))).toMatchObject({ jobId: 'an3', viewsAnalyzed: 4 });
    expect(JSON.parse(textOf(r)).warning).toBeUndefined();
  });

  it('vivid_analyze_product sends several gallery assets with assetId first', async () => {
    routes.set('POST /api/ai/analyze-image', (init) => {
      const fd = init.body as FormData;
      expect(fd.get('assetId')).toBe('a1');
      expect(fd.getAll('assetIds')).toEqual(['a2', 'a3']);
      expect(fd.get('imageUrl')).toBeNull();
      return { status: 202, body: { success: true, data: { jobId: 'an4', status: 'processing', originalAssetIds: ['o1', 'o2', 'o3'] } } };
    });
    const client = await connectRemote();
    const r = await client.callTool({ name: 'vivid_analyze_product', arguments: { assetIds: ['a1', 'a2', 'a3'], wait: false } });
    expect(JSON.parse(textOf(r))).toMatchObject({ jobId: 'an4', viewsAnalyzed: 3 });
  });

  it('vivid_analyze_product uploads local views as files and keeps their order', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'vivid-views-'));
    const paths = ['front.jpg', 'back.jpg'].map((n) => { const p = join(dir, n); writeFileSync(p, Buffer.from([0xff, 0xd8, 0xff])); return p; });
    routes.set('POST /api/ai/analyze-image', (init) => {
      const fd = init.body as FormData;
      expect((fd.getAll('image') as File[]).map((f) => f.name)).toEqual(['front.jpg', 'back.jpg']);
      expect(fd.get('imageUrl')).toBeNull();
      return { status: 202, body: { success: true, data: { jobId: 'an5', status: 'processing', originalAssetIds: ['o1', 'o2'] } } };
    });
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_analyze_product', arguments: { images: paths, wait: false } });
    expect(JSON.parse(textOf(r))).toMatchObject({ jobId: 'an5', viewsAnalyzed: 2 });
  });

  it('vivid_analyze_product moves local views to temp storage when mixed with URLs, and warns when the API dropped some', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const p = join(mkdtempSync(join(tmpdir(), 'vivid-views-')), 'back.jpg');
    writeFileSync(p, Buffer.from([0xff, 0xd8, 0xff]));
    routes.set('POST /api/ai/temp-upload', () => ({ body: { success: true, data: { url: 'https://api.test/api/temp/tmp/back.jpg', key: 'tmp/back.jpg' } } }));
    routes.set('POST /api/ai/analyze-image', (init) => {
      const fd = init.body as FormData;
      expect(fd.get('imageUrl')).toBe('https://cdn.test/front.jpg');
      expect(fd.getAll('imageUrls')).toEqual(['https://api.test/api/temp/tmp/back.jpg']);
      // an API that predates imageUrls keeps the hero only
      return { status: 202, body: { success: true, data: { jobId: 'an6', status: 'processing', originalAssetIds: ['o1'] } } };
    });
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_analyze_product', arguments: { images: ['https://cdn.test/front.jpg', p], wait: false } })));
    expect(out).toMatchObject({ jobId: 'an6', viewsAnalyzed: 1, warning: 'Only 1 of the 2 photos reached the analysis.' });
  });

  it('vivid_analyze_product shrinks a local photo over 15 MP before sending it', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const jpeg = (await import('jpeg-js')).default;
    const w = 4800; const h = 3400; // 16.3 MP
    const enc = jpeg.encode({ data: new Uint8Array(w * h * 4).fill(200), width: w, height: h }, 50).data;
    const p = join(mkdtempSync(join(tmpdir(), 'vivid-big-')), 'phone.jpg');
    writeFileSync(p, enc);
    let sentBytes = 0;
    routes.set('POST /api/ai/analyze-image', (init) => {
      const f = (init.body as FormData).get('image') as File;
      expect(f.name).toBe('phone.jpg');
      sentBytes = f.size;
      return { status: 202, body: { success: true, data: { jobId: 'an7', status: 'processing', originalAssetIds: ['o1'] } } };
    });
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_analyze_product', arguments: { image: p, wait: false } })));
    expect(out.resized).toEqual([{ file: 'phone.jpg', from: '4800×3400', to: expect.stringMatching(/^\d+×\d+$/) }]);
    const [tw, th] = out.resized[0].to.split('×').map(Number);
    expect(tw * th).toBeLessThanOrEqual(15_000_000);
    expect(sentBytes).toBeGreaterThan(0);
  }, 60000);

  it('vivid_analyze_product refuses more than 8 views', async () => {
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_analyze_product', arguments: { image: 'https://cdn.test/0.jpg', images: Array.from({ length: 8 }, (_, i) => `https://cdn.test/${i + 1}.jpg`) } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/At most 8 photos/);
    expect(calls.some((c) => c.path === '/api/ai/analyze-image')).toBe(false);
  });

  it('vivid_create_testimonial from attributes posts JSON and returns the assigned name', async () => {
    routes.set('POST /api/ai/create-testimonial-scratch', () => ({ status: 202, body: { success: true, data: { jobId: 't1', status: 'processing' } } }));
    routes.set('GET /api/ai/testimonial-status/t1', () => ({ body: { success: true, data: { status: 'completed', personId: 'Lina', compositeAssetId: 'c1', description: { gender: 'Female' } } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_create_testimonial', arguments: { attributes: { gender: 'Female', age: '25-35', ethnicity: 'Mediterranean' }, timeoutSec: 30 } });
    expect(calls.find((c) => c.path === '/api/ai/create-testimonial-scratch')!.body).toMatchObject({ attributes: { gender: 'Female' }, locale: 'it' });
    expect(JSON.parse(textOf(r))).toMatchObject({ status: 'completed', name: 'Lina', testimonialAssetId: 'c1' });
    const bad = await client.callTool({ name: 'vivid_create_testimonial', arguments: { attributes: { gender: 'Female' } } });
    expect(bad.isError).toBe(true);
  }, 20000);

  it('vivid_create_testimonial from photos refuses without consent and forwards it when given', async () => {
    routes.set('POST /api/ai/create-testimonial', () => ({ status: 202, body: { success: true, data: { jobId: 't2', status: 'processing' } } }));
    const client = await connect();
    const photos = { left: 'https://cdn/l.jpg', front: 'https://cdn/f.jpg', right: 'https://cdn/r.jpg' };
    const bad = await client.callTool({ name: 'vivid_create_testimonial', arguments: { photos, wait: false } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain('consent: true');
    expect(calls.find((c) => c.path === '/api/ai/create-testimonial')).toBeUndefined();

    for (const v of ['l', 'f', 'r']) routes.set(`GET /${v}.jpg`, () => ({ raw: true, body: 'jpegbytes' }));
    let sent: FormData | undefined;
    routes.set('POST /api/ai/create-testimonial', (init) => { sent = init.body as FormData; return { status: 202, body: { success: true, data: { jobId: 't2', status: 'processing' } } }; });
    const ok = await client.callTool({ name: 'vivid_create_testimonial', arguments: { photos, consent: true, wait: false } });
    expect(ok.isError).toBeFalsy();
    expect(sent?.get('consent')).toBe('true');
    expect(sent?.get('front')).toBeTruthy();
  }, 20000);

  it('vivid_generate_video returns the jobId without waiting and forwards routing fields', async () => {
    routes.set('POST /api/ai/generate-video', () => ({ body: { success: true, data: { jobId: 'v1', taskId: 't1', estimatedTime: '60-120 secondi', creditsRemaining: 200, warning: 'frames folded' } } }));
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_generate_video', arguments: { prompt: 'espresso cup, steam rising', model: 'seedance-2.5', duration: 5, resolution: '480p', generateAudio: false, referenceImageUrls: ['https://cdn/x.jpg'] } })));
    expect(calls[0].body).toMatchObject({ model: 'seedance-2.5', requestedModel: 'seedance-2.5', duration: 5, aspectRatio: '16:9', resolution: '480p', generateAudio: false, referenceImageUrls: ['https://cdn/x.jpg'], source: 'mcp' });
    expect(out).toMatchObject({ jobId: 'v1', status: 'processing', creditsRemaining: 200, warning: 'frames folded' });
    expect(out.taskId).toBeUndefined(); // provider ids stay on the server
  });

  it('vivid_generate_video forwards reference videos as videoReferences', async () => {
    routes.set('POST /api/ai/generate-video', () => ({ body: { success: true, data: { jobId: 'v2', taskId: 't2', creditsRemaining: 100 } } }));
    const client = await connect();
    await client.callTool({ name: 'vivid_generate_video', arguments: { prompt: 'same camera move on my bottle', model: 'seedance-2.5', duration: 5, referenceVideoUrls: ['https://cdn/move.mp4'] } });
    expect(calls[0].body).toMatchObject({ model: 'seedance-2.5', videoReferences: [{ url: 'https://cdn/move.mp4' }] });
  });

  it('vivid_job_status refreshes a processing video job through the provider poll', async () => {
    routes.set('GET /api/jobs/v1', () => ({ body: { success: true, data: { id: 'v1', type: 'video_ugc', status: 'processing', credits_used: 55, created_at: 'now', output: '{"taskId":"t1"}' } } }));
    routes.set('GET /api/ai/video-status/v1', () => ({ body: { success: true, data: { jobId: 'v1', status: 'completed', assetId: 'as1', downloadUrl: '/api/assets/as1/download' } } }));
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_job_status', arguments: { jobId: 'v1' } })));
    expect(out).toMatchObject({ jobId: 'v1', type: 'video_ugc', status: 'completed', assetId: 'as1', downloadUrl: 'https://api.test/api/assets/as1/download', creditsUsed: 55 });
  });

  it('vivid_job_status names the video the poll just finished, from the job read again', async () => {
    // What the API really answers: the status carries no assetId, and the
    // first job read is from before the poll completed it.
    let reads = 0;
    routes.set('GET /api/jobs/v3', () => {
      reads++;
      return reads === 1
        ? { body: { success: true, data: { id: 'v3', type: 'video_ugc', status: 'processing', credits_used: 70, created_at: 'now', output: '{"taskId":"t3","endpoint":"wavespeed"}', assets: [] } } }
        : { body: { success: true, data: { id: 'v3', type: 'video_ugc', status: 'completed', credits_used: 70, created_at: 'now', output: '{"assetId":"as3","downloadUrl":"/api/assets/as3/download"}', assets: [{ id: 'as3', type: 'video', filename: 'v.mp4' }] } } };
    });
    routes.set('GET /api/ai/video-status/v3', () => ({ body: { success: true, data: { jobId: 'v3', status: 'completed', downloadUrl: '/api/assets/as3/download' } } }));
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_job_status', arguments: { jobId: 'v3' } })));
    expect(reads).toBe(2);
    expect(out).toMatchObject({ status: 'completed', assetId: 'as3', assets: [{ id: 'as3', type: 'video' }] });
  });

  it('vivid_job_status hands out the signed download link when the API mints one', async () => {
    // A bare /api/assets/:id/download needs the X-API-Key header, so a link
    // clicked in ChatGPT / Claude answers AUTH_REQUIRED. The client asks the
    // API for the signed twin instead.
    routes.set('GET /api/jobs/v2', () => ({ body: { success: true, data: { id: 'v2', type: 'image_gen', status: 'completed', credits_used: 9, created_at: 'now', output: '{"assetId":"as9"}' } } }));
    routes.set('POST /api/assets/links', (init) => {
      expect(JSON.parse(init.body as string)).toEqual({ assetIds: ['as9'] });
      return { body: { success: true, data: { links: { as9: 'https://api.test/api/assets/as9/download?exp=1&sig=deadbeef' } } } };
    });
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_job_status', arguments: { jobId: 'v2' } })));
    expect(out.downloadUrl).toBe('https://api.test/api/assets/as9/download?exp=1&sig=deadbeef');
  });

  it('vivid_share_asset builds the public URL from share_token', async () => {
    routes.set('PATCH /api/assets/a1', (init) => {
      expect(JSON.parse(init.body as string)).toEqual({ is_public: true });
      return { body: { success: true, data: { id: 'a1', is_public: 1, is_favorite: 0, share_token: 'tok123' } } };
    });
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_share_asset', arguments: { assetId: 'a1', public: true } })));
    expect(out).toEqual({ id: 'a1', favorite: false, public: true, publicUrl: 'https://api.test/api/public/assets/tok123' });
  });

  it('vivid_share_asset relays the AI disclosure the API attaches', async () => {
    const disclosure = { kind: 'avatar', notice: 'AI-generated: the person is virtual.' };
    routes.set('PATCH /api/assets/a2', () => ({ body: { success: true, data: { id: 'a2', is_public: 1, is_favorite: 0, share_token: 't2', disclosure } } }));
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_share_asset', arguments: { assetId: 'a2', public: true } })));
    expect(out.disclosure).toEqual(disclosure);
  });

  it('vivid_render_project enqueues a job and returns the browser URL without opening it', async () => {
    routes.set('POST /api/render-jobs', (init) => {
      expect(JSON.parse(init.body as string)).toEqual({ projectAssetId: 'p1', name: 'spot' });
      return { status: 201, body: { success: true, data: { id: 'r1', status: 'queued', projectAssetId: 'p1', executor: null, progress: 0, options: { name: 'spot' }, outputAssetId: null, error: null, openUrl: 'https://vividai.tv/tools/editor?render=r1', createdAt: 'now' } } };
    });
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_render_project', arguments: { projectAssetId: 'p1', name: 'spot' } })));
    expect(out).toMatchObject({ renderJobId: 'r1', status: 'queued', openUrl: 'https://vividai.tv/tools/editor?render=r1', opened: false });
  });

  it('vivid_render_status reports the finished job with an absolute download URL', async () => {
    routes.set('GET /api/render-jobs/r1', () => ({ body: { success: true, data: { id: 'r1', status: 'completed', projectAssetId: 'p1', executor: 'browser', progress: 100, options: {}, outputAssetId: 'v9', downloadUrl: '/api/assets/v9/download', error: null, openUrl: 'u', createdAt: 'now' } } }));
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_render_status', arguments: { renderJobId: 'r1' } })));
    expect(out).toMatchObject({ status: 'completed', progress: 100, outputAssetId: 'v9', downloadUrl: 'https://api.test/api/assets/v9/download' });
  });

  it('surfaces API errors as tool errors with a hint for 401', async () => {
    routes.set('GET /api/me', () => ({ status: 401, body: { success: false, error: 'Unauthorized' } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_whoami', arguments: {} });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/401.*VIVID_API_KEY/);
  });

  it('vivid_generate_voice posts to tts-v2 and passes provider, voice and locale', async () => {
    routes.set('POST /api/ai/tts-v2', () => ({ body: { success: true, data: { url: 'https://api.test/api/temp/tmp/tts/x.mp3', provider: 'gemini', credits: 1 } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_generate_voice', arguments: { text: 'Ciao', provider: 'gemini', voice: 'Kore' } });
    expect(calls[0].body).toMatchObject({ provider: 'gemini', text: 'Ciao', voice: 'Kore', locale: 'it' });
    expect(JSON.parse(textOf(r))).toMatchObject({ provider: 'gemini', credits: 1, url: expect.stringContaining('.mp3') });
  });

  it('vivid_generate_music starts an async task and returns the track once the status is completed', async () => {
    routes.set('POST /api/ai/generate-music', () => ({ body: { success: true, data: { taskId: 'task123', status: 'processing', provider: 'minimax-music-3.0', credits: 14, requestedSeconds: 88 } } }));
    routes.set('GET /api/ai/music-status/task123', () => ({ body: { success: true, data: { taskId: 'task123', status: 'completed', url: 'https://api.test/api/temp/tmp/music/t.mp3', durationSeconds: 97.5, requestedSeconds: 88, provider: 'minimax-music-3.0', credits: 14 } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_generate_music', arguments: { prompt: 'warm lo-fi, 85 BPM', durationSec: 88 } });
    expect(calls[0].body).toEqual({ prompt: 'warm lo-fi, 85 BPM', duration: 88, provider: 'suno-v6', instrumental: true, format: 'mp3', async: true });
    expect(JSON.parse(textOf(r))).toMatchObject({ status: 'completed', url: 'https://api.test/api/temp/tmp/music/t.mp3', durationSeconds: 97.5, credits: 14 });
  });

  it('vivid_generate_music hands back a taskId when the track is not ready within waitSec; vivid_music_status picks it up', async () => {
    let ready = false;
    routes.set('POST /api/ai/generate-music', () => ({ body: { success: true, data: { taskId: 'task456', status: 'processing', provider: 'minimax-music-3.0', credits: 14, requestedSeconds: 30 } } }));
    routes.set('GET /api/ai/music-status/task456', () => ({ body: { success: true, data: ready
      ? { taskId: 'task456', status: 'completed', url: 'https://api.test/api/temp/tmp/music/u.mp3', durationSeconds: 121, provider: 'minimax-music-3.0', credits: 14, requestedSeconds: 30 }
      : { taskId: 'task456', status: 'processing', provider: 'minimax-music-3.0', credits: 14, requestedSeconds: 30 } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_generate_music', arguments: { prompt: 'cinematic strings', durationSec: 30, waitSec: 0 } });
    const first = JSON.parse(textOf(r));
    expect(first).toMatchObject({ status: 'processing', taskId: 'task456' });
    expect(first.next).toContain('vivid_music_status');
    ready = true;
    const r2 = await client.callTool({ name: 'vivid_music_status', arguments: { taskId: 'task456', waitSec: 0 } });
    expect(JSON.parse(textOf(r2))).toMatchObject({ status: 'completed', url: 'https://api.test/api/temp/tmp/music/u.mp3' });
  });

  it('vivid_search_sounds asks for commercial licenses by default and builds the attribution', async () => {
    let seen: URL | undefined;
    routes.set('GET /api/ai/music-search', (_i, url) => { seen = url; return { body: { success: true, data: { results: [
      { id: 1, name: 'Lofi Loop', duration: 12.345, tags: ['lofi'], username: 'bob', licenseId: 'cc-by', previews: { 'preview-hq-mp3': 'https://cdn.freesound.org/1.mp3' }, url: 'https://freesound.org/people/bob/sounds/1/' },
      { id: 2, name: 'Hit', duration: 1, username: 'amy', licenseId: 'cc0', previews: { 'preview-lq-mp3': 'https://cdn.freesound.org/2.mp3' } },
    ] } } }; });
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_search_sounds', arguments: { query: 'lofi', maxDurationSec: 60 } })));
    expect(seen?.searchParams.get('license')).toBe('commercial');
    expect(seen?.searchParams.get('max_duration')).toBe('60');
    expect(out.count).toBe(2);
    expect(out.sounds[0]).toMatchObject({ durationSec: 12.3, license: 'cc-by', commercialUse: true, previewUrl: 'https://cdn.freesound.org/1.mp3', attribution: '"Lofi Loop" by bob (freesound.org) — CC-BY' });
    expect(out.sounds[1]).toMatchObject({ attribution: null, previewUrl: 'https://cdn.freesound.org/2.mp3', pageUrl: 'https://freesound.org/s/2/' });

    await client.callTool({ name: 'vivid_search_sounds', arguments: { query: 'x', includeNonCommercial: true } });
    expect(seen?.searchParams.has('license')).toBe(false);
  });

  it('vivid_transcribe sends an asset id as assetId and returns words + cues', async () => {
    const data = { transcript: 'Ciao mondo.', words: [{ word: 'Ciao', startMs: 0, endMs: 300, confidence: 0.99 }], cues: [{ id: 'c1', text: 'Ciao mondo.', startMs: 0, endMs: 1500, words: [] }], durationMs: 900, language: 'it' };
    routes.set('POST /api/ai/transcribe', () => ({ body: { success: true, data } }));
    const client = await connect();
    const id = 'a'.repeat(32);
    const r = await client.callTool({ name: 'vivid_transcribe', arguments: { source: id } });
    expect(calls[0].body).toEqual({ assetId: id, locale: 'it', format: 'json', granularity: 'cue' });
    expect(JSON.parse(textOf(r))).toEqual(data);
  });

  it('vivid_transcribe returns the SRT text verbatim for a URL source', async () => {
    const srt = '1\n00:00:00,000 --> 00:00:01,500\nCiao mondo.\n';
    routes.set('POST /api/ai/transcribe', () => ({ body: srt, raw: true }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_transcribe', arguments: { source: 'https://cdn/x.mp4', format: 'srt', granularity: 'word', language: 'en' } });
    expect(calls[0].body).toEqual({ url: 'https://cdn/x.mp4', locale: 'en', format: 'srt', granularity: 'word' });
    expect(textOf(r)).toBe(srt);
  });

  it('vivid_retouch posts asset id + target + prompt and returns the new asset', async () => {
    const id = 'b'.repeat(32);
    routes.set('POST /api/ai/retouch', () => ({ body: { success: true, data: { jobId: 'j1', assetId: 'c'.repeat(32), downloadUrl: '/api/assets/' + 'c'.repeat(32) + '/download', region: { x: 0.5, y: 0.5, w: 0.1, h: 0.06 }, model: 'nano-banana', credits: 6 } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_retouch', arguments: { source: id, target: 'the ring', prompt: 'plain gold band' } });
    expect(calls[0].body).toMatchObject({ sourceAssetId: id, target: 'the ring', prompt: 'plain gold band', model: 'nano-banana' });
    expect(JSON.parse(textOf(r))).toMatchObject({ assetId: 'c'.repeat(32), downloadUrl: 'https://api.test/api/assets/' + 'c'.repeat(32) + '/download', credits: 6 });
  });

  it('vivid_retouch sends the product as objectUrl and refuses it on models that cannot take one', async () => {
    const id = 'b'.repeat(32); const prod = 'd'.repeat(32);
    routes.set('POST /api/ai/retouch', () => ({ body: { success: true, data: { jobId: 'j1', assetId: 'c'.repeat(32), downloadUrl: '/api/assets/' + 'c'.repeat(32) + '/download', model: 'flux-3.1', credits: 12 } } }));
    const client = await connect();
    await client.callTool({ name: 'vivid_retouch', arguments: { source: id, region: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 }, prompt: 'place it on the table', product: prod, model: 'flux-3.1' } });
    expect(calls[0].body).toMatchObject({ sourceAssetId: id, model: 'flux-3.1', objectUrl: 'https://api.test/api/assets/' + prod + '/download' });
    const r = await client.callTool({ name: 'vivid_retouch', arguments: { source: id, target: 'the table', prompt: 'place it', product: prod, model: 'grok' } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('does not take a product');
  });

  it('vivid_apply_logo posts the box + logo and returns the new asset without timings', async () => {
    const id = 'b'.repeat(32); const logo = 'd'.repeat(32); const out = 'c'.repeat(32);
    routes.set('POST /api/ai/apply-logo', () => ({ body: { success: true, data: { assetId: out, width: 1536, height: 2752, metal: '#9a9ea3', metalSource: 'scene', foldWarning: false, credits: 0, timings: { totalMs: 900 } } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_apply_logo', arguments: { source: id, logo, region: { x: 0.3, y: 0.4, w: 0.4, h: 0.1 }, target: 'ignored', curvature: 30 } });
    expect(calls[0].body).toMatchObject({ sourceAssetId: id, logoUrl: 'https://api.test/api/assets/' + logo + '/download', region: { x: 0.3, y: 0.4, w: 0.4, h: 0.1 }, material: 'steel', remove: 'auto', curvature: 30 });
    expect(calls[0].body.target).toBeUndefined();
    expect(calls[0].body.async).toBeUndefined();
    const data = JSON.parse(textOf(r));
    expect(data).toMatchObject({ assetId: out, metalSource: 'scene', credits: 0, downloadUrl: 'https://api.test/api/assets/' + out + '/download' });
    expect(data.timings).toBeUndefined();
  });

  it('vivid_apply_logo refuses ink without a colour', async () => {
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_apply_logo', arguments: { source: 'b'.repeat(32), material: 'ink' } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('ink colour');
    expect(calls.length).toBe(0);
  });

  it('vivid_retouch refuses a call without target, region or mask', async () => {
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_retouch', arguments: { source: 'b'.repeat(32), prompt: 'gold band' } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('target, region or mask');
  });

  it('vivid_generate_video with draft forces 480p, sends draft and says how to finalize', async () => {
    routes.set('POST /api/ai/generate-video', () => ({ status: 202, body: { success: true, data: { jobId: 'dr1', creditsRemaining: 100 } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_generate_video', arguments: { prompt: 'a ring on velvet', model: 'seedance-2.5', duration: 5, resolution: '1080p', draft: true } });
    expect(calls[0].body).toMatchObject({ model: 'seedance-2.5', draft: true, resolution: '480p' });
    expect(JSON.parse(textOf(r))).toMatchObject({ jobId: 'dr1', draft: true });
    expect(JSON.parse(textOf(r)).next).toContain('vivid_finalize_video_draft');
  });

  it('vivid_finalize_video_draft posts to the draft and returns the final job', async () => {
    routes.set('POST /api/ai/video-draft/dr1/finalize', () => ({ status: 202, body: { success: true, data: { jobId: 'fin1', draftJobId: 'dr1', credits: 395, resolution: '1080p', durationSec: 5, existing: false } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_finalize_video_draft', arguments: { jobId: 'dr1' } });
    expect(calls[0].path).toBe('/api/ai/video-draft/dr1/finalize');
    expect(JSON.parse(textOf(r))).toMatchObject({ jobId: 'fin1', credits: 395, status: 'processing' });
  });

  it('vivid_upscale_image sends the asset as imageUrl + sourceAssetId with mode and scale', async () => {
    const id = 'b'.repeat(32);
    const out = 'c'.repeat(32);
    routes.set('POST /api/ai/upscale', () => ({ body: { success: true, data: { assetId: out, mode: 'faithful', model: 'bria', creditsCost: 4, width: 2048, height: 2048, factor: 2, gate: { skipped: 'x' } } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_upscale_image', arguments: { source: id, scale: 2 } });
    expect(calls[0].body).toMatchObject({ imageUrl: `https://api.test/api/assets/${id}/download`, sourceAssetId: id, mode: 'faithful', scale: 2 });
    expect(JSON.parse(textOf(r))).toMatchObject({ assetId: out, creditsCost: 4, downloadUrl: `https://api.test/api/assets/${out}/download` });
  });

  it('vivid_upscale_image quote reads the size from the file header and charges nothing', async () => {
    const id = 'b'.repeat(32);
    // 24-byte PNG header with IHDR 1024×768
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    new DataView(png.buffer).setUint32(16, 1024);
    new DataView(png.buffer).setUint32(20, 768);
    const prev = fetchMock;
    routes.set('POST /api/ai/upscale/quote', () => ({ body: { success: true, data: { width: 1024, height: 768, options: [] } } }));
    const pngFetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === `/api/assets/${id}/download`) return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
      return (prev as unknown as (i: typeof input, n: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;
    const server = new McpServer({ name: 't', version: '0' });
    registerTools(server, new VividClient({ apiKey: 'vivid_test', apiUrl: 'https://api.test', fetchImpl: pngFetch }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'c', version: '0' });
    await client.connect(ct);
    const r = await client.callTool({ name: 'vivid_upscale_image', arguments: { source: id, quote: true } });
    expect(calls.find((c) => c.path === '/api/ai/upscale/quote')?.body).toEqual({ width: 1024, height: 768 });
    expect(calls.some((c) => c.path === '/api/ai/upscale')).toBe(false);
    expect(JSON.parse(textOf(r))).toMatchObject({ width: 1024, height: 768 });
  });

  it('vivid_upscale_video starts the job with mode + resolution and returns the jobId', async () => {
    const id = 'd'.repeat(32);
    routes.set('POST /api/ai/upscale-video', () => ({ status: 202, body: { success: true, data: { jobId: 'vu1', statusUrl: '/api/ai/video-status/vu1', mode: 'sharp', resolution: '4k', credits: 24, output: { width: 2160, height: 3840 } } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_upscale_video', arguments: { source: id, mode: 'sharp', resolution: '4k' } });
    expect(calls[0].body).toMatchObject({ assetId: id, mode: 'sharp', resolution: '4k' });
    expect(JSON.parse(textOf(r))).toMatchObject({ jobId: 'vu1', status: 'processing', credits: 24 });
  });

  it('vivid_upscale_video turns a VIVID download URL into the asset id and can wait for the result', async () => {
    const id = 'd'.repeat(32);
    const out = 'e'.repeat(32);
    routes.set('POST /api/ai/upscale-video', () => ({ status: 202, body: { success: true, data: { jobId: 'vu2', mode: 'faithful', resolution: '1080p', credits: 73 } } }));
    routes.set('GET /api/ai/video-status/vu2', () => ({ body: { success: true, data: { jobId: 'vu2', status: 'completed', assetId: out, downloadUrl: `/api/assets/${out}/download` } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_upscale_video', arguments: { source: `https://api.test/api/assets/${id}/download`, wait: true } });
    expect(calls[0].body).toMatchObject({ assetId: id, mode: 'faithful', resolution: '1080p' });
    expect(JSON.parse(textOf(r))).toMatchObject({ status: 'completed', assetId: out, downloadUrl: `https://api.test/api/assets/${out}/download` });
  });

  it('vivid_upscale_video quote posts only the source', async () => {
    routes.set('POST /api/ai/upscale-video/quote', () => ({ body: { success: true, data: { source: { width: 480, height: 854, durationSec: 27.9 }, options: [{ mode: 'faithful', resolution: '1080p', available: false, code: 'TOO_LONG' }] } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_upscale_video', arguments: { source: 'https://api.test/api/temp/tmp/x.mp4', quote: true } });
    expect(calls[0].body).toEqual({ url: 'https://api.test/api/temp/tmp/x.mp4' });
    expect(JSON.parse(textOf(r)).options[0].code).toBe('TOO_LONG');
  });

  it('vivid_compare_product sends both asset ids and the SKU notes', async () => {
    const data = { productVisible: true, match: 0.18, verdict: 'fail', differences: [], summary: 'no', fixPrompt: 'replace…', model: 'gpt', ms: 1, credits: 1 };
    routes.set('POST /api/ai/compare-product', () => ({ body: { success: true, data } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_compare_product', arguments: { candidate: 'a'.repeat(32), reference: 'b'.repeat(32), skuDescription: 'silver ring', focus: 'the ring' } });
    expect(calls[0].body).toEqual({ candidateAssetId: 'a'.repeat(32), referenceAssetId: 'b'.repeat(32), skuDescription: 'silver ring', focus: 'the ring', lang: 'it' });
    expect(JSON.parse(textOf(r))).toEqual(data);
  });

  describe('vivid_product_sheet', () => {
    const P = 'c'.repeat(32);
    const ready = {
      id: 's1', jobId: 'j1', status: 'ready', category: 'ring', attempts: 1, creditsCharged: 13, free: false, error: null, step: null, message: null,
      gridAssetId: 'g'.repeat(32), qc: [{ panel: 'front', match: 0.91, verdict: 'pass' }], createdAt: 'now', updatedAt: 'now',
      panels: { front: { assetId: '1'.repeat(32), thumbUrl: '/t' }, view2: { assetId: '2'.repeat(32) }, view3: { assetId: '3'.repeat(32) }, worn: { assetId: '4'.repeat(32) } },
    };
    beforeEach(() => {
      routes.set('GET /api/assets/mentionable', () => ({ body: { success: true, data: [{ id: 'm1', label: 'Anello Rubino', type: 'product', assetId: P }] } }));
      routes.set('POST /api/assets/links', (init) => {
        const { assetIds } = JSON.parse(String(init.body)) as { assetIds: string[] };
        return { body: { success: true, data: { links: Object.fromEntries(assetIds.map((id) => [id, `https://api.test/s/${id}?sig=x`])) } } };
      });
    });

    it('reads without charging and says what a new sheet costs', async () => {
      routes.set(`GET /api/products/${P}/sheet`, () => ({ body: { success: true, data: { sheet: null, offer: { credits: 13, free: false } } } }));
      const client = await connect();
      const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_product_sheet', arguments: { product: 'anello rubino' } })));
      expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/sheet'))).toBe(false);
      expect(out.sheet).toBeNull();
      expect(out.next).toContain('13 credits');
    });

    it('creates by product name and returns signed links for the panels', async () => {
      routes.set(`POST /api/products/${P}/sheet`, () => ({ status: 202, body: { success: true, data: { sheetId: 's1', jobId: 'j1', credits: 13, free: false } } }));
      routes.set(`GET /api/products/${P}/sheet`, () => ({ body: { success: true, data: { sheet: ready, offer: { credits: 13, free: false } } } }));
      const client = await connect();
      const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_create_product_sheet', arguments: { product: 'Anello Rubino', extraPhotos: ['e'.repeat(32)], language: 'en' } })));
      expect(calls.find((c) => c.method === 'POST' && c.path.endsWith('/sheet'))!.body).toEqual({ locale: 'en', extraAssetIds: ['e'.repeat(32)] });
      expect(out.started).toEqual({ credits: 13, free: false });
      expect(out.sheet.panels.front.downloadUrl).toBe(`https://api.test/s/${'1'.repeat(32)}?sig=x`);
      expect(out.sheet.gridDownloadUrl).toContain('sig=');
      expect(out.sheet.panels.front.thumbUrl).toBeUndefined();
      expect(calls.filter((c) => c.path === '/api/assets/links')).toHaveLength(1);
    });

    it('waits for the running sheet instead of failing on 409', async () => {
      routes.set(`POST /api/products/${P}/sheet`, () => ({ status: 409, body: { success: false, error: 'busy', code: 'SHEET_IN_PROGRESS' } }));
      routes.set(`GET /api/products/${P}/sheet`, () => ({ body: { success: true, data: { sheet: { ...ready, status: 'processing', step: 'checking' }, offer: { credits: 13, free: false } } } }));
      const client = await connect();
      const r = await client.callTool({ name: 'vivid_create_product_sheet', arguments: { product: P, waitSec: 0 } });
      expect(r.isError).toBeFalsy();
      const out = JSON.parse(textOf(r));
      expect(out.started).toBe(false);
      expect(out.next).toContain('checking');
    });
  });

  describe('timeline tools (vivid-editor-core headless)', () => {
    const A = 'a'.repeat(32);
    const P = 'p'.repeat(32);
    let savedProject: Record<string, unknown> | undefined;
    const wire = () => {
      routes.set(`GET /api/assets/${A}`, () => ({ body: { success: true, data: { id: A, type: 'video', filename: 'hero.mp4', duration_sec: 10, metadata: '{"width":1080,"height":1920}', created_at: 'now' } } }));
      routes.set('POST /api/ai/save-editor-project', (init) => { savedProject = (JSON.parse(String(init.body)) as { projectData: Record<string, unknown> }).projectData; return { body: { success: true, data: { assetId: P, r2Key: 'k' } } }; });
    };

    it('vivid_create_editor_project imports media, applies commands and saves a v2 file', async () => {
      wire();
      routes.set(`GET /api/assets/${P}/download`, () => ({ body: JSON.stringify(savedProject), raw: true }));
      const client = await connect();
      const r = await client.callTool({ name: 'vivid_create_editor_project', arguments: {
        name: 'Spot', canvasPreset: 'portrait-fhd', media: [{ source: A }],
        commands: [{ type: 'ADD_CLIP', payload: { assetId: A } }, { type: 'ADD_TEXT', payload: { text: 'Ciao', startMs: 0, endMs: 2000, x: 0.5, y: 0.2 } }],
      } });
      const out = JSON.parse(textOf(r));
      expect(r.isError).toBeFalsy();
      expect(out.projectAssetId).toBe(P);
      expect(out.errors).toEqual([]);
      expect(out.applied).toBe(2);
      expect(out.imported).toEqual([{ id: A, name: 'hero.mp4', mediaType: 'video', durationMs: 10000 }]);
      expect(out.timeline.clips).toHaveLength(1);
      expect(out.timeline.clips[0]).toMatchObject({ assetId: A, startMs: 0, durationMs: 10000 });
      expect(out.timeline.textOverlays[0].text).toBe('Ciao');
      expect(out.timeline.canvasPreset).toMatchObject({ width: 1080, height: 1920 });
      expect(savedProject).toMatchObject({ schemaVersion: 2, projectName: 'Spot' });
      expect((savedProject!.assets as unknown[]).length).toBe(1);
    });

    it('vivid_edit_timeline loads, splits a clip and saves under the same id; vivid_get_editor_project reads it back', async () => {
      wire();
      routes.set(`GET /api/assets/${P}/download`, () => ({ body: JSON.stringify(savedProject), raw: true }));
      const client = await connect();
      await client.callTool({ name: 'vivid_create_editor_project', arguments: { name: 'Spot', media: [{ source: A }], commands: [{ type: 'ADD_CLIP', payload: { assetId: A } }] } });
      const clipId = (JSON.parse(textOf(await client.callTool({ name: 'vivid_get_editor_project', arguments: { projectAssetId: P } }))) as { clips: Array<{ id: string }> }).clips[0].id;
      calls.length = 0;
      const r = await client.callTool({ name: 'vivid_edit_timeline', arguments: { projectAssetId: P, commands: [
        { type: 'SPLIT_CLIP', payload: { clipId, splitAtMs: 4000 } },
        { type: 'SET_CANVAS_PRESET', payload: { id: 'square', label: '1:1 Square', width: 1080, height: 1080 } },
      ] } });
      const out = JSON.parse(textOf(r));
      expect(out.errors).toEqual([]);
      expect(out.saved).toBe(true);
      expect(out.timeline.clips.map((c: { durationMs: number }) => c.durationMs)).toEqual([4000, 6000]);
      const save = calls.find((c) => c.path === '/api/ai/save-editor-project');
      expect((save!.body as { assetId: string }).assetId).toBe(P);
      const again = JSON.parse(textOf(await client.callTool({ name: 'vivid_get_editor_project', arguments: { projectAssetId: P } })));
      expect(again.clips).toHaveLength(2);
      expect(again.canvasPreset.id).toBe('square');
    });

    it('vivid_edit_timeline dryRun does not save, and an unknown command type is refused', async () => {
      wire();
      routes.set(`GET /api/assets/${P}/download`, () => ({ body: JSON.stringify(savedProject), raw: true }));
      const client = await connect();
      await client.callTool({ name: 'vivid_create_editor_project', arguments: { name: 'Spot' } });
      calls.length = 0;
      const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_edit_timeline', arguments: { projectAssetId: P, dryRun: true, commands: [{ type: 'REMOVE_CLIP', payload: { id: 'nope' } }] } })));
      expect(out.saved).toBe(false);
      expect(calls.some((c) => c.path === '/api/ai/save-editor-project')).toBe(false);
      // No generic executor: a command type outside the editor's list is refused by the schema.
      const bad = await client.callTool({ name: 'vivid_edit_timeline', arguments: { projectAssetId: P, commands: [{ type: 'NOPE', payload: {} }] } });
      expect(bad.isError).toBe(true);
      expect(calls.some((c) => c.path === '/api/ai/save-editor-project')).toBe(false);
    });

    it('vivid_edit_timeline keyframes an effect value (SET_EFFECT_KEYFRAMES) and keeps it on save', async () => {
      wire();
      routes.set(`GET /api/assets/${P}/download`, () => ({ body: JSON.stringify(savedProject), raw: true }));
      const client = await connect();
      const created = JSON.parse(textOf(await client.callTool({ name: 'vivid_create_editor_project', arguments: { name: 'Spot', media: [{ source: A }], commands: [{ type: 'ADD_CLIP', payload: { assetId: A } }] } })));
      const objectId = created.created.canvasObjects[0];
      const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_edit_timeline', arguments: { projectAssetId: P, commands: [
        { type: 'ADD_EFFECT', payload: { objectId, objectType: 'canvas', effect: { type: 'cameraShake', intensity: 0 } } },
        { type: 'SET_EFFECT_KEYFRAMES', payload: { objectId, objectType: 'canvas', effectType: 'cameraShake', param: 'intensity', keyframes: [{ t: 0, v: 0, easing: 'easeInCubic' }, { t: 1800, v: 0.9 }] } },
      ] } })));
      expect(out.errors).toEqual([]);
      const raw = JSON.parse(textOf(await client.callTool({ name: 'vivid_get_editor_project', arguments: { projectAssetId: P, raw: true } })));
      expect(raw.canvasObjects[0].effects[0].keyframes.intensity).toEqual([{ t: 0, v: 0, easing: 'easeInCubic' }, { t: 1800, v: 0.9 }]);
    });

    it('vivid_edit_timeline saves and reopens a punch-in (keyframes on scale only)', async () => {
      wire();
      routes.set(`GET /api/assets/${P}/download`, () => ({ body: JSON.stringify(savedProject), raw: true }));
      const client = await connect();
      await client.callTool({ name: 'vivid_create_editor_project', arguments: { name: 'Spot', media: [{ source: A }], commands: [{ type: 'ADD_CLIP', payload: { assetId: A } }] } });
      const r = await client.callTool({ name: 'vivid_edit_timeline', arguments: { projectAssetId: P, commands: [{ type: 'APPLY_EFFECT_RECIPE', payload: { recipe: 'punch-in' } }] } });
      expect(r.isError).toBeFalsy();
      expect(JSON.parse(textOf(r))).toMatchObject({ saved: true, errors: [] });
      const again = await client.callTool({ name: 'vivid_get_editor_project', arguments: { projectAssetId: P, raw: true } });
      expect(again.isError).toBeFalsy();
      const obj = (JSON.parse(textOf(again)) as { canvasObjects: Array<{ animations?: Record<string, unknown> }> }).canvasObjects[0];
      expect(Object.keys(obj.animations!)).toEqual(['scale']);
    });
  });

  it('vivid_generate_voice minimax passes the voice id and emotion to tts-v2', async () => {
    routes.set('POST /api/ai/tts-v2', () => ({ body: { success: true, data: { url: 'https://api.test/api/temp/tmp/tts/m.mp3', provider: 'minimax', credits: 1 } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_generate_voice', arguments: { text: 'Ciao', provider: 'minimax', voice: 'Italian_Narrator', emotion: 'happy' } });
    expect(calls[0].body).toMatchObject({ provider: 'minimax', text: 'Ciao', voice: 'Italian_Narrator', emotion: 'happy', locale: 'it' });
    expect(JSON.parse(textOf(r))).toMatchObject({ provider: 'minimax', credits: 1 });
  });

  it('vivid_generate_voice does not offer cloning from a reference recording', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'vivid_generate_voice')!;
    expect(JSON.stringify(tool.inputSchema)).not.toMatch(/omnivoice-clone|referenceAudio/);
    const r = await client.callTool({ name: 'vivid_generate_voice', arguments: { text: 'Ciao', provider: 'omnivoice-clone', referenceAudio: 'https://x.test/a.mp3' } });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('vivid_list_voices hides the clone-from-reference engine', async () => {
    routes.set('GET /api/ai/tts-voices', () => ({ body: { success: true, data: { providers: [{ id: 'gemini' }, { id: 'omnivoice-clone' }] } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_list_voices', arguments: {} });
    expect(JSON.parse(textOf(r)).providers).toEqual([{ id: 'gemini' }]);
  });

  it('vivid_chat posts the conversation to /api/ai/chat and returns text + credits', async () => {
    routes.set('POST /api/ai/chat', () => ({ body: { success: true, data: { text: 'Ciao!', model: 'claude-sonnet-5', family: 'claude', usage: { inputTokens: 12, outputTokens: 3 }, credits: 0.01, providerCredits: 1, creditsRemaining: 99.99 } } }));
    const client = await connect();
    const r = await client.callTool({ name: 'vivid_chat', arguments: { model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'Ciao' }] } });
    expect(calls[0].body).toEqual({ model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'Ciao' }], maxTokens: 2000 });
    const out = JSON.parse(textOf(r));
    expect(out.text).toBe('Ciao!');
    expect(out.credits).toBe(0.01);
  });

  it('vivid_list_models type=llm reads the chat catalog', async () => {
    routes.set('GET /api/ai/chat/models', () => ({ body: { success: true, data: [{ slug: 'grok-4.6', name: 'Grok 4.6', family: 'grok', creditsPerMTokens: { input: 150, output: 450 } }] } }));
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_list_models', arguments: { type: 'llm' } })));
    expect(out[0].slug).toBe('grok-4.6');
  });
});

describe('audio analysis (server-side beats + peaks)', () => {
  const V = 'b'.repeat(32);
  const M = 'c'.repeat(32);
  const P = 'd'.repeat(32);
  let savedProject: Record<string, unknown> | undefined;
  const analysis = {
    bpm: 120, firstBeatMs: 0, beats: Array.from({ length: 17 }, (_, i) => i * 500), downbeats: [0, 2000, 4000, 6000, 8000], source: 'detected', bpmConfidence: 0.8,
    peaks: [{ ms: 0, strength: 1 }, { ms: 700, strength: 0.9 }, { ms: 1900, strength: 0.2 }, { ms: 3100, strength: 0.8 }, { ms: 5400, strength: 0.7 }, { ms: 7900, strength: 0.95 }],
    analyzedDurationMs: 8000, sampleRate: 44100, cached: false,
  };
  const wire = () => {
    routes.set(`GET /api/assets/${V}`, () => ({ body: { success: true, data: { id: V, type: 'video', filename: 'hero.mp4', duration_sec: 20, metadata: '{"width":1080,"height":1920}', created_at: 'now' } } }));
    routes.set(`GET /api/assets/${M}`, () => ({ body: { success: true, data: { id: M, type: 'audio', filename: 'song.mp3', duration_sec: 8, metadata: '{}', created_at: 'now' } } }));
    routes.set('POST /api/ai/audio-analysis', () => ({ body: { success: true, data: { ...analysis, assetId: M } } }));
    routes.set('POST /api/ai/save-editor-project', (init) => { savedProject = (JSON.parse(String(init.body)) as { projectData: Record<string, unknown> }).projectData; return { body: { success: true, data: { assetId: P, r2Key: 'k' } } }; });
    routes.set(`GET /api/assets/${P}/download`, () => ({ body: JSON.stringify(savedProject), raw: true }));
  };

  it('vivid_analyze_audio returns bpm, beats, peaks and the strong-peak shortlist', async () => {
    wire();
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_analyze_audio', arguments: { source: M, minGapMs: 400 } })));
    expect(out.bpm).toBe(120);
    expect(out.peaks).toHaveLength(6);
    expect(out.strongPeaks).toEqual([0, 700, 3100, 5400, 7900]);
    const call = calls.find((c) => c.path === '/api/ai/audio-analysis');
    expect(call?.body).toMatchObject({ assetId: M, mode: 'both', minGapMs: 400 });
  });

  it('vivid_trim_audio cuts on the server and says whether talking heads will accept it', async () => {
    const music = 'https://api.test/api/temp/tmp/music/1_a.mp3';
    routes.set('POST /api/ai/audio-trim', (init) => {
      const b = JSON.parse(String(init.body)) as { url?: string };
      const synthetic = b.url === music;
      return { body: { success: true, data: { url: `https://api.test/api/temp/tmp/${synthetic ? 'music' : 'audio'}/trim_1_x.wav`, durationSeconds: 8.4, sampleRate: 48000, channels: 2, voiceOrigin: synthetic ? 'synthetic' : 'real' } } };
    });
    const client = await connect();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_trim_audio', arguments: { source: music, start: 1.8, end: 10.2 } })));
    expect(out).toMatchObject({ voiceOrigin: 'synthetic', durationSeconds: 8.4 });
    expect(out.hint).toMatch(/audioFileUrls/);
    expect(calls.find((c) => c.path === '/api/ai/audio-trim')?.body).toEqual({ url: music, start: 1.8, end: 10.2 });
    const asset = JSON.parse(textOf(await client.callTool({ name: 'vivid_trim_audio', arguments: { source: M, start: 0, end: 5 } })));
    expect(asset.hint).toMatch(/refuse/);
    expect(calls.filter((c) => c.path === '/api/ai/audio-trim')[1]?.body).toEqual({ assetId: M, start: 0, end: 5 });
    const bad = await client.callTool({ name: 'vivid_trim_audio', arguments: { source: M, start: 0, end: 130 } });
    expect(bad.isError).toBe(true);
  });

  it('CUT_TO_BEAT fetches the analysis on the server and cuts on beats or peaks headless', async () => {
    wire();
    const client = await connect();
    const created = JSON.parse(textOf(await client.callTool({ name: 'vivid_create_editor_project', arguments: {
      name: 'Beat', media: [{ source: V }, { source: M }],
      commands: [{ type: 'ADD_TRACK', payload: { type: 'audio' } }, { type: 'ADD_CLIP', payload: { assetId: V } }, { type: 'ADD_CLIP', payload: { assetId: M } }],
    } })));
    expect(created.errors).toEqual([]);
    expect(created.audioAnalysis).toBeUndefined(); // no CUT_TO_BEAT in the batch → no analysis call
    const audioClip = (created.timeline.clips as Array<{ id: string; mediaType: string }>).find((c) => c.mediaType === 'audio')!;
    expect(new Set((created.timeline.clips as Array<{ id: string }>).map((c) => c.id)).size).toBe(2); // ids unique within one batch

    calls.length = 0;
    const cut = JSON.parse(textOf(await client.callTool({ name: 'vivid_edit_timeline', arguments: { projectAssetId: P, commands: [
      { type: 'CUT_TO_BEAT', payload: { audioClipId: audioClip.id, beatInterval: 1, grid: 'peaks', minStrength: 0.5 } },
    ] } })));
    expect(cut.errors).toEqual([]);
    expect(cut.audioAnalysis).toEqual([{ assetId: M, serverAssetId: M, bpm: 120, firstBeatMs: 0, beats: 17, peaks: 6 }]);
    expect(calls.filter((c) => c.path === '/api/ai/audio-analysis')).toHaveLength(1);
    const starts = (cut.timeline.clips as Array<{ mediaType: string; startMs: number }>).filter((c) => c.mediaType === 'video').map((c) => c.startMs).sort((a, b) => a - b);
    expect(starts).toEqual([0, 700, 3100, 5400, 7900]);
    expect(cut.saved).toBe(true);
  });

  it('the beat-flash recipe alone fetches the analysis too', async () => {
    wire();
    const client = await connect();
    const created = JSON.parse(textOf(await client.callTool({ name: 'vivid_create_editor_project', arguments: {
      name: 'Beat', media: [{ source: V }, { source: M }],
      commands: [{ type: 'ADD_TRACK', payload: { type: 'audio' } }, { type: 'ADD_CLIP', payload: { assetId: V } }, { type: 'ADD_CLIP', payload: { assetId: M } }],
    } })));
    const audioClip = (created.timeline.clips as Array<{ id: string; mediaType: string }>).find((c) => c.mediaType === 'audio')!;
    calls.length = 0;
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_edit_timeline', arguments: { projectAssetId: P, commands: [
      { type: 'APPLY_EFFECT_RECIPE', payload: { recipe: 'beat-flash', everyBeats: 4, audioClipId: audioClip.id } },
    ] } })));
    expect(out.errors).toEqual([]);
    expect(calls.filter((c) => c.path === '/api/ai/audio-analysis')).toHaveLength(1);
    expect(out.timeline.canvasObjects[0].effects).toEqual(['flash']);
  });

  it('reports a failed analysis per asset instead of throwing', async () => {
    wire();
    routes.set('POST /api/ai/audio-analysis', () => ({ status: 415, body: { success: false, error: 'Unsupported audio format "audio/mp4"' } }));
    const client = await connect();
    const created = JSON.parse(textOf(await client.callTool({ name: 'vivid_create_editor_project', arguments: {
      name: 'Beat', media: [{ source: V }, { source: M }],
      commands: [{ type: 'ADD_TRACK', payload: { type: 'audio' } }, { type: 'ADD_CLIP', payload: { assetId: V } }, { type: 'ADD_CLIP', payload: { assetId: M } }],
    } })));
    const audioClip = (created.timeline.clips as Array<{ id: string; mediaType: string }>).find((c) => c.mediaType === 'audio')!;
    const cut = JSON.parse(textOf(await client.callTool({ name: 'vivid_edit_timeline', arguments: { projectAssetId: P, dryRun: true, commands: [
      { type: 'CUT_TO_BEAT', payload: { audioClipId: audioClip.id, beatInterval: 4 } },
    ] } })));
    expect(cut.audioAnalysis[0].error).toMatch(/Unsupported audio format/);
    expect(cut.errors[0]).toMatch(/no beat analysis/);
    expect(cut.saved).toBe(false);
  });
});

describe('analysisSecondsFor', () => {
  const clip = (assetId: string, sourceOffsetMs: number, durationMs: number, playbackRate?: number) =>
    ({ assetId, sourceOffsetMs, durationMs, playbackRate }) as never;

  it('keeps the server default while the used part fits in 90 s', () => {
    expect(analysisSecondsFor({ timelineClips: [clip('m', 0, 24_000)] }, 'm')).toBeUndefined();
    expect(analysisSecondsFor({ timelineClips: [] }, 'm')).toBeUndefined();
  });

  it('asks for the part the timeline plays, speed included, capped at 180 s', () => {
    expect(analysisSecondsFor({ timelineClips: [clip('m', 80_000, 20_000), clip('x', 0, 500_000)] }, 'm')).toBe(105);
    expect(analysisSecondsFor({ timelineClips: [clip('m', 60_000, 20_000, 2)] }, 'm')).toBe(105);
    expect(analysisSecondsFor({ timelineClips: [clip('m', 0, 400_000)] }, 'm')).toBe(180);
  });

  describe('hosted connector (audit 08/10/2026)', () => {
    it('hides filesystem params, waits ~40 s by default and never mentions local paths', async () => {
      const client = await connectRemote();
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      const props = (n: string) => (byName.get(n)!.inputSchema as { properties: Record<string, { default?: unknown; description?: string }> }).properties;
      expect(props('vivid_transcribe').outputPath).toBeUndefined();
      expect(props('vivid_retouch').outputDir).toBeUndefined();
      expect(props('vivid_retouch').jobId).toBeDefined();
      expect(props('vivid_generate_image').timeoutSec.default).toBe(40);
      expect(props('vivid_analyze_product').timeoutSec.default).toBe(40);
      expect(props('vivid_create_testimonial').timeoutSec.default).toBe(40);
      expect(JSON.stringify(tools)).not.toMatch(/local (file|path)|outputDir|absolute path/i);
      // The local server keeps them.
      const local = await connect();
      const localProps = ((await local.listTools()).tools.find((t) => t.name === 'vivid_transcribe')!.inputSchema as { properties: Record<string, unknown> }).properties;
      expect(localProps.outputPath).toBeDefined();
    });

    it('vivid_retouch runs async on the queue and returns the finished asset', async () => {
      routes.set('POST /api/ai/retouch', () => ({ status: 202, body: { success: true, data: { jobId: 'r1', status: 'processing' } } }));
      routes.set('GET /api/ai/image-status/r1', () => ({ body: { success: true, data: { jobId: 'r1', status: 'completed', assetId: 'f'.repeat(32) } } }));
      routes.set('POST /api/assets/links', () => ({ body: { success: true, data: { links: { ['f'.repeat(32)]: 'https://api.test/signed' } } } }));
      const client = await connectRemote();
      const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_retouch', arguments: { source: 'a'.repeat(32), prompt: 'make it gold', target: 'the ring' } })));
      expect(calls.find((c) => c.path === '/api/ai/retouch')!.body).toMatchObject({ async: true, sourceAssetId: 'a'.repeat(32) });
      expect(out).toMatchObject({ jobId: 'r1', status: 'completed', downloadUrl: 'https://api.test/signed' });
      expect(out.hint).toBeUndefined();
    });

    it('vivid_apply_logo runs async and reads the result from the tracking job', async () => {
      const out = 'f'.repeat(32);
      routes.set('POST /api/ai/apply-logo', () => ({ status: 202, body: { success: true, data: { jobId: 'l1', status: 'processing' } } }));
      routes.set('GET /api/jobs/l1', () => ({ body: { success: true, data: { id: 'l1', status: 'completed', output: JSON.stringify({ kind: 'apply-logo', assetId: out, metalSource: 'scene', refine: { model: 'nano-banana', accepted: true }, credits: 6, timings: { totalMs: 1 } }) } } }));
      routes.set('POST /api/assets/links', () => ({ body: { success: true, data: { links: { [out]: 'https://api.test/signed' } } } }));
      const client = await connectRemote();
      const res = JSON.parse(textOf(await client.callTool({ name: 'vivid_apply_logo', arguments: { source: 'a'.repeat(32), refine: 'nano-banana' } })));
      expect(calls.find((c) => c.path === '/api/ai/apply-logo')!.body).toMatchObject({ async: true, sourceAssetId: 'a'.repeat(32), refine: 'nano-banana' });
      expect(res).toMatchObject({ jobId: 'l1', status: 'completed', assetId: out, credits: 6, refine: { accepted: true }, downloadUrl: 'https://api.test/signed' });
      expect(res.kind).toBeUndefined();
      expect(res.timings).toBeUndefined();
    });

    it('vivid_apply_logo turns a failed tracking job into a tool error', async () => {
      routes.set('GET /api/jobs/l2', () => ({ body: { success: true, data: { id: 'l2', status: 'failed', output: JSON.stringify({ kind: 'apply-logo', error: 'logo not found on the product', status: 422 }) } } }));
      const client = await connectRemote();
      const r = await client.callTool({ name: 'vivid_apply_logo', arguments: { source: 'a'.repeat(32), jobId: 'l2' } });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('logo not found on the product');
      expect(calls.some((c) => c.path === '/api/ai/apply-logo')).toBe(false);
    });

    it('vivid_analyze_product resumes a running analysis by jobId without starting a new one', async () => {
      routes.set('GET /api/ai/analyze-status/an9', () => ({ body: { success: true, data: { status: 'completed', analysis: { title: 'Anello' }, generatedAssetId: 'e9' } } }));
      const client = await connectRemote();
      const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_analyze_product', arguments: { jobId: 'an9', timeoutSec: 10 } })));
      expect(calls.some((c) => c.path === '/api/ai/analyze-image')).toBe(false);
      expect(out).toMatchObject({ jobId: 'an9', status: 'completed', name: 'Anello' });
    }, 15000);

    it('downloads foreign URLs with a User-Agent and blames the site, not VIVID, on 403', async () => {
      routes.set('GET /blocked.jpg', () => ({ status: 403, body: 'no' }));
      const client = await connectRemote();
      const r = await client.callTool({ name: 'vivid_upload_file', arguments: { source: 'https://cdn.test/blocked.jpg' } });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/that site answered HTTP 403/);
      expect(textOf(r)).not.toMatch(/VIVID API error/);
      expect(calls.find((c) => c.path === '/blocked.jpg')!.headers['User-Agent']).toMatch(/VIVID/);
    });

    it('a local path on the hosted connector points to vivid_upload_link, never to public hosting', async () => {
      const client = await connectRemote();
      const r = await client.callTool({ name: 'vivid_upload_file', arguments: { source: '/Users/x/Rosse/6665.jpg' } });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/vivid_upload_link/);
      expect(textOf(r)).toMatch(/Do not publish/);
    });

    it('vivid_upload_link creates a link, then lists the received urls', async () => {
      const link = { linkId: 'a'.repeat(32), uploadUrl: 'https://api.test/api/public/upload/' + 'a'.repeat(32), pageUrl: 'https://api.test/api/public/upload/' + 'a'.repeat(32), expiresAt: '2026-12-02T20:00:00Z', maxFiles: 6, remaining: 6, files: [] };
      routes.set('POST /api/ai/upload-link', () => ({ body: { success: true, data: link } }));
      routes.set(`GET /api/ai/upload-link/${link.linkId}`, () => ({ body: { success: true, data: { ...link, remaining: 5, files: [{ name: '6665.jpg', url: 'https://api.test/api/temp/tmp/1_x.jpg', contentType: 'image/jpeg', size: 9, uploadedAt: 'x' }] } } }));
      const client = await connectRemote();
      const created = JSON.parse(textOf(await client.callTool({ name: 'vivid_upload_link', arguments: { maxFiles: 6 } })));
      expect(calls.find((c) => c.path === '/api/ai/upload-link')!.body).toEqual({ maxFiles: 6 });
      expect(created.shell).toBe(`curl -sS -T "<file>" "${link.uploadUrl}?name=<file name>"`);
      expect(created.pageUrl).toBe(link.pageUrl);
      const listed = JSON.parse(textOf(await client.callTool({ name: 'vivid_upload_link', arguments: { linkId: link.linkId } })));
      expect(listed.files).toEqual([{ name: '6665.jpg', url: 'https://api.test/api/temp/tmp/1_x.jpg', contentType: 'image/jpeg', size: 9 }]);
    });

    it('vivid_upload_file returns only the url, never the storage key', async () => {
      routes.set('GET /ok.jpg', () => ({ body: 'img', raw: true }));
      routes.set('POST /api/ai/temp-upload', () => ({ body: { success: true, data: { url: 'https://api.test/api/temp/tmp/1_x.jpg', key: 'tmp/1_x.jpg' } } }));
      const client = await connectRemote();
      const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_upload_file', arguments: { source: 'https://cdn.test/ok.jpg' } })));
      expect(out.url).toBe('https://api.test/api/temp/tmp/1_x.jpg');
      expect(out.key).toBeUndefined();
    });

    it('vivid_list_assets returns absolute thumb URLs', async () => {
      routes.set('GET /api/assets', () => ({ body: { success: true, data: [{ id: 'x1', type: 'image', thumbUrl: '/api/assets/x1/thumb?exp=1&sig=2' }], pagination: {} } }));
      routes.set('POST /api/assets/links', () => ({ body: { success: true, data: { links: {} } } }));
      const client = await connectRemote();
      const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_list_assets', arguments: {} })));
      expect(out.assets[0].thumbUrl).toBe('https://api.test/api/assets/x1/thumb?exp=1&sig=2');
    });
  });
});

/** The ChatGPT connector (mcp.vividai.tv/chatgpt): OpenAI plugin guidelines, audit 22/10/2026. */
describe('openai profile', () => {
  async function connectOpenai() {
    const server = new McpServer({ name: 'test-openai', version: '0.0.0' });
    registerTools(server, new VividClient({ apiKey: 'vivid_test', apiUrl: 'https://api.test', fetchImpl: fetchMock }), undefined, { profile: 'openai' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(clientTransport);
    return client;
  }
  const toolsOf = async () => (await (await connectOpenai()).listTools()).tools;

  it('sells nothing and relays no LLM chat', async () => {
    const names = (await toolsOf()).map((t) => t.name);
    expect(names).not.toContain('vivid_buy_credits');
    expect(names).not.toContain('vivid_chat');
    const all = JSON.stringify(await toolsOf());
    expect(all).not.toMatch(/billing\/topup|top.?up|credit pack|buy_credits|Kie\.ai/i);
  });

  it('a 402 points to the plans page, with no checkout link and no retry loop', async () => {
    routes.set('GET /api/me', () => ({ status: 402, body: { success: false, error: 'insufficient_credits', code: 'INSUFFICIENT_CREDITS', topupUrl: 'https://vividai.tv/billing/topup?need=260', autoTopup: 'off' } }));
    const client = await connectOpenai();
    const r = await client.callTool({ name: 'vivid_whoami', arguments: {} });
    expect(r.isError).toBe(true);
    expect(textOf(r)).not.toContain('billing/topup');
    expect(textOf(r)).toContain('https://vividai.tv/credits');
    expect(textOf(r)).not.toContain('/pricing');
  });

  it('whoami does not read or return the auto top-up settings', async () => {
    routes.set('GET /api/me', () => ({ body: { success: true, data: { id: 'u1', email: 'a@b.c', name: 'A', plan: 'pro', credits: 10 } } }));
    const client = await connectOpenai();
    const out = JSON.parse(textOf(await client.callTool({ name: 'vivid_whoami', arguments: {} })));
    expect(out.autoTopup).toBeUndefined();
    expect(calls.some((c) => c.path === '/api/billing/topup')).toBe(false);
  });

  it('takes no photo of a real person: no testimonial photos, no ad-hoc person references', async () => {
    const tools = await toolsOf();
    const props = (name: string) => Object.keys((tools.find((t) => t.name === name)!.inputSchema as { properties: object }).properties);
    expect(props('vivid_create_testimonial')).not.toContain('photos');
    expect(props('vivid_create_testimonial')).not.toContain('consent');
    expect(props('vivid_create_testimonial')).toContain('attributes');
    expect(props('vivid_generate_image')).not.toContain('modelImageUrls');
  });

  /** Constructs ChatGPT's tool-schema validator refuses (400 mcp_validation on refresh_actions, 02/11/2026). */
  function unsupportedConstructs(schema: unknown): string[] {
    const found: string[] = [];
    const walk = (n: unknown, path: string, isSchema: boolean) => {
      if (Array.isArray(n)) return n.forEach((x, i) => walk(x, `${path}[${i}]`, isSchema));
      if (!n || typeof n !== 'object') return;
      const o = n as Record<string, unknown>;
      if (isSchema) {
        for (const k of ['$ref', '$defs', 'definitions', 'oneOf', 'anyOf', 'allOf', 'not', 'prefixItems', 'propertyNames', 'patternProperties']) if (k in o) found.push(`${path}: ${k}`);
        if ('additionalProperties' in o && typeof o.additionalProperties !== 'boolean') found.push(`${path}: additionalProperties not boolean`);
        if (!('type' in o) && !('enum' in o)) found.push(`${path}: no type`);
        if (Array.isArray(o.type)) found.push(`${path}: type union`);
        if (Array.isArray(o.items)) found.push(`${path}: tuple`);
      }
      for (const [k, v] of Object.entries(o)) {
        if (k === 'properties' && v && typeof v === 'object') for (const [p, s] of Object.entries(v)) walk(s, `${path}.properties.${p}`, true);
        else if (['items', 'additionalProperties', 'anyOf', 'oneOf', 'allOf', 'prefixItems', '$defs', 'definitions'].includes(k)) walk(v, `${path}.${k}`, typeof v === 'object');
      }
    };
    walk(schema, '', true);
    return found;
  }

  it('every tool schema is one ChatGPT accepts (no $ref/oneOf/anyOf/tuples/records/loose objects)', async () => {
    const bad = (await toolsOf()).flatMap((t) => [
      ...unsupportedConstructs(t.inputSchema).map((f) => `${t.name} input${f}`),
      ...(t.outputSchema ? unsupportedConstructs(t.outputSchema).map((f) => `${t.name} output${f}`) : []),
    ]);
    expect(bad).toEqual([]);
  });

  it('the scan catches what the default profile still publishes (full command union)', async () => {
    const server = new McpServer({ name: 'test-default', version: '0.0.0' });
    registerTools(server, new VividClient({ apiKey: 'vivid_test', apiUrl: 'https://api.test', fetchImpl: fetchMock }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(clientTransport);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'vivid_edit_timeline')!;
    expect(unsupportedConstructs(tool.inputSchema).some((f) => f.includes('oneOf'))).toBe(true);
  });

  it('timeline commands: flat {type, payload} schema, full validation in the handler', async () => {
    const tools = await toolsOf();
    const items = (tools.find((t) => t.name === 'vivid_edit_timeline')!.inputSchema as { properties: { commands: { items: { properties: { type: { enum: string[] } } } } } }).properties.commands.items;
    expect(items.properties.type.enum).toEqual(expect.arrayContaining(['ADD_CLIP', 'SET_EFFECT_KEYFRAMES', 'APPLY_EFFECT_RECIPE', 'SET_MASK']));

    const A = 'a'.repeat(32);
    const P = 'p'.repeat(32);
    let saved: unknown;
    routes.set(`GET /api/assets/${A}`, () => ({ body: { success: true, data: { id: A, type: 'video', filename: 'hero.mp4', duration_sec: 10, metadata: '{"width":1080,"height":1920}', created_at: 'now' } } }));
    routes.set('POST /api/ai/save-editor-project', (init) => { saved = (JSON.parse(String(init.body)) as { projectData: unknown }).projectData; return { body: { success: true, data: { assetId: P, r2Key: 'k' } } }; });
    routes.set(`GET /api/assets/${P}/download`, () => ({ body: JSON.stringify(saved), raw: true }));
    const client = await connectOpenai();
    const ok = await client.callTool({ name: 'vivid_create_editor_project', arguments: { name: 'Spot', media: [{ source: A }], commands: [{ type: 'ADD_CLIP', payload: { assetId: A } }] } });
    expect(ok.isError).toBeFalsy();
    expect(JSON.parse(textOf(ok)).applied).toBe(1);

    calls.length = 0;
    const bad = await client.callTool({ name: 'vivid_edit_timeline', arguments: { projectAssetId: P, commands: [
      { type: 'SPLIT_CLIP', payload: { clipId: 'c1' } },
      { type: 'SET_TRANSITION', payload: { clipId: 'c1', edge: 'middle', type: 'dissolve', durationMs: 300 } },
    ] } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain('commands[0] (SPLIT_CLIP) payload.splitAtMs');
    expect(textOf(bad)).toContain('commands[1] (SET_TRANSITION) payload.edge');
    expect(calls.some((c) => c.path === '/api/ai/save-editor-project')).toBe(false);
  });

  it('video audio must be a voice or track VIVID generated', async () => {
    routes.set('POST /api/ai/generate-video', () => ({ body: { success: true, data: { jobId: 'v1', creditsRemaining: 1 } } }));
    const client = await connectOpenai();
    const base = { prompt: 'presenter talks to camera', model: 'infinitalk', duration: 5, startFrameUrl: 'https://api.test/api/assets/a1/download' };
    const refused = await client.callTool({ name: 'vivid_generate_video', arguments: { ...base, audioFileUrls: ['https://api.test/api/temp/tmp/audio/123_x.mp3'] } });
    expect(refused.isError).toBe(true);
    expect(calls.some((c) => c.path === '/api/ai/generate-video')).toBe(false);
    const ok = await client.callTool({ name: 'vivid_generate_video', arguments: { ...base, audioFileUrls: ['https://api.test/api/temp/tmp/tts/123_minimax_ab.mp3'] } });
    expect(ok.isError).toBeFalsy();
    expect(calls.some((c) => c.path === '/api/ai/generate-video')).toBe(true);
  });

  it('foreign images go through the person check before generation', async () => {
    let personCheck: unknown;
    routes.set('GET /p.jpg', () => ({ raw: true, body: 'jpegbytes' }));
    routes.set('POST /api/ai/temp-upload', (init) => {
      personCheck = (init.body as FormData).get('personCheck');
      return { body: { success: true, data: { url: 'https://api.test/api/temp/tmp/checked/1_a.jpg', key: 'tmp/checked/1_a.jpg' } } };
    });
    routes.set('POST /api/ai/generate-video', () => ({ body: { success: true, data: { jobId: 'v1', creditsRemaining: 1 } } }));
    const client = await connectOpenai();
    const r = await client.callTool({ name: 'vivid_generate_video', arguments: { prompt: 'the bag turns slowly', model: 'kling-o3', duration: 5, startFrameUrl: 'https://cdn.test/p.jpg', referenceImageUrls: ['https://api.test/api/assets/a1/download?sig=x'] } });
    expect(r.isError).toBeFalsy();
    expect(personCheck).toBe('1');
    const body = calls.find((c) => c.path === '/api/ai/generate-video')!.body as Record<string, unknown>;
    expect(body.startFrameUrl).toBe('https://api.test/api/temp/tmp/checked/1_a.jpg');
    expect(body.referenceImageUrls).toEqual(['https://api.test/api/assets/a1/download?sig=x']);
  });

  it('a recognisable person stops the generation', async () => {
    routes.set('GET /face.jpg', () => ({ raw: true, body: 'jpegbytes' }));
    routes.set('POST /api/ai/temp-upload', () => ({ status: 422, body: { success: false, code: 'PERSON_NOT_ALLOWED', error: 'This image shows a recognisable person.' } }));
    const client = await connectOpenai();
    const r = await client.callTool({ name: 'vivid_generate_image', arguments: { prompt: 'same scene', model: 'nano-banana-2', contextImageUrls: ['https://cdn.test/face.jpg'] } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('recognisable person');
    expect(calls.some((c) => c.path === '/api/ai/generate-image-v2')).toBe(false);
  });

  it('reference videos must come from the gallery', async () => {
    const client = await connectOpenai();
    const r = await client.callTool({ name: 'vivid_generate_video', arguments: { prompt: 'same moves', model: 'seedance-2.5', duration: 5, referenceVideoUrls: ['https://cdn.test/dance.mp4'] } });
    expect(r.isError).toBe(true);
    expect(calls.some((c) => c.path === '/api/ai/generate-video')).toBe(false);
  });

  it('replies carry no API paths, engine flags, raw dumps or timestamps', async () => {
    routes.set('GET /api/ai/tts-voices', () => ({ body: { success: true, data: { deepgram: [], minimax: [], emotions: [], providers: [
      { id: 'minimax', label: 'MiniMax', endpoint: '/api/ai/tts-v2', credits: 1, cloning: true, voices: 'minimax[] or a cloned voice (GET /api/ai/cloned-voices)' },
      { id: 'omnivoice-clone', label: 'Clone', endpoint: '/api/ai/tts-v2', credits: 0.5, cloning: true },
    ] } } }));
    routes.set('GET /api/assets/a1', () => ({ body: { success: true, data: { id: 'a1', job_id: null, type: 'image', filename: 'x.png', is_favorite: 0, is_public: 0, created_at: '2026-10-01', r2_key: 'users/u1/x.png', user_id: 'u1' } } }));
    const client = await connectOpenai();
    const voices = textOf(await client.callTool({ name: 'vivid_list_voices', arguments: {} }));
    expect(voices).not.toMatch(/\/api\/|clon/i);
    const asset = JSON.parse(textOf(await client.callTool({ name: 'vivid_get_asset', arguments: { assetId: 'a1' } })));
    expect(asset).not.toHaveProperty('r2_key');
    expect(asset).not.toHaveProperty('user_id');
    expect(asset).not.toHaveProperty('createdAt');
    const tools = await toolsOf();
    const props = (n: string) => Object.keys((tools.find((t) => t.name === n)!.inputSchema as { properties: object }).properties);
    expect(props('vivid_get_editor_project')).not.toContain('raw');
    expect(props('vivid_render_project')).not.toContain('openBrowser');
    expect(props('vivid_generate_voice')).not.toContain('filename');
  });

  it('timeline commands are a closed list, each payload validated before any call (no generic executor)', async () => {
    const tools = await toolsOf();
    const tool = tools.find((t) => t.name === 'vivid_edit_timeline')!;
    // ChatGPT cannot take the typed union: the type is an enum, payloads are documented in the description.
    expect(JSON.stringify(tool.inputSchema)).toContain('"enum":["ADD_CLIP"');
    expect(tool.description).toContain('SPLIT_CLIP {clipId, splitAtMs}');
    const client = await connectOpenai();
    const r = await client.callTool({ name: 'vivid_edit_timeline', arguments: { projectAssetId: 'p1', commands: [{ type: 'SPLIT_CLIP', payload: { anything: 1 } }] } });
    expect(r.isError).toBe(true);
    expect(calls.length).toBe(0);
  });

  it('every tool carries the three hints as booleans, and they follow the guidelines', async () => {
    const tools = await toolsOf();
    for (const t of tools) {
      for (const k of ['readOnlyHint', 'destructiveHint', 'openWorldHint'] as const) {
        expect(typeof t.annotations?.[k], `${t.name}.${k}`).toBe('boolean');
      }
      if (t.annotations?.readOnlyHint) expect(t.annotations.destructiveHint, t.name).toBe(false);
    }
    const a = (name: string) => tools.find((t) => t.name === name)!.annotations!;
    expect(a('vivid_share_asset').destructiveHint).toBe(true); // revokes access
    expect(a('vivid_compare_product').idempotentHint).toBe(false); // charged per call
    expect(a('vivid_product_sheet').readOnlyHint).toBe(true);
    expect(a('vivid_create_product_sheet').readOnlyHint).toBe(false);
    for (const n of ['vivid_job_status', 'vivid_music_status', 'vivid_product_sheet', 'vivid_create_product_sheet', 'vivid_render_project', 'vivid_generate_voice', 'vivid_generate_music', 'vivid_create_testimonial']) {
      expect(a(n).openWorldHint, n).toBe(false);
    }
  });
});
